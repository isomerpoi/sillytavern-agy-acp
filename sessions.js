// ACP 会话池 v1.1.6：三区结构化解析 + 有状态前后缀差分 + 严密时间线回退检测（彻底兼容卢克之光/糖糖公司/MinDepth正则/hide隐藏插件与中途删楼回档）
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { AcpClient, DEFAULT_AGY_PATH, normalizeProxyUrl } from './acp.js';

const PREFERRED_TOOL_TEXT_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];
const MAX_DELTA_SEGMENT_CHARS = 4000;
const MAX_DELTA_TOTAL_CHARS = 6000;
// 复用会话时允许随本轮用户输入附带的尾部固定锚点总字数上限（覆盖卢克之光 231 字 + 尾部格式/CoT 规则，同时避免万字静态块重复刷屏）
const MAX_TAIL_ANCHOR_REPEAT_CHARS = 3500;

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 归一化段落文本以忽略常见动态时间戳/秒数微变，避免因 `{{time}}` 等宏把旧设定误判为新世界书或新消息。
 * @param {string} text
 */
function normalizeParagraphForFingerprint(text) {
  return String(text || '')
    .replace(/\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\b/g, '<DATE>')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<TIME>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 提取楼层纯正文核心指纹：剥离思维链、折叠面板、代码块状态栏与 HTML/XML 标签，
 * 避免酒馆 `min_depth` 正则（只保留最新一楼状态栏、剥除旧楼层状态栏）在楼层移位或删楼后造成哈希漂移。
 * @param {string} text
 */
function computeCoreNarrativeHash(text) {
  const stripped = String(text || '')
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, ' ')
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]{1,200}>/g, ' ');
  const normalized = normalizeParagraphForFingerprint(stripped);
  const basis = normalized.length > 0 ? normalized.slice(0, 240) : normalizeParagraphForFingerprint(text).slice(0, 240);
  return sha256Short(basis);
}

function splitIntoParagraphs(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 8);
}

function longestCommonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  return i;
}

/**
 * 将 OpenAI 消息中的 content（字符串、富文本数组、或输出封装型 tool_calls 参数）统一提取为纯文本。
 * @param {unknown} content
 * @param {Array<any>} [toolCalls]
 * @returns {string}
 */
export function extractTextContent(content, toolCalls = undefined) {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  } else if (content !== null && content !== undefined) {
    text = String(content);
  }

  if (text.trim()) {
    return text;
  }

  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const extracted = [];
    for (const tc of toolCalls) {
      const rawArgs = tc?.function?.arguments;
      if (typeof rawArgs !== 'string' || !rawArgs.trim()) continue;
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          let found = '';
          for (const key of PREFERRED_TOOL_TEXT_KEYS) {
            if (typeof parsed[key] === 'string' && parsed[key].trim()) {
              found = parsed[key];
              break;
            }
          }
          if (!found) {
            const stringVals = Object.values(parsed).filter((v) => typeof v === 'string' && v.trim());
            if (stringVals.length === 1) {
              found = stringVals[0];
            }
          }
          if (found) extracted.push(found);
        }
      } catch {
        // ignore
      }
    }
    if (extracted.length > 0) {
      return extracted.join('\n');
    }
  }

  return text;
}

/**
 * 判断从 `startIdx` 开始是否紧跟着主预设 Pre-History `system` 块（>= 2 条连续 system 或单条 >= 1200 字 system）。
 * 用于识别前置预设里的引导型 user/assistant（如砂糖 V4.0 的 ToolCall 引导、Izumi 的前置指南、三人逆行/浪潮的前置回应）。
 */
function hasPreHistorySystemClusterAt(items, startIdx) {
  if (startIdx >= items.length || items[startIdx].role !== 'system') return false;
  let count = 0;
  let chars = 0;
  for (let k = startIdx; k < items.length && items[k].role === 'system'; k++) {
    count += 1;
    chars += items[k].text.length;
    if (count >= 2 || chars >= 1200) return true;
  }
  return false;
}

/**
 * 定位真实聊天记录 `chatHistory` 的起始下标（跳过前置预设区的 system 以及前置 user/assistant 引导块）。
 * @param {Array<{role: string, text: string}>} items
 * @returns {number}
 */
function findChatStartIndex(items) {
  let sysCharsSeen = 0;
  let nonSysSeen = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.role === 'system') {
      sysCharsSeen += item.text.length;
      continue;
    }
    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }

    // 仅在尚未跨过主预设块（前部 system 累计 < 2500 字且非 system 块 < 3 条）时检测是否为前置预设引导消息
    if (sysCharsSeen < 2500 && nonSysSeen < 3) {
      if (hasPreHistorySystemClusterAt(items, i + 1)) {
        nonSysSeen += 1;
        continue;
      }
      // 兼容 Izumi 等在最顶部放置 [assistant(接), user(指南)] 后紧接主预设 system 块的布局
      if (
        sysCharsSeen === 0 &&
        i === 0 &&
        i + 2 < items.length &&
        (items[i + 1].role === 'user' || items[i + 1].role === 'assistant') &&
        hasPreHistorySystemClusterAt(items, i + 2)
      ) {
        nonSysSeen += 1;
        continue;
      }
    }

    return i;
  }

  return items.length;
}

/**
 * 标记 `chatStartIdx` 之后哪些消息属于尾部 Post-History 区（Zone 3：如破限尾注、卢克之光定性声明、糖糖公司多段 CoT 预填、尾部 assistant 预填）。
 * @param {Array<{role: string, text: string}>} items
 * @param {number} chatStartIdx
 * @returns {boolean[]}
 */
