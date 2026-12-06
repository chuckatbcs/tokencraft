//! Bounded Poppler rasterization and local Tesseract OCR for private PDF uploads.

use std::{path::{Path, PathBuf}, time::Duration};

use tokio::{process::Command, sync::Semaphore};

use super::pdf_text::{configured_path, program_output, validate_upload, MAX_TEXT_BYTES};
use crate::error::{ApiError, ApiResult, PdfTextError};

const PDFINFO_PATH: &str = "TOKENCRAFT_PDF_OCR_PDFINFO_PATH";
const PDFTOCAIRO_PATH: &str = "TOKENCRAFT_PDF_OCR_PDFTOCAIRO_PATH";
const TESSERACT_PATH: &str = "TOKENCRAFT_PDF_OCR_TESSERACT_PATH";
const TESSDATA_DIR: &str = "TOKENCRAFT_PDF_OCR_TESSDATA_DIR";
const MAX_PAGES: usize = 4;
const MAX_PAGE_EDGE: u32 = 1600;
const MAX_PAGE_BYTES: usize = 3 * 1024 * 1024;
const MAX_INFO_BYTES: usize = 16 * 1024;
const DEADLINE: Duration = Duration::from_secs(10);

pub(super) struct Extractor {
    info: PathBuf,
    raster: PathBuf,
    ocr: PathBuf,
    tessdata: Option<PathBuf>,
    slots: Semaphore,
}

impl Extractor {
    pub(super) fn load() -> anyhow::Result<Option<Self>> {
        let configured = (
            configured_path(PDFINFO_PATH)?, configured_path(PDFTOCAIRO_PATH)?,
            configured_path(TESSERACT_PATH)?, configured_path(TESSDATA_DIR)?,
        );
        match configured {
            (None, None, None, None) => Ok(None),
            (Some(info), Some(raster), Some(ocr), tessdata) => {
                Ok(Some(Self { info, raster, ocr, tessdata, slots: Semaphore::new(1) }))
            }
            _ => anyhow::bail!("configure {PDFINFO_PATH}, {PDFTOCAIRO_PATH}, and {TESSERACT_PATH} together"),
        }
    }

    pub(super) async fn extract(&self, bytes: Vec<u8>) -> ApiResult<String> {
        validate_upload("application/pdf", bytes.len())?;
        if !bytes.starts_with(b"%PDF-") {
            return Err(ApiError::PdfText(PdfTextError::Invalid));
        }
        let _slot = self.slots.try_acquire().map_err(|_| ApiError::PdfText(PdfTextError::Busy))?;
        tokio::time::timeout(DEADLINE, self.read_pdf(&bytes)).await
            .map_err(|_| ApiError::PdfText(PdfTextError::Unavailable))?
    }

    async fn read_pdf(&self, bytes: &[u8]) -> ApiResult<String> {
        let mut info = local_command(&self.info);
        info.args(["-enc", "UTF-8", "-"]);
        let pages = page_count(&program_output(&mut info, bytes, MAX_INFO_BYTES, PdfTextError::Invalid).await?)?;
        let mut text = String::new();
        for page in 1..=pages {
            let page = page.to_string();
            // Cairo rounds page extents up. Leave one pixel for rounding.
            let edge = (MAX_PAGE_EDGE - 1).to_string();
            let mut raster = local_command(&self.raster);
            raster.args(["-q", "-png", "-gray", "-singlefile", "-f", &page, "-l", &page, "-scale-to", &edge, "-", "-"]);
            let png = program_output(&mut raster, bytes, MAX_PAGE_BYTES, PdfTextError::Invalid).await?;
            validate_raster(&png)?;

            let mut ocr = local_command(&self.ocr);
            ocr.env("OMP_THREAD_LIMIT", "1").args(["stdin", "stdout", "-l", "eng", "--psm", "3"]);
            if let Some(data) = &self.tessdata {
                ocr.arg("--tessdata-dir").arg(data);
            }
            let raw = program_output(&mut ocr, &png, MAX_TEXT_BYTES + 64, PdfTextError::Unavailable).await?;
            append_text(&mut text, &raw)?;
        }
        if text.is_empty() {
            return Err(ApiError::PdfText(PdfTextError::OcrEmpty));
        }
        Ok(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_pdf_metadata_must_have_one_page_count_and_be_unencrypted() {
        assert_eq!(page_count(b"Pages:           4\nEncrypted:       no\n").unwrap(), 4);
        assert!(matches!(page_count(b"Pages: 5\nEncrypted: no\n"), Err(ApiError::PdfText(PdfTextError::Limit))));
        for invalid in [b"Pages: 1\nPages: 4\nEncrypted: no\n".as_slice(), b"Pages: 1\nEncrypted: yes\n", b"Encrypted: no\n"] {
            assert!(matches!(page_count(invalid), Err(ApiError::PdfText(PdfTextError::Invalid))));
        }
    }

    #[test]
    fn ocr_preserves_page_order_and_limits_recognized_text() {
        let mut text = String::new();
        append_text(&mut text, b"Page one\n").unwrap();
        append_text(&mut text, b"\n").unwrap();
        append_text(&mut text, b"Page two").unwrap();
        assert_eq!(text, "Page one\n\nPage two");
        assert!(matches!(append_text(&mut text, &[b'a'; MAX_TEXT_BYTES]), Err(ApiError::PdfText(PdfTextError::Limit))));
        assert!(matches!(append_text(&mut text, b"unsupported\0control"), Err(ApiError::PdfText(PdfTextError::Invalid))));
    }
}

fn local_command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command.env_clear().env("LC_ALL", "C");
    command
}

fn page_count(info: &[u8]) -> ApiResult<usize> {
    let invalid = || ApiError::PdfText(PdfTextError::Invalid);
    let info = std::str::from_utf8(info).map_err(|_| invalid())?;
    let field = |name| {
        let mut values = info.lines().filter_map(|line| line.strip_prefix(name).map(str::trim));
        let first = values.next()?;
        values.next().is_none().then_some(first)
    };
    if field("Encrypted:") != Some("no") {
        return Err(invalid());
    }
    let pages = field("Pages:").and_then(|count| count.parse::<usize>().ok()).filter(|&count| count > 0)
        .ok_or_else(invalid)?;
    if pages > MAX_PAGES {
        return Err(ApiError::PdfText(PdfTextError::Limit));
    }
    Ok(pages)
}

fn validate_raster(bytes: &[u8]) -> ApiResult<()> {
    let invalid = || ApiError::PdfText(PdfTextError::Invalid);
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR") {
        return Err(invalid());
    }
    let dimension = |start| bytes.get(start..start + 4)
        .and_then(|value| <[u8; 4]>::try_from(value).ok()).map(u32::from_be_bytes);
    if !matches!((dimension(16), dimension(20)), (Some(1..=MAX_PAGE_EDGE), Some(1..=MAX_PAGE_EDGE))) {
        return Err(invalid());
    }
    Ok(())
}

fn append_text(output: &mut String, raw: &[u8]) -> ApiResult<()> {
    let invalid = || ApiError::PdfText(PdfTextError::Invalid);
    let page = std::str::from_utf8(raw).map_err(|_| invalid())?.trim();
    if page.is_empty() {
        return Ok(());
    }
    if page.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\t')) {
        return Err(invalid());
    }
    let separator = if output.is_empty() { "" } else { "\n\n" };
    if output.len() + separator.len() + page.len() > MAX_TEXT_BYTES {
        return Err(ApiError::PdfText(PdfTextError::Limit));
    }
    output.push_str(separator);
    output.push_str(page);
    Ok(())
}
