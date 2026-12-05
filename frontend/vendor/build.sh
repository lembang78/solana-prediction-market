#!/usr/bin/env bash
# Rebuild the vendored browser bundles in this directory.
# Run from the repo root:  bash frontend/vendor/build.sh
# Requires: node + npx (esbuild is fetched on demand, no install needed).
set -euo pipefail
cd "$(dirname "$0")/../.."

# 1. web3.js 1.98.0 — official iife build, downloaded verbatim from unpkg.
#    (spl-token 0.4.9 ships NO iife bundle, so it cannot be vendored this way.)
curl -s --max-time 30 -o frontend/vendor/web3.iife.min.js \
  https://unpkg.com/@solana/web3.js@1.98.0/lib/index.iife.min.js
echo "89c3d6c27cae93882d78153ef7f23c8d50f53f5e3f0b72666bb909c6a4dc9fac  frontend/vendor/web3.iife.min.js" \
  | sha256sum -c -

# 2. spl-token (lockfile-pinned 0.4.15; package.json range ^0.4.9) — bundled from local node_modules.
npx -y esbuild@0.25.5 frontend/vendor/spl-token.entry.js \
  --bundle --platform=browser --format=iife --minify \
  --outfile=frontend/vendor/spl-token.iife.min.js

# 3. buffer 6.0.3 (exact version in package.json) — window.Buffer shim.
#    The npm package is CommonJS and throws `require is not defined` in a
#    browser, so it must be bundled, never loaded raw from a CDN.
npx -y esbuild@0.25.5 frontend/vendor/buffer.entry.js \
  --bundle --platform=browser --format=iife --minify \
  --outfile=frontend/vendor/buffer.iife.js

ls -la frontend/vendor/*.min.js frontend/vendor/buffer.iife.js
