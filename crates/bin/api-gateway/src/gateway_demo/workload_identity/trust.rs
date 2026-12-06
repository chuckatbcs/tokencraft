use std::{collections::BTreeMap, fs::File, io::Read, path::Path, sync::Arc};

use anyhow::{ensure, Context};
use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId};
use jsonwebtoken::{
    decode, decode_header,
    jwk::{AlgorithmParameters, EllipticCurve, Jwk, JwkSet, KeyAlgorithm, KeyOperations, PublicKeyUse},
    Algorithm, DecodingKey, Validation,
};
use ring::hmac;
use serde::Deserialize;
use serde_json::Value;

use crate::middleware::api_caller::PROJECT_KEY_PREFIX;

const MAX_REGISTRY_BYTES: u64 = 256 * 1024;
const MAX_ASSERTION_BYTES: usize = 16 * 1024;
const DOMAIN: &[u8] = b"tokencraft/workload-exchange/v1";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    version: u8,
    issuers: Vec<IssuerConfig>,
    bindings: Vec<BindingConfig>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IssuerConfig {
    id: String,
    issuer: String,
    jwks: JwkSet,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BindingConfig {
    id: String,
    issuer: String,
    audience: String,
    subject: String,
    account_id: AccountId,
    project_id: GatewayProjectId,
    principal_id: GatewayPrincipalId,
    #[serde(default = "default_max_age")]
    max_token_age_seconds: u16,
    #[serde(default)]
    required_claims: BTreeMap<String, String>,
}

fn default_max_age() -> u16 { 600 }

struct Issuer {
    name: String,
    keys: BTreeMap<String, (Algorithm, DecodingKey)>,
}

struct Binding {
    issuer: Arc<Issuer>,
    config: BindingConfig,
}

pub(in crate::gateway_demo) struct Trust {
    bindings: BTreeMap<String, Binding>,
    signing_key: hmac::Key,
}

pub(super) struct Verified<'a> {
    pub account: &'a AccountId,
    pub project: &'a GatewayProjectId,
    pub principal: &'a GatewayPrincipalId,
    pub expires_at: DateTime<Utc>,
    pub token: String,
}

#[derive(Deserialize)]
struct Claims {
    aud: Audience,
    exp: i64,
    iat: i64,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    Single(String),
    Array(Vec<String>),
}

impl Audience {
    fn matches(&self, expected: &str) -> bool {
        match self {
            Self::Single(value) => value == expected,
            Self::Array(values) => matches!(values.as_slice(), [value] if value == expected),
        }
    }
}

impl Trust {
    pub(in crate::gateway_demo) fn binds_principal(
        &self, account: &AccountId, project: &GatewayProjectId, principal: &GatewayPrincipalId,
    ) -> bool {
        self.bindings.values().any(|binding| {
            &binding.config.account_id == account && &binding.config.project_id == project && &binding.config.principal_id == principal
        })
    }
    pub(in crate::gateway_demo) fn load(root: &str) -> anyhow::Result<Option<Self>> {
        let Some(path) = std::env::var_os("TOKENCRAFT_WORKLOAD_TRUST") else { return Ok(None) };
        let mut bytes = Vec::new();
        File::open(Path::new(&path)).context("open TOKENCRAFT_WORKLOAD_TRUST")?
            .take(MAX_REGISTRY_BYTES + 1).read_to_end(&mut bytes).context("read workload trust registry")?;
        ensure!(bytes.len() as u64 <= MAX_REGISTRY_BYTES, "workload trust registry exceeds 256 KiB");
        let registry = serde_json::from_slice(&bytes).context("parse workload trust registry")?;
        Self::build(registry, root).map(Some)
    }

