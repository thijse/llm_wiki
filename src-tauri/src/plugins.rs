//! Host primitives for plugins: the app-managed plugin directory, one Windows Job Object per
//! plugin run so stopping a run terminates its entire process tree, and secret storage in
//! Windows Credential Manager so secrets never touch settings files or the screen.
#![cfg_attr(
    windows,
    allow(
        unsafe_code,
        reason = "Windows Job Object and Credential Manager APIs are FFI-only"
    )
)]

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, State};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStatus {
    pub is_set: bool,
    pub updated_at: Option<String>,
}

fn validate_identifier(label: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 120 {
        return Err(format!("Invalid {label}"));
    }
    let valid = value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if valid {
        Ok(())
    } else {
        Err(format!(
            "Invalid {label} \"{value}\": use letters, digits, '.', '-' or '_'"
        ))
    }
}

fn credential_target(plugin_id: &str, key: &str) -> Result<String, String> {
    validate_identifier("plugin id", plugin_id)?;
    validate_identifier("credential key", key)?;
    Ok(format!("llm-wiki:plugin:{plugin_id}:{key}"))
}

#[cfg(windows)]
mod win_os {
    use super::CredentialStatus;
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_NOT_FOUND, FILETIME, HANDLE};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    pub struct RunJob(HANDLE);

    // SAFETY: kernel job handles may be transferred across threads and closed on any thread.
    unsafe impl Send for RunJob {}

    impl RunJob {
        /// Puts a running process into a new Windows job object that kills all
        /// its processes when the job is closed. Fails if the process cannot be opened.
        pub fn assign_pid(pid: u32) -> Result<Self, String> {
            // SAFETY: Win32 handle calls check every return code and close handles on all paths.
            unsafe {
                let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if proc_handle.is_null() {
                    return Err(format!(
                        "OpenProcess({pid}) failed: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    let err = std::io::Error::last_os_error();
                    CloseHandle(proc_handle);
                    return Err(format!("CreateJobObjectW failed: {err}"));
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
                let info_ptr = std::ptr::addr_of!(info).cast::<c_void>();
                if SetInformationJobObject(job, JobObjectExtendedLimitInformation, info_ptr, size)
                    == 0
                {
                    let err = std::io::Error::last_os_error();
                    CloseHandle(job);
                    CloseHandle(proc_handle);
                    return Err(format!("SetInformationJobObject failed: {err}"));
                }
                if AssignProcessToJobObject(job, proc_handle) == 0 {
                    let err = std::io::Error::last_os_error();
                    CloseHandle(job);
                    CloseHandle(proc_handle);
                    return Err(format!("AssignProcessToJobObject({pid}) failed: {err}"));
                }
                CloseHandle(proc_handle);
                Ok(Self(job))
            }
        }

        /// Stops every process in the job, including child processes.
        pub fn terminate(&self) {
            // SAFETY: `self.0` is a valid job handle owned by `RunJob`.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for RunJob {
        fn drop(&mut self) {
            // SAFETY: closed once when `RunJob` is dropped.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn to_wide_null(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn filetime_to_iso(ft: FILETIME) -> Option<String> {
        let ticks = (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime);
        // Windows FILETIME counts 100-ns intervals since 1601-01-01; Unix epoch is 11644473600 s later.
        let unix_100ns = ticks.checked_sub(116_444_736_000_000_000)?;
        let secs = i64::try_from(unix_100ns / 10_000_000).ok()?;
        let dt = chrono::DateTime::<chrono::Utc>::from_timestamp(secs, 0)?;
        Some(dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
    }

    /// Saves a secret in Windows Credential Manager and returns its new status.
    pub fn cred_set(target: &str, secret: &str) -> Result<CredentialStatus, String> {
        let mut target_w = to_wide_null(target);
        let mut bytes = secret.as_bytes().to_vec();
        let blob_size =
            u32::try_from(bytes.len()).map_err(|_| "Credential value is too large".to_string())?;
        // SAFETY: `target_w` and `bytes` outlive `CredWriteW`.
        unsafe {
            let mut cred: CREDENTIALW = std::mem::zeroed();
            cred.Type = CRED_TYPE_GENERIC;
            cred.TargetName = target_w.as_mut_ptr();
            cred.CredentialBlobSize = blob_size;
            cred.CredentialBlob = if bytes.is_empty() {
                std::ptr::null_mut()
            } else {
                bytes.as_mut_ptr()
            };
            cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
            if CredWriteW(&cred, 0) == 0 {
                return Err(format!(
                    "Could not save credential in Windows Credential Manager: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        cred_status(target)
    }

    /// Reads a secret and the time it was last saved from Windows Credential
    /// Manager. Returns None when it does not exist.
    pub fn cred_get(target: &str) -> Result<Option<(String, Option<String>)>, String> {
        let target_w = to_wide_null(target);
        let mut ptr: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: `CredReadW` allocates `ptr`, which is freed with `CredFree` before returning.
        unsafe {
            if CredReadW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) == 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
                    return Ok(None);
                }
                return Err(format!(
                    "Could not read credential from Windows Credential Manager: {err}"
                ));
            }
            let cred = &*ptr;
            let slice = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                &[][..]
            } else {
                std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
            };
            let value = String::from_utf8_lossy(slice).into_owned();
            let updated_at = filetime_to_iso(cred.LastWritten);
            CredFree(ptr.cast::<c_void>());
            Ok(Some((value, updated_at)))
        }
    }

    /// Tells whether a secret is saved and when, without returning the secret.
    pub fn cred_status(target: &str) -> Result<CredentialStatus, String> {
        match cred_get(target)? {
            Some((_secret, updated_at)) => Ok(CredentialStatus {
                is_set: true,
                updated_at,
            }),
            None => Ok(CredentialStatus {
                is_set: false,
                updated_at: None,
            }),
        }
    }

    /// Removes a secret from Windows Credential Manager. A missing secret is not an error.
    pub fn cred_delete(target: &str) -> Result<(), String> {
        let target_w = to_wide_null(target);
        // SAFETY: `target_w` is null-terminated and valid for the call.
        unsafe {
            if CredDeleteW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0) == 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
                    return Ok(());
                }
                return Err(format!(
                    "Could not remove credential from Windows Credential Manager: {err}"
                ));
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod fallback_os {
    use super::CredentialStatus;
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};

    static MEM_CREDS: LazyLock<Mutex<HashMap<String, (String, String)>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    pub struct RunJob(u32);

    impl RunJob {
        /// Remembers the process id. Other systems have no job objects, so only
        /// this one process can be stopped later.
        pub fn assign_pid(pid: u32) -> Result<Self, String> {
            Ok(Self(pid))
        }

        /// Force-stops the process with `kill -9`, ignoring failures.
        pub fn terminate(&self) {
            let _killed = std::process::Command::new("kill")
                .args(["-9", &self.0.to_string()])
                .status()
                .is_ok();
        }
    }

    /// Keeps a secret in memory only, so it is lost when the app closes.
    pub fn cred_set(target: &str, secret: &str) -> Result<CredentialStatus, String> {
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let mut guard = MEM_CREDS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(target.to_string(), (secret.to_string(), now.clone()));
        Ok(CredentialStatus {
            is_set: true,
            updated_at: Some(now),
        })
    }

    /// Reads a secret and the time it was saved from memory, or None.
    pub fn cred_get(target: &str) -> Result<Option<(String, Option<String>)>, String> {
        let guard = MEM_CREDS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(guard
            .get(target)
            .map(|(secret, updated)| (secret.clone(), Some(updated.clone()))))
    }

    /// Tells whether a secret is kept in memory and when it was saved.
    pub fn cred_status(target: &str) -> Result<CredentialStatus, String> {
        match cred_get(target)? {
            Some((_, updated_at)) => Ok(CredentialStatus {
                is_set: true,
                updated_at,
            }),
            None => Ok(CredentialStatus {
                is_set: false,
                updated_at: None,
            }),
        }
    }

    /// Removes a secret from memory.
    pub fn cred_delete(target: &str) -> Result<(), String> {
        let mut guard = MEM_CREDS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(target);
        Ok(())
    }
}

#[cfg(not(windows))]
use fallback_os as os_impl;
#[cfg(windows)]
use win_os as os_impl;

#[derive(Default)]
pub struct PluginRuntimeState {
    jobs: Mutex<HashMap<String, os_impl::RunJob>>,
}

impl PluginRuntimeState {
    /// Links a plugin run to its process so the whole run can be stopped later.
    pub fn assign_job(&self, run_id: String, pid: u32) -> Result<(), String> {
        validate_identifier("run id", &run_id)?;
        let job = os_impl::RunJob::assign_pid(pid)?;
        let mut guard = self
            .jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(run_id, job);
        Ok(())
    }

    /// Forgets a plugin run and, when `terminate` is set, stops its processes first.
    pub fn release_job(&self, run_id: &str, terminate: bool) {
        let mut guard = self
            .jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(job) = guard.remove(run_id) {
            if terminate {
                job.terminate();
            }
        }
    }
}

/// Returns the app-managed plugin root folder (`<app_data_dir>/plugins`), creating its subfolders.
#[tauri::command]
pub fn plugin_data_dir<R: Runtime>(app: AppHandle<R>) -> Result<String, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve app data folder: {e}"))?;
    let plugins_dir = base.join("plugins");
    for sub in ["packages", "settings", "state"] {
        fs::create_dir_all(plugins_dir.join(sub))
            .map_err(|e| format!("Could not create plugin folder '{sub}': {e}"))?;
    }
    let normalized = plain_plugin_path(plugins_dir);
    Ok(normalized.to_string_lossy().replace('\\', "/"))
}

/// Worker-only: returns the bundled plugins directory shipped with the app (or repo fallback in dev).
pub fn plugin_bundled_dir<R: Runtime>(app: AppHandle<R>) -> Result<Option<String>, String> {
    if let Ok(override_dir) = std::env::var("LLM_WIKI_BUNDLED_PLUGINS") {
        let p = PathBuf::from(override_dir);
        if p.is_dir() {
            return Ok(Some(
                plain_plugin_path(p).to_string_lossy().replace('\\', "/"),
            ));
        }
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        let candidate = res_dir.join("plugins");
        if candidate.is_dir() {
            return Ok(Some(
                plain_plugin_path(candidate)
                    .to_string_lossy()
                    .replace('\\', "/"),
            ));
        }
    }
    let repo_dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dist-plugins");
    if repo_dist.is_dir() {
        return Ok(Some(
            plain_plugin_path(repo_dist)
                .to_string_lossy()
                .replace('\\', "/"),
        ));
    }
    Ok(None)
}

/// Checks whether a plugin credential is stored, and when it was last updated (never returns the secret).
#[tauri::command]
pub fn plugin_credential_status(
    plugin_id: String,
    key: String,
) -> Result<CredentialStatus, String> {
    let target = credential_target(&plugin_id, &key)?;
    os_impl::cred_status(&target)
}

/// Stores a plugin credential in Windows Credential Manager.
#[tauri::command]
pub fn plugin_credential_set(
    plugin_id: String,
    key: String,
    value: String,
) -> Result<CredentialStatus, String> {
    let target = credential_target(&plugin_id, &key)?;
    os_impl::cred_set(&target, &value)
}

/// Removes a plugin credential from Windows Credential Manager.
#[tauri::command]
pub fn plugin_credential_delete(plugin_id: String, key: String) -> Result<(), String> {
    let target = credential_target(&plugin_id, &key)?;
    os_impl::cred_delete(&target)
}

/// Worker-only: reads a stored credential to pass to a plugin run over pipes.
pub fn plugin_credential_get(plugin_id: &str, key: &str) -> Result<Option<String>, String> {
    let target = credential_target(plugin_id, key)?;
    Ok(os_impl::cred_get(&target)?.map(|(secret, _)| secret))
}

/// Worker-only: assigns a spawned plugin process to its own Job Object.
pub fn plugin_assign_job(
    state: State<'_, PluginRuntimeState>,
    run_id: String,
    pid: u32,
) -> Result<(), String> {
    state.assign_job(run_id, pid)
}

/// Worker-only: ends (or cleans up) the Job Object of a plugin run.
pub fn plugin_release_job(
    state: State<'_, PluginRuntimeState>,
    run_id: &str,
    terminate: bool,
) -> Result<(), String> {
    state.release_job(run_id, terminate);
    Ok(())
}

/// Helper matching `worker::paths::plain_path` so Windows `\\?\` prefixes are stripped.
pub fn plain_plugin_path(path: PathBuf) -> PathBuf {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_checks_and_deletes_credentials_without_exposing_to_status() {
        let plugin_id = format!("test-plugin-{}", uuid::Uuid::new_v4().simple());
        let before = plugin_credential_status(plugin_id.clone(), "api_key".to_string()).unwrap();
        assert!(!before.is_set);
        assert!(before.updated_at.is_none());

        let after_set = plugin_credential_set(
            plugin_id.clone(),
            "api_key".to_string(),
            "top-secret-value".to_string(),
        )
        .unwrap();
        assert!(after_set.is_set);
        assert!(after_set.updated_at.is_some());

        let fetched = plugin_credential_get(&plugin_id, "api_key").unwrap();
        assert_eq!(fetched.as_deref(), Some("top-secret-value"));

        plugin_credential_delete(plugin_id.clone(), "api_key".to_string()).unwrap();
        let after_del = plugin_credential_status(plugin_id.clone(), "api_key".to_string()).unwrap();
        assert!(!after_del.is_set);
        assert_eq!(plugin_credential_get(&plugin_id, "api_key").unwrap(), None);
    }

    #[test]
    fn rejects_invalid_plugin_or_credential_identifiers() {
        assert!(credential_target("bad:id", "key").is_err());
        assert!(credential_target("../escape", "key").is_err());
        assert!(credential_target("good-plugin", "bad/key").is_err());
        assert!(credential_target("good-plugin", "api_key").is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn job_object_terminates_assigned_process() {
        let mut child = std::process::Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let state = PluginRuntimeState::default();
        state
            .assign_job("run_test_1".to_string(), child.id())
            .unwrap();
        state.release_job("run_test_1", true);
        let status = child.wait().unwrap();
        assert!(!status.success());
    }
}
