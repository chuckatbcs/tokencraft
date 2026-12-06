//! Local, opt-in extraction of text from a scoped private PDF upload.

use std::{path::{Path, PathBuf}, process::Stdio, time::Duration};

use anyhow::ensure;
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command, sync::Semaphore};

use crate::error::{ApiError, ApiResult, PdfTextError};

pub(super) const MAX_TEXT_BYTES: usize = 4096;
const MAX_PAGES: usize = 8;
const DEADLINE: Duration = Duration::from_secs(4);
const CONFIG: &str = "TOKENCRAFT_PDFTOTEXT_PATH";

pub(super) struct Extractor {
    program: PathBuf,
    slots: Semaphore,
}

impl Extractor {
    pub(super) fn load() -> anyhow::Result<Option<Self>> {
        Ok(configured_path(CONFIG)?.map(|program| Self { program, slots: Semaphore::new(2) }))
    }

    pub(super) async fn extract(&self, bytes: Vec<u8>) -> ApiResult<String> {
        validate_upload("application/pdf", bytes.len())?;
        if !bytes.starts_with(b"%PDF-") {
            return Err(ApiError::PdfText(PdfTextError::Invalid));
        }
        let _slot = self.slots.try_acquire().map_err(|_| ApiError::PdfText(PdfTextError::Busy))?;
        tokio::time::timeout(DEADLINE, self.read_text(&bytes)).await
            .map_err(|_| ApiError::PdfText(PdfTextError::Unavailable))?
    }

    async fn read_text(&self, bytes: &[u8]) -> ApiResult<String> {
        let page_stop = (MAX_PAGES + 1).to_string();
        let mut command = Command::new(&self.program);
        command.env_clear().args(["-f", "1", "-l", &page_stop, "-enc", "UTF-8", "-eol", "unix", "-q", "-", "-"]);
        // Each page has two terminating newlines and a form feed. Allow that framing
        // while limiting pipe memory even when a decoded stream expands unexpectedly.
        let max_output = MAX_TEXT_BYTES + 3 * (MAX_PAGES + 1);
        decoded_text(program_output(&mut command, bytes, max_output, PdfTextError::Invalid).await?)
    }
}

pub(super) fn configured_path(key: &str) -> anyhow::Result<Option<PathBuf>> {
    let Some(path) = std::env::var_os(key).filter(|value| !value.is_empty()).map(PathBuf::from) else {
        return Ok(None);
    };
    ensure!(Path::is_absolute(&path), "{key} must be an absolute path");
    Ok(Some(path))
}

/// Run a bounded pipe exchange under the caller's deadline. Abandoning the
/// exchange drops and terminates the directly executed child.
pub(super) async fn program_output(
    command: &mut Command, bytes: &[u8], max_output: usize, unsuccessful: PdfTextError,
) -> ApiResult<Vec<u8>> {
    let unavailable = || ApiError::PdfText(PdfTextError::Unavailable);
    let mut child = command.current_dir("/")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true)
        .spawn().map_err(|_| unavailable())?;
    let mut input = child.stdin.take().ok_or_else(unavailable)?;
    let mut output = child.stdout.take().ok_or_else(unavailable)?.take((max_output + 1) as u64);
    let read = async {
        let mut raw = Vec::new();
        output.read_to_end(&mut raw).await.map_err(|_| unavailable())?;
        if raw.len() > max_output {
            return Err(ApiError::PdfText(PdfTextError::Limit));
        }
        Ok(raw)
    };
    let write = async move {
        match input.write_all(bytes).await {
            Ok(()) => Ok(true),
            // Some parser errors close stdin before consuming it. Use the same
            // governed error as a failing exit status.
            Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(false),
            Err(_) => Err(unavailable()),
        }
    };
    let (complete_input, raw) = tokio::try_join!(write, read)?;
    if !child.wait().await.map_err(|_| unavailable())?.success() || !complete_input {
        return Err(ApiError::PdfText(unsuccessful));
    }
    Ok(raw)
}

pub(super) fn validate_upload(media_type: &str, byte_length: usize) -> ApiResult<()> {
    if media_type != "application/pdf" {
        return Err(ApiError::PdfText(PdfTextError::Invalid));
    }
    if byte_length > super::chat_input::MAX_CHAT_ASSET_BYTES {
        return Err(ApiError::PdfText(PdfTextError::Limit));
    }
    Ok(())
}

fn decoded_text(raw: Vec<u8>) -> ApiResult<String> {
    let mut text = String::from_utf8(raw).map_err(|_| ApiError::PdfText(PdfTextError::Invalid))?;
    if text.matches('\x0c').count() > MAX_PAGES {
        return Err(ApiError::PdfText(PdfTextError::Limit));
    }
    if !text.ends_with('\x0c') {
        return Err(ApiError::PdfText(PdfTextError::Invalid));
    }
    text = text.replace('\x0c', "\n");
    let text = text.trim();
    if text.is_empty() {
        return Err(ApiError::PdfText(PdfTextError::Empty));
    }
    if text.len() > MAX_TEXT_BYTES {
        return Err(ApiError::PdfText(PdfTextError::Limit));
    }
    if text.chars().any(|char| char.is_control() && !matches!(char, '\n' | '\t')) {
        return Err(ApiError::PdfText(PdfTextError::Invalid));
    }
    Ok(text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_pages_and_checks_complete_bounded_text() {
        assert_eq!(decoded_text(b"First\n\n\x0cSecond\n\n\x0c".to_vec()).unwrap(), "First\n\n\nSecond");
        assert!(matches!(decoded_text(b"\x0c".to_vec()), Err(ApiError::PdfText(PdfTextError::Empty))));
        assert!(matches!(decoded_text(b"Missing page delimiter".to_vec()), Err(ApiError::PdfText(PdfTextError::Invalid))));
        assert!(matches!(decoded_text(vec![0x0c; MAX_PAGES + 1]), Err(ApiError::PdfText(PdfTextError::Limit))));
        let mut oversize = vec![b'x'; MAX_TEXT_BYTES + 1];
        oversize.push(0x0c);
        assert!(matches!(decoded_text(oversize), Err(ApiError::PdfText(PdfTextError::Limit))));
    }
}
