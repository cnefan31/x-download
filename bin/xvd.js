#!/usr/bin/env node
/**
 * xvd — X（Twitter）视频下载 CLI
 *
 *   xvd <帖子链接|ID> [选项]
 *
 *   xvd https://x.com/SpaceX/status/2123997911696429540
 *   xvd 2123997911696429540 -q 1080 -o ~/Downloads
 *   xvd <链接> --json            # 只解析，输出可下载的直链清单
 *   xvd <链接> --list            # 列出所有可用画质与体积
 */
import { writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve as pathResolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  XResolver, XError, extractTweetId, pickVariant, buildFilename,
} from '../lib/x-resolver.js';
import { downloadFile, humanBytes, resolveOutPath } from '../lib/downloader.js';

const HELP = `xvd — 下载 X（Twitter）帖子里的视频（无需登录 / 无需会员）

用法：
  xvd <链接或帖子ID> [选项]

选项：
  -o, --out <目录>       保存目录（默认 ~/Downloads/X视频）
  -q, --quality <档位>   best（默认，最高画质）| 2160 | 1080 | 720 | 480 ... 或 1080p
  -n, --name <文件名>    自定义输出文件名（不含扩展名）
      --json             只解析不下载，向 stdout 输出 JSON（含直链、码率、分辨率）
      --list             列出所有可用画质（含体积）后退出
      --force            覆盖已存在的文件
      --no-resume        不续传，重新下载
  -h, --help             显示本帮助

示例：
  xvd https://x.com/SpaceX/status/2123997911696429540
  xvd 2123997911696429540 -q 1080 -o ~/Downloads
  xvd https://x.com/SpaceX/status/2123997911696429540 --list
`;

function parseArgs(argv) {
  const a = { positional: [], quality: 'best', out: null, name: null, json: false, list: false, force: false, resume: true };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '-h' || s === '--help') a.help = true;
    else if (s === '--json') a.json = true;
    else if (s === '--list') a.list = true;
    else if (s === '--force') a.force = true;
    else if (s === '--no-resume') a.resume = false;
    else if (s === '-o' || s === '--out') a.out = argv[++i];
    else if (s === '-q' || s === '--quality') a.quality = argv[++i];
    else if (s === '-n' || s === '--name') a.name = argv[++i];
    else if (s.startsWith('--out=')) a.out = s.slice(6);
    else if (s.startsWith('--quality=')) a.quality = s.slice(10);
    else if (s.startsWith('--name=')) a.name = s.slice(7);
    else if (s.startsWith('-')) throw new Error(`未知选项：${s}`);
    else a.positional.push(s);
  }
  return a;
}

function fmtDuration(ms) {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m ? `${m}分${String(s % 60).padStart(2, '0')}秒` : `${s}秒`;
}

async function headSize(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    const n = Number(r.headers.get('content-length'));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(String(e.message)); return 2; }
  if (args.help || args.positional.length === 0) { console.log(HELP); return args.help ? 0 : 2; }

  const targets = args.positional.map((x) => extractTweetId(x)).filter(Boolean);
  if (!targets.length) { console.error('无法识别的帖子链接或 ID。'); return 2; }

  const resolver = new XResolver();
  let failed = 0;

  for (const tweetId of targets) {
    let tweet;
    try {
      tweet = await resolver.resolveTweet(tweetId);
    } catch (e) {
      failed++;
      const msg = e instanceof XError ? e.message : String(e?.message || e);
      console.error(`✗ ${tweetId}: ${msg}`);
      continue;
    }
    if (!tweet.media.length) {
      failed++;
      console.error(`✗ ${tweetId}: 这条帖子里没有可下载的视频 / GIF`);
      continue;
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(tweet, null, 2) + '\n');
      continue;
    }

    if (args.list) {
      console.log(`\n${tweet.author.name} (@${tweet.author.screenName})  ${tweet.url}`);
      console.log(`  ${(tweet.text || '').replace(/\s+/g, ' ').slice(0, 100)}`);
      for (const m of tweet.media) {
        console.log(`  媒体 #${m.index + 1}  ${m.kind}  ${fmtDuration(m.durationMs)}`);
        for (const v of m.variants) {
          const size = await headSize(v.url);
          console.log(`    - ${v.label.padEnd(9)} ${String(v.bitrate).padStart(9)} bps  ${size ? humanBytes(size) : ''}`);
        }
      }
      continue;
    }

    const outDir = args.out ? pathResolve(String(args.out).replace(/^~(?=$|\/)/, homedir())) : pathResolve(homedir(), 'Downloads', 'X视频');
    console.log(`\n${tweet.author.name} (@${tweet.author.screenName}) — ${tweet.url}`);
    if (tweet.text) console.log(`  ${tweet.text.replace(/\s+/g, ' ').slice(0, 120)}`);

    for (const m of tweet.media) {
      const v = pickVariant(m, args.quality);
      if (!v) { failed++; console.error(`  ! 媒体 #${m.index + 1}: 没有可用的 MP4 直链`); continue; }
      let rel = buildFilename(tweet, m, v, { folder: '' });
      if (args.name) {
        const suffix = tweet.media.length > 1 ? `_p${m.index + 1}` : '';
        rel = `${args.name}${suffix}.mp4`;
      }
      const dest = resolveOutPath(outDir, rel);
      const label = `  [${m.index + 1}/${tweet.media.length}] ${v.label} (${(v.bitrate / 1e6).toFixed(2)} Mbps)`;
      process.stdout.write(`${label} → ${dest}\n`);
      try {
        let lastPct = -1;
        const r = await downloadFile(v.url, dest, {
          resume: args.resume,
          force: args.force,
          onProgress({ received, total, ratio }) {
            if (!process.stdout.isTTY) return;
            const pct = Math.floor(ratio * 100);
            if (pct === lastPct) return;
            lastPct = pct;
            process.stdout.write(`\r    ${pct}%  ${humanBytes(received)} / ${total ? humanBytes(total) : '?'}   `);
          },
        });
        if (process.stdout.isTTY) process.stdout.write('\r' + ' '.repeat(60) + '\r');
        console.log(r.skipped ? `  ✓ 已存在，跳过：${r.path}` : `  ✓ 完成：${humanBytes(r.bytes)}${r.resumed ? '（续传）' : ''}`);
      } catch (e) {
        failed++;
        console.error(`\n  ✗ 下载失败：${e?.message || e}`);
      }
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === pathResolve(process.argv[1])) {
  main().then((code) => { process.exitCode = code; }).catch((e) => {
    console.error(e instanceof XError ? e.message : e);
    process.exitCode = 1;
  });
}
