use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId};
use serde::Serialize;
use sqlx::{PgConnection, PgExecutor};

use super::{budget_alerts, client_budgets::ClientBudget, RequestScope};
use crate::gateway_projects::principal_budget::BudgetPeriod;

#[derive(Serialize)]
pub struct MonthlyBudget {
    pub reserved_usd_nanos: String,
    pub limit_usd_nanos: Option<i64>,
    pub resets_at: DateTime<Utc>,
    #[serde(skip)]
    pub within_limit: bool,
}

#[derive(Clone, Copy, Default)]
pub struct ScopeLimits {
    pub monthly: Option<i64>,
    pub daily: Option<i64>,
    pub weekly: Option<i64>,
    pub lifetime: Option<i64>,
}

impl ScopeLimits {
    pub fn is_configured(self) -> bool {
        self.monthly.is_some() || self.periodic().next().is_some()
    }

    pub fn periodic(self) -> impl Iterator<Item = (BudgetPeriod, i64)> {
        [
            (BudgetPeriod::Daily, self.daily),
            (BudgetPeriod::Weekly, self.weekly),
            (BudgetPeriod::Lifetime, self.lifetime),
        ].into_iter().filter_map(|(period, cap)| cap.map(|cap| (period, cap)))
    }
}

pub struct PeriodUsage {
    pub reserved_usd_nanos: String,
    pub resets_at: Option<DateTime<Utc>>,
    within_limit: bool,
}

pub enum BudgetCheck {
    WithinLimit,
    MonthlyExceeded,
    ScopeExceeded,
    ClientExceeded,
    PrincipalExceeded,
}

// Each admission sees its own request and any commits from earlier lock holders.
pub async fn within_limits(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    organization: ScopeLimits,
    project: ScopeLimits,
    clients: &BTreeMap<&str, ClientBudget>,
    principal: Option<(&GatewayPrincipalId, i64, BudgetPeriod)>,
    month_start: Option<DateTime<Utc>>,
) -> sqlx::Result<BudgetCheck> {
    // Policy read locks keep configured limits stable. With no shared cap, take every
    // applicable client lock in the same order, including the workflow application's lock.
    if organization.is_configured() {
        lock(conn, scope.account.as_str()).await?;
    } else if project.is_configured() {
        lock(conn, scope.project.as_str()).await?;
    } else {
        for reference in clients.keys() {
            lock(conn, &format!("{}:{reference}", scope.project)).await?;
        }
        if let Some((principal, _, _)) = principal {
            lock(conn, &format!("principal:{principal}")).await?;
        }
    }
    let scopes = [(None, "organization", organization), (Some(scope.project), "project", project)];
    let aggregate = scopes.map(|(target, layer, limits)| (target, None, layer, limits.monthly));
    let client = clients.iter().map(|(&reference, budget)| (Some(scope.project), Some(reference), "client", budget.limit_usd_nanos));
    for (target, reference, layer, cap) in aggregate.into_iter().chain(client) {
        let Some(cap) = cap else { continue };
        let usage = usage_in_month(&mut *conn, scope.account, target, BudgetAttribution::Client(reference), Some(cap), month_start).await?;
        if !usage.within_limit {
            return Ok(BudgetCheck::MonthlyExceeded);
        }
        budget_alerts::record(conn, budget_alerts::Subject {
            account: scope.account, project: target, scope: layer, reference, period: BudgetPeriod::Monthly,
        }, Some(usage.resets_at), cap, &usage.reserved_usd_nanos).await?;
    }
    for (target, layer, limits) in scopes {
        for (period, cap) in limits.periodic() {
            let usage = scope_usage(&mut *conn, scope.account, target, cap, period).await?;
            if !usage.within_limit {
                return Ok(BudgetCheck::ScopeExceeded);
            }
            budget_alerts::record(conn, budget_alerts::Subject {
                account: scope.account, project: target, scope: layer, reference: None, period,
            }, usage.resets_at, cap, &usage.reserved_usd_nanos).await?;
        }
    }
    for (&reference, budget) in clients {
        for (period, cap) in budget.periodic_limits() {
            let usage = client_usage(&mut *conn, scope.account, scope.project, reference, cap, period).await?;
            if !usage.within_limit {
                return Ok(BudgetCheck::ClientExceeded);
            }
            budget_alerts::record(conn, budget_alerts::Subject {
                account: scope.account, project: Some(scope.project), scope: "client", reference: Some(reference), period,
            }, usage.resets_at, cap, &usage.reserved_usd_nanos).await?;
        }
    }
    if let Some((principal, cap, period)) = principal {
        let usage = principal_usage(&mut *conn, scope.account, scope.project, principal, Some(cap), period, month_start).await?;
        if !usage.within_limit {
            return Ok(if period == BudgetPeriod::Monthly {
                BudgetCheck::MonthlyExceeded
            } else {
                BudgetCheck::PrincipalExceeded
            });
        }
        budget_alerts::record(conn, budget_alerts::Subject {
            account: scope.account, project: Some(scope.project), scope: "principal",
            reference: Some(principal.as_str()), period,
        }, usage.resets_at, cap, &usage.reserved_usd_nanos).await?;
    }
    Ok(BudgetCheck::WithinLimit)
}

