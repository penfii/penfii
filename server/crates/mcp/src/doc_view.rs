//! Reading views of a Doc page for `doc_get` (`representation`) and the short answer of `doc_create` /
//! `doc_save` (`response: summary`).
//!
//! The native document (`penfii.doc`) stays the only source of truth and the only thing an edit is made
//! from. A Markdown view is a *reading* view: it is lossy, says where it is lossy (`losses`), and is never
//! the input of a faithful save. A Block view names blocks by id, with the order and the nesting they have
//! in this revision.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::tools::Failure;

/// The page without its content, for the answers that do not need it.
pub(crate) fn without_content(page: &Value) -> Map<String, Value> {
    page.as_object()
        .into_iter()
        .flat_map(|map| map.iter())
        .filter(|(key, _)| *key != "content")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

fn blocks_of(doc: &Value) -> &[Value] {
    doc.get("blocks")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn text_of(content: &Value) -> String {
    match content {
        Value::Array(items) => items.iter().map(text_of).collect(),
        Value::Object(map) => match map.get("type").and_then(Value::as_str) {
            Some("text") => map
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            Some("link") => map.get("content").map(text_of).unwrap_or_default(),
            _ => String::new(),
        },
        _ => String::new(),
    }
}

/// Every block with its parent, its place among its siblings and a short preview of its text, in the
/// order of the page (a block before its children).
pub(crate) fn outline(doc: &Value) -> Vec<Value> {
    fn walk(blocks: &[Value], parent: Option<&str>, path: &mut Vec<usize>, out: &mut Vec<Value>) {
        for (index, block) in blocks.iter().enumerate() {
            path.push(index);
            let id = block.get("id").and_then(Value::as_str).unwrap_or("");
            let preview: String = text_of(block.get("content").unwrap_or(&Value::Null))
                .chars()
                .take(80)
                .collect();
            out.push(json!({
                "id": id,
                "type": block.get("type").cloned().unwrap_or(Value::Null),
                "parentId": parent,
                "path": path.clone(),
                "preview": preview,
            }));
            let children = block
                .get("children")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            walk(children, Some(id), path, out);
            path.pop();
        }
    }
    let mut out = Vec::new();
    walk(blocks_of(doc), None, &mut Vec::new(), &mut out);
    out
}

/// The blocks with these ids (each with its own children, as stored), where each one is in the page, and the
/// ids that are not in this revision.
pub(crate) fn pick_blocks(
    doc: &Value,
    ids: &[&str],
    max_bytes: u64,
) -> Result<(Vec<Value>, Vec<String>), Failure> {
    type Located<'a> = (&'a Value, Option<&'a str>, Vec<usize>);

    fn locate<'a>(
        blocks: &'a [Value],
        parent: Option<&'a str>,
        path: &mut Vec<usize>,
        selected: &mut HashMap<&str, Option<Located<'a>>>,
    ) {
        for (index, block) in blocks.iter().enumerate() {
            path.push(index);
            let id = block.get("id").and_then(Value::as_str);
            if let Some(slot) = id.and_then(|id| selected.get_mut(id)) {
                *slot = Some((block, parent, path.clone()));
            }
            if let Some(children) = block.get("children").and_then(Value::as_array) {
                locate(children, id, path, selected);
            }
            path.pop();
        }
    }

    let mut selected = ids.iter().map(|&id| (id, None)).collect();
    locate(blocks_of(doc), None, &mut Vec::new(), &mut selected);
    let mut found = Vec::new();
    let mut missing = Vec::new();
    let mut remaining = max_bytes;
    for id in ids {
        match selected.remove(id) {
            Some(Some((block, parent, path))) => {
                // Charge the subtree before cloning it. A caller can select both a parent and
                // its children, so the total may be larger than the stored page.
                let bytes = block.to_string().len() as u64;
                remaining = remaining.checked_sub(bytes).ok_or_else(|| {
                    Failure::invalid("selected block content is too large; request fewer blocks")
                })?;
                found.push(json!({"block": block, "parentId": parent, "path": path}));
            }
            Some(None) => missing.push((*id).to_string()),
            None => {} // The result follows the first occurrence of each id.
        }
    }
    Ok((found, missing))
}

/// The Markdown reading of a page and where it differs from the page.
pub(crate) struct Rendered {
    pub markdown: String,
    pub losses: Vec<Value>,
}

struct Writer {
    out: String,
    losses: Vec<Value>,
}

impl Writer {
    fn loss(&mut self, block_id: &str, kind: &str, note: &str) {
        self.losses
            .push(json!({"blockId": block_id, "kind": kind, "note": note}));
    }

    fn blocks(&mut self, blocks: &[Value], depth: usize) {
        let is_item = |block: &Value| {
            matches!(
                block.get("type").and_then(Value::as_str),
                Some("bulletListItem" | "numberedListItem" | "checkListItem")
            )
        };
        let mut numbered = 0usize;
        for (index, block) in blocks.iter().enumerate() {
            let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
            numbered = if kind == "numberedListItem" {
                numbered + 1
            } else {
                0
            };
            self.block(block, kind, depth, numbered.max(1));
            // A run of list items is one tight list; the blank line comes after its last item.
            if depth == 0 && is_item(block) && !blocks.get(index + 1).is_some_and(is_item) {
                self.out.push('\n');
            }
        }
    }

    fn block(&mut self, block: &Value, kind: &str, depth: usize, number: usize) {
        let id = block
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let props = &block["props"];
        let content = &block["content"];
        let indent = "  ".repeat(depth);
        let children = block
            .get("children")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        match kind {
            "paragraph" => {
                let text = self.inline(&id, content);
                self.line(&indent, &text, true);
            }
            "heading" => {
                let level = props
                    .get("level")
                    .and_then(Value::as_u64)
                    .unwrap_or(1)
                    .clamp(1, 6) as usize;
                let text = self.inline(&id, content);
                self.line("", &format!("{} {text}", "#".repeat(level)), true);
            }
            "bulletListItem" | "numberedListItem" | "checkListItem" => {
                let marker = match kind {
                    "numberedListItem" => format!("{number}. "),
                    "checkListItem" => {
                        if props.get("checked").and_then(Value::as_bool) == Some(true) {
                            "- [x] ".to_string()
                        } else {
                            "- [ ] ".to_string()
                        }
                    }
                    _ => "- ".to_string(),
                };
                let text = self.inline(&id, content);
                self.line(&indent, &format!("{marker}{text}"), false);
            }
            "quote" => {
                let text = self.inline(&id, content);
                self.line("", &format!("> {text}"), true);
            }
            "codeBlock" => {
                let language = props.get("language").and_then(Value::as_str).unwrap_or("");
                let language = if language == "text" { "" } else { language };
                let code = text_of(content);
                self.out
                    .push_str(&format!("```{language}\n{code}\n```\n\n"));
            }
            "divider" => self.line("", "---", true),
            "table" => self.table(&id, content),
            "image" => {
                let url = props.get("url").and_then(Value::as_str).unwrap_or("");
                let name = props.get("name").and_then(Value::as_str).unwrap_or("");
                let caption = props.get("caption").and_then(Value::as_str).unwrap_or("");
                let alt = if caption.is_empty() { name } else { caption };
                self.line("", &format!("![{alt}]({url})"), true);
                self.loss(
                    &id,
                    "image",
                    "the picture is a link to the file; its size and preview settings are not in the Markdown",
                );
            }
            "file" => {
                let url = props.get("url").and_then(Value::as_str).unwrap_or("");
                let name = props.get("name").and_then(Value::as_str).unwrap_or("file");
                self.line("", &format!("[{name}]({url})"), true);
                self.loss(
                    &id,
                    "file",
                    "the attachment is a link to the file; the file is not in the Markdown",
                );
            }
            other => {
                let text = self.inline(&id, content);
                if !text.is_empty() {
                    self.line(&indent, &text, true);
                }
                self.loss(
                    &id,
                    "unknown_block",
                    &format!(
                        "a block of type \"{other}\" has no Markdown form; only its text is kept"
                    ),
                );
            }
        }
        if !children.is_empty() {
            if matches!(
                kind,
                "bulletListItem" | "numberedListItem" | "checkListItem"
            ) {
                self.blocks(children, depth + 1);
            } else {
                self.loss(
                    &id,
                    "block_nesting",
                    "child blocks are shown at the same level",
                );
                self.blocks(children, depth);
            }
        }
    }

    fn line(&mut self, indent: &str, text: &str, blank_after: bool) {
        self.out.push_str(indent);
        self.out.push_str(text);
        self.out.push('\n');
        if blank_after {
            self.out.push('\n');
        }
    }

    fn table(&mut self, id: &str, content: &Value) {
        let rows = content
            .get("rows")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut cells: Vec<Vec<String>> = Vec::new();
        let mut complex = false;
        for row in &rows {
            let mut line = Vec::new();
            for cell in row
                .get("cells")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                // A cell is its inline content, or an object with props (spans) and content.
                let (inline, spans) = match cell {
                    Value::Object(map) => (
                        map.get("content").cloned().unwrap_or(Value::Null),
                        ["colspan", "rowspan"].iter().any(|key| {
                            map.get("props")
                                .and_then(|p| p.get(*key))
                                .and_then(Value::as_u64)
                                .is_some_and(|n| n > 1)
                        }),
                    ),
                    other => (other.clone(), false),
                };
                complex |= spans;
                line.push(
                    self.inline(id, &inline)
                        .replace('|', "\\|")
                        .replace('\n', "<br>"),
                );
            }
            cells.push(line);
        }
        let width = cells.iter().map(Vec::len).max().unwrap_or(0);
        if cells.iter().any(|row| row.len() != width) {
            complex = true;
        }
        if width == 0 {
            self.loss(id, "table", "an empty table has no Markdown form");
            return;
        }
        for (index, row) in cells.iter_mut().enumerate() {
            row.resize(width, String::new());
            self.out.push_str(&format!("| {} |\n", row.join(" | ")));
            if index == 0 {
                self.out.push_str(&format!("|{}\n", " --- |".repeat(width)));
            }
        }
        self.out.push('\n');
        if complex {
            self.loss(
                id,
                "table",
                "merged cells or uneven rows are flattened in the Markdown table",
            );
        }
    }

    fn inline(&mut self, block_id: &str, content: &Value) -> String {
        let Value::Array(items) = content else {
            return String::new();
        };
        let mut text = String::new();
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => text.push_str(&self.styled(block_id, item)),
                Some("link") => {
                    let href = item.get("href").and_then(Value::as_str).unwrap_or("");
                    let inner: String = item
                        .get("content")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .map(|part| self.styled(block_id, part))
                        .collect();
                    text.push_str(&format!("[{inner}]({href})"));
                }
                Some("reference") => {
                    let props = item.get("props").cloned().unwrap_or(Value::Null);
                    let kind = props.get("kind").and_then(Value::as_str).unwrap_or("?");
                    let target = props.get("id").and_then(Value::as_str).unwrap_or("");
                    text.push_str(&format!("[{kind}:{target}]"));
                    self.loss(block_id, "reference", "a reference to a Ticket, Doc or record is its kind and id; the title is not resolved");
                }
                Some("mention") => {
                    let user = item
                        .get("props")
                        .and_then(|p| p.get("userId"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    text.push_str(&format!("@user:{user}"));
                    self.loss(
                        block_id,
                        "mention",
                        "a mention is the person's id; the name is not resolved",
                    );
                }
                _ => {}
            }
        }
        text
    }

    fn styled(&mut self, block_id: &str, item: &Value) -> String {
        let raw = item.get("text").and_then(Value::as_str).unwrap_or("");
        if raw.is_empty() {
            return String::new();
        }
        let styles = item.get("styles").and_then(Value::as_object);
        let on = |key: &str| styles.and_then(|s| s.get(key)).and_then(Value::as_bool) == Some(true);
        let mut text = raw.to_string();
        if on("code") {
            text = format!("`{text}`");
        }
        if on("bold") {
            text = format!("**{text}**");
        }
        if on("italic") {
            text = format!("*{text}*");
        }
        if on("strike") {
            text = format!("~~{text}~~");
        }
        if let Some(styles) = styles
            && styles
                .keys()
                .any(|k| !matches!(k.as_str(), "bold" | "italic" | "strike" | "code"))
        {
            self.loss(
                block_id,
                "style",
                "text colour, underline or another style is not in the Markdown",
            );
        }
        text
    }
}

