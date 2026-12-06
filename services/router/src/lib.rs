//! Forefi smart order router (SPEC §0.7, §7).
//!
//! Pure, integer-only routing math lives here; the gRPC wrapper is in [`service`].
//!
//! Units: USDC amounts are micros (6 decimals), share amounts are share micros
//! (6 decimals), prices are USDC micros per *whole* share. No floats anywhere.

pub mod service;

/// Generated from `packages/proto/router.proto`.
#[allow(clippy::all, clippy::pedantic, missing_docs)]
pub mod pb {
    tonic::include_proto!("forefi.router.v1");
}

/// One whole share / one whole USDC, in micros.
pub const MICROS: u128 = 1_000_000;
/// Basis-point denominator.
pub const BPS_DENOM: u128 = 10_000;

/// Order side. The wire value `SIDE_UNSPECIFIED` is rejected before reaching the pure functions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Buy,
    Sell,
}

/// An all-in quote from one venue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub venue: String,
    /// Buy: all-in spend. Sell: all-in proceeds.
    pub usd_micros: u64,
    pub shares: u64,
    pub fee_micros: u64,
    pub eta_ms: u32,
    pub expires_at_ms: u64,
}

/// The single venue chosen for an order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pick {
    /// Index into the candidate slice that was passed in.
    pub index: usize,
    pub venue: String,
    /// Shares (micros) per $1, floored; saturates at `u64::MAX`. 0 when the quote's `usd_micros` is 0.
    pub shares_per_usd: u64,
}

/// Why no venue could be chosen. `Display` is the human-readable `reason` on the wire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoPick {
    NoCandidates,
    /// Buy: every candidate was expired, had zero shares or zero spend.
    NoUsableQuote {
        expired: usize,
        zero_shares: usize,
        zero_spend: usize,
    },
    /// Sell without `held_venue`.
    MissingHeldVenue,
    /// Sell: no candidate from the venue holding the position.
    HeldVenueAbsent {
        held_venue: String,
    },
    /// Sell: the held venue quoted, but every such quote is expired or has zero shares.
    HeldVenueUnusable {
        held_venue: String,
        expired: usize,
        zero_shares: usize,
    },
}

impl std::fmt::Display for NoPick {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoCandidates => write!(f, "no candidates"),
            Self::NoUsableQuote {
                expired,
                zero_shares,
                zero_spend,
            } => write!(
                f,
                "no usable quote ({expired} expired, {zero_shares} with zero shares, {zero_spend} with zero spend)"
            ),
            Self::MissingHeldVenue => write!(f, "sell requires held_venue"),
            Self::HeldVenueAbsent { held_venue } => write!(
                f,
                "no quote from held venue {held_venue:?}; sells only go to the venue holding the position"
            ),
            Self::HeldVenueUnusable {
                held_venue,
                expired,
                zero_shares,
            } => write!(
                f,
                "quote from held venue {held_venue:?} is unusable ({expired} expired, {zero_shares} with zero shares)"
            ),
        }
    }
}

impl std::error::Error for NoPick {}

fn shares_per_usd_micros(c: &Candidate) -> u64 {
    if c.usd_micros == 0 {
        return 0;
    }
    // u64 * 1e6 always fits in u128.
    let v = u128::from(c.shares) * MICROS / u128::from(c.usd_micros);
    u64::try_from(v).unwrap_or(u64::MAX)
}

/// `a.shares / a.usd_micros` vs `b.shares / b.usd_micros`, cross-multiplied in u128
/// (u64 * u64 cannot overflow u128). Both spends must be non-zero.
fn cmp_shares_per_usd(a: &Candidate, b: &Candidate) -> std::cmp::Ordering {
    let lhs = u128::from(a.shares) * u128::from(b.usd_micros);
    let rhs = u128::from(b.shares) * u128::from(a.usd_micros);
    lhs.cmp(&rhs)
}

/// `a.usd_micros / a.shares` vs `b.usd_micros / b.shares`. Both share amounts must be non-zero.
fn cmp_usd_per_share(a: &Candidate, b: &Candidate) -> std::cmp::Ordering {
    let lhs = u128::from(a.usd_micros) * u128::from(b.shares);
    let rhs = u128::from(b.usd_micros) * u128::from(a.shares);
    lhs.cmp(&rhs)
}

