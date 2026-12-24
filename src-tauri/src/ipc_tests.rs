//! Calls commands through the production registry on Tauri's mock runtime, so
//! registration, argument names and error serialization are exercised too.

use super::*;
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{
    get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY,
};
use tauri::webview::InvokeRequest;
use tauri::{WebviewWindow, WebviewWindowBuilder};

fn mock_window() -> (tauri::App<MockRuntime>, WebviewWindow<MockRuntime>) {
    let app = mock_builder()
        .manage(CloseBehaviorState(Mutex::new("minimize".to_string())))
        .invoke_handler(app_invoke_handler!())
        .build(mock_context(noop_assets()))
        .expect("mock app builds with the production command registry");
    let window = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("mock window");
    (app, window)
}

fn invoke(window: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    let url = if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|body| body.deserialize::<Value>().expect("command returned JSON"))
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("llm-wiki-ipc-{name}-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn error_text(err: Value) -> String {
    err.as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| err.to_string())
}

#[test]
fn read_file_returns_text_content() {
    let (_app, window) = mock_window();
    let dir = temp_dir("read");
    let file = dir.join("note.md");
    std::fs::write(&file, "# Hello\n").unwrap();

    let res = invoke(
        &window,
        "read_file",
        json!({ "path": file.to_string_lossy() }),
    );

    assert_eq!(res, Ok(json!("# Hello\n")));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn read_file_reports_a_missing_file_as_an_error_string() {
    let (_app, window) = mock_window();
    let missing = temp_dir("missing").join("absent.md");

    let err = invoke(
        &window,
        "read_file",
        json!({ "path": missing.to_string_lossy() }),
    )
    .expect_err("missing file must be an error");

    assert!(
        err.is_string(),
        "errors reach the frontend as strings: {err}"
    );
    assert!(error_text(err).contains("absent.md"));
}

#[test]
fn snake_case_argument_names_are_rejected() {
    let (_app, window) = mock_window();
    let dir = temp_dir("keys");

    let err = invoke(
        &window,
        "get_file_change_queue",
        json!({ "project_path": dir.to_string_lossy() }),
    )
    .expect_err("Tauri maps camelCase keys; snake_case must not be accepted");

    assert!(error_text(err).contains("projectPath"));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn write_file_round_trips_and_rejects_relative_paths() {
    let (_app, window) = mock_window();
    let dir = temp_dir("write");
    let file = dir.join("sub").join("page.md");

    let written = invoke(
        &window,
        "write_file",
        json!({ "path": file.to_string_lossy(), "contents": "body" }),
    );
    assert_eq!(written, Ok(Value::Null));
    assert_eq!(
        invoke(
            &window,
            "read_file",
            json!({ "path": file.to_string_lossy() })
        ),
        Ok(json!("body"))
    );

    let relative = invoke(
        &window,
        "write_file",
        json!({ "path": "relative/page.md", "contents": "x" }),
    );
    assert!(relative.is_err());
    assert!(!std::path::Path::new("relative/page.md").exists());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn set_close_behavior_validates_its_value() {
    let (_app, window) = mock_window();

    assert_eq!(
        invoke(&window, "set_close_behavior", json!({ "value": "exit" })),
        Ok(json!("exit"))
    );
    let err = invoke(&window, "set_close_behavior", json!({ "value": "explode" }))
        .expect_err("unknown behaviours are rejected");
    assert!(error_text(err).contains("explode"));
}

#[test]
fn rescan_project_files_runs_on_a_generic_runtime() {
    let (_app, window) = mock_window();
    let root = temp_dir("rescan");
    std::fs::create_dir_all(root.join("raw/sources")).unwrap();
    std::fs::write(root.join("raw/sources/a.md"), "source").unwrap();

    let res = invoke(
        &window,
        "rescan_project_files",
        json!({ "projectId": "p1", "projectPath": root.to_string_lossy() }),
    )
    .expect("rescan succeeds");

    assert!(res.get("queue").is_some(), "unexpected shape: {res}");
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn agent_commands_reject_unknown_projects() {
    let (_app, window) = mock_window();

    let err = invoke(
        &window,
        "agent_list_sessions",
        json!({ "projectId": "no-such-project-7f3a" }),
    )
    .expect_err("unknown project");

    assert!(error_text(err).contains("Unknown project"));
}

#[test]
fn unregistered_commands_are_rejected() {
    let (_app, window) = mock_window();

    assert!(invoke(&window, "definitely_not_a_command", json!({})).is_err());
}
