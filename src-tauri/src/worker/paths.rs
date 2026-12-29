//! Where the Node runtime and the worker script are found.

use std::path::{Path, PathBuf};

pub struct Launch {
    pub node: PathBuf,
    pub script: PathBuf,
}

/// The places to look, in order, so the search itself can be tested without an app.
pub struct SearchPlaces {
    pub node_env: Option<PathBuf>,
    pub script_env: Option<PathBuf>,
    pub resource_dir: Option<PathBuf>,
    pub repo_dist: PathBuf,
    pub path_env: Option<std::ffi::OsString>,
}

pub const NODE_EXE: &str = if cfg!(windows) { "node.exe" } else { "node" };

/// Finds Node and the worker script: first the environment variables, then the app's resource
/// folder, then PATH for Node or the repository build for the script. Returns an error when either is missing.
pub fn resolve(places: &SearchPlaces) -> Result<Launch, String> {
    let node = places
        .node_env
        .clone()
        .filter(|p| p.is_file())
        .or_else(|| {
            places
                .resource_dir
                .as_ref()
                .map(|dir| dir.join("node").join(NODE_EXE))
                .filter(|p| p.is_file())
        })
        .or_else(|| find_on_path(places.path_env.as_deref()))
        .ok_or_else(|| {
            "Node runtime not found: no node/node.exe next to the app, no LLM_WIKI_NODE, and no node on PATH".to_string()
        })?;
    let script = places
        .script_env
        .clone()
        .filter(|p| p.is_file())
        .or_else(|| {
            places
                .resource_dir
                .as_ref()
                .map(|dir| dir.join("worker").join("worker.mjs"))
                .filter(|p| p.is_file())
        })
        .or_else(|| Some(places.repo_dist.clone()).filter(|p| p.is_file()))
        .ok_or_else(|| {
            "Worker script not found: no worker/worker.mjs next to the app and no LLM_WIKI_WORKER; run npm run build:worker".to_string()
        })?;
    Ok(Launch {
        node: plain_path(node),
        script: plain_path(script),
    })
}

/// Tauri gives the resource folder as `\\?\C:\...` on Windows. Node cannot load a main script
/// from such a path (it fails with EISDIR on `C:`), so pass the ordinary form instead.
pub fn plain_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        if rest.as_bytes().get(1) == Some(&b':') {
            return PathBuf::from(rest);
        }
    }
    path
}

fn find_on_path(path_env: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    std::env::split_paths(path_env?)
        .map(|dir| dir.join(NODE_EXE))
        .find(|candidate| candidate.is_file())
}

/// `dist-worker/worker.mjs` in the repository this binary was built from (development builds).
pub fn repo_dist() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dist-worker")
        .join("worker.mjs")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("llmwiki-paths-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"").unwrap();
    }

    #[test]
    fn prefers_the_bundled_node_and_script_next_to_the_app() {
        let resources = temp_dir("bundled");
        touch(&resources.join("node").join(NODE_EXE));
        touch(&resources.join("worker").join("worker.mjs"));
        let launch = resolve(&SearchPlaces {
            node_env: None,
            script_env: None,
            resource_dir: Some(resources.clone()),
            repo_dist: resources.join("missing.mjs"),
            path_env: None,
        })
        .unwrap();
        assert_eq!(launch.node, resources.join("node").join(NODE_EXE));
        assert_eq!(launch.script, resources.join("worker").join("worker.mjs"));
        std::fs::remove_dir_all(resources).unwrap();
    }

    #[test]
    fn falls_back_to_node_on_path_and_the_repository_build() {
        let bin = temp_dir("path");
        touch(&bin.join(NODE_EXE));
        let repo = temp_dir("repo");
        touch(&repo.join("worker.mjs"));
        let launch = resolve(&SearchPlaces {
            node_env: None,
            script_env: None,
            resource_dir: Some(temp_dir("empty")),
            repo_dist: repo.join("worker.mjs"),
            path_env: Some(std::env::join_paths([bin.clone()]).unwrap()),
        })
        .unwrap();
        assert_eq!(launch.node, bin.join(NODE_EXE));
        assert_eq!(launch.script, repo.join("worker.mjs"));
        std::fs::remove_dir_all(bin).unwrap();
        std::fs::remove_dir_all(repo).unwrap();
    }

    #[test]
    fn removes_the_windows_long_path_prefix_that_node_cannot_load() {
        assert_eq!(
            plain_path(PathBuf::from(r"\\?\C:\Apps\LLM Wiki\worker\worker.mjs")),
            PathBuf::from(r"C:\Apps\LLM Wiki\worker\worker.mjs")
        );
        assert_eq!(
            plain_path(PathBuf::from(r"\\?\UNC\server\share\worker.mjs")),
            PathBuf::from(r"\\server\share\worker.mjs")
        );
        assert_eq!(
            plain_path(PathBuf::from(r"C:\Apps\worker.mjs")),
            PathBuf::from(r"C:\Apps\worker.mjs")
        );
        assert_eq!(
            plain_path(PathBuf::from("/opt/llm-wiki/worker.mjs")),
            PathBuf::from("/opt/llm-wiki/worker.mjs")
        );
    }

    #[test]
    fn explains_what_is_missing() {
        let empty = temp_dir("none");
        let err = resolve(&SearchPlaces {
            node_env: None,
            script_env: None,
            resource_dir: Some(empty.clone()),
            repo_dist: empty.join("missing.mjs"),
            path_env: Some(std::env::join_paths([empty.clone()]).unwrap()),
        })
        .err()
        .unwrap();
        assert!(err.starts_with("Node runtime not found"), "{err}");
        std::fs::remove_dir_all(empty).unwrap();
    }
}