/// Choose exactly one venue for an order (SPEC §0.7: never split).
///
/// * **Buy**: among candidates with `expires_at_ms > now_ms`, `shares > 0` and `usd_micros > 0`,
///   the most shares per USDC wins; tie → lower `eta_ms`; tie → lexicographically smallest venue
///   id. (Remaining ties, only possible with duplicate venue ids, → more shares, then lower index.)
/// * **Sell**: only a live, non-zero-share candidate whose venue equals `held_venue` is
///   acceptable. If the held venue appears more than once the best proceeds per share wins,
///   then lower `eta_ms`, then lower index.
pub fn pick_venue(
    side: Side,
    candidates: &[Candidate],
    now_ms: u64,
    held_venue: &str,
) -> Result<Pick, NoPick> {
    use std::cmp::Ordering;

    let live = |c: &Candidate| c.expires_at_ms > now_ms;

    let best = match side {
        Side::Buy => {
            if candidates.is_empty() {
                return Err(NoPick::NoCandidates);
            }
            let (mut expired, mut zero_shares, mut zero_spend) = (0usize, 0usize, 0usize);
            let mut best: Option<(usize, &Candidate)> = None;
            for (i, c) in candidates.iter().enumerate() {
                if !live(c) {
                    expired += 1;
                    continue;
                }
                if c.shares == 0 {
                    zero_shares += 1;
                    continue;
                }
                if c.usd_micros == 0 {
                    zero_spend += 1;
                    continue;
                }
                let better = match best {
                    None => true,
                    Some((_, b)) => {
                        // `Greater` means `c` beats the incumbent. Index order breaks the last tie
                        // because we only replace on a strict win.
                        cmp_shares_per_usd(c, b)
                            .then_with(|| b.eta_ms.cmp(&c.eta_ms))
                            .then_with(|| b.venue.cmp(&c.venue))
                            .then_with(|| c.shares.cmp(&b.shares))
                            == Ordering::Greater
                    }
                };
                if better {
                    best = Some((i, c));
                }
            }
            best.ok_or(NoPick::NoUsableQuote {
                expired,
                zero_shares,
                zero_spend,
            })?
        }
        Side::Sell => {
            if held_venue.is_empty() {
                return Err(NoPick::MissingHeldVenue);
            }
            let (mut seen, mut expired, mut zero_shares) = (0usize, 0usize, 0usize);
            let mut best: Option<(usize, &Candidate)> = None;
            for (i, c) in candidates.iter().enumerate() {
                if c.venue != held_venue {
                    continue;
                }
                seen += 1;
                if !live(c) {
                    expired += 1;
                    continue;
                }
                if c.shares == 0 {
                    zero_shares += 1;
                    continue;
                }
                let better = match best {
                    None => true,
                    Some((_, b)) => {
                        cmp_usd_per_share(c, b)
                            .then_with(|| b.eta_ms.cmp(&c.eta_ms))
                            .then_with(|| c.shares.cmp(&b.shares))
                            == Ordering::Greater
                    }
                };
                if better {
                    best = Some((i, c));
                }
            }
            match best {
                Some(b) => b,
                None if seen == 0 => {
                    return Err(NoPick::HeldVenueAbsent {
                        held_venue: held_venue.to_owned(),
                    })
                }
                None => {
                    return Err(NoPick::HeldVenueUnusable {
                        held_venue: held_venue.to_owned(),
                        expired,
                        zero_shares,
                    })
                }
            }
        }
    };

    let (index, c) = best;
    Ok(Pick {
        index,
        venue: c.venue.clone(),
        shares_per_usd: shares_per_usd_micros(c),
    })
}

/// One order-book level.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Level {
    /// USDC micros per whole share.
    pub price_micros: u64,
    /// Share micros available at this price.
    pub shares: u64,
}

/// Result of walking a book.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Depth {
    /// Buy: shares received. Sell: shares sold.
    pub shares: u64,
    /// Buy: all-in cost (fills + fee), never more than the input. Sell: net proceeds after fee.
    pub usd_micros: u64,
    /// All-in average price per whole share: `usd_micros / shares`. Buy rounds up, sell rounds
    /// down (both against the user). 0 when nothing filled; saturates at `u64::MAX`.
    pub avg_price_micros: u64,
    /// Price of the worst level touched (buy: highest, sell: lowest), before fees. 0 when nothing filled.
    pub worst_price_micros: u64,
    /// The book ran out before the order was filled.
    pub exhausted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DepthError {
    /// `fee_bps` above 10 000.
    FeeTooHigh(u32),
    /// A total does not fit the u64 wire fields.
    Overflow(&'static str),
}

impl std::fmt::Display for DepthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::FeeTooHigh(bps) => write!(f, "fee_bps {bps} exceeds 10000"),
            Self::Overflow(what) => write!(f, "{what} does not fit in u64"),
        }
    }
}

impl std::error::Error for DepthError {}

fn ceil_div(n: u128, d: u128) -> Option<u128> {
    if d == 0 {
        return None;
    }
    let q = n / d;
    if n.is_multiple_of(d) {
        Some(q)
    } else {
        q.checked_add(1)
    }
}

fn saturating_u64(v: u128) -> u64 {
    u64::try_from(v).unwrap_or(u64::MAX)
}

