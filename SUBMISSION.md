# Submission draft — Solana "Perps and Prediction Markets" hackathon
<!-- DRAFT — do NOT submit from here. Roby submits on hackathons.solana.com
     from his own account (Register → Submit Project). Deadline: Wed 9 Dec 2026
     04:00 WIB (Tue 8 Dec 16:00 ET). -->

## Project
**SOL/USDC Prediction Market** — "Will SOL be above $X at time T?"
A binary prediction market: buy YES/NO shares at a fixed 1 USDC per share,
the Pyth SOL/USD oracle decides at expiry, winners split the whole pool
pro-rata (parimutuel). No AMM curve in V1 — the pool is the prize.

## Links (fill in before submitting)
- GitHub repo: https://github.com/lembang78/solana-prediction-market (public, pushed 6 Dec 2026)
- Live demo: _not available yet — see "Known limitation" below_
- Demo video (max 3 min): <TODO: Roby's video link>
- Program (devnet): `CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan`
  - Explorer: https://explorer.solana.com/address/CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan?cluster=devnet

## What was built during the hackathon
- **23 Nov 2026 — V1** (commit `1423baf`): Anchor 0.31.1 program
  (`create_market`, `buy_yes`, `buy_no`, `resolve`, `claim`), full mocha
  test suite, plain HTML/JS frontend (live Pyth Hermes price + chart,
  YES/NO odds, pool, buy/resolve/claim, shareable `?market=` links).
- **25 Nov 2026 — F1–F3 fixes** (commit `98f9d9b`): resolve pins the Pyth
  feed recorded at creation (F1); claims pay from the fixed pool instead of
  the live vault balance (F2); resolve requires a live Trading price no
  older than 120 s and rejects non-positive prices (F3).
- **6 Dec 2026 — deploy + E2E proof** (this sprint): `anchor build` passes;
  program deployed to devnet (slot 529843970, tx
  `93wddK5Digz91spaKAyrtPQEUbFMC1MpeVVKGcemHvsCbuhpe46RpDVikC9vMYNEqhui77T34ubBbEpBXEckj3b`);
  full flow proven end-to-end against the exact deployed binary with LiteSVM
  — 12/12 checks pass (create market, buy YES/NO, wrong-feed resolve
  rejected, resolve YES at mock $190.25 > $180, exact pro-rata claim,
  loser claim rejected). See `scripts/litesvm-e2e.mjs`.
- Frontend bug fixed 6 Dec: the devnet USDC mint in `frontend/app.js` was an
  invalid address; corrected to the verified Circle devnet USDC mint
  `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (6 decimals).

## What is NOT done (honest status for the judges)
- **No live devnet market yet.** The legacy Pyth program
  (`FsJ3A3u2vn5cTVofAjvy6y5kwABJAqYWpe4975bi2ep`) and its SOL/USD feed
  account (`H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG`) **do not exist
  on devnet** — verified 6 Dec 2026 on two devnet RPCs (the feed exists on
  mainnet only; Pyth's devnet program is now the Pyth Core program
  `gSbePebfvPy7tRqimPoVecS2UsBvYv46ynrzWocc92s`). `create_market`
  correctly refuses a missing feed, so no market PDA exists and the
  frontend still shows the placeholder market. The fix is a Pyth Core
  migration of `resolve()` (store a feed ID, verify a signed
  `PriceUpdateV2`) — scoped as the next step, not attempted in this sprint.
- The mocha suite (`anchor test`) cannot run on the build VM (local
  validator panics: io_uring blocked); the LiteSVM harness above is the
  runnable proof instead. It should be run on a normal machine/CI.
- F4–F12 findings from the 25 Nov self-review are untouched.

## Why this belongs on Solana
Prediction markets need cheap, fast settlement and a trustworthy price feed.
The whole lifecycle — create, buy, resolve, claim — is on-chain in one
program; the oracle is Pyth; a share costs exactly 1 USDC and the pool
pays out in a single claim transaction. Built for real users: the frontend
shows the live price next to the strike with a plain-language verdict
("YES is winning / NO is winning") before anyone spends a cent.
