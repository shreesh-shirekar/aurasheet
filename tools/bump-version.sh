#!/bin/sh
# Run after changing app.js / CSS / config.js so browsers fetch the new files
# instead of a cached copy (GitHub Pages lets browsers cache for 10 minutes).
cd "$(dirname "$0")/.." || exit 1
V=$(date +%Y%m%d%H%M)
sed -i.bak -E "s/\?v=[0-9]+/?v=$V/g" index.html app.js && rm -f index.html.bak app.js.bak
echo "Asset version set to $V"
