use std::net::{IpAddr, SocketAddr};

use tokio::net::TcpListener;
use tracing::{error, info};

const DEFAULT_PORT: u16 = 8791;
const DEFAULT_HOST: &str = "0.0.0.0";

fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let builder = tracing_subscriber::fmt().with_env_filter(filter);
    if std::env::var("LOG_FORMAT").as_deref() == Ok("pretty") {
        builder.init();
    } else {
        builder.json().init();
    }
}

fn listen_addr() -> Result<SocketAddr, String> {
    let port = match std::env::var("ROUTER_PORT") {
        Ok(raw) => raw
            .trim()
            .parse::<u16>()
            .map_err(|e| format!("ROUTER_PORT={raw:?} is not a valid port: {e}"))?,
        Err(_) => DEFAULT_PORT,
    };
    let host = std::env::var("ROUTER_HOST").unwrap_or_else(|_| DEFAULT_HOST.to_owned());
    let ip = host
        .trim()
        .parse::<IpAddr>()
        .map_err(|e| format!("ROUTER_HOST={host:?} is not a valid IP address: {e}"))?;
    Ok(SocketAddr::new(ip, port))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(e) = tokio::signal::ctrl_c().await {
            error!(error = %e, "failed to listen for SIGINT");
            std::future::pending::<()>().await;
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(e) => {
                error!(error = %e, "failed to listen for SIGTERM");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => info!(signal = "SIGINT", "shutdown requested"),
        () = terminate => info!(signal = "SIGTERM", "shutdown requested"),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    init_tracing();

    let addr = listen_addr()?;
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("cannot bind {addr}: {e}"))?;
    info!(addr = %listener.local_addr()?, "forefi-router listening");

    forefi_router::service::serve(listener, shutdown_signal()).await?;
    info!("forefi-router stopped");
    Ok(())
}
