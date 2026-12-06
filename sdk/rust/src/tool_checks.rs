use reqwest::{header::CACHE_CONTROL, Method};
use serde::Deserialize;
use serde_json::Value;

use crate::{Error, TokenCraftClient};

#[derive(Clone, Debug, Deserialize)]
pub struct ChatToolCheckReport {
    pub cases: Vec<ChatToolCheckCaseReport>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatToolCheckCaseReport {
    pub status: ChatToolCheckStatus,
    pub issues: Vec<ChatToolCheckIssue>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChatToolCheckStatus {
    Passed,
    Failed,
    Inconclusive,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatToolCheckIssue {
    /// Machine-readable diagnostic. New gateway versions may add codes.
    pub code: String,
    /// Zero-based index in the case's tool_calls.
    pub call_index: Option<usize>,
    /// Zero-based index in the case's argument_checks when a scalar assertion failed.
    pub assertion_index: Option<usize>,
}

impl TokenCraftClient {
    /// Check up to sixteen completed tool-call turns using a credential with submission access.
    /// The gateway evaluates the suite without admitting a request or executing a tool.
    pub async fn check_chat_tool_calls(
        &self,
        suite: &Value,
        client_ref: Option<&str>,
    ) -> Result<ChatToolCheckReport, Error> {
        let mut request = self
            .request(Method::POST, "v1/chat/tool-checks", true)?
            .header(CACHE_CONTROL, "no-store")
            .json(suite);
        if let Some(client_ref) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client_ref);
        }
        self.send(request, None).await
    }
}
