use std::collections::{BTreeMap, BTreeSet};

use db_queries::{gateway_requests::{monthly_budget::ScopeLimits, RequestScope}, gateway_routing_policies};
use ids::{GatewayPrincipalId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};

use super::{
    access::Access,
    capabilities::{OperationKind, OutputOptions},
    catalog::{Catalog, Pricing, Provider},
    chat::provider_routing::{self, ProviderRouting},
    data_handling::DataRequirements,
    quote::{QuoteInput, Workload},
    request_capacity::ActiveRequestLimits,
};
use crate::error::{ApiError, ApiResult};

mod promotion;
pub(super) use promotion::PromotionChange;

pub(crate) const PROVIDER_PREFERENCE_HEADER: &str = "x-tokencraft-preferred-providers";
pub(super) const MAX_TOLERANCE_BPS: u16 = 5000;
pub(super) const MAX_COST_NANOS: i64 = 1_000_000_000_000;
pub(super) const MAX_MONTHLY_BUDGET_NANOS: i64 = 1_000_000_000_000_000;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    defaults: Bounds,
    limits: Bounds,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    output_defaults: BTreeMap<OperationKind, OutputOptions>,
    offer_overrides: BTreeMap<String, OfferLimit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    allowed_providers: Option<BTreeSet<Provider>>,
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub(super) excluded_connections: BTreeSet<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) compute_order: BTreeMap<String, Vec<String>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) connection_projects: BTreeMap<String, Option<BTreeSet<ids::GatewayProjectId>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preferred_providers: Option<Vec<Provider>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    route_ranking: Option<RouteRanking>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_provider_routing: Option<provider_routing::project::ProjectDefault>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_content_rules: Option<Vec<super::outbound_chat_policy::Rule>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_sensitive_info: Option<super::outbound_chat_policy::SensitiveInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_quality: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    advisor_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_usage_accounts: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) monthly_estimated_budget_usd_nanos: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    periodic_estimated_budgets_usd_nanos: Option<PeriodicScopeBudgets>,
    #[serde(skip_serializing_if = "ActiveRequestLimits::is_empty")]
    pub(super) active_request_limits: ActiveRequestLimits,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_requirements: Option<DataRequirements>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) principal_guardrails: BTreeMap<GatewayPrincipalId, super::principal_guardrails::Guardrail>,
    #[serde(skip_serializing_if = "super::project_guardrails::ProjectGuardrails::is_empty")]
    pub(super) project_guardrails: super::project_guardrails::ProjectGuardrails,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PeriodicScopeBudgets {
    #[serde(skip_serializing_if = "Option::is_none")]
    daily: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    weekly: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lifetime: Option<i64>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RouteRanking {
    Price,
    RecentReliability,
    CostPerCompletion,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
struct Bounds {
    max_relative_error_bps: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    video_max_relative_error_bps: Option<u16>,
    max_total_usd_nanos: Option<i64>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct OfferLimit {
    max_relative_error_bps: u16,
}

impl Policy {
    pub(super) fn chat_content(&self) -> super::outbound_chat_policy::Layer<'_> {
        super::outbound_chat_policy::Layer {
            rules: self.chat_content_rules.as_deref().unwrap_or_default(),
            sensitive: self.chat_sensitive_info.as_ref(),
        }
    }

    pub(super) fn scope_budgets(&self) -> ScopeLimits {
        let periodic = self.periodic_estimated_budgets_usd_nanos.unwrap_or_default();
        ScopeLimits {
            monthly: self.monthly_estimated_budget_usd_nanos,
            daily: periodic.daily,
            weekly: periodic.weekly,
            lifetime: periodic.lifetime,
        }
    }

    pub(super) fn keep_managed_fields(&mut self, current: &Self) {
        self.connection_projects.clone_from(&current.connection_projects);
        self.excluded_connections.clone_from(&current.excluded_connections);
        self.compute_order.clone_from(&current.compute_order);
        self.principal_guardrails.clone_from(&current.principal_guardrails);
        self.project_guardrails.clone_from(&current.project_guardrails);
        // Legacy policy editors can replace other fields without clearing newer budget windows.
        match self.periodic_estimated_budgets_usd_nanos {
            None => self.periodic_estimated_budgets_usd_nanos = current.periodic_estimated_budgets_usd_nanos,
            Some(_) if self.scope_budgets().periodic().next().is_none() => {
                self.periodic_estimated_budgets_usd_nanos = None;
            }
            Some(_) => {}
        }
        DataRequirements::retain_privacy_requirements(&mut self.data_requirements, current.data_requirements.as_ref());
        // Older clients replace routing policy without knowing about the content rules.
        match &self.chat_content_rules {
            None => self.chat_content_rules.clone_from(&current.chat_content_rules),
            Some(rules) if rules.is_empty() => self.chat_content_rules = None,
            Some(_) => {}
        }
        match &self.chat_sensitive_info {
            None => self.chat_sensitive_info.clone_from(&current.chat_sensitive_info),
            Some(filters) if filters.is_empty() => self.chat_sensitive_info = None,
            Some(_) => {}
        }
    }

    pub(super) fn validate_layer(&self, project: bool) -> ApiResult<()> {
        if !project && self.chat_provider_routing.is_some() {
            return Err(ApiError::BadRequest("chat_provider_routing is only supported in project policy".into()));
        }
        if self.chat_provider_routing.is_some_and(|setting| setting.sort == provider_routing::Sort::ToolQuality) {
            return Err(ApiError::BadRequest("tool quality sorting requires tools in a compatible request".into()));
        }
        if self.chat_provider_routing.is_some_and(|setting| setting.sort == provider_routing::Sort::EffectiveCost) {
            return Err(ApiError::BadRequest("effective cost sorting is an explicit request option".into()));
        }
        Ok(())
    }

    pub(super) fn validate(&mut self, catalog: &Catalog) -> ApiResult<()> {
        validate_provider_order(self.preferred_providers.as_deref())?;
        super::outbound_chat_policy::Rules::compile([self.chat_content()])?;
        for (&kind, output) in &self.output_defaults {
            if output.seed.is_some() {
                return Err(ApiError::BadRequest("video seed must be supplied on each request".into()));
            }
            output.validate_for(kind)?;
        }
        self.output_defaults.retain(|_, output| !output.is_empty());
        validate_model_floors(self.min_quality, self.min_usage_accounts)?;
        if let Some(data) = &mut self.data_requirements {
            data.normalize().map_err(|message| ApiError::BadRequest(message.into()))?;
            if data.is_omitted() {
                self.data_requirements = None;
            }
        }
        if self
            .monthly_estimated_budget_usd_nanos
            .is_some_and(|limit| !(0..=MAX_MONTHLY_BUDGET_NANOS).contains(&limit))
        {
            return Err(ApiError::BadRequest(
                "monthly estimated budget must be between $0 and $1,000,000".into(),
            ));
        }
        if self.scope_budgets().periodic().any(|(_, limit)| !(0..=MAX_MONTHLY_BUDGET_NANOS).contains(&limit)) {
            return Err(ApiError::BadRequest(
                "daily, weekly and lifetime estimated budgets must be between $0 and $1,000,000".into(),
            ));
        }
        for bound in [&self.defaults, &self.limits] {
            if bound
                .max_relative_error_bps
                .is_some_and(|value| value > MAX_TOLERANCE_BPS)
                || bound.video_max_relative_error_bps.is_some_and(|value| value > MAX_TOLERANCE_BPS)
                || bound
                    .max_total_usd_nanos
                    .is_some_and(|value| !(0..=MAX_COST_NANOS).contains(&value))
            {
                return Err(ApiError::BadRequest(
                    "policy tolerance or cost is out of range".into(),
                ));
            }
        }
        if self.offer_overrides.len() > 32 {
            return Err(ApiError::BadRequest(
                "policy supports up to 32 offer overrides".into(),
            ));
        }
        for (id, limit) in &self.offer_overrides {
            if limit.max_relative_error_bps > MAX_TOLERANCE_BPS
                || !catalog
                    .offers
                    .iter()
                    .any(|offer| {
                        &offer.id == id
                            && matches!(offer.pricing, Pricing::Image { .. } | Pricing::Video { .. })
                    })
            {
                return Err(ApiError::BadRequest(
                    "offer override requires a catalog image or video offer and a valid tolerance".into(),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Default, Serialize)]
pub struct Revision {
    pub revision: i32,
    pub policy: Policy,
}

#[derive(Clone, Default)]
pub(super) struct Policies {
    pub organization: Revision,
    pub project: Revision,
    subject: PolicySubject,
    recorded_subject: PolicySubject,
    chat_provider_sort: Option<provider_routing::project::Decision>,
}

#[derive(Clone, Default)]
pub(super) struct PolicySubject {
    principal: Option<GatewayPrincipalId>,
    credential: Option<GatewayProjectKeyId>,
}

impl PolicySubject {
    pub(super) fn principal(principal: &GatewayPrincipalId) -> Self {
        Self { principal: Some(principal.clone()), credential: None }
    }

    /// Request attribution is written by authenticated admission and remains
    /// available when a key is revoked or replaced before a queued attempt.
    pub(super) fn recorded(actor: Option<&str>, credential: Option<&str>) -> Self {
        Self {
            principal: actor.and_then(|id| id.parse().ok()),
            credential: credential.and_then(|id| id.parse().ok()),
        }
    }
}

impl Policies {
    pub(super) fn outbound_chat_rules(&self) -> ApiResult<Option<super::outbound_chat_policy::Rules<'_>>> {
        super::outbound_chat_policy::Rules::compile([
            self.organization.policy.chat_content(), self.project.policy.chat_content(),
        ]).map_err(|_| ApiError::ServiceUnavailable("outbound chat content policy could not be verified".into()))
    }

    pub(super) fn apply_chat_provider_default(
        &mut self,
        input: &QuoteInput,
        routing: Option<&ProviderRouting>,
        session_affinity: bool,
    ) -> ApiResult<()> {
        self.chat_provider_sort = self.project.policy.chat_provider_routing
            .map(|setting| setting.resolve(input, routing, session_affinity))
            .transpose()?;
        Ok(())
    }

    fn chat_provider_sort_source(&self) -> Option<Source> {
        use provider_routing::project::Source as ChatSortSource;
        match self.chat_provider_sort?.source {
            ChatSortSource::ProjectDefault => Some(Source::ProjectDefault),
            ChatSortSource::ProjectRequirement => Some(Source::ProjectLimit),
            ChatSortSource::RequestPreference => None,
        }
    }

    pub(super) fn connection_projects<'a>(
        &'a self, catalog: &'a Catalog, id: &str,
    ) -> Option<&'a BTreeSet<ids::GatewayProjectId>> {
        match self.organization.policy.connection_projects.get(id) {
            Some(projects) => projects.as_ref(),
            None => catalog.connection_access.get(id).and_then(|access| access.projects.as_ref()),
        }
    }

    pub(super) fn shares_connection(
        &self, catalog: &Catalog, id: &str, scope: RequestScope<'_>,
    ) -> bool {
        catalog.connection_access.get(id).is_none_or(|access| &access.account == scope.account)
            && self.connection_projects(catalog, id).is_none_or(|projects| projects.contains(scope.project))
    }

    pub(super) fn allows_connection(
        &self, catalog: &Catalog, id: &str, scope: RequestScope<'_>,
    ) -> bool {
        self.shares_connection(catalog, id, scope)
            && !self.project.policy.excluded_connections.contains(id)
    }

    pub(super) fn allows_offer(&self, catalog: &Catalog, offer: &super::catalog::Offer, scope: RequestScope<'_>) -> bool {
        self.allows_provider(&offer.provider)
            && self.allows_connection(catalog, &offer.connection_id(), scope)
            && self.allows_principal_offer(offer)
            && self.allows_credential_offer(offer)
    }

    pub(super) fn allows_principal_offer(&self, offer: &super::catalog::Offer) -> bool {
        self.principal_guardrails().all(|guard| guard.allows(offer))
    }

    pub(super) fn allows_principal_model(&self, model: &str) -> bool {
        self.principal_guardrails().all(|guard| guard.allows_model(model))
    }

    pub(super) fn allows_credential_offer(&self, offer: &super::catalog::Offer) -> bool {
        self.credential_guardrails().all(|guard| guard.allows(offer))
    }

    pub(super) fn allows_credential_model(&self, model: &str) -> bool {
        self.credential_guardrails().all(|guard| guard.allows_model(model))
    }

    pub(super) fn credential_data_blocked(&self, handling: Option<&super::data_handling::DataHandling>) -> bool {
        self.credential_guardrails().filter_map(|guard| guard.data_requirements.as_ref())
            .any(|rules| rules.mismatch(handling).is_some())
    }

    pub(super) fn discoverable_offer(&self, catalog: &Catalog, offer: &super::catalog::Offer, scope: RequestScope<'_>) -> bool {
        catalog.inside_cell(offer) && self.allows_offer(catalog, offer, scope) && (self.subject_guardrails().next().is_none()
            || self.data_requirements(None).mismatch(offer.data_handling.as_ref()).is_none())
    }

    fn principal_guardrails(&self) -> impl Iterator<Item = &super::principal_guardrails::Guardrail> {
        let policy = &self.project.policy;
        [self.subject.principal.as_ref(), self.recorded_subject.principal.as_ref()]
            .into_iter().flatten().flat_map(|principal| {
                [policy.principal_guardrails.get(principal), policy.project_guardrails.guardrail(principal)]
                    .into_iter().flatten()
            })
    }

    fn credential_guardrails(&self) -> impl Iterator<Item = &super::principal_guardrails::Guardrail> {
        [self.subject.credential.as_ref(), self.recorded_subject.credential.as_ref()]
            .into_iter().flatten().filter_map(|key| self.project.policy.project_guardrails.key_guardrail(key))
    }

    fn subject_guardrails(&self) -> impl Iterator<Item = &super::principal_guardrails::Guardrail> {
        self.principal_guardrails().chain(self.credential_guardrails())
    }

    pub(super) fn with_recorded_subject(mut self, subject: PolicySubject) -> Self {
        self.recorded_subject = subject;
        self
    }

    pub(super) async fn load_for<'e>(
        exec: impl sqlx::PgExecutor<'e>,
        scope: RequestScope<'_>,
        access: &Access,
    ) -> ApiResult<Self> {
        let mut policies = Self::load(exec, scope).await?;
        policies.subject = PolicySubject {
            principal: access.service_principal().cloned(),
            credential: access.project_credential().cloned(),
        };
        Ok(policies)
    }

    pub fn allows_provider(&self, provider: &Provider) -> bool {
        [&self.organization.policy, &self.project.policy].into_iter().all(|policy| {
            policy.allowed_providers.as_ref().is_none_or(|allowed| allowed.contains(provider))
        }) && self.subject_guardrails().all(|guard| {
            guard.allowed_providers.as_ref().is_none_or(|allowed| allowed.contains(provider))
        })
    }

    pub async fn load<'e>(
        exec: impl sqlx::PgExecutor<'e>,
        scope: RequestScope<'_>,
    ) -> ApiResult<Self> {
        let rows =
            gateway_routing_policies::current(exec, scope.account, Some(scope.project)).await?;
        let mut policies = Self::default();
        for row in rows {
            policies.set_current(row)?;
        }
        Ok(policies)
    }

    pub(super) fn set_current(&mut self, row: gateway_routing_policies::PolicyRow) -> ApiResult<()> {
        let target = if row.project_id.is_some() { &mut self.project } else { &mut self.organization };
        *target = Revision::from_row(row)?;
        Ok(())
    }

    pub(super) fn advisor_enabled(&self) -> bool {
        self.project.policy.advisor_enabled
            .or(self.organization.policy.advisor_enabled)
            .unwrap_or(false)
    }

    pub(super) fn has_revisions(&self) -> bool {
        self.organization.revision != 0 || self.project.revision != 0
    }

    pub(super) fn data_requirements(&self, requested: Option<&DataRequirements>) -> DataRequirements {
        let mut effective = requested.cloned().unwrap_or_default();
        for revision in [&self.organization, &self.project] {
            if let Some(requirements) = &revision.policy.data_requirements {
                effective.intersect(requirements);
            }
        }
        for requirements in self.subject_guardrails().filter_map(|guard| guard.data_requirements.as_ref()) {
            effective.intersect(requirements);
        }
        effective
    }

    pub(super) fn output_options(&self, kind: OperationKind, requested: &OutputOptions) -> OutputOptions {
        let mut effective = requested.clone();
        for revision in [&self.project, &self.organization] {
            if let Some(defaults) = revision.policy.output_defaults.get(&kind) {
                effective.inherit(defaults);
            }
        }
        effective
    }

    pub(super) fn data_requirements_in_cell(&self, catalog: &Catalog, requested: Option<&DataRequirements>) -> DataRequirements {
        let mut effective = self.data_requirements(requested);
        if let Some(regions) = &catalog.cell_processing_regions {
            effective.intersect_regions(regions);
        }
        effective
    }

    pub fn resolution(&self, catalog: &Catalog, input: &QuoteInput) -> Option<Resolution> {
        if !input.selects_model() && !self.has_revisions() && input.preferred_providers.is_none()
            && input.data_requirements.is_none() && catalog.cell_processing_regions.is_none()
        {
            return None;
        }
        let data_requirements = self.data_requirements_in_cell(catalog, input.data_requirements.as_ref());
        Some(Resolution {
            data_requirements: (!data_requirements.is_empty()).then_some(data_requirements),
            cell_processing_regions: catalog.cell_processing_regions.clone(),
            organization_revision: self.organization.revision,
            project_revision: self.project.revision,
            principal_guardrail: self.principal_guardrails().next().is_some(),
            credential_guardrail: self.credential_guardrails().next().is_some(),
            provider_limits: self.provider_limits(),
            provider_preference: self.provider_preference(input),
            route_ranking: self.route_ranking(input),
            chat_provider_sort: self.chat_provider_sort,
            min_quality: self.model_floor(input, input.min_quality, |policy| policy.min_quality),
            min_usage_accounts: self.model_floor(input, input.min_usage_accounts, |policy| policy.min_usage_accounts),
            cost_cap: self.resolve_field(input.max_total_usd_nanos, None, |bounds| {
                bounds.max_total_usd_nanos
            }),
            aspect_ratio_tolerance: match &input.workload {
                Workload::Image {
                    max_relative_error_bps,
                    ..
                } => Some(
                    self.resolve_field(*max_relative_error_bps, Some(0), |bounds| {
                        bounds.max_relative_error_bps
                    })
                    .unwrap_or(Setting::new(0, Source::ModelDefault)),
                ),
                Workload::Video { max_relative_error_bps, .. }
                    if max_relative_error_bps.is_some()
                        || self.project.policy.defaults.video_max_relative_error_bps.is_some()
                        || self.organization.policy.defaults.video_max_relative_error_bps.is_some() =>
                {
                    self.resolve_field(*max_relative_error_bps, Some(0), |bounds| {
                        bounds.video_max_relative_error_bps
                    })
                }
                _ => None,
            },
        })
    }

    fn model_floor<T: Copy>(
        &self,
        input: &QuoteInput,
        requested: Option<T>,
        field: impl Fn(&Policy) -> Option<T>,
    ) -> Option<Setting<T>> {
        if !input.selects_model() {
            return None;
        }
        [
            (requested, Source::Request),
            (field(&self.project.policy), Source::ProjectDefault),
            (field(&self.organization.policy), Source::OrganizationDefault),
        ]
        .into_iter()
        .find_map(|(value, source)| value.map(|value| Setting::new(value, source)))
    }

    fn provider_preference(&self, input: &QuoteInput) -> Option<Setting<Vec<Provider>>> {
        if let Some(source) = self.chat_provider_sort_source() {
            return Some(Setting::new(Vec::new(), source));
        }
        [
            (input.preferred_providers.as_ref(), Source::Request),
            (self.project.policy.preferred_providers.as_ref(), Source::ProjectDefault),
            (self.organization.policy.preferred_providers.as_ref(), Source::OrganizationDefault),
        ].into_iter().find_map(|(order, source)| order.map(|order| Setting::new(order.clone(), source)))
    }

    fn route_ranking(&self, input: &QuoteInput) -> Option<Setting<RouteRanking>> {
        if let Some(source) = self.chat_provider_sort_source() {
            // Start with price. Observed performance can reorder the eligible group below this baseline.
            return Some(Setting::new(RouteRanking::Price, source));
        }
        let configured = self.project.policy.route_ranking
            .map(|value| Setting::new(value, Source::ProjectDefault))
            .or_else(|| self.organization.policy.route_ranking
                .map(|value| Setting::new(value, Source::OrganizationDefault)))?;
        if input.preferred_providers.as_ref().is_some_and(Vec::is_empty) {
            return Some(Setting::new(RouteRanking::Price, Source::Request));
        }
        Some(configured)
    }

    fn provider_limits(&self) -> Option<ProviderLimits> {
        let organization = self.organization.policy.allowed_providers.is_some()
            || !self.organization.policy.connection_projects.is_empty();
        let project = self.project.policy.allowed_providers.is_some()
            || !self.project.policy.excluded_connections.is_empty();
        (organization || project).then_some(ProviderLimits { organization, project })
    }

    fn resolve_field<T: Copy + Ord>(
        &self,
        request: Option<T>,
        baseline: Option<T>,
        field: impl Fn(&Bounds) -> Option<T>,
    ) -> Option<Setting<T>> {
        let organization = &self.organization.policy;
        let project = &self.project.policy;
        let mut setting = request
            .map(|value| Setting::new(value, Source::Request))
            .or_else(|| {
                field(&project.defaults).map(|value| Setting::new(value, Source::ProjectDefault))
            })
            .or_else(|| {
                field(&organization.defaults)
                    .map(|value| Setting::new(value, Source::OrganizationDefault))
            })
            .or_else(|| baseline.map(|value| Setting::new(value, Source::ModelDefault)));
        tighten(
            &mut setting,
            field(&organization.limits),
            Source::OrganizationLimit,
        );
        tighten(&mut setting, field(&project.limits), Source::ProjectLimit);
        setting
    }

    pub fn for_offer(&self, id: &str, base: Option<Setting<u16>>) -> Option<Setting<u16>> {
        let mut setting = base;
        if setting.is_some() {
            tighten(
                &mut setting,
                self.organization
                    .policy
                    .offer_overrides
                    .get(id)
                    .map(|item| item.max_relative_error_bps),
                Source::OrganizationOffer,
            );
            tighten(
                &mut setting,
                self.project
                    .policy
                    .offer_overrides
                    .get(id)
                    .map(|item| item.max_relative_error_bps),
                Source::ProjectOffer,
            );
        }
        setting
    }
}

impl Revision {
    pub(super) fn from_row(row: gateway_routing_policies::PolicyRow) -> ApiResult<Self> {
        let policy: Policy = serde_json::from_value(row.policy)
            .map_err(|_| ApiError::Internal("stored routing policy is invalid".into()))?;
        if !policy.project_guardrails.is_consistent() {
            return Err(ApiError::Internal("stored project guardrail assignments are invalid".into()));
        }
        Ok(Self {
            revision: row.revision,
            policy,
        })
    }

    pub(super) fn next(&self, policy: Policy) -> ApiResult<Self> {
        Ok(Self {
            revision: self.revision.checked_add(1).ok_or_else(|| {
                ApiError::Conflict("routing policy has reached its revision limit".into())
            })?,
            policy,
        })
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Request,
    ModelDefault,
    OrganizationDefault,
    ProjectDefault,
    OrganizationLimit,
    ProjectLimit,
    OrganizationOffer,
    ProjectOffer,
}

impl Source {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Request => "Request",
            Self::ModelDefault => "Model default",
            Self::OrganizationDefault => "Organization default",
            Self::ProjectDefault => "Project default",
            Self::OrganizationLimit => "Organization limit",
            Self::ProjectLimit => "Project limit",
            Self::OrganizationOffer => "Organization offer limit",
            Self::ProjectOffer => "Project offer limit",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub struct Setting<T> {
    pub value: T,
    pub source: Source,
}

impl<T> Setting<T> {
    fn new(value: T, source: Source) -> Self {
        Self { value, source }
    }
}

fn tighten<T: Copy + Ord>(setting: &mut Option<Setting<T>>, limit: Option<T>, source: Source) {
    if let Some(value) = limit.filter(|limit| setting.is_none_or(|current| *limit < current.value))
    {
        *setting = Some(Setting::new(value, source));
    }
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub struct Resolution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_requirements: Option<DataRequirements>,
    /// Operator-configured region boundary before intersecting request and scope requirements.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cell_processing_regions: Option<Vec<String>>,
    pub organization_revision: i32,
    pub project_revision: i32,
    /// Whether the service principal applied an additional routing guardrail.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub principal_guardrail: bool,
    /// Whether an exact project credential contributed a named routing guardrail.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub credential_guardrail: bool,
    #[schema(inline)]
    pub cost_cap: Option<Setting<i64>>,
    #[schema(inline)]
    pub aspect_ratio_tolerance: Option<Setting<u16>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_limits: Option<ProviderLimits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(inline)]
    pub provider_preference: Option<Setting<Vec<Provider>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(inline)]
    pub route_ranking: Option<Setting<RouteRanking>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) chat_provider_sort: Option<provider_routing::project::Decision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(inline)]
    pub min_quality: Option<Setting<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(inline)]
    pub min_usage_accounts: Option<Setting<u32>>,
}

