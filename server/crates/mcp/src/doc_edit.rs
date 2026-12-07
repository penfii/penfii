//! Changing some blocks of a Doc: the edits, applied to the native document in memory. The caller reads the
//! page, applies the edits and saves the result through the same Core save as `doc_save`, against the
//! revision it read, so the lock, the permission, the revision check, the normalisation, the file references
//! and the live editors are exactly those of a save. An edit that cannot be applied stops the whole request
//! before anything is saved.

use std::collections::{HashMap, HashSet};

use penfii_core::docs::content::block_id_base;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::markdown::{
    Content, is_wrapper, markdown_to_doc_blocks_strict, parse_wrapper, plain_to_doc,
};
use crate::tools::Failure;

/// The most operations one request may hold.
pub(crate) const MAX_OPERATIONS: usize = 50;

/// Where inserted blocks go.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Place {
    After(String),
    Before(String),
    /// First or last child of a block, or of the page when the parent is `None`.
    Start(Option<String>),
    End(Option<String>),
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Edit {
    Insert {
        at: Place,
        blocks: Vec<Value>,
    },
    Replace {
        id: String,
        blocks: Vec<Value>,
        keep_children: bool,
    },
    Remove {
        id: String,
    },
}

/// What one operation did, for the answer.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Outcome {
    pub op: &'static str,
    pub block_id: Option<String>,
    pub new_block_ids: Vec<String>,
}

fn not_found(id: &str) -> Failure {
    Failure::new(
        "block_not_found",
        format!(
            "there is no block with id {id:?} in this revision of the page; read the page again (doc_get with representation block)"
        ),
    )
}

fn path_of(blocks: &[Value], id: &str) -> Option<Vec<usize>> {
    for (index, block) in blocks.iter().enumerate() {
        if block.get("id").and_then(Value::as_str) == Some(id) {
            return Some(vec![index]);
        }
        if let Some(children) = block.get("children").and_then(Value::as_array)
            && let Some(mut path) = path_of(children, id)
        {
            path.insert(0, index);
            return Some(path);
        }
    }
    None
}

fn children_mut(block: &mut Value) -> &mut Vec<Value> {
    if !block.get("children").is_some_and(Value::is_array) {
        block["children"] = json!([]);
    }
    block["children"]
        .as_array_mut()
        .expect("children is an array")
}

/// The list that holds the block at `path` (the page's blocks, or the children of its parent).
fn holder_mut<'a>(root: &'a mut Vec<Value>, path: &[usize]) -> &'a mut Vec<Value> {
    let mut current = root;
    for &index in &path[..path.len() - 1] {
        current = children_mut(&mut current[index]);
    }
    current
}

fn visit_ids(blocks: &[Value], visit: &mut impl FnMut(&str)) {
    for block in blocks {
        if let Some(id) = block.get("id").and_then(Value::as_str) {
            visit(id);
        }
        if let Some(children) = block.get("children").and_then(Value::as_array) {
            visit_ids(children, visit);
        }
    }
}

fn reserve_ids(blocks: &[Value], taken: &mut HashMap<String, i32>, change: i32) {
    visit_ids(blocks, &mut |id| {
        *taken.entry(block_id_base(id)).or_default() += change;
    });
}

/// Makes every block of `blocks` carry an id that the page does not have yet: an id the writer gave is kept
/// when it is free, otherwise (and for Markdown, whose ids follow from its text) a new one is made.
fn identify(
    blocks: &mut [Value],
    taken: &mut HashMap<String, i32>,
    keep_given: bool,
    made: &mut Vec<String>,
) -> Result<(), Failure> {
    for block in blocks {
        let block = block
            .as_object_mut()
            .ok_or_else(|| Failure::invalid("a block must be an object"))?;
        let given = block
            .get("id")
            .and_then(Value::as_str)
            .filter(|_| keep_given)
            .map(block_id_base)
            .filter(|id| !id.is_empty() && taken.get(id).copied().unwrap_or_default() == 0);
        let id = given.unwrap_or_else(|| Uuid::new_v4().to_string());
        taken.insert(id.clone(), 1);
        made.push(id.clone());
        block.insert("id".into(), json!(id));
        match block.get_mut("children") {
            Some(Value::Array(children)) => identify(children, taken, keep_given, made)?,
            Some(Value::Null) | None => {
                block.insert("children".into(), json!([]));
            }
            Some(_) => return Err(Failure::invalid("block children must be an array")),
        }
    }
    Ok(())
}

fn blocks_of_mut(doc: &mut Value) -> Result<&mut Vec<Value>, Failure> {
    doc.get_mut("blocks")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| Failure::new("doc_content_invalid", "the page has no blocks to edit"))
}

