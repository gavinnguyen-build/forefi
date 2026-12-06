use proptest::prelude::*;

use super::*;

const NOW: u64 = 1_800_000_000_000;

fn cand(venue: &str, usd_micros: u64, shares: u64) -> Candidate {
    Candidate {
        venue: venue.to_owned(),
        usd_micros,
        shares,
        fee_micros: 0,
        eta_ms: 500,
        expires_at_ms: NOW + 10_000,
    }
}

fn lvl(price_micros: u64, shares: u64) -> Level {
    Level {
        price_micros,
        shares,
    }
}

// ---------------------------------------------------------------- pick_venue

#[test]
fn buy_picks_most_shares_per_usd() {
    let cs = [
        cand("jupiter", 10_000_000, 19_000_000),
        cand("pm_amm", 10_000_000, 21_500_000),
        cand("world", 10_000_000, 20_000_000),
    ];
    let p = pick_venue(Side::Buy, &cs, NOW, "").unwrap();
    assert_eq!(p.index, 1);
    assert_eq!(p.venue, "pm_amm");
    assert_eq!(p.shares_per_usd, 2_150_000);
}

#[test]
fn buy_compares_ratio_not_absolute_shares() {
    // 30 shares for $20 (1.5/usd) loses to 16 shares for $10 (1.6/usd).
    let cs = [
        cand("a", 20_000_000, 30_000_000),
        cand("b", 10_000_000, 16_000_000),
    ];
    assert_eq!(pick_venue(Side::Buy, &cs, NOW, "").unwrap().venue, "b");
}

#[test]
fn buy_tie_goes_to_lower_eta() {
    let mut slow = cand("a", 10_000_000, 20_000_000);
    slow.eta_ms = 900;
    let mut fast = cand("z", 5_000_000, 10_000_000); // same ratio, different size
    fast.eta_ms = 400;
    let p = pick_venue(Side::Buy, &[slow, fast], NOW, "").unwrap();
    assert_eq!((p.index, p.venue.as_str()), (1, "z"));
}

#[test]
fn buy_full_tie_goes_to_smallest_venue_id() {
    let cs = [
        cand("world", 10_000_000, 20_000_000),
        cand("jupiter", 10_000_000, 20_000_000),
        cand("pm_amm", 10_000_000, 20_000_000),
    ];
    let p = pick_venue(Side::Buy, &cs, NOW, "").unwrap();
    assert_eq!((p.index, p.venue.as_str()), (1, "jupiter"));
}

#[test]
fn buy_identical_duplicates_pick_first_index() {
    let cs = [
        cand("a", 1_000_000, 2_000_000),
        cand("a", 1_000_000, 2_000_000),
    ];
    assert_eq!(pick_venue(Side::Buy, &cs, NOW, "").unwrap().index, 0);
}

#[test]
fn buy_skips_expired_including_exact_boundary() {
    let mut best_but_expired = cand("a", 10_000_000, 99_000_000);
    best_but_expired.expires_at_ms = NOW; // expires_at_ms > now_ms is required
    let mut long_gone = cand("b", 10_000_000, 98_000_000);
    long_gone.expires_at_ms = 0;
    let mut barely_live = cand("c", 10_000_000, 12_000_000);
    barely_live.expires_at_ms = NOW + 1;
    let p = pick_venue(
        Side::Buy,
        &[best_but_expired, long_gone, barely_live],
        NOW,
        "",
    )
    .unwrap();
    assert_eq!((p.index, p.venue.as_str()), (2, "c"));
}

#[test]
fn buy_skips_zero_shares_and_zero_spend() {
    let cs = [
        cand("a", 10_000_000, 0),
        cand("b", 0, 10_000_000),
        cand("c", 10_000_000, 1),
    ];
    let p = pick_venue(Side::Buy, &cs, NOW, "").unwrap();
    assert_eq!((p.index, p.shares_per_usd), (2, 0)); // 1 micro-share per $10 floors to 0
}