function markPostHistoryFlags(items, chatStartIdx) {
  const flags = new Array(items.length).fill(false);
  if (chatStartIdx >= items.length) return flags;

  // 1. 查找最后一个「Post-History system 屏障」：chatStartIdx 之后出现的连续 >= 2 条 system，
  //    且其后不再存在完整的 `user -> assistant -> user` 多轮真实历史交替（避免误伤极罕见的连续两条 @Depth system 世界书）。
  let postBarrierIdx = -1;
  for (let i = chatStartIdx + 1; i < items.length; i++) {
    if (items[i].role !== 'system') continue;
    let runEnd = i;
    while (runEnd + 1 < items.length && items[runEnd + 1].role === 'system') {
      runEnd += 1;
    }
    const runLen = runEnd - i + 1;
    const isAtVeryTail = runEnd === items.length - 1;
    if (runLen >= 2 || isAtVeryTail) {
      // 检查屏障之后是否还有「user 后跟一段长历史 assistant 再跟 user」的真实楼层特征
      let hasAlternatingChatAfter = false;
      let seenUserAfter = false;
      let seenAsstAfterUser = false;
      for (let m = runEnd + 1; m < items.length; m++) {
        if (items[m].role === 'user') {
          if (seenAsstAfterUser) {
            hasAlternatingChatAfter = true;
            break;
          }
          seenUserAfter = true;
        } else if (items[m].role === 'assistant' && seenUserAfter) {
          seenAsstAfterUser = true;
        }
      }
      if (!hasAlternatingChatAfter) {
        postBarrierIdx = i;
        break;
      }
    }
    i = runEnd;
  }

  if (postBarrierIdx >= 0) {
    for (let i = postBarrierIdx; i < items.length; i++) {
      flags[i] = true;
    }
  }

  // 2. 识别无 system 屏障但直接跟在 chatHistory 末尾的「连续 >= 2 条 assistant 思维链/格式块」（如糖糖公司 V4.5）
  for (let i = chatStartIdx + 1; i < items.length; i++) {
    if (flags[i] || items[i].role !== 'assistant') continue;
    let asstRunEnd = i;
    while (asstRunEnd + 1 < items.length && items[asstRunEnd + 1].role === 'assistant') {
      asstRunEnd += 1;
    }
    if (asstRunEnd > i) {
      // 检查该连续 assistant 块之后是否不再有其他非连续的历史 assistant 回复
      let hasLaterSingleAsst = false;
      for (let m = asstRunEnd + 1; m < items.length; m++) {
        if (items[m].role === 'assistant' && !flags[m]) {
          hasLaterSingleAsst = true;
          break;
        }
      }
      if (!hasLaterSingleAsst) {
        for (let m = i; m < items.length; m++) {
          flags[m] = true;
        }
        break;
      }
    }
    i = asstRunEnd;
  }

  // 3. 最末尾若以 assistant 结尾（其后没有任何 user 消息），且前面已有至少一条 user 消息，则必为尾部预填（Prefill）
  let hasAnyChatUser = false;
  for (let i = chatStartIdx; i < items.length; i++) {
    if (items[i].role === 'user' && !flags[i]) {
      hasAnyChatUser = true;
      break;
    }
  }
  if (hasAnyChatUser) {
    for (let i = items.length - 1; i >= chatStartIdx; i--) {
      if (items[i].role === 'system') continue;
      if (items[i].role === 'assistant') {
        flags[i] = true;
      } else {
        break;
      }
    }
  }

  return flags;
}

/**
 * 计算会话键：锚定 `chatHistory` 首楼开场白与首条玩家消息（若存在），
 * 彻底免疫预设顶部 `🎲随机头部` / `{{roll}}` 每轮变动导致的缓存失灵，同时严格隔离同预设下的不同角色卡与新开对话。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 * @returns {string}
 */
export function computeChatKey(messages) {
  const normalizedItems = [];
  for (const m of messages || []) {
    if (!m || m.role === 'tool') continue;
    const text = extractTextContent(m.content, m.tool_calls);
    if (!text) continue;
    normalizedItems.push({ role: String(m.role || ''), text });
  }

  if (normalizedItems.length === 0) {
    return sha256Short('empty');
  }

  const chatStartIdx = findChatStartIndex(normalizedItems);
  let openingGreetingSlice = '';
  let firstUserSlice = '';

  if (chatStartIdx < normalizedItems.length) {
    const firstChat = normalizedItems[chatStartIdx];
    if (firstChat.role === 'assistant') {
      openingGreetingSlice = normalizeParagraphForFingerprint(firstChat.text.slice(0, 384));
    } else if (firstChat.role === 'user') {
      firstUserSlice = normalizeParagraphForFingerprint(firstChat.text.slice(0, 256));
    }
  }

  if (openingGreetingSlice || firstUserSlice) {
    return sha256Short(`chat_v2|${openingGreetingSlice}|${firstUserSlice}`);
  }

  const first = normalizedItems[0];
  const fallbackSlice = normalizeParagraphForFingerprint(first.text.slice(0, 512));
  return sha256Short(`fallback_v2|${first.role}|${fallbackSlice}`);
}

/**
 * 三区结构化解析：将 `messages` 拆分为 Pre-History 预设、历史对话、本轮真实玩家输入与 Post-History 尾部锚点，
 * 同时产出 `nonSystemSeq` 供第 2 轮起的有状态前后缀差分引擎精确提纯新增输入。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 */
