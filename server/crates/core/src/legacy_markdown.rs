//! Existing content → Markdown (CONTRACT.md 7.5–7.7): the release migration, the browser-draft conversion endpoint and the
//! old API shapes.
//!
//! A pure module: no database, no I/O. It reads the three stored shapes and writes the one Markdown source of the
//! Markdown-first contract (PLAN.md M1, M3, M6, M7, M10):
//!
//! * Doc block JSON (`penfii.doc` v1: pages, templates, versions, ticket descriptions, browser v1 drafts) →
//!   [`doc_v1_to_markdown`];
//! * TipTap rich text (`{type:"doc"}`: comments, messages) → [`richtext_v1_to_markdown`];
//! * old literal text → [`escape_plain`] / [`plain_to_markdown`].
//!
//! A line break inside a text is always an explicit hard break (`\` + newline), so it survives the document context.
//!
//! Rules that never bend:
//!
//! * **Text, code, list and check state, table cell text, files and references are never lost.** Only presentation
//!   is (colour, background, underline, alignment, merged cells, preview size, blank paragraphs); each loss is
//!   counted in the [`Converted::losses`] of that document so the migration can report it.
//! * **Old literal text never becomes formatting, a mention or a shortcode** (M3): every character that could mean
//!   something in Markdown is escaped. Bare URLs and e-mail addresses are left alone: they stay the autolinks the reader
//!   makes of them (CONTRACT.md OPEN-I2, decided).
//! * **References are the M6 grammar and nothing else**: `[@](penfii:user/<id>)`, `[#](penfii:ticket/<id>)`,
//!   `[doc](penfii:doc/<id>)`, `[record](penfii:record/<id>)`, files `[name](penfii:file/<id>)` and images `![name](penfii:file/<id>)`; labels never
//!   hold a title or a name. An old *link* whose address already starts with `penfii:` is written as literal text,
//!   so stored content cannot forge a mention.
//! * Unknown nodes stay readable (their text is kept, or, without text, the node with its attributes as literal text as
//!   v0.5.4 showed it; the kind is reported); a node that cannot be read at all fails the document, it is never dropped
//!   silently.
//! * The result is checked: it is rendered once with pulldown-cmark and its visible text must equal the visible text
//!   of the same document written without emphasis. If the markers of a text block would misrender, neighbouring runs
//!   share one pair of markers; a run CommonMark still cannot show (its flanking rules) is written without
//!   bold/italic/strike and counted as `EmphasisDropped`, and the other runs keep theirs.

use std::collections::{BTreeMap, BTreeSet};

use pulldown_cmark::{Event, Options, Parser};
use serde_json::Value;
use uuid::Uuid;

/// Which newline rule the target area uses (CONTRACT.md 2.1 and A1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarkdownContext {
    /// Pages, templates, versions: a line break in a text is an explicit hard break (`\` + newline).
    Document,
    /// Ticket descriptions, comments, messages: a line break is a bare newline (it already renders as a break).
    Conversation,
}

/// What a conversion lost: presentation only, plus the notes that say something was kept in another form. The names are
/// the stable kinds of a report (`Loss::kind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum LossKind {
    TextColor,
    BackgroundColor,
    Underline,
    TextAlignment,
    CellMerge,
    PreviewWidth,
    /// A block under a block that cannot hold children in Markdown was written after it.
    NestingFlattened,
    /// A line break inside a table cell or a heading was written as a space.
    LineBreakJoined,
    /// An upload that had not finished (a file block without an address) was not part of the saved text.
    PendingUpload,
    /// A link whose address is not http, https, mailto or a relative path, or starts with `penfii:`, was written as text.
    LinkAsText,
    /// A reference that has no valid kind or id was written as readable text.
    ReferenceUnsupported,
    /// Bold, italic or strike were dropped because the markers would have rendered wrongly.
    EmphasisDropped,
    /// A node kind this module does not know; its text was kept.
    UnsupportedNode,
}

