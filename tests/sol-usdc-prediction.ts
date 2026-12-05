import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  createAssociatedTokenAccountInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  getMinimumBalanceForRentExemption,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import { assert } from "chai";
import { SolUsdcPrediction } from "../target/types/sol_usdc_prediction";

// Devnet Pyth SOL/USD feed account. On localnet the test validator loads a
// mock account at this same address from tests/fixtures/mock-pyth.json
// (see Anchor.toml [test.validator] account), owned by the Pyth program,
// so the program's Pyth check passes with a fixed price of $190.25.
const PYTH_PROGRAM_ID = new PublicKey(
  "FsJ3A3u2vn5cTVofAjvy6y5kwABJAqYWpe4975bi2ep"
);
const PYTH_SOL_USD_FEED = new PublicKey(
  "H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG"
);
const USDC_DECIMALS = 6;
const SHARE = 1_000_000; // 1 USDC in base units

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("sol-usdc-prediction", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace
    .SolUsdcPrediction as Program<SolUsdcPrediction>;
  const connection = provider.connection;

  const alice = Keypair.generate();
  const bob = Keypair.generate();
  let usdcMint: PublicKey;
  let aliceUsdc: PublicKey;
  let bobUsdc: PublicKey;

  const marketId = new anchor.BN(1);
  const [marketPda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("market"),
      provider.wallet.publicKey.toBuffer(),
      marketId.toArrayLike(Buffer, "le", 8),
    ],
    program.programId
  );
  const [vaultPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), marketPda.toBuffer()],
    program.programId
  );

  const usdc = (n: number) => n * SHARE;

  async function tokenBalance(ata: PublicKey): Promise<number> {
    const bal = await connection.getTokenAccountBalance(ata);
    return Number(bal.value.amount);
  }

  async function createUserWithUsdc(user: Keypair, amount: number) {
    const ata = getAssociatedTokenAddressSync(usdcMint, user.publicKey);
    const tx = new Transaction().add(
      createAssociatedTokenAccountInstruction(
        provider.wallet.publicKey,
        ata,
        user.publicKey,
        usdcMint
      ),
      createMintToInstruction(usdcMint, ata, provider.wallet.publicKey, amount)
    );
    await provider.sendAndConfirm(tx, []);
    return ata;
  }

  function positionPda(owner: PublicKey, isYes: boolean): PublicKey {
    return positionPdaFor(marketPda, owner, isYes);
  }

  function positionPdaFor(
    market: PublicKey,
    owner: PublicKey,
    isYes: boolean
  ): PublicKey {
    const [pda] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("position"),
        market.toBuffer(),
        owner.toBuffer(),
        Buffer.from([isYes ? 1 : 0]),
      ],
      program.programId
    );
    return pda;
  }

  it("sets up a USDC mint and funds two users", async () => {
    // The local validator's faucet can be rate-limited/empty, so fund users
    // with direct transfers from the provider wallet (the validator mint,
    // which holds 500M SOL) instead of requestAirdrop.
    const fundTx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: provider.wallet.publicKey,
        toPubkey: alice.publicKey,
        lamports: 2_000_000_000,
      }),
      SystemProgram.transfer({
        fromPubkey: provider.wallet.publicKey,
        toPubkey: bob.publicKey,
        lamports: 2_000_000_000,
      })
    );
    await provider.sendAndConfirm(fundTx, []);

    const mintKp = Keypair.generate();
    usdcMint = mintKp.publicKey;
    const lamports = await getMinimumBalanceForRentExemption(MINT_SIZE);
    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: provider.wallet.publicKey,
        newAccountPubkey: usdcMint,
        space: MINT_SIZE,
        lamports,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMintInstruction(
        usdcMint,
        USDC_DECIMALS,
        provider.wallet.publicKey,
        null
      )
    );
    await provider.sendAndConfirm(tx, [mintKp]);

    aliceUsdc = await createUserWithUsdc(alice, usdc(1000));
    bobUsdc = await createUserWithUsdc(bob, usdc(1000));
    assert.equal(await tokenBalance(aliceUsdc), usdc(1000));
    assert.equal(await tokenBalance(bobUsdc), usdc(1000));

    // Sanity: the mock Pyth feed must be loaded by the validator.
    const feed = await connection.getAccountInfo(PYTH_SOL_USD_FEED);
    assert.isNotNull(feed, "mock Pyth feed account not loaded");
    assert.equal(feed.owner.toBase58(), PYTH_PROGRAM_ID.toBase58());
  });

  it("creates a market (strike $180, expiry in ~10s)", async () => {
    const now = Math.floor(Date.now() / 1000);
    const expiry = now + 10;
    await program.methods
      .createMarket(
        marketId,
        "Will SOL/USDC be above $180 at expiry?",
        new anchor.BN(180_000_000),
        new anchor.BN(expiry)
      )
      .accounts({
        creator: provider.wallet.publicKey,
        market: marketPda,
        vault: vaultPda,
        usdcMint,
        pythFeed: PYTH_SOL_USD_FEED,
      })
      .rpc();

    const market = await program.account.market.fetch(marketPda);
    assert.equal(market.question, "Will SOL/USDC be above $180 at expiry?");
    assert.equal(market.strikePrice.toNumber(), 180_000_000);
    assert.equal(market.expiry.toNumber(), expiry);
    assert.isFalse(market.resolved);
    assert.equal(market.totalYesShares.toNumber(), 0);
    assert.equal(market.totalNoShares.toNumber(), 0);
  });

  it("rejects a sub-1-USDC buy", async () => {
    try {
      await program.methods
        .buyYes(new anchor.BN(500_000))
        .accounts({
          user: alice.publicKey,
          market: marketPda,
          vault: vaultPda,
          position: positionPda(alice.publicKey, true),
          userUsdc: aliceUsdc,
        })
        .signers([alice])
        .rpc();
      assert.fail("expected AmountTooSmall error");
    } catch (e: any) {
      assert.include(e.toString(), "AmountTooSmall");
    }
  });

  it("alice buys 10 YES, bob buys 20 NO", async () => {
    await program.methods
      .buyYes(new anchor.BN(usdc(10)))
      .accounts({
        user: alice.publicKey,
        market: marketPda,
        vault: vaultPda,
        position: positionPda(alice.publicKey, true),
        userUsdc: aliceUsdc,
      })
      .signers([alice])
      .rpc();

    await program.methods
      .buyNo(new anchor.BN(usdc(20)))
      .accounts({
        user: bob.publicKey,
        market: marketPda,
        vault: vaultPda,
        position: positionPda(bob.publicKey, false),
        userUsdc: bobUsdc,
      })
      .signers([bob])
      .rpc();

    const market = await program.account.market.fetch(marketPda);
    assert.equal(market.totalYesShares.toNumber(), 10);
    assert.equal(market.totalNoShares.toNumber(), 20);
    assert.equal(await tokenBalance(vaultPda), usdc(30));
    assert.equal(await tokenBalance(aliceUsdc), usdc(990));
    assert.equal(await tokenBalance(bobUsdc), usdc(980));

    const alicePosition = await program.account.position.fetch(
      positionPda(alice.publicKey, true)
    );
    assert.equal(alicePosition.shares.toNumber(), 10);
    assert.isTrue(alicePosition.isYes);
  });

  it("cannot resolve before expiry", async () => {
    try {
      await program.methods
        .resolve()
        .accounts({
          caller: provider.wallet.publicKey,
          market: marketPda,
          pythFeed: PYTH_SOL_USD_FEED,
        })
        .rpc();
      assert.fail("expected TooEarlyToResolve error");
    } catch (e: any) {
      assert.include(e.toString(), "TooEarlyToResolve");
    }
  });

  it("rejects resolve with the wrong Pyth feed (F1)", async () => {
    // Anchor checks the `address = market.pyth_feed` constraint before the
    // handler runs, so this fails even before expiry — with a constraint
    // error, not TooEarlyToResolve. Any other account (here: the USDC mint)
    // must be rejected, or anyone could pick the outcome.
    try {
      await program.methods
        .resolve()
        .accounts({
          caller: provider.wallet.publicKey,
          market: marketPda,
          pythFeed: usdcMint,
        })
        .rpc();
      assert.fail("expected ConstraintAddress error");
    } catch (e: any) {
      assert.include(e.toString(), "ConstraintAddress");
    }
  });

  it("resolves YES (Pyth $190.25 > strike $180) and alice claims the pool", async () => {
    await sleep(11_000); // wait past the 10s expiry
    await program.methods
      .resolve()
      .accounts({
        caller: provider.wallet.publicKey,
        market: marketPda,
        pythFeed: PYTH_SOL_USD_FEED,
      })
      .rpc();

    const market = await program.account.market.fetch(marketPda);
    assert.isTrue(market.resolved);
    assert.isTrue(market.outcomeYes);

    await program.methods
      .claim()
      .accounts({
        user: alice.publicKey,
        market: marketPda,
        vault: vaultPda,
        position: positionPda(alice.publicKey, true),
        userUsdc: aliceUsdc,
      })
      .signers([alice])
      .rpc();

    // Alice was the only YES holder: 10 of 10 winning shares, so she takes
    // the whole 30 USDC pool: 990 + 30 = 1020.
    assert.equal(await tokenBalance(aliceUsdc), usdc(1020));
    assert.equal(await tokenBalance(vaultPda), 0);
  });

  it("losers cannot claim", async () => {
    try {
      await program.methods
        .claim()
        .accounts({
          user: bob.publicKey,
          market: marketPda,
          vault: vaultPda,
          position: positionPda(bob.publicKey, false),
          userUsdc: bobUsdc,
        })
        .signers([bob])
        .rpc();
      assert.fail("expected LosingSide error");
    } catch (e: any) {
      assert.include(e.toString(), "LosingSide");
    }
  });

  it("cannot buy after expiry", async () => {
    try {
      await program.methods
        .buyYes(new anchor.BN(usdc(1)))
        .accounts({
          user: alice.publicKey,
          market: marketPda,
          vault: vaultPda,
          position: positionPda(alice.publicKey, true),
          userUsdc: aliceUsdc,
        })
        .signers([alice])
        .rpc();
      assert.fail("expected MarketResolved/MarketExpired error");
    } catch (e: any) {
      assert.match(e.toString(), /MarketResolved|MarketExpired/);
    }
  });

  it("two winners split the pool exactly (F2)", async () => {
    // Second market: alice and bob BOTH buy YES. Each holds 5 of 10 winning
    // shares, so each must claim exactly 5 USDC — the old formula paid the
    // second claimer against the already-shrunk vault and stranded the rest.
    const marketId2 = new anchor.BN(2);
    const [marketPda2] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("market"),
        provider.wallet.publicKey.toBuffer(),
        marketId2.toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
    const [vaultPda2] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), marketPda2.toBuffer()],
      program.programId
    );

    const now = Math.floor(Date.now() / 1000);
    await program.methods
      .createMarket(
        marketId2,
        "Will SOL/USDC be above $180 at expiry? (2)",
        new anchor.BN(180_000_000),
        new anchor.BN(now + 10)
      )
      .accounts({
        creator: provider.wallet.publicKey,
        market: marketPda2,
        vault: vaultPda2,
        usdcMint,
        pythFeed: PYTH_SOL_USD_FEED,
      })
      .rpc();

    await program.methods
      .buyYes(new anchor.BN(usdc(5)))
      .accounts({
        user: alice.publicKey,
        market: marketPda2,
        vault: vaultPda2,
        position: positionPdaFor(marketPda2, alice.publicKey, true),
        userUsdc: aliceUsdc,
      })
      .signers([alice])
      .rpc();
    await program.methods
      .buyYes(new anchor.BN(usdc(5)))
      .accounts({
        user: bob.publicKey,
        market: marketPda2,
        vault: vaultPda2,
        position: positionPdaFor(marketPda2, bob.publicKey, true),
        userUsdc: bobUsdc,
      })
      .signers([bob])
      .rpc();

    assert.equal(await tokenBalance(vaultPda2), usdc(10));

    await sleep(11_000); // wait past expiry
    await program.methods
      .resolve()
      .accounts({
        caller: provider.wallet.publicKey,
        market: marketPda2,
        pythFeed: PYTH_SOL_USD_FEED,
      })
      .rpc();

    // Balances before claiming market 2: alice 1020 (1000 - 10 + 30), bob 980.
    await program.methods
      .claim()
      .accounts({
        user: alice.publicKey,
        market: marketPda2,
        vault: vaultPda2,
        position: positionPdaFor(marketPda2, alice.publicKey, true),
        userUsdc: aliceUsdc,
      })
      .signers([alice])
      .rpc();
    assert.equal(await tokenBalance(aliceUsdc), usdc(1020));

    await program.methods
      .claim()
      .accounts({
        user: bob.publicKey,
        market: marketPda2,
        vault: vaultPda2,
        position: positionPdaFor(marketPda2, bob.publicKey, true),
        userUsdc: bobUsdc,
      })
      .signers([bob])
      .rpc();
    // Bob (second claimer) must get his full 5, not the underpaid 2-3.
    assert.equal(await tokenBalance(bobUsdc), usdc(980));
    assert.equal(await tokenBalance(vaultPda2), 0);
  });
});
