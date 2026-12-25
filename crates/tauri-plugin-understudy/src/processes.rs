//! The processes behind the app, with what each holds in memory and the CPU
//! time it has used. A webview renders in processes of its own, so the app's
//! process alone says little: a page's memory is in the page's process.
//!
//! What `memory` counts is the figure the system itself bills a process for:
//! the physical footprint on macOS (Activity Monitor's "Memory", compressed
//! and graphics memory included), the proportional set size with swap on Linux
//! (shared pages divided among the processes that map them), and private
//! committed bytes on Windows.

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
// Each system names only the processes its webview splits into.
#[allow(dead_code)]
pub enum Role {
    /// The app itself: Rust code and native windows.
    App,
    /// Page content: its scripts, documents, decoded images and canvases.
    Page,
    /// Compositing and accelerated drawing for the pages.
    Gpu,
    /// Requests and website data.
    Network,
    /// Anything else the webview runs, such as WebView2's browser process.
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Usage {
    /// Bytes now.
    pub memory: u64,
    /// The most bytes at any time since the process started, where the system
    /// keeps the same figure's maximum.
    pub peak_memory: Option<u64>,
    /// User and system time since the process started.
    pub cpu_ms: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Process {
    pub pid: u32,
    pub role: Role,
    pub memory: u64,
    pub peak_memory: Option<u64>,
    pub cpu_ms: f64,
}

/// Measures `found`, dropping processes that ended in the meantime. The app's
/// own process must answer: without it the figures mean nothing.
pub fn measure(found: Vec<(u32, Role)>) -> Result<Vec<Process>, String> {
    let mut processes: Vec<Process> = Vec::with_capacity(found.len());
    for (pid, role) in found {
        if processes.iter().any(|process| process.pid == pid) {
            continue;
        }
        match usage(pid) {
            Ok(usage) => processes.push(Process {
                pid,
                role,
                memory: usage.memory,
                peak_memory: usage.peak_memory,
                cpu_ms: usage.cpu_ms,
            }),
            Err(error) if role == Role::App => {
                return Err(format!("could not measure the app's own process: {error}"));
            }
            Err(error) => {
                log::debug!("understudy: process {pid} ({role:?}) left the list: {error}");
            }
        }
    }
    Ok(processes)
}

#[cfg(target_os = "macos")]
fn usage(pid: u32) -> std::io::Result<Usage> {
    use std::sync::OnceLock;
    /// `ri_*_time` counts Mach ticks, which are not nanoseconds on Apple silicon.
    static NANOS_PER_TICK: OnceLock<f64> = OnceLock::new();
    // Declared here: libc deprecates its Mach functions in favour of another crate.
    #[repr(C)]
    struct Timebase {
        numer: u32,
        denom: u32,
    }
    extern "C" {
        fn mach_timebase_info(info: *mut Timebase) -> i32;
    }
    let nanos_per_tick = *NANOS_PER_TICK.get_or_init(|| {
        let mut timebase = Timebase { numer: 0, denom: 0 };
        // SAFETY: fills the struct it is given.
        let status = unsafe { mach_timebase_info(&mut timebase) };
        if status == 0 && timebase.denom != 0 {
            f64::from(timebase.numer) / f64::from(timebase.denom)
        } else {
            1.0
        }
    });
    // SAFETY: an all-zero `rusage_info_v4` is valid, and the flavor names the
    // struct the buffer holds.
    let info = unsafe {
        let mut info: libc::rusage_info_v4 = std::mem::zeroed();
        let status = libc::proc_pid_rusage(
            pid as libc::c_int,
            libc::RUSAGE_INFO_V4,
            std::ptr::from_mut(&mut info).cast(),
        );
        if status != 0 {
            return Err(std::io::Error::last_os_error());
        }
        info
    };
    Ok(Usage {
        memory: info.ri_phys_footprint,
        peak_memory: Some(info.ri_lifetime_max_phys_footprint),
        cpu_ms: (info.ri_user_time + info.ri_system_time) as f64 * nanos_per_tick / 1e6,
    })
}

#[cfg(target_os = "linux")]
fn usage(pid: u32) -> std::io::Result<Usage> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat"))?;
    let ticks = cpu_ticks(&stat).ok_or_else(|| std::io::Error::other("unreadable stat"))?;
    // SAFETY: reads a system constant.
    let ticks_per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64;
    let memory = match std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")) {
        Ok(rollup) => {
            (field(&rollup, "Pss:").unwrap_or(0) + field(&rollup, "SwapPss:").unwrap_or(0)) * 1024
        }
        // A sandboxed process may keep its maps to itself; its resident size
        // counts shared pages in full, so it reads higher.
        Err(_) => {
            let status = std::fs::read_to_string(format!("/proc/{pid}/status"))?;
            (field(&status, "VmRSS:").unwrap_or(0) + field(&status, "VmSwap:").unwrap_or(0)) * 1024
        }
    };
    Ok(Usage {
        memory,
        // `VmHWM` is the maximum of another figure (the resident size).
        peak_memory: None,
        cpu_ms: ticks as f64 * 1000.0 / ticks_per_second,
    })
}

/// The kilobytes of a `/proc` line such as `Pss:   1234 kB`.
#[cfg(any(target_os = "linux", test))]
fn field(text: &str, name: &str) -> Option<u64> {
    text.lines()
        .find_map(|line| line.strip_prefix(name))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|number| number.parse().ok())
}