/// Applies the edits in order to `doc`; an edit sees the result of the ones before it.
pub(crate) fn apply(doc: &mut Value, edits: &[Edit]) -> Result<Vec<Outcome>, Failure> {
    let mut taken = HashMap::new();
    reserve_ids(blocks_of_mut(doc)?, &mut taken, 1);
    let mut outcomes = Vec::new();
    for edit in edits {
        let root = blocks_of_mut(doc)?;
        match edit {
            Edit::Insert { at, blocks } => {
                let mut blocks = blocks.clone();
                let mut made = Vec::new();
                // Ids the writer gave are kept when free (Richtext); Markdown ids are always renewed by the
                // caller before it gets here.
                identify(&mut blocks, &mut taken, true, &mut made)?;
                let (holder, index): (&mut Vec<Value>, usize) = match at {
                    Place::After(id) | Place::Before(id) => {
                        let path = path_of(root, id).ok_or_else(|| not_found(id))?;
                        let index =
                            *path.last().unwrap_or(&0) + usize::from(matches!(at, Place::After(_)));
                        (holder_mut(root, &path), index)
                    }
                    Place::Start(None) => (root, 0),
                    Place::End(None) => {
                        let len = root.len();
                        (root, len)
                    }
                    Place::Start(Some(parent)) | Place::End(Some(parent)) => {
                        let path = path_of(root, parent).ok_or_else(|| not_found(parent))?;
                        let holder = holder_mut(root, &path);
                        let children = children_mut(&mut holder[*path.last().unwrap_or(&0)]);
                        let index = if matches!(at, Place::Start(_)) {
                            0
                        } else {
                            children.len()
                        };
                        (children, index)
                    }
                };
                for (offset, block) in blocks.into_iter().enumerate() {
                    holder.insert(index + offset, block);
                }
                outcomes.push(Outcome {
                    op: "insert",
                    block_id: None,
                    new_block_ids: made,
                });
            }
            Edit::Replace {
                id,
                blocks,
                keep_children,
            } => {
                let path = path_of(root, id).ok_or_else(|| not_found(id))?;
                let mut blocks = blocks.clone();
                let index = *path.last().unwrap_or(&0);
                let old = holder_mut(root, &path).remove(index);
                let kept = old
                    .get("children")
                    .and_then(Value::as_array)
                    .filter(|children| *keep_children && !children.is_empty());
                reserve_ids(std::slice::from_ref(&old), &mut taken, -1);
                if let Some(children) = kept {
                    reserve_ids(children, &mut taken, 1);
                }
                let mut made = Vec::new();
                identify(&mut blocks, &mut taken, true, &mut made)?;
                if let Some(children) = kept {
                    let first = blocks.first_mut().ok_or_else(|| Failure::invalid(
                        "replace with no blocks removes the block: use remove, or keepChildren false",
                    ))?;
                    children_mut(first).extend(children.iter().cloned());
                }
                let holder = holder_mut(root, &path);
                for (offset, block) in blocks.into_iter().enumerate() {
                    holder.insert(index + offset, block);
                }
                outcomes.push(Outcome {
                    op: "replace",
                    block_id: Some(id.clone()),
                    new_block_ids: made,
                });
            }
            Edit::Remove { id } => {
                let path = path_of(root, id).ok_or_else(|| not_found(id))?;
                let holder = holder_mut(root, &path);
                let old = holder.remove(*path.last().unwrap_or(&0));
                reserve_ids(std::slice::from_ref(&old), &mut taken, -1);
                outcomes.push(Outcome {
                    op: "remove",
                    block_id: Some(id.clone()),
                    new_block_ids: Vec::new(),
                });
            }
        }
    }
    Ok(outcomes)
}

pub(crate) fn retain_saved_ids(saved: &Value, outcomes: &mut [Outcome]) {
    let mut saved_ids = HashSet::new();
    if let Some(blocks) = saved.get("blocks").and_then(Value::as_array) {
        visit_ids(blocks, &mut |id| {
            saved_ids.insert(id.to_owned());
        });
    }
    for outcome in outcomes {
        outcome.new_block_ids.retain(|id| saved_ids.contains(id));
    }
}

fn text_arg<'a>(op: &'a Value, key: &str) -> Result<Option<&'a str>, Failure> {
    match op.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if !text.is_empty() && text.len() <= 100 => Ok(Some(text)),
        Some(_) => Err(Failure::invalid(format!(
            "{key} must be a block id (a non-empty string)"
        ))),
    }
}

