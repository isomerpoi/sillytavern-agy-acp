// SillyTavern 服务端插件入口：单用户守卫、启动/关闭本地 HTTP 桥，挂载状态、官方额度查询、重置与运行期调参路由
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getConfigValue } from '../../src/util.js';
import {
  createLogger,
  createModelRegistry,
  DEFAULT_AGY_PATH,
  fetchAgyQuota,
  isAndroidPlatform,
  normalizeProxyUrl,
} from './acp.js';
import { createBridgeServer } from './bridge.js';
import { SessionPool } from './sessions.js';
import { createPluginUpdater } from './updater.js';

const PLUGIN_VERSION = '1.1.14';
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(PLUGIN_DIR, 'agy-acp.log');
const CONFIG_FILE = path.join(PLUGIN_DIR, 'runtime-config.json');
const WORKSPACES_ROOT = path.join(PLUGIN_DIR, 'workspaces');
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.AGY_ACP_PORT || 8770);
const AGY_PATH = process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH;
const IDLE_MINUTES = Number(process.env.AGY_ACP_IDLE_MINUTES || 30);
const DEFAULT_TURN_TIMEOUT_SECONDS = Number(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS || 300);
const DEFAULT_INCLUDE_THOUGHTS = process.env.AGY_ACP_INCLUDE_THOUGHTS === '1';
const DEFAULT_INLINE_ERRORS = process.env.AGY_ACP_INLINE_ERRORS !== '0';
const DEFAULT_REWIND_REBUILD = process.env.AGY_ACP_REWIND_REBUILD !== '0';
const DEFAULT_KEEP_REROLL_CACHE = process.env.AGY_ACP_KEEP_REROLL_CACHE === '1';
const DEFAULT_AUTO_REBUILD = process.env.AGY_ACP_AUTO_REBUILD === '1';
const DEFAULT_WORLDBOOK_DELTA = process.env.AGY_ACP_WORLDBOOK_DELTA !== '0';
const DEFAULT_PROXY_URL = normalizeProxyUrl(process.env.AGY_ACP_PROXY || '');
const HEARTBEAT_MS = Math.max(5, Number(process.env.AGY_ACP_HEARTBEAT_SECONDS || 10)) * 1000;

const QUOTA_AUTO_TTL_MS = 5 * 60 * 1000;
const QUOTA_MIN_COOLDOWN_MS = 15 * 1000;

export const info = {
  id: 'agy-acp',
  name: 'AGY ACP Bridge',
  description: 'Exposes local Google Antigravity (agy acp) as a localhost-only OpenAI-compatible endpoint with official quota inspection for SillyTavern.',
};

const log = createLogger(LOG_FILE);

function loadPersistedConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePersistedConfig(cfg) {
  try {
    const payload = {
      agent: cfg.agent,
      turnTimeoutSeconds: cfg.turnTimeoutSeconds,
      includeThoughts: cfg.includeThoughts,
      inlineErrors: cfg.inlineErrors,
      autoRebuildOnRewind: cfg.autoRebuildOnRewind,
      keepCacheOnReroll: cfg.keepCacheOnReroll,
      autoRebuildOnEdit: cfg.autoRebuildOnEdit,
      injectWorldbookDelta: cfg.injectWorldbookDelta,
      proxyUrl: cfg.proxyUrl,
    };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } catch (err) {
    log('WARN', 'persist_config_failed', { error: err.message });
  }
}

const savedCfg = loadPersistedConfig();

