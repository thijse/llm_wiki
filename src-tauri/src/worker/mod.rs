//! The background worker: a Node process that runs ingest (and later other background work and
//! the plugin host) so it does not depend on the app window. Rust starts and supervises it and
//! talks JSON-RPC 2.0 over its stdin/stdout. See plans/background-worker-detailed-design.md.

mod dispatch;
mod events;
#[cfg(windows)]
mod job;
mod paths;

use events::{EventLog, EventsSince};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, EventId, Listener, Manager, Runtime};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

pub const PROTOCOL_VERSION: u64 = 1;
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
const STATUS_EVENT: &str = "worker://status";
const RELAY_EVENT: &str = "worker://event";
const EVENT_LOG_CAPACITY: usize = 5_000;
const RESTART_DELAYS_SECS: [u64; 3] = [1, 5, 30];
const MAX_FAILURES: usize = 5;
const FAILURE_WINDOW: Duration = Duration::from_secs(600);
/// After quick restarts failed (or a start cannot work, like a missing Node), try again after
/// these pauses, then every hour: the cause may go away (a network drive, an update).
const HOLD_OFF_SECS: [u64; 4] = [300, 900, 1800, 3600];
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WorkerState {
    Starting,
    Ready,
    Restarting,
    Failed,
    Stopped,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerStatus {
    pub state: WorkerState,
    /// Increases each time a worker process becomes ready; the window re-sends its state when it changes.
    pub generation: u64,
    pub last_error: Option<String>,
    pub worker_version: Option<String>,
    pub node_version: Option<String>,
    /// When the supervisor tries to start the worker again (milliseconds since 1970), while it waits.
    pub next_retry_at_ms: Option<u64>,
}

/// Why a worker call failed. `code` is the JSON-RPC error code when the worker itself refused
/// the call (for example -32600 for a malformed request); it is `None` when the worker was not
/// running, exited, or did not answer in time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerCallError {
    pub code: Option<i64>,
    pub message: String,
}

impl WorkerCallError {
    fn transport(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }
}

type Reply = oneshot::Sender<Result<Value, WorkerCallError>>;

struct Inner {
    status: WorkerStatus,
    writer: Option<mpsc::UnboundedSender<String>>,
    pending: HashMap<u64, Reply>,
    next_id: u64,
    events: EventLog,
    settings: Option<Value>,
    failures: Vec<Instant>,
    /// Long pauses taken since the worker last ran; picks the next pause.
    hold_offs: usize,
    stopping: bool,
    listeners: HashMap<String, EventId>,
    restart_now: Option<oneshot::Sender<()>>,
}

#[derive(Clone)]
pub struct WorkerSupervisor {
    inner: Arc<Mutex<Inner>>,
}

impl Default for WorkerSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

enum RunEnd {
    /// The process exited or could not start; try again after a delay.
    Retry(String),
    /// Retrying won't help (no Node, wrong protocol version).
    Fatal(String),
}

impl WorkerSupervisor {
    /// Creates a supervisor in the starting state; no process runs until `start` is called.
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                status: WorkerStatus {
                    state: WorkerState::Starting,
                    generation: 0,
                    last_error: None,
                    worker_version: None,
                    node_version: None,
                    next_retry_at_ms: None,
                },
                writer: None,
                pending: HashMap::new(),
                next_id: 1,
                events: EventLog::new(EVENT_LOG_CAPACITY),
                settings: None,
                failures: Vec::new(),
                hold_offs: 0,
                stopping: false,
                listeners: HashMap::new(),
                restart_now: None,
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Returns a copy of the worker's current state, versions and last error.
    pub fn status(&self) -> WorkerStatus {
        self.lock().status.clone()
    }

    /// Tells whether the worker has started and can take calls.
    pub fn is_ready(&self) -> bool {
        self.lock().status.state == WorkerState::Ready
    }

    /// Returns the relayed worker events after the given id, so a reloaded window can catch up.
    pub fn events_since(&self, after: u64) -> EventsSince {
        self.lock().events.since(after)
    }

    /// Starts the supervision loop.
    pub fn start<R: Runtime>(&self, app: AppHandle<R>) {
        let me = self.clone();
        tauri::async_runtime::spawn(async move { me.supervise(app).await });
    }

    /// Ends the current process; the supervision loop starts a new one at once.
    pub fn restart(&self) {
        let mut inner = self.lock();
        inner.failures.clear();
        inner.hold_offs = 0;
        if let Some(writer) = inner.writer.as_ref() {
            if writer
                .send(request_line(0, "shutdown", &Value::Null))
                .is_err()
            {
                eprintln!("[worker] restart: the worker had already stopped");
            }
        }
        if let Some(now) = inner.restart_now.take() {
            // The supervision loop is no longer waiting when this fails; it restarts by itself.
            now.send(()).ok();
        }
    }

