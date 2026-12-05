/* SOL/USDC Prediction Market — V1 frontend (devnet).
 * Reads live SOL price from Pyth Hermes, reads the on-chain market account
 * over RPC, and builds Anchor instructions by hand (discriminators below
 * come from the program IDL — see README).
 *
 * Demo story in 30 seconds:
 *   1. The market asks: will SOL/USDC be above $X at time T?
 *   2. Buy YES or NO at 1 USDC per share.
 *   3. At expiry the Pyth oracle price decides; winners split the pool.
 */
"use strict";

// ------------------------------------------------------------------ config
const CONFIG = {
  rpc: "https://api.devnet.solana.com",
  programId: "CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan",
  // Set after the first market is created on devnet (or pass ?market=<pda>).
  marketPda: "11111111111111111111111111111111",
  usdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", // Circle devnet USDC (verified on devnet: 6 decimals)
  pythSolUsdFeedId:
    "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed03b2f6cb5e48c1d3bdaa1d5",
  hermes:
    "https://hermes.pyth.network/v2/updates/price/latest?ids[]=0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed03b2f6cb5e48c1d3bdaa1d5",
};

// Anchor instruction discriminators: first 8 bytes of sha256("global:<name>").
// Taken from the built IDL (target/idl/sol_usdc_prediction.json).
const DISCRIM = {
  createMarket: [103, 226, 97, 235, 200, 188, 251, 254],
  buyYes: [124, 76, 113, 130, 177, 112, 187, 104],
  buyNo: [89, 240, 244, 16, 196, 201, 190, 163],
  resolve: [246, 150, 236, 206, 108, 63, 58, 10],
  claim: [62, 198, 214, 193, 213, 159, 108, 210],
};

// ------------------------------------------------------------------ helpers
const $ = (id) => document.getElementById(id);
const { Connection, PublicKey, Transaction, TransactionInstruction,
        SystemProgram, SYSVAR_RENT_PUBKEY } = solanaWeb3;
const { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } = splToken;

const connection = new Connection(CONFIG.rpc, "confirmed");
const programId = new PublicKey(CONFIG.programId);
const usdcMint = new PublicKey(CONFIG.usdcMint);

function setStatus(msg, kind) {
  const el = $("status");
  el.textContent = msg;
  el.className = kind || "";
}

function fmtUsd(n) {
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function pda(seeds) {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}

// ------------------------------------------------------------------ live price + chart
const priceHistory = [];
const MAX_POINTS = 60;

function drawChart(strike) {
  const c = $("chart");
  const ctx = c.getContext("2d");
  const W = c.width, H = c.height;
  ctx.clearRect(0, 0, W, H);
  if (priceHistory.length < 2) {
    ctx.fillStyle = "#8b949e";
    ctx.font = "14px sans-serif";
    ctx.fillText("Loading live SOL price…", 16, H / 2);
    return;
  }
  const vals = priceHistory.map((p) => p.price);
  let min = Math.min(...vals, strike || Infinity);
  let max = Math.max(...vals, strike || -Infinity);
  const pad = (max - min) * 0.1 || 1;
  min -= pad; max += pad;
  const x = (i) => (i / (MAX_POINTS - 1)) * (W - 24) + 12;
  const y = (v) => H - 12 - ((v - min) / (max - min)) * (H - 24);

  if (strike) {
    ctx.strokeStyle = "#d29922";
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(strike));
    ctx.lineTo(W, y(strike));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#d29922";
    ctx.font = "12px sans-serif";
    ctx.fillText("strike " + fmtUsd(strike), 8, y(strike) - 6);
  }

  ctx.strokeStyle = "#58a6ff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  priceHistory.forEach((p, i) => {
    const px = x(i), py = y(p.price);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.stroke();
  const last = priceHistory[priceHistory.length - 1];
  ctx.fillStyle = "#58a6ff";
  ctx.beginPath();
  ctx.arc(x(priceHistory.length - 1), y(last.price), 4, 0, Math.PI * 2);
  ctx.fill();
}

async function pollPyth() {
  try {
    const res = await fetch(CONFIG.hermes);
    const json = await res.json();
    const parsed = json.parsed && json.parsed[0];
    if (!parsed) return;
    const price = Number(parsed.price.price) * Math.pow(10, parsed.price.expo);
    $("livePrice").innerHTML = fmtUsd(price) + " <small>USD</small>";
    priceHistory.push({ price, t: Date.now() });
    if (priceHistory.length > MAX_POINTS) priceHistory.shift();
    updateVerdict(price);
    drawChart(currentStrike);
  } catch (e) {
    $("livePrice").textContent = "unavailable";
  }
}

let currentStrike = null;
function updateVerdict(live) {
  const el = $("verdict");
  if (currentStrike == null) { el.textContent = "Waiting for market…"; return; }
  const diff = ((live - currentStrike) / currentStrike) * 100;
  if (live > currentStrike) {
    el.innerHTML = `<span class="yes">▲ YES is winning</span> — SOL is ${fmtUsd(live - currentStrike)} (${diff.toFixed(2)}%) above the strike.`;
  } else {
    el.innerHTML = `<span class="no">▼ NO is winning</span> — SOL is ${fmtUsd(currentStrike - live)} (${Math.abs(diff).toFixed(2)}%) below the strike.`;
  }
}