async fn lock(conn: &mut PgConnection, key: &str) -> sqlx::Result<()> {
    sqlx::query!(
        "SELECT pg_advisory_xact_lock(hashtextextended('gateway_monthly_budget:' || $1, 0))",
        key,
    )
    .execute(conn)
    .await
    .map(|_| ())
}

pub async fn usage<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
    client_ref: Option<&str>,
    limit: Option<i64>,
) -> sqlx::Result<MonthlyBudget> {
    usage_in_month(exec, account, project, BudgetAttribution::Client(client_ref), limit, None).await
}

/// Short and lifetime windows use child admission time and hold outstanding
/// workflow reservations across UTC resets until consumed or released.
pub async fn scope_usage<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
    limit: i64,
    period: BudgetPeriod,
) -> sqlx::Result<PeriodUsage> {
    if period == BudgetPeriod::Monthly {
        let usage = usage(exec, account, project, None, Some(limit)).await?;
        return Ok(PeriodUsage {
            reserved_usd_nanos: usage.reserved_usd_nanos,
            resets_at: Some(usage.resets_at),
            within_limit: usage.within_limit,
        });
    }
    macro_rules! select_usage {
        ($scope:literal) => {
            sqlx::query_as!(
                PeriodUsage,
                r#"WITH calendar AS (
                    SELECT date_trunc($4::text, now(), 'UTC') AS starts_at
                ), period AS NOT MATERIALIZED (
                    SELECT starts_at, (
                        (starts_at AT TIME ZONE 'UTC') + CASE $4
                            WHEN 'day' THEN interval '1 day' ELSE interval '1 week'
                        END
                    ) AT TIME ZONE 'UTC' AS resets_at FROM calendar
                ), totals AS (
                    SELECT coalesce(sum(greatest(r.budget_reserved_usd_nanos, r.estimated_usd_nanos)), 0) AS amount
                    FROM gateway_requests r CROSS JOIN period p
                    WHERE r.account_id = $1 AND "# + $scope + r#"
                      AND r.created_at >= coalesce(p.starts_at, '-infinity'::timestamptz)
                      AND r.created_at < coalesce(p.resets_at, 'infinity'::timestamptz)
                      AND (r.canceled_at IS NULL OR r.billable_dispatch_at IS NOT NULL
                           OR r.connector_submit_started_at IS NOT NULL
                           OR (r.dispatched_at IS NOT NULL AND (r.adapter = 'mock'
                               OR r.guarded_dispatch_at IS DISTINCT FROM r.dispatched_at)))
                    UNION ALL
                    SELECT coalesce(sum(r.budget_remaining_usd_nanos), 0)
                    FROM workflow_runs r
                    WHERE r.account_id = $1 AND "# + $scope + r#"
                      AND r.budget_remaining_usd_nanos > 0
                      AND r.status IN ('queued', 'running', 'reconciling')
                ), usage AS (
                    SELECT sum(amount) AS total FROM totals
                )
                SELECT total::text AS "reserved_usd_nanos!", resets_at AS "resets_at?",
                       (total <= $3::bigint) AS "within_limit!"
                FROM usage CROSS JOIN period"#,
                account.as_str(),
                project.map(GatewayProjectId::as_str),
                limit,
                period.calendar_unit(),
            ).fetch_one(exec).await
        };
    }
    if project.is_some() {
        select_usage!("r.project_id = $2")
    } else {
        select_usage!("$2::text IS NULL")
    }
}