    /// Asks the worker to save its state and exit; used when the app exits.
    pub fn shutdown_blocking(&self) {
        let ready = {
            let mut inner = self.lock();
            inner.stopping = true;
            inner.status.state == WorkerState::Ready
        };
        if ready {
            let me = self.clone();
            let result = tauri::async_runtime::block_on(async move {
                me.request("shutdown", Value::Null, SHUTDOWN_TIMEOUT).await
            });
            if let Err(message) = result {
                eprintln!("[worker] shutdown: {message}");
            }
        }
    }

    /// Calls a worker method and waits for the answer, giving up after `timeout`.
    /// Errors are returned as a plain message.
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.request_detailed(method, params, timeout)
            .await
            .map_err(|error| error.message)
    }

    /// Like `request`, but keeps the worker's error code.
    pub async fn request_detailed(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, WorkerCallError> {
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut inner = self.lock();
            let Some(writer) = inner.writer.clone() else {
                return Err(WorkerCallError::transport(not_ready_message(&inner.status)));
            };
            let id = inner.next_id;
            inner.next_id += 1;
            inner.pending.insert(id, tx);
            if writer.send(request_line(id, method, &params)).is_err() {
                inner.pending.remove(&id);
                return Err(WorkerCallError::transport(
                    "The background worker is not running",
                ));
            }
            id
        };
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(WorkerCallError::transport(
                "The background worker stopped before answering",
            )),
            Err(_) => {
                self.lock().pending.remove(&id);
                self.send(&notification_line("$/cancel", &json!({ "id": id })));
                Err(WorkerCallError::transport(format!(
                    "The background worker did not answer \"{method}\" within {} s",
                    timeout.as_secs()
                )))
            }
        }
    }

    /// Notifications from the app window. The settings snapshot is kept for worker restarts.
    pub fn notify(&self, method: &str, params: Value) {
        if method == "settings.update" {
            self.lock().settings = Some(params.clone());
        }
        self.send(&notification_line(method, &params));
    }

    fn send(&self, line: &str) {
        if let Some(writer) = self.lock().writer.as_ref() {
            // Fails only while the worker is exiting; on_exit then rejects what is pending.
            writer.send(line.to_string()).ok();
        }
    }

    fn set_state<R: Runtime>(&self, app: &AppHandle<R>, state: WorkerState, error: Option<String>) {
        self.set_state_with_retry(app, state, error, None);
    }

    fn set_state_with_retry<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        state: WorkerState,
        error: Option<String>,
        next_retry_at_ms: Option<u64>,
    ) {
        let status = {
            let mut inner = self.lock();
            inner.status.state = state;
            inner.status.next_retry_at_ms = next_retry_at_ms;
            if error.is_some() {
                inner.status.last_error = error;
            }
            inner.status.clone()
        };
        if let Err(e) = app.emit(STATUS_EVENT, status) {
            eprintln!("[worker] could not report the status to the window: {e}");
        }
    }

    async fn supervise<R: Runtime>(self, app: AppHandle<R>) {
        loop {
            self.set_state(&app, WorkerState::Starting, None);
            let end = self.run_once(&app).await;
            if self.lock().stopping {
                self.set_state(&app, WorkerState::Stopped, None);
                return;
            }
            let (message, fatal) = match end {
                RunEnd::Retry(message) => (message, false),
                RunEnd::Fatal(message) => (message, true),
            };
            eprintln!("[worker] {message}");
            let (failures, hold_offs) = {
                let mut inner = self.lock();
                let now = Instant::now();
                inner
                    .failures
                    .retain(|t| now.duration_since(*t) < FAILURE_WINDOW);
                inner.failures.push(now);
                (inner.failures.len(), inner.hold_offs)
            };
            let retry = plan_retry(failures, hold_offs, fatal);
            if retry.hold_off {
                let mut inner = self.lock();
                inner.hold_offs += 1;
                inner.failures.clear();
            }
            let next_retry_at_ms = now_ms().saturating_add(retry.delay_secs.saturating_mul(1000));
            self.set_state_with_retry(&app, retry.state, Some(message), Some(next_retry_at_ms));
            let (tx, rx) = oneshot::channel();
            self.lock().restart_now = Some(tx);
            // Either the pause passed or a restart was requested; both mean: start again.
            tokio::time::timeout(Duration::from_secs(retry.delay_secs), rx)
                .await
                .ok();
        }
    }

    async fn run_once<R: Runtime>(&self, app: &AppHandle<R>) -> RunEnd {
        let resource_dir = app.path().resource_dir().ok();
        let launch = match paths::resolve(&paths::SearchPlaces {
            node_env: std::env::var_os("LLM_WIKI_NODE").map(PathBuf::from),
            script_env: std::env::var_os("LLM_WIKI_WORKER").map(PathBuf::from),
            resource_dir,
            repo_dist: paths::repo_dist(),
            path_env: std::env::var_os("PATH"),
        }) {
            Ok(launch) => launch,
            Err(message) => return RunEnd::Fatal(message),
        };
        let mut command = tokio::process::Command::new(&launch.node);
        command
            .args([
                "--use-system-ca",
                "--use-env-proxy",
                "--disable-warning=ExperimentalWarning",
            ])
            .arg(&launch.script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Ok(dir) = app.path().app_data_dir() {
            command.current_dir(dir);
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(e) => {
                return RunEnd::Fatal(format!("Could not start {}: {e}", launch.node.display()))
            }
        };
        #[cfg(windows)]
        let _job = child
            .raw_handle()
            .map(job::JobObject::assign)
            .and_then(|r| r.map_err(|e| eprintln!("[worker] no Job Object: {e}")).ok());
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return RunEnd::Retry("The worker process has no standard streams".to_string());
        };

        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        self.lock().writer = Some(tx);
        tauri::async_runtime::spawn(async move {
            let mut stdin = stdin;
            while let Some(line) = rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err()
                    || stdin.write_all(b"\n").await.is_err()
                    || stdin.flush().await.is_err()
                {
                    break;
                }
            }
        });
        let log_path = app
            .path()
            .app_data_dir()
            .ok()
            .map(|d| d.join("logs").join("worker.log"));
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                eprintln!("[worker] {line}");
                if let Some(path) = log_path.as_ref() {
                    append_log(path, &line);
                }
            }
        });
        let reader = {
            let me = self.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    me.handle_line(&app, &line);
                }
            })
        };

        let (fatal_tx, fatal_rx) = oneshot::channel::<String>();
        {
            let me = self.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let params = json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "appVersion": app.package_info().version.to_string(),
                    "platform": std::env::consts::OS,
                });
                match me
                    .request("initialize", params, Duration::from_secs(30))
                    .await
                {
                    Ok(result) => me.mark_ready(&app, &result),
                    Err(message) => {
                        // run_once stops listening once the process has exited by itself.
                        fatal_tx
                            .send(format!("The worker did not initialize: {message}"))
                            .ok();
                    }
                }
            });
        }

        let end = tokio::select! {
            status = child.wait() => RunEnd::Retry(match status {
                Ok(status) => format!("The worker exited ({status})"),
                Err(e) => format!("Lost the worker process: {e}"),
            }),
            Ok(message) = fatal_rx => {
                if let Err(e) = child.kill().await {
                    eprintln!("[worker] could not end the worker: {e}");
                }
                RunEnd::Fatal(message)
            }
        };
        if let Err(e) = reader.await {
            eprintln!("[worker] output reader failed: {e}");
        }
        self.on_exit(app);
        end
    }

    fn mark_ready<R: Runtime>(&self, app: &AppHandle<R>, result: &Value) {
        let settings = {
            let mut inner = self.lock();
            inner.status.generation += 1;
            inner.status.last_error = None;
            inner.hold_offs = 0;
            inner.status.worker_version = result
                .get("workerVersion")
                .and_then(Value::as_str)
                .map(String::from);
            inner.status.node_version = result
                .get("nodeVersion")
                .and_then(Value::as_str)
                .map(String::from);
            inner.settings.clone()
        };
        if let Some(settings) = settings {
            self.send(&notification_line("settings.update", &settings));
        }
        self.set_state(app, WorkerState::Ready, None);
    }

    fn on_exit<R: Runtime>(&self, app: &AppHandle<R>) {
        let (pending, listeners) = {
            let mut inner = self.lock();
            inner.writer = None;
            (
                std::mem::take(&mut inner.pending),
                std::mem::take(&mut inner.listeners),
            )
        };
        for (_, reply) in pending {
            // A caller that already timed out no longer listens.
            reply
                .send(Err(WorkerCallError::transport(
                    "The background worker exited",
                )))
                .ok();
        }
        for (_, id) in listeners {
            app.unlisten(id);
        }
    }

    fn handle_line<R: Runtime>(&self, app: &AppHandle<R>, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            eprintln!("[worker] unreadable message: {}", truncate(line, 200));
            return;
        };
        let method = message.get("method").and_then(Value::as_str);
        let id = message.get("id").filter(|id| !id.is_null()).cloned();
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        match (method, id) {
            (Some("host.invoke"), Some(id)) => {
                let me = self.clone();
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let command = params
                        .get("command")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let args = params.get("args").cloned().unwrap_or(Value::Null);
                    let reply = dispatch::host_invoke(&app, command, &args).await;
                    me.send(&response_line(&id, reply));
                });
            }
            (Some(other), Some(id)) => {
                self.send(&response_line(&id, Err(format!("Unknown method: {other}"))))
            }
            (Some("event"), None) => self.relay(app, params),
            (Some("host.listen"), None) => self.listen(app, &params),
            (Some("host.unlisten"), None) => self.unlisten(app, &params),
            (Some("$/cancel"), None) => {}
            (Some(other), None) => eprintln!("[worker] unhandled notification {other}"),
            (None, Some(id)) => self.resolve(&id, &message),
            (None, None) => eprintln!("[worker] message without method or id"),
        }
    }

    fn resolve(&self, id: &Value, message: &Value) {
        let Some(id) = id.as_u64() else { return };
        let Some(reply) = self.lock().pending.remove(&id) else {
            return;
        };
        let result = match message.get("error") {
            Some(error) => Err(WorkerCallError {
                code: error.get("code").and_then(Value::as_i64),
                message: error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown worker error")
                    .to_string(),
            }),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        // A caller that already timed out no longer listens.
        reply.send(result).ok();
    }

    fn relay<R: Runtime>(&self, app: &AppHandle<R>, params: Value) {
        let topic = params
            .get("topic")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let payload = params.get("payload").cloned().unwrap_or(Value::Null);
        let event = self.lock().events.push(topic, payload);
        if let Err(e) = app.emit(RELAY_EVENT, event) {
            eprintln!("[worker] could not relay an event to the window: {e}");
        }
    }

    /// Forward an app event (for example a CLI output stream) to the worker.
    fn listen<R: Runtime>(&self, app: &AppHandle<R>, params: &Value) {
        let Some(name) = params
            .get("event")
            .and_then(Value::as_str)
            .map(String::from)
        else {
            return;
        };
        if self.lock().listeners.contains_key(&name) {
            return;
        }
        let me = self.clone();
        let event_name = name.clone();
        let id = app.listen_any(name.clone(), move |event| {
            let payload = serde_json::from_str::<Value>(event.payload()).unwrap_or(Value::Null);
            me.send(&notification_line(
                "host.event",
                &json!({ "event": event_name, "payload": payload }),
            ));
        });
        self.lock().listeners.insert(name, id);
    }

    fn unlisten<R: Runtime>(&self, app: &AppHandle<R>, params: &Value) {
        let Some(name) = params.get("event").and_then(Value::as_str) else {
            return;
        };
        if let Some(id) = self.lock().listeners.remove(name) {
            app.unlisten(id);
        }
    }
}

