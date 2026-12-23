/**
 * downloader.js — Node 端的 MP4 下载器（支持断点续传、进度回调、原子落盘）。
 * 仅 CLI 使用；浏览器插件走 chrome.downloads。
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, resolve as pathResolve } from 'node:path';

/**
 * 目标文件已存在且完整时直接跳过（除非 force）。
 * 未下完的数据保存在 <dest>.part，下次自动带 Range 续传。
 *
 * @param {string} url
 * @param {string} destPath
 * @param {{ onProgress?: (p:{received:number,total:number,ratio:number})=>void, resume?: boolean, force?: boolean, fetchImpl?: Function, headers?: Record<string,string> }} [opts]
 */
export async function downloadFile(url, destPath, opts = {}) {
  const {
    onProgress,
    resume = true,
    force = false,
    fetchImpl = (...a) => globalThis.fetch(...a),
    headers = {},
  } = opts;
  mkdirSync(dirname(destPath), { recursive: true });

  const partPath = destPath + '.part';

  // 已有成品：跳过
  if (!force && existsSync(destPath)) {
    const size = statSync(destPath).size;
    return { path: destPath, bytes: size, total: size, skipped: true };
  }

  let offset = 0;
  if (resume && existsSync(partPath)) offset = statSync(partPath).size;
  if (!resume || force) offset = 0;

  const reqHeaders = { ...headers };
  if (offset > 0) reqHeaders.Range = `bytes=${offset}-`;

  const res = await fetchImpl(url, { headers: reqHeaders, redirect: 'follow' });

  let total = 0;
  if (res.status === 206) {
    const cr = res.headers.get('content-range') || '';
    const m = cr.match(/\/(\d+)\s*$/);
    total = m ? Number(m[1]) : offset + (Number(res.headers.get('content-length')) || 0);
  } else if (res.status === 200) {
    // 服务器忽略了 Range：从头重下
    offset = 0;
    total = Number(res.headers.get('content-length')) || 0;
  } else if (res.status === 416 && offset > 0) {
    total = Number((res.headers.get('content-range') || '').split('/')[1]) || offset;
    if (total === offset) {
      renameSync(partPath, destPath);
      return { path: destPath, bytes: offset, total, resumed: true };
    }
    throw new Error(`续传范围无效（HTTP 416，已有 ${offset} / 共 ${total} 字节）`);
  } else {
    throw new Error(`下载失败 HTTP ${res.status}`);
  }

  const out = createWriteStream(partPath, { flags: offset > 0 ? 'a' : 'w' });
  let received = offset;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (!out.write(value)) await new Promise((r) => out.once('drain', r));
      onProgress?.({ received, total, ratio: total ? Math.min(1, received / total) : 0 });
    }
  } finally {
    await new Promise((r) => out.end(r));
  }

  if (total && received < total) {
    throw new Error(`下载不完整：${received}/${total} 字节（.part 已保留，重跑即可续传）`);
  }
  renameSync(partPath, destPath);
  return { path: destPath, bytes: received, total: total || received, resumed: offset > 0 };
}

export function humanBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : 1)} ${units[i]}`;
}

export function resolveOutPath(outDir, relativeName) {
  return pathResolve(outDir || '.', ...String(relativeName).split('/'));
}
