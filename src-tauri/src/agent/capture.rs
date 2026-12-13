use super::{scope, web};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

const MAX_TEXT_BYTES: usize = 20 * 1024 * 1024;
const MAX_TITLE_BYTES: usize = 240;
const WEB_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CaptureInput {
    Paste { text: String, title: Option<String> },
    Clip { text: String, title: String, url: String },
    Url { url: String, web_access: bool },
    Pdf {},
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum SourceKind {
    Paste,
    Url,
    Pdf,
    Note,
    Project,
    Service,
}

impl SourceKind {
    fn id_prefix(self) -> &'static str {
        match self {
            Self::Paste => "paste",
            Self::Url => "url",
            Self::Pdf => "pdf",
            Self::Note => "note",
            Self::Project => "project",
            Self::Service => "service",
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub(super) id: String,
    pub(super) kind: SourceKind,
    pub(super) title: String,
    pub(super) text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) origin: Option<String>,
    pub(super) captured_at: String,
    #[serde(default)]
    pub(super) truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) start_line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) end_line: Option<usize>,
}

fn prefix(text: &str, limit: usize) -> &str {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

impl Source {
    pub(super) fn check_text_size(bytes: usize) -> Result<(), String> {
        if bytes > MAX_TEXT_BYTES {
            return Err(
                "The readable text exceeds 20 MiB. Split the source and capture each part.".into(),
            );
        }
        Ok(())
    }

    fn new(
        kind: SourceKind,
        title: &str,
        text: &str,
        origin: Option<String>,
        already_truncated: bool,
        original_bytes: Option<&[u8]>,
    ) -> Result<Self, String> {
        let text = text.trim();
        Self::check_text_size(text.len())?;
        let mut digest = Sha256::new();
        if let Some(origin) = &origin {
            digest.update(origin.as_bytes());
            digest.update([0]);
        }
        digest.update(original_bytes.unwrap_or(text.as_bytes()));
        Ok(Self {
            id: format!("{}-{:x}", kind.id_prefix(), digest.finalize()),
            kind,
            title: prefix(title.trim(), MAX_TITLE_BYTES).to_owned(),
            text: text.to_owned(),
            origin,
            captured_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            start_line: None,
            end_line: None,
            truncated: already_truncated,
        })
    }
}

fn capture_paste(text: &str, title: Option<&str>) -> Result<Source, String> {
    if text.trim().is_empty() {
        return Err("Paste some text first.".into());
    }
    Source::new(
        SourceKind::Paste,
        title
            .filter(|title| !title.trim().is_empty())
            .unwrap_or("Pasted excerpt"),
        text,
        None,
        false,
        None,
    )
}

// A post behind a login can be attributed without making a network request.
// Its text is still a paste. It must never look like a page we fetched.
fn capture_clip(text: &str, title: &str, url: &str) -> Result<Source, String> {
    if text.trim().is_empty() {
        return Err("Paste the passage you want to keep.".into());
    }
    if url.len() > 4096 {
        return Err("Use a shorter source link.".into());
    }
    let address = web::http_url(url)
        .map_err(|_| "Use an HTTP or HTTPS link without credentials.")?;
    let label = if title.trim().is_empty() {
        address.host_str().unwrap_or("Pasted excerpt")
    } else {
        title
    };
    Source::new(SourceKind::Paste, label, text, Some(address.to_string()), false, None)
}

fn capture_page(page: web::Page) -> Result<Source, String> {
    if page.truncated {
        return Err(
            "The page download was incomplete. Paste its text or choose a smaller page.".into(),
        );
    }
    if page.markdown.trim().is_empty() {
        return Err("That page has no readable text.".into());
    }
    let title = page
        .title
        .as_deref()
        .or_else(|| page.url.host_str())
        .unwrap_or("Web page");
    Source::new(
        SourceKind::Url,
        title,
        &page.markdown,
        Some(page.url.to_string()),
        false,
        None,
    )
}

async fn capture_url(address: &str, web_access: bool, research: bool) -> Result<Source, String> {
    if !research {
        return Err("Web research is disabled for this workspace.".into());
    }
    if !web_access {
        return Err("Turn on web access to capture a URL.".into());
    }
    let address = web::http_url(address)
        .map_err(|_| "Enter a public HTTP or HTTPS URL without credentials.")?;
    let page = tokio::time::timeout(WEB_TIMEOUT, web::fetch_page(web::PUBLIC, address.as_str()))
        .await
        .map_err(|_| "The page took too long to load.")??;
    capture_page(page)
}

fn checked_scope(app: &AppHandle, token: &str) -> Result<scope::WorkspaceProfile, String> {
    let profile = scope::current(app)?;
    if profile.token != token {
        return Err("Workspace or account changed.".into());
    }
    Ok(profile)
}

#[tauri::command]
pub async fn agent_capture_source(
    app: AppHandle,
    scope_token: String,
    input: CaptureInput,
) -> Result<Source, String> {
    let profile = checked_scope(&app, &scope_token)?;
    let source = match input {
        CaptureInput::Paste { text, title } => capture_paste(&text, title.as_deref()),
        CaptureInput::Clip { text, title, url } => capture_clip(&text, &title, &url),
        CaptureInput::Url { url, web_access } => {
            capture_url(&url, web_access, profile.research).await
        }
        CaptureInput::Pdf {} => capture_pdf(&app, &scope_token).await,
    };
    checked_scope(&app, &scope_token)?;
    source
}

#[cfg(target_os = "macos")]
async fn capture_pdf(app: &AppHandle, scope_token: &str) -> Result<Source, String> {
    use tauri_plugin_dialog::DialogExt;

    let (send, received) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose a PDF source")
        .add_filter("PDF", &["pdf"])
        .pick_file(move |selection| {
            let _ = send.send(selection);
        });
    let selected = received
        .await
        .map_err(|_| "Couldn't open the PDF picker.")?;
    let path = selected
        .ok_or("PDF selection canceled.")?
        .into_path()
        .map_err(|_| "Choose a local PDF file.")?;
    checked_scope(app, scope_token)?;
    tauri::async_runtime::spawn_blocking(move || pdf::read_selected_file(&path))
        .await
        .map_err(|_| "Couldn't read the PDF.")?
}

#[cfg(not(target_os = "macos"))]
async fn capture_pdf(_app: &AppHandle, _scope_token: &str) -> Result<Source, String> {
    Err("PDF capture is available on macOS. You can paste an excerpt here.".into())
}

#[cfg(target_os = "macos")]
mod pdf {
    use super::{Source, SourceKind};
    use objc2::msg_send;
    use objc2::rc::{autoreleasepool, Allocated, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::{NSData, NSString};
    use std::fs::File;
    use std::io::Read;
    use std::path::Path;

    #[link(name = "PDFKit", kind = "framework")]
    extern "C" {}

    const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;

    pub(super) fn read_selected_file(path: &Path) -> Result<Source, String> {
        let read_error = |_| "Couldn't read the selected PDF.";
        let title = path
            .file_name()
            .ok_or("Choose a local PDF file.")?
            .to_string_lossy();
        if !path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
        {
            return Err("Choose a PDF file.".into());
        }
        let metadata = path.metadata().map_err(read_error)?;
        if !metadata.is_file() {
            return Err("Choose a regular PDF file.".into());
        }
        if metadata.len() > MAX_FILE_BYTES {
            return Err("Choose a PDF under 20 MB or paste an excerpt.".into());
        }
        let file = File::open(path).map_err(read_error)?;
        if !file.metadata().map_err(read_error)?.is_file() {
            return Err("Choose a regular PDF file.".into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(read_error)?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err("Choose a PDF under 20 MB or paste an excerpt.".into());
        }
        let (text, truncated) = extract_text(&bytes)?;
        Source::new(
            SourceKind::Pdf,
            &title,
            &text,
            None,
            truncated,
            Some(&bytes),
        )
    }

    fn extract_text(bytes: &[u8]) -> Result<(String, bool), String> {
        if !bytes[..1024.min(bytes.len())]
            .windows(5)
            .any(|window| window == b"%PDF-")
        {
            return Err("That file is not a PDF.".into());
        }
        autoreleasepool(|_| {
            let class = AnyClass::get(c"PDFDocument").ok_or("PDFKit is unavailable.")?;
            let data = NSData::with_bytes(bytes);
            let allocated: Allocated<AnyObject> = unsafe { msg_send![class, alloc] };
            let document: Option<Retained<AnyObject>> =
                unsafe { msg_send![allocated, initWithData: &*data] };
            let document = document.ok_or("Couldn't open that PDF.")?;
            let locked: bool = unsafe { msg_send![&*document, isLocked] };
            if locked {
                return Err("That PDF is password protected.".into());
            }
            let copying: bool = unsafe { msg_send![&*document, allowsCopying] };
            if !copying {
                return Err("That PDF restricts text copying.".into());
            }

            let count: usize = unsafe { msg_send![&*document, pageCount] };
            let mut missing_text = false;
            let mut text = String::new();
            for index in 0..count {
                let page_text = autoreleasepool(|_| {
                    let page: Option<Retained<AnyObject>> =
                        unsafe { msg_send![&*document, pageAtIndex: index] };
                    let page =
                        page.ok_or_else(|| format!("Couldn't read PDF page {}.", index + 1))?;
                    let string: Option<Retained<NSString>> = unsafe { msg_send![&*page, string] };
                    Ok::<_, String>(string.map(|string| string.to_string()))
                })?;
                let Some(excerpt) = page_text
                    .as_deref()
                    .map(str::trim)
                    .filter(|excerpt| !excerpt.is_empty())
                else {
                    // PDFKit cannot distinguish a blank page from an image-only scan here.
                    missing_text = true;
                    continue;
                };
                let separator = if text.is_empty() { "" } else { "\n\n" };
                Source::check_text_size(text.len() + separator.len() + excerpt.len())?;
                text.push_str(separator);
                text.push_str(excerpt);
            }
            if text.is_empty() {
                return Err("No selectable text was found in the PDF pages read.".into());
            }
            Ok((text, missing_text))
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::fmt::Write;

        fn pdf_with_pages(pages: &[&str]) -> Vec<u8> {
            let kids = (0..pages.len())
                .map(|i| format!("{} 0 R", 4 + 2 * i))
                .collect::<Vec<_>>()
                .join(" ");
            let mut objects = vec![
                "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
                format!("<< /Type /Pages /Kids [{kids}] /Count {} >>", pages.len()),
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
            ];
            for text in pages {
                let stream = format!("BT /F1 20 Tf 20 20 Td ({text}) Tj ET\n");
                let contents = objects.len() + 2;
                objects.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {contents} 0 R >>"));
                objects.push(format!(
                    "<< /Length {} >>\nstream\n{stream}endstream",
                    stream.len()
                ));
            }
            let mut pdf = "%PDF-1.4\n".to_string();
            let mut offsets = Vec::new();
            for (index, object) in objects.iter().enumerate() {
                offsets.push(pdf.len());
                write!(pdf, "{} 0 obj\n{object}\nendobj\n", index + 1).unwrap();
            }
            let xref = pdf.len();
            let size = objects.len() + 1;
            pdf.push_str(&format!("xref\n0 {size}\n0000000000 65535 f \n"));
            for offset in offsets {
                writeln!(pdf, "{offset:010} 00000 n ").unwrap();
            }
            write!(
                pdf,
                "trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
            )
            .unwrap();
            pdf.into_bytes()
        }

        #[test]
        fn pdfkit_extracts_selectable_text_and_refuses_empty_or_non_pdf_input() {
            let bytes = pdf_with_pages(&["Source excerpt"]);
            assert_eq!(
                extract_text(&bytes).unwrap(),
                ("Source excerpt".into(), false)
            );
            assert!(extract_text(&pdf_with_pages(&[""]))
                .unwrap_err()
                .contains("selectable text"));
            assert_eq!(
                extract_text(&pdf_with_pages(&["Before", "", "After"])).unwrap(),
                ("Before\n\nAfter".into(), true)
            );
            assert!(extract_text(b"renamed text file")
                .unwrap_err()
                .contains("not a PDF"));
        }

        #[test]
        fn pdfkit_includes_evidence_after_the_first_two_hundred_pages() {
            let mut pages = vec!["Earlier evidence"; 200];
            pages.push("The correction");
            let (text, partial) = extract_text(&pdf_with_pages(&pages)).unwrap();
            assert!(!partial);
            assert_eq!(text, pages.join("\n\n"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_value};

    #[test]
    fn clips_preserve_attribution_without_claiming_a_page_was_read() {
        let clip = capture_clip("Sentences.", "Author", "https://example.org/post/1").unwrap();
        let other = capture_clip("Sentences.", "Author", "https://example.org/post/2").unwrap();
        assert_ne!(clip.id, other.id);
        assert!(matches!(clip.kind, SourceKind::Paste));
        assert_eq!(clip.origin.as_deref(), Some("https://example.org/post/1"));
        assert_eq!(clip.text, "Sentences.");
        assert_eq!(other.title, "Author");
        for url in ["file:///notes", "https://user:pw@example.com", "javascript:alert(0)"] {
            assert!(capture_clip("Text", "", url).is_err());
        }
    }

    #[test]
    fn capture_ipc_requires_explicit_web_access_and_takes_no_pdf_path() {
        assert!(matches!(
            serde_json::from_value::<CaptureInput>(
                json!({"kind":"url","url":"https://example.com","webAccess":true})
            ),
            Ok(CaptureInput::Url {
                web_access: true,
                ..
            })
        ));
        assert!(serde_json::from_value::<CaptureInput>(
            json!({"kind":"url","url":"https://example.com"})
        )
        .is_err());
        assert!(serde_json::from_value::<CaptureInput>(
            json!({"kind":"pdf","path":"/tmp/input.pdf"})
        )
        .is_err());
        assert!(matches!(
            serde_json::from_value::<CaptureInput>(json!({"kind":"pdf"})),
            Ok(CaptureInput::Pdf {})
        ));
    }

    #[test]
    fn paste_identity_is_stable_and_preserves_multibyte_evidence_at_the_end() {
        let opening = "a".repeat(123_999);
        let text = format!("{opening}📝first");
        let first = capture_paste(&text, None).unwrap();
        let named = capture_paste(&text, Some("Renamed")).unwrap();
        let other = capture_paste(&format!("{opening}📝second"), None).unwrap();
        assert_eq!(first.id, named.id);
        assert_ne!(first.id, other.id);
        assert_eq!(first.text, text);
        let source = to_value(first).unwrap();
        assert_eq!(source["kind"], "paste");
        assert_eq!(source["title"], "Pasted excerpt");
        assert_eq!(source["truncated"], false);
        assert!(source.get("origin").is_none());
        assert!(
            chrono::DateTime::parse_from_rfc3339(source["capturedAt"].as_str().unwrap()).is_ok()
        );
        assert!(capture_paste(" \n ", None).is_err());
        assert!(capture_paste(&"a".repeat(MAX_TEXT_BYTES + 1), None).is_err());
    }

    #[test]
    fn web_capture_keeps_the_final_origin_and_all_readable_text_or_fails() {
        let markdown = format!("{}\n\nCorrection at the end", "intro ".repeat(20_000));
        let source = capture_page(web::Page {
            url: web::http_url("https://example.com/final").unwrap(),
            title: None,
            markdown: markdown.clone(),
            truncated: false,
        })
        .unwrap();
        assert!(source.id.starts_with("url-"));
        assert_eq!(source.origin.as_deref(), Some("https://example.com/final"));
        assert_eq!(source.title, "example.com");
        assert!(!source.truncated);
        assert_eq!(source.text, markdown);
        assert!(capture_page(web::Page {
            url: web::http_url("https://example.com/final").unwrap(),
            title: None,
            markdown,
            truncated: true,
        })
        .err()
        .unwrap()
        .contains("incomplete"));
    }

    #[tokio::test]
    async fn web_capture_requires_both_grants_and_rejects_local_addresses() {
        let address = "http://127.0.0.1/";
        assert!(capture_url(address, false, true)
            .await
            .err()
            .unwrap()
            .contains("Turn on web access"));
        assert!(capture_url(address, true, false)
            .await
            .err()
            .unwrap()
            .contains("disabled for this workspace"));
        assert!(capture_url(address, true, true)
            .await
            .err()
            .unwrap()
            .contains("only reads public"));
    }
}