struct Retry {
    state: WorkerState,
    delay_secs: u64,
    /// A long pause after quick restarts did not help.
    hold_off: bool,
}

/// Quick restarts first; after `MAX_FAILURES` in `FAILURE_WINDOW`, or for a start that cannot
/// work now, growing pauses (shown as Failed with the time of the next try).
fn plan_retry(recent_failures: usize, hold_offs: usize, fatal: bool) -> Retry {
    if fatal || recent_failures >= MAX_FAILURES {
        return Retry {
            state: WorkerState::Failed,
            delay_secs: HOLD_OFF_SECS[hold_offs.min(HOLD_OFF_SECS.len() - 1)],
            hold_off: true,
        };
    }
    Retry {
        state: WorkerState::Restarting,
        delay_secs: RESTART_DELAYS_SECS[recent_failures
            .saturating_sub(1)
            .min(RESTART_DELAYS_SECS.len() - 1)],
        hold_off: false,
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn not_ready_message(status: &WorkerStatus) -> String {
    match status.state {
        WorkerState::Failed => format!(
            "The background worker failed: {}",
            status.last_error.as_deref().unwrap_or("unknown error")
        ),
        _ => "The background worker is not ready yet".to_string(),
    }
}

fn request_line(id: u64, method: &str, params: &Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string()
}

fn notification_line(method: &str, params: &Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()
}

fn response_line(id: &Value, result: Result<Value, String>) -> String {
    match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }).to_string(),
        Err(message) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32000, "message": message },
        })
        .to_string(),
    }
}

