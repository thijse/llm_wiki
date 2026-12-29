//! The Rust commands the worker may call (`host.invoke`). Only commands background work needs;
//! nothing that opens windows or dialogs. Arguments use the camelCase names Tauri uses, so the
//! TypeScript calls in src/commands are the same in the app window and in the worker.

use crate::commands::{
    claude_cli, codex_cli, external_search, extract_images, file_sync, fs, search, vectorstore,
};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};

/// Commands only the worker needs; they are not Tauri commands of the app window.
#[cfg(test)]
const WORKER_ONLY_COMMANDS: &[&str] = &[
    "store_get",
    "plugin_bundled_dir",
    "plugin_credential_get",
    "plugin_assign_job",
    "plugin_release_job",
];

pub const WORKER_COMMANDS: &[&str] = &[
    "read_file",
    "write_file",
    "write_file_atomic",
    "write_file_base64",
    "read_file_as_base64",
    "list_directory",
    "copy_file",
    "copy_directory",
    "create_directory",
    "delete_file",
    "file_exists",
    "get_file_modified_time",
    "get_file_size",
    "get_file_md5",
    "preprocess_file",
    "find_related_wiki_pages",
    "search_project",
    "get_page_links",
    "get_change_records",
    "move_change_records",
    "get_recent_changes",
    "embedding_fetch",
    "embedding_fetch_batch",
    "vector_upsert_chunks",
    "vector_search_chunks",
    "vector_delete_page",
    "vector_count_chunks",
    "vector_clear_chunks",
    "vector_optimize_chunks",
    "vector_legacy_row_count",
    "vector_drop_legacy",
    "extract_pdf_images_cmd",
    "extract_office_images_cmd",
    "extract_and_save_pdf_images_cmd",
    "extract_and_save_office_images_cmd",
    "claude_cli_spawn",
    "claude_cli_kill",
    "codex_cli_spawn",
    "codex_cli_kill",
    "start_project_file_watcher",
    "stop_project_file_watcher",
    "rescan_project_files",
    "invalidate_project_file_snapshot_paths",
    "take_pending_clips",
    "web_search",
    "anytxt_search",
    "store_get",
    "plugin_data_dir",
    "plugin_bundled_dir",
    "plugin_credential_status",
    "plugin_credential_get",
    "plugin_assign_job",
    "plugin_release_job",
];

fn arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
    let value = args.get(key).cloned().unwrap_or(Value::Null);
    serde_json::from_value(value).map_err(|e| format!("Invalid argument \"{key}\": {e}"))
}

fn to_json<T: Serialize>(result: Result<T, String>) -> Result<Value, String> {
    result.and_then(|value| serde_json::to_value(value).map_err(|e| e.to_string()))
}

/// The worker never writes as the user: a write without an author is recorded as unnamed background work.
fn worker_author(args: &Value) -> Result<fs::WriteAuthor, String> {
    let mut who: fs::WriteAuthor = arg::<Option<fs::WriteAuthor>>(args, "who")?.unwrap_or_default();
    if who.author.as_deref().is_none_or(|author| author == "user") {
        who.author = Some("maintenance:worker".to_string());
        who.reason = Some("Background work that did not name itself".to_string());
    }
    Ok(who)
}

/// Like [`worker_author`] for moving change records; the caller's reason is kept.
fn worker_record_mover(
    who: Option<crate::write_gate::RecordMover>,
) -> Option<crate::write_gate::RecordMover> {
    let unnamed = who
        .as_ref()
        .and_then(|w| w.author.as_deref())
        .is_none_or(|author| author == "user");
    if !unnamed {
        return who;
    }
    Some(crate::write_gate::RecordMover {
        author: Some("maintenance:worker".to_string()),
        reason: who.and_then(|w| w.reason),
    })
}

/// Runs a blocking command (one that reads or hashes many files) off the async threads.
async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

