#!/usr/bin/env node
// 宿主机独立桥接模式（专为 Docker 版 SillyTavern 设计）：
// 在安装了官方 agy 的宿主机直接运行 `node standalone.js`，强制仅监听本机回环 127.0.0.1:8770：
// - Windows / macOS Docker Desktop 容器内填：http://host.docker.internal:8770/v1
// - Linux Docker（--network host）容器内填：http://127.0.0.1:8770/v1
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  createLogger,
  DEFAULT_AGY_PATH,
  FALLBACK_MODELS,
  fetchAgyModels,
  normalizeProxyUrl,
} from './acp.js';
import { createBridgeServer } from './bridge.js';
import { SessionPool } from './sessions.js';

const VERSION = '1.1.7';
const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(ROOT_DIR, 'agy-acp.log');
const WORKSPACES_ROOT = path.join(ROOT_DIR, 'workspaces');
const HOST = '127.0.0.1';
const PORT = Number(process.env.AGY_ACP_PORT || 8770);
const AGY_PATH = process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH;
const IDLE_MINUTES = Number(process.env.AGY_ACP_IDLE_MINUTES || 30);
const TURN_TIMEOUT_SECONDS = Math.max(30, Number(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS || 300));
const INCLUDE_THOUGHTS = process.env.AGY_ACP_INCLUDE_THOUGHTS === '1';
const INLINE_ERRORS = process.env.AGY_ACP_INLINE_ERRORS !== '0';
const REWIND_REBUILD = process.env.AGY_ACP_REWIND_REBUILD !== '0';
const KEEP_REROLL_CACHE = process.env.AGY_ACP_KEEP_REROLL_CACHE === '1';
const AUTO_REBUILD = process.env.AGY_ACP_AUTO_REBUILD === '1';
const WORLDBOOK_DELTA = process.env.AGY_ACP_WORLDBOOK_DELTA !== '0';
const PROXY_URL = normalizeProxyUrl(process.env.AGY_ACP_PROXY || '');
const HEARTBEAT_MS = Math.max(5, Number(process.env.AGY_ACP_HEARTBEAT_SECONDS || 10)) * 1000;

const log = createLogger(LOG_FILE);
let cachedModels = [...FALLBACK_MODELS];

fetchAgyModels(AGY_PATH, log, PROXY_URL)
  .then((models) => {
    cachedModels = models;
  })
  .catch(() => {});

const sessionPool = new SessionPool({
  agyPath: AGY_PATH,
  workspacesRoot: WORKSPACES_ROOT,
  idleTimeoutMs: Math.max(1, IDLE_MINUTES) * 60 * 1000,
  turnTimeoutMs: TURN_TIMEOUT_SECONDS * 1000,
  includeThoughts: INCLUDE_THOUGHTS,
  autoRebuildOnRewind: REWIND_REBUILD,
  keepCacheOnReroll: KEEP_REROLL_CACHE,
  autoRebuildOnEdit: AUTO_REBUILD,
  injectWorldbookDelta: WORLDBOOK_DELTA,
  proxyUrl: PROXY_URL,
  useSandbox: true,
  log,
});

const bridge = createBridgeServer({
  host: HOST,
  port: PORT,
  sessionPool,
  getModels: () => cachedModels,
  getRuntimeOptions: () => ({
    inlineErrors: INLINE_ERRORS,
    heartbeatMs: HEARTBEAT_MS,
  }),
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
console.log(`[agy-acp standalone] v${VERSION} listening strictly on http://${HOST}:${PORT}/v1`);
console.log(`  - Local SillyTavern / Linux Docker (--network host): http://127.0.0.1:${PORT}/v1`);
console.log(`  - Windows / macOS Docker Desktop SillyTavern:        http://host.docker.internal:${PORT}/v1`);
