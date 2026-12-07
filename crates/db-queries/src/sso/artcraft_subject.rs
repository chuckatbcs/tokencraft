use ids::UserId;
use sqlx::{PgExecutor, Result};

pub async fn artcraft_subject<'e>(
    executor: impl PgExecutor<'e>,
    user: &UserId,
) -> Result<Option<String>> {
    sqlx::query_scalar(
        "SELECT provider_user_id FROM public.user_sso_connections
         WHERE user_id=$1 AND provider='artcraft'",
    )
    .bind(user.as_str())
    .fetch_optional(executor)
    .await
}
