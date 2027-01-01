#!/usr/bin/env node
/**
 * xvd-likes — 把 X「喜欢的历史」（x.com/i/history/likes）里的所有视频批量下载到本地。
 *
 * 做法和扩展一致，只是把「页面滚动加载」换成了直接翻 GraphQL 的 cursor 分页：
 *   1. 从本机浏览器（Edge/Chrome/Chromium）的 cookie 库读 x.com 的 auth_token / ct0（只读，解密用系统钥匙串）；
 *   2. GET https://x.com/i/api/graphql/<queryId>/Likes?variables={userId,count,cursor,...} 一页页翻到底；
 *   3. 复用 lib/x-resolver.js 的 parseTweetResult / pickVariant / buildFilename 展开成下载清单；
 *   4. 目标目录里已有同名文件，或有「不同名但同大小且前 64KB 完全一致」的文件 → 跳过；
 *   5. 用 lib/downloader.js 并发下载（支持断点续传 .part），状态写到 ~/.xvd/likes-state.json。
 *
 * 用法：
 *   node bin/xvd-likes.js                     # 扫描 + 下载缺的（默认 ~/Downloads/X视频，最高画质）
 *   node bin/xvd-likes.js --scan              # 只扫描并统计，不下载
 *   node bin/xvd-likes.js --scan --json       # 同上，输出 JSON
 *   node bin/xvd-likes.js --status            # 读取状态文件，打印进度
 *   node bin/xvd-likes.js --status --json     # 进度 JSON
 *   node bin/xvd-likes.js --out <目录> -q 1080 -c 3
 *   node bin/xvd-likes.js --cookies <cookies.json>   # 手动指定 cookies（[{name,value}]）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { XError, PUBLIC_BEARER, DEFAULT_USER_AGENT } from '../lib/x-resolver.js';
import { downloadFile, humanBytes } from '../lib/downloader.js';
import { LIKES_QUERY_ID, collectTimelinePage, buildLikesPlan } from '../lib/likes.js';

// IPv4 优先：实测 2027-01-02 本机 IPv6 到 video.twimg.com 会被 reset（curl -6 报 Connection reset by peer），
// Node fetch 默认先走 IPv6 → ECONNRESET → 报 "fetch failed"；强制 IPv4 优先后正常（curl -4 一直 206）。
dns.setDefaultResultOrder('ipv4first');

const HOME = os.homedir();
const STATE_DIR = process.env.XVD_STATE_DIR || path.join(HOME, '.xvd');
const STATE_PATH = path.join(STATE_DIR, 'likes-state.json');
const LOCK_PATH = path.join(STATE_DIR, 'likes.lock');
const DEFAULT_OUT = path.join(HOME, 'Downloads', 'X视频');

const HELP = `xvd-likes — 批量下载 X「喜欢的历史」里的所有视频

用法：
  node bin/xvd-likes.js [选项]

选项：
  -o, --out <目录>       保存目录（默认 ~/Downloads/X视频）
  -q, --quality <档位>   best（默认，最高画质）| 1080 | 720 | 480 ...
  -c, --concurrency <n>  同时下载数（默认 3）
      --retries <n>      单个文件失败后的重试次数（默认 2）
      --scan             只扫描并打印统计（不下载）
      --json             配合 --scan / --status，输出 JSON
      --status           打印当前（或上次）运行的进度
      --cookies <文件>   手动指定 cookies JSON（[{name,value}]）
      --cookie-source <edge|chrome|chromium|auto>  从哪个浏览器读登录 cookie（默认 auto，依次尝试）
      --max-pages <n>    最多翻多少页（默认 500）
  -h, --help             显示本帮助

说明：
  · 需要本机浏览器（Edge / Chrome / Chromium）已经在 x.com 登录，脚本只读它已保存的登录 cookie；
  · 已经下载过的视频（按文件名，或同大小且前 64KB 一致）会自动跳过；
  · 下载状态写入 ~/.xvd/likes-state.json，重复运行可断点续传（.part 文件会续传）。
`;

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const a = {
    out: null, quality: 'best', concurrency: 3, retries: 2,
    scan: false, json: false, status: false, cookies: null,
    cookieSource: 'auto', maxPages: 500, help: false,
  };
  const num = (v, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1) throw new Error(`选项 ${name} 需要正整数：${v}`);
    return Math.floor(n);
  };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '-h' || s === '--help') a.help = true;
    else if (s === '--scan') a.scan = true;
    else if (s === '--json') a.json = true;
    else if (s === '--status') a.status = true;
    else if (s === '--out') a.out = argv[++i];
    else if (s === '--quality') a.quality = argv[++i];
    else if (s === '--concurrency') a.concurrency = num(argv[++i], '--concurrency');
    else if (s === '--retries') a.retries = Math.max(0, Math.floor(Number(argv[++i]) || 0));
    else if (s === '--cookies') a.cookies = argv[++i];
    else if (s === '--cookie-source') a.cookieSource = String(argv[++i]).toLowerCase();
    else if (s === '--max-pages') a.maxPages = num(argv[++i], '--max-pages');
    else if (s.startsWith('--out=')) a.out = s.slice(6);
    else if (s.startsWith('--quality=')) a.quality = s.slice(10);
    else if (s.startsWith('--concurrency=')) a.concurrency = num(s.slice(14), '--concurrency');
    else if (s.startsWith('--cookies=')) a.cookies = s.slice(10);
    else if (s.startsWith('--cookie-source=')) a.cookieSource = s.slice(16).toLowerCase();
    else throw new Error(`未知参数：${s}`);
  }
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const expandHome = (s) => String(s).replace(/^~(?=$|\/)/, HOME);
const stamp = () => new Date().toTimeString().slice(0, 8);
function log(msg) { console.error(`[${stamp()}] ${msg}`); }

/** Node fetch 的 "fetch failed" 外层不带原因，把 cause 里的 code/message 展开出来便于诊断。 */
function describeError(e) {
  if (!e) return 'unknown';
  const cause = e.cause;
  const code = cause?.code || cause?.cause?.code;
  const msg = cause?.message || e.message || String(e);
  return code && !String(msg).includes(code) ? `${msg}（${code}）` : String(msg);
}

