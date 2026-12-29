//! Windows Job Object that ends the worker and every process it started when the handle closes.
#![allow(
    unsafe_code,
    reason = "the Win32 Job Object API is only available through FFI"
)]

use std::ffi::c_void;
use std::os::windows::io::RawHandle;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

pub struct JobObject(HANDLE);

// SAFETY: a job handle is a kernel object handle; it may be used and closed from any thread.
unsafe impl Send for JobObject {}

impl JobObject {
    /// Creates a job that ends all its processes when it is closed, and puts the given process in it.
    pub fn assign(process: RawHandle) -> Result<Self, String> {
        // SAFETY: plain Win32 calls with valid arguments; the job handle is owned by the returned
        // value (closed on drop, or here on failure) and `process` is a live process handle.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(format!(
                    "CreateJobObjectW failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
            let info_ptr = std::ptr::addr_of!(info).cast::<c_void>();
            if SetInformationJobObject(job, JobObjectExtendedLimitInformation, info_ptr, size) == 0
            {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(format!("SetInformationJobObject failed: {err}"));
            }
            if AssignProcessToJobObject(job, process as HANDLE) == 0 {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(format!("AssignProcessToJobObject failed: {err}"));
            }
            Ok(Self(job))
        }
    }
}

impl Drop for JobObject {
    fn drop(&mut self) {
        // SAFETY: the handle was created by `assign` and is closed exactly once.
        unsafe {
            CloseHandle(self.0);
        }
    }
}
