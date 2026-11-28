#!/bin/bash
# Builds dist/SwipeCleanCompanion-Windows.zip: a folder a Windows user unzips and double-clicks.
# No Node.js install needed on the PC: the zip carries Windows' own node.exe (official build from
# nodejs.org, checked against its SHA-256 list) and the Windows build of sharp (image library).
# Runs on a Mac or Linux. Downloads are cached in dist/cache.
set -euo pipefail
cd "$(dirname "$0")"

NODE_VERSION="${NODE_VERSION:-v26.13.1}"
CACHE=dist/cache
STAGE=dist/SwipeCleanCompanion
ZIP=dist/SwipeCleanCompanion-Windows.zip
mkdir -p "$CACHE"

# 1. Windows node.exe
NODE_ZIP="node-$NODE_VERSION-win-x64.zip"
if [ ! -f "$CACHE/$NODE_ZIP" ]; then
  echo "Downloading $NODE_ZIP from nodejs.org…"
  curl -sSfL -o "$CACHE/$NODE_ZIP" "https://nodejs.org/dist/$NODE_VERSION/$NODE_ZIP"
fi
curl -sSfL -o "$CACHE/SHASUMS256-$NODE_VERSION.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
(cd "$CACHE" && grep " $NODE_ZIP\$" "SHASUMS256-$NODE_VERSION.txt" | shasum -a 256 -c - >/dev/null) \
  || { echo "Checksum of $NODE_ZIP doesn't match nodejs.org's list. Delete $CACHE and try again."; exit 1; }

# 2. Stage the app with Windows packages
rm -rf "$STAGE" "$ZIP"
mkdir -p "$STAGE/app"
cp server.js package.json package-lock.json "$STAGE/app/"
(cd "$STAGE/app" && npm ci --omit=dev --os=win32 --cpu=x64 --no-audit --no-fund --loglevel=error)
[ -d "$STAGE/app/node_modules/@img/sharp-win32-x64" ] || { echo "The Windows build of sharp didn't install."; exit 1; }
rm -rf "$STAGE/app/node_modules/@img/sharp-darwin-"* "$STAGE/app/node_modules/@img/sharp-libvips-darwin-"*
unzip -q -j -o "$CACHE/$NODE_ZIP" "node-$NODE_VERSION-win-x64/node.exe" -d "$STAGE/app"
unzip -q -p "$CACHE/$NODE_ZIP" "node-$NODE_VERSION-win-x64/LICENSE" > "$STAGE/app/LICENSE-node.txt"

# 3. Launcher and instructions (Windows line endings)
printf '%s\r\n' \
  '@echo off' \
  'title Swipe Clean Companion' \
  'cd /d "%~dp0app"' \
  'node.exe server.js' \
  'if errorlevel 1 pause' > "$STAGE/Start Swipe Clean Companion.cmd"

printf '%s\r\n' \
  'Swipe Clean Companion for Windows' \
  '' \
  'Lets the Swipe Clean phone app see the photos on this PC and remove copies that are' \
  'also on your phone. Photos stay on your home Wi-Fi; nothing is uploaded.' \
  '' \
  '1. Double-click "Start Swipe Clean Companion".' \
  '   If Windows says it protected your PC, click "More info", then "Run anyway".' \
  '2. When Windows Firewall asks, allow it on Private networks.' \
  '3. A page opens in your browser with a 6-digit code.' \
  '4. In Swipe Clean on your phone: tap "Your computer", pick this PC, type the code.' \
  '' \
  'Keep the black window open while you use the phone app. Close it to stop.' \
  'Photos come from Pictures and OneDrive\Pictures; add more folders on the page.' \
  'Deleted copies go to the Recycle Bin, so you can restore them.' \
  'Settings and the log are in %APPDATA%\SwipeCleanCompanion.' > "$STAGE/README.txt"

# 4. Zip
(cd dist && zip -q -r -X "$(basename "$ZIP")" SwipeCleanCompanion)
echo "Built $ZIP ($(du -h "$ZIP" | cut -f1))"