pub async fn principal_usage<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: &GatewayProjectId,
    principal: &GatewayPrincipalId,
    limit: Option<i64>,
    period: BudgetPeriod,
    month_start: Option<DateTime<Utc>>,
) -> sqlx::Result<PeriodUsage> {
    if period == BudgetPeriod::Monthly {
        let usage = usage_in_month(exec, account, Some(project), BudgetAttribution::Principal(principal), limit, month_start).await?;
        return Ok(PeriodUsage {
            reserved_usd_nanos: usage.reserved_usd_nanos,
            resets_at: Some(usage.resets_at),
            within_limit: usage.within_limit,
        });
    }
    // Match the monthly query's cancellation rules. The principal index covers the same
    // account, project, actor and creation clock for calendar windows and lifetime totals.
    sqlx::query_as!(
        PeriodUsage,
        r#"WITH calendar AS (
            SELECT date_trunc($5::text, now(), 'UTC') AS starts_at
        ), period AS NOT MATERIALIZED (
            SELECT starts_at, (
                (starts_at AT TIME ZONE 'UTC') + CASE $5 WHEN 'day' THEN interval '1 day' ELSE interval '1 week' END
            ) AT TIME ZONE 'UTC' AS resets_at FROM calendar
        ), amounts AS (
            SELECT coalesce(sum(greatest(r.budget_reserved_usd_nanos, r.estimated_usd_nanos)), 0) AS total
            FROM gateway_requests r CROSS JOIN period p
            WHERE r.account_id = $1 AND r.project_id = $2 AND r.actor_id = $3 AND left(r.actor_id, 4) = 'svc_'
              AND r.created_at >= coalesce(p.starts_at, '-infinity'::timestamptz)
              AND r.created_at < coalesce(p.resets_at, 'infinity'::timestamptz)
              AND (r.canceled_at IS NULL OR r.billable_dispatch_at IS NOT NULL
                   OR r.connector_submit_started_at IS NOT NULL
                   OR (r.dispatched_at IS NOT NULL AND (r.adapter = 'mock'
                       OR r.guarded_dispatch_at IS DISTINCT FROM r.dispatched_at)))
        )
        SELECT total::text AS "reserved_usd_nanos!", resets_at AS "resets_at?",
               ($4::bigint IS NULL OR total <= $4::bigint) AS "within_limit!"
        FROM amounts CROSS JOIN period"#,
        account.as_str(),
        project.as_str(),
        principal.as_str(),
        limit,
        period.calendar_unit(),
    )
    .fetch_one(exec)
    .await
}