fn truncate(text: &str, max: usize) -> &str {
    match text.char_indices().nth(max) {
        Some((index, _)) => &text[..index],
        None => text,
    }
}

/// Best effort: a log that can't be written must not stop the worker.
fn append_log(path: &std::path::Path, line: &str) {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).ok();
    }
    if std::fs::metadata(path)
        .map(|m| m.len() > LOG_MAX_BYTES)
        .unwrap_or(false)
    {
        std::fs::rename(path, path.with_extension("log.1")).ok();
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        writeln!(file, "{line}").ok();
    }
}

// ── Tauri commands for the app window ──────────────────────────────────────

/// Tauri command that returns the worker's current state to the app window.
#[tauri::command]
pub fn worker_status(state: tauri::State<'_, WorkerSupervisor>) -> WorkerStatus {
    state.status()
}

/// Tauri command that lets the app window call a worker method and wait for the answer.
/// Uses the default timeout when the window gives none.
#[tauri::command]
pub async fn worker_call<R: Runtime>(
    app: AppHandle<R>,
    method: String,
    params: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let timeout = timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_TIMEOUT);
    let supervisor = app.state::<WorkerSupervisor>().inner().clone();
    supervisor
        .request(&method, params.unwrap_or(Value::Null), timeout)
        .await
}