export function analyzeMessages(messages) {
  const rawItems = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const msg = messages[i];
    if (!msg || msg.role === 'tool') continue;
    const role = String(msg.role || '');
    const text = extractTextContent(msg.content, msg.tool_calls);
    if (!text || !text.trim()) continue;
    rawItems.push({ role, text });
  }

  const chatStartIdx = findChatStartIndex(rawItems);
  const postFlags = markPostHistoryFlags(rawItems, chatStartIdx);

  // 在真实 chatHistory 区（chatStartIdx 之后且非 Post-History）寻找最后一条已完成的历史 assistant 回复楼层
  let lastChatAssistantIdx = -1;
  for (let i = rawItems.length - 1; i >= chatStartIdx; i--) {
    if (!postFlags[i] && rawItems[i].role === 'assistant') {
      lastChatAssistantIdx = i;
      break;
    }
  }

  const activeTurnStartIdx = lastChatAssistantIdx >= 0 ? lastChatAssistantIdx + 1 : chatStartIdx;

  const systemSegments = [];
  const preDialogueParts = [];
  const priorDialogueParts = [];
  const priorUserHashes = [];
  const chatAssistants = [];
  const chatAssistantHashes = [];
  const activePlayerParts = [];
  const activePromptParts = [];
  const nonSystemSeq = [];

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const isPost = postFlags[i];

    if (item.role === 'system') {
      systemSegments.push(item.text);
      continue;
    }

    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }

    const hash = sha256Short(normalizeParagraphForFingerprint(item.text));
    nonSystemSeq.push({
      role: item.role,
      text: item.text,
      hash,
      isPostHistory: isPost,
      isPreHistory: i < chatStartIdx,
    });

    if (i >= chatStartIdx && !isPost && item.role === 'assistant') {
      const coreHash = computeCoreNarrativeHash(item.text);
      chatAssistants.push({ hash, coreHash });
      chatAssistantHashes.push(hash);
    }

    if (i < chatStartIdx) {
      const label = item.role === 'assistant' ? 'Assistant' : 'User';
      preDialogueParts.push(`${label}: ${item.text}`);
    } else if (i < activeTurnStartIdx) {
      const label = item.role === 'assistant' ? 'Assistant' : 'User';
      priorDialogueParts.push(`${label}: ${item.text}`);
      if (item.role === 'user' && !isPost) {
        priorUserHashes.push(hash);
      }
    } else {
      activePromptParts.push(item.text);
      if (item.role === 'user' && !isPost) {
        activePlayerParts.push(item.text);
      }
    }
  }

  let promptBodyText = activePromptParts.join('\n\n');
  let playerUserText = activePlayerParts.join('\n\n');

  // 兜底：若极端情况下无任何 chatHistory 非 system 消息（如纯 system 请求或全在 pre 区）
  if (!promptBodyText && rawItems.length > 0) {
    const lastItem = rawItems[rawItems.length - 1];
    promptBodyText = lastItem.text;
    playerUserText = lastItem.text;
  }
  if (!playerUserText) {
    playerUserText = promptBodyText;
  }

  // 检测酒馆是否开启了 `Single user message`（把数万字全部压进唯一一条 user 消息，无任何 system）
  const isSingleMergedUserMessage =
    systemSegments.length === 0 && rawItems.length === 1 && promptBodyText.length > 4000;

  const systemBlocks = [];
  if (systemSegments.length > 0) {
    systemBlocks.push(systemSegments.join('\n'));
  }
  if (preDialogueParts.length > 0) {
    systemBlocks.push(`<preset_preamble>\n${preDialogueParts.join('\n\n')}\n</preset_preamble>`);
  }
  if (priorDialogueParts.length > 0) {
    systemBlocks.push(
      `<prior_conversation_history>\n${priorDialogueParts.join('\n\n')}\n</prior_conversation_history>`,
    );
  }
  const systemPrompt = systemBlocks.join('\n\n');

  return {
    userText: promptBodyText,
    playerUserText,
    userHash: sha256Short(normalizeParagraphForFingerprint(playerUserText)),
    systemSegments,
    systemPrompt,
    priorUserHashes,
    chatAssistants,
    chatAssistantHashes,
    lastChatAssistantHash:
      chatAssistantHashes.length > 0 ? chatAssistantHashes[chatAssistantHashes.length - 1] : null,
    lastChatAssistantCoreHash:
      chatAssistants.length > 0 ? chatAssistants[chatAssistants.length - 1].coreHash : null,
    nonSystemSeq,
    isSingleMergedUserMessage,
  };
}

/**
 * 严密判断会话时间线是否正常向前推进（即上一轮模型生成的回复已被酒馆纳入历史楼层，且未发生删楼回退）：
 * 1. 若上一轮被手动中止（`lastTurnWasAborted`）且楼层数未严格 `+1`，一律重建以清掉半截脏状态；
 * 2. 提取剥除 `<think>` / `<details>` / 代码块状态栏后的纯正文核心指纹 `coreHash`，防止 `min_depth` 状态栏正则在删楼后改变旧楼层哈希骗过检测；
 * 3. 若历史 `assistant` 楼层数持平或减少（`currCount <= prevCount`），仅当「上一轮末尾楼层完好退居当前倒数第二楼且末尾是全新楼层」（即 `hide` 插件隐藏顶部旧楼层）时放行保缓存；任何删后面楼层从中间玩、撤回改词、重 Roll 均 100% 返回 `false` 触发重建。
 */
