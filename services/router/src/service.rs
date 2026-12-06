//! tonic wrapper around the pure functions in the crate root.

use std::future::Future;

use tokio::net::TcpListener;
use tonic::transport::server::TcpIncoming;
use tonic::{Request, Response, Status};
use tracing::{debug, info, warn};

use crate::pb::router_server::{Router, RouterServer};
use crate::pb::{
    self, DepthRequest, DepthResponse, HealthRequest, HealthResponse, PickRequest, PickResponse,
};
use crate::{pick_venue, walk_depth, Candidate, DepthError, Level, Side};

#[derive(Debug, Default, Clone, Copy)]
pub struct RouterService;

fn parse_side(raw: i32) -> Result<Side, Status> {
    match pb::Side::try_from(raw) {
        Ok(pb::Side::Buy) => Ok(Side::Buy),
        Ok(pb::Side::Sell) => Ok(Side::Sell),
        Ok(pb::Side::Unspecified) => Err(Status::invalid_argument("side must be BUY or SELL")),
        Err(_) => Err(Status::invalid_argument(format!("unknown side {raw}"))),
    }
}

#[tonic::async_trait]
impl Router for RouterService {
    async fn pick_venue(
        &self,
        request: Request<PickRequest>,
    ) -> Result<Response<PickResponse>, Status> {
        let req = request.into_inner();
        let side = parse_side(req.side)?;
        let candidates: Vec<Candidate> = req
            .candidates
            .into_iter()
            .map(|c| Candidate {
                venue: c.venue,
                usd_micros: c.usd_micros,
                shares: c.shares,
                fee_micros: c.fee_micros,
                eta_ms: c.eta_ms,
                expires_at_ms: c.expires_at_ms,
            })
            .collect();

        let resp = match pick_venue(side, &candidates, req.now_ms, &req.held_venue) {
            Ok(pick) => {
                info!(
                    rpc = "PickVenue",
                    ?side,
                    candidates = candidates.len(),
                    venue = %pick.venue,
                    index = pick.index,
                    shares_per_usd = pick.shares_per_usd,
                    "picked venue"
                );
                PickResponse {
                    index: i32::try_from(pick.index)
                        .map_err(|_| Status::out_of_range("too many candidates"))?,
                    venue: pick.venue,
                    reason: match side {
                        Side::Buy => "most shares per USDC".to_owned(),
                        Side::Sell => "venue holding the position".to_owned(),
                    },
                    shares_per_usd: pick.shares_per_usd,
                }
            }
            Err(no_pick) => {
                warn!(
                    rpc = "PickVenue",
                    ?side,
                    candidates = candidates.len(),
                    reason = %no_pick,
                    "no acceptable venue"
                );
                PickResponse {
                    index: -1,
                    venue: String::new(),
                    reason: no_pick.to_string(),
                    shares_per_usd: 0,
                }
            }
        };
        Ok(Response::new(resp))
    }

    async fn walk_depth(
        &self,
        request: Request<DepthRequest>,
    ) -> Result<Response<DepthResponse>, Status> {
        let req = request.into_inner();
        let side = parse_side(req.side)?;
        let levels: Vec<Level> = req
            .levels
            .iter()
            .map(|l| Level {
                price_micros: l.price_micros,
                shares: l.shares,
            })
            .collect();
        let amount = match side {
            Side::Buy => req.usd_micros,
            Side::Sell => req.shares,
        };

        let depth = walk_depth(side, &levels, amount, req.fee_bps).map_err(|e| {
            warn!(rpc = "WalkDepth", ?side, error = %e, "rejected");
            match e {
                DepthError::FeeTooHigh(_) => Status::invalid_argument(e.to_string()),
                DepthError::Overflow(_) => Status::out_of_range(e.to_string()),
            }
        })?;
        debug!(
            rpc = "WalkDepth",
            ?side,
            levels = levels.len(),
            amount,
            fee_bps = req.fee_bps,
            shares = depth.shares,
            usd_micros = depth.usd_micros,
            exhausted = depth.exhausted,
            "walked depth"
        );
        Ok(Response::new(DepthResponse {
            shares: depth.shares,
            usd_micros: depth.usd_micros,
            avg_price_micros: depth.avg_price_micros,
            worst_price_micros: depth.worst_price_micros,
            exhausted: depth.exhausted,
        }))
    }

    async fn health(
        &self,
        _request: Request<HealthRequest>,
    ) -> Result<Response<HealthResponse>, Status> {
        Ok(Response::new(HealthResponse {
            status: "ok".to_owned(),
        }))
    }
}

/// Serve the router on an already-bound listener until `shutdown` resolves, then drain
/// in-flight requests.
pub async fn serve(
    listener: TcpListener,
    shutdown: impl Future<Output = ()>,
) -> Result<(), tonic::transport::Error> {
    let incoming = TcpIncoming::from(listener).with_nodelay(Some(true));
    tonic::transport::Server::builder()
        .add_service(RouterServer::new(RouterService))
        .serve_with_incoming_shutdown(incoming, shutdown)
        .await
}
