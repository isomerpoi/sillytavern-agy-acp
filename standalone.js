#!/usr/bin/env node
// 独立桥接模式 v1.1.14（专为安卓 Termux 本地桥接 Tavo / OMate / ChatterUI / 酒馆 与 Docker 宿主机设计）：
// 强制仅监听本机回环 127.0.0.1:8770：
// - OpenAI 兼容端点：http://127.0.0.1:8770/v1
// - 手机/桌面本地可视化控制台：http://127.0.0.1:8770/ （支持浏览器「添加到主屏幕」作为本地 App 使用）
// - Windows / macOS Docker Desktop 容器内填：http://host.docker.internal:8770/v1
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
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

const VERSION = '1.1.14';
const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(ROOT_DIR, 'agy-acp.log');
const CONFIG_FILE = path.join(ROOT_DIR, 'runtime-config.json');
const WORKSPACES_ROOT = path.join(ROOT_DIR, 'workspaces');
const HOST = '127.0.0.1';
const PORT = Number(process.env.AGY_ACP_PORT || 8770);
const AGY_PATH = process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH;
const IDLE_MINUTES = Number(process.env.AGY_ACP_IDLE_MINUTES || 30);
const DEFAULT_TURN_TIMEOUT_SECONDS = Math.max(30, Number(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS || 300));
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
let runtimeConfig = {
  agent: typeof savedCfg.agent === 'string' ? savedCfg.agent : '',
  turnTimeoutSeconds:
    typeof savedCfg.turnTimeoutSeconds === 'number' && Number.isFinite(savedCfg.turnTimeoutSeconds)
      ? Math.max(30, Math.min(900, Math.round(savedCfg.turnTimeoutSeconds)))
      : DEFAULT_TURN_TIMEOUT_SECONDS,
  includeThoughts:
    typeof savedCfg.includeThoughts === 'boolean' ? savedCfg.includeThoughts : DEFAULT_INCLUDE_THOUGHTS,
  inlineErrors:
    typeof savedCfg.inlineErrors === 'boolean' ? savedCfg.inlineErrors : DEFAULT_INLINE_ERRORS,
  autoRebuildOnRewind:
    typeof savedCfg.autoRebuildOnRewind === 'boolean' ? savedCfg.autoRebuildOnRewind : DEFAULT_REWIND_REBUILD,
  keepCacheOnReroll:
    typeof savedCfg.keepCacheOnReroll === 'boolean' ? savedCfg.keepCacheOnReroll : DEFAULT_KEEP_REROLL_CACHE,
  autoRebuildOnEdit:
    typeof savedCfg.autoRebuildOnEdit === 'boolean' ? savedCfg.autoRebuildOnEdit : DEFAULT_AUTO_REBUILD,
  injectWorldbookDelta:
    typeof savedCfg.injectWorldbookDelta === 'boolean'
      ? savedCfg.injectWorldbookDelta
      : DEFAULT_WORLDBOOK_DELTA,
  proxyUrl: DEFAULT_PROXY_URL || normalizeProxyUrl(savedCfg.proxyUrl || ''),
  heartbeatSeconds: Math.round(HEARTBEAT_MS / 1000),
};

const modelRegistry = createModelRegistry({
  agyPath: AGY_PATH,
  getProxyUrl: () => runtimeConfig.proxyUrl,
  log,
});
let quotaCache = null;
let quotaFetchedAtMs = 0;
let quotaInFlight = null;

async function getQuotaSnapshot({ force = false } = {}) {
  const now = Date.now();
  const ageMs = now - quotaFetchedAtMs;

  if (quotaCache && quotaCache.ok) {
    if (!force && ageMs < QUOTA_AUTO_TTL_MS) {
      return { ...quotaCache, cached: true, ageSeconds: Math.round(ageMs / 1000) };
    }
    if (force && ageMs < QUOTA_MIN_COOLDOWN_MS) {
      return { ...quotaCache, cached: true, cooldown: true, ageSeconds: Math.round(ageMs / 1000) };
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

modelRegistry.refresh({ force: true, background: true }).catch(() => {});

const sessionPool = new SessionPool({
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

const pluginUpdater = createPluginUpdater({
  pluginDir: ROOT_DIR,
  currentVersion: VERSION,
  edition: 'standard',
  getProxyUrl: () => runtimeConfig.proxyUrl,
  isBusy: () => sessionPool.getStats().sessions.some((s) => s.busy),
  log,
});

function applyConfigPatch(body = {}) {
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

  if (runtimeConfig.proxyUrl !== prevProxy) {
    quotaFetchedAtMs = 0;
    modelRegistry.invalidate();
    modelRegistry.refresh({ force: true, background: true }).catch(() => {});
    getQuotaSnapshot({ force: true }).catch(() => {});
  }

  return { ...runtimeConfig };
}

const bridge = createBridgeServer({
  host: HOST,
  port: PORT,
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
    version: VERSION,
    getModelsSnapshot: () => modelRegistry.getSnapshot(),
    refreshModels: (opts) => modelRegistry.refresh(opts),
    getUpdateStatus: () => pluginUpdater.getStatus(),
    checkUpdates: (opts) => pluginUpdater.checkForUpdates(opts),
    applyUpdate: (opts) => pluginUpdater.applyUpdate(opts),
    getConfig: () => ({ ...runtimeConfig }),
    updateConfig: applyConfigPatch,
    getQuota: getQuotaSnapshot,
  },
  log,
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[agy-acp standalone] Received ${signal}, shutting down...`);
  try {
    await bridge.close();
  } finally {
    await sessionPool.closeAll();
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

await bridge.start();
getQuotaSnapshot({ force: false }).catch(() => {});
const startupUpdateTimer = setTimeout(() => {
  pluginUpdater.checkForUpdates({ force: false }).catch(() => {});
}, 10_000);
startupUpdateTimer.unref?.();
console.log(`[agy-acp standalone] v${VERSION} listening strictly on http://${HOST}:${PORT}`);
console.log(`  - Web Console (Mobile / Desktop): http://127.0.0.1:${PORT}/`);
console.log(`  - OpenAI Compatible API Base URL: http://127.0.0.1:${PORT}/v1`);
console.log(`  - Docker Desktop Container URL:   http://host.docker.internal:${PORT}/v1`);
