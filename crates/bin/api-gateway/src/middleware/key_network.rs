use std::{net::{IpAddr, SocketAddr}, sync::Arc};

use axum::{
    body::Body, extract::{ConnectInfo, State}, http::{HeaderMap, Request},
    middleware::Next, response::Response,
};
use ids::AccountId;
use sqlx::PgExecutor;

use crate::error::{ApiError, ApiResult};

tokio::task_local! {
    static VERIFIED_SOURCE: Option<IpAddr>;
}

#[derive(Clone, Default)]
pub(crate) struct TrustedProxyIps(Arc<[IpAddr]>);

impl TrustedProxyIps {
    pub(crate) fn load() -> anyhow::Result<Self> {
        const NAME: &str = "TOKENCRAFT_KEY_TRUSTED_PROXY_IPS";
        match std::env::var(NAME) {
            Ok(raw) => {
                let parsed: Result<Vec<_>, _> = raw.split(',').map(|part| part.trim().parse::<IpAddr>()).collect();
                let parsed = parsed.map_err(|_| anyhow::anyhow!("{NAME} must contain exact, comma-separated proxy IP addresses"))?;
                anyhow::ensure!(parsed.len() <= 32 && parsed.iter().all(|ip| !ip.is_unspecified() && !ip.is_multicast()),
                    "{NAME} requires at most 32 unicast proxy IP addresses");
                Ok(Self(parsed.into_iter().map(|ip| ip.to_canonical()).collect()))
            }
            Err(std::env::VarError::NotPresent) => Ok(Self::default()),
            Err(_) => Err(anyhow::anyhow!("{NAME} must contain exact, comma-separated proxy IP addresses")),
        }
    }

    fn source(&self, peer: Option<IpAddr>, headers: &HeaderMap) -> Option<IpAddr> {
        let peer = peer?.to_canonical();
        if !self.0.contains(&peer) {
            return Some(peer);
        }
        let mut values = headers.get_all("x-forwarded-for").iter();
        let address = values.next()?.to_str().ok()?.trim().parse::<IpAddr>().ok()?;
        if values.next().is_some() || address.is_unspecified() || address.is_multicast() {
            return None;
        }
        Some(address.to_canonical())
    }
}

pub(crate) async fn scope(
    State(proxies): State<TrustedProxyIps>, request: Request<Body>, next: Next,
) -> Response {
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|peer| peer.0.ip());
    VERIFIED_SOURCE.scope(proxies.source(peer, request.headers()), next.run(request)).await
}

pub(crate) fn source() -> Option<IpAddr> {
    VERIFIED_SOURCE.try_with(|ip| *ip).unwrap_or(None)
}

pub(crate) async fn require<'e>(exec: impl PgExecutor<'e>, account: &AccountId) -> ApiResult<()> {
    if db_queries::gateway_key_networks::permits(exec, account, source()).await? {
        return Ok(());
    }
    Err(ApiError::Forbidden("organization key access is restricted to approved networks".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn direct_and_trusted_proxy_addresses_have_distinct_sources() {
        let trusted = "10.0.0.3".parse().unwrap();
        let direct = "::ffff:192.0.2.5".parse().unwrap();
        let proxies = TrustedProxyIps(vec![trusted].into());
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_static("2001:db8:ab::2"));
        assert_eq!(proxies.source(Some(direct), &headers), Some("192.0.2.5".parse().unwrap()));
        assert_eq!(proxies.source(Some(trusted), &headers), Some("2001:db8:ab::2".parse().unwrap()));
        assert_eq!(proxies.source(None, &headers), None);
        headers.append("x-forwarded-for", HeaderValue::from_static("192.0.2.10"));
        assert_eq!(proxies.source(Some(trusted), &headers), None);
        headers.insert("x-forwarded-for", HeaderValue::from_static("192.0.2.10, 10.0.0.3"));
        assert_eq!(proxies.source(Some(trusted), &headers), None);
        headers.clear();
        assert_eq!(proxies.source(Some(trusted), &headers), None);
    }
}
