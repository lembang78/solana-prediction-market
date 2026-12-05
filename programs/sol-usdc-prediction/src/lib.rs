//! SOL/USDC binary prediction market (V1).
//!
//! One market asks: "Will SOL/USDC be above $X at time T?"
//! Users buy YES or NO shares with USDC (devnet). At expiry anyone can call
//! `resolve`, which reads the Pyth SOL/USD price feed. Winners split the
//! whole pool pro-rata by shares (parimutuel). 1 share = 1 USDC.
//!
//! Pricing rule (documented, simple, on-chain): every share costs exactly
//! 1 USDC. The implied probability of YES is
//!     P(YES) = total_yes_shares / (total_yes_shares + total_no_shares)
//! and the payout per winning share is
//!     pool / total_winning_shares
//! so an early YES buyer at low odds earns more per share than a late one.
//! There is no AMM curve in V1 — the market is a parimutuel pool.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use pyth_sdk_solana::state::{load_price_account, PriceStatus, SolanaPriceAccount};

declare_id!("CikM9yX2oYeZWGdnH2BM1B9mSYFoB2vSYcVBPPiP9Wan");

/// USDC has 6 decimals: 1 share costs exactly 1 USDC.
pub const SHARE_PRICE: u64 = 1_000_000;
/// Pyth oracle program (same address on devnet and mainnet).
pub const PYTH_PROGRAM_ID: Pubkey = pubkey!("FsJ3A3u2vn5cTVofAjvy6y5kwABJAqYWpe4975bi2ep");
/// Max age of the Pyth price used at resolve time (seconds). Pyth publishes
/// every slot, so a price older than this is stale or halted. The localnet
/// mock fixture must be regenerated just before the test validator starts
/// (see scripts/gen-mock-pyth.mjs) so its timestamp is inside this window.
pub const MAX_PRICE_AGE_SECONDS: u64 = 120;
/// Max length of the market question string.
pub const MAX_QUESTION_LEN: usize = 200;

#[program]
pub mod sol_usdc_prediction {
    use super::*;

    /// Create a new binary market.
    /// `strike_price` is USD with 6 decimals (e.g. $180.50 -> 180_500_000).
    /// `expiry` is a unix timestamp; the market resolves after it.
    pub fn create_market(
        ctx: Context<CreateMarket>,
        market_id: u64,
        question: String,
        strike_price: i64,
        expiry: i64,
    ) -> Result<()> {
        require!(question.len() <= MAX_QUESTION_LEN, ErrorCode::QuestionTooLong);
        require!(question.len() >= 4, ErrorCode::QuestionTooShort);
        require!(strike_price > 0, ErrorCode::BadStrike);
        let now = Clock::get()?.unix_timestamp;
        require!(expiry > now, ErrorCode::BadExpiry);
        // F1/F7: only a real Pyth feed account and a 6-decimal USDC mint can
        // be recorded. A garbage feed would brick resolution, and a mint
        // with other decimals would break "1 share = 1 USDC".
        require!(
            ctx.accounts.pyth_feed.owner == &PYTH_PROGRAM_ID,
            ErrorCode::BadPythFeed
        );
        require!(
            ctx.accounts.usdc_mint.decimals == 6,
            ErrorCode::BadMint
        );

        let market = &mut ctx.accounts.market;
        market.creator = ctx.accounts.creator.key();
        market.market_id = market_id;
        market.question = question;
        market.strike_price = strike_price;
        market.expiry = expiry;
        market.pyth_feed = ctx.accounts.pyth_feed.key();
        market.usdc_mint = ctx.accounts.usdc_mint.key();
        market.vault = ctx.accounts.vault.key();
        market.total_yes_shares = 0;
        market.total_no_shares = 0;
        market.resolved = false;
        market.outcome_yes = false;
        market.bump = ctx.bumps.market;

        emit!(MarketCreated {
            market: market.key(),
            creator: market.creator,
            question: market.question.clone(),
            strike_price,
            expiry,
        });
        Ok(())
    }

    /// Buy YES shares. `amount` is USDC base units; shares = amount / 1 USDC.
    pub fn buy_yes(ctx: Context<BuyYes>, amount: u64) -> Result<()> {
        buy_shares(
            &mut ctx.accounts.market,
            &mut ctx.accounts.vault,
            &mut ctx.accounts.position,
            &ctx.accounts.user_usdc,
            &ctx.accounts.user,
            &ctx.accounts.token_program,
            ctx.bumps.position,
            true,
            amount,
        )
    }