pub async fn client_usage<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: &GatewayProjectId,
    reference: &str,
    limit: i64,
    period: BudgetPeriod,
) -> sqlx::Result<PeriodUsage> {
    // Short windows count children at their admission time. Count outstanding workflow
    // reserves across a boundary until the same transaction transfers them to a child.
    sqlx::query_as!(
        PeriodUsage,
        r#"WITH calendar AS (
            SELECT date_trunc($5::text, now(), 'UTC') AS starts_at
        ), period AS NOT MATERIALIZED (
            SELECT starts_at, (
                (starts_at AT TIME ZONE 'UTC') + CASE $5
                    WHEN 'day' THEN interval '1 day' WHEN 'week' THEN interval '1 week' ELSE interval '1 month'
                END
            ) AT TIME ZONE 'UTC' AS resets_at FROM calendar
        ), request_amounts AS NOT MATERIALIZED (
            SELECT r.client_ref, r.workflow_app_id, r.created_at,
                   greatest(r.budget_reserved_usd_nanos, r.estimated_usd_nanos) AS amount
            FROM gateway_requests r
            WHERE r.account_id = $1 AND r.project_id = $2
              AND (r.canceled_at IS NULL OR r.billable_dispatch_at IS NOT NULL
                   OR r.connector_submit_started_at IS NOT NULL
                   OR (r.dispatched_at IS NOT NULL AND (r.adapter = 'mock'
                       OR r.guarded_dispatch_at IS DISTINCT FROM r.dispatched_at)))
        ), reservations AS (
            SELECT r.amount FROM request_amounts r CROSS JOIN period p
            WHERE r.client_ref = $3 AND r.created_at >= coalesce(p.starts_at, '-infinity'::timestamptz)
              AND r.created_at < coalesce(p.resets_at, 'infinity'::timestamptz)
            UNION ALL
            SELECT r.amount FROM request_amounts r CROSS JOIN period p
            WHERE r.workflow_app_id = $3 AND r.client_ref IS DISTINCT FROM $3
              AND r.created_at >= coalesce(p.starts_at, '-infinity'::timestamptz)
              AND r.created_at < coalesce(p.resets_at, 'infinity'::timestamptz)
            UNION ALL
            SELECT r.budget_remaining_usd_nanos FROM workflow_runs r
            WHERE r.account_id = $1 AND r.project_id = $2 AND r.budget_remaining_usd_nanos > 0
              AND r.status IN ('queued', 'running', 'reconciling')
              AND (r.client_ref = $3 OR (r.version IS NOT NULL AND r.actor_id = $3))
        ), usage AS (
            SELECT coalesce(sum(amount), 0) AS total FROM reservations
        )
        SELECT total::text AS "reserved_usd_nanos!", resets_at AS "resets_at?",
               (total <= $4::bigint) AS "within_limit!"
        FROM usage CROSS JOIN period"#,
        account.as_str(), project.as_str(), reference, limit, period.calendar_unit(),
    )
    .fetch_one(exec)
    .await
}