/// The blocks a `content` wrapper stands for. Markdown and plain text give general blocks (paragraphs,
/// headings, lists, quotes, code, dividers); a table, an image or a file is richtext: a block, a list of
/// blocks or a document.
fn content_blocks(op: &Value, plan: &mut Plan) -> Result<Vec<Value>, Failure> {
    let object = op
        .get("content")
        .and_then(Value::as_object)
        .filter(|object| is_wrapper(object))
        .ok_or_else(|| {
            Failure::invalid("content is required as {\"format\": ..., \"value\": ...}")
        })?;
    if object.get("format").and_then(Value::as_str) == Some("richtext")
        && let Some(Value::Array(blocks)) = object.get("value")
    {
        if object.len() != 2 {
            return Err(Failure::invalid(
                "content must contain exactly format and value",
            ));
        }
        return Ok(blocks.clone());
    }
    match parse_wrapper(object, "content")? {
        Content::Plain(text) => Ok(plain_to_doc(text)?
            .get("blocks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
        Content::Markdown(text) => {
            let converted = markdown_to_doc_blocks_strict(text)?;
            plan.files.extend(converted.files);
            plan.warnings.extend(converted.warnings);
            let mut blocks = converted
                .doc
                .get("blocks")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            // Markdown ids follow from its text; in a page they are made new.
            let mut ignore = HashMap::new();
            identify(&mut blocks, &mut ignore, false, &mut Vec::new())?;
            Ok(blocks)
        }
        Content::Richtext(root) => {
            let value = Value::Object(root.clone());
            if let Some(blocks) = value.get("blocks").and_then(Value::as_array) {
                Ok(blocks.clone())
            } else if value.get("type").is_some() {
                Ok(vec![value])
            } else {
                Err(Failure::invalid(
                    "richtext content is a block, or a document with blocks",
                ))
            }
        }
    }
}

/// The edits of a request, with what the converter found in the Markdown of them.
#[derive(Debug, Default)]
pub(crate) struct Plan {
    pub edits: Vec<Edit>,
    /// Files of this server the Markdown names as pictures, to be checked against the person and the page.
    pub files: Vec<String>,
    pub warnings: Vec<Value>,
}

/// Reads `operations` of the tool arguments.
pub(crate) fn parse(args: &Value) -> Result<Plan, Failure> {
    let list = args
        .get("operations")
        .and_then(Value::as_array)
        .filter(|list| !list.is_empty())
        .ok_or_else(|| Failure::invalid("operations must be a non-empty list"))?;
    if list.len() > MAX_OPERATIONS {
        return Err(Failure::invalid(format!(
            "at most {MAX_OPERATIONS} operations in one request"
        )));
    }
    let mut plan = Plan::default();
    for op in list {
        let edit = parse_one(op, &mut plan)?;
        plan.edits.push(edit);
    }
    Ok(plan)
}

fn parse_one(op: &Value, plan: &mut Plan) -> Result<Edit, Failure> {
    match op.get("op").and_then(Value::as_str) {
        Some("insert") => {
            let after = text_arg(op, "afterId")?;
            let before = text_arg(op, "beforeId")?;
            let parent = text_arg(op, "parentId")?.map(str::to_string);
            let edge = op.get("at").and_then(Value::as_str);
            let at = match (after, before, edge) {
                (Some(id), None, None) if parent.is_none() => Place::After(id.to_string()),
                (None, Some(id), None) if parent.is_none() => Place::Before(id.to_string()),
                (None, None, Some("start")) => Place::Start(parent),
                (None, None, Some("end")) => Place::End(parent),
                _ => {
                    return Err(Failure::invalid(
                        "insert needs exactly one place: afterId, beforeId, or at (start or end, with parentId for the inside of a block)",
                    ));
                }
            };
            Ok(Edit::Insert {
                at,
                blocks: content_blocks(op, plan)?,
            })
        }
        Some("replace") => {
            let id = text_arg(op, "blockId")?
                .ok_or_else(|| Failure::invalid("replace needs blockId"))?
                .to_string();
            let keep_children = op
                .get("keepChildren")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            Ok(Edit::Replace {
                id,
                blocks: content_blocks(op, plan)?,
                keep_children,
            })
        }
        Some("remove") => Ok(Edit::Remove {
            id: text_arg(op, "blockId")?
                .ok_or_else(|| Failure::invalid("remove needs blockId"))?
                .to_string(),
        }),
        _ => Err(Failure::invalid("op must be insert, replace or remove")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(id: &str, text: &str) -> Value {
        json!({"id": id, "type": "paragraph", "props": {}, "children": [],
               "content": [{"type": "text", "text": text, "styles": {}}]})
    }

    fn doc() -> Value {
        json!({"schema": "penfii.doc", "version": 1, "blocks": [
            p("a", "A"),
            {"id": "l", "type": "bulletListItem", "props": {}, "content": [], "children": [p("c1", "child")]},
            p("b", "B")]})
    }

    fn ids(doc: &Value) -> Vec<String> {
        fn walk(blocks: &[Value], out: &mut Vec<String>) {
            for b in blocks {
                out.push(b["id"].as_str().unwrap().to_string());
                walk(b["children"].as_array().unwrap(), out);
            }
        }
        let mut out = Vec::new();
        walk(doc["blocks"].as_array().unwrap(), &mut out);
        out
    }

    #[test]
    fn insert_goes_where_asked_and_keeps_every_other_id() {
        let mut page = doc();
        let edits = [
            Edit::Insert {
                at: Place::After("a".into()),
                blocks: vec![p("x", "X")],
            },
            Edit::Insert {
                at: Place::Before("a".into()),
                blocks: vec![p("w", "W")],
            },
            Edit::Insert {
                at: Place::End(Some("l".into())),
                blocks: vec![p("c2", "child 2")],
            },
            Edit::Insert {
                at: Place::Start(None),
                blocks: vec![p("s", "S")],
            },
        ];
        apply(&mut page, &edits).unwrap();
        assert_eq!(ids(&page), ["s", "w", "a", "x", "l", "c1", "c2", "b"]);
    }

    #[test]
    fn an_id_the_page_already_has_is_not_reused_by_an_insert() {
        let mut page = doc();
        let out = apply(
            &mut page,
            &[Edit::Insert {
                at: Place::End(None),
                blocks: vec![p("a", "again")],
            }],
        )
        .unwrap();
        let made = &out[0].new_block_ids;
        assert_eq!(made.len(), 1);
        assert_ne!(made[0], "a");
        assert_eq!(ids(&page).iter().filter(|id| *id == "a").count(), 1);
    }

    #[test]
    fn replace_keeps_the_children_unless_told_not_to_and_remove_takes_them() {
        let mut page = doc();
        apply(
            &mut page,
            &[Edit::Replace {
                id: "l".into(),
                blocks: vec![p("n", "new")],
                keep_children: true,
            }],
        )
        .unwrap();
        assert_eq!(ids(&page), ["a", "n", "c1", "b"]);
        apply(
            &mut page,
            &[Edit::Replace {
                id: "n".into(),
                blocks: vec![p("m", "m")],
                keep_children: false,
            }],
        )
        .unwrap();
        assert_eq!(ids(&page), ["a", "m", "b"]);
        apply(&mut page, &[Edit::Remove { id: "a".into() }]).unwrap();
        assert_eq!(ids(&page), ["m", "b"]);
    }

    #[test]
    fn an_edit_sees_the_ones_before_it_and_a_missing_block_stops_the_request() {
        let mut page = doc();
        let edits = [
            Edit::Insert {
                at: Place::After("a".into()),
                blocks: vec![p("x", "X")],
            },
            Edit::Remove { id: "x".into() },
            Edit::Remove { id: "nope".into() },
        ];
        let error = apply(&mut page, &edits).unwrap_err();
        assert_eq!(error.code, "block_not_found");
    }

    #[test]
    fn operations_are_read_strictly() {
        let args = json!({"operations": [
            {"op": "insert", "afterId": "a", "content": {"format": "markdown", "value": "# New\n\n- one"}},
            {"op": "replace", "blockId": "b", "content": {"format": "plain", "value": "text"}},
            {"op": "remove", "blockId": "c"}]});
        let edits = parse(&args).unwrap().edits;
        assert_eq!(edits.len(), 3);
        // Markdown ids are renewed: none is a text-derived id any other page could share.
        if let Edit::Insert { blocks, .. } = &edits[0] {
            assert_eq!(blocks.len(), 2);
            assert!(
                blocks
                    .iter()
                    .all(|b| Uuid::parse_str(b["id"].as_str().unwrap()).is_ok())
            );
        } else {
            panic!("not an insert");
        }
        for bad in [
            json!({"operations": []}),
            json!({"operations": [{"op": "move", "blockId": "a"}]}),
            json!({"operations": [{"op": "insert", "content": {"format": "plain", "value": "x"}}]}),
            json!({"operations": [{"op": "insert", "afterId": "a", "beforeId": "b", "content": {"format": "plain", "value": "x"}}]}),
            json!({"operations": [{"op": "remove"}]}),
            json!({"operations": [{"op": "insert", "at": "end", "content": {"format": "markdown", "value": "<div>raw</div>\n\ntext"}}]}),
        ] {
            assert!(parse(&bad).is_err(), "{bad}");
        }
        let html = parse(&json!({"operations": [{"op": "insert", "at": "end", "content": {"format": "markdown", "value": "<div>raw</div>\n\ntext"}}]})).unwrap_err();
        assert_eq!(html.code, "unsupported_markdown");
    }
}