#[test]
fn buy_nothing_acceptable_gives_reason() {
    assert_eq!(
        pick_venue(Side::Buy, &[], NOW, ""),
        Err(NoPick::NoCandidates)
    );

    let mut expired = cand("a", 10_000_000, 10_000_000);
    expired.expires_at_ms = NOW - 1;
    let err = pick_venue(
        Side::Buy,
        &[expired, cand("b", 10_000_000, 0), cand("c", 0, 5)],
        NOW,
        "",
    )
    .unwrap_err();
    assert_eq!(
        err,
        NoPick::NoUsableQuote {
            expired: 1,
            zero_shares: 1,
            zero_spend: 1
        }
    );
    let msg = err.to_string();
    assert!(
        msg.contains("1 expired") && msg.contains("zero shares"),
        "{msg}"
    );
}

#[test]
fn buy_ignores_held_venue() {
    let cs = [
        cand("a", 10_000_000, 10_000_000),
        cand("b", 10_000_000, 11_000_000),
    ];
    assert_eq!(pick_venue(Side::Buy, &cs, NOW, "a").unwrap().venue, "b");
}

#[test]
fn buy_near_u64_max_does_not_overflow() {
    let cs = [
        cand("a", u64::MAX, u64::MAX - 1),
        cand("b", u64::MAX - 1, u64::MAX),
        cand("c", u64::MAX, u64::MAX),
    ];
    let p = pick_venue(Side::Buy, &cs, u64::MAX - 1, "");
    // all three have expires_at_ms = NOW + 10_000 < now -> expired
    assert!(matches!(p, Err(NoPick::NoUsableQuote { expired: 3, .. })));

    let p = pick_venue(Side::Buy, &cs, NOW, "").unwrap();
    assert_eq!((p.index, p.shares_per_usd), (1, 1_000_000));

    // shares_per_usd saturates instead of wrapping.
    let p = pick_venue(Side::Buy, &[cand("x", 1, u64::MAX)], NOW, "").unwrap();
    assert_eq!(p.shares_per_usd, u64::MAX);
}

#[test]
fn sell_only_accepts_held_venue_even_if_others_pay_more() {
    let cs = [
        cand("jupiter", 9_000_000, 10_000_000),
        cand("pm_amm", 6_000_000, 10_000_000),
        cand("world", 9_500_000, 10_000_000),
    ];
    let p = pick_venue(Side::Sell, &cs, NOW, "pm_amm").unwrap();
    assert_eq!((p.index, p.venue.as_str()), (1, "pm_amm"));
    assert_eq!(p.shares_per_usd, 1_666_666);
}

#[test]
fn sell_held_venue_absent() {
    let cs = [cand("jupiter", 9_000_000, 10_000_000)];
    let err = pick_venue(Side::Sell, &cs, NOW, "pm_amm").unwrap_err();
    assert_eq!(
        err,
        NoPick::HeldVenueAbsent {
            held_venue: "pm_amm".into()
        }
    );
    assert!(err.to_string().contains("pm_amm"));
    assert!(matches!(
        pick_venue(Side::Sell, &[], NOW, "pm_amm"),
        Err(NoPick::HeldVenueAbsent { .. })
    ));
}

#[test]
fn sell_held_venue_expired_or_empty() {
    let mut expired = cand("pm_amm", 6_000_000, 10_000_000);
    expired.expires_at_ms = NOW;
    let cs = [
        cand("jupiter", 9_000_000, 10_000_000),
        expired,
        cand("pm_amm", 5, 0),
    ];
    assert_eq!(
        pick_venue(Side::Sell, &cs, NOW, "pm_amm"),
        Err(NoPick::HeldVenueUnusable {
            held_venue: "pm_amm".into(),
            expired: 1,
            zero_shares: 1
        })
    );
}

#[test]
fn sell_requires_held_venue() {
    let cs = [cand("", 9_000_000, 10_000_000)];
    assert_eq!(
        pick_venue(Side::Sell, &cs, NOW, ""),
        Err(NoPick::MissingHeldVenue)
    );
}

