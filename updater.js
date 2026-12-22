// 零第三方依赖在线检查与原子更新器（支持 GitHub Releases ZIP 内置解压 + raw.githubusercontent.com 限流降级 + 代理穿透 + 语法预检与失败自动回滚）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import { buildAgyChildEnv, normalizeProxyUrl } from './acp.js';

export const REPO_OWNER = 'isomerpoi';
export const REPO_NAME = 'sillytavern-agy-acp';
export const REPO_SLUG = `${REPO_OWNER}/${REPO_NAME}`;
export const REPO_URL = `https://github.com/${REPO_SLUG}`;

const CHECK_TTL_MS = 5 * 60 * 1000;
const FORCE_CHECK_COOLDOWN_MS = 15 * 1000;
const MAX_ZIP_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 120;
const MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

const STANDARD_CORE_FILES = [
  'package.json',
  'manifest.json',
  'acp.js',
  'sessions.js',
  'bridge.js',
  'dashboard.js',
  'index.js',
  'standalone.js',
  'updater.js',
  'android-termux.sh',
  'README.md',
  'LICENSE',
  'ui/index.js',
  'ui/style.css',
];

const ENHANCED_EXTRA_FILES = ['enhanced.js', 'NOTICE'];
const UI_SYNC_FILES = ['manifest.json', 'ui/index.js', 'ui/style.css'];

const FORBIDDEN_UPDATE_PATHS = new Set([
  'runtime-config.json',
  'agy-acp.log',
  'standalone.pid',
  'standalone-nohup.log',
]);

const ALLOWED_EXACT_NAMES = new Set(['LICENSE', 'NOTICE']);
const ALLOWED_EXTENSIONS = new Set(['.js', '.mjs', '.css', '.json', '.md', '.sh']);

// ============================================================================
// 1. 语义化版本解析与比较（兼容 1.1.14 / v1.1.14 / 1.1.14-enhanced.1）
// ============================================================================

export function parseVersion(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^v/i, '');
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9._-]+))?$/i);
  if (!m) return null;
  const preRaw = m[4] || '';
  const preParts = preRaw
    ? preRaw.split('.').map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg.toLowerCase()))
    : [];
  return {
    raw: cleaned,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    preRaw,
    preParts,
  };
}

/**
 * 比较两个版本号：`1` 表示 a > b，`0` 表示相等，`-1` 表示 a < b。
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) {
      return pa[key] > pb[key] ? 1 : -1;
    }
  }

  // 同主次修订号：正式版 > 预发布版；同为预发布按段比较
  if (pa.preParts.length === 0 && pb.preParts.length === 0) return 0;
  if (pa.preParts.length === 0) return 1;
  if (pb.preParts.length === 0) return -1;

  const len = Math.max(pa.preParts.length, pb.preParts.length);
  for (let i = 0; i < len; i++) {
    const va = pa.preParts[i];
    const vb = pb.preParts[i];
    if (va === undefined) return -1;
    if (vb === undefined) return 1;
    if (va === vb) continue;
    if (typeof va === 'number' && typeof vb === 'number') {
      return va > vb ? 1 : -1;
    }
    return String(va) > String(vb) ? 1 : -1;
  }
  return 0;
}

// ============================================================================
// 2. 零依赖标准 ZIP 解压器（支持 Store / Deflate + CRC32 校验 + Zip-Slip 拦截）
// ============================================================================

let crcTableCache = null;

function computeCrc32(buf) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  if (!crcTableCache) {
    crcTableCache = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTableCache[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTableCache[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 校验相对路径是否属于允许更新的安全插件文件（严防 Zip-Slip 与覆盖用户配置/日志）。
 * @param {string} rawPath
 * @returns {string | null}
 */
export function normalizeSafePluginFilePath(rawPath) {
  const normalized = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim();

  if (!normalized || normalized.endsWith('/')) return null;
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) return null;
  if (normalized.includes('\0') || normalized.includes('..')) return null;

  const segments = normalized.split('/');
  if (segments.length > 2) return null;
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return null;
  if (segments.length === 2 && segments[0] !== 'ui') return null;

  const lower = normalized.toLowerCase();
  if (FORBIDDEN_UPDATE_PATHS.has(lower)) return null;
  if (lower.startsWith('workspaces/') || lower.startsWith('node_modules/')) return null;

  const base = segments[segments.length - 1];
  const ext = path.extname(base).toLowerCase();
  if (!ALLOWED_EXACT_NAMES.has(base) && !ALLOWED_EXTENSIONS.has(ext)) {
    return null;
  }

  return normalized;
}

