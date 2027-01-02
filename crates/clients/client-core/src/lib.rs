//! Shared provider HTTP defaults, JSON schema validation and cost types.
//!
//! Provider clients own authentication, endpoint bindings, request types
//! and response decoding. This crate re-exports the money types they share.

use std::time::Duration;

pub mod cost;
pub mod json_schema;

pub use cost::cost_calculator::CostCalculator;
pub use cost::cost_amount::CostAmount;
pub use cost::cost_breakdown::CostBreakdown;
pub use cost::cost_certainty::CostCertainty;
pub use cost::cost_component::CostComponent;
pub use cost::cost_formula::CostFormula;
pub use cost::cost_quantity::CostQuantity;
pub use cost::cost_unit::CostUnit;
pub use cost::rate_row::RateRow;
pub use json_schema::JsonSchemaDef;
pub use money::MicroUsd;

/// Build a reqwest client with our provider-call defaults (connect + total timeouts).
pub fn http_client(user_agent: &str) -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(user_agent)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(180))
        .build()
        .expect("build reqwest client")
}
