#!/bin/bash
# Chép giao diện web vào app rồi tạo project Xcode. Cần: brew install xcodegen
set -euo pipefail
cd "$(dirname "$0")"
rm -rf www && mkdir www
cp ../index.html ../app.js ../live.js ../translate.js ../style.css ../icon-192.png ../manifest.webmanifest www/
sips -z 120 120 ../icon-512.png --out App/AppIcon60x60@2x.png >/dev/null
sips -z 180 180 ../icon-512.png --out App/AppIcon60x60@3x.png >/dev/null
xcodegen generate