    /// Buy NO shares. Same pricing as YES.
    pub fn buy_no(ctx: Context<BuyNo>, amount: u64) -> Result<()> {
        buy_shares(
            &mut ctx.accounts.market,
            &mut ctx.accounts.vault,
            &mut ctx.accounts.position,
            &ctx.accounts.user_usdc,
            &ctx.accounts.user,
            &ctx.accounts.token_program,
            ctx.bumps.position,
            false,
            amount,
        )
    }

    /// Resolve the market after expiry by reading the Pyth SOL/USD feed.
    /// Anyone can call this. YES wins iff the (live, fresh) Pyth price is
    /// > strike at resolve time.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(!market.resolved, ErrorCode::AlreadyResolved);
        let clock = Clock::get()?;
        let now = clock.unix_timestamp;
        require!(now >= market.expiry, ErrorCode::TooEarlyToResolve);

        // F1 is enforced by the `address = market.pyth_feed` constraint on
        // the Resolve account struct: only the feed recorded at creation
        // can resolve this market.
        // F3: the feed must be live (Trading) and fresh. `to_price_feed`
        // silently falls back to the previous price when the feed is not
        // Trading, so check the raw account status explicitly first.
        let data = ctx
            .accounts
            .pyth_feed
            .try_borrow_data()
            .map_err(|_| ErrorCode::BadPythFeed)?;
        let price_account = load_price_account::<32, ()>(&data)
            .map_err(|_| ErrorCode::BadPythFeed)?;
        require!(
            price_account.agg.status == PriceStatus::Trading,
            ErrorCode::StalePythPrice
        );
        let feed = SolanaPriceAccount::account_info_to_feed(&ctx.accounts.pyth_feed)
            .map_err(|_| ErrorCode::BadPythFeed)?;
        let price = feed
            .get_price_no_older_than(now, MAX_PRICE_AGE_SECONDS)
            .ok_or(ErrorCode::StalePythPrice)?;
        let price_usd_1e6 = pyth_to_1e6(price.price, price.expo)?;
        require!(price_usd_1e6 > 0, ErrorCode::BadPythPrice);
        market.outcome_yes = price_usd_1e6 > market.strike_price;
        market.resolved = true;

        emit!(MarketResolved {
            market: market.key(),
            outcome_yes: market.outcome_yes,
            resolve_price_1e6: price_usd_1e6,
            strike_price: market.strike_price,
        });
        Ok(())
    }

    /// Winners claim their pro-rata share of the whole pool.
    /// payout = shares * pool / total_winning_shares, where pool is the
    /// fixed total sold (total_yes + total_no) * 1 USDC.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let market = &ctx.accounts.market;
        require!(market.resolved, ErrorCode::NotResolved);
        require!(
            ctx.accounts.position.owner == ctx.accounts.user.key(),
            ErrorCode::NotPositionOwner
        );
        let position = &mut ctx.accounts.position;
        require!(!position.claimed, ErrorCode::AlreadyClaimed);
        require!(position.shares > 0, ErrorCode::NoShares);
        require!(
            position.is_yes == market.outcome_yes,
            ErrorCode::LosingSide
        );

        let total_winning = if market.outcome_yes {
            market.total_yes_shares
        } else {
            market.total_no_shares
        };
        require!(total_winning > 0, ErrorCode::NoWinningShares);

        // F2: pay from the FIXED pool (total shares sold * 1 USDC), not the
        // live vault balance. The vault shrinks with every claim while the
        // winning total never decreases, so the old formula underpaid every
        // winner after the first and stranded the rest in the vault.
        let pool = (market.total_yes_shares as u128)
            .checked_add(market.total_no_shares as u128)
            .and_then(|total| total.checked_mul(SHARE_PRICE as u128))
            .ok_or(ErrorCode::MathError)?;
        let payout = u64::try_from(
            (position.shares as u128)
                .checked_mul(pool)
                .and_then(|v| v.checked_div(total_winning as u128))
                .ok_or(ErrorCode::MathError)?,
        )
        .map_err(|_| ErrorCode::MathError)?;
        require!(payout > 0, ErrorCode::MathError);

        position.claimed = true;

        let seeds: &[&[u8]] = &[
            b"market",
            market.creator.as_ref(),
            &market.market_id.to_le_bytes(),
            &[market.bump],
        ];
        let signer = &[seeds];
        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.user_usdc.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            },
            signer,
        );
        token::transfer(cpi_ctx, payout)?;

        emit!(Claimed {
            market: market.key(),
            claimer: ctx.accounts.user.key(),
            payout,
        });
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
fn buy_shares<'info>(
    market: &mut Account<'info, Market>,
    vault: &mut Account<'info, TokenAccount>,
    position: &mut Account<'info, Position>,
    user_usdc: &Account<'info, TokenAccount>,
    user: &Signer<'info>,
    token_program: &Program<'info, Token>,
    position_bump: u8,
    is_yes: bool,
    amount: u64,
) -> Result<()> {
    require!(!market.resolved, ErrorCode::MarketResolved);
    let now = Clock::get()?.unix_timestamp;
    require!(now < market.expiry, ErrorCode::MarketExpired);
    let shares = amount / SHARE_PRICE;
    require!(shares >= 1, ErrorCode::AmountTooSmall);
    // Only whole-share amounts are accepted, so no dust is left behind.
    require!(amount % SHARE_PRICE == 0, ErrorCode::AmountNotWholeShares);

    // Move USDC from the buyer into the market vault.
    let cpi_ctx = CpiContext::new(
        token_program.to_account_info(),
        Transfer {
            from: user_usdc.to_account_info(),
            to: vault.to_account_info(),
            authority: user.to_account_info(),
        },
    );
    token::transfer(cpi_ctx, amount)?;

    if position.shares == 0 {
        position.market = market.key();
        position.owner = user.key();
        position.is_yes = is_yes;
        position.claimed = false;
        position.bump = position_bump;
    }
    position.shares = position
        .shares
        .checked_add(shares)
        .ok_or(ErrorCode::MathError)?;

    if is_yes {
        market.total_yes_shares = market
            .total_yes_shares
            .checked_add(shares)
            .ok_or(ErrorCode::MathError)?;
    } else {
        market.total_no_shares = market
            .total_no_shares
            .checked_add(shares)
            .ok_or(ErrorCode::MathError)?;
    }

    emit!(Trade {
        market: market.key(),
        trader: user.key(),
        is_yes,
        shares,
        amount,
    });
    Ok(())
}

