# SOL/USDC Prediction Market — "Will SOL be above $X?"

A binary prediction market on Solana for the **Solana "Perps and Prediction
Markets" hackathon** (submissions close **Tue 8 Dec 2026 16:00 ET = Wed 9 Dec
2026 04:00 WIB**; total **$51,000**, 1st **$9,900** — verified live from
https://hackathons.solana.com/hackathons/perps-and-prediction-markets on
6 Dec 2026). One market, one question, devnet USDC, real Pyth oracle price.

## The demo story (30 seconds)

1. **The market asks:** "Will SOL/USDC be above **$180** at expiry?"
2. **You buy YES or NO at 1 USDC per share.** The crowd's odds are the share
   split — if 70 of 100 shares are YES, YES is "70% likely".
3. **At expiry, the Pyth SOL/USD oracle decides.** If SOL is above the
   strike, every YES share wins; otherwise every NO share wins. **Winners
   split the whole pool** — if you held 10 of the 70 winning shares, you get
   10/70 of the pool.

That's it. No order book, no leverage, no mainnet money.

## How it works

- **Program** (Anchor 0.31.1, Rust): `programs/sol-usdc-prediction/src/lib.rs`
  - `create_market(market_id, question, strike_price, expiry)` — strike in
    USD with 6 decimals (e.g. $180 → `180_000_000`), expiry as unix time,
    Pyth SOL/USD feed account recorded on the market.
  - `buy_yes(amount)` / `buy_no(amount)` — whole shares only, 1 share =
    1 USDC (1,000,000 base units). USDC moves into a vault PDA owned by the
    market; each trader gets a Position PDA per side.
  - `resolve()` — anyone can call after expiry. Reads the Pyth SOL/USD
    price (`pyth-sdk-solana` 0.10.0); the feed must be live (Trading status)
    and fresh (published within 120 s), and the price must be positive —
    otherwise `StalePythPrice` / `BadPythPrice`. Converts mantissa/exponent
    to 1e6 scale, sets `outcome_yes = price > strike`.
  - `claim()` — winners only. Payout = `shares × fixed pool /
    total winning shares`, where the fixed pool is total shares sold ×
    1 USDC (parimutuel). Losers get `LosingSide`.
- **Pricing rule (documented):** fixed 1 USDC per share; the market's
  implied probability is the share split — `P(YES) = yes_shares /
  (yes_shares + no_shares)`. No AMM curve in V1; the pool is the prize.
- **Program ID:** `CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan`
  — **DEPLOYED on devnet 6 Dec 2026** (slot 529843970, tx
  `93wddK5Digz91spaKAyrtPQEUbFMC1MpeVVKGcemHvsCbuhpe46RpDVikC9vMYNEqhui77T34ubBbEpBXEckj3b`,
  ProgramData `3zbMXJCNXhfUT5DABP8ngoDyPeywvreFDCk52ZErMrU1`, upgrade authority
  the deploy wallet). Verify: `solana program show CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan --url devnet`.
- **Pyth SOL/USD feed:** `H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG`
  (legacy program `FsJ3A3u2vn5cTVofAjvy6y5kwABJAqYWpe4975bi2ep`).
  **⚠️ Verified 6 Dec 2026 on two devnet RPCs: neither the legacy Pyth
  program nor this feed account exists on devnet** (the feed exists on
  mainnet only; Pyth's devnet program is now the Pyth Core program
  `gSbePebfvPy7tRqimPoVecS2UsBvYv46ynrzWocc92s`). V1 therefore **cannot
  create a market on devnet** — `create_market` correctly rejects the
  missing feed (F1). A devnet market needs a Pyth Core migration of
  `resolve()` (see "Next steps"). The full flow is proven end-to-end
  with LiteSVM instead (see Tests).
- **Devnet USDC mint:** `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`
  (Circle devnet USDC, 6 decimals, verified on devnet).

## Frontend

`frontend/index.html` + `frontend/app.js` (plain HTML/JS, `@solana/web3.js`
1.98.0 + `@solana/spl-token` 0.4.9 + `buffer` 6.0.3, all vendored locally
under `frontend/vendor/` — no CDN; the unpkg URLs for the spl-token iife
bundle 404 and the buffer package is CommonJS, so loading them from a CDN
breaks the page, see `frontend/vendor/README.md`). Phantom wallet on devnet.

- Live SOL price from Pyth Hermes (polls every 5 s) next to the strike, with
  a simple price chart (last 60 polls) and a **"YES is winning / NO is
  winning"** verdict line, so anyone gets the market at a glance.
- Live YES/NO odds, pool size, payout-per-share, one-click Buy YES / Buy NO,
  Resolve and Claim buttons.
- **Shareable market link:** the "Copy market link" button copies
  `?market=<pda>`; opening that link loads the same market.
- **Recent trades feed:** your trades from this session (localStorage) plus
  the latest on-chain signatures for the market PDA.
- "How it works" in 3 short steps on the page itself.

Serve it locally:

```bash
cd frontend && python3 -m http.server 8931
# open http://127.0.0.1:8931/index.html
```

## Build

Toolchain used: Solana CLI **4.4.1** (build) / **2.3.0** (test validator),
Anchor CLI **0.31.1**, Rust 1.100.0, Node 24.22.1.

```bash
# Put the 4.4.1 CLI first in PATH for the build (the 2.3.0 SBF toolchain
# can't parse edition-2024 crates such as block-buffer 0.12.1).
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
anchor build
# -> target/deploy/sol_usdc_prediction.so, target/idl/sol_usdc_prediction.json
```

Notes from the build: `pyth-sdk-solana` is pinned to `=0.10.0` and
`base16ct` to `=0.2.0` (newer versions need Rust edition 2024); the program
enables the `init-if-needed` Anchor feature. The program keypair
(`target/deploy/sol_usdc_prediction-keypair.json`) is gitignored — it is the
upgrade authority, never commit it.