#[test]
fn sell_venue_match_is_exact() {
    let cs = [
        cand("PM_AMM", 9_000_000, 10_000_000),
        cand("pm_amm2", 9_000_000, 10_000_000),
    ];
    assert!(pick_venue(Side::Sell, &cs, NOW, "pm_amm").is_err());
}

#[test]
fn sell_duplicate_held_quotes_take_best_proceeds_per_share() {
    let cs = [
        cand("pm_amm", 6_000_000, 10_000_000),
        cand("pm_amm", 6_100_000, 10_000_000),
        cand("jupiter", 9_000_000, 10_000_000),
    ];
    assert_eq!(pick_venue(Side::Sell, &cs, NOW, "pm_amm").unwrap().index, 1);
}

#[test]
fn sell_zero_proceeds_quote_is_still_the_held_venue() {
    let p = pick_venue(Side::Sell, &[cand("pm_amm", 0, 10)], NOW, "pm_amm").unwrap();
    assert_eq!((p.index, p.shares_per_usd), (0, 0));
}

// ---------------------------------------------------------------- walk_depth: buy

#[test]
fn buy_single_level_no_fee() {
    // $10 at $0.50 -> 20 shares.
    let d = walk_depth(Side::Buy, &[lvl(500_000, 100_000_000)], 10_000_000, 0).unwrap();
    assert_eq!(
        d,
        Depth {
            shares: 20_000_000,
            usd_micros: 10_000_000,
            avg_price_micros: 500_000,
            worst_price_micros: 500_000,
            exhausted: false,
        }
    );
}

#[test]
fn buy_walks_multiple_levels() {
    // 10 sh @0.40 = $4, 10 sh @0.50 = $5, then $1 @0.60 = 1.666666 sh
    let book = [
        lvl(400_000, 10_000_000),
        lvl(500_000, 10_000_000),
        lvl(600_000, 10_000_000),
    ];
    let d = walk_depth(Side::Buy, &book, 10_000_000, 0).unwrap();
    assert_eq!(d.shares, 21_666_666);
    assert_eq!(d.usd_micros, 10_000_000); // ceil(1_666_666 * 0.6) = 1_000_000
    assert_eq!(d.worst_price_micros, 600_000);
    assert_eq!(d.avg_price_micros, 461_539); // ceil(10e12 / 21_666_666)
    assert!(!d.exhausted);
}

#[test]
fn buy_fee_comes_off_the_input_first() {
    // $10 with 2% fee -> $9.80 budget at $0.50 -> 19.6 shares; all-in cost is the full $10.
    let d = walk_depth(Side::Buy, &[lvl(500_000, 100_000_000)], 10_000_000, 200).unwrap();
    assert_eq!(d.shares, 19_600_000);
    assert_eq!(d.usd_micros, 10_000_000);
    assert_eq!(d.avg_price_micros, 510_205); // ceil(10e12 / 19.6e6), all-in
    assert_eq!(d.worst_price_micros, 500_000);
}

#[test]
fn buy_fee_rounds_up() {
    // 1 bps of 9_999 micros = 0.9999 -> fee 1, budget 9_998.
    let d = walk_depth(Side::Buy, &[lvl(1_000_000, u64::MAX)], 9_999, 1).unwrap();
    assert_eq!(d.shares, 9_998);
    assert_eq!(d.usd_micros, 9_999);

    // Tiny input: any non-zero fee eats the single micro.
    let d = walk_depth(Side::Buy, &[lvl(1_000_000, u64::MAX)], 1, 1).unwrap();
    assert_eq!((d.shares, d.usd_micros, d.exhausted), (0, 0, false));
}

#[test]
fn buy_share_floor_and_cost_ceil_per_level() {
    // budget 10 micros @ $0.333333: floor(10e6/333_333) = 30 share-micros,
    // cost = ceil(30 * 333_333 / 1e6) = ceil(9.99999) = 10.
    let d = walk_depth(Side::Buy, &[lvl(333_333, 1_000)], 10, 0).unwrap();
    assert_eq!((d.shares, d.usd_micros), (30, 10));
    // budget 1 micro @ $0.70: 1 share-micro costs 0.7 micro -> rounds up to 1.
    let d = walk_depth(Side::Buy, &[lvl(700_000, 1_000)], 1, 0).unwrap();
    assert_eq!((d.shares, d.usd_micros), (1, 1));
    assert_eq!(d.avg_price_micros, 1_000_000);
}

