use std::io::Cursor;

use anyhow::ensure;
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::png::PngDecoder, metadata::Orientation, ColorType, ImageDecoder};

use super::super::{
    artifacts::{MAX_BYTES, PNG},
    capabilities::{Dimensions, InputKind, InputMetadata, OperationInput, OperationKind, OutputFormat},
    catalog::{Adapter, Offer, Pricing},
};
use super::connector::{Connector, MediaInput};

pub(in crate::gateway_demo) fn matches_route(provider: &str, upstream_model: &str) -> bool {
    provider == "openai" && upstream_model.starts_with("gpt-image-")
}

pub(in crate::gateway_demo) fn reviewed(offer: &Offer) -> bool {
    offer.image_edit && offer.adapter == Adapter::ConnectorQueue && offer.upstream_model.as_deref()
        .is_some_and(|model| matches_route(offer.provider.as_str(), model))
}

pub(in crate::gateway_demo) fn dimensions(ratio: &str) -> Option<Dimensions> {
    let (width, height) = match ratio {
        "1:1" => (1024, 1024),
        "3:2" => (1536, 1024),
        "2:3" => (1024, 1536),
        _ => return None,
    };
    Some(Dimensions { width, height })
}

pub(in crate::gateway_demo) fn validate_capability(offer: &Offer) -> anyhow::Result<()> {
    if !reviewed(offer) {
        return Ok(());
    }
    let valid = offer.capabilities.len() == 1 && offer.capability(OperationKind::ImageEdit)
        .is_some_and(|capability| {
            let output = &capability.output;
            capability.max_output_count == Some(1) && capability.features.is_empty()
                && output.formats == [OutputFormat::Png] && output.styles.is_empty()
                && matches!(&offer.pricing, Pricing::Image { aspect_ratios, .. }
                    if output.dimensions.len() == aspect_ratios.len() && aspect_ratios.iter()
                        .all(|ratio| dimensions(ratio).is_some_and(|size| output.dimensions.contains(&size))))
                && capability.inputs.iter().all(|(kind, input)| {
                    let expected_min = match kind {
                        InputKind::SourceImage => 1,
                        InputKind::Mask => 0,
                        _ => return false,
                    };
                    input.min_count == expected_min && input.max_count == 1
                        && input.max_bytes as usize <= MAX_BYTES && input.dimensions.is_empty()
                        && input.media_types.len() == 1 && input.media_types.contains(PNG)
                })
        });
    ensure!(valid, "offer {} requires the reviewed GPT Image PNG edit sizes, one source and at most one mask", offer.id);
    Ok(())
}

pub(super) fn accepts_binding(connector: &Connector) -> bool {
    connector.accepts_image_edits && !connector.tenant_keys
        && connector.supports_openai_edit_recovery()
}

pub(in crate::gateway_demo) fn input_geometry(inputs: &[InputMetadata]) -> bool {
    let source = inputs.iter().find(|input| input.kind == InputKind::SourceImage)
        .and_then(|input| input.dimensions);
    source.is_some_and(|source| {
        super::raster_image::limits().check_dimensions(source.width, source.height).is_ok()
            && inputs.iter().filter(|input| input.kind == InputKind::Mask)
                .all(|input| input.dimensions == Some(source))
    })
}

pub(super) fn verified_inputs(input: &MediaInput) -> Option<Vec<InputMetadata>> {
    let MediaInput::ImageEdit { source_image: Some(source), assets, .. } = input else { return None; };
    let mut inputs = vec![verified_png(InputKind::SourceImage, &source.media_type, &source.data_base64)?];
    match assets.as_slice() {
        [] => {},
        [mask] if mask.kind == InputKind::Mask => {
            inputs.push(verified_png(mask.kind, &mask.media_type, &mask.data_base64)?);
        }
        _ => return None,
    }
    input_geometry(&inputs).then_some(inputs)
}

pub(super) fn still_supported(input: &MediaInput, offer: &Offer, inputs: &[InputMetadata]) -> bool {
    let MediaInput::ImageEdit { count: 1, aspect_ratio, output, .. } = input else { return false; };
    let mut operation = OperationInput::new(OperationKind::ImageEdit);
    operation.verified_inputs = inputs.to_vec();
    reviewed(offer) && output.dimensions.is_some_and(|size| Some(size) == dimensions(aspect_ratio))
        && offer.capability(OperationKind::ImageEdit).is_some_and(|capability| capability.supports(&operation, output))
}

fn verified_png(kind: InputKind, media_type: &str, encoded: &str) -> Option<InputMetadata> {
    if media_type != PNG || encoded.len() > MAX_BYTES.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    if bytes.len() > MAX_BYTES {
        return None;
    }
    let mut decoder = PngDecoder::with_limits(Cursor::new(&bytes), super::raster_image::limits()).ok()?;
    if decoder.is_apng().ok()? || decoder.orientation().ok()? != Orientation::NoTransforms {
        return None;
    }
    let (width, height) = decoder.dimensions();
    if kind == InputKind::Mask && !has_edit_region(decoder)? {
        return None;
    }
    Some(InputMetadata {
        kind, media_type: PNG.to_owned(), byte_length: u32::try_from(bytes.len()).ok()?,
        dimensions: Some(Dimensions { width, height }),
    })
}

fn has_edit_region(decoder: impl ImageDecoder) -> Option<bool> {
    let (stride, alpha_bytes) = match decoder.color_type() {
        ColorType::La8 => (2, 1),
        ColorType::Rgba8 => (4, 1),
        ColorType::La16 => (4, 2),
        ColorType::Rgba16 => (8, 2),
        _ => return Some(false),
    };
    let mut pixels = vec![0; usize::try_from(decoder.total_bytes()).ok()?];
    decoder.read_image(&mut pixels).ok()?;
    Some(pixels.chunks_exact(stride).any(|pixel| pixel[stride - alpha_bytes..].iter().all(|&byte| byte == 0)))
}
