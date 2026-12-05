# Vendored browser bundles

`index.html` loads these three scripts locally — **no CDN dependency**.
That is deliberate: the shipped page previously loaded them from unpkg and
was broken in every browser:

- `@solana/spl-token@0.4.9` ships **no** `lib/index.iife.min.js`
  (the unpkg URL 404s), so `window.splToken` was undefined and `app.js`
  threw at load.
- `buffer@6.0.3/index.js` is a CommonJS module (`require(...)`,
  `exports.Buffer`); loaded raw in a browser it throws
  `require is not defined`.

## Files (same API as before — only the origin changed)

| File | What it is |
|---|---|
| `web3.iife.min.js` | `@solana/web3.js@1.98.0` official iife build, downloaded verbatim from unpkg (sha256 `89c3d6c2…9fac`). |
| `spl-token.iife.min.js` | `@solana/spl-token` bundled from local `node_modules` with esbuild (`spl-token.entry.js`). `node_modules` holds the lockfile-pinned **0.4.15** (package.json range `^0.4.9`); same 0.4.x API `app.js` uses. |
| `buffer.iife.js` | `buffer@6.0.3` bundled with esbuild as a `window.Buffer` shim (`buffer.entry.js`). |

`app.js` is untouched. No app logic, market parameters, or UI copy changed.

## Rebuild

```bash
bash frontend/vendor/build.sh   # from the repo root
```

Requires network (unpkg for the web3.js file) and `npx` (esbuild).