/// Convert a Pyth price (mantissa `price`, exponent `expo`) to USD with 6
/// decimals. real_price = price * 10^expo, so scaled = price * 10^(6+expo).
fn pyth_to_1e6(price: i64, expo: i32) -> Result<i64> {
    let shift = 6i32 + expo;
    let scaled: i128 = if shift >= 0 {
        (price as i128)
            .checked_mul(10i128.checked_pow(shift as u32).ok_or(ErrorCode::MathError)?)
            .ok_or(ErrorCode::MathError)?
    } else {
        (price as i128)
            .checked_div(10i128.checked_pow((-shift) as u32).ok_or(ErrorCode::MathError)?)
            .ok_or(ErrorCode::MathError)?
    };
    i64::try_from(scaled).map_err(|_| ErrorCode::MathError.into())
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
#[instruction(market_id: u64, question: String, strike_price: i64, expiry: i64)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,

    #[account(
        init,
        payer = creator,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market", creator.key().as_ref(), market_id.to_le_bytes().as_ref()],
        bump,
    )]
    pub market: Account<'info, Market>,

    /// The vault holds all USDC staked in this market. Owned by the market PDA.
    #[account(
        init,
        payer = creator,
        seeds = [b"vault", market.key().as_ref()],
        bump,
        token::mint = usdc_mint,
        token::authority = market,
    )]
    pub vault: Account<'info, TokenAccount>,

    pub usdc_mint: Account<'info, Mint>,

    /// Pyth SOL/USD price feed account (devnet: H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG).
    /// CHECK: validated by pyth-sdk-solana when resolving.
    pub pyth_feed: AccountInfo<'info>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct BuyYes<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"market", market.creator.as_ref(), market.market_id.to_le_bytes().as_ref()],
        bump = market.bump,
    )]
    pub market: Account<'info, Market>,

    #[account(
        mut,
        seeds = [b"vault", market.key().as_ref()],
        bump,
        token::mint = market.usdc_mint,
        token::authority = market,
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = user,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", market.key().as_ref(), user.key().as_ref(), &[1u8]],
        bump,
    )]
    pub position: Account<'info, Position>,

    #[account(
        mut,
        token::mint = market.usdc_mint,
        token::authority = user,
    )]
    pub user_usdc: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BuyNo<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"market", market.creator.as_ref(), market.market_id.to_le_bytes().as_ref()],
        bump = market.bump,
    )]
    pub market: Account<'info, Market>,

    #[account(
        mut,
        seeds = [b"vault", market.key().as_ref()],
        bump,
        token::mint = market.usdc_mint,
        token::authority = market,
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = user,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", market.key().as_ref(), user.key().as_ref(), &[0u8]],
        bump,
    )]
    pub position: Account<'info, Position>,

    #[account(
        mut,
        token::mint = market.usdc_mint,
        token::authority = user,
    )]
    pub user_usdc: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [b"market", market.creator.as_ref(), market.market_id.to_le_bytes().as_ref()],
        bump = market.bump,
    )]
    pub market: Account<'info, Market>,

    /// CHECK: pinned to the feed recorded at creation (F1) via the
    /// `address = market.pyth_feed` constraint; only that feed can resolve
    /// this market. The handler additionally checks the feed is live
    /// (Trading) and fresh.
    #[account(address = market.pyth_feed)]
    pub pyth_feed: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        seeds = [b"market", market.creator.as_ref(), market.market_id.to_le_bytes().as_ref()],
        bump = market.bump,
    )]
    pub market: Account<'info, Market>,

    #[account(
        mut,
        seeds = [b"vault", market.key().as_ref()],
        bump,
        token::mint = market.usdc_mint,
        token::authority = market,
    )]
    pub vault: Account<'info, TokenAccount>,

    #[account(
        mut,
        seeds = [b"position", market.key().as_ref(), user.key().as_ref(), &[if market.outcome_yes { 1u8 } else { 0u8 }]],
        bump = position.bump,
        has_one = market,
    )]
    pub position: Account<'info, Position>,

    #[account(
        mut,
        token::mint = market.usdc_mint,
        token::authority = user,
    )]
    pub user_usdc: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