    fn build(registry: Registry, root: &str) -> anyhow::Result<Self> {
        ensure!(registry.version == 1, "unsupported workload trust registry version");
        ensure!((1..=32).contains(&registry.issuers.len()), "configure 1 to 32 workload issuers");
        ensure!((1..=128).contains(&registry.bindings.len()), "configure 1 to 128 workload bindings");
        let mut issuers = BTreeMap::new();
        for config in registry.issuers {
            ensure!(identifier(&config.id), "invalid workload issuer ID");
            let uri = reqwest::Url::parse(&config.issuer).context("invalid workload issuer URL")?;
            ensure!(uri.scheme() == "https" && uri.host().is_some() && uri.username().is_empty()
                && uri.password().is_none() && uri.query().is_none() && uri.fragment().is_none(),
                "workload issuer must be an HTTPS URL without credentials, query, or fragment");
            ensure!(config.jwks.keys.len() <= 32, "configure at most 32 keys per workload issuer");
            let mut keys = BTreeMap::new();
            for jwk in config.jwks.keys {
                let Some(algorithm) = signing_algorithm(&jwk) else { continue };
                let key_id = jwk.common.key_id.as_ref().filter(|kid| printable(kid, 256))
                    .context("workload signing key needs a key ID")?;
                let key = DecodingKey::from_jwk(&jwk).context("invalid workload signing key")?;
                ensure!(keys.insert(key_id.clone(), (algorithm, key)).is_none(), "duplicate workload signing key ID");
            }
            ensure!(!keys.is_empty(), "workload issuer needs an RS256 or ES256 verification key");
            ensure!(issuers.insert(config.id, Arc::new(Issuer { name: config.issuer, keys })).is_none(),
                "duplicate workload issuer ID");
        }
        let mut bindings = BTreeMap::new();
        for config in registry.bindings {
            ensure!(identifier(&config.id) && printable(&config.audience, 512) && printable(&config.subject, 512),
                "workload binding needs an ID and exact audience and subject");
            ensure!((30..=900).contains(&config.max_token_age_seconds), "workload maximum token age must be 30 to 900 seconds");
            ensure!(config.required_claims.len() <= 8 && config.required_claims.iter().all(|(name, value)| {
                printable(name, 64) && printable(value, 512)
                    && !matches!(name.as_str(), "iss" | "sub" | "aud" | "exp" | "iat" | "nbf")
            }), "invalid workload binding claim predicates");
            let issuer = issuers.get(&config.issuer).cloned().context("unknown workload issuer ID")?;
            ensure!(bindings.insert(config.id.clone(), Binding { issuer, config }).is_none(), "duplicate workload binding ID");
        }
        let root = hmac::Key::new(hmac::HMAC_SHA256, root.as_bytes());
        let signing_key = hmac::Key::new(hmac::HMAC_SHA256, hmac::sign(&root, DOMAIN).as_ref());
        Ok(Self { bindings, signing_key })
    }

    pub(super) fn verify(&self, binding: &str, assertion: &str, now: DateTime<Utc>) -> Option<Verified<'_>> {
        if assertion.len() > MAX_ASSERTION_BYTES { return None }
        let Binding { issuer, config } = self.bindings.get(binding)?;
        let header = decode_header(assertion).ok()?;
        if header.jku.is_some() || header.jwk.is_some() || header.x5u.is_some()
            || header.crit.is_some() || header.cty.is_some() || header.enc.is_some() || header.zip.is_some() {
            return None;
        }
        let (algorithm, key) = issuer.keys.get(header.kid.as_ref()?)?;
        if *algorithm != header.alg { return None }
        let mut validation = Validation::new(*algorithm);
        validation.leeway = 0;
        validation.validate_nbf = true;
        validation.set_required_spec_claims(&["iss", "sub", "aud", "exp"]);
        validation.set_issuer(&[&issuer.name]);
        validation.sub = Some(config.subject.clone());
        validation.set_audience(&[&config.audience]);
        let claims = decode::<Claims>(assertion, key, &validation).ok()?.claims;
        if !claims.aud.matches(&config.audience) || claims.iat > now.timestamp() || claims.iat <= 0
            || config.required_claims.iter().any(|(name, expected)| {
                claims.extra.get(name).and_then(Value::as_str) != Some(expected.as_str())
            }) {
            return None;
        }
        let expires = claims.exp.min(claims.iat.checked_add(i64::from(config.max_token_age_seconds))?);
        if expires <= now.timestamp() { return None }
        let expires_at = DateTime::from_timestamp(expires, 0)?;

        // Key retries follow the signed claims, including iat, regardless of a re-signing of
        // the same payload. The tuple binds the token to this registry's exact project scope.
        let payload = assertion.split('.').nth(1)?;
        let identity = serde_json::to_vec(&(
            binding, &config.account_id, &config.project_id, &config.principal_id, expires, payload,
        )).ok()?;
        let secret = hmac::sign(&self.signing_key, &identity);
        Some(Verified {
            account: &config.account_id,
            project: &config.project_id,
            principal: &config.principal_id,
            expires_at,
            token: format!("{PROJECT_KEY_PREFIX}{}", hex::encode(secret.as_ref())),
        })
    }
}

fn signing_algorithm(key: &Jwk) -> Option<Algorithm> {
    if key.common.public_key_use.as_ref().is_some_and(|usage| *usage != PublicKeyUse::Signature)
        || key.common.key_operations.as_ref().is_some_and(|operations| !operations.contains(&KeyOperations::Verify)) {
        return None;
    }
    match (&key.algorithm, key.common.key_algorithm) {
        (AlgorithmParameters::RSA(_), None | Some(KeyAlgorithm::RS256)) => Some(Algorithm::RS256),
        (AlgorithmParameters::EllipticCurve(ec), None | Some(KeyAlgorithm::ES256)) if ec.curve == EllipticCurve::P256 => {
            Some(Algorithm::ES256)
        }
        _ => None,
    }
}

fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn printable(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && value.bytes().all(|byte| byte.is_ascii_graphic())
}
