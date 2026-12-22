// OpenAI 兼容 HTTP 桥：监听 127.0.0.1:8770，提供 SSE 10 秒心跳、单字符串输出封装 tool_calls 自动打包与楼层内报错展示
import crypto from 'node:crypto';
import http from 'node:http';
import { createDashboardHandler } from './dashboard.js';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const PREFERRED_WRAPPER_NAMES = new Set([
  'submit_story_output',
  'izumi_content',
  'submit_response',
  'output_response',
  'write_response',
  'send_reply',
  'deliver_reply',
]);
const PREFERRED_ARG_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendOpenAiError(res, statusCode, message, type = 'invalid_request_error') {
  sendJson(res, statusCode, {
    error: {
      message,
      type,
      param: null,
      code: null,
    },
  });
}

function writeSseFrame(res, dataObj) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`data: ${JSON.stringify(dataObj)}\n\n`);
  } catch {
    // 客户端中途断连时忽略 socket 写入异常
  }
}

function finishSse(res) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write('data: [DONE]\n\n');
    res.end();
  } catch {
    // ignore
  }
}

function escapeJsonStringFragment(text) {
  return JSON.stringify(String(text)).slice(1, -1);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        failed = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON in request body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    });
  });
}

function normalizePathname(rawUrl = '/') {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const collapsed = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return collapsed || '/';
  } catch {
    return '/';
  }
}

function isModelsRoute(pathname) {
  return pathname === '/models' || pathname.endsWith('/models');
}

function isChatCompletionsRoute(pathname) {
  return pathname === '/chat/completions' || pathname.endsWith('/chat/completions');
}

/**
 * 识别酒馆预设/扩展传入的单字符串输出封装型工具（如 submit_story_output({ response })、izumi_content({ content })）。
 * 若匹配则返回 `{ toolName, argKey }`，让纯文本回复实时封装为标准 OpenAI `tool_calls` 避免空回。
 * @param {any} body
 * @returns {{ toolName: string, argKey: string } | null}
 */
export function detectOutputToolWrapper(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  if (tools.length === 0) return null;

  const pickSingleStringArg = (tool) => {
    const fn = tool?.function;
    if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) return null;
    const props = fn.parameters?.properties;
    if (!props || typeof props !== 'object') return null;

    const entries = Object.entries(props);
    const stringKeys = entries
      .filter(([, schema]) => schema && typeof schema === 'object' && schema.type === 'string')
      .map(([k]) => k);

    if (stringKeys.length === 0) return null;

    const required = Array.isArray(fn.parameters?.required) ? fn.parameters.required : [];
    const requiredStringKeys = required.filter((k) => stringKeys.includes(k));

    if (entries.length === 1 && stringKeys.length === 1) {
      return { toolName: fn.name, argKey: stringKeys[0] };
    }
    if (requiredStringKeys.length === 1) {
      return { toolName: fn.name, argKey: requiredStringKeys[0] };
    }
    for (const pref of PREFERRED_ARG_KEYS) {
      if (stringKeys.includes(pref) && PREFERRED_WRAPPER_NAMES.has(fn.name)) {
        return { toolName: fn.name, argKey: pref };
      }
    }
    return null;
  };

  // 1. 优先尊重显式 tool_choice 指定的函数
  const forcedName =
    body?.tool_choice && typeof body.tool_choice === 'object'
      ? body.tool_choice.function?.name
      : null;
  if (typeof forcedName === 'string' && forcedName) {
    const matched = tools.find((t) => t?.function?.name === forcedName);
    if (matched) {
      return pickSingleStringArg(matched);
    }
  }

  // 2. 单工具且为单字符串输出封装函数
  if (tools.length === 1) {
    return pickSingleStringArg(tools[0]);
  }

  // 3. 多工具列表中包含已知输出封装工具
  for (const tool of tools) {
    if (PREFERRED_WRAPPER_NAMES.has(tool?.function?.name)) {
      const picked = pickSingleStringArg(tool);
      if (picked) return picked;
    }
  }

  return null;
}

const SAFETY_KEYWORDS_RE =
  /prohibited_content|safety|harm_category|content[_\s-]?filter|blocklist|recitation|refusal|blocked\b|unsafe|policy\s*violation|finishreason:\s*other/i;

