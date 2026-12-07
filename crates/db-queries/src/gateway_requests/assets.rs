use chrono::{DateTime, Utc};
use ids::GatewayAssetId;
use sqlx::{PgConnection, PgExecutor, Postgres, Transaction};

use super::RequestScope;

#[derive(sqlx::FromRow)]
pub struct Asset {
    pub content_type: String,
    pub byte_length: i32,
    pub sha256: String,
    pub image_width: Option<i32>,
    pub image_height: Option<i32>,
    pub expires_at: DateTime<Utc>,
    pub retained_at: Option<DateTime<Utc>>,
    pub payload: Option<Vec<u8>>,
}

pub async fn read<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, id: &GatewayAssetId, with_payload: bool,
) -> sqlx::Result<Option<Asset>> {
    sqlx::query_as(
        "SELECT content_type, byte_length, sha256, expires_at, retained_at, image_width, image_height, CASE WHEN $5 THEN payload END AS payload
         FROM gateway_assets
         WHERE id = $1 AND account_id = $2 AND project_id = $3
           AND client_ref IS NOT DISTINCT FROM $4 AND retired_at IS NULL AND expires_at > statement_timestamp()",
    )
    .bind(id.as_str()).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
    .bind(with_payload).fetch_optional(exec).await
}

pub struct NewAsset<'a> {
    pub scope: RequestScope<'a>,
    pub id: &'a GatewayAssetId,
    pub content_type: &'a str,
    pub byte_length: i32,
    pub sha256: &'a str,
    pub image_dimensions: Option<(i32, i32)>,
    pub payload: &'a [u8],
}

pub struct SavedAsset {
    pub id: GatewayAssetId,
    pub expires_at: DateTime<Utc>,
    pub retained_at: Option<DateTime<Utc>>,
}

// Serialize decisions about both storage budgets across clients of the same project.
async fn lock_storage(conn: &mut PgConnection, scope: RequestScope<'_>) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('gateway_asset_storage:' || $1 || ':' || $2, 0))")
        .bind(scope.account.as_str()).bind(scope.project.as_str()).execute(conn).await?;
    Ok(())
}

pub async fn save(
    conn: &mut PgConnection, new: NewAsset<'_>,
) -> sqlx::Result<Option<SavedAsset>> {
    let scope = new.scope;
    lock_storage(conn, scope).await?;
    let existing: Option<(String, DateTime<Utc>, Option<DateTime<Utc>>, bool)> = sqlx::query_as(
        "SELECT id, expires_at, retained_at, image_width IS NULL FROM gateway_assets
         WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3
           AND sha256 = $4 AND byte_length = $5 AND content_type = $6
           AND retired_at IS NULL AND expires_at > statement_timestamp() + interval '5 minutes'
         ORDER BY expires_at DESC, id LIMIT 1 FOR SHARE",
    )
    .bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
    .bind(new.sha256).bind(new.byte_length).bind(new.content_type).fetch_optional(&mut *conn).await?;
    if let Some((id, expires_at, retained_at, unknown_dimensions)) = existing {
        let id: GatewayAssetId = id.parse().map_err(|_| sqlx::Error::Protocol("invalid stored asset ID".into()))?;
        if let (true, Some((width, height))) = (unknown_dimensions, new.image_dimensions) {
            sqlx::query("UPDATE gateway_assets SET image_width = $2, image_height = $3 WHERE id = $1")
                .bind(id.as_str()).bind(width).bind(height).execute(&mut *conn).await?;
        }
        return Ok(Some(SavedAsset { id, expires_at, retained_at }));
    }
    let expires_at = sqlx::query_scalar(
        "INSERT INTO gateway_assets (id, account_id, project_id, client_ref, content_type, byte_length, sha256, payload, image_width, image_height, expires_at)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, statement_timestamp() + interval '1 hour'
         FROM gateway_assets WHERE account_id = $2 AND project_id = $3 AND expires_at > statement_timestamp()
           AND retained_at IS NULL
         HAVING count(*) < 32 AND coalesce(sum(byte_length), 0) + $6 <= 134217728
         RETURNING expires_at",
    )
    .bind(new.id.as_str()).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
    .bind(new.content_type).bind(new.byte_length).bind(new.sha256).bind(new.payload)
    .bind(new.image_dimensions.map(|value| value.0)).bind(new.image_dimensions.map(|value| value.1))
    .fetch_optional(conn).await?;
    Ok(expires_at.map(|expires_at| SavedAsset { id: new.id.clone(), expires_at, retained_at: None }))
}

#[derive(sqlx::FromRow)]
pub struct InventoryAsset {
    pub id: GatewayAssetId,
    pub content_type: String,
    pub byte_length: i32,
    pub image_width: Option<i32>,
    pub image_height: Option<i32>,
    pub expires_at: DateTime<Utc>,
    pub retained_at: Option<DateTime<Utc>>,
    pub retired_at: Option<DateTime<Utc>>,
}

