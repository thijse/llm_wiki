//! Project data policy for the chat agent: pages and sources marked
//! `data_class: restricted` reach only providers that
//! `.llm-wiki/data-policy.json` allows. Mirrors `isProviderAllowedForDataClass`
//! in `src/lib/platform-services.ts`.

use std::fs;
use std::io::Read;
use std::path::Path;

use serde_json::Value;

use super::types::AgentReference;

/// Reads the `data_class` value from a Markdown page's YAML frontmatter.
pub fn page_data_class(content: &str) -> Option<String> {
    let body = content.strip_prefix('\u{feff}').unwrap_or(content);
    let rest = body
        .strip_prefix("---\r\n")
        .or_else(|| body.strip_prefix("---\n"))?;
    for line in rest.lines() {
        let trimmed = line.trim();
        if trimmed == "---" {
            break;
        }
        if let Some(value) = trimmed.strip_prefix("data_class:") {
            let value = value.trim().trim_matches(|c| c == '"' || c == '\'');
            if !value.is_empty() {
                return Some(value.to_ascii_lowercase());
            }
        }
    }
    None
}

/// Whether `provider` may receive data of `data_class` in this project.
pub fn provider_allowed_for_class(project_path: &str, provider: &str, data_class: &str) -> bool {
    let policy = read_policy(project_path);
    if let Some(classes) = policy
        .as_ref()
        .and_then(|p| p.get("allowedClassesByProvider"))
        .and_then(|m| m.get(provider))
        .and_then(Value::as_array)
    {
        return classes
            .iter()
            .filter_map(Value::as_str)
            .any(|c| c == data_class);
    }
    if data_class != "restricted" || provider == "ollama" {
        return true;
    }
    policy
        .as_ref()
        .and_then(|p| p.get("allowedRestrictedProviders"))
        .and_then(Value::as_array)
        .is_some_and(|list| list.iter().filter_map(Value::as_str).any(|p| p == provider))
}

fn read_policy(project_path: &str) -> Option<Value> {
    let path = Path::new(project_path)
        .join(".llm-wiki")
        .join("data-policy.json");
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&text)
        .ok()
        .filter(Value::is_object)
}

/// Whether a page's content may go to the model, given whether restricted content is allowed.
pub fn content_allowed(content: &str, restricted_allowed: bool) -> bool {
    restricted_allowed || page_data_class(content).as_deref() != Some("restricted")
}

/// Drops search results whose page or source file is marked restricted.
pub fn filter_references(
    project_path: &str,
    references: Vec<AgentReference>,
    restricted_allowed: bool,
) -> Vec<AgentReference> {
    if restricted_allowed {
        return references;
    }
    references
        .into_iter()
        .filter(|reference| !file_is_restricted(project_path, &reference.path))
        .collect()
}

fn file_is_restricted(project_path: &str, rel_path: &str) -> bool {
    let rel = rel_path.replace('\\', "/");
    if rel.is_empty() || rel.split('/').any(|seg| seg == "..") {
        return false;
    }
    let path = Path::new(project_path).join(&rel);
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    // Frontmatter sits at the top; a bounded read keeps large sources cheap.
    let mut head = String::new();
    if file.take(8192).read_to_string(&mut head).is_err() {
        // Binary or non-UTF-8 sources carry no frontmatter marking.
        return false;
    }
    page_data_class(&head).as_deref() == Some("restricted")
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn reads_data_class_from_frontmatter_only() {
        assert_eq!(
            page_data_class("---\ntitle: A\ndata_class: \"restricted\"\n---\n# A").as_deref(),
            Some("restricted")
        );
        assert_eq!(page_data_class("# A\n\ndata_class: restricted"), None);
        assert_eq!(
            page_data_class("---\ntitle: A\n---\ndata_class: restricted"),
            None
        );
    }

    #[test]
    fn restricted_needs_local_or_approved_provider() {
        let root = std::env::temp_dir().join(format!("llm-wiki-policy-{}", Uuid::new_v4()));
        let project = root.to_str().unwrap();
        assert!(!provider_allowed_for_class(project, "openai", "restricted"));
        assert!(provider_allowed_for_class(project, "ollama", "restricted"));
        assert!(provider_allowed_for_class(project, "openai", "internal"));

        fs::create_dir_all(root.join(".llm-wiki")).unwrap();
        fs::write(
            root.join(".llm-wiki/data-policy.json"),
            r#"{ "allowedRestrictedProviders": ["azure"] }"#,
        )
        .unwrap();
        assert!(provider_allowed_for_class(project, "azure", "restricted"));
        assert!(!provider_allowed_for_class(project, "openai", "restricted"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn filter_references_drops_restricted_files() {
        let root = std::env::temp_dir().join(format!("llm-wiki-policy-refs-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("wiki")).unwrap();
        fs::write(
            root.join("wiki/secret.md"),
            "---\ndata_class: restricted\n---\nx",
        )
        .unwrap();
        fs::write(root.join("wiki/open.md"), "---\ntitle: Open\n---\nx").unwrap();
        let reference = |path: &str| AgentReference {
            title: path.to_string(),
            path: path.to_string(),
            kind: "wiki".to_string(),
            snippet: None,
            score: None,
            knowledge_context: None,
        };
        let refs = vec![reference("wiki/secret.md"), reference("wiki/open.md")];
        let project = root.to_str().unwrap();
        let kept = filter_references(project, refs.clone(), false);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].path, "wiki/open.md");
        assert_eq!(filter_references(project, refs, true).len(), 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn content_filter_blocks_restricted_pages_only() {
        let restricted = "---\ndata_class: restricted\n---\nsecret";
        assert!(!content_allowed(restricted, false));
        assert!(content_allowed(restricted, true));
        assert!(content_allowed("---\ndata_class: internal\n---\nok", false));
    }
}