/// User and system ticks from `/proc/<pid>/stat`. The command name before them
/// is in parentheses and may contain spaces and parentheses itself.
#[cfg(any(target_os = "linux", test))]
fn cpu_ticks(stat: &str) -> Option<u64> {
    let fields: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
    Some(fields.get(11)?.parse::<u64>().ok()? + fields.get(12)?.parse::<u64>().ok()?)
}

/// The parent's pid from `/proc/<pid>/stat`.
#[cfg(any(target_os = "linux", test))]
fn parent(stat: &str) -> Option<u32> {
    stat[stat.rfind(')')? + 1..]
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

/// The app and every process below it; WebKitGTK starts its helpers as the
/// app's children, through a sandbox launcher when the sandbox is on.
#[cfg(target_os = "linux")]
pub fn find() -> Vec<(u32, Role)> {
    let app = std::process::id();
    let mut children: std::collections::HashMap<u32, Vec<u32>> = Default::default();
    let entries = std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<u32>().ok());
    for pid in entries {
        // A process that ended between the listing and the read has no parent here.
        if let Some(parent) = std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .ok()
            .and_then(|stat| parent(&stat))
        {
            children.entry(parent).or_default().push(pid);
        }
    }
    let mut found = vec![(app, Role::App)];
    let mut next = 0;
    while next < found.len() {
        let pid = found[next].0;
        for &child in children.get(&pid).into_iter().flatten() {
            let command =
                std::fs::read_to_string(format!("/proc/{child}/cmdline")).unwrap_or_default();
            found.push((child, role_of(&command)));
        }
        next += 1;
    }
    found
}

#[cfg(any(target_os = "linux", test))]
fn role_of(command: &str) -> Role {
    let program = command.split('\0').next().unwrap_or_default();
    match program.rsplit('/').next().unwrap_or_default() {
        "WebKitWebProcess" => Role::Page,
        "WebKitNetworkProcess" => Role::Network,
        "WebKitGPUProcess" => Role::Gpu,
        _ => Role::Other,
    }
}

#[cfg(windows)]
fn usage(pid: u32) -> std::io::Result<Usage> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    /// 100-nanosecond units.
    fn units(time: FILETIME) -> u64 {
        (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
    }
    // SAFETY: the handle is closed once, after its last use, and every pointer
    // is to a local that outlives the call.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?;
        let measured = (|| {
            let mut counters = PROCESS_MEMORY_COUNTERS_EX::default();
            let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            K32GetProcessMemoryInfo(
                handle,
                std::ptr::from_mut(&mut counters).cast::<PROCESS_MEMORY_COUNTERS>(),
                size,
            )
            .ok()?;
            let (mut created, mut exited, mut kernel, mut user) = Default::default();
            GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user)?;
            windows::core::Result::Ok(Usage {
                memory: counters.PrivateUsage as u64,
                peak_memory: Some(counters.PeakPagefileUsage as u64),
                cpu_ms: (units(kernel) + units(user)) as f64 / 10_000.0,
            })
        })();
        // The handle is ours and valid; there is nothing to do if closing fails.
        let _ = CloseHandle(handle);
        Ok(measured?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STAT: &str = "4242 (Web (Kit) Proc) S 77 4242 4242 0 -1 4194560 1 2 3 4 150 50 9 9 20 0";

    #[test]
    fn proc_fields_survive_a_command_name_with_parentheses() {
        assert_eq!(cpu_ticks(STAT), Some(200));
        assert_eq!(parent(STAT), Some(77));
        assert_eq!(cpu_ticks("garbage"), None);
    }

    #[test]
    fn kilobytes_are_read_by_the_line_they_name() {
        let rollup = "Rss:  900 kB\nPss:  300 kB\nPss_Anon: 5 kB\nSwapPss:  7 kB\n";
        assert_eq!(field(rollup, "Pss:"), Some(300));
        assert_eq!(field(rollup, "SwapPss:"), Some(7));
        assert_eq!(field(rollup, "Shared:"), None);
    }

    #[test]
    fn webkit_helpers_are_told_apart_by_their_program() {
        assert_eq!(
            role_of("/usr/libexec/WebKitWebProcess\x007\x0012\0"),
            Role::Page
        );
        assert_eq!(
            role_of("/usr/libexec/WebKitNetworkProcess\0"),
            Role::Network
        );
        assert_eq!(role_of("bwrap\0--args\0"), Role::Other);
    }

    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    #[test]
    fn work_and_memory_of_this_process_show_up() {
        let me = std::process::id();
        let before = usage(me).unwrap();
        let block = std::hint::black_box(vec![7u8; 64 * 1024 * 1024]);
        let started = std::time::Instant::now();
        let mut sum = 0u64;
        while started.elapsed().as_millis() < 300 {
            sum = std::hint::black_box(sum.wrapping_add(1));
        }
        let after = usage(me).unwrap();
        assert!(
            after.memory > before.memory + 48 * 1024 * 1024,
            "{before:?} {after:?}"
        );
        // One busy thread for 300 ms of wall time; other tests may add theirs,
        // and a loaded machine may give this one less.
        let cpu = after.cpu_ms - before.cpu_ms;
        assert!(cpu > 50.0, "{cpu} ms");
        drop(block);
    }

    #[test]
    fn a_process_that_is_gone_is_left_out() {
        let me = std::process::id();
        // Far above any system's highest pid.
        let measured = measure(vec![
            (me, Role::App),
            (me, Role::Page),
            (i32::MAX as u32, Role::Gpu),
        ]);
        let measured = measured.unwrap();
        assert_eq!(measured.len(), 1);
        assert_eq!((measured[0].pid, measured[0].role), (me, Role::App));
        assert!(measure(vec![(i32::MAX as u32, Role::App)]).is_err());
    }
}