#[test]
fn buy_exhausted_book_charges_fee_only_on_what_was_spent() {
    // Book holds 10 shares @ $0.50 = $5. Input $100, 2% fee.
    let d = walk_depth(Side::Buy, &[lvl(500_000, 10_000_000)], 100_000_000, 200).unwrap();
    assert!(d.exhausted);
    assert_eq!(d.shares, 10_000_000);
    // $5 net of a 2% fee -> gross 5 / 0.98 = 5.102041 (fee 102_041, rounded up)
    assert_eq!(d.usd_micros, 5_102_041);
    assert_eq!(d.worst_price_micros, 500_000);
}

#[test]
fn buy_exact_fill_of_whole_book_is_not_exhausted() {
    let d = walk_depth(Side::Buy, &[lvl(500_000, 20_000_000)], 10_000_000, 0).unwrap();
    assert_eq!(d.shares, 20_000_000);
    assert!(!d.exhausted);
}

#[test]
fn buy_empty_book() {
    let d = walk_depth(Side::Buy, &[], 10_000_000, 100).unwrap();
    assert_eq!(
        d,
        Depth {
            exhausted: true,
            ..Depth::default()
        }
    );
    // Nothing asked for: nothing unfilled.
    assert_eq!(walk_depth(Side::Buy, &[], 0, 0).unwrap(), Depth::default());
}

#[test]
fn buy_ignores_zero_price_and_zero_size_levels() {
    let book = [lvl(0, 5_000_000), lvl(500_000, 0), lvl(500_000, 4_000_000)];
    let d = walk_depth(Side::Buy, &book, 1_000_000, 0).unwrap();
    assert_eq!(
        (d.shares, d.usd_micros, d.exhausted),
        (2_000_000, 1_000_000, false)
    );

    let d = walk_depth(Side::Buy, &[lvl(0, 5_000_000)], 1_000_000, 0).unwrap();
    assert_eq!((d.shares, d.usd_micros, d.exhausted), (0, 0, true));
}

#[test]
fn buy_full_fee_buys_nothing() {
    let d = walk_depth(Side::Buy, &[lvl(500_000, 10_000_000)], 10_000_000, 10_000).unwrap();
    assert_eq!(d, Depth::default());
}

#[test]
fn fee_above_100_percent_is_rejected() {
    assert_eq!(
        walk_depth(Side::Buy, &[], 1, 10_001),
        Err(DepthError::FeeTooHigh(10_001))
    );
    assert_eq!(
        walk_depth(Side::Sell, &[], 1, u32::MAX),
        Err(DepthError::FeeTooHigh(u32::MAX))
    );
}

#[test]
fn buy_near_u64_max() {
    // Price so high that the whole budget buys under one share-micro... or exactly some.
    let d = walk_depth(Side::Buy, &[lvl(u64::MAX, u64::MAX)], u64::MAX, 0).unwrap();
    assert_eq!(d.shares, 1_000_000); // u64::MAX * 1e6 / u64::MAX
    assert_eq!(d.usd_micros, u64::MAX);
    assert_eq!(d.avg_price_micros, u64::MAX);
    assert!(!d.exhausted);

    // Cheapest possible price, deep level: 1e6 share-micros per micro would overflow u64 shares,
    // but the level only holds u64::MAX.
    let d = walk_depth(Side::Buy, &[lvl(1, u64::MAX)], u64::MAX, 0).unwrap();
    assert_eq!(d.shares, u64::MAX);
    assert_eq!(d.usd_micros, 18_446_744_073_710); // ceil(u64::MAX / 1e6)
    assert!(d.exhausted);

    // Two such levels: total shares no longer fit in u64 -> explicit error, no panic/wrap.
    assert_eq!(
        walk_depth(
            Side::Buy,
            &[lvl(1, u64::MAX), lvl(1, u64::MAX)],
            u64::MAX,
            0
        ),
        Err(DepthError::Overflow("shares"))
    );

    // Max fee bps with max input.
    let d = walk_depth(Side::Buy, &[lvl(1, u64::MAX)], u64::MAX, 9_999).unwrap();
    assert_eq!(d.shares, u64::MAX);
    assert_eq!(d.usd_micros, 18_446_744_073_710 * 10_000); // spend grossed up by the 99.99% fee
    assert!(d.exhausted);
}

