use std::{collections::BTreeSet, fmt::Write, sync::Arc};

use axum::{
    extract::State,
    http::header,
    response::{IntoResponse, Response},
    Extension,
};
use reqwest::Url;

use super::{read, CatalogRelease, PageParams, MAX_LIMIT};
use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::{catalog_refresh::CatalogStore, read_capacity::ReadCapacity},
    state::AppState,
};

pub(in crate::gateway_demo) const PATH: &str = "/v1/catalog/releases.rss";

pub(super) fn console_url(base: &str) -> Option<Url> {
    let url = Url::parse(&format!("{}/", base.trim_end_matches('/'))).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    url.join("models/releases").ok()
}

#[utoipa::path(
    get, path = "/v1/catalog/releases.rss", operation_id = "readCatalogReleasesRss", tag = "catalog",
    summary = "Follow public model releases in an RSS reader",
    description = "Returns up to 20 changed releases from the deployment's public catalog. Each item includes additions, retirements, and exact alias promotions. Does not require credentials.",
    responses(
        (status = 200, description = "Public catalog changes in RSS 2.0.", content_type = "application/rss+xml", body = String),
        (status = 404, description = "This catalog does not publish an RSS feed.", body = crate::error::GatewayError),
        (status = 503, description = "Catalog history is temporarily busy.", body = crate::error::GatewayError),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn list(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    Extension(reads): Extension<ReadCapacity>,
) -> ApiResult<Response> {
    let unavailable = || ApiError::NotFound("catalog release RSS is unavailable".into());
    let declaration = store
        .reviewed()
        .public_release
        .as_ref()
        .ok_or_else(unavailable)?;
    let console = console_url(&state.app_base_url).ok_or_else(unavailable)?;
    let feed = read(
        &state,
        &store,
        &reads,
        PageParams {
            before: None,
            limit: Some(MAX_LIMIT),
        },
    )
    .await?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/rss+xml; charset=utf-8"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        render(&console, &declaration.channel, &feed.releases),
    )
        .into_response())
}

fn render(console: &Url, channel: &str, releases: &[CatalogRelease]) -> String {
    let mut xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<rss version=\"2.0\">\n<channel>\n",
    );
    element(
        &mut xml,
        "title",
        &format!("TokenCraft model releases ({channel})"),
    );
    element(&mut xml, "link", console.as_str());
    element(
        &mut xml,
        "description",
        "Public model additions, retirements, and alias promotions.",
    );
    if let Some(latest) = releases.first() {
        element(&mut xml, "lastBuildDate", &rss_date(latest));
    }
    for release in releases {
        write_item(&mut xml, console, channel, release);
    }
    xml.push_str("</channel>\n</rss>\n");
    xml
}

fn write_item(xml: &mut String, console: &Url, channel: &str, release: &CatalogRelease) {
    let mut link = console.clone();
    if let Some(before) = release.sequence.checked_add(1) {
        link.query_pairs_mut()
            .append_pair("before", &before.to_string());
    }
    link.set_fragment(Some(&format!("catalog-release-{}", release.sequence)));

    let mut guid = console.clone();
    guid.query_pairs_mut()
        .append_pair("channel", channel)
        .append_pair("sequence", &release.sequence.to_string());
    let mut description = vec![format!(
        "Changes since release {}.",
        release.previous_sequence
    )];
    let mut identifiers = BTreeSet::new();
    xml.push_str("<item>\n");
    element(
        xml,
        "title",
        &format!("Catalog release {}", release.sequence),
    );
    element(xml, "link", link.as_str());
    xml.push_str("<guid isPermaLink=\"false\">");
    escape(xml, guid.as_str());
    xml.push_str("</guid>\n");
    element(xml, "pubDate", &rss_date(release));

    for (label, category, models) in [
        ("Added models", "addition", &release.changes.added_models),
        (
            "Retired models",
            "retirement",
            &release.changes.retired_models,
        ),
    ] {
        if !models.is_empty() {
            description.push(format!("{label}: {}.", models.join(", ")));
            element(xml, "category", category);
            identifiers.extend(models.iter());
        }
    }
    if !release.changes.alias_promotions.is_empty() {
        element(xml, "category", "alias-promotion");
        for promotion in &release.changes.alias_promotions {
            description.push(format!(
                "Alias {} moved from {} to {}.",
                promotion.alias, promotion.previous_model, promotion.model
            ));
            identifiers.extend([
                &promotion.alias,
                &promotion.previous_model,
                &promotion.model,
            ]);
        }
    }
    for identifier in identifiers {
        xml.push_str("<category domain=\"urn:tokencraft:catalog-identifier\">");
        escape(xml, identifier);
        xml.push_str("</category>\n");
    }
    element(xml, "description", &description.join("\n"));
    xml.push_str("</item>\n");
}

fn rss_date(release: &CatalogRelease) -> String {
    release
        .observed_at
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string()
}

fn element(xml: &mut String, tag: &str, value: &str) {
    write!(xml, "<{tag}>").expect("write into String");
    escape(xml, value);
    writeln!(xml, "</{tag}>").expect("write into String");
}

fn escape(xml: &mut String, value: &str) {
    for character in value.chars() {
        let entity = match character {
            '&' => "&amp;",
            '<' => "&lt;",
            '>' => "&gt;",
            _ => {
                xml.push(character);
                continue;
            }
        };
        xml.push_str(entity);
    }
}