// ------------------------------------------------------------------ market state
// Market account layout: 8 discriminator | creator 32 | market_id u64 |
// question (u32 len + bytes) | strike i64 | expiry i64 | pyth_feed 32 |
// usdc_mint 32 | vault 32 | total_yes u64 | total_no u64 | resolved u8 |
// outcome_yes u8 | bump u8.
function decodeMarket(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 8;
  const creator = new PublicKey(buf.subarray(o, o + 32)); o += 32;
  const marketId = dv.getBigUint64(o, true); o += 8;
  const qlen = dv.getUint32(o, true); o += 4;
  const question = new TextDecoder().decode(buf.subarray(o, o + qlen)); o += qlen;
  const strike = Number(dv.getBigInt64(o, true)) / 1e6; o += 8;
  const expiry = Number(dv.getBigInt64(o, true)); o += 8;
  const pythFeed = new PublicKey(buf.subarray(o, o + 32)); o += 32;
  const mint = new PublicKey(buf.subarray(o, o + 32)); o += 32;
  const vault = new PublicKey(buf.subarray(o, o + 32)); o += 32;
  const totalYes = Number(dv.getBigUint64(o, true)); o += 8;
  const totalNo = Number(dv.getBigUint64(o, true)); o += 8;
  const resolved = buf[o] === 1; o += 1;
  const outcomeYes = buf[o] === 1; o += 1;
  return { creator, marketId, question, strike, expiry, pythFeed, mint, vault, totalYes, totalNo, resolved, outcomeYes };
}

let market = null;
let marketPda = null;

async function loadMarket() {
  const params = new URLSearchParams(location.search);
  const addr = params.get("market") || CONFIG.marketPda;
  if (!addr || addr === "11111111111111111111111111111111") {
    $("mktStatus").textContent = "No market yet";
    $("question").textContent = "No market created yet — create one from the README, then open ?market=<address>.";
    return;
  }
  try {
    marketPda = new PublicKey(addr);
    const info = await connection.getAccountInfo(marketPda);
    if (!info) { $("mktStatus").textContent = "Market not found"; return; }
    market = decodeMarket(info.data);
    currentStrike = market.strike;

    $("question").textContent = market.question;
    $("strikePrice").innerHTML = fmtUsd(market.strike) + " <small>USD</small>";
    const exp = new Date(market.expiry * 1000);
    $("marketMeta").textContent =
      `Strike ${fmtUsd(market.strike)} · Expiry ${exp.toLocaleString()} · 1 share = 1 USDC · Pool in vault`;
    $("mktStatus").textContent = market.resolved
      ? (market.outcomeYes ? "Resolved: YES won" : "Resolved: NO won")
      : (Date.now() / 1000 >= market.expiry ? "Expired — resolve me" : "Open for trading");
    $("progLabel").textContent = CONFIG.programId.slice(0, 4) + "…" + CONFIG.programId.slice(-4);
    $("explorerLink").href = `https://explorer.solana.com/address/${marketPda.toBase58()}?cluster=devnet`;

    const total = market.totalYes + market.totalNo;
    const yesPct = total ? Math.round((market.totalYes / total) * 100) : 50;
    $("yesPct").textContent = yesPct + "%";
    $("noPct").textContent = (100 - yesPct) + "%";
    $("yesShares").textContent = market.totalYes;
    $("noShares").textContent = market.totalNo;
    $("poolSize").textContent = total + " USDC";
    const winning = market.outcomeYes ? market.totalYes : market.totalNo;
    $("payoutPer").textContent = market.resolved && winning
      ? fmtUsd(total / winning) + " per share"
      : (total ? "— (decided at expiry)" : "—");

    drawChart(currentStrike);
    loadFeed();
  } catch (e) {
    $("mktStatus").textContent = "Error loading market";
    console.error(e);
  }
}

// ------------------------------------------------------------------ recent trades
function localTrades() {
  try { return JSON.parse(localStorage.getItem("solpm_trades") || "[]"); }
  catch { return []; }
}
function recordLocalTrade(side, shares) {
  const t = localTrades();
  t.unshift({ side, shares, t: Date.now() });
  localStorage.setItem("solpm_trades", JSON.stringify(t.slice(0, 20)));
}

async function loadFeed() {
  const ul = $("feed");
  const items = [];
  for (const t of localTrades()) {
    items.push(`<li><span><b>${t.side}</b> — you bought ${t.shares} share${t.shares > 1 ? "s" : ""}</span><span class="muted">${new Date(t.t).toLocaleTimeString()}</span></li>`);
  }
  try {
    const sigs = await connection.getSignaturesForAddress(marketPda, { limit: 8 });
    for (const s of sigs) {
      const when = s.blockTime ? new Date(s.blockTime * 1000).toLocaleTimeString() : "";
      items.push(`<li><span>on-chain tx <span class="amt">${s.signature.slice(0, 8)}…${s.signature.slice(-4)}</span></span><span class="muted">${when}</span></li>`);
    }
  } catch (e) { /* feed is best-effort */ }
  ul.innerHTML = items.length ? items.join("") : `<li><span class="muted">No trades yet — be the first.</span></li>`;
}

