// LiteSVM end-to-end validation of the DEPLOYED sol-usdc-prediction binary
// (same .so bytes as devnet program CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan).
// Local validator cannot run on this VM (io_uring blocked), so LiteSVM runs
// the program in-process with a mock Pyth feed at the real feed address.
// Setup once: mkdir -p /tmp/litesvm-e2e && cd /tmp/litesvm-e2e && npm install litesvm @solana/kit
// Usage: node scripts/gen-mock-pyth.mjs && cp scripts/litesvm-e2e.mjs /tmp/litesvm-e2e/e2e.mjs && cd /tmp/litesvm-e2e && node e2e.mjs
// (ESM imports resolve from the script's location, so run a copy from /tmp/litesvm-e2e)
import { LiteSVM, Clock, FailedTransactionMetadata } from 'litesvm';
import {
  generateKeyPairSigner,
  address,
  lamports,
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstruction,
  signTransactionMessageWithSigners,
  getProgramDerivedAddress,
  addSignersToInstruction,
  getAddressEncoder,
  AccountRole,
} from '@solana/kit';
import fs from 'node:fs';

const PROGRAM = address('CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan');
const PYTH_PROGRAM = address('FsJ3A3u2vn5cTVofAjvy6y5kwABJAqYWpe4975bi2ep');
const PYTH_FEED = address('H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG');
const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const SYSVAR_RENT = address('SysvarRent111111111111111111111111111111111');
const SO_PATH = '/home/hatch/workspace/solana-prediction-market/target/deploy/sol_usdc_prediction.so';
const FIXTURE = '/home/hatch/workspace/solana-prediction-market/tests/fixtures/mock-pyth.json';
const SHARE = 1_000_000n; // 1 USDC in base units

const DISCRIM = {
  createMarket: [103, 226, 97, 235, 200, 188, 251, 254],
  buyYes: [124, 76, 113, 130, 177, 112, 187, 104],
  buyNo: [89, 240, 244, 16, 196, 201, 190, 163],
  resolve: [246, 150, 236, 206, 108, 63, 58, 10],
  claim: [62, 198, 214, 193, 213, 159, 108, 210],
};

