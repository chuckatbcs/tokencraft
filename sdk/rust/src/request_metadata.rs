use std::{collections::BTreeMap, fmt};

use reqwest::{header::CACHE_CONTROL, Method};
use serde::{Deserialize, Serialize};

use crate::{Error, TokenCraftClient};

#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(transparent)]
pub struct RequestMetadata(pub BTreeMap<String, String>);

impl fmt::Debug for RequestMetadata {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("RequestMetadata").field("label_count", &self.0.len()).finish()
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestMetadataView {
    pub metadata: RequestMetadata,
    pub expires_at: Option<String>,
}

impl TokenCraftClient {
    /// Read private application labels in the original receipt and client scope.
    pub async fn request_metadata(&self, id: &str, client_ref: Option<&str>) -> Result<RequestMetadataView, Error> {
        let mut request = self.request_for(Method::GET, id, "/metadata")?.header(CACHE_CONTROL, "no-store");
        if let Some(client_ref) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client_ref);
        }
        self.send(request, Some(id)).await
    }
}
