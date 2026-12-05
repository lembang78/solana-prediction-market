# SOL/USDC Prediction Market — "Will SOL be above $X?"

A binary prediction market on Solana for the **Solana "Perps and Prediction
Markets" hackathon** (deadline **6 Dec 2026**; 1st $50,000 / 2nd $30,000 /
3rd $20,000). One market, one question, devnet USDC, real Pyth oracle price.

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
    price (`pyth-sdk-solana`, unchecked agg price), converts mantissa/exponent
    to 1e6 scale, sets `outcome_yes = price > strike`.
  - `claim()` — winners only. Payout = `shares × vault balance /
    total winning shares` (parimutuel). Losers get `LosingSide`.
- **Pricing rule (documented):** fixed 1 USDC per share; the market's
  implied probability is the share split — `P(YES) = yes_shares /
  (yes_shares + no_shares)`. No AMM curve in V1; the pool is the prize.
- **Program ID:** `CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan`
  (devnet, not yet deployed — see below).
- **Pyth SOL/USD feed (devnet):** `H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG`
  (program `FsJ3A3u2vn5cTVofAjvy6y5kwABJAqYWpe4975bi2ep`).
- **Devnet USDC mint:** `4zMMC9srt5Ri5X14GAgXhaHii3LjmKjWQpB5iHnZ5y`.

## Frontend

`frontend/index.html` + `frontend/app.js` (plain HTML/JS, `@solana/web3.js`
1.98.0 + `@solana/spl-token` 0.4.9 via unpkg, Phantom wallet on devnet).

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

### Known environment blockers (23 Nov 2026, this VM)

- **Localnet tests cannot run on this VM.** The sandbox blocks UDP
  (`sendto` → `Operation not permitted`), so the test validator's TPU/QUIC
  never receives transactions: RPC reads work (`getSlot` advances, blocks
  contain only votes), but every `sendTransaction` times out. The 4.4.1
  validator additionally panics on `io_uring_supported()`, which the
  sandbox also blocks. The program **compiles** (SBF `.so` built, IDL
  generated) and the test suite is written and wired to the mock feed, but
  it has **not yet passed end-to-end** — run it on a machine with working
  UDP (any normal laptop/CI) before trusting the green check.
- **Devnet deploy is blocked for now:** the devnet faucet is IP-rate-limited
  (`solana airdrop` fails for every wallet, including fresh ones; the web
  faucet needs a browser captcha). Deploy needs ~2.2 SOL rent for the
  302 KB program. Retry the faucet later, then:
  `solana program deploy target/deploy/sol_usdc_prediction.so --url devnet
  --program-id target/deploy/sol_usdc_prediction-keypair.json`

## Hackathon submission checklist

- [x] Public GitHub repo (push this repo; nothing secret is committed —
      keypairs are gitignored)
- [x] Anchor program + tests (tests need a runnable validator run — see above)
- [ ] Live devnet demo — deploy the program, create a market, put its PDA
      in `frontend/app.js` `CONFIG.marketPda` (or share the `?market=` link)
- [ ] Pitch video, max 3 min (Roby's job)
- [ ] Optional 5-min technical video
- [ ] Submit on https://hackathons.solana.com/hackathons/perps-and-prediction-markets
      **before 6 Dec 2026** (no exact time published — submit early)

## Next steps after V1

- Run `anchor test` to green on a machine with working UDP.
- Deploy to devnet + create the first real market + set `CONFIG.marketPda`.
- If the judges want more: an AMM curve (price moves with buys) instead of
  fixed 1 USDC/share, multiple markets / market list page, and a "create
  market" form in the frontend (the program already supports it; the
  frontend only buys/resolves/claims today).
