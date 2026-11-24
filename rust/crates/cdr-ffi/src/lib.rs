//! C ABI for `cdr-rs`.
//!
//! This crate is the **only** supported bridge to other languages.
//! Keep the surface small, UTF-8, and based on opaque handles + JSON.

#![deny(missing_docs)]
// FFI requires `unsafe`; keep it confined to this crate.
#![allow(unsafe_code)]
// C ABI functions take raw pointers by design; safety is documented for callers.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

use cdr_container::{Archive, rewrite_archive};
use cdr_export_json::{archive_info_to_json, document_to_json};
use cdr_export_svg::{SvgExportOptions, document_to_svg};
use cdr_model::Document;
use std::cell::RefCell;
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_int};
use std::path::Path;
use std::ptr;

/// Success.
pub const CDR_OK: c_int = 0;
/// Null / empty / invalid argument.
pub const CDR_ERR_INVALID_ARGUMENT: c_int = 1;
/// Filesystem or I/O failure.
pub const CDR_ERR_IO: c_int = 2;
/// Archive / format validation failure.
pub const CDR_ERR_INVALID_ARCHIVE: c_int = 3;
/// Unexpected internal error.
pub const CDR_ERR_INTERNAL: c_int = 4;

thread_local! {
    /// Last error as a durable CString; pointer valid until the next error/clear.
    static LAST_ERROR_C: RefCell<Option<CString>> = const { RefCell::new(None) };
}

fn set_error(msg: impl Into<String>) {
    let msg = msg.into();
    LAST_ERROR_C.with(|slot| {
        *slot.borrow_mut() = CString::new(msg).ok();
    });
}

fn clear_error() {
    LAST_ERROR_C.with(|slot| {
        *slot.borrow_mut() = None;
    });
}

fn c_path<'a>(ptr: *const c_char) -> Result<&'a Path, c_int> {
    if ptr.is_null() {
        set_error("null path");
        return Err(CDR_ERR_INVALID_ARGUMENT);
    }
    // SAFETY: caller must pass a valid NUL-terminated UTF-8 C string.
    let s = unsafe { CStr::from_ptr(ptr) };
    let s = match s.to_str() {
        Ok(v) => v,
        Err(err) => {
            set_error(format!("path is not UTF-8: {err}"));
            return Err(CDR_ERR_INVALID_ARGUMENT);
        }
    };
    if s.is_empty() {
        set_error("empty path");
        return Err(CDR_ERR_INVALID_ARGUMENT);
    }
    Ok(Path::new(s))
}

fn alloc_cstring(s: impl Into<Vec<u8>>) -> Result<*mut c_char, c_int> {
    match CString::new(s) {
        Ok(c) => Ok(c.into_raw()),
        Err(_) => {
            set_error("string contains interior NUL");
            Err(CDR_ERR_INTERNAL)
        }
    }
}

fn map_open_err(err: impl std::fmt::Display) -> c_int {
    let msg = err.to_string();
    let code = if msg.contains("ZIP") || msg.contains("mimetype") || msg.contains("archive") {
        CDR_ERR_INVALID_ARCHIVE
    } else if msg.contains("os error")
        || msg.contains("No such file")
        || msg.contains("cannot find")
    {
        CDR_ERR_IO
    } else {
        CDR_ERR_INTERNAL
    };
    set_error(msg);
    code
}

/// Opaque Document Graph handle.
pub struct CdrDocument {
    doc: Document,
}

/// Library version string (`"0.1.0"`). Static; do not free.
#[unsafe(no_mangle)]
pub extern "C" fn cdr_version() -> *const c_char {
    c"0.1.0".as_ptr()
}

/// Thread-local last error message, or null. Do **not** free.
///
/// The pointer stays valid until the next API call that clears/sets an error.
#[unsafe(no_mangle)]
pub extern "C" fn cdr_last_error() -> *const c_char {
    LAST_ERROR_C.with(|slot| {
        slot.borrow()
            .as_ref()
            .map(|c| c.as_ptr())
            .unwrap_or(ptr::null())
    })
}

/// Free a string returned by this library (`cdr_document_*`, `cdr_archive_*`).
///
/// # Safety
/// `s` must be null or a pointer previously returned by this ABI.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cdr_string_free(s: *mut c_char) {
    if s.is_null() {
        return;
    }
    // SAFETY: paired with alloc_cstring / into_raw from this crate.
    drop(unsafe { CString::from_raw(s) });
}