enum BudgetAttribution<'a> {
    Client(Option<&'a str>),
    Principal(&'a GatewayPrincipalId),
}

async fn usage_in_month<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
    attribution: BudgetAttribution<'_>,
    limit: Option<i64>,
    month_start: Option<DateTime<Utc>>,
) -> sqlx::Result<MonthlyBudget> {
    // Keep UTC month bounds in the index conditions of generic prepared plans.
    // Requests with a workflow budget use its original month instead of their creation date.
    // A canceled guarded claim releases its estimate when no send was authorized.
    // Preserve accounting for dispatched mock and legacy requests and for authorized calls.
    macro_rules! select_usage {
        ($project:literal, $actor_scope:literal, $reference:expr, $request_attribution:literal,
         $workflow_app:literal, $workflow_attribution:literal) => {
            sqlx::query_as!(
                MonthlyBudget,
                r#"WITH calendar AS (
             SELECT coalesce($5::timestamptz, date_trunc('month', now(), 'UTC')) AS start
           ), period AS NOT MATERIALIZED (
             SELECT start, ((start AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS next_month
             FROM calendar
           ), request_amounts AS NOT MATERIALIZED (
             SELECT r.created_at, r.workflow_budget_month_start, r.client_ref, r.workflow_app_id,
                    GREATEST(r.budget_reserved_usd_nanos, r.estimated_usd_nanos) AS amount
             FROM gateway_requests r
             WHERE r.account_id = $1 AND "# + $project + " AND " + $actor_scope + r#"
               AND (r.canceled_at IS NULL OR r.billable_dispatch_at IS NOT NULL
                    OR r.connector_submit_started_at IS NOT NULL
                    OR (r.dispatched_at IS NOT NULL AND (r.adapter = 'mock'
                        OR r.guarded_dispatch_at IS DISTINCT FROM r.dispatched_at)))
           ), request_reservations AS (
             SELECT r.amount FROM request_amounts r CROSS JOIN period p
             WHERE r.workflow_budget_month_start IS NULL AND r.created_at >= p.start AND r.created_at < p.next_month
               AND "# + $request_attribution + r#"
             UNION ALL
             SELECT r.amount FROM request_amounts r CROSS JOIN period p
             WHERE r.workflow_budget_month_start = p.start AND "# + $request_attribution + r#"
             UNION ALL
             SELECT r.amount FROM request_amounts r CROSS JOIN period p
             WHERE r.workflow_budget_month_start IS NULL AND r.created_at >= p.start AND r.created_at < p.next_month
               AND "# + $workflow_app + r#"
             UNION ALL
             SELECT r.amount FROM request_amounts r CROSS JOIN period p
             WHERE r.workflow_budget_month_start = p.start
               AND "# + $workflow_app + r#"
           ), amounts AS (
             SELECT COALESCE(SUM(r.amount), 0) AS total
             FROM request_reservations r
             UNION ALL
             SELECT coalesce(sum(r.budget_remaining_usd_nanos), 0)
             FROM workflow_runs r CROSS JOIN period p
             WHERE r.account_id = $1 AND "# + $project + r#"
               AND r.budget_month_start = p.start AND r.budget_remaining_usd_nanos > 0
               AND r.status IN ('queued', 'running', 'reconciling')
               AND "# + $workflow_attribution + r#"
           ), usage AS (
             SELECT sum(total) AS total FROM amounts
           )
           SELECT total::text AS "reserved_usd_nanos!",
                  $3::bigint AS "limit_usd_nanos?",
                  next_month AS "resets_at!",
                  ($3::bigint IS NULL OR total <= $3::bigint) AS "within_limit!"
           FROM usage CROSS JOIN period"#,
                account.as_str(),
                project.map(GatewayProjectId::as_str),
                limit,
                $reference,
                month_start,
            )
            .fetch_one(exec)
            .await
        };
    }

    macro_rules! client_usage {
        ($project:literal, $reference:expr, $request:literal, $workflow:literal) => {
            select_usage!(
                $project, "TRUE", $reference, $request,
                "$4::text IS NOT NULL AND r.workflow_app_id = $4 AND r.client_ref IS DISTINCT FROM $4", $workflow
            )
        };
    }
    match (project, attribution) {
        (Some(_), BudgetAttribution::Client(reference @ Some(_))) => client_usage!(
            "r.project_id = $2",
            reference,
            "r.client_ref = $4",
            "(r.client_ref = $4 OR (r.version IS NOT NULL AND r.actor_id = $4))"
        ),
        (Some(_), BudgetAttribution::Client(reference @ None)) => {
            client_usage!("r.project_id = $2", reference, "$4::text IS NULL", "$4::text IS NULL")
        }
        (None, BudgetAttribution::Client(reference @ Some(_))) => client_usage!(
            "$2::text IS NULL",
            reference,
            "r.client_ref = $4",
            "(r.client_ref = $4 OR (r.version IS NOT NULL AND r.actor_id = $4))"
        ),
        (None, BudgetAttribution::Client(reference @ None)) => {
            client_usage!("$2::text IS NULL", reference, "$4::text IS NULL", "$4::text IS NULL")
        }
        (_, BudgetAttribution::Principal(principal)) => select_usage!(
            "r.project_id = $2", "left(r.actor_id, 4) = 'svc_' AND r.actor_id = $4", principal.as_str(),
            "TRUE", "FALSE", "FALSE"
        ),
    }
}