/// Walk an order book, best level first.
///
/// * **Buy** `amount` = USDC micros to spend. The fee (`ceil(amount * fee_bps / 10000)`) comes off
///   the input first; the rest is spent down the asks. Shares are floored per level, the cost of
///   each fill is rounded up. If less than the whole budget is spent (book exhausted or dust),
///   the fee is charged only on what was actually spent, so `usd_micros <= amount` always.
/// * **Sell** `amount` = share micros to sell down the bids. Proceeds are floored per level and
///   the fee (rounded up) is taken from the total proceeds.
///
/// Levels with a zero price or zero size are ignored. The caller's ordering is trusted.
/// Never panics: an empty book yields zeros with `exhausted = true` (for a non-zero order).
pub fn walk_depth(
    side: Side,
    levels: &[Level],
    amount: u64,
    fee_bps: u32,
) -> Result<Depth, DepthError> {
    if u128::from(fee_bps) > BPS_DENOM {
        return Err(DepthError::FeeTooHigh(fee_bps));
    }
    match side {
        Side::Buy => walk_buy(levels, amount, fee_bps),
        Side::Sell => walk_sell(levels, amount, fee_bps),
    }
}

fn walk_buy(levels: &[Level], usd_micros: u64, fee_bps: u32) -> Result<Depth, DepthError> {
    let bps = u128::from(fee_bps);
    let input = u128::from(usd_micros);
    // bps <= 10_000, so fee_full <= input.
    let fee_full = ceil_div(input * bps, BPS_DENOM).unwrap_or(input).min(input);
    let budget = input - fee_full;

    let mut remaining = budget;
    let mut shares: u128 = 0;
    let mut worst: u64 = 0;
    let mut book_ran_out = true;

    for level in levels {
        if remaining == 0 {
            book_ran_out = false;
            break;
        }
        if level.price_micros == 0 || level.shares == 0 {
            continue;
        }
        let price = u128::from(level.price_micros);
        let available = u128::from(level.shares);
        // remaining <= u64::MAX, so remaining * 1e6 fits in u128.
        let affordable = remaining * MICROS / price;
        let take = available.min(affordable);
        if take > 0 {
            // take * price <= remaining * 1e6, hence cost <= remaining.
            let cost = ceil_div(take * price, MICROS)
                .unwrap_or(remaining)
                .min(remaining);
            remaining -= cost;
            shares = shares
                .checked_add(take)
                .ok_or(DepthError::Overflow("shares"))?;
            worst = worst.max(level.price_micros);
        }
        if take < available {
            // Budget ran out inside this level.
            book_ran_out = false;
            break;
        }
    }

    let shares = u64::try_from(shares).map_err(|_| DepthError::Overflow("shares"))?;
    let spent = budget - remaining;
    // Fee on what was actually spent, grossed up; never more than the fee on the full input.
    let fee = if spent == 0 {
        0
    } else if bps == BPS_DENOM {
        fee_full
    } else {
        ceil_div(spent * bps, BPS_DENOM - bps)
            .unwrap_or(fee_full)
            .min(fee_full)
    };
    let cost = spent + fee; // <= budget + fee_full = input <= u64::MAX
    let avg = if shares == 0 {
        0
    } else {
        saturating_u64(ceil_div(cost * MICROS, u128::from(shares)).unwrap_or(0))
    };

    Ok(Depth {
        shares,
        usd_micros: saturating_u64(cost),
        avg_price_micros: avg,
        worst_price_micros: worst,
        exhausted: book_ran_out && remaining > 0,
    })
}

fn walk_sell(levels: &[Level], shares_in: u64, fee_bps: u32) -> Result<Depth, DepthError> {
    let bps = u128::from(fee_bps);
    let mut remaining = shares_in;
    let mut gross: u128 = 0;
    let mut worst: Option<u64> = None;

    for level in levels {
        if remaining == 0 {
            break;
        }
        if level.price_micros == 0 || level.shares == 0 {
            continue;
        }
        let take = remaining.min(level.shares);
        // u64 * u64 fits in u128.
        let proceeds = u128::from(take) * u128::from(level.price_micros) / MICROS;
        gross = gross
            .checked_add(proceeds)
            .ok_or(DepthError::Overflow("proceeds"))?;
        remaining -= take;
        worst = Some(worst.map_or(level.price_micros, |w| w.min(level.price_micros)));
    }

    let sold = shares_in - remaining;
    let fee = ceil_div(
        gross
            .checked_mul(bps)
            .ok_or(DepthError::Overflow("proceeds"))?,
        BPS_DENOM,
    )
    .unwrap_or(gross)
    .min(gross);
    let net = gross - fee;
    let usd_micros = u64::try_from(net).map_err(|_| DepthError::Overflow("proceeds"))?;
    let avg = if sold == 0 {
        0
    } else {
        // net <= u64::MAX, so net * 1e6 fits in u128.
        saturating_u64(net * MICROS / u128::from(sold))
    };

    Ok(Depth {
        shares: sold,
        usd_micros,
        avg_price_micros: avg,
        worst_price_micros: worst.unwrap_or(0),
        exhausted: remaining > 0,
    })
}

#[cfg(test)]
mod tests;
