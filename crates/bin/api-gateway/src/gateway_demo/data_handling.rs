use chrono::{Datelike, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

const MAX_REGIONS: usize = 16;
const MAX_ASSURANCE_DAYS: i64 = 366;

/// Operator declaration for the full upstream path, including a downstream aggregator.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DataHandling {
    /// Every region in which this offer may process request content.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub processing_regions: Option<Vec<String>>,
    /// Upper bound on upstream storage of the request inputs and outputs, in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retention_seconds: Option<u32>,
    /// Operator-reviewed reason a positive retention window can be used.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retention_purpose: Option<RetentionPurpose>,
    /// Operator-reviewed use of upstream request inputs or outputs for model training.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub training_use: Option<TrainingUse>,
    /// Dated operator review of selected declarations for this exact upstream offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assurance: Option<ProviderAssurance>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ProviderAssurance {
    /// UTC date the review was completed.
    pub reviewed_on: NaiveDate,
    /// The first UTC date on which the review is no longer current.
    pub expires_on: NaiveDate,
    #[schema(min_items = 1, max_items = 3)]
    pub reviewed_fields: Vec<ReviewedDataField>,
    /// Operator-provided evidence reference. The gateway does not retrieve it.
    #[schema(max_length = 512)]
    pub evidence_url: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub withdrawn: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReviewedDataField { ProcessingRegions, Retention, Training }

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssuranceStatus { Missing, Current, Expired, Withdrawn }

impl AssuranceStatus {
    pub(super) fn at(data: Option<&DataHandling>, date: NaiveDate) -> Self {
        let Some(review) = data.and_then(|data| data.assurance.as_ref()) else { return Self::Missing; };
        if review.withdrawn { Self::Withdrawn }
        else if date >= review.expires_on || date < review.reviewed_on { Self::Expired }
        else { Self::Current }
    }
}

impl ProviderAssurance {
    fn normalize(&mut self, declared: &[Option<ReviewedDataField>], date: NaiveDate) -> Result<(), &'static str> {
        if self.reviewed_on.year() < 1 || self.reviewed_on > date
            || !(1..=MAX_ASSURANCE_DAYS).contains(&self.expires_on.signed_duration_since(self.reviewed_on).num_days())
        {
            return Err("assurance requires a past or present UTC review and an expiry within 366 days of review");
        }
        if self.reviewed_fields.is_empty() || self.reviewed_fields.len() > 3
            || !self.reviewed_fields.iter().all(|field| declared.contains(&Some(*field)))
        {
            return Err("assurance must cover one to three fields declared on this offer");
        }
        self.reviewed_fields.sort_unstable();
        if self.reviewed_fields.windows(2).any(|pair| pair[0] == pair[1]) {
            return Err("assurance reviewed_fields must be unique");
        }
        if !valid_evidence_url(&self.evidence_url) {
            return Err("assurance evidence_url must be a bounded HTTPS DNS URL without credentials, port, query, or fragment");
        }
        Ok(())
    }
}

