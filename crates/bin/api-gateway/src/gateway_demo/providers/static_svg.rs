use std::{collections::HashMap, sync::LazyLock};

use quick_xml::{events::{BytesStart, Event}, Reader};
use regex::Regex;

const NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
const MAX_DEPTH: usize = 32;
const MAX_ELEMENTS: usize = 20_000;
const MAX_ATTRIBUTES: usize = 32;
const MAX_GEOMETRY_TOKENS: usize = 350_000;
const MAX_EDGE: u32 = 2048;
static XML_DECLARATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r#"^xml[ \r\n\t]+version[ \r\n\t]*=[ \r\n\t]*(?:"1\.0"|'1\.0')(?:[ \r\n\t]+encoding[ \r\n\t]*=[ \r\n\t]*(?:"(?i:utf-8)"|'(?i:utf-8)'))?(?:[ \r\n\t]+standalone[ \r\n\t]*=[ \r\n\t]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \r\n\t]*$"#,
).expect("valid XML declaration pattern"));
static PATH_NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?",
).expect("valid SVG number pattern"));

#[derive(Clone, Copy, Eq, PartialEq)]
enum Element {
    Root, Group, Defs, Path, Rect, Circle, Ellipse, Line, Polygon, Polyline,
    Clip, Linear, Radial, Stop, Title, Description,
}

impl Element {
    fn parse(name: &[u8]) -> Option<Self> {
        Some(match name {
            b"svg" => Self::Root,
            b"g" => Self::Group,
            b"defs" => Self::Defs,
            b"path" => Self::Path,
            b"rect" => Self::Rect,
            b"circle" => Self::Circle,
            b"ellipse" => Self::Ellipse,
            b"line" => Self::Line,
            b"polygon" => Self::Polygon,
            b"polyline" => Self::Polyline,
            b"clipPath" => Self::Clip,
            b"linearGradient" => Self::Linear,
            b"radialGradient" => Self::Radial,
            b"stop" => Self::Stop,
            b"title" => Self::Title,
            b"desc" => Self::Description,
            _ => return None,
        })
    }

    fn geometry(self) -> bool {
        matches!(self, Self::Path | Self::Rect | Self::Circle | Self::Ellipse
            | Self::Line | Self::Polygon | Self::Polyline)
    }

    fn allowed_in(self, parent: Option<Self>) -> bool {
        match parent {
            None => self == Self::Root,
            Some(Self::Root | Self::Group) =>
                self.geometry() || matches!(self, Self::Group | Self::Defs | Self::Title | Self::Description),
            Some(Self::Defs) => matches!(self, Self::Clip | Self::Linear | Self::Radial),
            Some(Self::Clip) => self.geometry() || self == Self::Group,
            Some(Self::Linear | Self::Radial) => self == Self::Stop,
            Some(parent) if parent.geometry() => matches!(self, Self::Title | Self::Description),
            _ => false,
        }
    }
}

#[derive(Default)]
struct Document {
    ancestry: Vec<Element>,
    named: HashMap<String, Element>,
    references: Vec<(String, bool)>,
    namespace: bool,
    width: Option<u32>,
    height: Option<u32>,
    viewbox: Option<(u32, u32)>,
    elements: usize,
    geometry_tokens: usize,
}

pub(super) fn dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.is_empty() || bytes.len() > super::super::artifacts::MAX_BYTES {
        return None;
    }
    let markup = std::str::from_utf8(bytes).ok()?;
    let markup = markup.strip_prefix('\u{feff}').unwrap_or(markup);
    if markup.chars().any(|ch| (ch < ' ' && !matches!(ch, '\t' | '\n' | '\r')) || matches!(ch, '\u{fffe}' | '\u{ffff}')) {
        return None;
    }
    let mut input = Reader::from_str(markup);
    input.config_mut().check_comments = true;
    let mut document = Document::default();
    let mut declaration = false;
    loop {
        let event = input.read_event().ok()?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let element = Element::parse(tag.name().as_ref())?;
                document.element(tag, element)?;
                if matches!(event, Event::Start(_)) {
                    document.ancestry.push(element);
                }
            }
            Event::End(_) => { document.ancestry.pop()?; }
            Event::Text(text) => {
                let text = text.as_ref();
                if text.contains(&b'&') ||
                    (!text.iter().all(u8::is_ascii_whitespace)
                        && !(text.len() <= 4096 && document.ancestry.last().is_some_and(|parent|
                            matches!(parent, Element::Title | Element::Description))))
                {
                    return None;
                }
            }
            Event::Decl(value) if !declaration && document.elements == 0 => {
                if !XML_DECLARATION.is_match(std::str::from_utf8(value.as_ref()).ok()?) {
                    return None;
                }
                declaration = true;
            }
            Event::Comment(_) => (),
            Event::Eof => break,
            _ => return None,
        }
    }
    if !document.namespace || !document.ancestry.is_empty() || !document.references.iter().all(|(id, clip)| {
        document.named.get(id).is_some_and(|kind| if *clip {
            *kind == Element::Clip
        } else {
            matches!(kind, Element::Linear | Element::Radial)
        })
    }) {
        return None;
    }
    match (document.width, document.height) {
        (Some(width), Some(height)) => Some((width, height)),
        (None, None) => document.viewbox,
        _ => None,
    }
}