/// Open a `.cdr` into a Document Graph handle.
///
/// On failure returns null; inspect [`cdr_last_error`].
#[unsafe(no_mangle)]
pub extern "C" fn cdr_document_open(path: *const c_char) -> *mut CdrDocument {
    clear_error();
    let path = match c_path(path) {
        Ok(p) => p,
        Err(_) => return ptr::null_mut(),
    };
    match Document::open(path) {
        Ok(doc) => Box::into_raw(Box::new(CdrDocument { doc })),
        Err(err) => {
            map_open_err(err);
            ptr::null_mut()
        }
    }
}

/// Free a document handle.
///
/// # Safety
/// `doc` must be null or a pointer from [`cdr_document_open`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cdr_document_free(doc: *mut CdrDocument) {
    if doc.is_null() {
        return;
    }
    // SAFETY: paired with Box::into_raw from cdr_document_open.
    drop(unsafe { Box::from_raw(doc) });
}

/// Number of pages, or `-1` on error.
#[unsafe(no_mangle)]
pub extern "C" fn cdr_document_page_count(doc: *const CdrDocument) -> c_int {
    clear_error();
    if doc.is_null() {
        set_error("null document");
        return -1;
    }
    // SAFETY: non-null opaque handle from this ABI.
    let doc = unsafe { &*doc };
    doc.doc.pages.len() as c_int
}

/// Approximate object count across all pages/layers (includes group children), or `-1`.
#[unsafe(no_mangle)]
pub extern "C" fn cdr_document_object_count(doc: *const CdrDocument) -> c_int {
    clear_error();
    if doc.is_null() {
        set_error("null document");
        return -1;
    }
    let doc = unsafe { &*doc };
    doc.doc.object_count() as c_int
}

/// Human summary string. Caller frees with [`cdr_string_free`].
#[unsafe(no_mangle)]
pub extern "C" fn cdr_document_summary(doc: *const CdrDocument) -> *mut c_char {
    clear_error();
    if doc.is_null() {
        set_error("null document");
        return ptr::null_mut();
    }
    let doc = unsafe { &*doc };
    match alloc_cstring(doc.doc.summary()) {
        Ok(p) => p,
        Err(_) => ptr::null_mut(),
    }
}

/// Document Graph as JSON. Caller frees with [`cdr_string_free`].
#[unsafe(no_mangle)]
pub extern "C" fn cdr_document_export_json(doc: *const CdrDocument) -> *mut c_char {
    clear_error();
    if doc.is_null() {
        set_error("null document");
        return ptr::null_mut();
    }
    let doc = unsafe { &*doc };
    match document_to_json(&doc.doc) {
        Ok(json) => match alloc_cstring(json) {
            Ok(p) => p,
            Err(_) => ptr::null_mut(),
        },
        Err(err) => {
            set_error(err.to_string());
            ptr::null_mut()
        }
    }
}

/// SVG preview. `page` is 1-based; pass `0` for all pages.
/// Caller frees with [`cdr_string_free`].
#[unsafe(no_mangle)]
pub extern "C" fn cdr_document_export_svg(doc: *const CdrDocument, page: c_int) -> *mut c_char {
    clear_error();
    if doc.is_null() {
        set_error("null document");
        return ptr::null_mut();
    }
    if page < 0 {
        set_error("page must be >= 0 (0 = all)");
        return ptr::null_mut();
    }
    let doc = unsafe { &*doc };
    let options = SvgExportOptions {
        page_index: if page == 0 { None } else { Some(page as u32) },
        ..SvgExportOptions::default()
    };
    let svg = document_to_svg(&doc.doc, &options);
    match alloc_cstring(svg) {
        Ok(p) => p,
        Err(_) => ptr::null_mut(),
    }
}

/// Archive info JSON (no Document Graph enrich). Caller frees with [`cdr_string_free`].
#[unsafe(no_mangle)]
pub extern "C" fn cdr_archive_info_json(path: *const c_char) -> *mut c_char {
    clear_error();
    let path = match c_path(path) {
        Ok(p) => p,
        Err(_) => return ptr::null_mut(),
    };
    match Archive::open(path) {
        Ok(archive) => match archive_info_to_json(&archive) {
            Ok(json) => match alloc_cstring(json) {
                Ok(p) => p,
                Err(_) => ptr::null_mut(),
            },
            Err(err) => {
                set_error(err.to_string());
                ptr::null_mut()
            }
        },
        Err(err) => {
            map_open_err(err);
            ptr::null_mut()
        }
    }
}

