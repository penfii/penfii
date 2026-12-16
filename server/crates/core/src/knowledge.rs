//! Operator configuration of Docs and their search entries. Every value is an initial default for self-hosted
//! installs, never a product limit. `from_env` refuses to start on a value that is not a positive number.
//! (The `PENFII_DOC_COLLAB_*` and `PENFII_DOC_MATERIALIZE_*` variables of the removed co-editing layer are ignored.)

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeConfig {
    pub doc_max_content_bytes: u64,
    pub doc_file_orphan_grace_seconds: u64,
    pub search_doc_body_max_bytes: u64,
    pub search_comments_max_bytes: u64,
}

impl Default for KnowledgeConfig {
    fn default() -> Self {
        Self {
            doc_max_content_bytes: 4_194_304,
            doc_file_orphan_grace_seconds: 3_600,
            search_doc_body_max_bytes: 524_288,
            search_comments_max_bytes: 51_200,
        }
    }
}

impl KnowledgeConfig {
    /// Reads the environment. An unset variable keeps its default; a set one must be a positive
    /// integer.
    pub fn from_env() -> Result<Self, String> {
        Self::from_lookup(|name| crate::config::get(&crate::config::process_env, name))
    }

    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let mut config = Self::default();
        let fields: [(&str, &mut u64); 4] = [
            (
                "PENFII_DOC_MAX_CONTENT_BYTES",
                &mut config.doc_max_content_bytes,
            ),
            (
                "PENFII_DOC_FILE_ORPHAN_GRACE_SECONDS",
                &mut config.doc_file_orphan_grace_seconds,
            ),
            (
                "PENFII_SEARCH_DOC_BODY_MAX_BYTES",
                &mut config.search_doc_body_max_bytes,
            ),
            (
                "PENFII_SEARCH_COMMENTS_MAX_BYTES",
                &mut config.search_comments_max_bytes,
            ),
        ];
        for (name, slot) in fields {
            if let Some(raw) = lookup(name) {
                let raw = raw.trim();
                if raw.is_empty() {
                    continue;
                }
                match raw.parse::<u64>() {
                    Ok(value) if value > 0 => *slot = value,
                    _ => {
                        return Err(format!("{name} must be a positive integer, got {raw:?}"));
                    }
                }
            }
        }
        Ok(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn with(pairs: &[(&str, &str)]) -> Result<KnowledgeConfig, String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        KnowledgeConfig::from_lookup(|name| map.get(name).cloned())
    }

    #[test]
    fn defaults_are_the_documented_ones() {
        let config = with(&[]).unwrap();
        assert_eq!(config, KnowledgeConfig::default());
        assert_eq!(config.doc_max_content_bytes, 4_194_304);
    }

    #[test]
    fn a_configured_value_is_used() {
        let config = with(&[("PENFII_DOC_MAX_CONTENT_BYTES", "1000")]).unwrap();
        assert_eq!(config.doc_max_content_bytes, 1000);
    }

    #[test]
    fn the_variables_of_the_removed_co_editing_layer_are_ignored() {
        let config = with(&[
            ("PENFII_DOC_COLLAB_MAX_ROOMS", "0"),
            ("PENFII_DOC_MATERIALIZE_DEBOUNCE_MS", "5000"),
        ])
        .unwrap();
        assert_eq!(config, KnowledgeConfig::default());
    }

    #[test]
    fn invalid_values_fail_with_the_variable_name() {
        for (name, value) in [
            ("PENFII_SEARCH_COMMENTS_MAX_BYTES", "-3"),
            ("PENFII_SEARCH_COMMENTS_MAX_BYTES", "lots"),
            ("PENFII_DOC_MAX_CONTENT_BYTES", "0"),
        ] {
            let error = with(&[(name, value)]).unwrap_err();
            assert!(error.contains(name), "{error}");
        }
    }
}
