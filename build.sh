#!/usr/bin/env bash
# build.sh — 打包扩展：dist/x-video-downloader-<version>.zip 与签名 .crx
# 用法：bash build.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

VERSION="$(python3 -c "import json;print(json.load(open('extension/manifest.json'))['version'])")"
NAME="x-video-downloader-${VERSION}"
mkdir -p dist

# 1) zip（解压后用「加载解压缩的扩展」加载）
rm -f "dist/${NAME}.zip"
( cd extension && zip -r -X "../dist/${NAME}.zip" . -x '*.DS_Store' -x '__MACOSX/*' >/dev/null )
echo "zip  → dist/${NAME}.zip"

# 2) crx（Chrome/Chromium 的 --pack-extension；保持同一把 pem 可固定扩展 ID）
CHROME="${CHROME:-}"
if [[ -z "$CHROME" ]]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
           "$HOME/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
           "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"; do
    [[ -x "$c" ]] && CHROME="$c" && break
  done
fi
if [[ -n "$CHROME" ]]; then
  TMPD="$(mktemp -d)"
  mkdir -p "$TMPD/ext"
  cp -R extension/. "$TMPD/ext/"
  # 复用已有的签名私钥（dist/*.pem，不提交），保持扩展 ID 不变
  KEYARG=()
  if [[ -f "dist/${NAME}.pem" ]]; then
    KEYARG=(--pack-extension-key="$PWD/dist/${NAME}.pem")
  else
    OLD_PEM="$(ls -1 dist/*.pem 2>/dev/null | head -1 || true)"
    if [[ -n "$OLD_PEM" ]]; then KEYARG=(--pack-extension-key="$PWD/$OLD_PEM"); fi
  fi
  # --pack-extension 会把 .crx 写到被打包目录的上一级；带 key 时沿用同一扩展 ID
  "$CHROME" --pack-extension="$TMPD/ext" ${KEYARG[@]+"${KEYARG[@]}"} --no-message-box >/dev/null 2>&1 || true
  if [[ -f "$TMPD/ext.crx" ]]; then
    mv "$TMPD/ext.crx" "dist/${NAME}.crx"
    [[ -f "$TMPD/ext.pem" ]] && cp "$TMPD/ext.pem" "dist/${NAME}.pem"
    echo "crx  → dist/${NAME}.crx"
  else
    echo "crx 打包失败（不影响 zip）"
  fi
  rm -rf "$TMPD"
else
  echo "未找到 Chrome/Edge，跳过 crx"
fi

ls -la dist/