// ---------------------------------------------------------------------------
// 读取浏览器里已登录的 X cookie
// ---------------------------------------------------------------------------

const BROWSER_SOURCES = [
  { name: 'Edge', dir: path.join(HOME, 'Library/Application Support/Microsoft Edge'), service: 'Microsoft Edge Safe Storage' },
  { name: 'Chrome', dir: path.join(HOME, 'Library/Application Support/Google/Chrome'), service: 'Chrome Safe Storage' },
  { name: 'Chromium', dir: path.join(HOME, 'Library/Application Support/Chromium'), service: 'Chromium Safe Storage' },
];

/** macOS Chrome/Edge 的 cookie 加密：PBKDF2(password, 'saltysalt', 1003, 16, sha1) + AES-128-CBC(IV 16×0x20)。 */
function deriveCookieKey(password) {
  return crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
}

function decryptCookieValue(enc, key) {
  const buf = Buffer.from(enc);
  if (buf.length < 4 || buf.subarray(0, 3).toString('latin1') !== 'v10') return null;
  const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const out = Buffer.concat([d.update(buf.subarray(3)), d.final()]);
  // 新版 Chrome/Edge 在明文前拼了 32 字节的 sha256(host_key)
  return (out.length > 32 ? out.subarray(32) : out).toString('utf8');
}

function profileDirs(browser) {
  try {
    return fs.readdirSync(browser.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (d.name === 'Default' || /^Profile \d+$/.test(d.name)))
      .map((d) => path.join(browser.dir, d.name));
  } catch { return []; }
}