// ---------------------------------------------------------------- walk_depth: sell

#[test]
fn sell_walks_bids_and_takes_fee_from_proceeds() {
    // 10 sh @0.60 = $6, 5 sh @0.50 = $2.50 -> gross $8.50, 1% fee = 0.085
    let book = [lvl(600_000, 10_000_000), lvl(500_000, 20_000_000)];
    let d = walk_depth(Side::Sell, &book, 15_000_000, 100).unwrap();
    assert_eq!(
        d,
        Depth {
            shares: 15_000_000,
            usd_micros: 8_415_000,
            avg_price_micros: 561_000,
            worst_price_micros: 500_000,
            exhausted: false,
        }
    );
}

#[test]
fn sell_proceeds_floor_per_level_and_fee_rounds_up() {
    // 3 share-micros @ 0.333333 -> 0.999999 micro -> floors to 0, on each of two levels.
    let d = walk_depth(Side::Sell, &[lvl(333_333, 3), lvl(333_333, 3)], 6, 0).unwrap();
    assert_eq!((d.shares, d.usd_micros, d.avg_price_micros), (6, 0, 0));

    // gross 101 micros, 1% -> 1.01 -> fee 2, net 99.
    let d = walk_depth(Side::Sell, &[lvl(1_000_000, 101)], 101, 100).unwrap();
    assert_eq!(d.usd_micros, 99);
    // 100% fee leaves nothing.
    let d = walk_depth(Side::Sell, &[lvl(1_000_000, 101)], 101, 10_000).unwrap();
    assert_eq!((d.shares, d.usd_micros), (101, 0));
}

#[test]
fn sell_exhausted_book() {
    let d = walk_depth(Side::Sell, &[lvl(600_000, 10_000_000)], 15_000_000, 0).unwrap();
    assert_eq!(
        d,
        Depth {
            shares: 10_000_000,
            usd_micros: 6_000_000,
            avg_price_micros: 600_000,
            worst_price_micros: 600_000,
            exhausted: true,
        }
    );
}

#[test]
fn sell_empty_book() {
    let d = walk_depth(Side::Sell, &[], 5, 50).unwrap();
    assert_eq!(
        d,
        Depth {
            exhausted: true,
            ..Depth::default()
        }
    );
    assert_eq!(
        walk_depth(Side::Sell, &[], 0, 50).unwrap(),
        Depth::default()
    );
    let d = walk_depth(Side::Sell, &[lvl(0, 100), lvl(5, 0)], 5, 0).unwrap();
    assert_eq!((d.shares, d.exhausted), (0, true));
}

#[test]
fn sell_near_u64_max() {
    // u64::MAX share-micros at $1.00 -> proceeds = u64::MAX / 1 (in micros) fits exactly.
    let d = walk_depth(Side::Sell, &[lvl(1_000_000, u64::MAX)], u64::MAX, 0).unwrap();
    assert_eq!((d.shares, d.usd_micros), (u64::MAX, u64::MAX));
    assert_eq!(d.avg_price_micros, 1_000_000);

    // Proceeds beyond u64 -> explicit error.
    assert_eq!(
        walk_depth(Side::Sell, &[lvl(u64::MAX, u64::MAX)], u64::MAX, 0),
        Err(DepthError::Overflow("proceeds"))
    );
    assert_eq!(
        walk_depth(Side::Sell, &[lvl(1_000_001, u64::MAX)], u64::MAX, 0),
        Err(DepthError::Overflow("proceeds"))
    );
    // ...unless the fee brings it back under the limit.
    let d = walk_depth(Side::Sell, &[lvl(1_000_001, u64::MAX)], u64::MAX, 5_000).unwrap();
    assert!(d.usd_micros > u64::MAX / 2);
    // Many huge levels: u128 accumulation is checked too.
    let book = vec![lvl(u64::MAX, u64::MAX); 64];
    assert!(walk_depth(Side::Sell, &book, u64::MAX, 10_000).is_ok()); // only the first level is used
}