impl Document {
    fn element(&mut self, tag: &BytesStart<'_>, element: Element) -> Option<()> {
        self.elements += 1;
        if self.elements > MAX_ELEMENTS || self.ancestry.len() >= MAX_DEPTH
            || !element.allowed_in(self.ancestry.last().copied()) || (element == Element::Root && self.elements != 1)
        {
            return None;
        }
        for (index, attribute) in tag.attributes().enumerate() {
            if index >= MAX_ATTRIBUTES {
                return None;
            }
            let attribute = attribute.ok()?;
            let value = std::str::from_utf8(attribute.value.as_ref()).ok()?;
            if value.contains('&') {
                return None;
            }
            self.attribute(element, attribute.key.as_ref(), value.trim())?;
        }
        Some(())
    }

    fn attribute(&mut self, element: Element, name: &[u8], value: &str) -> Option<()> {
        use Element::*;
        let valid = match (element, name) {
            (Root, b"xmlns") => {
                self.namespace = value == NS;
                self.namespace
            }
            (Root, b"xmlns:xlink") => value == XLINK_NS,
            (Root, b"version") => matches!(value, "1.0" | "1.1" | "2.0"),
            (Root, b"width") => {
                self.width = edge(number(value.strip_suffix("px").unwrap_or(value))?);
                self.width.is_some()
            }
            (Root, b"height") => {
                self.height = edge(number(value.strip_suffix("px").unwrap_or(value))?);
                self.height.is_some()
            }
            (Root, b"viewBox") => {
                let dimensions = numbers(value, 4)?;
                let [_, _, width, height] = dimensions.as_slice() else { return None; };
                self.viewbox = edge(*width).zip(edge(*height));
                *width > 0.0 && *height > 0.0
            }
            (_, b"id") => identifier(value) && self.named.insert(value.to_owned(), element).is_none(),
            (Path, b"d") | (Polygon | Polyline, b"points") => {
                self.geometry_tokens += geometry_tokens(value, element == Path)?;
                self.geometry_tokens <= MAX_GEOMETRY_TOKENS
            }
            (Rect, b"x" | b"y" | b"width" | b"height" | b"rx" | b"ry")
            | (Circle, b"cx" | b"cy" | b"r")
            | (Ellipse, b"cx" | b"cy" | b"rx" | b"ry")
            | (Line | Linear, b"x1" | b"x2" | b"y1" | b"y2")
            | (Radial, b"cx" | b"cy" | b"r" | b"fx" | b"fy" | b"fr")
            | (Stop, b"offset")
            | (_, b"opacity" | b"fill-opacity" | b"stroke-opacity" | b"stroke-width" | b"stroke-dashoffset")
            | (Stop, b"stop-opacity") => length(value),
            (Clip, b"clipPathUnits") | (Linear | Radial, b"gradientUnits") =>
                matches!(value, "objectBoundingBox" | "userSpaceOnUse"),
            (Linear | Radial, b"spreadMethod") => matches!(value, "pad" | "reflect" | "repeat"),
            (Linear | Radial, b"gradientTransform") | (_, b"transform") => transform(value),
            (Stop, b"stop-color") | (_, b"color") => color(value),
            (_, b"fill" | b"stroke") => color(value) || self.reference(value, false),
            (_, b"clip-path") => value == "none" || self.reference(value, true),
            (_, b"fill-rule" | b"clip-rule") => matches!(value, "nonzero" | "evenodd"),
            (_, b"stroke-linejoin") => matches!(value, "miter" | "round" | "bevel"),
            (_, b"stroke-linecap") => matches!(value, "butt" | "round" | "square"),
            (_, b"stroke-miterlimit") => number(value).is_some(),
            (_, b"stroke-dasharray") => value == "none" || numbers(value, 32).is_some(),
            (_, b"vector-effect") => matches!(value, "none" | "non-scaling-stroke"),
            _ => false,
        };
        valid.then_some(())
    }

    fn reference(&mut self, value: &str, clip: bool) -> bool {
        if self.ancestry.contains(&Element::Defs) {
            return false;
        }
        let Some(id) = value.strip_prefix("url(#").and_then(|value| value.strip_suffix(')')).filter(|value| identifier(value)) else {
            return false;
        };
        self.references.push((id.to_owned(), clip));
        true
    }
}

fn identifier(value: &str) -> bool {
    value.len() <= 64 && value.as_bytes().first().is_some_and(|ch| ch.is_ascii_alphabetic() || *ch == b'_')
        && value.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_' | b'.' | b':'))
}

fn numeric_byte(ch: u8) -> bool {
    ch.is_ascii_digit() || ch.is_ascii_whitespace() || matches!(ch, b'e' | b'E' | b'.' | b'+' | b'-' | b',')
}