function readCookiesFromProfile(dbPath, key) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xvd-cookie-'));
  try {
    fs.copyFileSync(dbPath, path.join(tmpDir, 'Cookies'));
    for (const suf of ['-wal', '-shm']) {
      if (fs.existsSync(dbPath + suf)) fs.copyFileSync(dbPath + suf, path.join(tmpDir, 'Cookies' + suf));
    }
    const db = new DatabaseSync(path.join(tmpDir, 'Cookies'), { readOnly: true });
    try {
      const rows = db.prepare(
        "select host_key, name, value, encrypted_value from cookies where host_key like '%x.com%' and name in ('auth_token','ct0','twid')"
      ).all();
      const out = {};
      for (const r of rows) {
        if (r.value) { out[r.name] = String(r.value); continue; }
        if (!r.encrypted_value) continue;
        try {
          const v = decryptCookieValue(r.encrypted_value, key);
          if (v) out[r.name] = v;
        } catch { /* 解不开就跳过这个 */ }
      }
      return out;
    } finally { db.close(); }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

function loadCookiesFromBrowsers(source) {
  const order = source === 'auto'
    ? ['edge', 'chrome', 'chromium']
    : [source];
  const notes = [];
  for (const nm of order) {
    const b = BROWSER_SOURCES.find((x) => x.name.toLowerCase() === nm);
    if (!b) continue;
    if (!fs.existsSync(b.dir)) continue;
    let password;
    try {
      password = execFileSync('security', ['find-generic-password', '-s', b.service, '-w'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch { notes.push(`${b.name}: 读不到钥匙串项 ${b.service}`); continue; }
    if (!password) continue;
    const key = deriveCookieKey(password);
    for (const profile of profileDirs(b)) {
      const dbPath = path.join(profile, 'Cookies');
      if (!fs.existsSync(dbPath)) continue;
      let got = {};
      try { got = readCookiesFromProfile(dbPath, key); }
      catch (e) { notes.push(`${b.name}: ${e.message}`); continue; }
      if (got.auth_token && got.ct0) return { cookies: got, source: `${b.name}/${path.basename(profile)}`, notes };
    }
    notes.push(`${b.name}: 没有找到 x.com 的 auth_token/ct0（未登录 X？）`);
  }
  return { cookies: null, source: null, notes };
}

function loadCookiesFromFile(file) {
  const arr = JSON.parse(fs.readFileSync(expandHome(file), 'utf8'));
  const out = {};
  if (Array.isArray(arr)) {
    for (const c of arr) if (c && c.name && c.value) out[c.name] = String(c.value);
  } else if (arr && typeof arr === 'object') {
    for (const k of ['auth_token', 'ct0', 'twid']) if (arr[k]) out[k] = String(arr[k]);
  }
  return out;
}

function resolveCookies(args) {
  let cookies = null, source = null, notes = [];
  if (args.cookies) {
    cookies = loadCookiesFromFile(args.cookies);
    source = `文件 ${args.cookies}`;
  } else if (args.cookieSource !== 'none') {
    const r = loadCookiesFromBrowsers(args.cookieSource);
    cookies = r.cookies; source = r.source; notes = r.notes || [];
  }
  if (!cookies || !cookies.auth_token || !cookies.ct0) {
    throw new XError(
      '没拿到 X 的登录 cookie：请先在 Edge/Chrome 里登录 x.com（能打开 x.com/i/history/likes），或 --cookies 指定 cookies.json。' +
      (notes.length ? `（${notes.join('；')}）` : ''),
      'NO_COOKIES'
    );
  }
  const uid = userIdFromTwid(cookies.twid);
  if (!uid) throw new XError('cookie 里没有 twid（用户 ID），无法翻「喜欢的历史」时间线', 'NO_USER_ID');
  return { cookies, source, userId: uid };
}

function userIdFromTwid(twid) {
  if (!twid) return null;
  let s = twid;
  try { s = decodeURIComponent(twid); } catch { /* 保持原样 */ }
  const m = s.match(/u=(\d+)/) || s.match(/(\d{10,25})/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Likes 时间线（cursor 分页）
// ---------------------------------------------------------------------------

function likesHeaders(cookies) {
  return {
    authorization: `Bearer ${PUBLIC_BEARER}`,
    'x-csrf-token': cookies.ct0,
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-active-user': 'yes',
    'x-twitter-client-language': 'zh-cn',
    'content-type': 'application/json',
    cookie: `auth_token=${cookies.auth_token}; ct0=${cookies.ct0}`,
    'user-agent': DEFAULT_USER_AGENT,
    referer: 'https://x.com/i/history/likes',
  };
}

async function fetchLikesPage({ headers, userId, cursor, count = 20 }) {
  const variables = {
    userId, count,
    includePromotedContent: false,
    withClientEventToken: false,
    withBirdwatchNotes: false,
    withVoice: true,
  };
  if (cursor) variables.cursor = cursor;
  const url = `https://x.com/i/api/graphql/${LIKES_QUERY_ID}/Likes?variables=${encodeURIComponent(JSON.stringify(variables))}`;

  for (let attempt = 1; attempt <= 5; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers });
    } catch (e) {
      if (attempt === 5) throw new XError(`Likes 请求网络错误：${describeError(e)}`, 'LIKES_NETWORK');
      await sleep(2000 * attempt);
      continue;
    }
    const text = await res.text();
    if (res.status === 200) {
      try { return JSON.parse(text); }
      catch { throw new XError('Likes 响应不是 JSON', 'LIKES_BAD_JSON'); }
    }
    if (res.status === 429) {
      const wait = 20000 * attempt;
      log(`  … 被限流（429），${Math.round(wait / 1000)} 秒后重试`);
      await sleep(wait);
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new XError(
        `Likes 请求被拒（HTTP ${res.status}）：登录态可能已失效，请确认 Edge 里仍然登录着 x.com，然后重新运行。`,
        'LIKES_AUTH'
      );
    }
    throw new XError(`Likes 请求失败（HTTP ${res.status}）：${text.slice(0, 160)}`, 'LIKES_HTTP');
  }
}

/**
 * 翻完整个「喜欢的历史」时间线。返回归一化的、含视频的推文数组（按 tweetId 去重）。
 */
async function fetchAllLikedTweets({ headers, userId, maxPages = 500 }) {
  const byId = new Map();
  let cursor = null;
  let totalEntries = 0;
  for (let page = 1; page <= maxPages; page++) {
    const json = await fetchLikesPage({ headers, userId, cursor });
    const parsed = collectTimelinePage(json);
    totalEntries += parsed.entryCount;
    let added = 0;
    for (const t of parsed.tweets) if (!byId.has(t.tweetId)) { byId.set(t.tweetId, t); added++; }
    log(`  第 ${page} 页：${parsed.entryCount} 条，视频推文 ${parsed.tweets.length}（新 ${added}），累计视频推文 ${byId.size}`);
    if (!parsed.cursor || parsed.cursor === cursor || parsed.entryCount === 0) break;
    cursor = parsed.cursor;
    await sleep(400);
  }
  log(`喜欢的历史：共 ${totalEntries} 条，含视频的推文 ${byId.size} 条`);
  return [...byId.values()];
}

// ---------------------------------------------------------------------------
// 跳过判断 & 状态
// ---------------------------------------------------------------------------

function statSize(p) {
  try { const s = fs.statSync(p); return s.isFile() ? s.size : -1; } catch { return -1; }
}

async function headSize(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', headers: { 'user-agent': DEFAULT_USER_AGENT }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    const n = Number(res.headers.get('content-length'));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

/** 拉远端前 64KB 与本地文件比较（用来确认「不同名的同大小文件」就是同一个视频）。 */
async function sameFirstBytes(url, filePath) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': DEFAULT_USER_AGENT, range: 'bytes=0-65535' }, signal: AbortSignal.timeout(20000) });
    if (res.status !== 200 && res.status !== 206) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    const fd = fs.openSync(filePath, 'r');
    try {
      const local = Buffer.alloc(buf.length);
      const n = fs.readSync(fd, local, 0, buf.length, 0);
      return n === buf.length && buf.equals(local);
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

/**
 * 依据磁盘现状给每个计划项打状态：
 *   skipped   —— 目标文件名已存在
 *   duplicate —— 另一个文件名已存在、大小相同且前 64KB 一致
 *   pending   —— 需要下载
 */
async function classifyPlan(plan, outDir) {
  let existing = [];
  try { existing = fs.readdirSync(outDir).filter((f) => f.endsWith('.mp4')); } catch { /* 目录还不存在 */ }
  const sizeIndex = new Map();
  for (const f of existing) {
    const sz = statSize(path.join(outDir, f));
    if (sz > 0) {
      if (!sizeIndex.has(sz)) sizeIndex.set(sz, []);
      sizeIndex.get(sz).push(f);
    }
  }
  const items = [];
  for (const p of plan) {
    const dest = path.join(outDir, p.file);
    const it = {
      key: p.key, tweetId: p.tweetId, screenName: p.screenName, kind: p.kind,
      label: p.label, bitrate: p.bitrate, durationMs: p.durationMs,
      quoted: p.quoted, url: p.url, file: p.file,
      size: null, bytes: 0, status: 'pending', note: null,
    };
    const localSize = statSize(dest);
    if (localSize > 0) {
      it.status = 'skipped';
      it.bytes = localSize;
      const remote = await headSize(p.url);
      it.size = remote || localSize;
      if (remote && remote !== localSize) it.note = `大小与远端不一致（本地 ${localSize}，远端 ${remote}）`;
      items.push(it);
      continue;
    }
    const size = await headSize(p.url);
    it.size = size;
    if (size) {
      for (const f of sizeIndex.get(size) || []) {
        if (f === p.file) continue;
        if (await sameFirstBytes(p.url, path.join(outDir, f))) {
          it.status = 'duplicate';
          it.note = f;
          it.bytes = size;
          break;
        }
      }
    }
    items.push(it);
  }
  return items;
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return null; }
}

function writeState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = STATE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, STATE_PATH);
}

function computeTotals(items) {
  const t = { planned: items.length, done: 0, skipped: 0, duplicate: 0, failed: 0, pending: 0, downloading: 0,
    bytesTotal: 0, bytesHave: 0 };
  for (const it of items) {
    if (it.status in t) t[it.status]++;
    if (it.size) t.bytesTotal += it.size;
    if (it.status === 'done' || it.status === 'skipped' || it.status === 'duplicate') t.bytesHave += it.bytes || it.size || 0;
    else if (it.status === 'downloading') t.bytesHave += it.bytes || 0;
  }
  t.percent = t.bytesTotal ? Math.round((t.bytesHave / t.bytesTotal) * 1000) / 10 : 0;
  return t;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function summarize(state) {
  const totals = computeTotals(state.items);
  const current = state.items.filter((i) => i.status === 'downloading')
    .map((i) => ({ file: i.file, bytes: i.bytes || 0, size: i.size || 0, label: i.label }));
  const doneItems = state.items.filter((i) => i.status === 'done' && i.finishedAt)
    .sort((a, b) => b.finishedAt - a.finishedAt).slice(0, 5)
    .map((i) => ({ file: i.file, size: i.bytes }));
  const failed = state.items.filter((i) => i.status === 'failed').slice(0, 10)
    .map((i) => ({ file: i.file, error: i.error || '' }));
  const alive = state.running ? pidAlive(state.pid) : false;
  return {
    running: state.running && alive,
    pid: state.pid,
    outDir: state.outDir,
    quality: state.quality,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    finishedAt: state.finishedAt || null,
    totals, current, doneRecent: doneItems, errors: failed,
  };
}

function printStatus(s) {
  console.log('X「喜欢的历史」视频批量下载进度');
  if (!s) { console.log('  （没有状态文件，还没运行过 xvd-likes）'); return; }
  const t = s.totals;
  console.log(`  状态: ${s.running ? '运行中' : (t.pending + t.downloading > 0 ? '已停止/中断' : '已结束')}  pid ${s.pid}`);
  console.log(`  目录: ${s.outDir}   画质: ${s.quality}`);
  console.log(`  视频: ${t.planned} 个 → 已完成 ${t.done}，已存在(同名) ${t.skipped}，已存在(同内容) ${t.duplicate}，失败 ${t.failed}，下载中 ${t.downloading}，待下载 ${t.pending}`);
  console.log(`  数据: ${humanBytes(t.bytesHave)} / ${humanBytes(t.bytesTotal)} (${t.percent}%)`);
  if (s.current.length) {
    for (const c of s.current) {
      console.log(`  正在下载: ${c.file}  ${humanBytes(c.bytes)} / ${humanBytes(c.size)}`);
    }
  }
  for (const d of s.doneRecent) console.log(`  最近完成: ${d.file}  ${humanBytes(d.size)}`);
  for (const e of s.errors) console.log(`  失败: ${e.file} — ${e.error}`);
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  console.log(`  开始: ${fmt(s.startedAt)}   更新: ${fmt(s.updatedAt)}${s.finishedAt ? `   结束: ${fmt(s.finishedAt)}` : ''}`);
}

// ---------------------------------------------------------------------------
// 下载
// ---------------------------------------------------------------------------

async function runDownloads(items, state, { outDir, concurrency, retries }) {
  const queue = items.filter((i) => i.status === 'pending');
  const total = items.length;
  let next = 0;
  let lastPrint = 0;

  fs.mkdirSync(outDir, { recursive: true });

  const printProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPrint < 15000) return;
    lastPrint = now;
    const t = computeTotals(state.items);
    log(`进度：已完成 ${t.done}，已存在 ${t.skipped + t.duplicate}，失败 ${t.failed}，下载中 ${t.downloading}，剩余 ${t.pending} | ${humanBytes(t.bytesHave)} / ${humanBytes(t.bytesTotal)} (${t.percent}%)`);
    for (const it of state.items) if (it.status === 'downloading') {
      log(`  ↓ ${it.file}  ${humanBytes(it.bytes || 0)} / ${humanBytes(it.size || 0)}`);
    }
  };

  const worker = async () => {
    for (;;) {
      const idx = next++;
      if (idx >= queue.length) return;
      const it = queue[idx];
      it.status = 'downloading';
      it.startedAt = Date.now();
      it.bytes = 0;
      it.error = null;
      const dest = path.join(outDir, it.file);
      let ok = false;
      for (let attempt = 1; attempt <= retries + 1 && !ok; attempt++) {
        try {
          const r = await downloadFile(it.url, dest, {
            resume: true,
            headers: { 'user-agent': DEFAULT_USER_AGENT },
            onProgress: ({ received }) => { it.bytes = received; },
          });
          it.status = 'done';
          it.bytes = r.bytes;
          it.error = null;
          ok = true;
          log(`✓ ${it.file} (${it.label}, ${humanBytes(r.bytes)})${r.resumed ? ' [续传]' : ''}`);
        } catch (e) {
          it.error = describeError(e);
          if (attempt <= retries) {
            log(`… ${it.file} 第 ${attempt} 次失败：${it.error}，重试`);
            await sleep(2000 * attempt);
          }
        }
      }
      if (!ok) { it.status = 'failed'; log(`✗ ${it.file}: ${it.error}`); }
      it.finishedAt = Date.now();
      writeState(state);
    }
  };

  const timer = setInterval(() => {
    printProgress();
    state.updatedAt = Date.now();
    state.totals = computeTotals(state.items);
    writeState(state);
  }, 2000);

  try {
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker());
    await Promise.all(workers);
  } finally {
    clearInterval(timer);
  }
  printProgress(true);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(String(e.message)); return 2; }
  if (args.help) { console.log(HELP); return 0; }

  if (args.status) {
    const state = readState();
    if (!state) { if (args.json) console.log('null'); else printStatus(null); return 0; }
    const s = summarize(state);
    if (args.json) console.log(JSON.stringify(s, null, 1)); else printStatus(s);
    return 0;
  }

  const outDir = path.resolve(expandHome(args.out || DEFAULT_OUT));
  const { cookies, source, userId } = resolveCookies(args);
  log(`登录 cookie 来源：${source}`);

  const state0 = readState();
  if (!args.scan && state0?.running && state0.pid !== process.pid && pidAlive(state0.pid)) {
    console.error(`已有另一个 xvd-likes 正在运行（pid ${state0.pid}）。想查看进度：node bin/xvd-likes.js --status`);
    return 1;
  }

  // 扫描喜欢列表
  const headers = likesHeaders(cookies);
  const tweets = await fetchAllLikedTweets({ headers, userId, maxPages: args.maxPages });
  const plan = buildLikesPlan(tweets, { quality: args.quality });
  log(`视频清单：${plan.length} 个视频，画质档位 ${args.quality}`);
  if (!plan.length) { console.log('喜欢列表里没有检测到可下载的视频。'); return 0; }

  log('检查目标目录里已有的文件…');
  const items = await classifyPlan(plan, outDir);
  const totals = computeTotals(items);
  log(`计划：共 ${totals.planned} 个视频，同名已存在 ${totals.skipped}，同内容已存在 ${totals.duplicate}，待下载 ${totals.pending}，合计约 ${humanBytes(totals.bytesTotal)}`);

  if (args.scan) {
    if (args.json) {
      console.log(JSON.stringify({ outDir, quality: args.quality, totals, items: items.map((i) => ({
        file: i.file, tweetId: i.tweetId, screenName: i.screenName, label: i.label, bitrate: i.bitrate,
        size: i.size, status: i.status, note: i.note, url: i.url,
      })) }, null, 1));
    } else {
      for (const i of items.filter((x) => x.status === 'pending')) console.log(`  待下载 ${i.label.padEnd(9)} ${humanBytes(i.size || 0).padStart(9)}  ${i.file}`);
      for (const i of items.filter((x) => x.status === 'duplicate')) console.log(`  重复(同内容) ${i.file} → ${i.note}`);
      for (const i of items.filter((x) => x.status === 'skipped' && x.note)) console.log(`  ! 同名但大小不符：${i.file} — ${i.note}`);
    }
    return 0;
  }

  // 写状态
  const state = {
    version: 1,
    pid: process.pid,
    running: true,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    outDir,
    quality: args.quality,
    concurrency: args.concurrency,
    items,
    totals,
  };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  writeState(state);

  const cleanup = () => {
    state.running = false;
    state.finishedAt = Date.now();
    state.updatedAt = Date.now();
    state.totals = computeTotals(state.items);
    try { writeState(state); } catch { /* ignore */ }
    try { fs.unlinkSync(LOCK_PATH); } catch { /* ignore */ }
  };
  process.on('SIGINT', () => { log('收到 SIGINT，保存状态并退出（.part 会保留，下次续传）'); cleanup(); process.exit(130); });
  process.on('SIGTERM', () => { log('收到 SIGTERM，保存状态并退出'); cleanup(); process.exit(143); });

  await runDownloads(items, state, { outDir, concurrency: args.concurrency, retries: args.retries });

  const elapsedMin = Math.round((Date.now() - state.startedAt) / 60000);
  cleanup();
  const t = computeTotals(state.items);
  log(`全部结束：完成 ${t.done}，已存在 ${t.skipped + t.duplicate}，失败 ${t.failed}，共 ${humanBytes(t.bytesHave)} / ${humanBytes(t.bytesTotal)}（${t.percent}%），耗时 ${elapsedMin} 分钟`);
  if (t.failed > 0) {
    log('仍有失败项（再次运行同一命令会只重试缺的/失败的，已存在的不动）。');
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().then((code) => { process.exitCode = code; }).catch((e) => {
    console.error(e instanceof XError ? e.message : describeError(e));
    process.exitCode = 1;
  });
}
