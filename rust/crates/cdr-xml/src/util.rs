//! Lightweight XML helpers.

use cdr_core::{Error, Result};
use quick_xml::Reader;
use quick_xml::events::Event;
use std::collections::BTreeMap;

/// Extract text contents for selected local element names.
///
/// Namespace prefixes are ignored (`cdr:AppVersion` → `AppVersion`).
pub fn collect_text_by_local_name(xml: &str, names: &[&str]) -> Result<BTreeMap<String, String>> {
    let wanted: std::collections::HashSet<&str> = names.iter().copied().collect();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut out = BTreeMap::new();
    let mut buf = Vec::new();
    let mut current: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                let local = local_name(e.name().as_ref());
                if wanted.contains(local.as_str()) {
                    current = Some(local);
                }
            }
            Ok(Event::Text(t)) => {
                if let Some(key) = current.take() {
                    let text = t
                        .unescape()
                        .map_err(|e| Error::Xml(e.to_string()))?
                        .into_owned();
                    out.entry(key).or_insert(text);
                }
            }
            Ok(Event::End(_)) => {
                current = None;
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(Error::Xml(e.to_string())),
            _ => {}
        }
        buf.clear();
    }

    Ok(out)
}

/// Collect text values for every occurrence of a local name (e.g. font list).
#[allow(dead_code)]
pub fn collect_all_text(xml: &str, local: &str) -> Result<Vec<String>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut out = Vec::new();
    let mut buf = Vec::new();
    let mut capture = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                capture = local_name(e.name().as_ref()) == local;
            }
            Ok(Event::Text(t)) if capture => {
                let text = t
                    .unescape()
                    .map_err(|e| Error::Xml(e.to_string()))?
                    .into_owned();
                if !text.is_empty() {
                    out.push(text);
                }
                capture = false;
            }
            Ok(Event::End(_)) => capture = false,
            Ok(Event::Eof) => break,
            Err(e) => return Err(Error::Xml(e.to_string())),
            _ => {}
        }
        buf.clear();
    }

    Ok(out)
}

/// Return local name for `prefix:local` or bare `local`.
pub fn local_name(name: &[u8]) -> String {
    let s = String::from_utf8_lossy(name);
    match s.rsplit_once(':') {
        Some((_, local)) => local.to_owned(),
        None => s.into_owned(),
    }
}

/// Parse attributes of the first element with the given local name.
#[allow(dead_code)]
pub fn first_element_attrs(xml: &str, local: &str) -> Result<Option<BTreeMap<String, String>>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                if local_name(e.name().as_ref()) == local {
                    let mut map = BTreeMap::new();
                    for attr in e.attributes().flatten() {
                        let key = local_name(attr.key.as_ref());
                        let value = attr
                            .unescape_value()
                            .map_err(|err| Error::Xml(err.to_string()))?
                            .into_owned();
                        map.insert(key, value);
                    }
                    return Ok(Some(map));
                }
            }
            Ok(Event::Eof) => return Ok(None),
            Err(e) => return Err(Error::Xml(e.to_string())),
            _ => {}
        }
        buf.clear();
    }
}
