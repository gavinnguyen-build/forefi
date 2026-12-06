//! Starts the real server on an ephemeral port and calls it with a tonic client.

use forefi_router::pb::router_client::RouterClient;
use forefi_router::pb::{Candidate, DepthRequest, HealthRequest, Level, PickRequest, Side};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const NOW: u64 = 1_800_000_000_000;

fn cand(venue: &str, usd_micros: u64, shares: u64, expires_at_ms: u64) -> Candidate {
    Candidate {
        venue: venue.to_owned(),
        usd_micros,
        shares,
        fee_micros: 0,
        eta_ms: 400,
        expires_at_ms,
    }
}

#[tokio::test]
async fn serves_all_rpcs_and_shuts_down_gracefully() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let server = tokio::spawn(forefi_router::service::serve(listener, async {
        let _ = stop_rx.await;
    }));

    let mut client = RouterClient::connect(format!("http://{addr}"))
        .await
        .unwrap();

    // Health
    let health = client.health(HealthRequest {}).await.unwrap().into_inner();
    assert_eq!(health.status, "ok");

    // PickVenue: buy -> best shares per USDC, expired quote ignored.
    let candidates = vec![
        cand("jupiter", 10_000_000, 19_000_000, NOW + 5_000),
        cand("world", 10_000_000, 30_000_000, NOW - 1),
        cand("pm_amm", 10_000_000, 21_000_000, NOW + 5_000),
    ];
    let pick = client
        .pick_venue(PickRequest {
            side: Side::Buy as i32,
            candidates: candidates.clone(),
            max_slippage_bps: 200,
            now_ms: NOW,
            held_venue: String::new(),
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(pick.index, 2);
    assert_eq!(pick.venue, "pm_amm");
    assert_eq!(pick.shares_per_usd, 2_100_000);
    assert!(!pick.reason.is_empty());

    // PickVenue: sell -> held venue only.
    let pick = client
        .pick_venue(PickRequest {
            side: Side::Sell as i32,
            candidates: candidates.clone(),
            max_slippage_bps: 200,
            now_ms: NOW,
            held_venue: "jupiter".into(),
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!((pick.index, pick.venue.as_str()), (0, "jupiter"));

    // PickVenue: sell, held venue expired -> -1 with a reason.
    let pick = client
        .pick_venue(PickRequest {
            side: Side::Sell as i32,
            candidates,
            max_slippage_bps: 200,
            now_ms: NOW,
            held_venue: "world".into(),
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(pick.index, -1);
    assert!(pick.venue.is_empty());
    assert!(pick.reason.contains("world"), "{}", pick.reason);

    // Unspecified side is a client error.
    let err = client.pick_venue(PickRequest::default()).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);

    // WalkDepth: buy.
    let depth = client
        .walk_depth(DepthRequest {
            side: Side::Buy as i32,
            levels: vec![
                Level {
                    price_micros: 400_000,
                    shares: 10_000_000,
                },
                Level {
                    price_micros: 500_000,
                    shares: 10_000_000,
                },
            ],
            usd_micros: 10_000_000,
            shares: 0,
            fee_bps: 0,
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(depth.shares, 20_000_000);
    assert_eq!(depth.usd_micros, 9_000_000);
    assert_eq!(depth.avg_price_micros, 450_000);
    assert_eq!(depth.worst_price_micros, 500_000);
    assert!(depth.exhausted);

    // WalkDepth: sell with fee.
    let depth = client
        .walk_depth(DepthRequest {
            side: Side::Sell as i32,
            levels: vec![Level {
                price_micros: 600_000,
                shares: 50_000_000,
            }],
            usd_micros: 0,
            shares: 10_000_000,
            fee_bps: 100,
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(depth.shares, 10_000_000);
    assert_eq!(depth.usd_micros, 5_940_000);
    assert!(!depth.exhausted);

    // WalkDepth: bad fee and overflow map to gRPC errors, not panics.
    let err = client
        .walk_depth(DepthRequest {
            side: Side::Buy as i32,
            fee_bps: 10_001,
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    let err = client
        .walk_depth(DepthRequest {
            side: Side::Sell as i32,
            levels: vec![Level {
                price_micros: u64::MAX,
                shares: u64::MAX,
            }],
            shares: u64::MAX,
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::OutOfRange);

    // Graceful shutdown.
    drop(client);
    stop_tx.send(()).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), server)
        .await
        .expect("server did not stop")
        .unwrap()
        .unwrap();
}
