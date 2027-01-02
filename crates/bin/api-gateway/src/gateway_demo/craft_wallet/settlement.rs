//! Sandbox hold lifecycle. Claim before sending and finish only after verifying the receipt.

use std::{sync::Arc, time::Duration};

use anyhow::ensure;
use reqwest::Method;
use serde::Deserialize;

use super::super::access;
use super::{Rejection, Settings};
use crate::error::{ApiError, ApiResult};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hold {
    operation_id: String,
    amount_usd_units: Option<String>,
    status: String,
}

pub(in super::super) async fn queue(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    access: &access::Access,
    request: &ids::GatewayRequestId,
) -> ApiResult<()> {
    if !access.can_fund_shared_wallet() {
        return Err(ApiError::Forbidden(
            "Use your own browser session for shared-wallet spending.".into(),
        ));
    }
    if db_queries::gateway_credits::balance(&mut **tx, access.scope().account)
        .await?
        .paused
    {
        return Err(ApiError::ManagedCreditsPaused);
    }
    let user: ids::UserId = access::parse_id(&access.actor_id, "user")?;
    let linked = db_queries::sso::artcraft_subject(&mut **tx, &user)
        .await?
        .ok_or_else(|| {
            ApiError::Forbidden("Connect Craft ID in settings to use Craft Wallet.".into())
        })?;
    db_queries::gateway_craft_wallet::enqueue(&mut **tx, request.as_str(), user.as_str(), &linked)
        .await?;
    Ok(())
}

pub(in super::super) fn spawn(
    pool: db::PgPool,
    wallet: Arc<Settings>,
    readiness: Arc<super::super::readiness::Readiness>,
) {
    readiness.tasks().spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while readiness.work_tick(&mut tick).await {
            if let Err(error) = advance(&pool, &wallet).await {
                tracing::warn!(failure = ?error.downcast_ref::<sqlx::Error>().and_then(sqlx::Error::as_database_error)
                    .and_then(|error| error.code()), "Craft Wallet job needs reconciliation");
            }
        }
    });
}

pub(super) async fn advance(pool: &db::PgPool, wallet: &Settings) -> anyhow::Result<()> {
    let Some(job) = db_queries::gateway_craft_wallet::claim(pool).await? else {
        return Ok(());
    };
    let state = match job.action.as_str() {
        "reserve" if reserve(wallet, &job).await? => "held",
        "reserve" | "decline" => {
            settle(wallet, &job, Settlement::Release).await?;
            "declined"
        }
        "capture" => {
            settle(wallet, &job, Settlement::Capture).await?;
            "captured"
        }
        "release" => {
            settle(wallet, &job, Settlement::Release).await?;
            "released"
        }
        _ => anyhow::bail!("invalid Craft Wallet action"),
    };
    let mut tx = pool.begin().await?;
    db_queries::gateway_craft_wallet::finish(&mut tx, &job, state).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn reserve(
    wallet: &Settings,
    job: &db_queries::gateway_craft_wallet::Job,
) -> anyhow::Result<bool> {
    let amount = job.amount_usd_units.as_str();
    let response = wallet
        .linked_request(
            Method::POST,
            "/v2/holds",
            &job.local_user_id,
            &job.linked_subject,
        )
        .json(&serde_json::json!({ "operationId": job.request_id, "amountUsdUnits": amount }))
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("Craft Wallet reservation unavailable"))?;
    if response.status().is_success() {
        let receipt: Hold = response.json().await?;
        ensure!(
            receipt.operation_id == job.request_id
                && receipt.amount_usd_units.as_deref() == Some(amount)
                && receipt.status == "held",
            "unexpected Craft Wallet reservation receipt"
        );
        return Ok(true);
    }
    let status = response.status().as_u16();
    let reason: Rejection = response.json().await?;
    if status == 401 && reason.error == "invalid_account_session"
        || status == 409
            && matches!(
                reason.error.as_str(),
                "insufficient_balance"
                    | "wallet_under_review"
                    | "hold_canceled"
                    | "wallet_spending_paused"
                    | "wallet_account_closed"
            )
    {
        return Ok(false);
    }
    anyhow::bail!("ambiguous Craft Wallet reservation");
}

enum Settlement {
    Capture,
    Release,
}

async fn settle(
    wallet: &Settings,
    job: &db_queries::gateway_craft_wallet::Job,
    settlement: Settlement,
) -> anyhow::Result<()> {
    let action = match settlement {
        Settlement::Capture => "capture",
        Settlement::Release => "release",
    };
    ensure!(super::safe_receipt_segment(&job.request_id), "invalid Wallet operation ID");
    let response = wallet
        .endpoint(Method::POST, "/v2/holds", &[&job.request_id, action])
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("Craft Wallet settlement unavailable"))?
        .error_for_status()
        .map_err(|_| anyhow::anyhow!("Craft Wallet settlement refused"))?;
    let receipt: Hold = response.json().await?;
    let exact_amount = receipt.amount_usd_units.as_deref() == Some(job.amount_usd_units.as_str());
    // The job tracks completion of the capture, not the current wallet balance.
    // A refund can only follow a capture. A replay returns the latest hold state.
    let confirmed = match settlement {
        Settlement::Capture => {
            exact_amount && matches!(receipt.status.as_str(), "captured" | "refunded")
        }
        Settlement::Release => {
            receipt.status == "released" && (exact_amount || receipt.amount_usd_units.is_none())
        }
    };
    ensure!(
        receipt.operation_id == job.request_id && confirmed,
        "unexpected Craft Wallet settlement receipt"
    );
    Ok(())
}