const enc = getAddressEncoder();
const u64le = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const i64le = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(n), true); return b; };
const u32le = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const str = (s) => new TextEncoder().encode(s);

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  PASS: ${name}`); }
  else { failed++; console.log(`  FAIL: ${name} ${extra}`); }
}

async function pda(seeds) {
  const [addr] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds });
  return addr;
}
function ix(programAddress, accounts, data) { return { programAddress, accounts, data }; }
function meta(addr, role) { return { address: addr, role }; }

async function send(svm, payer, instructions, signers) {
  const withSigners = instructions.map((i) => addSignersToInstruction(signers, i));
  const tx = await pipe(
    createTransactionMessage({ version: 0 }),
    (t) => setTransactionMessageFeePayerSigner(payer, t),
    (t) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(t),
    (t) => withSigners.reduce((acc, i) => appendTransactionMessageInstruction(i, acc), t),
    (t) => signTransactionMessageWithSigners(t),
  );
  const res = svm.sendTransaction(tx);
  if (res instanceof FailedTransactionMetadata) {
    const logs = res.meta()?.logMessages?.join('\n    ') ?? '';
    throw new Error(`tx failed: ${res.err()}${logs ? '\n    logs:\n    ' + logs : ''}`);
  }
  return res;
}

async function main() {
  const svm = new LiteSVM();
  const payer = await generateKeyPairSigner();
  svm.airdrop(payer.address, lamports(100_000_000_000n));
  svm.addProgramFromFile(PROGRAM, SO_PATH);

  // Clock starts at 0 on LiteSVM: set it to real now.
  const now = Math.floor(Date.now() / 1000);
  const clock = svm.getClock();
  svm.setClock(new Clock(clock.slot, BigInt(now), clock.epoch, clock.leaderScheduleEpoch, BigInt(now)));

  // Mock Pyth feed at the real feed address, owned by the Pyth program.
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const feedData = Buffer.from(fixture.account.data[0], 'base64');
  svm.setAccount({
    address: PYTH_FEED,
    lamports: 30_000_000n,
    data: new Uint8Array(feedData),
    programAddress: PYTH_PROGRAM,
    executable: false,
  });

  // --- USDC mint (payer is mint authority, like the mocha tests) ---
  const mintKp = await generateKeyPairSigner();
  const mint = mintKp.address;
  const createMintIx = ix(SYSTEM_PROGRAM, [
    meta(payer.address, AccountRole.WRITABLE_SIGNER),
    meta(mint, AccountRole.WRITABLE_SIGNER),
  ], concat(new Uint8Array([0, 0, 0, 0]), u64le(1_000_000_000), u64le(82), enc.encode(TOKEN_PROGRAM)));
  const initMintIx = ix(TOKEN_PROGRAM, [
    meta(mint, AccountRole.WRITABLE),
    meta(SYSVAR_RENT, AccountRole.READONLY),
  ], concat(new Uint8Array([0, 6]), enc.encode(payer.address), new Uint8Array([0])));
  await send(svm, payer, [createMintIx, initMintIx], [payer, mintKp]);
  console.log('mint created:', mint);

  async function fundUser(user, amountUsdc) {
    const [ata] = await getProgramDerivedAddress({
      programAddress: ATA_PROGRAM,
      seeds: [enc.encode(user.address), enc.encode(TOKEN_PROGRAM), enc.encode(mint)],
    });
    const createAtaIx = ix(ATA_PROGRAM, [
      meta(payer.address, AccountRole.WRITABLE_SIGNER),
      meta(ata, AccountRole.WRITABLE),
      meta(user.address, AccountRole.READONLY),
      meta(mint, AccountRole.READONLY),
      meta(SYSTEM_PROGRAM, AccountRole.READONLY),
      meta(TOKEN_PROGRAM, AccountRole.READONLY),
    ], new Uint8Array(0));
    const mintToIx = ix(TOKEN_PROGRAM, [
      meta(mint, AccountRole.WRITABLE),
      meta(ata, AccountRole.WRITABLE),
      meta(payer.address, AccountRole.READONLY_SIGNER),
    ], concat(new Uint8Array([7]), u64le(BigInt(amountUsdc) * SHARE)));
    await send(svm, payer, [createAtaIx, mintToIx], [payer]);
    return ata;
  }
  function tokenBalance(ataAddr) {
    const acc = svm.getAccount(ataAddr);
    if (!acc) return 0n;
    const data = acc.data;
    return new DataView(data.buffer, data.byteOffset + 64, 8).getBigUint64(0, true);
  }

  const alice = await generateKeyPairSigner();
  const bob = await generateKeyPairSigner();
  svm.airdrop(alice.address, lamports(10_000_000_000n));
  svm.airdrop(bob.address, lamports(10_000_000_000n));
  const aliceUsdc = await fundUser(alice, 1000);
  const bobUsdc = await fundUser(bob, 1000);
  check('alice funded 1000 USDC', tokenBalance(aliceUsdc) === 1000n * SHARE);
  check('bob funded 1000 USDC', tokenBalance(bobUsdc) === 1000n * SHARE);

  // --- Market 1: strike $180, expiry now+30s, mock Pyth $190.25 ---
  const marketId = 1n;
  const marketPda = await pda([str('market'), enc.encode(payer.address), u64le(marketId)]);
  const vaultPda = await pda([str('vault'), enc.encode(marketPda)]);
  const expiry = now + 30;
  const question = 'Will SOL/USDC be above $180 at expiry?';
  const createIx = ix(PROGRAM, [
    meta(payer.address, AccountRole.WRITABLE_SIGNER),
    meta(marketPda, AccountRole.WRITABLE),
    meta(vaultPda, AccountRole.WRITABLE),
    meta(mint, AccountRole.READONLY),
    meta(PYTH_FEED, AccountRole.READONLY),
    meta(TOKEN_PROGRAM, AccountRole.READONLY),
    meta(SYSTEM_PROGRAM, AccountRole.READONLY),
    meta(SYSVAR_RENT, AccountRole.READONLY),
  ], concat(
    new Uint8Array(DISCRIM.createMarket), u64le(marketId),
    u32le(question.length), str(question), i64le(180_000_000), i64le(expiry),
  ));
  await send(svm, payer, [createIx], [payer]);
  console.log('market 1 PDA:', marketPda);
  const m1 = svm.getAccount(marketPda);
  check('market 1 account created', !!m1 && m1.data.length > 100);

  async function buy(user, userUsdc, isYes, usdcAmount) {
    const pos = await pda([str('position'), enc.encode(marketPda), enc.encode(user.address), new Uint8Array([isYes ? 1 : 0])]);
    const buyIx = ix(PROGRAM, [
      meta(user.address, AccountRole.WRITABLE_SIGNER),
      meta(marketPda, AccountRole.WRITABLE),
      meta(vaultPda, AccountRole.WRITABLE),
      meta(pos, AccountRole.WRITABLE),
      meta(userUsdc, AccountRole.WRITABLE),
      meta(TOKEN_PROGRAM, AccountRole.READONLY),
      meta(SYSTEM_PROGRAM, AccountRole.READONLY),
    ], concat(new Uint8Array(isYes ? DISCRIM.buyYes : DISCRIM.buyNo), u64le(BigInt(usdcAmount) * SHARE)));
    await send(svm, user, [buyIx], [user]);
    return pos;
  }
  const aliceYesPos = await buy(alice, aliceUsdc, true, 10);
  const bobNoPos = await buy(bob, bobUsdc, false, 20);
  check('alice bought 10 YES (990 USDC left)', tokenBalance(aliceUsdc) === 990n * SHARE);
  check('bob bought 20 NO (980 USDC left)', tokenBalance(bobUsdc) === 980n * SHARE);
  check('vault holds 30 USDC', tokenBalance(vaultPda) === 30n * SHARE);

  // --- F1 negative: resolve with the WRONG feed must fail ---
  let f1Rejected = false;
  try {
    const badResolveIx = ix(PROGRAM, [
      meta(payer.address, AccountRole.WRITABLE_SIGNER),
      meta(marketPda, AccountRole.WRITABLE),
      meta(mint, AccountRole.READONLY), // wrong feed
    ], new Uint8Array(DISCRIM.resolve));
    await send(svm, payer, [badResolveIx], [payer]);
  } catch (e) { f1Rejected = String(e).includes('ConstraintAddress') || String(e).includes('failed'); }
  check('F1: resolve with wrong feed rejected', f1Rejected);

  // --- advance clock past expiry, resolve, claim ---
  const c2 = svm.getClock();
  svm.setClock(new Clock(c2.slot + 100n, BigInt(expiry + 5), c2.epoch, c2.leaderScheduleEpoch, BigInt(expiry + 5)));
  const resolveIx = ix(PROGRAM, [
    meta(payer.address, AccountRole.WRITABLE_SIGNER),
    meta(marketPda, AccountRole.WRITABLE),
    meta(PYTH_FEED, AccountRole.READONLY),
  ], new Uint8Array(DISCRIM.resolve));
  await send(svm, payer, [resolveIx], [payer]);
  const m1After = svm.getAccount(marketPda);
  const mdata = m1After.data;
  // Decode per Market layout: 8 disc | creator 32 | id 8 | qlen 4 | question qlen | strike 8 | expiry 8 | pyth 32 | mint 32 | vault 32 | yes 8 | no 8 | resolved 1 | outcome 1 | bump 1
  let o = 8 + 32 + 8;
  const qlen = new DataView(mdata.buffer, mdata.byteOffset + o, 4).getUint32(0, true); o += 4 + qlen;
  o += 8 + 8 + 32 + 32 + 32 + 8 + 8;
  const resolved = mdata[o] === 1;
  const outcomeYes = mdata[o + 1] === 1;
  check('market resolved', resolved);
  check('outcome YES (mock $190.25 > $180)', outcomeYes);

  const claimIx = ix(PROGRAM, [
    meta(alice.address, AccountRole.WRITABLE_SIGNER),
    meta(marketPda, AccountRole.READONLY),
    meta(vaultPda, AccountRole.WRITABLE),
    meta(aliceYesPos, AccountRole.WRITABLE),
    meta(aliceUsdc, AccountRole.WRITABLE),
    meta(TOKEN_PROGRAM, AccountRole.READONLY),
  ], new Uint8Array(DISCRIM.claim));
  await send(svm, alice, [claimIx], [alice]);
  check('alice claimed: 990 + 30 = 1020 USDC (pool 30 / 10 winning shares)', tokenBalance(aliceUsdc) === 1020n * SHARE, `got ${tokenBalance(aliceUsdc) / SHARE}`);
  check('vault empty after claim', tokenBalance(vaultPda) === 0n);

  // Loser (bob, NO) cannot claim.
  let loserRejected = false;
  try {
    const bobClaimIx = ix(PROGRAM, [
      meta(bob.address, AccountRole.WRITABLE_SIGNER),
      meta(marketPda, AccountRole.READONLY),
      meta(vaultPda, AccountRole.WRITABLE),
      meta(bobNoPos, AccountRole.WRITABLE),
      meta(bobUsdc, AccountRole.WRITABLE),
      meta(TOKEN_PROGRAM, AccountRole.READONLY),
    ], new Uint8Array(DISCRIM.claim));
    await send(svm, bob, [bobClaimIx], [bob]);
  } catch { loserRejected = true; }
  check('loser (bob NO) claim rejected', loserRejected);

  console.log(`\nE2E RESULT: ${passed} passed, ${failed} failed`);
  console.log('market1 PDA:', marketPda, '| vault:', vaultPda);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error('E2E ERROR:', e.message); console.error(e.stack); process.exit(1); });