fn geometry_tokens(mut value: &str, commands: bool) -> Option<usize> {
    let mut count = 0;
    while !value.is_empty() {
        value = value.trim_start_matches(|ch: char| ch.is_ascii_whitespace() || ch == ',');
        let Some(&first) = value.as_bytes().first() else { break; };
        if count >= MAX_GEOMETRY_TOKENS {
            return None;
        }
        if commands && b"AaCcHhLlMmQqSsTtVvZz".contains(&first) {
            value = &value[1..];
        } else {
            let found = PATH_NUMBER.find(value)?.as_str();
            number(found)?;
            value = &value[found.len()..];
        }
        count += 1;
    }
    (count > 0).then_some(count)
}

fn number(value: &str) -> Option<f64> {
    if value.is_empty() || value.len() > 48 || !value.bytes().all(numeric_byte) {
        return None;
    }
    let parsed = value.parse::<f64>().ok()?;
    (parsed.is_finite() && parsed.abs() <= 1_000_000.0).then_some(parsed)
}

fn numbers(value: &str, limit: usize) -> Option<Vec<f64>> {
    let mut result = Vec::new();
    for item in value.split(|ch: char| ch.is_ascii_whitespace() || ch == ',').filter(|item| !item.is_empty()) {
        if result.len() >= limit {
            return None;
        }
        result.push(number(item)?);
    }
    (!result.is_empty()).then_some(result)
}

fn edge(value: f64) -> Option<u32> {
    (value.fract() == 0.0 && (1.0..=f64::from(MAX_EDGE)).contains(&value)).then_some(value as u32)
}

fn length(value: &str) -> bool {
    number(value.strip_suffix('%').or_else(|| value.strip_suffix("px")).unwrap_or(value)).is_some()
}

fn color(value: &str) -> bool {
    if let Some(hex) = value.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|byte| byte.is_ascii_hexdigit());
    }
    if let Some(rgb) = value.strip_prefix("rgb(").or_else(|| value.strip_prefix("rgba("))
        .and_then(|value| value.strip_suffix(')'))
    {
        return rgb.len() <= 64 && !rgb.is_empty() && rgb.bytes().all(|ch| numeric_byte(ch) || ch == b'%');
    }
    (1..=24).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphabetic())
}

fn transform(mut value: &str) -> bool {
    if value.is_empty() || value.len() > 1024 {
        return false;
    }
    while let Some((entry, remaining)) = value.split_once(')') {
        let Some((name, arguments)) = entry.split_once('(') else { return false; };
        if !matches!(name.trim(), "matrix" | "translate" | "scale" | "rotate" | "skewX" | "skewY")
            || numbers(arguments, 6).is_none()
        {
            return false;
        }
        value = remaining.trim_start_matches(|ch: char| ch.is_ascii_whitespace() || ch == ',');
    }
    value.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_static_layered_vectors_including_local_paint() {
        let markup = br##"<?xml version="1.0" encoding="UTF-8"?>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 768">
              <defs>
                <linearGradient id="ink"><stop offset="0%" stop-color="#234"/><stop offset="100%" stop-color="#fea"/></linearGradient>
                <clipPath id="frame"><rect width="1024" height="768"/></clipPath>
              </defs>
              <g clip-path="url(#frame)"><path fill="url(#ink)" d="M0,0 L50.5,80z"/></g>
            </svg>"##;
        assert_eq!(dimensions(markup), Some((1024, 768)));
    }

    #[test]
    fn rejects_dynamic_external_and_ambiguous_documents() {
        for fragment in [
            r#"<script>alert(1)</script>"#,
            r#"<foreignObject />"#,
            r#"<image href="https://example.test/x"/>"#,
            r#"<path d="M1 2" onclick="alert(1)"/>"#,
            r#"<rect style="fill:red"/>"#,
            r#"<g xml:base="https://example.test"/>"#,
            r#"<path fill="url(https://example.test/a)" d="M1 2"/>"#,
            r#"<path fill="url(#missing)" d="M1 2"/>"#,
            r#"<path fill="&#x75;rl(#missing)" d="M1 2"/>"#,
            r#"<g xmlns="http://example.test/alternate-ns"/>"#,
            r#"<path d="M1e999 2"/>"#,
            r#"<title><![CDATA[unsafe]]></title>"#,
            r#"<rect x="1" x="2"/>"#,
            r#"<defs><clipPath id="cycle"><g clip-path="url(#cycle)"/></clipPath></defs>"#,
        ] {
            let input = format!(r#"<svg xmlns="{NS}" width="32" height="32">{fragment}</svg>"#);
            assert!(dimensions(input.as_bytes()).is_none(), "{fragment}");
        }
        let doctype = br#"<!DOCTYPE svg [<!ENTITY path 'M1 2'>]><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#;
        assert!(dimensions(doctype).is_none());
        assert!(dimensions(br#"<?xml version="1.0" encoding="ISO-8859-1"?><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#).is_none());
        assert!(dimensions(br#"<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="4096"/>"#).is_none());
        assert!(dimensions(br#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><g></svg>"#).is_none());
    }
}