let sessionPool = null;
let bridge = null;
let modelRegistry = null;
let pluginUpdater = null;
let runtimeConfig = {
  agent: typeof savedCfg.agent === 'string' ? savedCfg.agent : '',
  turnTimeoutSeconds:
    typeof savedCfg.turnTimeoutSeconds === 'number' && Number.isFinite(savedCfg.turnTimeoutSeconds)
      ? Math.max(30, Math.min(900, Math.round(savedCfg.turnTimeoutSeconds)))
      : Math.max(30, DEFAULT_TURN_TIMEOUT_SECONDS),
  includeThoughts:
    typeof savedCfg.includeThoughts === 'boolean' ? savedCfg.includeThoughts : DEFAULT_INCLUDE_THOUGHTS,
  inlineErrors:
    typeof savedCfg.inlineErrors === 'boolean' ? savedCfg.inlineErrors : DEFAULT_INLINE_ERRORS,
  autoRebuildOnRewind:
    typeof savedCfg.autoRebuildOnRewind === 'boolean'
      ? savedCfg.autoRebuildOnRewind
      : DEFAULT_REWIND_REBUILD,
  keepCacheOnReroll:
    typeof savedCfg.keepCacheOnReroll === 'boolean'
      ? savedCfg.keepCacheOnReroll
      : DEFAULT_KEEP_REROLL_CACHE,
  autoRebuildOnEdit:
    typeof savedCfg.autoRebuildOnEdit === 'boolean' ? savedCfg.autoRebuildOnEdit : DEFAULT_AUTO_REBUILD,
  injectWorldbookDelta:
    typeof savedCfg.injectWorldbookDelta === 'boolean'
      ? savedCfg.injectWorldbookDelta
      : DEFAULT_WORLDBOOK_DELTA,
  proxyUrl: DEFAULT_PROXY_URL || normalizeProxyUrl(savedCfg.proxyUrl || ''),
  heartbeatSeconds: Math.round(HEARTBEAT_MS / 1000),
};
let quotaCache = null;
let quotaFetchedAtMs = 0;
let quotaInFlight = null;

let pluginState = {
  ok: false,
  running: false,
  startedAt: null,
  reason: 'uninitialized',
  message: 'Plugin has not initialized yet.',
};

async function getQuotaSnapshot({ force = false } = {}) {
  const now = Date.now();
  const ageMs = now - quotaFetchedAtMs;

  if (quotaCache && quotaCache.ok) {
    if (!force && ageMs < QUOTA_AUTO_TTL_MS) {
      return { ...quotaCache, cached: true, ageSeconds: Math.round(ageMs / 1000) };
    }
    if (force && ageMs < QUOTA_MIN_COOLDOWN_MS) {
      return {
        ...quotaCache,
        cached: true,
        cooldown: true,
        ageSeconds: Math.round(ageMs / 1000),
      };
    }
  }

  if (!quotaInFlight) {
    quotaInFlight = fetchAgyQuota(AGY_PATH, log, runtimeConfig.proxyUrl)
      .then((res) => {
        if (res.ok || !quotaCache) {
          quotaCache = res;
          if (res.ok) {
            quotaFetchedAtMs = Date.now();
          }
        }
        return res;
      })
      .finally(() => {
        quotaInFlight = null;
      });
  }

  const fresh = await quotaInFlight;
  return { ...fresh, cached: false, ageSeconds: 0 };
}

/**
 * SillyTavern 插件初始化入口。
 * @param {import('express').Router} router 挂载于 `/api/plugins/agy-acp`
 */
