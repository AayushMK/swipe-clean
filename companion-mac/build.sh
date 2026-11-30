#!/bin/sh
# Builds "Swipe Clean Companion.app" (menu bar app) into companion-mac/build/.
set -e
cd "$(dirname "$0")"
APP="build/Swipe Clean Companion.app"
rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
# Universal: runs on Apple-chip and Intel Macs.
for arch in arm64 x86_64; do
  swiftc -O -target $arch-apple-macos13 main.swift -o "build/SwipeCleanCompanion-$arch" \
    -framework AppKit -framework Photos -framework Network -framework CryptoKit -framework AVFoundation
done
lipo -create build/SwipeCleanCompanion-arm64 build/SwipeCleanCompanion-x86_64 -output "$APP/Contents/MacOS/SwipeCleanCompanion"
rm -f build/SwipeCleanCompanion-arm64 build/SwipeCleanCompanion-x86_64
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Swipe Clean Companion</string>
  <key>CFBundleIdentifier</key><string>com.aayushmk.swipeclean.companion</string>
  <key>CFBundleExecutable</key><string>SwipeCleanCompanion</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSPhotoLibraryUsageDescription</key><string>Swipe Clean Companion shows the photos on this Mac to your phone so you can find duplicates and clean them up.</string>
  <key>NSLocalNetworkUsageDescription</key><string>Your phone connects to this Mac over your home network.</string>
  <key>NSBonjourServices</key><array><string>_swipeclean._tcp</string></array>
</dict></plist>
PLIST
codesign --force --deep -s - "$APP"
# Download for other Macs (deploy-site.sh publishes it).
mkdir -p dist; rm -f dist/SwipeCleanCompanion-Mac.zip
ditto -c -k --keepParent "$APP" dist/SwipeCleanCompanion-Mac.zip
echo "Built $APP and dist/SwipeCleanCompanion-Mac.zip"