export function didTimelineAdvance(entry, analyzed) {
  if (!entry || !entry.hasCompletedAnyTurn) {
    return true;
  }

  const currAsst = Array.isArray(analyzed.chatAssistants) ? analyzed.chatAssistants : [];
  const prevCount = entry.lastChatAssistantCount ?? 0;
  const prevLastCore = entry.lastChatAssistantCoreHash ?? null;

  if (currAsst.length === 0) {
    return false;
  }

  if (entry.lastTurnWasAborted && currAsst.length <= prevCount) {
    return false;
  }

  const currLast = currAsst[currAsst.length - 1];
  const seenFull = entry.seenChatAssistantHashes;
  const seenCore = entry.seenChatAssistantCoreHashes;
  const isAlreadySeenFloor =
    Boolean(seenFull?.has(currLast.hash)) || Boolean(seenCore?.has(currLast.coreHash));

  if (currAsst.length > prevCount) {
    // 楼层数增长（常规续聊 N -> N+1）：校验上一轮末尾楼层仍完好保留在原位或倒数第二位
    if (prevCount > 0 && prevLastCore) {
      const atPrevSlot = currAsst[prevCount - 1]?.coreHash === prevLastCore;
      const atSecondLast = currAsst[currAsst.length - 2]?.coreHash === prevLastCore;
      if (!atPrevSlot && !atSecondLast) {
        return false;
      }
    }
    if (isAlreadySeenFloor) {
      // 仅容许角色连续两轮回复完全相同的极短台词（如“……”），此时楼层数必须严格 +1 且没有中止
      return !entry.lastTurnWasAborted && currAsst.length === prevCount + 1;
    }
    return true;
  }

  // 楼层数未增长（currAsst.length <= prevCount）：
  // 唯一合法推进场景是 `hide` 插件隐藏了顶部早期楼层，同时底部新增了一楼回复 =>
  // 此时末尾必须是全新未见过的楼层，且上一轮末尾楼层必须完好位于倒数第二楼！
  if (isAlreadySeenFloor) {
    return false;
  }
  if (prevCount > 0 && prevLastCore) {
    if (currAsst.length < 2) {
      return false;
    }
    if (currAsst[currAsst.length - 2]?.coreHash !== prevLastCore) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * 有状态前后缀差分：对比上一轮与本轮的 `nonSystemSeq`（全部 user/assistant 序列），
 * 自动剥离固定前置引导与固定尾部锚点（如卢克之光 231 字底部声明、糖糖公司尾部多段 CoT），
 * 100% 精准提取本轮真实新增的玩家输入，同时保留适量尾部破限/格式锚点并准确识别真正的重 Roll。
 */
export function resolveReusedTurnDelta(entry, analyzed) {
  const prev = entry.prevNonSystemSeq;
  const curr = analyzed.nonSystemSeq;

  if (!Array.isArray(prev) || prev.length === 0 || analyzed.isSingleMergedUserMessage) {
    const isRegenFallback =
      entry.lastPlayerUserText !== null &&
      entry.lastPlayerUserText === analyzed.playerUserText &&
      analyzed.priorUserHashes.length === entry.priorUserCountAtLastTurn;
    return {
      isRegenerate: isRegenFallback,
      playerUserText: analyzed.playerUserText,
      promptBodyText: analyzed.userText,
    };
  }

  // 1. 计算最长公共前缀（自动跳过前置引导 + 全部未变动旧楼层）
  let prefixLen = 0;
  const maxPrefix = Math.min(prev.length, curr.length);
  while (
    prefixLen < maxPrefix &&
    prev[prefixLen].role === curr[prefixLen].role &&
    prev[prefixLen].hash === curr[prefixLen].hash
  ) {
    prefixLen += 1;
  }

  // 完全一致 => 100% 确认为酒馆重 Roll（Regenerate），原样重发上一轮记录的完整本轮消息体
  if (prev.length === curr.length && prefixLen === curr.length) {
    return {
      isRegenerate: true,
      playerUserText: entry.lastPlayerUserText || analyzed.playerUserText,
      promptBodyText: entry.lastPromptBodyText || analyzed.userText,
    };
  }

  // 2. 计算最长公共后缀（自动剥离卢克之光 231 字底部 user、尾部格式强调、糖糖公司尾部多段 assistant CoT 等不变锚点）
  let suffixLen = 0;
  const maxSuffix = Math.min(prev.length - prefixLen, curr.length - prefixLen);
  while (
    suffixLen < maxSuffix &&
    prev[prev.length - 1 - suffixLen].role === curr[curr.length - 1 - suffixLen].role &&
    prev[prev.length - 1 - suffixLen].hash === curr[curr.length - 1 - suffixLen].hash
  ) {
    suffixLen += 1;
  }

  const delta = curr.slice(prefixLen, curr.length - suffixLen);
  const tailSuffix = curr.slice(curr.length - suffixLen);

  // 3. 在中间新增/变动切片 `delta` 中跳过上一轮模型刚生成的历史 assistant 楼层（以及因 @Depth 移位重排在其前面的旧楼层）
  let deltaLastChatAsstIdx = -1;
  for (let i = delta.length - 1; i >= 0; i--) {
    if (delta[i].role === 'assistant' && !delta[i].isPostHistory && !delta[i].isPreHistory) {
      deltaLastChatAsstIdx = i;
      break;
    }
  }

  const newTurnItems = deltaLastChatAsstIdx >= 0 ? delta.slice(deltaLastChatAsstIdx + 1) : delta;

  let playerUserText = '';
  const bodyParts = [];

  if (newTurnItems.length > 0) {
    const primaryUserItems = newTurnItems.filter((x) => x.role === 'user' && !x.isPostHistory);
    const fallbackUserItems = primaryUserItems.length > 0 ? primaryUserItems : newTurnItems.filter((x) => x.role === 'user');
    playerUserText = fallbackUserItems.map((x) => x.text).join('\n\n');
    for (const item of newTurnItems) {
      bodyParts.push(item.text);
    }
  } else if (delta.length > 0) {
    // 典型场景：玩家未发新 user 楼层，直接点击了「继续生成（Continue）」，此时 delta 里只有上一轮新增的 assistant 楼层
    playerUserText = '[请紧接上文自然续写]';
    bodyParts.push(playerUserText);
  } else {
    // 罕见场景：玩家删除了末尾若干楼层回退到更早状态重新生成
    playerUserText = analyzed.playerUserText;
    bodyParts.push(analyzed.userText);
    return {
      isRegenerate: false,
      playerUserText,
      promptBodyText: bodyParts.join('\n\n'),
    };
  }

  // 4. 附带短小精悍的固定尾部破限/格式锚点（如卢克之光 231 字声明 + 尾部 CoT 规则），保证每轮防撞甲与输出格式稳定
  if (tailSuffix.length > 0) {
    const tailText = tailSuffix.map((x) => x.text).join('\n\n');
    if (tailText.length <= MAX_TAIL_ANCHOR_REPEAT_CHARS) {
      bodyParts.push(tailText);
    }
  }

  const promptBodyText = bodyParts.join('\n\n');
  if (!playerUserText) {
    playerUserText = promptBodyText;
  }

  return {
    isRegenerate: false,
    playerUserText,
    promptBodyText,
  };
}

export function foldMessages(messages, hasLiveSession) {
  const analyzed = analyzeMessages(messages);
  if (hasLiveSession) {
    return { systemPrompt: '', userText: analyzed.userText };
  }
  return { systemPrompt: analyzed.systemPrompt, userText: analyzed.userText };
}

export class SessionPool {
  /**
   * @param {object} options
   * @param {string} [options.agyPath]
   * @param {string} options.workspacesRoot
   * @param {number} [options.idleTimeoutMs]
   * @param {number} [options.turnTimeoutMs]
   * @param {boolean} [options.includeThoughts]
   * @param {boolean} [options.autoRebuildOnEdit]
   * @param {boolean} [options.injectWorldbookDelta]
   * @param {boolean} [options.useSandbox]
   * @param {string} [options.proxyUrl]
   * @param {(level: string, event: string, meta?: object) => void} [options.log]
   */
  constructor(options) {
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.workspacesRoot = options.workspacesRoot;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 300 * 1000;
    this.includeThoughts = Boolean(options.includeThoughts);
    // 默认开启「删楼 / 撤回改词 / 重Roll / 新开对话」时间线回退自动重建（零误伤正常续聊缓存，彻底防止模型记住已删剧情）
    this.autoRebuildOnRewind = options.autoRebuildOnRewind !== false;
    // 默认关闭前文微变强制重建，防止酒馆深度注入（@Depth）与提示词正则误杀缓存
    this.autoRebuildOnEdit = Boolean(options.autoRebuildOnEdit);
    this.injectWorldbookDelta = options.injectWorldbookDelta !== false;
    this.useSandbox = options.useSandbox !== false;
    this.proxyUrl = normalizeProxyUrl(options.proxyUrl || '');
    this.log = options.log || (() => {});

    /** @type {Map<string, any>} */
    this.sessions = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this.chatQueues = new Map();
    /** @type {Promise<unknown>} */
    this.globalQueue = Promise.resolve();
    this.disposed = false;

    this.latestTier = null;
    /** @type {Array<{ts: string, code: string, message: string}>} */
    this.warnings = [];
    this.lastTurnMetrics = null;
    this.totals = {
      turns: 0,
      reusedTurns: 0,
      rebuiltTurns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
      byModel: {},
    };

    this.reapTimer = setInterval(() => {
      this.reapIdleSessions().catch((err) => {
        this.log('WARN', 'session_reap_error', { error: err.message });
      });
    }, 60_000);
    this.reapTimer.unref?.();
  }

  /**
   * 记录耗额诊断告警（去重保留最近 5 条，供前端面板直接提示用户优化设置）。
   * @param {string} code
   * @param {string} message
   */
  addWarning(code, message) {
    const existingIdx = this.warnings.findIndex((w) => w.code === code);
    const item = { ts: new Date().toISOString(), code, message };
    if (existingIdx >= 0) {
      this.warnings.splice(existingIdx, 1);
    }
    this.warnings.unshift(item);
    if (this.warnings.length > 5) {
      this.warnings.length = 5;
    }
  }

  clearWarnings() {
    this.warnings = [];
  }

  /**
   * 运行期动态调整配置（无需重启 SillyTavern）。
   */
  updateConfig(patch = {}) {
    if (typeof patch.turnTimeoutSeconds === 'number' && Number.isFinite(patch.turnTimeoutSeconds)) {
      const clamped = Math.max(30, Math.min(900, Math.round(patch.turnTimeoutSeconds)));
      this.turnTimeoutMs = clamped * 1000;
    }
    if (typeof patch.includeThoughts === 'boolean') {
      this.includeThoughts = patch.includeThoughts;
      for (const entry of this.sessions.values()) {
        entry.client.includeThoughts = patch.includeThoughts;
      }
    }
    if (typeof patch.autoRebuildOnRewind === 'boolean') {
      this.autoRebuildOnRewind = patch.autoRebuildOnRewind;
    }
    if (typeof patch.autoRebuildOnEdit === 'boolean') {
      this.autoRebuildOnEdit = patch.autoRebuildOnEdit;
    }
    if (typeof patch.injectWorldbookDelta === 'boolean') {
      this.injectWorldbookDelta = patch.injectWorldbookDelta;
    }
    if (typeof patch.proxyUrl === 'string') {
      this.proxyUrl = normalizeProxyUrl(patch.proxyUrl);
    }
    this.log('INFO', 'session_pool_config_updated', {
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnRewind: this.autoRebuildOnRewind,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      hasCustomProxy: Boolean(this.proxyUrl),
    });
  }

  /**
   * 手动重置指定 chatKey 或全部活跃会话。
   * @param {string} [chatKey]
   */
  async resetSessions(chatKey = '') {
    return this.#runWithGlobalLock(async () => {
      const targets = [];
      if (chatKey) {
        const entry = this.sessions.get(chatKey);
        if (entry) {
          this.sessions.delete(chatKey);
          targets.push(entry);
        }
      } else {
        for (const entry of this.sessions.values()) {
          targets.push(entry);
        }
        this.sessions.clear();
      }

      await Promise.allSettled(targets.map((entry) => entry.client.close()));
      this.log('INFO', 'sessions_reset', {
        target: chatKey || 'all',
        closedCount: targets.length,
      });
      return { closedCount: targets.length };
    });
  }

  runChatTurn({ messages, model, onStart, onChunk, signal }) {
    if (this.disposed) {
      return Promise.reject(new Error('SessionPool has been shut down'));
    }

    const chatKey = computeChatKey(messages);

    const task = async () => {
      if (signal?.aborted) {
        return {
          chatKey,
          text: '',
          stopReason: 'cancelled',
          finishReason: 'stop',
          usage: null,
          timedOut: false,
          aborted: true,
          permissionDeniedCount: 0,
        };
      }

      return this.#runWithGlobalLock(() =>
        this.#executeTurn(chatKey, messages, model, { onStart, onChunk, signal }),
      );
    };

    const prevChatChain = this.chatQueues.get(chatKey) || Promise.resolve();
    const nextChatChain = prevChatChain.then(task, task);
    const trackedChain = nextChatChain
      .catch(() => {})
      .finally(() => {
        if (this.chatQueues.get(chatKey) === trackedChain) {
          this.chatQueues.delete(chatKey);
        }
      });
    this.chatQueues.set(chatKey, trackedChain);

    return nextChatChain;
  }

  async reapIdleSessions() {
    if (this.disposed) return;
    const now = Date.now();
    const expired = [];

    for (const [chatKey, entry] of this.sessions) {
      if (!entry.busy && now - entry.lastActiveAt > this.idleTimeoutMs) {
        expired.push([chatKey, entry]);
      }
    }

    for (const [chatKey, entry] of expired) {
      if (this.sessions.get(chatKey) !== entry) continue;
      this.sessions.delete(chatKey);
      this.log('INFO', 'session_idle_reaped', {
        chatKey,
        sessionId: entry.client.sessionId,
        idleMs: now - entry.lastActiveAt,
      });
      await entry.client.close();
    }
  }

  getStats() {
    const items = [];
    for (const [chatKey, entry] of this.sessions) {
      items.push({
        chatKey,
        sessionId: entry.client.sessionId,
        pid: entry.client.child?.pid ?? null,
        model: entry.client.currentModel,
        busy: entry.busy,
        turnCount: entry.turnCount,
        createdAt: new Date(entry.createdAt).toISOString(),
        lastActiveAt: new Date(entry.lastActiveAt).toISOString(),
        contextWindow: entry.client.contextWindow,
        lastUsage: entry.lastUsage || null,
      });
    }
    return {
      activeSessions: items.length,
      queuedChats: this.chatQueues.size,
      idleTimeoutMinutes: Math.round(this.idleTimeoutMs / 60_000),
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnRewind: this.autoRebuildOnRewind,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      tier: this.latestTier,
      warnings: this.warnings,
      lastTurnMetrics: this.lastTurnMetrics,
      totals: this.totals,
      sessions: items,
    };
  }

  async closeAll() {
    this.disposed = true;
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }

    const entries = [...this.sessions.values()];
    this.sessions.clear();

    await Promise.allSettled(entries.map((entry) => entry.client.close()));
    this.log('INFO', 'session_pool_closed', { closedCount: entries.length });
  }

  #runWithGlobalLock(fn) {
    const next = this.globalQueue.then(fn, fn);
    this.globalQueue = next.catch(() => {});
    return next;
  }

  #recordUsage(model, usage, { reused, rebuilt }) {
    if (!usage || typeof usage !== 'object') return;
    const input = Number(usage.inputTokens || 0);
    const output = Number(usage.outputTokens || 0);
    const cached = Number(usage.cachedReadTokens || 0);
    const thought = Number(usage.thoughtTokens || 0);
    const total = Number(usage.totalTokens || input + output);

    this.totals.turns += 1;
    if (reused) this.totals.reusedTurns += 1;
    if (rebuilt) this.totals.rebuiltTurns += 1;
    this.totals.inputTokens += input;
    this.totals.outputTokens += output;
    this.totals.cachedReadTokens += cached;
    this.totals.thoughtTokens += thought;
    this.totals.totalTokens += total;

    const promptTotal = input + cached;
    this.lastTurnMetrics = {
      ts: new Date().toISOString(),
      model: model || 'default',
      reused,
      rebuilt,
      inputTokens: input,
      cachedReadTokens: cached,
      outputTokens: output,
      thoughtTokens: thought,
      cacheHitPercent: promptTotal > 0 ? Math.round((cached / promptTotal) * 1000) / 10 : 0,
    };

    if (thought >= 5000 || output >= 10000) {
      this.addWarning(
        'high_output_burn',
        `最近一轮输出了 ${output.toLocaleString()} Token（含思考 ${thought.toLocaleString()}），输出单价远高于输入缓存。若掉额度过快，建议切到 -medium 或 -low 模型档位。`,
      );
    }

    const key = model || 'default';
    if (!this.totals.byModel[key]) {
      this.totals.byModel[key] = {
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        thoughtTokens: 0,
        totalTokens: 0,
      };
    }
    const bucket = this.totals.byModel[key];
    bucket.turns += 1;
    bucket.inputTokens += input;
    bucket.outputTokens += output;
    bucket.cachedReadTokens += cached;
    bucket.thoughtTokens += thought;
    bucket.totalTokens += total;
  }

  #hasHistoryDiverged(entry, analyzed) {
    const incomingPrior = analyzed.priorUserHashes;
    const recordedSent = entry.sentUserHashes;

    if (incomingPrior.length === 0) {
      return false;
    }

    const overlap = Math.min(incomingPrior.length, recordedSent.length);
    for (let i = 0; i < overlap; i++) {
      if (incomingPrior[i] !== recordedSent[i]) {
        return true;
      }
    }

    if (
      analyzed.playerUserText === entry.lastPlayerUserText &&
      incomingPrior.length === entry.priorUserCountAtLastTurn
    ) {
      return false;
    }

    if (incomingPrior.length < entry.priorUserCountAtLastTurn) {
      return true;
    }

    return false;
  }

  /**
   * 按段落级去重提取真正新增的小体积动态世界书片段，绝不重复注入带时间戳微变的大段主预设。
   */
  #extractWorldbookDelta(entry, systemSegments) {
    const freshParagraphs = [];
    let totalChars = 0;

    for (const seg of systemSegments) {
      for (const para of splitIntoParagraphs(seg)) {
        const fp = sha256Short(normalizeParagraphForFingerprint(para));
        if (entry.knownParagraphHashes.has(fp)) continue;
        entry.knownParagraphHashes.add(fp);

        // 单段超过 4000 字通常是合并后的大预设块被动态宏改写，跳过以防污染上下文
        if (para.length > MAX_DELTA_SEGMENT_CHARS) {
          continue;
        }
        totalChars += para.length;
        freshParagraphs.push(para);
      }
    }

    if (freshParagraphs.length === 0) {
      return { text: '', count: 0 };
    }

    if (totalChars > MAX_DELTA_TOTAL_CHARS) {
      this.log('WARN', 'worldbook_delta_too_large_skipped', {
        chatKey: entry.chatKey,
        paragraphs: freshParagraphs.length,
        totalChars,
      });
      return { text: '', count: 0 };
    }

    return {
      text: freshParagraphs.join('\n\n'),
      count: freshParagraphs.length,
    };
  }

  async #executeTurn(chatKey, messages, model, { onStart, onChunk, signal }) {
    if (signal?.aborted) {
      return {
        chatKey,
        text: '',
        stopReason: 'cancelled',
        finishReason: 'stop',
        usage: null,
        timedOut: false,
        aborted: true,
        permissionDeniedCount: 0,
      };
    }

    const startedAt = Date.now();
    const analyzed = analyzeMessages(messages);

    if (analyzed.isSingleMergedUserMessage) {
      this.addWarning(
        'single_user_postprocessing',
        '检测到酒馆将数万字设定合并成了单条 user 消息（无 system 分离），会严重破坏缓存并重复消耗额度！请到「插头图标 → 提示词后处理（Prompt Post-Processing）」改为 None 或 Merge contiguous roles。',
      );
    }

    let entry = this.sessions.get(chatKey);
    let rebuilt = false;

    if (entry && !entry.client.isAlive()) {
      this.sessions.delete(chatKey);
      entry = undefined;
    }

    // 1. 默认智能检测「删楼 / 删掉模型回复改上一句重发 / 重Roll / 新开对话」：
    //    正常往下续聊每一轮都会新增一条历史 assistant 楼层（100% 死保缓存，不受 @Depth 或 hide 插件影响）；
    //    一旦上一轮模型已生成过回合但未出现在本轮历史中，立即自动重建干净会话，彻底杜绝记住已删剧情。
    if (entry && this.autoRebuildOnRewind && !didTimelineAdvance(entry, analyzed)) {
      this.sessions.delete(chatKey);
      this.log('INFO', 'session_rebuilding_timeline_rewound', {
        chatKey,
        oldSessionId: entry.client.sessionId,
        prevAssistantFloors: entry.lastChatAssistantCount,
        currAssistantFloors: analyzed.chatAssistantHashes.length,
      });
      await entry.client.close();
      entry = undefined;
      rebuilt = true;
    }

    // 2. 可选严格模式：仅当用户显式开启 autoRebuildOnEdit 时，连更早楼层的细微字词变动也强制销毁重建
    if (entry && this.autoRebuildOnEdit && this.#hasHistoryDiverged(entry, analyzed)) {
      this.sessions.delete(chatKey);
      this.log('INFO', 'session_rebuilding_history_modified', {
        chatKey,
        oldSessionId: entry.client.sessionId,
      });
      await entry.client.close();
      entry = undefined;
      rebuilt = true;
    }

    const reused = Boolean(entry);

    if (!entry) {
      const cwd = path.join(this.workspacesRoot, chatKey);
      const client = new AcpClient({
        agyPath: this.agyPath,
        cwd,
        chatKey,
        includeThoughts: this.includeThoughts,
        useSandbox: this.useSandbox,
        proxyUrl: this.proxyUrl,
        log: this.log,
      });

      const knownParagraphHashes = new Set();
      for (const seg of analyzed.systemSegments) {
        for (const para of splitIntoParagraphs(seg)) {
          knownParagraphHashes.add(sha256Short(normalizeParagraphForFingerprint(para)));
        }
      }

      // 若首轮遇到 Single user message 超长单消息，将前部设定剥入 systemPrompt 便于后续复用缓存
      let initialSystemPrompt = analyzed.systemPrompt;
      let initialFirstTurnUser = analyzed.userText;
      if (analyzed.isSingleMergedUserMessage && analyzed.userText.length > 4000) {
        const splitPos = analyzed.userText.lastIndexOf('\n\n', analyzed.userText.length - 400);
        if (splitPos > 2000) {
          initialSystemPrompt = analyzed.userText.slice(0, splitPos);
          initialFirstTurnUser = analyzed.userText.slice(splitPos + 2);
        }
      }

      const createdEntry = {
        chatKey,
        client,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastPlayerUserText: null,
        lastPromptBodyText: null,
        prevNonSystemSeq: null,
        lastRawSingleUserText: null,
        priorUserCountAtLastTurn: 0,
        lastChatAssistantCount: analyzed.chatAssistants.length,
        lastChatAssistantCoreHash: analyzed.lastChatAssistantCoreHash,
        seenChatAssistantHashes: new Set(analyzed.chatAssistantHashes),
        seenChatAssistantCoreHashes: new Set(analyzed.chatAssistants.map((a) => a.coreHash)),
        hasCompletedAnyTurn: false,
        lastTurnWasAborted: false,
        sentUserHashes: [...analyzed.priorUserHashes],
        knownParagraphHashes,
        turnCount: 0,
        busy: true,
        lastUsage: null,
        pendingInitialUserOverride:
          initialFirstTurnUser !== analyzed.userText ? initialFirstTurnUser : null,
      };

      const evictSelf = () => {
        if (this.sessions.get(chatKey) === createdEntry) {
          this.sessions.delete(chatKey);
          this.log('WARN', 'session_evicted_for_self_heal', {
            chatKey,
            sessionId: client.sessionId,
          });
        }
      };

      client.on('exit', evictSelf);
      client.on('error', evictSelf);

      try {
        await client.start();
        await client.newSession({ systemPrompt: initialSystemPrompt });
      } catch (err) {
        if (err && typeof err === 'object' && !err.stderrHint && client.recentStderr) {
          err.stderrHint = client.recentStderr;
        }
        await client.close();
        if (this.useSandbox && process.platform !== 'win32') {
          this.log('WARN', 'sandbox_unavailable_fallback', {
            chatKey,
            error: err.message,
          });
          this.useSandbox = false;
          return this.#executeTurn(chatKey, messages, model, { onStart, onChunk, signal });
        }
        throw err;
      }

      if (client.tier) {
        this.latestTier = client.tier;
      }

      this.sessions.set(chatKey, createdEntry);
      entry = createdEntry;
    } else {
      entry.busy = true;
      entry.lastActiveAt = Date.now();
    }

    let isRegenerate = false;
    let effectivePlayerUserText = analyzed.playerUserText;
    let promptBodyText = entry.pendingInitialUserOverride || analyzed.userText;
    entry.pendingInitialUserOverride = null;

    if (reused) {
      const resolved = resolveReusedTurnDelta(entry, analyzed);
      isRegenerate = resolved.isRegenerate;
      effectivePlayerUserText = resolved.playerUserText;
      promptBodyText = resolved.promptBodyText;
    }

    if (isRegenerate) {
      this.log('INFO', 'session_regenerate_detected', {
        chatKey,
        sessionId: entry.client.sessionId,
      });
    }

    let promptText = promptBodyText;

    // 若用户在 Single user message 模式下连续对话，自动裁掉公共长前缀避免滚雪球重复发 8 万字
    if (
      reused &&
      analyzed.isSingleMergedUserMessage &&
      typeof entry.lastRawSingleUserText === 'string' &&
      entry.lastRawSingleUserText.length > 3000
    ) {
      const commonLen = longestCommonPrefixLength(entry.lastRawSingleUserText, analyzed.userText);
      if (commonLen > 3000 && commonLen < analyzed.userText.length) {
        promptText = analyzed.userText.slice(commonLen).trim() || analyzed.userText.slice(-2000);
      }
    }

    let deltaWorldbookCount = 0;
    if (reused && this.injectWorldbookDelta && analyzed.systemSegments.length > 0) {
      const delta = this.#extractWorldbookDelta(entry, analyzed.systemSegments);
      if (delta.count > 0 && delta.text) {
        deltaWorldbookCount = delta.count;
        promptText = `[补充设定/动态世界书]\n${delta.text}\n\n${promptText}`;
        this.log('INFO', 'session_worldbook_delta_injected', {
          chatKey,
          sessionId: entry.client.sessionId,
          deltaSegments: delta.count,
          deltaChars: delta.text.length,
        });
      }
    }

    try {
      if (model) {
        if (reused && entry.client.currentModel && entry.client.currentModel !== model) {
          this.addWarning(
            'model_switch_cache_miss',
            `会话中途从 ${entry.client.currentModel} 切换到了 ${model}，跨模型无法共享云端 KV 缓存，本轮会重新预热上下文。`,
          );
        }
        await entry.client.setModel(model);
      }

      if (typeof onStart === 'function') {
        onStart({
          chatKey,
          sessionId: entry.client.sessionId,
          reused,
          rebuilt,
        });
      }

      const turnResult = await entry.client.prompt(promptText, {
        onChunk,
        timeoutMs: this.turnTimeoutMs,
        includeThoughts: this.includeThoughts,
        signal,
      });

      entry.turnCount += 1;
      entry.hasCompletedAnyTurn = true;
      entry.lastTurnWasAborted = Boolean(turnResult.aborted || turnResult.stopReason === 'cancelled');
      entry.lastChatAssistantCount = analyzed.chatAssistants.length;
      entry.lastChatAssistantCoreHash = analyzed.lastChatAssistantCoreHash;
      for (const a of analyzed.chatAssistants) {
        entry.seenChatAssistantHashes.add(a.hash);
        entry.seenChatAssistantCoreHashes.add(a.coreHash);
      }
      entry.lastPlayerUserText = effectivePlayerUserText;
      entry.lastPromptBodyText = promptBodyText;
      entry.prevNonSystemSeq = analyzed.nonSystemSeq;
      if (analyzed.isSingleMergedUserMessage) {
        entry.lastRawSingleUserText = analyzed.userText;
      }
      entry.priorUserCountAtLastTurn = analyzed.priorUserHashes.length;
      if (!isRegenerate) {
        entry.sentUserHashes = [
          ...analyzed.priorUserHashes,
          sha256Short(normalizeParagraphForFingerprint(effectivePlayerUserText)),
        ];
      }
      entry.lastActiveAt = Date.now();
      entry.lastUsage = turnResult.usage;

      this.#recordUsage(model || entry.client.currentModel || 'default', turnResult.usage, {
        reused,
        rebuilt,
      });

      this.log('INFO', 'session_turn_completed', {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        isRegenerate,
        deltaWorldbookCount,
        model: model || entry.client.currentModel || 'default',
        promptCharsSent: promptText.length,
        userChars: effectivePlayerUserText.length,
        replyChars: turnResult.text.length,
        permissionDeniedCount: turnResult.permissionDeniedCount || 0,
        stopReason: turnResult.stopReason,
        finishReason: turnResult.finishReason,
        durationMs: Date.now() - startedAt,
        usage: turnResult.usage,
      });

      return {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        ...turnResult,
      };
    } catch (err) {
      this.log('ERROR', 'session_turn_failed', {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
      if (!entry.client.isAlive()) {
        if (this.sessions.get(chatKey) === entry) {
          this.sessions.delete(chatKey);
        }
      }
      throw err;
    } finally {
      entry.busy = false;
      entry.lastActiveAt = Date.now();
    }
  }
}