export async function init(router) {
  modelRegistry = createModelRegistry({
    agyPath: AGY_PATH,
    getProxyUrl: () => runtimeConfig.proxyUrl,
    log,
  });

  pluginUpdater = createPluginUpdater({
    pluginDir: PLUGIN_DIR,
    currentVersion: PLUGIN_VERSION,
    edition: 'standard',
    getProxyUrl: () => runtimeConfig.proxyUrl,
    isBusy: () => Boolean(sessionPool && sessionPool.getStats().sessions.some((s) => s.busy)),
    log,
  });

  router.get('/status', (_req, res) => {
    const modelSnap = modelRegistry.getSnapshot();
    modelRegistry.refresh({ maxAgeMs: 5 * 60 * 1000, background: true }).catch(() => {});
    res.json({
      plugin: info.id,
      version: PLUGIN_VERSION,
      ...pluginState,
      bridgeUrl: `http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1`,
      modelsCount: modelSnap.models.length,
      models: modelSnap.models,
      modelsSource: modelSnap.source,
      modelsFetchedAt: modelSnap.fetchedAt,
      config: { ...runtimeConfig },
      tier: sessionPool?.latestTier || null,
      pool: sessionPool ? sessionPool.getStats() : null,
      update: pluginUpdater ? pluginUpdater.getStatus() : null,
      quota: quotaCache
        ? {
            ...quotaCache,
            ageSeconds: quotaFetchedAtMs ? Math.round((Date.now() - quotaFetchedAtMs) / 1000) : null,
          }
        : null,
    });
  });

  router.get('/agents', async (_req, res) => {
    if (!sessionPool) return res.sendStatus(503);
    return res.json(await sessionPool.listAgents());
  });

  router.get('/models', async (req, res) => {
    try {
      const force = req.query?.force === '1' || req.query?.force === 'true';
      const snap = await modelRegistry.refresh({ force });
      return res.json(snap);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Models query failed' });
    }
  });

  router.get('/update/check', async (req, res) => {
    try {
      const force = req.query?.force === '1' || req.query?.force === 'true';
      const result = await pluginUpdater.checkForUpdates({ force });
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Update check failed' });
    }
  });

  router.post('/update/apply', async (req, res) => {
    try {
      const force = Boolean(req.body?.force);
      const result = await pluginUpdater.applyUpdate({ force });
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, updated: false, error: err?.message || 'Update apply failed' });
    }
  });

  router.get('/quota', async (req, res) => {
    try {
      if (!pluginState.running) {
        return res.status(503).json({
          ok: false,
          error: pluginState.message || 'AGY ACP Bridge is not running',
        });
      }
      const force = req.query?.force === '1' || req.query?.force === 'true';
      const snapshot = await getQuotaSnapshot({ force });
      return res.json({
        ...snapshot,
        tier: sessionPool?.latestTier || null,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Quota query failed' });
    }
  });

  router.post('/reset', async (req, res) => {
    try {
      if (!sessionPool) {
        return res.status(503).json({ ok: false, error: 'Session pool is not active' });
      }
      if (req.body?.clearWarnings) {
        sessionPool.clearWarnings();
        return res.json({ ok: true, clearedWarnings: true });
      }
      const chatKey = typeof req.body?.chatKey === 'string' ? req.body.chatKey.trim() : '';
      const result = await sessionPool.resetSessions(chatKey);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Reset failed' });
    }
  });

  function applyRuntimeConfigPatch(body = {}) {
    const prevProxy = runtimeConfig.proxyUrl;
    if (typeof body.agent === 'string') {
      sessionPool.setAgent(body.agent);
      runtimeConfig.agent = body.agent;
    }

    if (typeof body.turnTimeoutSeconds === 'number' && Number.isFinite(body.turnTimeoutSeconds)) {
      runtimeConfig.turnTimeoutSeconds = Math.max(30, Math.min(900, Math.round(body.turnTimeoutSeconds)));
    }
    if (typeof body.includeThoughts === 'boolean') {
      runtimeConfig.includeThoughts = body.includeThoughts;
    }
    if (typeof body.inlineErrors === 'boolean') {
      runtimeConfig.inlineErrors = body.inlineErrors;
    }
    if (typeof body.autoRebuildOnRewind === 'boolean') {
      runtimeConfig.autoRebuildOnRewind = body.autoRebuildOnRewind;
    }
    if (typeof body.keepCacheOnReroll === 'boolean') {
      runtimeConfig.keepCacheOnReroll = body.keepCacheOnReroll;
    }
    if (typeof body.autoRebuildOnEdit === 'boolean') {
      runtimeConfig.autoRebuildOnEdit = body.autoRebuildOnEdit;
    }
    if (typeof body.injectWorldbookDelta === 'boolean') {
      runtimeConfig.injectWorldbookDelta = body.injectWorldbookDelta;
    }
    if (typeof body.proxyUrl === 'string') {
      runtimeConfig.proxyUrl = normalizeProxyUrl(body.proxyUrl);
    }

    sessionPool.updateConfig({
      turnTimeoutSeconds: runtimeConfig.turnTimeoutSeconds,
      includeThoughts: runtimeConfig.includeThoughts,
      autoRebuildOnRewind: runtimeConfig.autoRebuildOnRewind,
      keepCacheOnReroll: runtimeConfig.keepCacheOnReroll,
      autoRebuildOnEdit: runtimeConfig.autoRebuildOnEdit,
      injectWorldbookDelta: runtimeConfig.injectWorldbookDelta,
      proxyUrl: runtimeConfig.proxyUrl,
    });

    savePersistedConfig(runtimeConfig);

    // 若修改了代理地址，后台自动重新拉取一次模型与额度以立即生效
    if (runtimeConfig.proxyUrl !== prevProxy) {
      quotaFetchedAtMs = 0;
      modelRegistry.invalidate();
      modelRegistry.refresh({ force: true, background: true }).catch(() => {});
      getQuotaSnapshot({ force: true }).catch(() => {});
    }

    return { ...runtimeConfig };
  }

  router.post('/config', (req, res) => {
    try {
      if (!sessionPool) {
        return res.status(503).json({ ok: false, error: 'Session pool is not active' });
      }
      const updated = applyRuntimeConfigPatch(req.body || {});
      return res.json({ ok: true, config: updated });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Config update failed' });
    }
  });

  // 单用户守卫：严禁多用户模式下共用同一个 AGY 账号
  const enableUserAccounts = Boolean(getConfigValue('enableUserAccounts', false, 'boolean'));
  if (enableUserAccounts) {
    const refusalMessage =
      '拒绝启动 AGY ACP Bridge：检测到 enableUserAccounts=true。多用户会共用同一个 AGY 账号，属服务条款明令禁止的额度共享。';
    log('ERROR', 'single_user_guard_blocked', {
      enableUserAccounts: true,
      reason: refusalMessage,
    });
    pluginState = {
      ok: false,
      running: false,
      startedAt: null,
      reason: 'multi_user_forbidden',
      message: refusalMessage,
    };
    return;
  }

  modelRegistry.refresh({ force: true, background: true }).catch(() => {});

  sessionPool = new SessionPool({
    agyPath: AGY_PATH,
    agent: runtimeConfig.agent,
    workspacesRoot: WORKSPACES_ROOT,
    idleTimeoutMs: Math.max(1, IDLE_MINUTES) * 60 * 1000,
    turnTimeoutMs: runtimeConfig.turnTimeoutSeconds * 1000,
    includeThoughts: runtimeConfig.includeThoughts,
    autoRebuildOnRewind: runtimeConfig.autoRebuildOnRewind,
    keepCacheOnReroll: runtimeConfig.keepCacheOnReroll,
    autoRebuildOnEdit: runtimeConfig.autoRebuildOnEdit,
    injectWorldbookDelta: runtimeConfig.injectWorldbookDelta,
    proxyUrl: runtimeConfig.proxyUrl,
    onModelsDiscovered: (list) => modelRegistry.syncFromSession(list),
    useSandbox: !isAndroidPlatform(),
    log,
  });

  bridge = createBridgeServer({
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    sessionPool,
    getModels: async ({ force = false } = {}) => {
      const snap = await modelRegistry.refresh({ force });
      return snap.models;
    },
    getRuntimeOptions: () => ({
      inlineErrors: runtimeConfig.inlineErrors,
      heartbeatMs: HEARTBEAT_MS,
    }),
    dashboardOptions: {
      version: PLUGIN_VERSION,
      getModelsSnapshot: () => modelRegistry.getSnapshot(),
      refreshModels: (opts) => modelRegistry.refresh(opts),
      getUpdateStatus: () => pluginUpdater.getStatus(),
      checkUpdates: (opts) => pluginUpdater.checkForUpdates(opts),
      applyUpdate: (opts) => pluginUpdater.applyUpdate(opts),
      getConfig: () => ({ ...runtimeConfig }),
      updateConfig: applyRuntimeConfigPatch,
      getQuota: getQuotaSnapshot,
    },
    log,
  });

  try {
    await bridge.start();
    pluginState = {
      ok: true,
      running: true,
      startedAt: new Date().toISOString(),
      reason: 'ok',
      message: `Listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}`,
    };
    console.log(`[agy-acp] v${PLUGIN_VERSION} Bridge listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1`);
    getQuotaSnapshot({ force: false }).catch(() => {});
    const startupUpdateTimer = setTimeout(() => {
      pluginUpdater?.checkForUpdates({ force: false }).catch(() => {});
    }, 10_000);
    startupUpdateTimer.unref?.();
  } catch (err) {
    log('ERROR', 'bridge_listen_failed', {
      host: BRIDGE_HOST,
      port: BRIDGE_PORT,
      code: err.code || null,
      error: err.message,
    });
    await sessionPool.closeAll();
    sessionPool = null;
    bridge = null;
    pluginState = {
      ok: false,
      running: false,
      startedAt: null,
      reason: err.code === 'EADDRINUSE' ? 'port_in_use' : 'listen_error',
      message: `Failed to listen on ${BRIDGE_HOST}:${BRIDGE_PORT}: ${err.message}`,
    };
  }
}

export async function exit() {
  log('INFO', 'plugin_exiting', {});
  try {
    if (bridge) {
      await bridge.close();
      bridge = null;
    }
  } finally {
    if (sessionPool) {
      await sessionPool.closeAll();
      sessionPool = null;
    }
    pluginState = {
      ok: false,
      running: false,
      startedAt: null,
      reason: 'stopped',
      message: 'Plugin has stopped.',
    };
  }
}
