// Generates tests/fixtures/mock-pyth.json — a mock Pyth SOL/USD price account
// for localnet tests, loaded by the test validator (see Anchor.toml
// [test.validator] account). Layout follows pyth-sdk-solana 0.10.0
// `GenericPriceAccount<32, ()>` (SolanaPriceAccount), total 3312 bytes.
//
// Field offsets (repr(C)):
//   magic u32 @0 (= 0xa1b2c3d4), ver u32 @4 (= 2), atype u32 @8 (= 3 Price),
//   size u32 @12 (= 3312), ptype u32 @16 (= 1 Price), expo i32 @20,
//   num u32 @24, num_qt u32 @28, last_slot u64 @32, valid_slot u64 @40,
//   ema_price Rational{val,numer,denom} @48 (3 x i64),
//   ema_conf Rational @72 (3 x i64), timestamp i64 @96,
//   min_pub u8 @104, drv2 u8 @105, drv3 u16 @106, drv4 u32 @108,
//   prod Pubkey @112, next Pubkey @144, prev_slot u64 @176,
//   prev_price i64 @184, prev_conf u64 @192, prev_timestamp i64 @200,
//   agg PriceInfo @208: price i64 @208, conf u64 @216, status u32 @224
//   (= 1 Trading), corp_act u32 @228, pub_slot u64 @232,
//   comp [PriceComp; 32] @240 (96 bytes each, all zero here).
//
// Usage: node scripts/gen-mock-pyth.mjs [price-mantissa] [expo]
//   Default: $190.25 with expo -8 -> mantissa 19025000000.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SIZE = 3312;
const PYTH_PROGRAM_ID = "FsJ3A3u2vn5cTVofAjvy6y5kwABJAqYWpe4975bi2ep";
const FEED = "H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG";

const mantissa = BigInt(process.argv[2] || "19025000000");
const expo = Number(process.argv[3] || "-8");

// resolve() now requires a live, fresh price (MAX_PRICE_AGE_SECONDS = 120s),
// so the fixture's timestamp must be "now". Regenerate this file immediately
// before starting the test validator (see README § Tests); a fixture
// generated hours ago will fail resolve() with StalePythPrice.
const nowSec = BigInt(Math.floor(Date.now() / 1000));

const data = Buffer.alloc(SIZE);
data.writeUInt32LE(0xa1b2c3d4, 0);
data.writeUInt32LE(2, 4);
data.writeUInt32LE(3, 8);
data.writeUInt32LE(SIZE, 12);
data.writeUInt32LE(1, 16);
data.writeInt32LE(expo, 20);
data.writeUInt32LE(1, 24);
data.writeUInt32LE(0, 28);
data.writeBigUInt64LE(0n, 32);
data.writeBigUInt64LE(0n, 40);
// ema_price Rational @48
data.writeBigInt64LE(mantissa, 48);
data.writeBigInt64LE(1n, 56);
data.writeBigInt64LE(1n, 64);
// ema_conf Rational @72
data.writeBigInt64LE(0n, 72);
data.writeBigInt64LE(1n, 80);
data.writeBigInt64LE(1n, 88);
// timestamp @96
data.writeBigInt64LE(nowSec, 96);
data.writeUInt8(1, 104); // min_pub
// prod @112, next @144: zeros
data.writeBigUInt64LE(0n, 176); // prev_slot
data.writeBigInt64LE(mantissa, 184); // prev_price
data.writeBigUInt64LE(0n, 192); // prev_conf
data.writeBigInt64LE(nowSec, 200); // prev_timestamp
// agg PriceInfo @208
data.writeBigInt64LE(mantissa, 208); // price
data.writeBigUInt64LE(0n, 216); // conf
data.writeUInt32LE(1, 224); // status = Trading
data.writeUInt32LE(0, 228); // corp_act
data.writeBigUInt64LE(0n, 232); // pub_slot

const out = {
  pubkey: FEED,
  account: {
    lamports: 30000000,
    data: [data.toString("base64"), "base64"],
    owner: PYTH_PROGRAM_ID,
    executable: false,
    rentEpoch: 0,
  },
};

const dir = path.join(__dirname, "..", "tests", "fixtures");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "mock-pyth.json"), JSON.stringify(out, null, 2));
console.log(`Wrote tests/fixtures/mock-pyth.json (price mantissa ${mantissa}, expo ${expo})`);