pub async fn inventory(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    before: Option<&GatewayAssetId>,
    include_retired: bool,
    retained_only: bool,
    limit: i64,
) -> sqlx::Result<Vec<InventoryAsset>> {
    sqlx::query_as!(
        InventoryAsset,
        r#"SELECT id AS "id: GatewayAssetId", content_type, byte_length, expires_at, retained_at, retired_at, image_width, image_height
           FROM gateway_assets
           WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3
             AND ($4::text IS NULL OR (coalesce(created_at, '-infinity'), id COLLATE "C") < (
                 SELECT coalesce(cursor.created_at, '-infinity'), cursor.id COLLATE "C"
                 FROM gateway_assets cursor
                 WHERE (cursor.account_id, cursor.project_id, cursor.id) = ($1, $2, $4)
                   AND cursor.client_ref IS NOT DISTINCT FROM $3))
             AND ($5 OR retired_at IS NULL)
             AND (NOT $6 OR retained_at IS NOT NULL) AND expires_at > statement_timestamp()
           ORDER BY coalesce(created_at, '-infinity') DESC, id COLLATE "C" DESC LIMIT $7"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref, before.map(GatewayAssetId::as_str), include_retired, retained_only, limit,
    )
    .fetch_all(conn)
    .await
}

pub enum RetainAsset {
    Unavailable,
    StorageFull,
    Retained(Asset),
}

pub async fn retain(
    conn: &mut PgConnection, scope: RequestScope<'_>, id: &GatewayAssetId,
) -> sqlx::Result<RetainAsset> {
    lock_storage(conn, scope).await?;
    let asset: Option<Asset> = sqlx::query_as(
        "SELECT content_type, byte_length, sha256, expires_at, retained_at, image_width, image_height, NULL::bytea AS payload
         FROM gateway_assets
         WHERE id = $1 AND account_id = $2 AND project_id = $3
           AND client_ref IS NOT DISTINCT FROM $4 AND retired_at IS NULL AND expires_at > clock_timestamp()
         FOR UPDATE",
    )
    .bind(id.as_str()).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
    .fetch_optional(&mut *conn).await?;
    let Some(mut asset) = asset else { return Ok(RetainAsset::Unavailable) };
    if asset.retained_at.is_some() {
        return Ok(RetainAsset::Retained(asset));
    }
    let (room,): (bool,) = sqlx::query_as(
        "SELECT count(*) < 16 AND coalesce(sum(byte_length), 0) + $3 <= 67108864
         FROM gateway_assets WHERE account_id = $1 AND project_id = $2
           AND retained_at IS NOT NULL AND expires_at > statement_timestamp()",
    )
    .bind(scope.account.as_str()).bind(scope.project.as_str()).bind(asset.byte_length)
    .fetch_one(&mut *conn).await?;
    if !room {
        return Ok(RetainAsset::StorageFull);
    }
    let retained: Option<(DateTime<Utc>, DateTime<Utc>)> = sqlx::query_as(
        "UPDATE gateway_assets
         SET retained_at = statement_timestamp(), expires_at = statement_timestamp() + interval '720 hours'
         WHERE id = $1 AND expires_at > statement_timestamp()
         RETURNING retained_at, expires_at",
    )
    .bind(id.as_str()).fetch_optional(conn).await?;
    let Some((retained_at, expires_at)) = retained else { return Ok(RetainAsset::Unavailable) };
    asset.retained_at = Some(retained_at);
    asset.expires_at = expires_at;
    Ok(RetainAsset::Retained(asset))
}

pub async fn retire(
    conn: &mut PgConnection, scope: RequestScope<'_>, id: &GatewayAssetId,
) -> sqlx::Result<bool> {
    let result = sqlx::query!(
        "UPDATE gateway_assets
         SET retired_at = coalesce(retired_at, statement_timestamp()),
             expires_at = CASE WHEN retained_at IS NULL THEN expires_at ELSE
                 least(expires_at, coalesce(retired_at, statement_timestamp()) + interval '1 hour') END
         WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3 AND id = $4
           AND expires_at > clock_timestamp()",
        scope.account.as_str(), scope.project.as_str(), scope.client_ref, id.as_str(),
    )
    .execute(conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Lock the distinct uploads in ID order so fresh admission serializes with retirement.
pub async fn lock_active(
    conn: &mut PgConnection, scope: RequestScope<'_>, distinct_uploads: &[String],
) -> sqlx::Result<bool> {
    let active = sqlx::query_scalar!(
        r#"SELECT id FROM gateway_assets
           WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3
             AND id = ANY($4::text[]) AND retired_at IS NULL AND expires_at > clock_timestamp()
           ORDER BY id COLLATE "C" FOR SHARE"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref, distinct_uploads,
    )
    .fetch_all(conn)
    .await?;
    Ok(active.len() == distinct_uploads.len())
}

pub async fn purge_expired(tx: &mut Transaction<'_, Postgres>) -> sqlx::Result<()> {
    sqlx::query(
        "WITH expired AS (
            SELECT id FROM gateway_assets WHERE expires_at <= statement_timestamp()
            ORDER BY expires_at, id LIMIT 128 FOR UPDATE SKIP LOCKED
         )
         DELETE FROM gateway_assets a USING expired WHERE a.id = expired.id",
    )
    .execute(&mut **tx).await?;
    Ok(())
}