// ------------------------------------------------------------------ wallet + buy
let wallet = null;

async function connectWallet() {
  if (!window.solana || !window.solana.isPhantom) {
    setStatus("No Phantom wallet found — install Phantom and switch it to Devnet, then refresh.", "err");
    return;
  }
  try {
    const res = await window.solana.connect();
    wallet = res.publicKey;
    $("connectBtn").textContent = wallet.toBase58().slice(0, 4) + "…" + wallet.toBase58().slice(-4);
    setStatus("Wallet connected: " + wallet.toBase58(), "ok");
  } catch (e) {
    setStatus("Wallet connection rejected.", "err");
  }
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

function ixData(discrim, arg) {
  const parts = [Buffer.from(discrim)];
  if (arg !== undefined) parts.push(u64le(arg));
  return Buffer.concat(parts);
}

async function sendIx(ix) {
  const tx = new Transaction().add(ix);
  tx.feePayer = wallet;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  const signed = await window.solana.signTransaction(tx);
  const sig = await connection.sendRawTransaction(signed.serialize());
  await connection.confirmTransaction(sig, "confirmed");
  return sig;
}

function positionPdaFor(owner, isYes) {
  return pda([
    Buffer.from("position"),
    marketPda.toBuffer(),
    owner.toBuffer(),
    Buffer.from([isYes ? 1 : 0]),
  ]);
}

async function buy(isYes) {
  if (!wallet) { setStatus("Connect your wallet first.", "err"); return; }
  if (!market || market.resolved) { setStatus("Market is not open.", "err"); return; }
  const amount = Math.floor(Number($("amount").value || "0"));
  if (amount < 1) { setStatus("Amount must be at least 1 USDC.", "err"); return; }
  const vault = pda([Buffer.from("vault"), marketPda.toBuffer()]);
  const userUsdc = getAssociatedTokenAddressSync(usdcMint, wallet);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: wallet, isSigner: true, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: positionPdaFor(wallet, isYes), isSigner: false, isWritable: true },
      { pubkey: userUsdc, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: ixData(isYes ? DISCRIM.buyYes : DISCRIM.buyNo, amount * 1_000_000),
  });
  try {
    setStatus("Sending transaction…");
    const sig = await sendIx(ix);
    recordLocalTrade(isYes ? "YES" : "NO", amount);
    setStatus(`Bought ${amount} ${isYes ? "YES" : "NO"} share(s). Tx: ${sig.slice(0, 12)}…`, "ok");
    await loadMarket();
  } catch (e) {
    setStatus("Buy failed: " + (e && e.message ? e.message : e), "err");
  }
}

async function resolve() {
  if (!wallet) { setStatus("Connect your wallet first.", "err"); return; }
  if (!market) return;
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: wallet, isSigner: true, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: market.pythFeed, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(DISCRIM.resolve),
  });
  try {
    setStatus("Resolving via Pyth…");
    const sig = await sendIx(ix);
    setStatus("Resolved! Tx: " + sig.slice(0, 12) + "…", "ok");
    await loadMarket();
  } catch (e) {
    setStatus("Resolve failed: " + (e && e.message ? e.message : e), "err");
  }
}

async function claim() {
  if (!wallet) { setStatus("Connect your wallet first.", "err"); return; }
  if (!market || !market.resolved) { setStatus("Market is not resolved yet.", "err"); return; }
  const vault = pda([Buffer.from("vault"), marketPda.toBuffer()]);
  const userUsdc = getAssociatedTokenAddressSync(usdcMint, wallet);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: wallet, isSigner: true, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: positionPdaFor(wallet, market.outcomeYes), isSigner: false, isWritable: true },
      { pubkey: userUsdc, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(DISCRIM.claim),
  });
  try {
    setStatus("Claiming…");
    const sig = await sendIx(ix);
    setStatus("Claimed! Tx: " + sig.slice(0, 12) + "…", "ok");
    await loadMarket();
  } catch (e) {
    setStatus("Claim failed (did your side win?): " + (e && e.message ? e.message : e), "err");
  }
}

// ------------------------------------------------------------------ wire up
$("connectBtn").addEventListener("click", connectWallet);
$("buyYes").addEventListener("click", () => buy(true));
$("buyNo").addEventListener("click", () => buy(false));
$("resolveBtn").addEventListener("click", resolve);
$("claimBtn").addEventListener("click", claim);
$("copyLinkBtn").addEventListener("click", async () => {
  const url = marketPda
    ? `${location.origin}${location.pathname}?market=${marketPda.toBase58()}`
    : location.href;
  try {
    await navigator.clipboard.writeText(url);
    setStatus("Market link copied — share it and the pool grows.", "ok");
  } catch {
    setStatus(url);
  }
});

$("progLabel").textContent = CONFIG.programId.slice(0, 4) + "…" + CONFIG.programId.slice(-4);
loadMarket();
pollPyth();
setInterval(pollPyth, 5000);
setInterval(loadMarket, 15000);