/// Tauri command that sends the worker a message from the app window without waiting for an answer.
#[tauri::command]
pub fn worker_notify(
    state: tauri::State<'_, WorkerSupervisor>,
    method: String,
    params: Option<Value>,
) {
    state.notify(&method, params.unwrap_or(Value::Null));
}

/// Tauri command that gives the app window the worker events it missed after the given id.
#[tauri::command]
pub fn worker_events_since(state: tauri::State<'_, WorkerSupervisor>, after: u64) -> EventsSince {
    state.events_since(after)
}

/// Tauri command that ends the worker process and clears its failure count, so a new one starts at once.
#[tauri::command]
pub fn worker_restart(state: tauri::State<'_, WorkerSupervisor>) {
    state.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restarts_quickly_then_keeps_trying_with_growing_pauses() {
        let quick: Vec<u64> = (1..MAX_FAILURES)
            .map(|n| {
                let retry = plan_retry(n, 0, false);
                assert_eq!(retry.state, WorkerState::Restarting);
                assert!(!retry.hold_off);
                retry.delay_secs
            })
            .collect();
        assert_eq!(quick, vec![1, 5, 30, 30]);

        let pauses: Vec<u64> = (0..6)
            .map(|hold_offs| {
                let retry = plan_retry(MAX_FAILURES, hold_offs, false);
                assert_eq!(retry.state, WorkerState::Failed);
                assert!(retry.hold_off);
                retry.delay_secs
            })
            .collect();
        assert_eq!(pauses, vec![300, 900, 1800, 3600, 3600, 3600]);
    }

    #[test]
    fn a_start_that_cannot_work_now_waits_instead_of_retrying_quickly() {
        let retry = plan_retry(1, 0, true);
        assert_eq!(retry.state, WorkerState::Failed);
        assert_eq!(retry.delay_secs, 300);
    }

    #[test]
    fn builds_json_rpc_lines() {
        let request: Value =
            serde_json::from_str(&request_line(3, "ingest.getQueue", &json!({ "args": [] })))
                .unwrap();
        assert_eq!(request["id"], 3);
        assert_eq!(request["method"], "ingest.getQueue");
        let error: Value =
            serde_json::from_str(&response_line(&json!(7), Err("boom".into()))).unwrap();
        assert_eq!(error["error"]["message"], "boom");
        let ok: Value = serde_json::from_str(&response_line(&json!("x"), Ok(json!(true)))).unwrap();
        assert_eq!(ok["result"], true);
    }

    #[test]
    fn requests_fail_clearly_before_the_worker_runs() {
        let supervisor = WorkerSupervisor::new();
        let err = tauri::async_runtime::block_on(supervisor.request(
            "ingest.getQueue",
            Value::Null,
            DEFAULT_TIMEOUT,
        ))
        .unwrap_err();
        assert_eq!(err, "The background worker is not ready yet");
        assert_eq!(supervisor.status().state, WorkerState::Starting);
    }

    #[test]
    fn keeps_the_settings_snapshot_for_restarts() {
        let supervisor = WorkerSupervisor::new();
        supervisor.notify(
            "settings.update",
            json!({ "settings": { "outputLanguage": "Dutch" } }),
        );
        assert_eq!(
            supervisor.lock().settings,
            Some(json!({ "settings": { "outputLanguage": "Dutch" } }))
        );
    }

    #[test]
    fn truncates_on_character_boundaries() {
        assert_eq!(truncate("héllo", 2), "hé");
        assert_eq!(truncate("hi", 10), "hi");
    }
}
