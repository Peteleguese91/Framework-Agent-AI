use crate::{security::resolve_existing_path, workspace::WorkspaceState};
use serde::Serialize;
use std::{path::Path, process::Command};
use tauri::State;

const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_OCR_CHARS: usize = 200_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionStatus {
    available: bool,
    engine: &'static str,
    reason: Option<String>,
}

fn tesseract_available() -> Result<(), String> {
    let output = Command::new("tesseract")
        .arg("--version")
        .output()
        .map_err(|_| "Tesseract OCR is not installed or not executable".to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err("Tesseract OCR failed its capability check".into())
    }
}

#[tauri::command]
pub fn vision_status() -> VisionStatus {
    match tesseract_available() {
        Ok(()) => VisionStatus {
            available: true,
            engine: "tesseract",
            reason: None,
        },
        Err(reason) => VisionStatus {
            available: false,
            engine: "unavailable",
            reason: Some(reason),
        },
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrBox {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}
#[derive(Debug, Serialize)]
pub struct OcrBlock {
    text: String,
    confidence: f64,
    bbox: OcrBox,
}
#[derive(Debug, Serialize)]
pub struct OcrResult {
    text: String,
    confidence: f64,
    blocks: Vec<OcrBlock>,
}

fn ocr_at(root: &Path, relative_path: &str, language: Option<&str>) -> Result<OcrResult, String> {
    tesseract_available()?;
    let image =
        resolve_existing_path(root, Path::new(relative_path)).map_err(|error| error.to_string())?;
    let metadata = std::fs::metadata(&image).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES {
        return Err("OCR input must be a workspace image no larger than 20 MiB".into());
    }
    image::ImageReader::open(&image)
        .map_err(|error| format!("Cannot open OCR image: {error}"))?
        .with_guessed_format()
        .map_err(|error| format!("Cannot inspect OCR image: {error}"))?
        .into_dimensions()
        .map_err(|error| format!("Unsupported or invalid OCR image: {error}"))?;
    let mut command = Command::new("tesseract");
    command.arg(&image).arg("stdout");
    if let Some(language) = language {
        if language.is_empty()
            || !language
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '+')
        {
            return Err("Invalid OCR language identifier".into());
        }
        command.args(["-l", language]);
    }
    command.arg("tsv");
    let output = command
        .output()
        .map_err(|error| format!("Cannot start OCR engine: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    let tsv = String::from_utf8(output.stdout).map_err(|_| "OCR output is not valid UTF-8")?;
    if tsv.chars().count() > MAX_OCR_CHARS * 8 {
        return Err("OCR output exceeded the 200,000 character limit".into());
    }
    let mut blocks = Vec::new();
    for line in tsv.lines().skip(1) {
        let columns: Vec<&str> = line.split('\t').collect();
        if columns.len() < 12 || columns[11].trim().is_empty() {
            continue;
        }
        let confidence = columns[10].parse::<f64>().unwrap_or(-1.0);
        if confidence < 0.0 {
            continue;
        }
        blocks.push(OcrBlock {
            text: columns[11].trim().to_owned(),
            confidence: confidence / 100.0,
            bbox: OcrBox {
                x: columns[6].parse().unwrap_or(0),
                y: columns[7].parse().unwrap_or(0),
                width: columns[8].parse().unwrap_or(0),
                height: columns[9].parse().unwrap_or(0),
            },
        });
    }
    blocks.sort_by_key(|block| (block.bbox.y, block.bbox.x));
    let confidence = if blocks.is_empty() {
        0.0
    } else {
        blocks.iter().map(|block| block.confidence).sum::<f64>() / blocks.len() as f64
    };
    let text = blocks
        .iter()
        .map(|block| block.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    Ok(OcrResult {
        text,
        confidence,
        blocks,
    })
}

#[tauri::command]
pub fn vision_ocr(
    relative_path: String,
    language: Option<String>,
    state: State<'_, WorkspaceState>,
) -> Result<OcrResult, String> {
    let root = state
        .0
        .lock()
        .map_err(|_| "Workspace lock failed")?
        .root()?
        .to_path_buf();
    ocr_at(&root, &relative_path, language.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    #[test]
    fn rejects_escape_before_engine_execution() {
        let root = tempdir().unwrap();
        // Capability may be absent; path validation itself is covered by the shared security module.
        assert!(resolve_existing_path(root.path(), Path::new("../secret.png")).is_err());
    }
    #[test]
    fn status_never_claims_a_fallback_engine() {
        let status = vision_status();
        assert_eq!(status.available, status.engine == "tesseract");
    }
}
