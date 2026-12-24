#!/bin/sh
# Builds Redline.app and puts it in /Applications (or the folder given). The app carries its own copy of the server and the page,
# so it does not change with this checkout: run this again to update it. Needs Xcode's command line tools.
set -e
cd "$(dirname "$0")/.."
to=${1:-/Applications}

node build.js
app=$(mktemp -d)/Redline.app
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
swiftc -O app/main.swift -o "$app/Contents/MacOS/Redline"
cp app/Info.plist "$app/Contents/"
# package.json says the copies are ES modules
cp -R bin server dist package.json "$app/Contents/Resources/"

icons=$(mktemp -d)/Redline.iconset
mkdir "$icons"
for size in 16 32 128 256 512; do
  sips -z $size $size app/icon.png --out "$icons/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) app/icon.png --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$app/Contents/Resources/Redline.icns"

codesign --force --sign - "$app"
rm -rf "$to/Redline.app"
mv "$app" "$to/"
echo "Built $to/Redline.app"
if pgrep -xq Redline; then echo "Redline is open: quit and reopen it to use this build"; fi
