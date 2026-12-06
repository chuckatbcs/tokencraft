use std::{io::Cursor, num::NonZeroU64};

use anyhow::ensure;
use gif::{ColorOutput, DecodeOptions, MemoryLimit};

use super::super::{
    artifacts::{FetchedImage, GIF},
    capabilities::{Animation, Dimensions, OperationKind, OutputFormat, OutputOptions},
    catalog::{Adapter, Offer, Pricing},
};
use super::connector::{Connector, MediaInput};

pub(in crate::gateway_demo) fn declares(offer: &Offer) -> bool {
    offer.capabilities.iter().any(|capability| capability.output.formats.contains(&OutputFormat::Gif))
}

pub(in crate::gateway_demo) fn validate_capability(offer: &Offer) -> anyhow::Result<()> {
    if !declares(offer) {
        return Ok(());
    }
    ensure!(offer.adapter == Adapter::ConnectorQueue && offer.provider.as_str() == "openai"
        && matches!(offer.upstream_model.as_deref(), Some("gpt-image-2.6-sunburst" | "gpt-image-2.6-flare"))
        && !offer.image_edit && offer.capabilities.len() == 1
        && offer.capability(OperationKind::TextToImage).is_some_and(|capability| {
            let output = &capability.output;
            capability.inputs.is_empty() && capability.features.is_empty() && capability.max_output_count == Some(1)
                && output.formats == [OutputFormat::Gif] && output.styles.is_empty() && output.backgrounds.is_empty()
                && matches!(&offer.pricing, Pricing::Image { aspect_ratios, .. } if aspect_ratios.iter().all(|ratio| {
                    output.dimensions.iter().any(|size| matches_ratio(*size, ratio))
                }) && output.dimensions.iter().all(|size| aspect_ratios.iter().any(|ratio| matches_ratio(*size, ratio))))
        }), "offer {} requires a dedicated managed GPT Image 2.6 binding and reviewed single-animation settings", offer.id);
    Ok(())
}

fn matches_ratio(size: Dimensions, ratio: &str) -> bool {
    let Some((width, height)) = ratio.split_once(':') else { return false; };
    let (Ok(width), Ok(height)) = (width.parse::<u32>(), height.parse::<u32>()) else { return false; };
    u64::from(size.width) * u64::from(height) == u64::from(size.height) * u64::from(width)
}

pub(super) fn still_supported(input: &MediaInput, offer: &Offer, binding: &Connector) -> bool {
    let MediaInput::Image { count: 1, aspect_ratio, assets, output, preview: false, .. } = input else { return false; };
    assets.is_empty() && binding.accepts_animated_gif && declares(offer)
        && output.animation.zip(output.dimensions).is_some_and(|(animation, size)| {
            animation.within(size) && matches_ratio(size, aspect_ratio)
        }) && offer.capability(OperationKind::TextToImage).is_some_and(|capability| capability.output.supports(output))
}

pub(super) fn requested(output: &OutputOptions) -> bool {
    output.format == Some(OutputFormat::Gif) || output.animation.is_some()
}

pub(super) fn verify(bytes: Vec<u8>, size: Dimensions, animation: Animation) -> Option<FetchedImage> {
    if !animation.within(size) || !static_records(&bytes) {
        return None;
    }
    let mut options = DecodeOptions::new();
    options.set_color_output(ColorOutput::Indexed);
    options.set_memory_limit(MemoryLimit::Bytes(NonZeroU64::new(8 * 1024 * 1024)?));
    options.check_frame_consistency(true);
    options.check_lzw_end_code(true);
    let mut decoder = options.read_info(Cursor::new(&bytes)).ok()?;
    if (u32::from(decoder.width()), u32::from(decoder.height())) != (size.width, size.height) {
        return None;
    }
    let global_colors = decoder.global_palette().map_or(0, |palette| palette.len() / 3);
    let mut frames = 0;
    while let Some(frame) = decoder.read_next_frame().ok()? {
        frames += 1;
        let colors = frame.palette.as_ref().map_or(global_colors, |palette| palette.len() / 3);
        if frames > animation.frame_count || frame.delay != animation.frame_duration_ms / 10
            || frame.width == 0 || frame.height == 0
            || frame.transparent.is_some_and(|index| usize::from(index) >= colors)
            || frame.buffer.iter().any(|&index| usize::from(index) >= colors)
        {
            return None;
        }
    }
    if frames != animation.frame_count {
        return None;
    }
    Some(FetchedImage {
        slot: 0, width: size.width, height: size.height, content_type: GIF, bytes, animation: Some(animation),
    })
}

// Limit this to still-image records and their control metadata. Plain Text
// extensions can render separately from image frames. Require the first trailer
// to be the last byte of the file, independent of decoder buffering.
fn static_records(bytes: &[u8]) -> bool {
    fn read(bytes: &[u8]) -> Option<()> {
        if !bytes.starts_with(b"GIF89a") {
            return None;
        }
        let palette_len = |flags: u8| if flags & 0x80 != 0 { 3 << ((flags & 7) + 1) } else { 0 };
        let mut rest = bytes.get(13 + palette_len(*bytes.get(10)?)..)?;
        let mut control = false;
        loop {
            match rest {
                [0x3b] => return (!control).then_some(()),
                [0x21, 0xf9, 4, _, _, _, _, 0, tail @ ..] if !control => {
                    control = true;
                    rest = tail;
                    continue;
                }
                [0x21, 0xfe | 0xff, tail @ ..] => rest = tail,
                [0x2c, descriptor @ ..] if control => {
                    control = false;
                    rest = descriptor.get(10 + palette_len(*descriptor.get(8)?)..)?;
                }
                _ => return None,
            }
            loop {
                let (&length, tail) = rest.split_first()?;
                rest = tail.get(usize::from(length)..)?;
                if length == 0 {
                    break;
                }
            }
        }
    }
    read(bytes).is_some()
}