function sanitizeRawSnippet(raw) {
  const cleaned = String(raw || '')
    .replace(/[A-Za-z]:\\[^\s"'),]+/g, '<path>')
    .replace(/\/home\/[^\s"'),]+/g, '<path>')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 140 ? `${cleaned.slice(0, 140)}...` : cleaned;
}

/**
 * 将底层英文 RPC / CLI / 网络报错归纳翻译为直白易懂的酒馆中文排错提示。
 * @param {any} err
 * @returns {string}
 */
export function humanizeAgyError(err) {
  const errMsg = String(err?.message || err || '');
  const stderr = String(err?.stderrHint || '');
  const combined = `${errMsg}\n${stderr}`;
  const shortRaw = sanitizeRawSnippet(errMsg || stderr);
  const rawSuffix = shortRaw ? `\n（底层信息：${shortRaw}）` : '';

  if (SAFETY_KEYWORDS_RE.test(combined)) {
    return (
      '[AGY 提示：触发模型安全护甲（撞甲）]\n' +
      '本轮剧情或设定触发了上游模型的安全过滤机制，请求被直接拦截了。\n' +
      '建议：稍微收敛最新一楼里的直白敏感词、调整预设破甲表述，或换个模型档位重Roll试试。' +
      rawSuffix
    );
  }

  if (/tos_violation|terms of service|disabled in this account|account is paused|suspended|recertif/i.test(combined)) {
    return (
      '[AGY 提示：当前账号 AGY 权限受限（403）]\n' +
      '上游提示该账号的 Antigravity 服务被暂停或需要完成合规确认。请打开电脑/服务器终端单独运行一次 agy 查看官方给出的链接提示，切勿使用重要主力号。' +
      rawSuffix
    );
  }

  if (/429|resource_exhausted|quota|too many requests|rate[_\s-]?limit/i.test(combined)) {
    return (
      '[AGY 提示：触发速率限制或模型额度见底（429）]\n' +
      '常见原因有两种：\n' +
      '1. 若「空卡能出、挂大预设+角色卡报 429」：单次发送数万字设定触发了该账号（常见于免费白号）或高档位模型的单分钟输入 Token 峰值限流（TPM），或有后台插件在并发偷跑请求——建议切到 -low 档位模型、调小上下文长度并关闭函数调用/后台自动插件；\n' +
      '2. 该模型组的 5 小时或每周额度已用尽——可打开 http://127.0.0.1:8770/ 查看额度条，临时切另一模型组或等重置。' +
      rawSuffix
    );
  }

  if (/503|overloaded|capacity|service unavailable|internal error|bad gateway|502|500\b/i.test(combined)) {
    return (
      '[AGY 提示：上游模型服务器繁忙（503）]\n' +
      '当前选的模型正处于高峰期算力拥挤（高思考档或热门时段很常见）。等几秒钟直接重Roll，或者临时切到 -medium / -low 档位一般就能恢复。' +
      rawSuffix
    );
  }

  if (/401|unauthenticated|unauthorized|not logged in|login required|invalid_grant|token expired|auth/i.test(combined)) {
    return (
      '[AGY 提示：本机 AGY 未登录或登录已过期]\n' +
      '后台 agy 的登录授权失效了。请打开运行酒馆那台机器的终端执行 agy（或 agy acp --login），在浏览器重新登录账号后再回来发消息。' +
      rawSuffix
    );
  }

  if (/enoent|spawn .* agy|not recognized|cannot find the file/i.test(combined)) {
    return (
      '[AGY 提示：没找到本机 agy 程序]\n' +
      '插件没能在系统里找到 agy 可执行文件。请确认已用官方脚本安装好 agy CLI，然后重启一次酒馆。' +
      rawSuffix
    );
  }

  if (/model.*(not found|invalid|unknown|unsupported)|invalid model|unknown model/i.test(combined)) {
    return (
      '[AGY 提示：模型名称填错了]\n' +
      '当前填写的模型 ID 不存在（注意原版 AGY 模型名必须带档位后缀，例如 gemini-4-neon-medium，不能只写 gemini-4-neon）。请到插头面板重新拉取并选择模型。' +
      rawSuffix
    );
  }

  if (/context length|too many tokens|prompt is too long|exceeds maximum|maximum context/i.test(combined)) {
    return (
      '[AGY 提示：上下文长度超过模型上限]\n' +
      '当前累积的设定加聊天记录太长了。请点一下聊天框上方额度条右边的「扫帚图标」重置会话（或在酒馆减少上下文长度）后再继续。' +
      rawSuffix
    );
  }

  if (
    /econnrefused|econnreset|etimedout|enotfound|dial tcp|tls|handshake|proxy|socket hang up|network|timed out after/i.test(
      combined,
    )
  ) {
    return (
      '[AGY 提示：网络连接或代理超时]\n' +
      '本机 agy 连不上 Google 上游服务。请检查代理节点是否畅通；如果没开 TUN 模式，可打开酒馆右上角「扩展 → AGY ACP 额度与控制台」，在「AGY 子进程代理地址」填入本地代理端口（如 127.0.0.1:7890 或 127.0.0.1:10808）并点应用。' +
      rawSuffix
    );
  }

  return (
    '[AGY 提示：本轮调用出现异常]\n' +
    '与本机 agy 进程通信时出错了，建议点一下额度条右边的「扫帚图标」重置会话后再试一次。' +
    rawSuffix
  );
}

/**
 * 当模型正常结束但未产出任何正文时，分析原因并生成友好的中文提示（重点覆盖静默撞甲空回）。
 * @param {any} result
 * @returns {string}
 */
export function buildEmptyReplyNotice(result) {
  if (result.aborted) return '';

  if (result.timedOut) {
    return (
      '[AGY 提示：等待模型出字超时]\n' +
      '已达到单轮等待时间上限仍未收到正文，可能是代理网络卡顿或高思考档位排队过久。建议检查代理网络，或切到 -medium / -low 档位重试。'
    );
  }

  if (result.permissionDeniedCount > 0) {
    return (
      `[AGY 提示：模型试图调用工具被安全拦截（共 ${result.permissionDeniedCount} 次）]\n` +
      '模型没有写正文，而是去调了工具并被插件拦下了。如果你在酒馆顶部第一个滑块面板里开了「函数调用（Function Calling）」或挂了非输出封装类的工具插件，请把它关掉再重Roll。'
    );
  }

  const reasonAndStderr = `${result.stopReason || ''}\n${result.stderrHint || ''}`;
  if (SAFETY_KEYWORDS_RE.test(reasonAndStderr)) {
    return (
      '[AGY 提示：触发模型安全护甲（撞甲）]\n' +
      '本轮输入或生成内容触发了上游模型的安全过滤机制，回复被拦截为空。\n' +
      '建议：稍微收敛最新一楼里的直白敏感描写、调整预设破甲词，或换个模型档位重Roll试试。'
    );
  }

  if (result.thoughtChars > 0) {
    return (
      `[AGY 提示：思考到一半中断（疑似撞甲或格式卡住）]\n` +
      `模型在后台思考了 ${result.thoughtChars} 字却没吐出正文，最常见的原因是思考过程中撞上了模型的安全护甲被掐断，或者被复杂的预设标签绕晕了。\n` +
      '建议：直接重Roll一次，或把上一句话稍微改委婉一点再试。'
    );
  }

  return (
    '[AGY 提示：模型返回了空内容（大概率撞了输入护甲）]\n' +
    '本轮模型既没有思考也没有输出正文，最常见的原因是最新一楼、角色卡或刚触发的世界书里包含敏感词，直接触发了上游输入拦截（PROHIBITED_CONTENT）。\n' +
    '建议：检查刚发出去的那句话或最新触发的世界书，稍微改委婉一点再重发。'
  );
}

function buildTimeoutTailNotice() {
  return '\n\n[AGY 提示：本轮生成已达到单轮超时上限自动收尾；如果经常写超长文被截断，可以在右上角「扩展 → AGY ACP 控制台」里把单轮超时秒数调大]';
}

/**
 * 创建仅绑定回环地址的 OpenAI 兼容 HTTP 桥服务器。
 * @param {object} options
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {import('./sessions.js').SessionPool} options.sessionPool
 * @param {() => string[]} options.getModels
 * @param {() => { inlineErrors: boolean, heartbeatMs: number }} [options.getRuntimeOptions]
 * @param {(level: string, event: string, meta?: object) => void} [options.log]
 */
export function createBridgeServer({
  host = '127.0.0.1',
  port = 8770,
  sessionPool,
  getModels,
  getRuntimeOptions = () => ({ inlineErrors: true, heartbeatMs: 10_000 }),
  dashboardOptions = null,
  log = () => {},
}) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Security violation: bridge server must bind strictly to 127.0.0.1 (got "${host}")`);
  }

  const handleDashboardRoute = dashboardOptions
    ? createDashboardHandler({
        version: dashboardOptions.version || '1.1.14',
        host,
        port,
        sessionPool,
        getModels,
        getModelsSnapshot: dashboardOptions.getModelsSnapshot,
        refreshModels: dashboardOptions.refreshModels,
        getUpdateStatus: dashboardOptions.getUpdateStatus,
        checkUpdates: dashboardOptions.checkUpdates,
        applyUpdate: dashboardOptions.applyUpdate,
        getConfig: dashboardOptions.getConfig,
        updateConfig: dashboardOptions.updateConfig,
        getQuota: dashboardOptions.getQuota,
        readJsonBody,
      })
    : null;

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const pathname = normalizePathname(req.url);

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Allow': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      if (handleDashboardRoute) {
        const handled = await handleDashboardRoute(req, res, method, pathname);
        if (handled) return;
      }

      if (method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
        sendJson(res, 200, {
          ok: true,
          host,
          port,
          ...sessionPool.getStats(),
        });
        return;
      }

      if (method === 'GET' && isModelsRoute(pathname)) {
        const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
        const force =
          urlObj.searchParams.get('force') === '1' ||
          urlObj.searchParams.get('force') === 'true' ||
          urlObj.searchParams.get('refresh') === '1' ||
          urlObj.searchParams.get('refresh') === 'true';
        const rawModels = await getModels({ force });
        const models = Array.isArray(rawModels)
          ? rawModels
          : Array.isArray(rawModels?.models)
            ? rawModels.models
            : [];
        sendJson(res, 200, {
          object: 'list',
          data: models.map((id) => ({
            id,
            object: 'model',
            owned_by: 'antigravity',
          })),
        });
        return;
      }

      if (method === 'POST' && isChatCompletionsRoute(pathname)) {
        await handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log });
        return;
      }

      sendOpenAiError(res, 404, `Unknown route: ${method} ${pathname}`, 'not_found_error');
    } catch (err) {
      log('ERROR', 'bridge_unhandled_request_error', { error: err?.message || String(err) });
      sendOpenAiError(res, 500, `Internal bridge error: ${err?.message || 'unknown'}`, 'server_error');
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  return {
    server,
    async start() {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      log('INFO', 'bridge_listening', { host, port });
    },
    async close() {
      if (!server.listening) return;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
      log('INFO', 'bridge_closed', { host, port });
    },
  };
}

async function handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log }) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendOpenAiError(res, err.statusCode || 400, err.message);
    return;
  }

  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    sendOpenAiError(res, 400, '"messages" must be a non-empty array');
    return;
  }

  const model = typeof body.model === 'string' && body.model.trim()
    ? body.model.trim()
    : 'gemini-4-neon-medium';
  const stream = Boolean(body.stream);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const toolWrapper = detectOutputToolWrapper(body);
  const toolCallId = toolWrapper ? `call_${crypto.randomBytes(10).toString('hex')}` : null;
  const runtimeOptions = getRuntimeOptions();
  const inlineErrors = runtimeOptions?.inlineErrors !== false;
  const heartbeatMs = Math.max(5000, Number(runtimeOptions?.heartbeatMs || 10_000));

  if (Array.isArray(body?.tools) && body.tools.length > 0 && !toolWrapper) {
    log('WARN', 'bridge_non_wrapper_tools_ignored', {
      model,
      toolCount: body.tools.length,
    });
    sessionPool.addWarning?.(
      'background_tools_detected',
      `检测到请求携带了 ${body.tools.length} 个工具调用定义，可能是开启了「函数调用」或有后台扩展（如记忆表/总结/神谕）在自动偷跑请求，会导致额度成倍消耗！建议关闭酒馆「函数调用」及后台自动生成插件。`,
    );
  }

  // 监听 res.on('close') 且检查 !res.writableEnded，避免 Node 读完请求体即误触中止
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  if (stream) {
    let sseStarted = false;
    let toolArgsOpened = false;
    let emittedTextChars = 0;

    const ensureSseOpen = () => {
      if (sseStarted || res.writableEnded || res.destroyed) return;
      sseStarted = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      if (toolWrapper) {
        toolArgsOpened = true;
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: toolCallId,
                    type: 'function',
                    function: {
                      name: toolWrapper.toolName,
                      arguments: `{"${escapeJsonStringFragment(toolWrapper.argKey)}":"`,
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '' },
              finish_reason: null,
            },
          ],
        });
      }
    };

    const emitTextDelta = (deltaText) => {
      if (!deltaText || abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      ensureSseOpen();
      emittedTextChars += deltaText.length;

      if (toolWrapper) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: {
                      arguments: escapeJsonStringFragment(deltaText),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: deltaText },
              finish_reason: null,
            },
          ],
        });
      }
    };

    // 立即建立 SSE 并启动 10 秒空内容心跳包，防止冷启动/长思考穿透反代或 Cloudflare Tunnel 100s 超时断连
    ensureSseOpen();
    const heartbeatTimer = setInterval(() => {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      if (toolWrapper) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '' } }] },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: '' },
              finish_reason: null,
            },
          ],
        });
      }
    }, heartbeatMs);

    try {
      const result = await sessionPool.runChatTurn({
        messages,
        model,
        signal: abortController.signal,
        onChunk: (deltaText) => {
          emitTextDelta(deltaText);
        },
      });

      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }

      if (inlineErrors) {
        if (emittedTextChars === 0) {
          const notice = buildEmptyReplyNotice(result);
          if (notice) {
            emitTextDelta(notice);
          }
        } else if (result.timedOut) {
          emitTextDelta(buildTimeoutTailNotice());
        }
      }

      if (toolWrapper && toolArgsOpened) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"}' } }],
              },
              finish_reason: null,
            },
          ],
        });
      }

      writeSseFrame(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: toolWrapper ? 'tool_calls' : (result.finishReason || 'stop'),
          },
        ],
      });
      finishSse(res);
    } catch (err) {
      log('ERROR', 'bridge_stream_error', { model, error: err.message });
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      if (inlineErrors) {
        const friendly = humanizeAgyError(err);
        emitTextDelta(emittedTextChars > 0 ? `\n\n${friendly}` : friendly);
        if (toolWrapper && toolArgsOpened) {
          writeSseFrame(res, {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] },
                finish_reason: null,
              },
            ],
          });
        }
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: toolWrapper ? 'tool_calls' : 'stop',
            },
          ],
        });
        finishSse(res);
      } else {
        writeSseFrame(res, {
          error: {
            message: `AGY ACP error: ${err.message}`,
            type: 'server_error',
          },
        });
        finishSse(res);
      }
    } finally {
      clearInterval(heartbeatTimer);
    }
    return;
  }

  // 非流式响应
  try {
    const result = await sessionPool.runChatTurn({
      messages,
      model,
      signal: abortController.signal,
    });

    if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }

    let finalText = result.text;
    if (inlineErrors) {
      if (!finalText.trim()) {
        const notice = buildEmptyReplyNotice(result);
        if (notice) finalText = notice;
      } else if (result.timedOut) {
        finalText += buildTimeoutTailNotice();
      }
    }

    const promptTokens = result.usage?.inputTokens ?? 0;
    const completionTokens = result.usage?.outputTokens ?? 0;
    const totalTokens = result.usage?.totalTokens ?? promptTokens + completionTokens;

    const message = toolWrapper
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: toolCallId,
              type: 'function',
              function: {
                name: toolWrapper.toolName,
                arguments: JSON.stringify({ [toolWrapper.argKey]: finalText }),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: finalText,
        };

    sendJson(res, 200, {
      id: completionId,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: toolWrapper ? 'tool_calls' : (result.finishReason || 'stop'),
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    });
  } catch (err) {
    log('ERROR', 'bridge_nonstream_error', { model, error: err.message });
    if (abortController.signal.aborted || res.headersSent) return;

    if (inlineErrors) {
      const errText = humanizeAgyError(err);
      const message = toolWrapper
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: toolCallId,
                type: 'function',
                function: {
                  name: toolWrapper.toolName,
                  arguments: JSON.stringify({ [toolWrapper.argKey]: errText }),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: errText,
          };

      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: toolWrapper ? 'tool_calls' : 'stop',
          },
        ],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      });
      return;
    }

    sendOpenAiError(res, 502, `AGY ACP error: ${err.message}`, 'server_error');
  }
}