pub async fn host_invoke<R: Runtime>(
    app: &AppHandle<R>,
    command: &str,
    a: &Value,
) -> Result<Value, String> {
    if !WORKER_COMMANDS.contains(&command) {
        return Err(format!("The background worker may not call \"{command}\""));
    }
    match command {
        "read_file" => to_json(fs::read_file(arg(a, "path")?, arg(a, "extractImages")?).await),
        "write_file" => to_json(
            fs::write_file(
                arg(a, "path")?,
                arg(a, "contents")?,
                Some(worker_author(a)?),
            )
            .await,
        ),
        "write_file_atomic" => to_json(
            fs::write_file_atomic(
                arg(a, "path")?,
                arg(a, "contents")?,
                Some(worker_author(a)?),
            )
            .await,
        ),
        "write_file_base64" => to_json(
            fs::write_file_base64(arg(a, "path")?, arg(a, "base64")?, Some(worker_author(a)?))
                .await,
        ),
        "read_file_as_base64" => to_json(fs::read_file_as_base64(arg(a, "path")?).await),
        "list_directory" => to_json(
            fs::list_directory(
                arg(a, "path")?,
                arg(a, "includeHidden")?,
                arg(a, "maxDepth")?,
            )
            .await,
        ),
        "copy_file" => to_json(
            fs::copy_file(
                arg(a, "source")?,
                arg(a, "destination")?,
                Some(worker_author(a)?),
            )
            .await,
        ),
        "copy_directory" => {
            to_json(fs::copy_directory(arg(a, "source")?, arg(a, "destination")?).await)
        }
        "create_directory" => to_json(fs::create_directory(arg(a, "path")?).await),
        "delete_file" => to_json(fs::delete_file(arg(a, "path")?, Some(worker_author(a)?)).await),
        "file_exists" => to_json(fs::file_exists(arg(a, "path")?).await),
        "get_file_modified_time" => to_json(fs::get_file_modified_time(arg(a, "path")?).await),
        "get_file_size" => to_json(fs::get_file_size(arg(a, "path")?).await),
        "get_file_md5" => to_json(fs::get_file_md5(arg(a, "path")?).await),
        "preprocess_file" => to_json(fs::preprocess_file(arg(a, "path")?).await),
        "find_related_wiki_pages" => to_json(
            fs::find_related_wiki_pages(arg(a, "projectPath")?, arg(a, "sourceName")?).await,
        ),
        "search_project" => to_json(
            search::search_project(
                arg(a, "projectPath")?,
                arg(a, "query")?,
                arg(a, "topK")?,
                arg(a, "includeContent")?,
                arg(a, "queryEmbedding")?,
                arg(a, "embeddingConfig")?,
                arg(a, "options")?,
            )
            .await,
        ),
        "get_page_links" => {
            to_json(search::get_page_links(arg(a, "projectPath")?, arg(a, "filePath")?).await)
        }
        "get_change_records" => to_json(
            crate::write_gate::get_change_records(arg(a, "projectPath")?, arg(a, "filePath")?)
                .await,
        ),
        "get_recent_changes" => to_json(
            crate::write_gate::get_recent_changes(
                arg(a, "projectPath")?,
                arg(a, "filePath")?,
                arg(a, "reader")?,
            )
            .await,
        ),
        "move_change_records" => to_json(
            crate::write_gate::move_change_records(
                arg(a, "projectPath")?,
                arg(a, "fromPath")?,
                arg(a, "toPath")?,
                arg(a, "action")?,
                worker_record_mover(arg(a, "who")?),
            )
            .await,
        ),
        "embedding_fetch" => to_json(
            search::embedding_fetch(arg(a, "text")?, arg(a, "cfg")?, arg(a, "maxRetries")?).await,
        ),
        "embedding_fetch_batch" => {
            to_json(search::embedding_fetch_batch(arg(a, "texts")?, arg(a, "cfg")?).await)
        }
        "vector_upsert_chunks" => to_json(
            vectorstore::vector_upsert_chunks(
                arg(a, "projectPath")?,
                arg(a, "pageId")?,
                arg(a, "chunks")?,
            )
            .await,
        ),
        "vector_search_chunks" => to_json(
            vectorstore::vector_search_chunks(
                arg(a, "projectPath")?,
                arg(a, "queryEmbedding")?,
                arg(a, "topK")?,
            )
            .await,
        ),
        "vector_delete_page" => to_json(
            vectorstore::vector_delete_page(arg(a, "projectPath")?, arg(a, "pageId")?).await,
        ),
        "vector_count_chunks" => {
            to_json(vectorstore::vector_count_chunks(arg(a, "projectPath")?).await)
        }
        "vector_clear_chunks" => {
            to_json(vectorstore::vector_clear_chunks(arg(a, "projectPath")?).await)
        }
        "vector_optimize_chunks" => {
            to_json(vectorstore::vector_optimize_chunks(arg(a, "projectPath")?).await)
        }
        "vector_legacy_row_count" => {
            to_json(vectorstore::vector_legacy_row_count(arg(a, "projectPath")?).await)
        }
        "vector_drop_legacy" => {
            to_json(vectorstore::vector_drop_legacy(arg(a, "projectPath")?).await)
        }
        "extract_pdf_images_cmd" => {
            to_json(extract_images::extract_pdf_images_cmd(arg(a, "path")?).await)
        }
        "extract_office_images_cmd" => {
            to_json(extract_images::extract_office_images_cmd(arg(a, "path")?).await)
        }
        "extract_and_save_pdf_images_cmd" => to_json(
            extract_images::extract_and_save_pdf_images_cmd(
                arg(a, "sourcePath")?,
                arg(a, "destDir")?,
                arg(a, "relTo")?,
            )
            .await,
        ),
        "extract_and_save_office_images_cmd" => to_json(
            extract_images::extract_and_save_office_images_cmd(
                arg(a, "sourcePath")?,
                arg(a, "destDir")?,
                arg(a, "relTo")?,
            )
            .await,
        ),
        "claude_cli_spawn" => to_json(
            claude_cli::claude_cli_spawn(
                app.clone(),
                app.state::<claude_cli::ClaudeCliState>(),
                arg(a, "streamId")?,
                arg(a, "model")?,
                arg(a, "messages")?,
                arg(a, "isolateLocalConfig")?,
                arg(a, "workingDirectory")?,
            )
            .await,
        ),
        "claude_cli_kill" => to_json(
            claude_cli::claude_cli_kill(
                app.state::<claude_cli::ClaudeCliState>(),
                arg(a, "streamId")?,
            )
            .await,
        ),
        "codex_cli_spawn" => to_json(
            codex_cli::codex_cli_spawn(
                app.clone(),
                app.state::<codex_cli::CodexCliState>(),
                arg(a, "streamId")?,
                arg(a, "model")?,
                arg(a, "prompt")?,
                arg(a, "isolateLocalConfig")?,
                arg(a, "timeoutMinutes")?,
                arg(a, "workingDirectory")?,
            )
            .await,
        ),
        "codex_cli_kill" => to_json(
            codex_cli::codex_cli_kill(app.state::<codex_cli::CodexCliState>(), arg(a, "streamId")?)
                .await,
        ),
        "start_project_file_watcher" => {
            let (app, id, path, config) = (
                app.clone(),
                arg(a, "projectId")?,
                arg(a, "projectPath")?,
                arg(a, "sourceWatchConfig")?,
            );
            to_json(
                blocking(move || {
                    file_sync::start_project_file_watcher(
                        app.clone(),
                        app.state::<file_sync::FileSyncState>(),
                        id,
                        path,
                        config,
                    )
                })
                .await,
            )
        }
        "stop_project_file_watcher" => to_json(file_sync::stop_project_file_watcher(
            app.state::<file_sync::FileSyncState>(),
        )),
        "rescan_project_files" => {
            let (app, id, path, config, roots_only) = (
                app.clone(),
                arg(a, "projectId")?,
                arg(a, "projectPath")?,
                arg(a, "sourceWatchConfig")?,
                arg(a, "watchRootsOnly")?,
            );
            to_json(
                blocking(move || {
                    file_sync::rescan_project_files(app, id, path, config, roots_only)
                })
                .await,
            )
        }
        "invalidate_project_file_snapshot_paths" => {
            let (path, paths) = (arg(a, "projectPath")?, arg(a, "paths")?);
            to_json(
                blocking(move || file_sync::invalidate_project_file_snapshot_paths(path, paths))
                    .await,
            )
        }
        "take_pending_clips" => to_json(Ok(crate::clip_server::take_pending_clips())),
        "web_search" => to_json(
            external_search::web_search(arg(a, "query")?, arg(a, "config")?, arg(a, "maxResults")?)
                .await,
        ),
        "anytxt_search" => to_json(
            external_search::anytxt_search(
                arg(a, "query")?,
                arg(a, "config")?,
                arg(a, "maxResults")?,
            )
            .await,
        ),
        "store_get" => store_get(app, &arg::<String>(a, "name")?, &arg::<String>(a, "key")?),
        "plugin_data_dir" => to_json(crate::plugins::plugin_data_dir(app.clone())),
        "plugin_bundled_dir" => to_json(crate::plugins::plugin_bundled_dir(app.clone())),
        "plugin_credential_status" => to_json(crate::plugins::plugin_credential_status(
            arg(a, "pluginId")?,
            arg(a, "key")?,
        )),
        "plugin_credential_get" => to_json(crate::plugins::plugin_credential_get(
            &arg::<String>(a, "pluginId")?,
            &arg::<String>(a, "key")?,
        )),
        "plugin_assign_job" => to_json(crate::plugins::plugin_assign_job(
            app.state::<crate::plugins::PluginRuntimeState>(),
            arg(a, "runId")?,
            arg(a, "pid")?,
        )),
        "plugin_release_job" => to_json(crate::plugins::plugin_release_job(
            app.state::<crate::plugins::PluginRuntimeState>(),
            &arg::<String>(a, "runId")?,
            arg(a, "terminate")?,
        )),
        other => Err(format!("No dispatcher for allowed command \"{other}\"")),
    }
}