// ---------------------------------------------------------------- properties

fn arb_candidate() -> impl Strategy<Value = Candidate> {
    (
        prop::sample::select(vec!["jupiter", "pm_amm", "world", "a", "b"]),
        prop_oneof![Just(0u64), 1..50u64, any::<u64>()],
        prop_oneof![Just(0u64), 1..50u64, any::<u64>()],
        0..3u32,
        prop_oneof![Just(NOW - 1), Just(NOW), Just(NOW + 1)],
    )
        .prop_map(
            |(venue, usd_micros, shares, eta_ms, expires_at_ms)| Candidate {
                venue: venue.to_owned(),
                usd_micros,
                shares,
                fee_micros: 0,
                eta_ms,
                expires_at_ms,
            },
        )
}

fn arb_level() -> impl Strategy<Value = Level> {
    (
        prop_oneof![Just(0u64), 1..2_000_000u64, any::<u64>()],
        prop_oneof![Just(0u64), 1..1_000_000_000u64, any::<u64>()],
    )
        .prop_map(|(price_micros, shares)| lvl(price_micros, shares))
}

fn arb_amount() -> impl Strategy<Value = u64> {
    prop_oneof![Just(0u64), 1..1_000_000_000u64, any::<u64>()]
}

fn arb_side() -> impl Strategy<Value = Side> {
    prop_oneof![Just(Side::Buy), Just(Side::Sell)]
}

