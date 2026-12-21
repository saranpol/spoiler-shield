#!/bin/sh
# Build the Chrome Web Store upload: only what the extension loads at runtime.
set -e
cd "$(dirname "$0")"
V=$(node -p "require('./manifest.json').version")
OUT="spoiler-shield-$V.zip"
rm -f "$OUT"
zip -qr "$OUT" manifest.json ExtPay.js background content popup styles icons onboarding -x '*.DS_Store'
echo "$OUT"
unzip -l "$OUT" | tail -1