/// The Markdown reading of a native document.
pub(crate) fn to_markdown(doc: &Value) -> Rendered {
    let mut writer = Writer {
        out: String::new(),
        losses: Vec::new(),
    };
    writer.blocks(blocks_of(doc), 0);
    // One entry per block and kind, however many times it happens inside the block.
    writer.losses.dedup();
    let mut markdown = writer.out.trim_end().to_string();
    markdown.push('\n');
    Rendered {
        markdown,
        losses: writer.losses,
    }
}

/// What a save changed, for the short answer: the notes a person would want to know about without the whole
/// page. `candidate` is what was sent, `saved` what the page holds now.
pub(crate) fn save_warnings(candidate: &Value, saved: &Value) -> Vec<Value> {
    let mut warnings = Vec::new();
    if candidate != saved {
        warnings.push(json!({"code": "content_normalized",
            "note": "the server stored the page in its own normalized form (for example unique block ids, or content it does not keep); read the page to see exactly what is saved"}));
    }
    let files = |doc: &Value| -> std::collections::BTreeSet<String> {
        let text = doc.to_string();
        let mut set = std::collections::BTreeSet::new();
        let mut rest = text.as_str();
        while let Some(at) = rest.find("/v1/files/") {
            let tail = &rest[at + "/v1/files/".len()..];
            let id: String = tail
                .chars()
                .take_while(|c| c.is_ascii_hexdigit() || *c == '-')
                .collect();
            if !id.is_empty() {
                set.insert(id);
            }
            rest = tail;
        }
        set
    };
    let removed: Vec<String> = files(candidate)
        .difference(&files(saved))
        .cloned()
        .collect();
    if !removed.is_empty() {
        warnings.push(json!({"code": "files_removed", "fileIds": removed,
            "note": "these files are not attached to the page, so the page does not keep them; attach them first (doc_file_attach) and save again"}));
    }
    warnings
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(text: &str) -> Value {
        json!({"type": "text", "text": text, "styles": {}})
    }

    fn doc() -> Value {
        json!({"schema": "penfii.doc", "version": 1, "blocks": [
            {"id": "h", "type": "heading", "props": {"level": 2}, "content": [t("Goal")], "children": []},
            {"id": "p", "type": "paragraph", "props": {}, "content": [
                t("see "),
                {"type": "link", "href": "https://example.com", "content": [json!({"type": "text", "text": "this", "styles": {"bold": true}})]},
                {"type": "reference", "props": {"kind": "TICKET", "id": "T1"}}], "children": []},
            {"id": "l1", "type": "bulletListItem", "props": {}, "content": [t("one")], "children": [
                {"id": "l2", "type": "checkListItem", "props": {"checked": true}, "content": [t("done")], "children": []}]},
            {"id": "tb", "type": "table", "props": {}, "content": {"type": "tableContent", "rows": [
                {"cells": [[t("a")], [t("b|c")]]}, {"cells": [[t("1")], [t("2")]]}]}, "children": []},
            {"id": "im", "type": "image", "props": {"url": "/v1/files/F1/content", "name": "s.png", "caption": "shot"}, "children": []},
            {"id": "cd", "type": "codeBlock", "props": {"language": "bash"}, "content": [t("ls")], "children": []}]})
    }

    #[test]
    fn markdown_reads_the_page_and_names_what_it_loses() {
        let rendered = to_markdown(&doc());
        let expected = "## Goal\n\nsee [**this**](https://example.com)[TICKET:T1]\n\n- one\n  - [x] done\n\n| a | b\\|c |\n| --- | --- |\n| 1 | 2 |\n\n![shot](/v1/files/F1/content)\n\n```bash\nls\n```\n";
        assert_eq!(rendered.markdown, expected);
        let kinds: Vec<&str> = rendered
            .losses
            .iter()
            .filter_map(|l| l["kind"].as_str())
            .collect();
        assert_eq!(kinds, ["reference", "image"]);
    }

    #[test]
    fn the_outline_gives_ids_parents_and_places() {
        let outline = outline(&doc());
        assert_eq!(outline[0]["id"], "h");
        let l2 = outline.iter().find(|b| b["id"] == "l2").unwrap();
        assert_eq!(
            (l2["parentId"].as_str(), l2["path"].clone()),
            (Some("l1"), json!([2, 0]))
        );
        let (found, missing) = pick_blocks(&doc(), &["l2", "nope", "l2", "nope"], 4096).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["block"]["id"], "l2");
        assert_eq!(missing, ["nope"]);
    }

    #[test]
    fn block_selection_bounds_overlapping_subtrees() {
        let doc = doc();
        let parent_size = doc["blocks"][2].to_string().len() as u64;
        assert!(pick_blocks(&doc, &["l1", "l1"], parent_size).is_ok());
        assert!(pick_blocks(&doc, &["l1", "l2"], parent_size).is_err());
    }

    #[test]
    fn markdown_shows_children_of_non_text_blocks_and_reports_flattening() {
        let children = json!([{"id": "child", "type": "paragraph", "content": [t("Details")]}]);
        for kind in ["codeBlock", "table", "image", "file", "divider"] {
            let rendered = to_markdown(&json!({"blocks": [{
                "id": "parent", "type": kind, "children": children
            }]}));
            assert!(rendered.markdown.contains("Details"), "{kind}");
            assert!(
                rendered
                    .losses
                    .iter()
                    .any(|loss| loss["blockId"] == "parent" && loss["kind"] == "block_nesting"),
                "{kind}"
            );
        }
    }

    #[test]
    fn a_save_that_changed_the_page_or_dropped_files_warns() {
        let candidate = json!({"blocks": [{"id": "a", "type": "image", "props": {"url": "/v1/files/aaaa-1/content"}}]});
        let saved = json!({"blocks": []});
        let warnings = save_warnings(&candidate, &saved);
        let codes: Vec<&str> = warnings.iter().filter_map(|w| w["code"].as_str()).collect();
        assert_eq!(codes, ["content_normalized", "files_removed"]);
        assert!(save_warnings(&saved, &saved).is_empty());
    }
}
