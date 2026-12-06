use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayProjectId};
use sqlx::{PgConnection, PgExecutor, Postgres, Transaction};

#[derive(Default)]
pub struct DispatchControl {
    pub revision: i32,
    pub pause_all: bool,
    pub paused_providers: Vec<String>,
}

pub struct OfferHold {
    pub project_id: Option<GatewayProjectId>,
    pub offer_id: String,
    pub resume_at: DateTime<Utc>,
}

pub struct OfferHoldSnapshot {
    pub revision: i32,
    pub holds: Vec<OfferHold>,
}

pub async fn offer_hold_snapshot<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId,
) -> sqlx::Result<OfferHoldSnapshot> {
    let rows = sqlx::query!(
        r#"SELECT coalesce(c.revision, 0) AS "revision!", h.project_id AS "project_id?: GatewayProjectId",
                  h.offer_id AS "offer_id?", h.resume_at AS "resume_at?"
           FROM (VALUES ($1::text)) AS a(account_id)
           LEFT JOIN gateway_dispatch_controls c USING (account_id)
           LEFT JOIN gateway_dispatch_offer_holds h ON h.account_id = a.account_id
                AND h.resume_at > statement_timestamp()
           ORDER BY h.project_id NULLS FIRST, h.offer_id"#,
        account.as_str(),
    ).fetch_all(exec).await?;
    Ok(OfferHoldSnapshot {
        revision: rows.first().map_or(0, |row| row.revision),
        holds: rows.into_iter().filter_map(|row| Some(OfferHold {
            project_id: row.project_id, offer_id: row.offer_id?, resume_at: row.resume_at?,
        })).collect(),
    })
}

pub struct HeldOffer {
    pub offer_id: String,
    pub resume_at: DateTime<Utc>,
}

pub async fn active_offer_holds<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId,
) -> sqlx::Result<Vec<HeldOffer>> {
    sqlx::query_as!(HeldOffer,
        r#"SELECT offer_id, max(resume_at) AS "resume_at!"
           FROM gateway_dispatch_offer_holds
           WHERE account_id = $1 AND (project_id IS NULL OR project_id = $2) AND resume_at > statement_timestamp()
           GROUP BY offer_id"#,
        account.as_str(), project.as_str(),
    ).fetch_all(exec).await
}

pub async fn owns_hold_projects(
    conn: &mut PgConnection, account: &AccountId, projects: &[String],
) -> sqlx::Result<bool> {
    sqlx::query_scalar!(
        r#"SELECT NOT EXISTS (
               SELECT 1 FROM unnest($2::text[]) AS target(id)
               WHERE NOT EXISTS (SELECT 1 FROM gateway_projects
                                  WHERE account_id = $1 AND id = target.id)
           ) AS "owns!""#,
        account.as_str(), projects,
    ).fetch_one(conn).await
}

/// Replace one account's holds under its exclusive dispatch boundary lock.
pub async fn save_offer_holds(
    tx: &mut Transaction<'_, Postgres>, account: &AccountId, expected_revision: i32, holds: &[OfferHold],
) -> sqlx::Result<Option<OfferHoldSnapshot>> {
    crate::gateway_requests::lock_submission_lanes(tx).await?;
    let revision = sqlx::query_scalar!(
        "INSERT INTO gateway_dispatch_controls AS current (account_id, revision, pause_all, paused_providers)
         SELECT $1, $2::integer + 1, false, '{}'::text[]
         WHERE $2 = 0 OR EXISTS (
             SELECT 1 FROM gateway_dispatch_controls WHERE account_id = $1 AND revision = $2
         )
         ON CONFLICT (account_id) DO UPDATE SET revision = excluded.revision
         WHERE current.revision = $2 RETURNING revision",
        account.as_str(), expected_revision,
    ).fetch_optional(&mut **tx).await?;
    if revision.is_none() { return Ok(None); }
    sqlx::query!("DELETE FROM gateway_dispatch_offer_holds WHERE account_id = $1", account.as_str())
        .execute(&mut **tx).await?;
    let project_ids: Vec<_> = holds.iter().map(|hold| hold.project_id.as_ref().map(GatewayProjectId::as_str)).collect();
    let offer_ids: Vec<_> = holds.iter().map(|hold| hold.offer_id.as_str()).collect();
    let resume_times: Vec<_> = holds.iter().map(|hold| hold.resume_at).collect();
    sqlx::query(
        "INSERT INTO gateway_dispatch_offer_holds (account_id, project_id, offer_id, resume_at)
         SELECT $1, hold.project_id, hold.offer_id, hold.resume_at
         FROM unnest($2::text[], $3::text[], $4::timestamptz[]) AS hold(project_id, offer_id, resume_at)",
    ).bind(account.as_str()).bind(project_ids).bind(offer_ids).bind(resume_times).execute(&mut **tx).await?;
    offer_hold_snapshot(&mut **tx, account).await.map(Some)
}

pub async fn read<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
) -> sqlx::Result<DispatchControl> {
    Ok(sqlx::query_as!(
        DispatchControl,
        "SELECT revision, pause_all, paused_providers FROM gateway_dispatch_controls WHERE account_id = $1",
        account.as_str(),
    )
    .fetch_optional(exec)
    .await?
    .unwrap_or_default())
}

pub async fn save(
    tx: &mut Transaction<'_, Postgres>,
    account: &AccountId,
    expected_revision: i32,
    pause_all: bool,
    paused_providers: &[String],
) -> sqlx::Result<Option<DispatchControl>> {
    lock_boundary(tx, account, false).await?;
    crate::gateway_requests::lock_submission_lanes(tx).await?;
    sqlx::query_as!(
        DispatchControl,
        "INSERT INTO gateway_dispatch_controls AS current (account_id, revision, pause_all, paused_providers)
         SELECT $1, $2::integer + 1, $3, $4
         WHERE $2 = 0 OR EXISTS (
             SELECT 1 FROM gateway_dispatch_controls WHERE account_id = $1 AND revision = $2
         )
         ON CONFLICT (account_id) DO UPDATE SET
           revision = excluded.revision, pause_all = excluded.pause_all,
           paused_providers = excluded.paused_providers
         WHERE current.revision = $2
         RETURNING revision, pause_all, paused_providers",
        account.as_str(),
        expected_revision,
        pause_all,
        paused_providers,
    )
    .fetch_optional(&mut **tx)
    .await
}

pub async fn lock_boundary(
    conn: &mut PgConnection,
    account: &AccountId,
    shared: bool,
) -> sqlx::Result<()> {
    sqlx::query(
        "SELECT CASE WHEN $2 THEN pg_advisory_xact_lock_shared(key)
            ELSE pg_advisory_xact_lock(key) END
         FROM (SELECT hashtextextended('gateway_dispatch_boundary:' || $1::text, 0) AS key) scope",
    )
    .bind(account.as_str())
    .bind(shared)
    .execute(conn)
    .await?;
    Ok(())
}