/// What a pick means independent of position in the list.
fn outcome(r: &Result<Pick, NoPick>, cs: &[Candidate]) -> Result<(Candidate, u64), NoPick> {
    r.clone().map(|p| {
        assert_eq!(cs[p.index].venue, p.venue);
        let mut c = cs[p.index].clone();
        c.fee_micros = 0;
        (c, p.shares_per_usd)
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2_000))]

    #[test]
    fn pick_is_invariant_under_reordering(
        (cs, shuffled) in prop::collection::vec(arb_candidate(), 0..8)
            .prop_flat_map(|cs| (Just(cs.clone()), Just(cs).prop_shuffle())),
        side in arb_side(),
        held in prop::sample::select(vec!["", "pm_amm", "a", "nope"]),
    ) {
        let a = pick_venue(side, &cs, NOW, held);
        let b = pick_venue(side, &shuffled, NOW, held);
        prop_assert_eq!(outcome(&a, &cs), outcome(&b, &shuffled));
    }

    #[test]
    fn buy_pick_is_live_and_not_beaten(cs in prop::collection::vec(arb_candidate(), 0..8)) {
        let usable = |c: &Candidate| c.expires_at_ms > NOW && c.shares > 0 && c.usd_micros > 0;
        match pick_venue(Side::Buy, &cs, NOW, "") {
            Ok(p) => {
                let chosen = &cs[p.index];
                prop_assert!(usable(chosen));
                for c in cs.iter().filter(|c| usable(c)) {
                    // chosen.shares / chosen.usd >= c.shares / c.usd
                    prop_assert!(
                        u128::from(chosen.shares) * u128::from(c.usd_micros)
                            >= u128::from(c.shares) * u128::from(chosen.usd_micros)
                    );
                }
            }
            Err(_) => prop_assert!(!cs.iter().any(usable)),
        }
    }

    #[test]
    fn sell_pick_is_always_the_held_venue(
        cs in prop::collection::vec(arb_candidate(), 0..8),
        held in prop::sample::select(vec!["", "pm_amm", "a", "nope"]),
    ) {
        match pick_venue(Side::Sell, &cs, NOW, held) {
            Ok(p) => {
                prop_assert_eq!(&cs[p.index].venue, held);
                prop_assert_eq!(p.venue, held);
                prop_assert!(cs[p.index].expires_at_ms > NOW);
            }
            Err(_) => prop_assert!(
                !cs.iter().any(|c| !held.is_empty() && c.venue == held && c.expires_at_ms > NOW && c.shares > 0)
            ),
        }
    }

    #[test]
    fn walk_never_panics_and_respects_book_and_input(
        side in arb_side(),
        levels in prop::collection::vec(arb_level(), 0..8),
        amount in arb_amount(),
        fee_bps in prop_oneof![Just(0u32), 0..=10_000u32, any::<u32>()],
    ) {
        let book: u128 = levels
            .iter()
            .filter(|l| l.price_micros > 0)
            .map(|l| u128::from(l.shares))
            .sum();
        match walk_depth(side, &levels, amount, fee_bps) {
            Err(DepthError::FeeTooHigh(b)) => prop_assert!(b > 10_000),
            Err(DepthError::Overflow(_)) => {}
            Ok(d) => {
                prop_assert!(fee_bps <= 10_000);
                // never more shares than the book holds
                prop_assert!(u128::from(d.shares) <= book);
                match side {
                    // buy cost never exceeds the input
                    Side::Buy => prop_assert!(d.usd_micros <= amount),
                    // never sells more than asked
                    Side::Sell => prop_assert!(d.shares <= amount),
                }
                if d.shares == 0 {
                    prop_assert_eq!(d.worst_price_micros, 0);
                    prop_assert_eq!(d.avg_price_micros, 0);
                } else {
                    prop_assert!(levels.iter().any(|l| l.price_micros == d.worst_price_micros));
                }
                if d.exhausted {
                    // everything usable in the book was consumed
                    prop_assert_eq!(u128::from(d.shares), book);
                }
            }
        }
    }

    #[test]
    fn buy_without_fee_matches_level_prices(
        levels in prop::collection::vec((1..2_000_000u64, 1..1_000_000_000u64), 1..8),
        amount in 0..10_000_000_000u64,
    ) {
        let mut levels: Vec<Level> = levels.into_iter().map(|(p, s)| lvl(p, s)).collect();
        levels.sort_by_key(|l| l.price_micros);
        let d = walk_depth(Side::Buy, &levels, amount, 0).unwrap();
        if d.shares > 0 {
            // Fills are rounded against the user, so cost is at least best-price value and
            // at most worst-price value plus one micro of rounding per level.
            let lo = u128::from(d.shares) * u128::from(levels[0].price_micros) / MICROS;
            let hi = u128::from(d.shares) * u128::from(d.worst_price_micros) / MICROS
                + levels.len() as u128;
            prop_assert!(u128::from(d.usd_micros) >= lo);
            prop_assert!(u128::from(d.usd_micros) <= hi);
        }
        // More money never buys fewer shares.
        let more = walk_depth(Side::Buy, &levels, amount.saturating_add(1_000_000), 0).unwrap();
        prop_assert!(more.shares >= d.shares);
    }

    #[test]
    fn fees_never_help_the_user(
        side in arb_side(),
        levels in prop::collection::vec((1..2_000_000u64, 1..1_000_000_000u64), 0..8),
        amount in 0..10_000_000_000u64,
        fee_bps in 0..=10_000u32,
    ) {
        let levels: Vec<Level> = levels.into_iter().map(|(p, s)| lvl(p, s)).collect();
        let free = walk_depth(side, &levels, amount, 0).unwrap();
        let paid = walk_depth(side, &levels, amount, fee_bps).unwrap();
        match side {
            Side::Buy => prop_assert!(paid.shares <= free.shares),
            Side::Sell => {
                prop_assert_eq!(paid.shares, free.shares);
                prop_assert!(paid.usd_micros <= free.usd_micros);
            }
        }
    }
}
