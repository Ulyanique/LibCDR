//! UTF-16LE helpers for Corel payload blobs.

/// Read a NUL-terminated UTF-16LE string from `data[offset..)`, stopping at
/// `max_bytes` (byte length of the slot).
pub fn read_utf16le_z(data: &[u8], offset: usize, max_bytes: usize) -> Option<String> {
    if offset >= data.len() || max_bytes < 2 {
        return None;
    }
    let end = (offset + max_bytes).min(data.len());
    if end.saturating_sub(offset) < 2 {
        return None;
    }
    let mut chars = Vec::new();
    let mut i = offset;
    while i + 1 < end {
        let code = u16::from_le_bytes([data[i], data[i + 1]]);
        if code == 0 {
            break;
        }
        chars.push(code);
        i += 2;
    }
    if chars.is_empty() {
        return None;
    }
    Some(String::from_utf16_lossy(&chars))
}

/// Extract printable UTF-16LE runs (`min_chars` or longer).
pub fn extract_utf16le_strings(data: &[u8], min_chars: usize) -> Vec<String> {
    let min_chars = min_chars.max(1);
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 1 < data.len() {
        let mut codes = Vec::new();
        let mut j = i;
        while j + 1 < data.len() {
            let code = u16::from_le_bytes([data[j], data[j + 1]]);
            let printable = (0x20..=0x7e).contains(&code)
                || (0x00A0..=0x024F).contains(&code)
                || (0x0400..=0x04FF).contains(&code); // Cyrillic
            if code == 0 || !printable {
                break;
            }
            codes.push(code);
            j += 2;
        }
        if codes.len() >= min_chars {
            out.push(String::from_utf16_lossy(&codes));
            i = j + 2;
        } else {
            i += 1;
        }
    }
    out
}
