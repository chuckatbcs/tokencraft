use std::io::Cursor;

use image::{codecs::{jpeg::JpegDecoder, webp::WebPDecoder}, ColorType, ImageDecoder, Limits};

use super::super::{
    artifacts::{FetchedImage, JPEG, WEBP},
    capabilities::ImageBackground,
};

pub(super) fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(2048);
    limits.max_image_height = Some(2048);
    limits.max_alloc = Some(32 * 1024 * 1024);
    limits
}

pub(super) fn decoded_dimensions(
    decoder: impl ImageDecoder,
    (ratio_width, ratio_height): (u32, u32),
    background: Option<ImageBackground>,
) -> Option<(u32, u32)> {
    let (width, height) = decoder.dimensions();
    limits().check_dimensions(width, height).ok()?;
    if width.checked_mul(ratio_height)? != height.checked_mul(ratio_width)? {
        return None;
    }
    let total = usize::try_from(decoder.total_bytes()).ok()?;
    if total == 0 || total > 32 * 1024 * 1024 {
        return None;
    }
    let mut pixels = vec![0; total];
    let color = decoder.color_type();
    decoder.read_image(&mut pixels).ok()?;
    if let Some(background) = background {
        // The decoder exposes explicit alpha, including expanded PNG tRNS.
        let contains_transparency = match color {
            ColorType::La8 => pixels.chunks_exact(2).any(|pixel| pixel[1] != 255),
            ColorType::Rgba8 => pixels.chunks_exact(4).any(|pixel| pixel[3] != 255),
            ColorType::La16 => pixels.chunks_exact(4).any(|pixel| pixel[2..] != [255, 255]),
            ColorType::Rgba16 => pixels.chunks_exact(8).any(|pixel| pixel[6..] != [255, 255]),
            _ => false,
        };
        if contains_transparency != (background == ImageBackground::Transparent) {
            return None;
        }
    }
    Some((width, height))
}

pub(super) fn jpeg(bytes: Vec<u8>, slot: i16, ratio: (u32, u32), background: Option<ImageBackground>) -> Option<FetchedImage> {
    jpeg_container(&bytes)?;
    let mut decoder = JpegDecoder::new(Cursor::new(&bytes)).ok()?;
    decoder.set_limits(limits()).ok()?;
    let (width, height) = decoded_dimensions(decoder, ratio, background)?;
    Some(FetchedImage { slot, width, height, content_type: JPEG, bytes, animation: None })
}

pub(super) fn webp(bytes: Vec<u8>, slot: i16, ratio: (u32, u32), background: Option<ImageBackground>) -> Option<FetchedImage> {
    webp_container(&bytes)?;
    let mut decoder = WebPDecoder::new(Cursor::new(&bytes)).ok()?;
    if decoder.has_animation() {
        return None;
    }
    decoder.set_limits(limits()).ok()?;
    let (width, height) = decoded_dimensions(decoder, ratio, background)?;
    Some(FetchedImage { slot, width, height, content_type: WEBP, bytes, animation: None })
}

// Skip marker segments and entropy-coded scan data without accepting a second
// image or trailing data behind the first JPEG end marker.
fn jpeg_container(mut remaining: &[u8]) -> Option<()> {
    remaining = remaining.strip_prefix(&[0xff, 0xd8])?;
    let mut scanning = false;
    let mut saw_scan = false;
    loop {
        if scanning {
            let offset = remaining.iter().position(|byte| *byte == 0xff)?;
            remaining = &remaining[offset..];
        }
        remaining = remaining.strip_prefix(&[0xff])?;
        while remaining.first() == Some(&0xff) {
            remaining = &remaining[1..];
        }
        let (&marker, tail) = remaining.split_first()?;
        remaining = tail;
        match (scanning, marker) {
            (true, 0x00 | 0xd0..=0xd7) => continue,
            (_, 0xd9) => return (saw_scan && remaining.is_empty()).then_some(()),
            (_, 0x00 | 0x01 | 0xd0..=0xd8) => return None,
            _ => {}
        }
        let length = usize::from(u16::from_be_bytes(remaining.get(..2)?.try_into().ok()?));
        if length < 2 {
            return None;
        }
        remaining = remaining.get(length..)?;
        scanning = marker == 0xda;
        saw_scan |= scanning;
    }
}

// RIFF sizes cover the complete single-image WebP container and every chunk.
fn webp_container(bytes: &[u8]) -> Option<()> {
    if bytes.get(..4)? != b"RIFF" || bytes.get(8..12)? != b"WEBP" {
        return None;
    }
    let size = usize::try_from(u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?)).ok()?;
    if size.checked_add(8)? != bytes.len() {
        return None;
    }
    let mut chunks = &bytes[12..];
    let mut images = 0;
    while !chunks.is_empty() {
        match chunks.get(..4)? {
            b"ANIM" | b"ANMF" => return None,
            b"VP8 " | b"VP8L" => images += 1,
            _ => {}
        }
        let size = usize::try_from(u32::from_le_bytes(chunks.get(4..8)?.try_into().ok()?)).ok()?;
        chunks = chunks.get(8usize.checked_add(size)?.checked_add(size % 2)?..)?;
    }
    (images == 1).then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::{jpeg::JpegEncoder, webp::WebPEncoder}, ExtendedColorType, ImageEncoder};

    #[test]
    fn complete_jpeg_bytes_and_expected_ratio_are_required() {
        let mut bytes = Vec::new();
        JpegEncoder::new(&mut bytes).encode(&[24; 12], 2, 2, ExtendedColorType::Rgb8).unwrap();
        let image = jpeg(bytes.clone(), 0, (1, 1), Some(ImageBackground::Opaque)).unwrap();
        assert_eq!(image.bytes, bytes);
        assert!(jpeg(bytes.clone(), 0, (2, 1), None).is_none());
        assert!(jpeg(bytes.clone(), 0, (1, 1), Some(ImageBackground::Transparent)).is_none());
        assert!(jpeg(bytes[..bytes.len() - 2].to_vec(), 0, (1, 1), None).is_none());
        assert!(jpeg([bytes.as_slice(), &[0xff, 0xd9]].concat(), 0, (1, 1), None).is_none());
    }

    #[test]
    fn complete_webp_and_verified_transparency_are_required() {
        let mut bytes = Vec::new();
        WebPEncoder::new_lossless(&mut bytes).write_image(&[220, 11, 80, 10], 1, 1, ExtendedColorType::Rgba8).unwrap();
        let image = webp(bytes.clone(), 0, (1, 1), Some(ImageBackground::Transparent)).unwrap();
        assert_eq!(image.bytes, bytes);
        assert!(webp(bytes.clone(), 0, (1, 1), Some(ImageBackground::Opaque)).is_none());
        assert!(webp(bytes[..bytes.len() - 1].to_vec(), 0, (1, 1), None).is_none());
        bytes.extend_from_slice(b"ANIM\0\0\0\0");
        let length = u32::try_from(bytes.len() - 8).unwrap();
        bytes[4..8].copy_from_slice(&length.to_le_bytes());
        assert!(webp(bytes, 0, (1, 1), None).is_none());
    }
}