fn valid_evidence_url(raw: &str) -> bool {
    let Some(authority) = raw.strip_prefix("https://").and_then(|rest| rest.split('/').next()) else { return false; };
    if raw.len() > 512 || raw.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(raw) else { return false; };
    url.domain().is_some_and(|domain| {
        if !domain.eq_ignore_ascii_case(authority) { return false; }
        let domain = domain.trim_end_matches('.');
        domain.contains('.') && ![".localhost", ".local", ".internal"].iter().any(|suffix| domain.ends_with(suffix))
            && domain.split('.').all(|label| (1..=63).contains(&label.len())
                && label.as_bytes()[0].is_ascii_alphanumeric()
                && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
    }) && url.port().is_none() && url.username().is_empty() && url.password().is_none()
        && url.query().is_none() && url.fragment().is_none()
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TrainingUse {
    Allowed,
    NotAllowed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RetentionPurpose {
    AbusePreventionOnly,
    GeneralPurpose,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RetentionTier {
    Zero,
    AbusePreventionOnly,
    GeneralPurpose,
    Unknown,
}

impl RetentionTier {
    pub(super) fn from_declaration(data: Option<&DataHandling>) -> Self {
        let Some(data) = data else { return Self::Unknown };
        match (data.retention_seconds, data.retention_purpose, data.training_use) {
            (Some(0), None, _) => Self::Zero,
            (Some(1..), Some(RetentionPurpose::AbusePreventionOnly), Some(TrainingUse::NotAllowed)) => Self::AbusePreventionOnly,
            (Some(1..), Some(RetentionPurpose::GeneralPurpose), _) => Self::GeneralPurpose,
            _ => Self::Unknown,
        }
    }
}

/// Hard limits to apply before ranking an upstream offer.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DataRequirements {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_regions: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_retention_seconds: Option<u32>,
    /// Require an explicit upstream declaration that request data is excluded from model training.
    #[serde(skip_serializing_if = "not_required")]
    pub require_no_training: Option<bool>,
    /// Allow declared zero retention or positive retention exclusively for abuse prevention.
    #[serde(skip_serializing_if = "not_required")]
    pub require_abuse_prevention_only: Option<bool>,
    /// Require a current exact-offer operator review covering each required data dimension.
    #[serde(skip_serializing_if = "not_required")]
    pub require_current_assurance: Option<bool>,
}

#[derive(Clone, Copy)]
pub(super) enum DataMismatch {
    Region,
    Retention,
    RetentionPurpose,
    Training,
    Assurance,
}

impl DataHandling {
    pub(super) fn projection(data: Option<&Self>, scoped: bool) -> Option<Self> {
        let mut data = data?.clone();
        if !scoped { data.assurance = None; }
        Some(data)
    }

    pub(super) fn normalize(&mut self) -> Result<(), &'static str> {
        if self.retention_purpose.is_some() && !self.retention_seconds.is_some_and(|seconds| seconds > 0) {
            return Err("retention_purpose requires a positive retention_seconds bound");
        }
        if self.retention_purpose == Some(RetentionPurpose::AbusePreventionOnly)
            && self.training_use != Some(TrainingUse::NotAllowed)
        {
            return Err("abuse_prevention_only requires training_use not_allowed");
        }
        if self.processing_regions.is_none() && self.retention_seconds.is_none() && self.training_use.is_none() {
            return Err("an offer data handling declaration needs a region, retention bound, or training-use declaration");
        }
        normalize_regions(self.processing_regions.as_mut())?;
        if let Some(review) = &mut self.assurance {
            let declared = [
                self.processing_regions.as_ref().map(|_| ReviewedDataField::ProcessingRegions),
                self.retention_seconds.map(|_| ReviewedDataField::Retention),
                self.training_use.map(|_| ReviewedDataField::Training),
            ];
            review.normalize(&declared, Utc::now().date_naive())?;
        }
        Ok(())
    }
}

impl DataRequirements {
    pub(super) fn normalize(&mut self) -> Result<(), &'static str> {
        normalize_regions(self.allowed_regions.as_mut())
    }

    pub(super) fn is_empty(&self) -> bool {
        self.allowed_regions.is_none() && self.max_retention_seconds.is_none()
            && !self.requires_no_training() && self.require_abuse_prevention_only != Some(true)
            && self.require_current_assurance != Some(true)
    }

    /// Keep an explicit false during validation so a policy update can clear this layer.
    pub(super) fn is_omitted(&self) -> bool {
        self.is_empty() && self.require_no_training.is_none() && self.require_abuse_prevention_only.is_none()
            && self.require_current_assurance.is_none()
    }

    pub(super) fn requires_no_training(&self) -> bool {
        self.require_no_training == Some(true)
    }

    /// Replacing other rules with an older client preserves these active privacy requirements.
    pub(super) fn retain_privacy_requirements(next: &mut Option<Self>, prior: Option<&Self>) {
        if prior.is_some_and(Self::requires_no_training)
            && next.as_ref().is_none_or(|rules| rules.require_no_training.is_none())
        {
            next.get_or_insert_with(Self::default).require_no_training = Some(true);
        }
        if prior.is_some_and(|rules| rules.require_abuse_prevention_only == Some(true))
            && next.as_ref().is_none_or(|rules| rules.require_abuse_prevention_only.is_none())
        {
            next.get_or_insert_with(Self::default).require_abuse_prevention_only = Some(true);
        }
        if prior.is_some_and(|rules| rules.require_current_assurance == Some(true))
            && next.as_ref().is_none_or(|rules| rules.require_current_assurance.is_none())
        {
            next.get_or_insert_with(Self::default).require_current_assurance = Some(true);
        }
        if next.as_ref().is_some_and(Self::is_empty) {
            *next = None;
        }
    }

    pub(super) fn intersect(&mut self, other: &Self) {
        if let Some(regions) = &other.allowed_regions {
            self.intersect_regions(regions);
        }
        if let Some(limit) = other.max_retention_seconds {
            self.max_retention_seconds = Some(self.max_retention_seconds.map_or(limit, |current| current.min(limit)));
        }
        if other.requires_no_training() {
            self.require_no_training = Some(true);
        }
        if other.require_abuse_prevention_only == Some(true) {
            self.require_abuse_prevention_only = Some(true);
        }
        if other.require_current_assurance == Some(true) {
            self.require_current_assurance = Some(true);
        }
    }

    pub(super) fn intersect_regions(&mut self, regions: &[String]) {
        match &mut self.allowed_regions {
            Some(allowed) => allowed.retain(|region| regions.contains(region)),
            None => self.allowed_regions = Some(regions.to_vec()),
        }
    }

    pub(super) fn mismatch(&self, data: Option<&DataHandling>) -> Option<DataMismatch> {
        self.mismatch_at(data, Utc::now().date_naive())
    }

    pub(super) fn mismatch_at(&self, data: Option<&DataHandling>, date: NaiveDate) -> Option<DataMismatch> {
        if let Some(allowed) = &self.allowed_regions {
            if !processing_within(allowed, data) {
                return Some(DataMismatch::Region);
            }
        }
        if let Some(limit) = self.max_retention_seconds {
            if !data.and_then(|entry| entry.retention_seconds).is_some_and(|seconds| seconds <= limit) {
                return Some(DataMismatch::Retention);
            }
        }
        if self.require_abuse_prevention_only == Some(true)
            && !matches!(RetentionTier::from_declaration(data), RetentionTier::Zero | RetentionTier::AbusePreventionOnly)
        {
            return Some(DataMismatch::RetentionPurpose);
        }
        if self.requires_no_training() && data.and_then(|entry| entry.training_use) != Some(TrainingUse::NotAllowed) {
            return Some(DataMismatch::Training);
        }
        if self.require_current_assurance == Some(true) {
            let review = data.and_then(|entry| entry.assurance.as_ref());
            if AssuranceStatus::at(data, date) != AssuranceStatus::Current || !review.is_some_and(|review| {
                let fields = &review.reviewed_fields;
                (self.allowed_regions.is_none() || fields.contains(&ReviewedDataField::ProcessingRegions))
                    && (!(self.max_retention_seconds.is_some() || self.require_abuse_prevention_only == Some(true))
                        || fields.contains(&ReviewedDataField::Retention))
                    && (!self.requires_no_training() || fields.contains(&ReviewedDataField::Training))
            }) {
                return Some(DataMismatch::Assurance);
            }
        }
        None
    }
}

fn not_required(required: &Option<bool>) -> bool {
    *required != Some(true)
}

pub(super) fn processing_within(allowed: &[String], data: Option<&DataHandling>) -> bool {
    data.and_then(|entry| entry.processing_regions.as_ref())
        .is_some_and(|regions| !regions.is_empty() && regions.iter().all(|region| allowed.contains(region)))
}

pub(super) fn normalize_regions(regions: Option<&mut Vec<String>>) -> Result<(), &'static str> {
    let Some(regions) = regions else { return Ok(()) };
    if regions.is_empty() || regions.len() > MAX_REGIONS || regions.iter().any(|name| {
        !(2..=32).contains(&name.len())
            || !name.as_bytes()[0].is_ascii_lowercase()
            || name.split('-').any(|part| part.is_empty() || !part.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit()
            }))
    }) {
        return Err("use 1 to 16 lowercase region identifiers of 2 to 32 letters, digits, and hyphens");
    }
    regions.sort_unstable();
    let count = regions.len();
    regions.dedup();
    if regions.len() != count {
        return Err("region identifiers must be unique");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_assurance_covers_the_effective_dimensions_until_exclusive_expiry() {
        let mut data: DataHandling = serde_json::from_value(serde_json::json!({
            "processing_regions": ["eu-west"], "retention_seconds": 0, "training_use": "not_allowed",
            "assurance": { "reviewed_on": "2020-01-01", "expires_on": "2020-02-01",
                "reviewed_fields": ["retention"], "evidence_url": "https://provider.example.test/published/privacy-review" },
        })).unwrap();
        assert!(data.normalize().is_ok());
        let mut requirements = DataRequirements { require_current_assurance: Some(true), ..Default::default() };
        let current = "2020-01-31".parse().unwrap();
        assert!(requirements.mismatch_at(Some(&data), current).is_none());
        assert!(matches!(requirements.mismatch_at(Some(&data), "2020-02-01".parse().unwrap()), Some(DataMismatch::Assurance)));
        requirements.intersect_regions(&["eu-west".into()]);
        assert!(matches!(requirements.mismatch_at(Some(&data), current), Some(DataMismatch::Assurance)));
        data.assurance.as_mut().unwrap().reviewed_fields.push(ReviewedDataField::ProcessingRegions);
        assert!(requirements.mismatch_at(Some(&data), current).is_none());
        data.assurance.as_mut().unwrap().withdrawn = true;
        assert!(matches!(requirements.mismatch_at(Some(&data), current), Some(DataMismatch::Assurance)));
        requirements.require_current_assurance = None;
        assert!(requirements.mismatch_at(Some(&data), current).is_none());
        assert!(DataHandling::projection(Some(&data), false).unwrap().assurance.is_none());
    }

    #[test]
    fn evidence_addresses_are_https_dns_links_without_extra_authority_or_selectors() {
        assert!(valid_evidence_url("https://provider.example.test/privacy/evidence"));
        for url in ["https://localhost/a", "https://test.internal/a", "http://example.test/a", "https://example.test:443/a",
            "https://127.0.0.1/a", "https://example.test/a?secret=1", "https://example.test/#u", "https://user@example.test/a",
            "https:///example.test/a", "https://foo..test/a"]
        {
            assert!(!valid_evidence_url(url), "{url}");
        }
    }
}