/// Container-level rewrite (ZIP payload round-trip). See `cdr rewrite`.
#[unsafe(no_mangle)]
pub extern "C" fn cdr_archive_rewrite(source: *const c_char, destination: *const c_char) -> c_int {
    clear_error();
    let source = match c_path(source) {
        Ok(p) => p,
        Err(code) => return code,
    };
    let destination = match c_path(destination) {
        Ok(p) => p,
        Err(code) => return code,
    };
    match rewrite_archive(source, destination) {
        Ok(_) => CDR_OK,
        Err(err) => map_open_err(err),
    }
}

/// Write via Document Graph API (`Document::write`). Lossless container today.
///
/// # Safety
/// `doc` must be null or a pointer from [`cdr_document_open`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cdr_document_write(
    doc: *const CdrDocument,
    destination: *const c_char,
) -> c_int {
    clear_error();
    if doc.is_null() {
        set_error("null document");
        return CDR_ERR_INVALID_ARGUMENT;
    }
    let destination = match c_path(destination) {
        Ok(p) => p,
        Err(code) => return code,
    };
    // SAFETY: non-null opaque handle from this ABI.
    let doc = unsafe { &*doc };
    match doc.doc.write(destination) {
        Ok(_) => CDR_OK,
        Err(err) => map_open_err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::path::PathBuf;

    fn sample(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../samples")
            .join(name)
    }

    #[test]
    fn opens_document_via_c_abi() {
        let path = sample("re02_rect.cdr");
        if !path.exists() {
            return;
        }
        let c_path = CString::new(path.to_str().unwrap()).unwrap();
        let doc = cdr_document_open(c_path.as_ptr());
        assert!(!doc.is_null(), "err={:?}", unsafe {
            if cdr_last_error().is_null() {
                None
            } else {
                Some(
                    CStr::from_ptr(cdr_last_error())
                        .to_string_lossy()
                        .into_owned(),
                )
            }
        });
        assert!(cdr_document_page_count(doc) >= 1);
        assert!(cdr_document_object_count(doc) >= 1);
        let summary = cdr_document_summary(doc);
        assert!(!summary.is_null());
        unsafe {
            cdr_string_free(summary);
            cdr_document_free(doc);
        }
    }

    #[test]
    fn export_json_and_svg() {
        let path = sample("re19_text_hello_only.cdr");
        if !path.exists() {
            return;
        }
        let c_path = CString::new(path.to_str().unwrap()).unwrap();
        let doc = cdr_document_open(c_path.as_ptr());
        assert!(!doc.is_null());
        let json = cdr_document_export_json(doc);
        assert!(!json.is_null());
        let json_s = unsafe { CStr::from_ptr(json).to_string_lossy() };
        assert!(json_s.contains("Hello") || json_s.contains("pages"));
        let svg = cdr_document_export_svg(doc, 0);
        assert!(!svg.is_null());
        let svg_s = unsafe { CStr::from_ptr(svg).to_string_lossy() };
        assert!(svg_s.contains("<svg"));
        unsafe {
            cdr_string_free(json);
            cdr_string_free(svg);
            cdr_document_free(doc);
        }
    }

    #[test]
    fn rewrite_via_c_abi() {
        let src = sample("re02_rect.cdr");
        if !src.exists() {
            return;
        }
        let dst = std::env::temp_dir().join(format!("cdr-ffi-rewrite-{}.cdr", std::process::id()));
        let _ = std::fs::remove_file(&dst);
        let c_src = CString::new(src.to_str().unwrap()).unwrap();
        let c_dst = CString::new(dst.to_str().unwrap()).unwrap();
        let rc = cdr_archive_rewrite(c_src.as_ptr(), c_dst.as_ptr());
        assert_eq!(rc, CDR_OK, "err via last_error");
        assert!(dst.exists());
        let _ = std::fs::remove_file(&dst);
    }

    #[test]
    fn document_write_via_c_abi() {
        let src = sample("re19_text_hello_only.cdr");
        if !src.exists() {
            return;
        }
        let dst =
            std::env::temp_dir().join(format!("cdr-ffi-doc-write-{}.cdr", std::process::id()));
        let _ = std::fs::remove_file(&dst);
        let c_src = CString::new(src.to_str().unwrap()).unwrap();
        let c_dst = CString::new(dst.to_str().unwrap()).unwrap();
        let doc = cdr_document_open(c_src.as_ptr());
        assert!(!doc.is_null());
        let rc = unsafe { cdr_document_write(doc, c_dst.as_ptr()) };
        assert_eq!(rc, CDR_OK);
        assert!(dst.exists());
        unsafe {
            cdr_document_free(doc);
        }
        let _ = std::fs::remove_file(&dst);
    }
}