/// Read from the settings store the app window uses (the same in-memory instance).
fn store_get<R: Runtime>(app: &AppHandle<R>, name: &str, key: &str) -> Result<Value, String> {
    use tauri_plugin_store::StoreExt;
    let store = match app.get_store(name) {
        Some(store) => store,
        None => app.store(name).map_err(|e| e.to_string())?,
    };
    Ok(store.get(key).unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_allowed_command_is_a_registered_app_command_or_worker_only() {
        let lib = include_str!("../lib.rs");
        for name in WORKER_COMMANDS {
            if WORKER_ONLY_COMMANDS.contains(name) {
                continue;
            }
            assert!(
                lib.contains(&format!("::{name},"))
                    || lib.contains(&format!("            {name},")),
                "{name} is allowed for the worker but not registered in generate_handler!"
            );
        }
    }

    #[test]
    fn reads_camel_case_arguments_and_reports_bad_ones() {
        let args = json!({ "path": "a.md", "extractImages": true });
        assert_eq!(arg::<String>(&args, "path").unwrap(), "a.md");
        assert_eq!(
            arg::<Option<bool>>(&args, "extractImages").unwrap(),
            Some(true)
        );
        assert_eq!(arg::<Option<usize>>(&args, "maxDepth").unwrap(), None);
        let err = arg::<String>(&json!({ "path": 3 }), "path").unwrap_err();
        assert!(err.contains("\"path\""), "{err}");
    }

    #[test]
    fn the_worker_never_writes_or_moves_records_as_the_user() {
        for args in [
            json!({}),
            json!({ "who": { "author": "user", "reason": "x" } }),
        ] {
            let who = worker_author(&args).unwrap();
            assert_eq!(who.author.as_deref(), Some("maintenance:worker"));
        }
        let named =
            worker_author(&json!({ "who": { "author": "ingest", "reason": "r" } })).unwrap();
        assert_eq!(named.author.as_deref(), Some("ingest"));

        let moved = worker_record_mover(None).unwrap();
        assert_eq!(moved.author.as_deref(), Some("maintenance:worker"));
        let as_user = worker_record_mover(Some(crate::write_gate::RecordMover {
            author: Some("user".to_string()),
            reason: Some("Merged".to_string()),
        }))
        .unwrap();
        assert_eq!(as_user.author.as_deref(), Some("maintenance:worker"));
        assert_eq!(as_user.reason.as_deref(), Some("Merged"));
        let dedup = worker_record_mover(Some(crate::write_gate::RecordMover {
            author: Some("maintenance:dedup-merge".to_string()),
            reason: None,
        }))
        .unwrap();
        assert_eq!(dedup.author.as_deref(), Some("maintenance:dedup-merge"));
    }
}
