/**
 * cdr-rs C ABI — language-agnostic entry point.
 *
 * Link against libcdr_ffi (cdr_ffi.dll / libcdr_ffi.so / libcdr_ffi.dylib).
 * All strings are UTF-8. Free heap strings with cdr_string_free.
 *
 * Version: 0.1.0
 */
#ifndef CDR_RS_CDR_H
#define CDR_RS_CDR_H

#ifdef __cplusplus
extern "C" {
#endif

#include <stdint.h>

#if defined(_WIN32) && defined(CDR_FFI_DLL)
#  ifdef CDR_FFI_BUILD
#    define CDR_API __declspec(dllexport)
#  else
#    define CDR_API __declspec(dllimport)
#  endif
#else
#  define CDR_API
#endif

/** Status codes returned by mutating / status APIs. */
enum {
    CDR_OK = 0,
    CDR_ERR_INVALID_ARGUMENT = 1,
    CDR_ERR_IO = 2,
    CDR_ERR_INVALID_ARCHIVE = 3,
    CDR_ERR_INTERNAL = 4
};

/** Opaque Document Graph handle. */
typedef struct CdrDocument CdrDocument;

/** Library version string (static; do not free). */
CDR_API const char *cdr_version(void);

/**
 * Last error message for this thread (static TLS; do not free).
 * Valid until the next API call that sets/clears an error. May be NULL.
 */
CDR_API const char *cdr_last_error(void);

/** Free a heap string returned by this library. NULL is a no-op. */
CDR_API void cdr_string_free(char *s);

/** Open a .cdr file. Returns NULL on failure (see cdr_last_error). */
CDR_API CdrDocument *cdr_document_open(const char *path);

/** Free a document handle. NULL is a no-op. */
CDR_API void cdr_document_free(CdrDocument *doc);

/** Page count, or -1 on error. */
CDR_API int cdr_document_page_count(const CdrDocument *doc);

/** Object count (includes group children), or -1 on error. */
CDR_API int cdr_document_object_count(const CdrDocument *doc);

/** Human summary. Caller frees with cdr_string_free. */
CDR_API char *cdr_document_summary(const CdrDocument *doc);

/** Document Graph JSON. Caller frees with cdr_string_free. */
CDR_API char *cdr_document_export_json(const CdrDocument *doc);

/**
 * SVG preview. page is 1-based; pass 0 for all pages.
 * Caller frees with cdr_string_free.
 */
CDR_API char *cdr_document_export_svg(const CdrDocument *doc, int page);

/** Archive info JSON (container only). Caller frees with cdr_string_free. */
CDR_API char *cdr_archive_info_json(const char *path);

/** ZIP/ZCF payload rewrite (container round-trip). Returns CDR_OK on success. */
CDR_API int cdr_archive_rewrite(const char *source, const char *destination);

/**
 * Write document via Document Graph API (lossless container rewrite today).
 * Returns CDR_OK on success.
 */
CDR_API int cdr_document_write(const CdrDocument *doc, const char *destination);

#ifdef __cplusplus
}
#endif

#endif /* CDR_RS_CDR_H */