impl LossKind {
    fn name(self) -> &'static str {
        match self {
            Self::TextColor => "textColor",
            Self::BackgroundColor => "backgroundColor",
            Self::Underline => "underline",
            Self::TextAlignment => "textAlignment",
            Self::CellMerge => "cellMerge",
            Self::PreviewWidth => "previewWidth",
            Self::NestingFlattened => "nesting-flattened",
            Self::LineBreakJoined => "line-break-joined",
            Self::PendingUpload => "pending-upload",
            Self::LinkAsText => "link-as-text",
            Self::ReferenceUnsupported => "reference-unsupported",
            Self::EmphasisDropped => "emphasis-dropped",
            Self::UnsupportedNode => "unsupported-node",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Loss {
    pub kind: &'static str,
    pub count: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Converted {
    pub markdown: String,
    /// Sorted by kind; empty when nothing was lost.
    pub losses: Vec<Loss>,
    /// The files the text names (`penfii:file/<id>`): what `doc_page_files` etc. must hold.
    pub files: BTreeSet<Uuid>,
}

impl Converted {
    /// `{"text_color": 2, "merged_cells": 1}`
    pub fn losses_json(&self) -> Value {
        Value::Object(
            self.losses
                .iter()
                .map(|loss| (loss.kind.to_string(), Value::from(loss.count)))
                .collect(),
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConvertError {
    /// The value is not the stored shape, a node is not an object, or a text is not a string.
    Invalid(&'static str),
    /// Nested deeper than any stored content can be.
    TooDeep,
}

impl std::fmt::Display for ConvertError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(why) => write!(f, "malformed content: {why}"),
            Self::TooDeep => f.write_str("content is nested too deep"),
        }
    }
}

impl std::error::Error for ConvertError {}

const MAX_DEPTH: usize = 64;

/// A Doc: `{schema:"penfii.doc", version, blocks:[…]}` as stored (pages, versions, templates, ticket descriptions), or
/// the same as a browser draft holds it (BlockNote's own table cells, `props` with default values).
pub fn doc_v1_to_markdown(
    content: &Value,
    context: MarkdownContext,
) -> Result<Converted, ConvertError> {
    let blocks = content
        .get("blocks")
        .and_then(Value::as_array)
        .ok_or(ConvertError::Invalid("a Doc needs blocks"))?;
    run(context, |ctx| render_blocks(blocks, ctx, 0))
}

/// Rich text: `{type:"doc", content:[…]}` (comments, messages).
pub fn richtext_v1_to_markdown(
    body: &Value,
    context: MarkdownContext,
) -> Result<Converted, ConvertError> {
    if body.get("type").and_then(Value::as_str) != Some("doc") {
        return Err(ConvertError::Invalid("rich text is a doc node"));
    }
    // A node without children has no `content` in this format.
    let blocks = match body.get("content") {
        None => &[],
        Some(content) => content
            .as_array()
            .map(Vec::as_slice)
            .ok_or(ConvertError::Invalid("the content of a doc node is a list"))?,
    };
    run(context, |ctx| render_rich_blocks(blocks, ctx, 0))
}

/// Old literal text with Markdown-significant characters escaped (inline and at line starts); newlines are kept as they
/// are. A bare `http(s)://` address is written as an autolink `<…>` so it opens exactly as written (CONTRACT.md 2.3,
/// OPEN-I2): escaping its `_`, `*` or `~` would put the backslash into the link. See [`plain_to_markdown`] for the
/// version that also turns a newline into a break, and [`escape_literal`] for text that sits inside a link label.
pub fn escape_plain(text: &str) -> String {
    text.replace("\r\n", "\n")
        .split('\n')
        .map(|line| escape_line_start(&escape_text_linking(line)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// [`escape_plain`] without autolinks: for literal text that may end up inside a link label (a file name, a value
/// filled into a template), where a link inside the label would break the outer link.
pub fn escape_literal(text: &str) -> String {
    text.replace("\r\n", "\n")
        .split('\n')
        .map(|line| escape_line_start(&escape_text(line)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Old literal text → Markdown that shows exactly that text. A blank line separates paragraphs; a single newline is a
/// break (an explicit hard break in a document, a bare newline in a conversation).
pub fn plain_to_markdown(text: &str, context: MarkdownContext) -> String {
    let normalized = text.replace("\r\n", "\n");
    let mut paragraphs = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in normalized.split('\n') {
        if line.trim().is_empty() {
            if !current.is_empty() {
                paragraphs.push(std::mem::take(&mut current));
            }
        } else {
            current.push(line);
        }
    }
    if !current.is_empty() {
        paragraphs.push(current);
    }
    paragraphs
        .iter()
        .map(|lines| {
            finish_lines(
                &lines
                    .iter()
                    .map(|line| escape_text_linking(line))
                    .collect::<Vec<_>>()
                    .join("\n"),
                context,
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

// ---------------------------------------------------------------------------------------------------------------
// Driver: styled attempt, checked against the unstyled one.

struct Ctx {
    context: MarkdownContext,
    styles: bool,
    losses: BTreeMap<LossKind, u32>,
    files: BTreeSet<Uuid>,
}

impl Ctx {
    fn lose(&mut self, kind: LossKind) {
        *self.losses.entry(kind).or_default() += 1;
    }

    /// The same settings with nothing counted: for a rendering that is only looked at.
    fn trial(&self) -> Self {
        Self {
            context: self.context,
            styles: self.styles,
            losses: BTreeMap::new(),
            files: BTreeSet::new(),
        }
    }
}

fn run(
    context: MarkdownContext,
    render: impl Fn(&mut Ctx) -> Result<String, ConvertError>,
) -> Result<Converted, ConvertError> {
    let mut styled = Ctx {
        context,
        styles: true,
        losses: BTreeMap::new(),
        files: BTreeSet::new(),
    };
    let markdown = render(&mut styled)?;
    let mut plain = Ctx {
        context,
        styles: false,
        losses: BTreeMap::new(),
        files: BTreeSet::new(),
    };
    let unstyled = render(&mut plain)?;
    let (markdown, mut losses, files) = if visible_text(&markdown) == visible_text(&unstyled) {
        (markdown, styled.losses, styled.files)
    } else {
        // The markers would show: keep the text, drop bold/italic/strike, and say so.
        let mut losses = plain.losses;
        losses.entry(LossKind::EmphasisDropped).or_insert(1);
        (unstyled, losses, plain.files)
    };
    let mut losses: Vec<Loss> = losses
        .iter_mut()
        .map(|(kind, count)| Loss {
            kind: kind.name(),
            count: *count,
        })
        .collect();
    losses.sort_by_key(|loss| loss.kind);
    Ok(Converted {
        markdown,
        losses,
        files,
    })
}

/// What a reader sees of `markdown`, without whitespace: the check that a conversion shows its text and nothing else.
pub fn visible_text(markdown: &str) -> String {
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let mut out = String::new();
    for event in Parser::new_ext(markdown, options) {
        match event {
            Event::Text(text) | Event::Code(text) | Event::Html(text) | Event::InlineHtml(text) => {
                out.extend(text.chars().filter(|c| !c.is_whitespace()));
            }
            _ => {}
        }
    }
    out
}

// ---------------------------------------------------------------------------------------------------------------
// Escaping (M3)

/// Escapes text so Markdown shows it literally: punctuation with a meaning, entities, HTML and `:shortcodes:`. Line starts are fixed later (see [`finish_lines`]).
pub fn escape_text(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len() + 8);
    for (i, &c) in chars.iter().enumerate() {
        let next = chars.get(i + 1).copied();
        let escape = match c {
            '\\' | '`' | '*' | '[' | ']' | '<' | '~' | '|' => true,
            '_' => true,
            '&' => entity_follows(&chars[i + 1..]),
            // `:name:` is a shortcode (CONTRACT.md 2.3: a colon before a word character).
            ':' => next.is_some_and(|n| n.is_alphanumeric() || n == '_'),
            _ => false,
        };
        if escape {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// [`escape_text`], except that a bare `http://` or `https://` address is never escaped: it is written as an autolink
/// `<address>` when it holds a character Markdown would act on or text follows it directly. The
/// address is the run of printable ASCII after the scheme (so a Korean particle right after it is not part of it, as
/// in PFI-050), without `<`, `>` or `|` (a table cell separator), and without trailing punctuation or an unbalanced
/// closing bracket, as GFM ends a bare URL.
fn escape_text_linking(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len() + 8);
    let mut start = 0;
    let mut i = 0;
    while i < chars.len() {
        if let Some(end) = bare_url_end(&chars, i) {
            out.push_str(&escape_text(&chars[start..i].iter().collect::<String>()));
            let url: String = chars[i..end].iter().collect();
            // A plain address that nothing would escape and that a space or the line end follows is the same bare
            // autolink to every reader: it stays as it was written. Anything else is fenced so its extent is exact.
            let bare = escape_text(&url) == url && chars.get(end).is_none_or(|c| c.is_whitespace());
            if bare {
                out.push_str(&url);
            } else {
                out.push('<');
                out.push_str(&url);
                out.push('>');
            }
            start = end;
            i = end;
        } else {
            i += 1;
        }
    }
    out.push_str(&escape_text(&chars[start..].iter().collect::<String>()));
    out
}

fn bare_url_end(chars: &[char], at: usize) -> Option<usize> {
    if at > 0 && (chars[at - 1].is_alphanumeric() || chars[at - 1] == '_') {
        return None;
    }
    let head: String = chars[at..]
        .iter()
        .take(8)
        .collect::<String>()
        .to_ascii_lowercase();
    let scheme = if head.starts_with("https://") {
        8
    } else if head.starts_with("http://") {
        7
    } else {
        return None;
    };
    let mut end = at + scheme;
    while end < chars.len()
        && chars[end].is_ascii_graphic()
        && !matches!(chars[end], '<' | '>' | '|')
    {
        end += 1;
    }
    while end > at + scheme {
        let last = chars[end - 1];
        let unbalanced = |open: char, close: char| {
            let run = &chars[at + scheme..end];
            run.iter().filter(|&&c| c == close).count() > run.iter().filter(|&&c| c == open).count()
        };
        let trim = matches!(
            last,
            '.' | ',' | ':' | ';' | '!' | '?' | '\'' | '"' | '*' | '_' | '~'
        ) || (last == ')' && unbalanced('(', ')'))
            || (last == ']' && unbalanced('[', ']'));
        if !trim {
            break;
        }
        end -= 1;
    }
    let host = chars.get(at + scheme)?;
    (end > at + scheme && host.is_ascii_alphanumeric()).then_some(end)
}

fn entity_follows(rest: &[char]) -> bool {
    for (n, &c) in rest.iter().take(32).enumerate() {
        if c == ';' {
            return n > 0;
        }
        if !(c.is_ascii_alphanumeric() || (n == 0 && c == '#')) {
            return false;
        }
    }
    false
}

/// The lines of an inline string, made safe at their start (a text line may not open a heading, list, quote, rule or
/// code block) and joined by the context's line break. Spaces are kept; four or more (or a tab) at a line start would
/// make a code block, so they are dropped there; a line of spaces is an empty line.
fn finish_lines(inline: &str, context: MarkdownContext) -> String {
    let lines: Vec<String> = inline
        .split('\n')
        .map(|line| {
            if line.trim().is_empty() {
                return String::new();
            }
            let lead = line.len() - line.trim_start_matches([' ', '\t']).len();
            let line = if lead >= 4 || line[..lead].contains('\t') {
                line.trim_start_matches([' ', '\t'])
            } else {
                line
            };
            escape_line_start(line)
        })
        .collect();
    // A newline at the very end shows nothing: no break is written for it.
    let mut lines = lines;
    while lines.len() > 1 && lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    let last = lines.len() - 1;
    let mut out = String::new();
    for (i, line) in lines.iter().enumerate() {
        out.push_str(line);
        if i < last {
            if context == MarkdownContext::Document {
                out.push('\\');
            }
            out.push('\n');
        }
    }
    out
}

fn escape_line_start(line: &str) -> String {
    let rest = line.trim_start_matches(' ');
    let spaces = &line[..line.len() - rest.len()];
    let Some(first) = rest.chars().next() else {
        return line.to_string();
    };
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    let after_digits = rest.chars().nth(digits);
    if matches!(first, '#' | '>' | '+' | '-' | '=') {
        return format!("{spaces}\\{rest}");
    }
    if (1..=9).contains(&digits) && matches!(after_digits, Some('.' | ')')) {
        let (number, tail) = rest.split_at(digits);
        return format!("{spaces}{number}\\{tail}");
    }
    line.to_string()
}

// ---------------------------------------------------------------------------------------------------------------
// Inline model shared by both stored shapes

#[derive(Clone, Default, PartialEq)]
struct Style {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
}

#[derive(Clone)]
enum Inl {
    Text {
        text: String,
        style: Style,
        href: Option<String>,
    },
    Mention(Uuid),
    Reference(String, String),
}

impl Inl {
    fn literal(text: &str) -> Self {
        Self::Text {
            text: text.to_string(),
            style: Style::default(),
            href: None,
        }
    }

    /// Text with bold, italic or strike that a reader can see.
    fn is_marked(&self) -> bool {
        matches!(self, Self::Text { text, style, .. }
            if (style.bold || style.italic || style.strike) && !text.trim().is_empty())
    }

    /// The same without bold, italic and strike.
    fn unmarked(&self) -> Self {
        match self {
            Self::Text { text, style, href } => Self::Text {
                text: text.clone(),
                style: Style {
                    code: style.code,
                    ..Style::default()
                },
                href: href.clone(),
            },
            other => other.clone(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// A paragraph or list text: line breaks are kept.
    Flow,
    /// A heading: one line.
    Single,
    /// A table cell: one line, and a pipe inside code is escaped for the table.
    Cell,
}

fn is_default(value: Option<&str>) -> bool {
    matches!(value, None | Some("" | "default"))
}

fn blocknote_style(styles: Option<&Value>, ctx: &mut Ctx) -> Style {
    let flag = |key: &str| styles.and_then(|s| s.get(key)).and_then(Value::as_bool) == Some(true);
    if flag("underline") {
        ctx.lose(LossKind::Underline);
    }
    if !is_default(
        styles
            .and_then(|s| s.get("textColor"))
            .and_then(Value::as_str),
    ) {
        ctx.lose(LossKind::TextColor);
    }
    if !is_default(
        styles
            .and_then(|s| s.get("backgroundColor"))
            .and_then(Value::as_str),
    ) {
        ctx.lose(LossKind::BackgroundColor);
    }
    Style {
        bold: flag("bold"),
        italic: flag("italic"),
        strike: flag("strike"),
        code: flag("code"),
    }
}

fn text_of_node(node: &Value) -> Result<&str, ConvertError> {
    match node.get("text") {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(text)) => Ok(text),
        Some(_) => Err(ConvertError::Invalid("a text is not a string")),
    }
}

/// BlockNote inline content (also a bare string).
fn blocknote_inline(
    content: Option<&Value>,
    ctx: &mut Ctx,
    out: &mut Vec<Inl>,
    href: Option<&str>,
) -> Result<(), ConvertError> {
    match content {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(text)) => {
            out.push(Inl::Text {
                text: text.clone(),
                style: Style::default(),
                href: href.map(str::to_string),
            });
            Ok(())
        }
        Some(Value::Array(items)) => {
            for item in items {
                let node = item
                    .as_object()
                    .ok_or(ConvertError::Invalid("inline content must be objects"))?;
                match node.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let style = blocknote_style(node.get("styles"), ctx);
                        out.push(Inl::Text {
                            text: text_of_node(item)?.to_string(),
                            style,
                            href: href.map(str::to_string),
                        });
                    }
                    Some("link") => {
                        let target = node.get("href").and_then(Value::as_str).unwrap_or("");
                        blocknote_inline(node.get("content"), ctx, out, Some(target))?;
                    }
                    Some("mention") => {
                        match prop(item, "userId").and_then(|id| Uuid::parse_str(id).ok()) {
                            Some(id) => out.push(Inl::Mention(id)),
                            None => {
                                ctx.lose(LossKind::ReferenceUnsupported);
                                out.push(Inl::Text {
                                    text: "@".into(),
                                    style: Style::default(),
                                    href: None,
                                });
                            }
                        }
                    }
                    Some("reference") => {
                        let kind = prop(item, "kind").unwrap_or("").to_string();
                        let id = prop(item, "id").unwrap_or("").to_string();
                        out.push(Inl::Reference(kind, id));
                    }
                    _ => {
                        // Keep whatever text it holds.
                        ctx.lose(LossKind::UnsupportedNode);
                        let before = out.len();
                        let text = text_of_node(item).unwrap_or("");
                        if !text.is_empty() {
                            out.push(Inl::literal(text));
                        }
                        blocknote_inline(node.get("content"), ctx, out, href)?;
                        if out.len() == before {
                            out.extend(unknown_node(item).map(|text| Inl::literal(&text)));
                        }
                    }
                }
            }
            Ok(())
        }
        Some(_) => Err(ConvertError::Invalid("block content must be an array")),
    }
}

fn prop<'a>(node: &'a Value, key: &str) -> Option<&'a str> {
    node.get("props")
        .or_else(|| node.get("attrs"))
        .and_then(|p| p.get(key))
        .and_then(Value::as_str)
}

/// TipTap inline content: text with `marks`, `mention`, `reference`.
fn rich_inline(items: &[Value], ctx: &mut Ctx, out: &mut Vec<Inl>) -> Result<(), ConvertError> {
    for item in items {
        match item.get("type").and_then(Value::as_str) {
            Some("text") => {
                let marks = item
                    .get("marks")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let has = |name: &str| {
                    marks
                        .iter()
                        .any(|m| m.get("type").and_then(Value::as_str) == Some(name))
                };
                let href = marks
                    .iter()
                    .find(|m| m.get("type").and_then(Value::as_str) == Some("link"))
                    .and_then(|m| m.get("attrs")?.get("href")?.as_str())
                    .map(str::to_string);
                if has("underline") {
                    ctx.lose(LossKind::Underline);
                }
                out.push(Inl::Text {
                    text: text_of_node(item)?.to_string(),
                    style: Style {
                        bold: has("bold"),
                        italic: has("italic"),
                        strike: has("strike"),
                        code: has("code"),
                    },
                    href,
                });
            }
            Some("mention") => match prop(item, "userId").and_then(|id| Uuid::parse_str(id).ok()) {
                Some(id) => out.push(Inl::Mention(id)),
                None => ctx.lose(LossKind::ReferenceUnsupported),
            },
            Some("reference") => {
                out.push(Inl::Reference(
                    prop(item, "kind").unwrap_or("").to_string(),
                    prop(item, "id").unwrap_or("").to_string(),
                ));
            }
            Some("hardBreak") => out.push(Inl::Text {
                text: "\n".into(),
                style: Style::default(),
                href: None,
            }),
            _ => {
                ctx.lose(LossKind::UnsupportedNode);
                let text = text_of_node(item).unwrap_or("");
                if !text.is_empty() {
                    out.push(Inl::literal(text));
                } else if let Some(Value::Array(inner)) = item.get("content")
                    && !inner.is_empty()
                {
                    rich_inline(inner, ctx, out)?;
                } else {
                    out.extend(unknown_node(item).map(|text| Inl::literal(&text)));
                }
            }
        }
    }
    Ok(())
}

fn href_allowed(href: &str) -> bool {
    let href = href.trim();
    if href.is_empty() || href.len() > 2048 || href.chars().any(char::is_control) {
        return false;
    }
    let lower = href.to_ascii_lowercase();
    lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:")
        || (href.starts_with('/') && !href.starts_with("//"))
}

fn link_destination(href: &str) -> String {
    let href = href.trim();
    let plain: String = href
        .chars()
        .map(|c| match c {
            '<' => "%3C".to_string(),
            '>' => "%3E".to_string(),
            '\\' => "%5C".to_string(),
            other => other.to_string(),
        })
        .collect();
    if plain.contains([' ', '(', ')']) {
        format!("<{plain}>")
    } else {
        plain
    }
}

/// Past this many marked runs in one text block the search for the runs to keep is not worth its time (each step renders
/// the block again): all of its marks are dropped.
const MAX_MARKED_RUNS_TRIED: usize = 200;

/// One inline string; `\n` is a line break whatever the context (fixed by [`finish_lines`]). Bold, italic and strike are
/// written only where they show: see the rules at the top.
fn render_inline(items: &[Inl], ctx: &mut Ctx, mode: Mode) -> String {
    let marked: Vec<usize> = (0..items.len()).filter(|&i| items[i].is_marked()).collect();
    if marked.is_empty() {
        return render_items(items, ctx, mode, false);
    }
    let mut kept: Vec<Inl> = items.iter().map(Inl::unmarked).collect();
    let mut dropped = marked.len();
    if ctx.styles {
        let shown = |items: &[Inl], shared: bool| {
            let text = render_items(items, &mut ctx.trial(), mode, shared);
            visible_text(&finish_lines(&text, ctx.context))
        };
        let expected = shown(&kept, false);
        for shared in [false, true] {
            if shown(items, shared) == expected {
                return render_items(items, ctx, mode, shared);
            }
        }
        if marked.len() <= MAX_MARKED_RUNS_TRIED {
            for &i in &marked {
                let plain = std::mem::replace(&mut kept[i], items[i].clone());
                if shown(&kept, true) == expected {
                    dropped -= 1;
                } else {
                    kept[i] = plain;
                }
            }
        }
    }
    for _ in 0..dropped {
        ctx.lose(LossKind::EmphasisDropped);
    }
    render_items(&kept, ctx, mode, true)
}

/// `shared`: neighbouring runs with the same mark stand inside one pair of markers.
fn render_items(items: &[Inl], ctx: &mut Ctx, mode: Mode, shared: bool) -> String {
    let mut out = String::new();
    let mut i = 0;
    while i < items.len() {
        match &items[i] {
            Inl::Mention(id) => {
                out.push_str(&format!("[@](penfii:user/{id})"));
                i += 1;
            }
            Inl::Reference(kind, id) => {
                let id = Uuid::parse_str(id).ok();
                match (kind.as_str(), id) {
                    ("TICKET", Some(id)) => out.push_str(&format!("[#](penfii:ticket/{id})")),
                    ("DOC", Some(id)) => out.push_str(&format!("[doc](penfii:doc/{id})")),
                    ("RECORD" | "DATABASE_RECORD", Some(id)) => {
                        out.push_str(&format!("[record](penfii:record/{id})"))
                    }
                    _ => {
                        ctx.lose(LossKind::ReferenceUnsupported);
                        out.push_str("\\[reference\\]");
                    }
                }
                i += 1;
            }
            Inl::Text { href, .. } => {
                // A run of texts under one address is one link.
                let mut j = i;
                while j < items.len()
                    && matches!(&items[j], Inl::Text { href: other, .. } if other == href)
                {
                    j += 1;
                }
                let runs: Vec<(&str, &Style)> = items[i..j]
                    .iter()
                    .filter_map(|item| match item {
                        Inl::Text { text, style, .. } => Some((text.as_str(), style)),
                        _ => None,
                    })
                    .collect();
                out.push_str(&render_runs(&runs, href.as_deref(), ctx, mode, shared));
                i = j;
            }
        }
    }
    out
}

fn render_runs(
    runs: &[(&str, &Style)],
    href: Option<&str>,
    ctx: &mut Ctx,
    mode: Mode,
    shared: bool,
) -> String {
    // Same style next to the same style is one run.
    let mut merged: Vec<(String, Style)> = Vec::new();
    for (text, style) in runs {
        let text = match mode {
            Mode::Single | Mode::Cell if text.contains('\n') => {
                ctx.lose(LossKind::LineBreakJoined);
                text.replace('\n', " ")
            }
            _ => (*text).to_string(),
        };
        match merged.last_mut() {
            Some((last, last_style)) if last_style == *style => last.push_str(&text),
            _ => merged.push((text, (*style).clone())),
        }
    }
    let body: String = if shared {
        render_shared(&merged, &MARKS, mode)
    } else {
        merged
            .iter()
            .map(|run| render_shared(std::slice::from_ref(run), &MARKS, mode))
            .collect()
    };
    match href {
        None => body,
        Some(target) if href_allowed(target) && !body.trim().is_empty() => {
            format!("[{}]({})", body.trim(), link_destination(target))
        }
        Some(target) => {
            // Not a link a reader may follow (or an address that could forge a reference): the text and the address.
            ctx.lose(LossKind::LinkAsText);
            if body.trim().is_empty() || body.trim() == escape_text(target) {
                escape_text(target)
            } else {
                format!("{body} ({})", escape_text(target))
            }
        }
    }
}

/// Whether a run has the mark, and the marker that shows it.
type Mark = (fn(&Style) -> bool, &'static str);

/// The marks from the outside in.
const MARKS: [Mark; 3] = [
    (|style| style.bold, "**"),
    (|style| style.italic, "*"),
    (|style| style.strike, "~~"),
];

/// Runs inside the markers of `marks`: neighbours that share the first mark share its markers.
fn render_shared(runs: &[(String, Style)], marks: &[Mark], mode: Mode) -> String {
    let Some(((has, marker), inside)) = marks.split_first() else {
        return runs
            .iter()
            .map(|(text, style)| render_leaf(text, style, mode))
            .collect();
    };
    runs.chunk_by(|(_, a), (_, b)| has(a) == has(b))
        .map(|group| {
            let text = render_shared(group, inside, mode);
            let core = text.trim();
            if !has(&group[0].1) || core.is_empty() {
                return text;
            }
            // Markers go around the text, never around the spaces next to it (`** a **` is not bold).
            let lead = text.len() - text.trim_start().len();
            let (lead, trail) = (&text[..lead], &text[lead + core.len()..]);
            format!("{lead}{marker}{core}{marker}{trail}")
        })
        .collect()
}

/// A run without its marks; spaces around code stay outside the code span.
fn render_leaf(text: &str, style: &Style, mode: Mode) -> String {
    let core = text.trim();
    if !style.code || core.is_empty() {
        return escape_text(text);
    }
    let lead = text.len() - text.trim_start().len();
    let (lead, trail) = (&text[..lead], &text[lead + core.len()..]);
    let code = code_span(&if mode == Mode::Cell {
        core.replace('|', "\\|")
    } else {
        core.to_string()
    });
    format!("{lead}{code}{trail}")
}

fn code_span(text: &str) -> String {
    let longest = longest_run(text, '`');
    let fence = "`".repeat(longest + 1);
    let pad = if text.starts_with('`')
        || text.ends_with('`')
        || (text.starts_with(' ') && text.ends_with(' '))
    {
        " "
    } else {
        ""
    };
    format!("{fence}{pad}{text}{pad}{fence}")
}

fn longest_run(text: &str, target: char) -> usize {
    let (mut best, mut now) = (0, 0);
    for c in text.chars() {
        now = if c == target { now + 1 } else { 0 };
        best = best.max(now);
    }
    best
}

// ---------------------------------------------------------------------------------------------------------------
// Block output

/// A rendered block and whether it is a list item (items of one kind follow each other without a blank line).
struct Piece {
    text: String,
    list: Option<&'static str>,
}

fn join(pieces: &[Piece]) -> String {
    let mut out = String::new();
    for (i, piece) in pieces.iter().enumerate() {
        if i > 0 {
            let tight = piece.list.is_some() && piece.list == pieces[i - 1].list;
            out.push_str(if tight { "\n" } else { "\n\n" });
        }
        out.push_str(&piece.text);
    }
    out
}

fn prefixed(text: &str, first: &str, rest: &str) -> String {
    text.split('\n')
        .enumerate()
        .map(|(i, line)| {
            let prefix = if i == 0 { first } else { rest };
            if line.is_empty() {
                prefix.trim_end().to_string()
            } else {
                format!("{prefix}{line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn fence_for(code: &str) -> String {
    "`".repeat((longest_run(code, '`') + 1).max(3))
}

fn fenced(language: &str, code: &str) -> String {
    let fence = fence_for(code);
    let info = if language.is_empty() || language == "text" {
        ""
    } else {
        language
    };
    let code = code.strip_suffix('\n').unwrap_or(code);
    format!("{fence}{info}\n{code}\n{fence}")
}

fn alignment_and_colors(props: Option<&Value>, ctx: &mut Ctx) {
    let get = |key: &str| props.and_then(|p| p.get(key)).and_then(Value::as_str);
    if !matches!(get("textAlignment"), None | Some("" | "left")) {
        ctx.lose(LossKind::TextAlignment);
    }
    if !is_default(get("textColor")) {
        ctx.lose(LossKind::TextColor);
    }
    if !is_default(get("backgroundColor")) {
        ctx.lose(LossKind::BackgroundColor);
    }
}

fn file_name_label(props: &Value, caption: &str) -> String {
    let name = props
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let name = if !name.is_empty() {
        name
    } else if !caption.is_empty() {
        caption
    } else {
        "file"
    };
    escape_text(&name.replace('\n', " "))
}

// --- Doc blocks ------------------------------------------------------------------------------------------------

fn render_blocks(blocks: &[Value], ctx: &mut Ctx, depth: usize) -> Result<String, ConvertError> {
    Ok(join(&block_pieces(blocks, ctx, depth)?))
}

fn block_pieces(blocks: &[Value], ctx: &mut Ctx, depth: usize) -> Result<Vec<Piece>, ConvertError> {
    if depth > MAX_DEPTH {
        return Err(ConvertError::TooDeep);
    }
    let mut pieces: Vec<Piece> = Vec::new();
    let mut number: Option<u64> = None;
    let mut previous_numbered = false;
    for block in blocks {
        let object = block
            .as_object()
            .ok_or(ConvertError::Invalid("a block must be an object"))?;
        let kind = object.get("type").and_then(Value::as_str).unwrap_or("");
        let props = object.get("props");
        let children = object
            .get("children")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if kind != "numberedListItem" {
            previous_numbered = false;
        }
        match kind {
            "paragraph" | "heading" | "quote" | "bulletListItem" | "numberedListItem"
            | "checkListItem" => {
                alignment_and_colors(props, ctx);
                let mut inline = Vec::new();
                blocknote_inline(object.get("content"), ctx, &mut inline, None)?;
                let mode = if kind == "heading" {
                    Mode::Single
                } else {
                    Mode::Flow
                };
                let rendered = render_inline(&inline, ctx, mode);
                if kind == "paragraph" && rendered.trim().is_empty() && children.is_empty() {
                    // An empty paragraph is spacing only: nothing to write, nothing of the text is lost.
                    continue;
                }
                let text = finish_lines(&rendered, ctx.context);
                match kind {
                    "paragraph" => {
                        pieces.push(Piece { text, list: None });
                        push_children_after(children, ctx, depth, &mut pieces)?;
                    }
                    "heading" => {
                        let level = props
                            .and_then(|p| p.get("level"))
                            .and_then(Value::as_u64)
                            .unwrap_or(1)
                            .clamp(1, 6);
                        pieces.push(Piece {
                            text: format!("{} {}", "#".repeat(level as usize), heading_text(&text))
                                .trim_end()
                                .to_string(),
                            list: None,
                        });
                        push_children_after(children, ctx, depth, &mut pieces)?;
                    }
                    "quote" => {
                        pieces.push(Piece {
                            text: prefixed(&text, "> ", "> "),
                            list: None,
                        });
                        push_children_after(children, ctx, depth, &mut pieces)?;
                    }
                    _ => {
                        let (marker, list): (String, &'static str) = match kind {
                            "bulletListItem" => ("- ".into(), "bullet"),
                            "checkListItem" => {
                                let checked = props
                                    .and_then(|p| p.get("checked"))
                                    .and_then(Value::as_bool)
                                    == Some(true);
                                (if checked { "- [x] " } else { "- [ ] " }.into(), "check")
                            }
                            _ => {
                                let n = if previous_numbered {
                                    number.unwrap_or(0) + 1
                                } else {
                                    props
                                        .and_then(|p| p.get("start"))
                                        .and_then(Value::as_u64)
                                        .unwrap_or(1)
                                };
                                number = Some(n);
                                previous_numbered = true;
                                (format!("{n}. "), "numbered")
                            }
                        };
                        // The `[ ] ` of a task item is part of its text: what is nested under it starts after `- `.
                        let indent = " ".repeat(if list == "check" { 2 } else { marker.len() });
                        let mut item = prefixed(&text, &marker, &indent);
                        if !children.is_empty() {
                            let inner = block_pieces(children, ctx, depth + 1)?;
                            let first_is_list = inner.first().is_some_and(|p| p.list.is_some());
                            item.push_str(if first_is_list { "\n" } else { "\n\n" });
                            item.push_str(&prefixed(&join(&inner), &indent, &indent));
                        }
                        pieces.push(Piece {
                            text: item,
                            list: Some(list),
                        });
                    }
                }
            }
            "codeBlock" => {
                let mut inline = Vec::new();
                blocknote_inline(object.get("content"), ctx, &mut inline, None)?;
                let code: String = inline
                    .iter()
                    .filter_map(|i| {
                        if let Inl::Text { text, .. } = i {
                            Some(text.as_str())
                        } else {
                            None
                        }
                    })
                    .collect();
                let language = props
                    .and_then(|p| p.get("language"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                pieces.push(Piece {
                    text: fenced(language, &code),
                    list: None,
                });
                push_children_after(children, ctx, depth, &mut pieces)?;
            }
            "divider" => {
                pieces.push(Piece {
                    text: "---".into(),
                    list: None,
                });
                push_children_after(children, ctx, depth, &mut pieces)?;
            }
            "table" => {
                pieces.push(Piece {
                    text: table(object.get("content"), ctx)?,
                    list: None,
                });
                push_children_after(children, ctx, depth, &mut pieces)?;
            }
            "image" | "video" | "audio" | "file" => {
                if let Some(text) = file_block(kind, props, ctx) {
                    pieces.push(Piece { text, list: None });
                }
                push_children_after(children, ctx, depth, &mut pieces)?;
            }
            _ => {
                // Unknown block: its text stays.
                ctx.lose(LossKind::UnsupportedNode);
                let mut inline = Vec::new();
                blocknote_inline(object.get("content"), ctx, &mut inline, None)?;
                if inline.is_empty() && children.is_empty() {
                    inline.extend(unknown_node(block).map(|text| Inl::literal(&text)));
                }
                let rendered = render_inline(&inline, ctx, Mode::Flow);
                if !rendered.trim().is_empty() {
                    pieces.push(Piece {
                        text: finish_lines(&rendered, ctx.context),
                        list: None,
                    });
                }
                push_children_after(children, ctx, depth, &mut pieces)?;
            }
        }
    }
    Ok(pieces)
}

/// An unknown node without any text, as v0.5.4 showed it: its attributes are all it holds, so they stay readable.
/// `None` when it holds none.
fn unknown_node(node: &Value) -> Option<String> {
    let described = ["attrs", "props"].iter().any(|key| {
        node.get(key)
            .and_then(Value::as_object)
            .is_some_and(|attributes| !attributes.is_empty())
    });
    described.then(|| format!("⟦Unsupported legacy node: {node}⟧"))
}

/// A trailing `#` of a heading text would be read as the closing sequence of the heading and vanish.
fn heading_text(text: &str) -> String {
    let trimmed = text.trim_end();
    match trimmed.strip_suffix('#') {
        Some(head) if !head.ends_with('\\') => format!("{head}\\#"),
        _ => trimmed.to_string(),
    }
}

/// Children of a block that has no Markdown way to hold them are written after it, one level out.
fn push_children_after(
    children: &[Value],
    ctx: &mut Ctx,
    depth: usize,
    pieces: &mut Vec<Piece>,
) -> Result<(), ConvertError> {
    if children.is_empty() {
        return Ok(());
    }
    ctx.lose(LossKind::NestingFlattened);
    pieces.extend(block_pieces(children, ctx, depth + 1)?);
    Ok(())
}

fn file_block(kind: &str, props: Option<&Value>, ctx: &mut Ctx) -> Option<String> {
    let props = props?;
    let url = props.get("url").and_then(Value::as_str).unwrap_or("");
    if url.is_empty() {
        ctx.lose(LossKind::PendingUpload);
        return None;
    }
    let caption = props
        .get("caption")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let label = file_name_label(props, caption);
    if matches!(kind, "image" | "video" | "audio") {
        if props.get("previewWidth").is_some() {
            ctx.lose(LossKind::PreviewWidth);
        }
        alignment_and_colors(Some(props), ctx);
    }
    let title = if caption.is_empty() {
        String::new()
    } else {
        format!(
            " \"{}\"",
            caption
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace(['\n', '\r'], " ")
        )
    };
    let file = url
        .strip_prefix("/v1/files/")
        .and_then(|rest| rest.strip_suffix("/content"))
        .and_then(|id| Uuid::parse_str(id).ok());
    Some(match file {
        Some(id) => {
            ctx.files.insert(id);
            let shown_inline =
                kind == "image" && props.get("showPreview").and_then(Value::as_bool) != Some(false);
            format!(
                "{}[{label}](penfii:file/{id}{title})",
                if shown_inline { "!" } else { "" }
            )
        }
        None if href_allowed(url) => format!("[{label}]({}{title})", link_destination(url)),
        None => {
            ctx.lose(LossKind::LinkAsText);
            format!("{label} ({})", escape_text(url))
        }
    })
}

fn table(content: Option<&Value>, ctx: &mut Ctx) -> Result<String, ConvertError> {
    let rows = content
        .and_then(|c| c.get("rows"))
        .and_then(Value::as_array)
        .ok_or(ConvertError::Invalid("a table needs rows"))?;
    let mut grid: Vec<Vec<String>> = Vec::new();
    // Cells covered by a merge of an earlier row.
    let mut covered: BTreeMap<(usize, usize), ()> = BTreeMap::new();
    for (r, row) in rows.iter().enumerate() {
        let cells = row
            .get("cells")
            .and_then(Value::as_array)
            .ok_or(ConvertError::Invalid("a table row needs cells"))?;
        let mut line: Vec<String> = Vec::new();
        for cell in cells {
            while covered.contains_key(&(r, line.len())) {
                line.push(String::new());
            }
            let (content, props) = match cell {
                Value::Array(_) => (Some(cell), None),
                Value::Object(o) => (o.get("content"), o.get("props")),
                _ => return Err(ConvertError::Invalid("a table cell must be an array")),
            };
            alignment_and_colors(props, ctx);
            let span = |key: &str| {
                props
                    .and_then(|p| p.get(key))
                    .and_then(Value::as_u64)
                    .unwrap_or(1)
                    .max(1) as usize
            };
            let (colspan, rowspan) = (span("colspan"), span("rowspan"));
            if colspan > 1 || rowspan > 1 {
                ctx.lose(LossKind::CellMerge);
            }
            let mut inline = Vec::new();
            blocknote_inline(content, ctx, &mut inline, None)?;
            let text = render_inline(&inline, ctx, Mode::Cell).trim().to_string();
            let column = line.len();
            line.push(text);
            for extra in 1..colspan {
                line.push(String::new());
                for down in 1..rowspan {
                    covered.insert((r + down, column + extra), ());
                }
            }
            for down in 1..rowspan {
                covered.insert((r + down, column), ());
            }
        }
        grid.push(line);
    }
    let width = grid.iter().map(Vec::len).max().unwrap_or(1).max(1);
    let render_row = |row: &Vec<String>| {
        let mut cells = row.clone();
        cells.resize(width, String::new());
        format!("| {} |", cells.join(" | "))
    };
    let mut lines = vec![render_row(&grid[0])];
    lines.push(format!("|{}", " --- |".repeat(width)));
    lines.extend(grid[1..].iter().map(render_row));
    Ok(lines.join("\n"))
}

// --- Rich text -------------------------------------------------------------------------------------------------

fn render_rich_blocks(
    blocks: &[Value],
    ctx: &mut Ctx,
    depth: usize,
) -> Result<String, ConvertError> {
    Ok(join(&rich_pieces(blocks, ctx, depth)?))
}

fn rich_pieces(blocks: &[Value], ctx: &mut Ctx, depth: usize) -> Result<Vec<Piece>, ConvertError> {
    if depth > MAX_DEPTH {
        return Err(ConvertError::TooDeep);
    }
    let mut pieces = Vec::new();
    for block in blocks {
        let object = block
            .as_object()
            .ok_or(ConvertError::Invalid("a block must be an object"))?;
        let content = object
            .get("content")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        match object.get("type").and_then(Value::as_str).unwrap_or("") {
            kind @ ("paragraph" | "heading") => {
                let mut inline = Vec::new();
                rich_inline(content, ctx, &mut inline)?;
                let mode = if kind == "heading" {
                    Mode::Single
                } else {
                    Mode::Flow
                };
                let rendered = render_inline(&inline, ctx, mode);
                if kind == "paragraph" && rendered.trim().is_empty() {
                    continue;
                }
                let text = finish_lines(&rendered, ctx.context);
                if kind == "heading" {
                    let level = block
                        .get("attrs")
                        .and_then(|a| a.get("level"))
                        .and_then(Value::as_u64)
                        .unwrap_or(1)
                        .clamp(1, 6) as usize;
                    pieces.push(Piece {
                        text: format!("{} {}", "#".repeat(level), heading_text(&text))
                            .trim_end()
                            .to_string(),
                        list: None,
                    });
                } else {
                    pieces.push(Piece { text, list: None });
                }
            }
            "blockquote" => {
                let inner = render_rich_blocks(content, ctx, depth + 1)?;
                pieces.push(Piece {
                    text: prefixed(&inner, "> ", "> "),
                    list: None,
                });
            }
            "codeBlock" => {
                let code: String = content
                    .iter()
                    .filter_map(|n| n.get("text").and_then(Value::as_str))
                    .collect();
                let language = block
                    .get("attrs")
                    .and_then(|a| a.get("language"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                pieces.push(Piece {
                    text: fenced(language, &code),
                    list: None,
                });
            }
            kind @ ("bulletList" | "orderedList") => {
                let ordered = kind == "orderedList";
                let start = block
                    .get("attrs")
                    .and_then(|a| a.get("start"))
                    .and_then(Value::as_u64)
                    .unwrap_or(1);
                for (i, item) in content.iter().enumerate() {
                    let marker = if ordered {
                        format!("{}. ", start + i as u64)
                    } else {
                        "- ".to_string()
                    };
                    let indent = " ".repeat(marker.len());
                    let flow = item
                        .get("content")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let inner = rich_pieces(flow, ctx, depth + 1)?;
                    let text = if inner.is_empty() {
                        marker.trim_end().to_string()
                    } else {
                        let first = &inner[0];
                        let mut text = prefixed(&first.text, &marker, &indent);
                        if inner.len() > 1 {
                            let rest = &inner[1..];
                            text.push_str(if rest[0].list.is_some() { "\n" } else { "\n\n" });
                            text.push_str(&prefixed(&join(rest), &indent, &indent));
                        }
                        text
                    };
                    pieces.push(Piece {
                        text,
                        list: Some(if ordered { "numbered" } else { "bullet" }),
                    });
                }
            }
            _ => {
                ctx.lose(LossKind::UnsupportedNode);
                // A node around other blocks: the blocks stay.
                if content.iter().any(|child| child.get("content").is_some()) {
                    pieces.extend(rich_pieces(content, ctx, depth + 1)?);
                    continue;
                }
                let mut inline = Vec::new();
                rich_inline(content, ctx, &mut inline)?;
                if inline.is_empty() {
                    inline.extend(unknown_node(block).map(|text| Inl::literal(&text)));
                }
                let rendered = render_inline(&inline, ctx, Mode::Flow);
                if !rendered.trim().is_empty() {
                    pieces.push(Piece {
                        text: finish_lines(&rendered, ctx.context),
                        list: None,
                    });
                }
            }
        }
    }
    Ok(pieces)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pulldown_cmark::{LinkType, Tag};
    use serde_json::json;

    const FIXTURES: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../contracts/markdown-fixtures"
    );

    fn load(name: &str) -> Option<Vec<Value>> {
        let text = std::fs::read_to_string(format!("{FIXTURES}/{name}")).ok()?;
        let file: Value = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: {e}"));
        Some(file["cases"].as_array().unwrap().clone())
    }

    fn context_of(case: &Value) -> MarkdownContext {
        match case["context"].as_str() {
            Some("conversation") => MarkdownContext::Conversation,
            _ => MarkdownContext::Document,
        }
    }

    /// One fixture case `{id, kind: richtext|doc|plain, context?, source, markdown, losses, files?}`.
    fn check_case(case: &Value) {
        let id = case["id"].as_str().unwrap();
        let context = context_of(case);
        let (markdown, losses, files) = match case["kind"].as_str().unwrap() {
            "plain" => (
                plain_to_markdown(case["source"].as_str().unwrap(), context),
                None,
                None,
            ),
            kind => {
                let converted = if kind == "doc" {
                    doc_v1_to_markdown(&case["source"], context)
                } else {
                    richtext_v1_to_markdown(&case["source"], context)
                }
                .unwrap_or_else(|e| panic!("{id}: {e}"));
                let kinds: Vec<&str> = converted.losses.iter().map(|l| l.kind).collect();
                (
                    converted.markdown,
                    Some(kinds.join(",")),
                    Some(converted.files),
                )
            }
        };
        assert_eq!(
            markdown,
            case["markdown"].as_str().unwrap(),
            "{id}: markdown"
        );
        if let Some(found) = losses {
            let mut expected: Vec<&str> = case["losses"]
                .as_array()
                .unwrap()
                .iter()
                .map(|k| k.as_str().unwrap())
                .collect();
            expected.sort();
            assert_eq!(found, expected.join(","), "{id}: losses");
        }
        if let (Some(found), Some(expected)) = (files, case.get("files").and_then(Value::as_array))
        {
            let expected: BTreeSet<Uuid> = expected
                .iter()
                .map(|f| f.as_str().unwrap().parse().unwrap())
                .collect();
            assert_eq!(found, expected, "{id}: files");
        }
    }

    #[test]
    fn knowledge_cases() {
        let cases = load("legacy-knowledge.json")
            .expect("contracts/markdown-fixtures/legacy-knowledge.json");
        assert!(cases.len() >= 40);
        for case in &cases {
            check_case(case);
        }
    }

    /// The shared cases (workflow's `legacy.json`) run as soon as that file is on the branch; until it is merged there is
    /// nothing to run (the converter was written against a copy kept outside the repository).
    #[test]
    fn shared_cases_when_present() {
        let Some(cases) = load("legacy.json") else {
            eprintln!("legacy.json is not on this branch yet: shared cases not run");
            return;
        };
        for case in &cases {
            check_case(case);
        }
    }

    fn strip(text: &str) -> String {
        text.chars().filter(|c| !c.is_whitespace()).collect()
    }

    fn texts(value: &Value, out: &mut String) {
        match value {
            Value::Object(map) => {
                if let Some(Value::String(text)) = map.get("text") {
                    out.push_str(text);
                }
                // Document order: a block's own content, then what is nested under it.
                for key in ["content", "rows", "cells", "children"] {
                    if let Some(child) = map.get(key) {
                        texts(child, out);
                    }
                }
            }
            Value::Array(items) => items.iter().for_each(|item| texts(item, out)),
            _ => {}
        }
    }

    fn is_subsequence(needle: &str, haystack: &str) -> bool {
        let mut chars = haystack.chars();
        needle.chars().all(|c| chars.any(|h| h == c))
    }

    /// Every stored shape the editor ever produced (BlockNote golden fixtures: the sanitized `input` and BlockNote's own
    /// `bn_blocks`) converts, and the text of the document is in the result, in order.
    #[test]
    fn golden_blocknote_shapes_keep_their_text() {
        let file: Value =
            serde_json::from_str(include_str!("../fixtures/doc-golden.json")).unwrap();
        let mut converted = 0;
        for fixture in file["fixtures"].as_array().unwrap() {
            for key in ["input", "bn_blocks"] {
                let doc = json!({"schema": "penfii.doc", "version": 1, "blocks": fixture[key]});
                for context in [MarkdownContext::Document, MarkdownContext::Conversation] {
                    let result = doc_v1_to_markdown(&doc, context)
                        .unwrap_or_else(|e| panic!("{} {key}: {e}", fixture["name"]));
                    let mut expected = String::new();
                    texts(&doc, &mut expected);
                    let shown = visible_text(&result.markdown);
                    assert!(
                        is_subsequence(&strip(&expected), &shown),
                        "{} {key}: text lost\n{}\nexpected {expected:?}\nshown {shown:?}",
                        fixture["name"],
                        result.markdown
                    );
                    converted += 1;
                }
            }
        }
        assert_eq!(converted, 12 * 2 * 2);
    }

    #[test]
    fn bold_before_a_letter_after_punctuation_would_misrender_so_emphasis_is_dropped() {
        // `**"a"**b`: the closing markers follow punctuation and precede a letter, which CommonMark does not close.
        let doc = json!({"schema": "penfii.doc", "version": 1, "blocks": [
            {"id": "b", "type": "paragraph", "props": {}, "content": [
                {"type": "text", "text": "\"a\"", "styles": {"bold": true}}, {"type": "text", "text": "b", "styles": {}}], "children": []}]});
        let result = doc_v1_to_markdown(&doc, MarkdownContext::Document).unwrap();
        assert_eq!(result.markdown, "\"a\"b");
        assert_eq!(
            result.losses,
            vec![Loss {
                kind: "emphasis-dropped",
                count: 1
            }]
        );
    }

    fn paragraph(content: Value) -> Value {
        json!({"type": "doc", "content": [{"type": "paragraph", "content": content}]})
    }

    fn run_of(text: &str, marks: &[&str]) -> Value {
        let marks: Vec<Value> = marks.iter().map(|mark| json!({"type": mark})).collect();
        json!({"type": "text", "text": text, "marks": marks})
    }

    fn strong_text(markdown: &str) -> String {
        let mut depth = 0;
        let mut out = String::new();
        for event in Parser::new_ext(markdown, Options::ENABLE_STRIKETHROUGH) {
            match event {
                Event::Start(Tag::Strong) => depth += 1,
                Event::End(pulldown_cmark::TagEnd::Strong) => depth -= 1,
                Event::Text(text) | Event::Code(text) if depth > 0 => out.push_str(&text),
                _ => {}
            }
        }
        out
    }

    /// A bold phrase with inline code in it is three runs; `**a****`c`****b**` shows its markers, one shared pair does not.
    #[test]
    fn a_bold_phrase_around_code_stays_bold() {
        let body = paragraph(json!([
            run_of("result ", &["bold"]),
            run_of("1124819", &["bold", "code"]),
            run_of(", joined)", &["bold"]),
            run_of(" rest", &[]),
        ]));
        let result = richtext_v1_to_markdown(&body, MarkdownContext::Conversation).unwrap();
        assert_eq!(result.markdown, "**result `1124819`, joined)** rest");
        assert!(result.losses.is_empty(), "{:?}", result.losses);
        assert_eq!(strong_text(&result.markdown), "result 1124819, joined)");
    }

    #[test]
    fn a_shared_mark_keeps_the_marks_inside_it() {
        let body = paragraph(json!([
            run_of("a", &["bold"]),
            run_of("b", &["bold", "italic"]),
            run_of("c", &["bold", "strike"]),
        ]));
        let result = richtext_v1_to_markdown(&body, MarkdownContext::Conversation).unwrap();
        assert_eq!(visible_text(&result.markdown), "abc");
        assert_eq!(strong_text(&result.markdown).replace(['*', '~'], ""), "abc");
    }

    /// One run CommonMark cannot show costs that run only, not the emphasis of the whole document.
    #[test]
    fn a_run_that_cannot_be_shown_leaves_the_others_alone() {
        let body = json!({"type": "doc", "content": [
            {"type": "paragraph", "content": [run_of("first", &["bold"])]},
            {"type": "paragraph", "content": [
                run_of("second", &["bold"]), run_of(" and ", &[]), run_of("강조(설명)", &["bold"]), run_of("은", &[])]},
        ]});
        let result = richtext_v1_to_markdown(&body, MarkdownContext::Conversation).unwrap();
        assert_eq!(result.markdown, "**first**\n\n**second** and 강조(설명)은");
        assert_eq!(
            result.losses,
            vec![Loss {
                kind: "emphasis-dropped",
                count: 1
            }]
        );
    }

    /// v0.5.4 showed a node it did not know with its attributes; so does the converted text.
    #[test]
    fn an_unknown_node_without_text_keeps_its_attributes_readable() {
        let widget =
            json!({"type": "legacyWidget", "attrs": {"label": "preserve safely"}, "content": []});
        for body in [
            json!({"type": "doc", "content": [widget]}),
            paragraph(json!([widget])),
        ] {
            let result = richtext_v1_to_markdown(&body, MarkdownContext::Conversation).unwrap();
            let shown = visible_text(&result.markdown);
            assert!(shown.contains("Unsupportedlegacynode"), "{shown}");
            assert!(shown.contains("preservesafely"), "{shown}");
            assert_eq!(result.losses[0].kind, "unsupported-node");
        }
        let doc = json!({"blocks": [{"id": "b", "type": "legacyWidget", "props": {"label": "kept"}, "children": []}]});
        let result = doc_v1_to_markdown(&doc, MarkdownContext::Document).unwrap();
        assert!(result.markdown.contains("kept"), "{}", result.markdown);
    }

    #[test]
    fn an_unknown_node_around_blocks_keeps_their_text() {
        let body = json!({"type": "doc", "content": [{"type": "callout", "attrs": {"tone": "info"}, "content": [
            {"type": "paragraph", "content": [run_of("one", &[])]},
            {"type": "paragraph", "content": [run_of("two", &["bold"])]}]}]});
        let result = richtext_v1_to_markdown(&body, MarkdownContext::Conversation).unwrap();
        assert_eq!(result.markdown, "one\n\n**two**");
    }

    #[test]
    fn a_doc_node_without_children_is_empty_text() {
        let result =
            richtext_v1_to_markdown(&json!({"type": "doc"}), MarkdownContext::Conversation)
                .unwrap();
        assert_eq!(result.markdown, "");
        assert!(
            richtext_v1_to_markdown(
                &json!({"type": "doc", "content": 1}),
                MarkdownContext::Conversation
            )
            .is_err()
        );
    }

    #[test]
    fn check_state_and_files_survive() {
        let file = "44444444-4444-4444-8444-444444444444";
        let doc = json!({"schema": "penfii.doc", "version": 1, "blocks": [
            {"id": "1", "type": "checkListItem", "props": {"checked": true}, "content": [{"type": "text", "text": "x", "styles": {}}], "children": []},
            {"id": "2", "type": "checkListItem", "props": {"checked": false}, "content": [{"type": "text", "text": "y", "styles": {}}], "children": []},
            {"id": "3", "type": "file", "props": {"url": format!("/v1/files/{file}/content"), "name": "n.pdf"}, "content": [], "children": []}]});
        let result = doc_v1_to_markdown(&doc, MarkdownContext::Document).unwrap();
        let marks: Vec<bool> = Parser::new_ext(&result.markdown, Options::ENABLE_TASKLISTS)
            .filter_map(|event| {
                if let Event::TaskListMarker(done) = event {
                    Some(done)
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(marks, vec![true, false]);
        assert_eq!(result.files, BTreeSet::from([file.parse().unwrap()]));
    }

    #[test]
    fn a_stored_label_is_never_copied() {
        let doc = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "mention", "attrs": {"occurrenceId": "00000000-0000-4000-8000-000000000001", "kind": "USER",
                "userId": "11111111-1111-4111-8111-111111111111", "label": "Mina Kim"}}]}]});
        let result = richtext_v1_to_markdown(&doc, MarkdownContext::Conversation).unwrap();
        assert!(!result.markdown.contains("Mina"));
    }

    #[test]
    fn nothing_that_is_not_a_document_panics() {
        for value in [
            json!(null),
            json!(1),
            json!("x"),
            json!([]),
            json!({}),
            json!({"blocks": 1}),
            json!({"blocks": [1]}),
            json!({"blocks": [{"type": "table"}]}),
            json!({"blocks": [{"type": "table", "content": {"rows": [{"cells": [1]}]}}]}),
            json!({"type": "doc"}),
            json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": 1}]}]}),
        ] {
            let _ = doc_v1_to_markdown(&value, MarkdownContext::Document);
            let _ = richtext_v1_to_markdown(&value, MarkdownContext::Conversation);
        }
        // A deep nest is refused, not a stack overflow.
        let mut block =
            json!({"id": "x", "type": "paragraph", "props": {}, "content": [], "children": []});
        for _ in 0..200 {
            block = json!({"id": "x", "type": "bulletListItem", "props": {}, "content": [], "children": [block]});
        }
        assert_eq!(
            doc_v1_to_markdown(&json!({"blocks": [block]}), MarkdownContext::Document),
            Err(ConvertError::TooDeep)
        );
    }

    // --- property: old literal text never becomes anything but that text ------------------------------------------

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
            items[(self.next() % items.len() as u64) as usize]
        }
    }

    const PIECES: &[&str] = &[
        "a",
        "Z",
        "한글",
        "😀",
        " ",
        "  ",
        "\n",
        "\t",
        "*",
        "**",
        "_",
        "[",
        "]",
        "(",
        ")",
        "<",
        ">",
        "#",
        "-",
        "+",
        ".",
        "1",
        "2.",
        ":",
        ":smile:",
        "&",
        "&amp;",
        "&#35;",
        ";",
        "!",
        "`",
        "```",
        "~",
        "~~",
        "|",
        "\\",
        "=",
        "---",
        "@",
        "/",
        "\"",
        "http://",
        "https://x.y",
        "www.a.b",
        "x@y.zz",
        "    ",
        "> ",
        "1) ",
        "[x](y)",
        "<b>",
        "<!--",
    ];

    fn random_text(rng: &mut Rng) -> String {
        (0..1 + rng.next() % 12).map(|_| rng.pick(PIECES)).collect()
    }

    fn options() -> Options {
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS
    }

    /// What `markdown` may hold for a literal text in `wrapper`: no emphasis, link, image, raw HTML, code, other block.
    fn assert_literal(markdown: &str, text: &str, wrapper: &str) {
        let mut shown = String::new();
        for event in Parser::new_ext(markdown, options()) {
            match event {
                Event::Text(t) => shown.push_str(&strip(&t)),
                Event::Html(_)
                | Event::InlineHtml(_)
                | Event::Code(_)
                | Event::Rule
                | Event::FootnoteReference(_)
                | Event::TaskListMarker(_) => {
                    panic!("{wrapper}: {text:?} became {event:?}\n{markdown}")
                }
                Event::Start(tag) => {
                    // A bare http(s) address stays a link (CONTRACT.md 2.3, OPEN-I2); written as `<address>` it is one
                    // to pulldown-cmark too. Its text must still be exactly the address (checked by `shown`).
                    let address = matches!(&tag, Tag::Link { link_type: LinkType::Autolink, dest_url, .. }
                        if dest_url.starts_with("http://") || dest_url.starts_with("https://"));
                    let allowed = address
                        || matches!(tag, Tag::Paragraph)
                        || (wrapper == "heading" && matches!(tag, Tag::Heading { .. }))
                        || (wrapper == "bullet" && matches!(tag, Tag::List(None) | Tag::Item))
                        || (wrapper == "quote" && matches!(tag, Tag::BlockQuote(_)))
                        || (wrapper == "cell"
                            && matches!(
                                tag,
                                Tag::Table(_) | Tag::TableHead | Tag::TableRow | Tag::TableCell
                            ));
                    assert!(allowed, "{wrapper}: {text:?} became {tag:?}\n{markdown}");
                }
                _ => {}
            }
        }
        assert_eq!(shown, strip(text), "{wrapper}: {text:?}\n{markdown}");
    }

    #[test]
    fn literal_text_stays_literal_in_every_wrapper_and_context() {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        for _ in 0..4000 {
            let text = random_text(&mut rng);
            let run = json!([{"type": "text", "text": text, "styles": {}}]);
            let single = text.replace('\n', " ");
            let single_run = json!([{"type": "text", "text": single, "styles": {}}]);
            for context in [MarkdownContext::Document, MarkdownContext::Conversation] {
                let blocks = [
                    (
                        "paragraph",
                        json!({"id": "a", "type": "paragraph", "props": {}, "content": run, "children": []}),
                        text.clone(),
                    ),
                    (
                        "bullet",
                        json!({"id": "a", "type": "bulletListItem", "props": {}, "content": run, "children": []}),
                        text.clone(),
                    ),
                    (
                        "quote",
                        json!({"id": "a", "type": "quote", "props": {}, "content": run, "children": []}),
                        text.clone(),
                    ),
                    (
                        "heading",
                        json!({"id": "a", "type": "heading", "props": {"level": 2}, "content": single_run, "children": []}),
                        single.clone(),
                    ),
                    (
                        "cell",
                        json!({"id": "a", "type": "table", "props": {}, "content": {"type": "tableContent", "rows": [
                        {"cells": [[{"type": "text", "text": "h", "styles": {}}]]}, {"cells": [single_run]}]}, "children": []}),
                        format!("h{single}"),
                    ),
                ];
                for (wrapper, block, expected) in blocks {
                    let doc = json!({"schema": "penfii.doc", "version": 1, "blocks": [block]});
                    let result = doc_v1_to_markdown(&doc, context).unwrap();
                    assert!(
                        result.losses.is_empty(),
                        "{wrapper}: {text:?} {:?}",
                        result.losses
                    );
                    assert_literal(&result.markdown, &expected, wrapper);
                }
                // The same text as rich text and as plain text.
                let rich = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]});
                assert_literal(
                    &richtext_v1_to_markdown(&rich, context).unwrap().markdown,
                    &text,
                    "paragraph",
                );
                assert_literal(&plain_to_markdown(&text, context), &text, "paragraph");
            }
        }
    }

    #[test]
    fn urls_and_addresses_stay_autolinks_and_shortcodes_are_broken() {
        assert_eq!(
            escape_plain("https://a.b www.c.d e@f.gh :tada: 10:30"),
            "https://a.b www.c.d e@f.gh \\:tada: 10\\:30"
        );
    }

    #[test]
    fn a_bare_url_is_kept_exactly_as_an_autolink() {
        // PFI-050: the address of the ticket's own example opens unchanged (no backslash before `_`).
        let url = "https://www.kisa.or.kr/403/form?lang_type=KO&postSeq=10969";
        assert_eq!(escape_plain(&format!("see {url}")), format!("see <{url}>"));
        // Trailing punctuation, an unbalanced bracket and a Korean particle stay outside the address.
        assert_eq!(
            escape_plain(
                "(https://a.test/x_y). https://a.test/w_(1)를 봐 https://a.test/*b*! https://a.test/plain end"
            ),
            "(<https://a.test/x_y>). <https://a.test/w_(1)>를 봐 <https://a.test/*b>\\*! https://a.test/plain end"
        );
        // Not an address: no host, inside a word, or a scheme alone.
        assert_eq!(
            escape_plain("xhttps://a.b https:// http://_x"),
            "xhttps://a.b https:// http://\\_x"
        );
        // A table separator and angle brackets end the address; the rest is escaped as before.
        assert_eq!(
            escape_plain("https://a.b/c|d <https://e.f>"),
            "<https://a.b/c>\\|d \\<<https://e.f>>"
        );
        // Inside a link label a URL stays literal text.
        assert_eq!(escape_literal("https://a.b/c_d"), "https://a.b/c\\_d");
    }

    #[test]
    fn conversion_is_deterministic() {
        let cases = load("legacy-knowledge.json").unwrap();
        for case in cases.iter().filter(|c| c["kind"] == "doc") {
            let a = doc_v1_to_markdown(&case["source"], context_of(case)).unwrap();
            assert_eq!(
                a,
                doc_v1_to_markdown(&case["source"], context_of(case)).unwrap()
            );
        }
    }
}