// ---------------------------------------------------------------- state

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub creator: Pubkey,
    pub market_id: u64,
    #[max_len(200)]
    pub question: String,
    /// Strike in USD with 6 decimals.
    pub strike_price: i64,
    /// Unix timestamp after which the market can resolve.
    pub expiry: i64,
    /// Pyth SOL/USD feed account.
    pub pyth_feed: Pubkey,
    pub usdc_mint: Pubkey,
    pub vault: Pubkey,
    pub total_yes_shares: u64,
    pub total_no_shares: u64,
    pub resolved: bool,
    pub outcome_yes: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub is_yes: bool,
    pub shares: u64,
    pub claimed: bool,
    pub bump: u8,
}

// ---------------------------------------------------------------- events

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub creator: Pubkey,
    pub question: String,
    pub strike_price: i64,
    pub expiry: i64,
}

#[event]
pub struct Trade {
    pub market: Pubkey,
    pub trader: Pubkey,
    pub is_yes: bool,
    pub shares: u64,
    pub amount: u64,
}

#[event]
pub struct MarketResolved {
    pub market: Pubkey,
    pub outcome_yes: bool,
    pub resolve_price_1e6: i64,
    pub strike_price: i64,
}

#[event]
pub struct Claimed {
    pub market: Pubkey,
    pub claimer: Pubkey,
    pub payout: u64,
}

// ---------------------------------------------------------------- errors

#[error_code]
pub enum ErrorCode {
    #[msg("Question must be 200 characters or fewer")]
    QuestionTooLong,
    #[msg("Question is too short")]
    QuestionTooShort,
    #[msg("Strike price must be positive")]
    BadStrike,
    #[msg("Expiry must be in the future")]
    BadExpiry,
    #[msg("Market is already resolved")]
    AlreadyResolved,
    #[msg("Market has not expired yet")]
    TooEarlyToResolve,
    #[msg("Market is resolved")]
    MarketResolved,
    #[msg("Market has expired, no more buys")]
    MarketExpired,
    #[msg("Amount buys less than 1 share (1 USDC)")]
    AmountTooSmall,
    #[msg("Amount must be a whole number of shares (multiples of 1 USDC)")]
    AmountNotWholeShares,
    #[msg("Market is not resolved yet")]
    NotResolved,
    #[msg("Position already claimed")]
    AlreadyClaimed,
    #[msg("Position holds no shares")]
    NoShares,
    #[msg("This side lost the market")]
    LosingSide,
    #[msg("No winning shares exist")]
    NoWinningShares,
    #[msg("Not the owner of this position")]
    NotPositionOwner,
    #[msg("Invalid Pyth price feed account")]
    BadPythFeed,
    #[msg("Pyth feed has no price")]
    NoPythPrice,
    #[msg("Pyth price is stale or the feed is not trading")]
    StalePythPrice,
    #[msg("Pyth price is not positive")]
    BadPythPrice,
    #[msg("Mint must have 6 decimals (USDC)")]
    BadMint,
    #[msg("Math overflow")]
    MathError,
}