pub(super) fn validate_model_floors(quality: Option<u8>, usage: Option<u32>) -> ApiResult<()> {
    if quality.is_some_and(|value| !(1..=10).contains(&value)) {
        return Err(ApiError::BadRequest("min_quality must be an integer from 1 to 10".into()));
    }
    if usage.is_some_and(|value| !(5..=10_000).contains(&value)) {
        return Err(ApiError::BadRequest("min_usage_accounts must be an integer from 5 to 10000".into()));
    }
    Ok(())
}

pub(super) fn validate_provider_order(order: Option<&[Provider]>) -> ApiResult<()> {
    if order.is_some_and(|order| order.iter().enumerate().any(|(index, provider)| order[..index].contains(provider))) {
        return Err(ApiError::BadRequest("preferred_providers must contain unique providers".into()));
    }
    Ok(())
}

pub(super) fn parse_provider_order(value: &str) -> ApiResult<Vec<Provider>> {
    if value.trim() == "cheapest" {
        return Ok(Vec::new());
    }
    let order = value.split(',').map(|part| part.trim().parse()).collect::<Result<Vec<_>, _>>()
        .map_err(|error: &'static str| ApiError::BadRequest(error.into()))?;
    validate_provider_order(Some(&order))?;
    Ok(order)
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub struct ProviderLimits {
    pub organization: bool,
    pub project: bool,
}

#[cfg(test)]
mod advisor_tests {
    use super::*;

    #[test]
    fn advisor_is_opt_in_and_project_can_override_the_account() {
        let mut policies = Policies::default();
        assert!(!policies.advisor_enabled());
        policies.organization.policy = serde_json::from_str(r#"{"advisor_enabled":true}"#).unwrap();
        assert!(policies.advisor_enabled());
        policies.project.policy = serde_json::from_str(r#"{"advisor_enabled":false}"#).unwrap();
        assert!(!policies.advisor_enabled());
    }

    #[test]
    fn output_policy_inherits_each_option_from_the_nearest_scope() {
        use super::super::capabilities::{Dimensions, OutputFormat, OutputQuality};
        let mut policies = Policies::default();
        policies.organization.policy = serde_json::from_str(r#"{
            "output_defaults":{"image_to_video":{"format":"mp4","style":"anime","quality":"high"}}
        }"#).unwrap();
        policies.project.policy = serde_json::from_str(r#"{
            "output_defaults":{"image_to_video":{"style":"clay","dimensions":{"width":1280,"height":720}}}
        }"#).unwrap();
        let output = policies.output_options(OperationKind::ImageToVideo, &OutputOptions {
            style: Some("comic".into()), ..Default::default()
        });
        assert_eq!(output, OutputOptions {
            format: Some(OutputFormat::Mp4), style: Some("comic".into()), quality: Some(OutputQuality::High),
            dimensions: Some(Dimensions { width: 1280, height: 720 }), ..Default::default()
        });
        assert!(policies.output_options(OperationKind::TextToVideo, &OutputOptions::default()).is_empty());
    }
}