/**
 * 零依赖解析标准 ZIP 压缩包并返回 `{ [relativePosixPath]: Buffer }`（含 CRC32 校验与体积上限保护）。
 * @param {Buffer} zipBuffer
 * @returns {Map<string, Buffer>}
 */
export function extractZipEntries(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid ZIP buffer: too small');
  }
  if (zipBuffer.length > MAX_ZIP_BYTES) {
    throw new Error(`ZIP archive exceeds safety size limit (${MAX_ZIP_BYTES} bytes)`);
  }

  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const minEocdPos = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdPos; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: missing End of Central Directory record');
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (entryCount === 0 || entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`Unexpected ZIP entry count: ${entryCount}`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: central directory out of bounds');
  }

  const entries = new Map();
  let totalUncompressed = 0;
  let cursor = cdOffset;

  for (let idx = 0; idx < entryCount; idx++) {
    if (cursor + 46 > cdOffset + cdSize || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: malformed central directory entry');
    }

    const method = zipBuffer.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuffer.readUInt32LE(cursor + 16);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) continue;

    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid ZIP archive: malformed local header for "${rawName}"`);
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`Invalid ZIP archive: truncated payload for "${rawName}"`);
    }

    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP uncompressed payload exceeds safety limit');
    }

    const compSlice = zipBuffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for "${rawName}"`);
    }

    if (data.length !== uncompSize) {
      throw new Error(`ZIP size mismatch for "${rawName}"`);
    }
    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP CRC32 mismatch for "${rawName}"`);
    }

    const safeRel = normalizeSafePluginFilePath(rawName);
    if (safeRel) {
      entries.set(safeRel, data);
    }
  }

  return entries;
}

// ============================================================================
// 3. 受控 HTTP 下载器（仅允许官方 GitHub 域名；支持直连 fetch 与代理 curl 穿透）
// ============================================================================

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function assertAllowedOfficialUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid update URL');
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Blocked untrusted update host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

function runCurlBuffer(url, { proxyUrl = '', timeoutMs = 25_000, headers = {} } = {}) {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const maxSecs = Math.max(5, Math.ceil(timeoutMs / 1000));
  const args = [
    '-sSL',
    '--connect-timeout',
    String(Math.min(12, maxSecs)),
    '--max-time',
    String(maxSecs),
    '-w',
    '\n__HTTP_STATUS__:%{http_code}',
  ];

  const normalizedProxy = normalizeProxyUrl(proxyUrl);
  if (normalizedProxy) {
    args.push('--proxy', normalizedProxy);
  }

  for (const [k, v] of Object.entries(headers || {})) {
    args.push('-H', `${k}: ${v}`);
  }
  args.push(url);

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(curlBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs + 2000);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_ZIP_BYTES + 4096) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new Error('Downloaded response exceeded safety size limit'));
        }
        return;
      }
      chunks.push(chunk);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 600) stderr += chunk;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const full = Buffer.concat(chunks);
      const marker = Buffer.from('\n__HTTP_STATUS__:', 'utf8');
      const idx = full.lastIndexOf(marker);
      if (code !== 0 || idx < 0) {
        reject(new Error(stderr.trim().slice(0, 220) || `curl exited with code ${code}`));
        return;
      }

      const status = Number(full.subarray(idx + marker.length).toString('utf8').trim());
      const body = full.subarray(0, idx);
      resolve({ status, body });
    });
  });
}

async function httpGetBuffer(rawUrl, { proxyUrl = '', timeoutMs = 25_000, headers = {} } = {}) {
  const url = assertAllowedOfficialUrl(rawUrl);
  const reqHeaders = {
    'User-Agent': 'sillytavern-agy-acp-updater',
    ...headers,
  };

  const normalizedProxy = normalizeProxyUrl(proxyUrl);
  if (normalizedProxy) {
    return runCurlBuffer(url, { proxyUrl: normalizedProxy, timeoutMs, headers: reqHeaders });
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: reqHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const arr = await res.arrayBuffer();
    if (arr.byteLength > MAX_ZIP_BYTES) {
      throw new Error('Downloaded response exceeded safety size limit');
    }
    return { status: res.status, body: Buffer.from(arr) };
  } catch (err) {
    // 某些系统配置了环境变量代理但 Node fetch 未自动穿透时，自动回退一次 curl
    const envProxy =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      '';
    if (envProxy) {
      return runCurlBuffer(url, { proxyUrl: envProxy, timeoutMs, headers: reqHeaders });
    }
    throw err;
  }
}

async function httpGetJson(url, opts = {}) {
  const { status, body } = await httpGetBuffer(url, {
    ...opts,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.headers || {}),
    },
  });
  const text = body.toString('utf8');
  if (status < 200 || status >= 300) {
    const err = new Error(`HTTP ${status}: ${text.slice(0, 180)}`);
    err.statusCode = status;
    throw err;
  }
  return JSON.parse(text);
}

// ============================================================================
// 4. 辅助校验：Node 语法预检、Git 检测、酒馆前端扩展目录探测
// ============================================================================

function runExec(cmd, args, { cwd, env, timeoutMs = 25_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Command "${cmd}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      if (stdout.length < 8000) stdout += c;
    });
    child.stderr.on('data', (c) => {
      if (stderr.length < 4000) stderr += c;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function verifyStagedFiles(stagingDir, relPaths) {
  for (const rel of relPaths) {
    const full = path.join(stagingDir, ...rel.split('/'));
    const ext = path.extname(rel).toLowerCase();
    if (ext === '.json') {
      const raw = fs.readFileSync(full, 'utf8');
      JSON.parse(raw);
    } else if (ext === '.js' || ext === '.mjs') {
      const check = await runExec(process.execPath, ['--check', full], { timeoutMs: 10_000 });
      if (check.code !== 0) {
        throw new Error(`Syntax validation failed for ${rel}: ${check.stderr.trim().slice(0, 200)}`);
      }
    }
  }
}

function isAgyUiExtensionDir(dirPath) {
  const manifestPath = path.join(dirPath, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const hp = String(parsed?.homePage || '').toLowerCase();
    const dn = String(parsed?.display_name || '').toLowerCase();
    return hp.includes('sillytavern-agy-acp') || dn.includes('agy acp');
  } catch {
    return false;
  }
}

/**
 * 自动探测本机 SillyTavern 中配套安装的 `agy-acp` 前端 UI 扩展目录，便于在线更新时一并同步。
 * @param {string} pluginDir
 * @returns {string[]}
 */
export function detectSillyTavernUiExtensionDirs(pluginDir) {
  const found = new Set();
  const resolvedPlugin = path.resolve(pluginDir);
  const parentDir = path.dirname(resolvedPlugin);
  if (path.basename(parentDir).toLowerCase() !== 'plugins') {
    return [];
  }

  const stRoot = path.dirname(parentDir);
  const candidateRoots = [
    path.join(stRoot, 'data', 'default-user', 'extensions'),
    path.join(stRoot, 'public', 'scripts', 'extensions', 'third-party'),
  ];

  // 也扫描 data/<user>/extensions（兼容自定义单用户目录名）
  const dataDir = path.join(stRoot, 'data');
  try {
    if (fs.existsSync(dataDir)) {
      for (const ent of fs.readdirSync(dataDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const extDir = path.join(dataDir, ent.name, 'extensions');
        if (!candidateRoots.includes(extDir)) {
          candidateRoots.push(extDir);
        }
      }
    }
  } catch {
    // ignore
  }

  for (const extRoot of candidateRoots) {
    try {
      if (!fs.existsSync(extRoot)) continue;
      for (const ent of fs.readdirSync(extRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const full = path.join(extRoot, ent.name);
        if (path.resolve(full) === resolvedPlugin) continue;
        if (isAgyUiExtensionDir(full)) {
          found.add(full);
        }
      }
    } catch {
      // ignore
    }
  }

  return [...found];
}

function readLocalPackageVersion(pluginDir, fallbackVersion) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // ignore
  }
  return fallbackVersion;
}

function summarizeReleaseNotes(body) {
  const text = String(body || '').trim();
  if (!text) return '';
  return text.length > 600 ? `${text.slice(0, 600)}...` : text;
}

// ============================================================================
// 5. 插件在线更新管理器（双通道隔离：main 原版 vs enhanced 增强版）
// ============================================================================

/**
 * 创建在线检查与安全原子更新控制器。
 * @param {object} options
 * @param {string} options.pluginDir
 * @param {string} options.currentVersion
 * @param {'standard' | 'enhanced'} [options.edition]
 * @param {() => string} [options.getProxyUrl]
 * @param {() => boolean} [options.isBusy]
 * @param {(level: string, event: string, meta?: object) => void} [options.log]
 */
export function createPluginUpdater({
  pluginDir,
  currentVersion,
  edition = 'standard',
  getProxyUrl = () => '',
  isBusy = () => false,
  log = () => {},
}) {
  const isEnhanced = edition === 'enhanced' || String(currentVersion).includes('-enhanced');
  const channel = isEnhanced ? 'enhanced' : 'main';
  const expectedAssetName = isEnhanced ? 'agy-acp-plugin-enhanced.zip' : 'agy-acp-plugin.zip';
  const coreFallbackFiles = isEnhanced
    ? [...STANDARD_CORE_FILES, ...ENHANCED_EXTRA_FILES]
    : [...STANDARD_CORE_FILES];

  let lastCheck = null;
  let lastCheckedAtMs = 0;
  let checkInFlight = null;
  let updating = false;
  let pendingRestartVersion = null;
  let lastUpdateResult = null;

  function detectInstallMode() {
    return fs.existsSync(path.join(pluginDir, '.git')) ? 'git' : 'files';
  }

  function getStatus() {
    const diskVersion = readLocalPackageVersion(pluginDir, currentVersion);
    const effectivePending =
      pendingRestartVersion || (compareVersions(diskVersion, currentVersion) > 0 ? diskVersion : null);
    return {
      currentVersion,
      diskVersion,
      edition: isEnhanced ? 'enhanced' : 'standard',
      channel,
      repoUrl: REPO_URL,
      installMode: detectInstallMode(),
      updating,
      pendingRestartVersion: effectivePending,
      lastCheck,
      lastUpdateResult,
    };
  }

  async function fetchRemoteReleaseInfo(proxyUrl) {
    // 1. 优先查 GitHub Releases API（携带发布说明与正式 ZIP 下载链接）
    try {
      let release = null;
      if (isEnhanced) {
        const list = await httpGetJson(
          `https://api.github.com/repos/${REPO_SLUG}/releases?per_page=20`,
          { proxyUrl, timeoutMs: 15_000 },
        );
        if (Array.isArray(list)) {
          const candidates = list.filter(
            (r) => !r?.draft && typeof r?.tag_name === 'string' && /-enhanced/i.test(r.tag_name),
          );
          candidates.sort((a, b) => compareVersions(b.tag_name, a.tag_name));
          release = candidates[0] || null;
        }
      } else {
        release = await httpGetJson(
          `https://api.github.com/repos/${REPO_SLUG}/releases/latest`,
          { proxyUrl, timeoutMs: 15_000 },
        );
      }

      if (release && typeof release.tag_name === 'string') {
        const latestVersion = release.tag_name.replace(/^v/i, '');
        const matchedAsset = Array.isArray(release.assets)
          ? release.assets.find((a) => a?.name === expectedAssetName && a?.browser_download_url)
          : null;
        return {
          source: 'github_release',
          latestVersion,
          tagName: release.tag_name,
          ref: release.tag_name,
          releaseName: String(release.name || release.tag_name),
          releaseNotes: summarizeReleaseNotes(release.body),
          releaseUrl: String(release.html_url || `${REPO_URL}/releases/tag/${release.tag_name}`),
          publishedAt: release.published_at || null,
          downloadUrl: matchedAsset?.browser_download_url || null,
        };
      }
    } catch (err) {
      log('WARN', 'update_check_api_fallback', {
        channel,
        error: err?.message || String(err),
      });
    }

    // 2. 兜底降级：读取 raw.githubusercontent.com/<branch>/package.json（无 60 次/小时 API 限流）
    const rawPkgUrl = `https://raw.githubusercontent.com/${REPO_SLUG}/${channel}/package.json`;
    const pkg = await httpGetJson(rawPkgUrl, { proxyUrl, timeoutMs: 15_000 });
    const latestVersion = String(pkg?.version || '').trim();
    if (!parseVersion(latestVersion)) {
      throw new Error('Remote package.json returned an invalid version');
    }
    const tagName = `v${latestVersion}`;
    return {
      source: 'raw_manifest',
      latestVersion,
      tagName,
      ref: channel,
      releaseName: `${tagName} (${channel})`,
      releaseNotes: '',
      releaseUrl: `${REPO_URL}/tree/${channel}`,
      publishedAt: null,
      downloadUrl: `https://github.com/${REPO_SLUG}/releases/download/${tagName}/${expectedAssetName}`,
    };
  }

  async function checkForUpdates({ force = false } = {}) {
    const now = Date.now();
    const ageMs = lastCheckedAtMs ? now - lastCheckedAtMs : Number.POSITIVE_INFINITY;

    if (lastCheck && lastCheck.ok) {
      if (!force && ageMs < CHECK_TTL_MS) {
        return { ...lastCheck, cached: true, cooldown: false };
      }
      if (force && !checkInFlight && ageMs < FORCE_CHECK_COOLDOWN_MS) {
        return { ...lastCheck, cached: true, cooldown: true };
      }
    }

    if (!checkInFlight) {
      const proxyUrl = typeof getProxyUrl === 'function' ? getProxyUrl() : '';
      checkInFlight = fetchRemoteReleaseInfo(proxyUrl)
        .then((remote) => {
          const diskVersion = readLocalPackageVersion(pluginDir, currentVersion);
          const effectiveBase =
            compareVersions(diskVersion, currentVersion) > 0 ? diskVersion : currentVersion;
          const hasUpdate = compareVersions(remote.latestVersion, effectiveBase) > 0;
          const alreadyUpdatedPendingRestart =
            compareVersions(diskVersion, currentVersion) > 0 &&
            compareVersions(remote.latestVersion, diskVersion) <= 0;

          if (alreadyUpdatedPendingRestart && !pendingRestartVersion) {
            pendingRestartVersion = diskVersion;
          }

          const result = {
            ok: true,
            currentVersion,
            diskVersion,
            latestVersion: remote.latestVersion,
            hasUpdate,
            alreadyUpdatedPendingRestart,
            pendingRestartVersion,
            channel,
            edition: isEnhanced ? 'enhanced' : 'standard',
            tagName: remote.tagName,
            ref: remote.ref,
            releaseName: remote.releaseName,
            releaseNotes: remote.releaseNotes,
            releaseUrl: remote.releaseUrl,
            publishedAt: remote.publishedAt,
            downloadUrl: remote.downloadUrl,
            source: remote.source,
            installMode: detectInstallMode(),
            uiSyncDirs: detectSillyTavernUiExtensionDirs(pluginDir),
            checkedAt: new Date().toISOString(),
            error: null,
          };
          lastCheck = result;
          lastCheckedAtMs = Date.now();
          log('INFO', 'update_checked', {
            channel,
            currentVersion,
            latestVersion: remote.latestVersion,
            hasUpdate,
            source: remote.source,
          });
          return { ...result, cached: false, cooldown: false };
        })
        .catch((err) => {
          const errMsg = err?.message || '检查更新失败';
          log('WARN', 'update_check_failed', { channel, error: errMsg });
          const failed = {
            ok: false,
            currentVersion,
            diskVersion: readLocalPackageVersion(pluginDir, currentVersion),
            latestVersion: lastCheck?.latestVersion || null,
            hasUpdate: Boolean(lastCheck?.hasUpdate),
            pendingRestartVersion,
            channel,
            edition: isEnhanced ? 'enhanced' : 'standard',
            installMode: detectInstallMode(),
            checkedAt: new Date().toISOString(),
            error: errMsg,
          };
          if (!lastCheck) {
            lastCheck = failed;
          }
          return { ...failed, cached: false, cooldown: false };
        })
        .finally(() => {
          checkInFlight = null;
        });
    }

    return checkInFlight;
  }

  async function downloadUpdateFiles(checkInfo, proxyUrl) {
    // 1. 优先下载官方 Release ZIP 单包（1 次请求 + CRC32 校验）
    if (checkInfo.downloadUrl) {
      try {
        const res = await httpGetBuffer(checkInfo.downloadUrl, {
          proxyUrl,
          timeoutMs: 35_000,
          headers: { Accept: 'application/octet-stream' },
        });
        if (res.status >= 200 && res.status < 300) {
          const entries = extractZipEntries(res.body);
          if (entries.has('package.json') && entries.has('acp.js') && entries.has('index.js')) {
            return { entries, downloadMethod: 'release_zip' };
          }
        }
      } catch (err) {
        log('WARN', 'update_zip_download_fallback', {
          channel,
          error: err?.message || String(err),
        });
      }
    }

    // 2. 降级按核心文件清单逐个从 raw.githubusercontent.com 拉取
    const ref = checkInfo.ref || channel;
    const entries = new Map();
    for (const rel of coreFallbackFiles) {
      const rawUrl = `https://raw.githubusercontent.com/${REPO_SLUG}/${encodeURIComponent(ref)}/${rel}`;
      const res = await httpGetBuffer(rawUrl, { proxyUrl, timeoutMs: 20_000 });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Failed to fetch ${rel} from GitHub raw (HTTP ${res.status})`);
      }
      entries.set(rel, res.body);
    }
    return { entries, downloadMethod: 'raw_files' };
  }

  async function tryGitFastForwardUpdate(proxyUrl) {
    if (!fs.existsSync(path.join(pluginDir, '.git'))) {
      return { ok: false, reason: 'not_git' };
    }
    const env = buildAgyChildEnv(proxyUrl) || process.env;
    const gitProxyArgs = normalizeProxyUrl(proxyUrl)
      ? ['-c', `http.proxy=${normalizeProxyUrl(proxyUrl)}`, '-c', `https.proxy=${normalizeProxyUrl(proxyUrl)}`]
      : [];

    try {
      const branchRes = await runExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: pluginDir,
        env,
        timeoutMs: 8_000,
      });
      const currentBranch = branchRes.stdout.trim();
      if (branchRes.code !== 0 || currentBranch !== channel) {
        return { ok: false, reason: `branch_mismatch:${currentBranch}` };
      }

      const statusRes = await runExec('git', ['status', '--porcelain'], {
        cwd: pluginDir,
        env,
        timeoutMs: 8_000,
      });
      if (statusRes.code !== 0 || statusRes.stdout.trim().length > 0) {
        return { ok: false, reason: 'dirty_working_tree' };
      }

      const fetchRes = await runExec('git', [...gitProxyArgs, 'fetch', '--tags', 'origin', channel], {
        cwd: pluginDir,
        env,
        timeoutMs: 25_000,
      });
      if (fetchRes.code !== 0) {
        return { ok: false, reason: `git_fetch_failed:${fetchRes.stderr.trim().slice(0, 120)}` };
      }

      const pullRes = await runExec('git', [...gitProxyArgs, 'pull', '--ff-only', 'origin', channel], {
        cwd: pluginDir,
        env,
        timeoutMs: 20_000,
      });
      if (pullRes.code !== 0) {
        return { ok: false, reason: `git_pull_failed:${pullRes.stderr.trim().slice(0, 120)}` };
      }

      return { ok: true, method: 'git_pull' };
    } catch (err) {
      return { ok: false, reason: err?.message || 'git_unavailable' };
    }
  }

  function syncFrontendUiAndTermuxShortcut(sourceEntries, uiDirs) {
    const syncedUiDirs = [];
    for (const uiDir of uiDirs) {
      try {
        for (const rel of UI_SYNC_FILES) {
          const buf = sourceEntries.get(rel);
          if (!buf) continue;
          const dest = path.join(uiDir, ...rel.split('/'));
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, buf);
        }
        syncedUiDirs.push(uiDir);
      } catch (err) {
        log('WARN', 'update_ui_sync_failed', { uiDir, error: err?.message || String(err) });
      }
    }

    // 若为 Termux / Linux 独立部署，同步刷新 agy-bridge 快捷命令脚本
    if (process.platform !== 'win32' && sourceEntries.has('android-termux.sh')) {
      const shBuf = sourceEntries.get('android-termux.sh');
      const candidates = [
        process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'agy-bridge') : '',
        path.join(os.homedir(), '.local', 'bin', 'agy-bridge'),
      ].filter(Boolean);
      for (const binPath of candidates) {
        try {
          if (fs.existsSync(binPath)) {
            fs.writeFileSync(binPath, shBuf);
            fs.chmodSync(binPath, 0o755);
          }
        } catch {
          // ignore
        }
      }
    }

    return syncedUiDirs;
  }

  async function applyUpdate({ force = false } = {}) {
    if (updating) {
      return { ok: false, updated: false, error: '正在执行在线更新，请稍候...' };
    }
    if (typeof isBusy === 'function' && isBusy()) {
      return {
        ok: false,
        updated: false,
        error: '当前有会话正在生成回复，请等待本轮生成结束后再点击更新。',
      };
    }

    updating = true;
    const ts = Date.now();
    const stagingDir = path.join(pluginDir, `.update-staging-${ts}`);
    const backupDir = path.join(pluginDir, `.update-backup-${ts}`);

    try {
      const proxyUrl = typeof getProxyUrl === 'function' ? getProxyUrl() : '';
      // 强制绕过冷却直接拿到远端最新版本
      lastCheckedAtMs = 0;
      const checkInfo = await checkForUpdates({ force: true });
      if (!checkInfo.ok) {
        throw new Error(checkInfo.error || '无法连接 GitHub 获取最新版本，请检查代理或网络');
      }

      const previousDiskVersion = readLocalPackageVersion(pluginDir, currentVersion);
      if (!force && !checkInfo.hasUpdate) {
        const msg =
          checkInfo.alreadyUpdatedPendingRestart ||
          compareVersions(previousDiskVersion, currentVersion) > 0
            ? `磁盘文件已是最新版 v${previousDiskVersion}，重启一次酒馆（或独立桥接）并刷新网页即可生效。`
            : `当前已是最新版本 v${checkInfo.latestVersion}，无需更新。`;
        return {
          ok: true,
          updated: false,
          currentVersion,
          latestVersion: checkInfo.latestVersion,
          pendingRestartVersion:
            compareVersions(previousDiskVersion, currentVersion) > 0 ? previousDiskVersion : null,
          message: msg,
        };
      }

      const uiDirs = detectSillyTavernUiExtensionDirs(pluginDir);

      // 优先尝试干净 Git 仓库快进拉取（保留用户 git 历史），失败则无缝走原子包更新
      const gitAttempt = await tryGitFastForwardUpdate(proxyUrl);
      if (gitAttempt.ok) {
        const updatedVersion = readLocalPackageVersion(pluginDir, checkInfo.latestVersion);
        const diskEntries = new Map();
        for (const rel of [...UI_SYNC_FILES, 'android-termux.sh']) {
          const full = path.join(pluginDir, ...rel.split('/'));
          if (fs.existsSync(full)) {
            diskEntries.set(rel, fs.readFileSync(full));
          }
        }
        const syncedUiDirs = syncFrontendUiAndTermuxShortcut(diskEntries, uiDirs);
        pendingRestartVersion = updatedVersion;
        if (lastCheck) {
          lastCheck.diskVersion = updatedVersion;
          lastCheck.hasUpdate = false;
          lastCheck.alreadyUpdatedPendingRestart = true;
          lastCheck.pendingRestartVersion = updatedVersion;
        }
        const result = {
          ok: true,
          updated: true,
          method: 'git_pull',
          previousVersion: previousDiskVersion,
          updatedVersion,
          updatedFiles: [],
          syncedUiDirs,
          needsRestart: true,
          message: `已通过 Git 在线更新至 v${updatedVersion}${syncedUiDirs.length > 0 ? '（已同步前端面板）' : ''}，请重启一次酒馆并刷新网页生效。`,
        };
        lastUpdateResult = result;
        log('INFO', 'update_applied', {
          channel,
          method: 'git_pull',
          previousVersion: previousDiskVersion,
          updatedVersion,
          syncedUiCount: syncedUiDirs.length,
        });
        return result;
      }

      // 原子下载 + 暂存目录语法校验 + 备份回滚替换（适用于 ZIP 安装 / Termux / 非干净目录）
      const { entries, downloadMethod } = await downloadUpdateFiles(checkInfo, proxyUrl);
      if (entries.size === 0 || !entries.has('package.json')) {
        throw new Error('Downloaded update archive is missing required plugin files');
      }

      const stagedPkg = JSON.parse(entries.get('package.json').toString('utf8'));
      const stagedVersion = String(stagedPkg?.version || '').trim();
      if (!parseVersion(stagedVersion)) {
        throw new Error('Downloaded package.json has an invalid version');
      }
      if (!force && compareVersions(stagedVersion, previousDiskVersion) < 0) {
        throw new Error(`Refusing downgrade from v${previousDiskVersion} to v${stagedVersion}`);
      }

      // 1) 写入暂存目录并全量预检（JSON.parse + node --check），确保不破坏运行中插件
      fs.mkdirSync(stagingDir, { recursive: true });
      const relList = [...entries.keys()];
      for (const rel of relList) {
        let buf = entries.get(rel);
        // 保证 Shell 脚本始终纯 LF 换行
        if (rel.endsWith('.sh')) {
          buf = Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
          entries.set(rel, buf);
        }
        const stagePath = path.join(stagingDir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(stagePath), { recursive: true });
        fs.writeFileSync(stagePath, buf);
      }

      await verifyStagedFiles(stagingDir, relList);

      // 2) 备份目标目录现有文件，写入新文件，任何异常自动回滚
      fs.mkdirSync(backupDir, { recursive: true });
      const backedUp = [];
      const createdNew = [];
      try {
        for (const rel of relList) {
          const targetPath = path.join(pluginDir, ...rel.split('/'));
          const bakPath = path.join(backupDir, ...rel.split('/'));
          if (fs.existsSync(targetPath)) {
            fs.mkdirSync(path.dirname(bakPath), { recursive: true });
            fs.copyFileSync(targetPath, bakPath);
            backedUp.push(rel);
          } else {
            createdNew.push(rel);
          }
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, entries.get(rel));
          if (process.platform !== 'win32' && (rel.endsWith('.sh') || rel === 'standalone.js')) {
            try {
              fs.chmodSync(targetPath, 0o755);
            } catch {
              // ignore
            }
          }
        }
      } catch (swapErr) {
        for (const rel of backedUp) {
          try {
            const bakPath = path.join(backupDir, ...rel.split('/'));
            const targetPath = path.join(pluginDir, ...rel.split('/'));
            fs.copyFileSync(bakPath, targetPath);
          } catch {
            // ignore rollback error
          }
        }
        for (const rel of createdNew) {
          try {
            fs.rmSync(path.join(pluginDir, ...rel.split('/')), { force: true });
          } catch {
            // ignore
          }
        }
        throw new Error(`写入更新文件失败（已自动回滚原版本）：${swapErr?.message || String(swapErr)}`);
      }

      // 3) 同步配套 SillyTavern 前端扩展目录与 Termux 快捷命令
      const syncedUiDirs = syncFrontendUiAndTermuxShortcut(entries, uiDirs);

      pendingRestartVersion = stagedVersion;
      if (lastCheck) {
        lastCheck.diskVersion = stagedVersion;
        lastCheck.hasUpdate = false;
        lastCheck.alreadyUpdatedPendingRestart = true;
        lastCheck.pendingRestartVersion = stagedVersion;
      }

      const result = {
        ok: true,
        updated: true,
        method: downloadMethod,
        previousVersion: previousDiskVersion,
        updatedVersion: stagedVersion,
        updatedFiles: relList,
        syncedUiDirs,
        needsRestart: true,
        message: `已在线更新至 v${stagedVersion}（共更新 ${relList.length} 个文件${syncedUiDirs.length > 0 ? '，已同步前端面板' : ''}），请重启一次酒馆并刷新网页生效。`,
      };
      lastUpdateResult = result;
      log('INFO', 'update_applied', {
        channel,
        method: downloadMethod,
        previousVersion: previousDiskVersion,
        updatedVersion: stagedVersion,
        filesCount: relList.length,
        syncedUiCount: syncedUiDirs.length,
      });
      return result;
    } catch (err) {
      const errMsg = err?.message || '在线更新失败';
      log('ERROR', 'update_apply_failed', { channel, error: errMsg });
      const failed = { ok: false, updated: false, error: errMsg };
      lastUpdateResult = failed;
      return failed;
    } finally {
      updating = false;
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  return {
    getStatus,
    checkForUpdates,
    applyUpdate,
  };
}