## Tests

`tests/sol-usdc-prediction.ts` runs the full flow on a local validator:
create a USDC mint, fund two users, create a market (strike $180, expiry
~10 s), reject a sub-1-USDC buy, alice buys 10 YES / bob buys 20 NO,
resolve before expiry fails, wait past expiry, resolve (mock Pyth price
$190.25 > $180 → YES wins), alice claims the whole 30 USDC pool, bob
(loser) cannot claim, no buys after expiry.

The mock Pyth feed is a real `PriceAccount` (3,312 bytes, layout verified
against `pyth-sdk-solana` 0.10.0 `GenericPriceAccount<32, ()>`), generated
by `scripts/gen-mock-pyth.mjs` into `tests/fixtures/mock-pyth.json` and
loaded by the validator at the real feed address (see
`Anchor.toml` `[test.validator] account`).

### End-to-end proof that actually runs here: LiteSVM (`scripts/litesvm-e2e.mjs`)

The local validator cannot run on this VM at all (see blockers below), so
the same flow is proven against the **exact deployed binary** with LiteSVM
(in-process, no validator): create market → alice buys 10 YES / bob buys
20 NO → resolve with the wrong feed is rejected (F1) → advance clock past
expiry → resolve (mock $190.25 > $180 → YES) → alice claims exactly
30 USDC (990 → 1020, vault emptied) → loser claim rejected.
**Result 6 Dec 2026: 12 passed, 0 failed.**

```bash
mkdir -p /tmp/litesvm-e2e && cd /tmp/litesvm-e2e && npm install litesvm @solana/kit  # one-time scratch setup
node scripts/gen-mock-pyth.mjs   # fixture must be fresh (resolve needs a price < 120 s old)
cp scripts/litesvm-e2e.mjs /tmp/litesvm-e2e/e2e.mjs && node e2e.mjs  # run from /tmp/litesvm-e2e so the imports resolve
```

`resolve()` now requires a live, fresh price (Trading status, published
within 120 s), so **regenerate the fixture immediately before starting
the validator** — a fixture generated hours ago fails with
`StalePythPrice`:

```bash
node scripts/gen-mock-pyth.mjs
# Start a validator manually (anchor's built-in one needs UDP, see below),
# then run the suite against it:
solana-test-validator --ledger /tmp/sol-test-ledger --reset --quiet \
  --bpf-program CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan target/deploy/sol_usdc_prediction.so \
  --account H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG tests/fixtures/mock-pyth.json
anchor test --skip-local-validator --skip-build --skip-deploy
```

### Known environment blockers (updated 6 Dec 2026, this VM)

- **Localnet tests cannot run on this VM.** The sandbox blocks UDP
  (`sendto` → `Operation not permitted`), and the 4.4.1 test validator
  panics on `assertion failed: io_uring_supported()` (io_uring is also
  blocked). `anchor test` therefore fails 0/10 for environment reasons,
  not code reasons. Use `scripts/litesvm-e2e.mjs` instead — it proves the
  same flow against the deployed binary (12/12 pass, 6 Dec 2026). Run
  `anchor test` to green on a machine with working UDP/io_uring
  (any normal laptop/CI) before trusting the mocha suite.
- **Devnet deploy: DONE 6 Dec 2026** (see "How it works"). What worked:
  free Helius devnet RPC + `solana program write-buffer --use-rpc`
  (the default TPU/UDP send path fails on this VM — 3 deploy attempts
  died with "Data writes to account failed: Max retries exceeded" on
  both the public RPC and Helius before `--use-rpc` fixed it), then
  `solana program deploy --buffer … --use-rpc`. Failed buffers were
  closed and their rent reclaimed; deploy wallet balance 5.99988 SOL
  after deploy. The devnet faucet is IP-rate-limited (`solana airdrop`
  fails); the deploy used the existing devnet wallet balance, no new
  funds were needed.

## Hackathon submission checklist

- [x] Public GitHub repo (push this repo; nothing secret is committed —
      keypairs are gitignored; no RPC API keys anywhere in the repo)
- [x] Anchor program + tests (mocha suite written; LiteSVM E2E 12/12 pass)
- [x] Program deployed on devnet (6 Dec 2026, verified on-chain)
- [ ] Live devnet demo market — **BLOCKED**: the legacy Pyth feed account
      does not exist on devnet (see "How it works"); no market PDA exists
      yet, so `frontend/app.js` `CONFIG.marketPda` is still the placeholder.
      A Pyth Core migration of `resolve()` unblocks this.
- [ ] Pitch video, max 3 min (Roby's job)
- [ ] Optional 5-min technical video
- [ ] Submit on https://hackathons.solana.com/hackathons/perps-and-prediction-markets
      **before Wed 9 Dec 2026 04:00 WIB** (Tue 8 Dec 16:00 ET)

## Next steps after V1

- **Pyth Core migration (the one thing that unblocks a live devnet
  market):** replace the legacy `pyth-sdk-solana` feed read in `resolve()`
  with the Pyth Core receiver SDK (`pyth-solana-receiver-sdk`): store a
  32-byte feed ID on the market instead of a feed account, verify a
  signed `PriceUpdateV2` in `resolve()`, and point at the devnet Pyth
  Core program. Then create the first real devnet market with the Circle
  devnet USDC mint and set `CONFIG.marketPda`.
- Run `anchor test` to green on a machine with working UDP/io_uring.
- If the judges want more: an AMM curve (price moves with buys) instead of
  fixed 1 USDC/share, multiple markets / market list page, and a "create
  market" form in the frontend (the program already supports it; the
  frontend only buys/resolves/claims today).
