//! What the app logged: the lines of its log files (`app_log_dir`, where
//! `tauri-plugin-log` writes them) and, in an isolated instance, its pages'
//! console with the errors no one caught. A client reads on from where it was:
//! each answer carries the position to ask from next.

use std::collections::{BTreeMap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

/// Console lines kept; the oldest go first.
const MAX_CONSOLE: usize = 10_000;
/// Most bytes of one file in one answer. A client that is further behind asks
/// again from the position it got.
const MAX_CHUNK: u64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub(crate) struct ConsoleLine {
    /// Milliseconds since the Unix epoch, on the page's clock.
    time: f64,
    level: String,
    text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct ConsoleEntry {
    seq: u64,
    window: String,
    time: f64,
    level: String,
    text: String,
}

/// The console lines of an isolated instance's pages. They outlive a reload,
/// which takes the page's own memory with it.
#[derive(Default)]
pub(crate) struct Console(Mutex<ConsoleLines>);

#[derive(Default)]
struct ConsoleLines {
    /// Lines ever received; an entry's `seq` counts from 1.
    received: u64,
    entries: VecDeque<ConsoleEntry>,
}

impl Console {
    fn lines(&self) -> std::sync::MutexGuard<'_, ConsoleLines> {
        self.0.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    pub(crate) fn push(&self, window: &str, lines: Vec<ConsoleLine>) {
        let mut kept = self.lines();
        for line in lines {
            kept.received += 1;
            if kept.entries.len() == MAX_CONSOLE {
                kept.entries.pop_front();
            }
            let entry = ConsoleEntry {
                seq: kept.received,
                window: window.to_owned(),
                time: line.time,
                level: line.level,
                text: line.text,
            };
            kept.entries.push_back(entry);
        }
    }

    fn after(&self, seq: u64) -> (Vec<ConsoleEntry>, u64) {
        let kept = self.lines();
        let entries = kept.entries.iter().filter(|entry| entry.seq > seq);
        (entries.cloned().collect(), kept.received)
    }
}

/// Where a client has read to.
#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct LogsRequest {
    console: u64,
    /// Byte offsets by file name.
    files: BTreeMap<String, u64>,
}

#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct LogFile {
    name: String,
    /// Whole lines from the requested offset.
    text: String,
    /// The offset to read on from.
    offset: u64,
    /// The file goes on past this answer.
    more: bool,
}

#[derive(Serialize)]
pub(crate) struct Logs {
    console: Vec<ConsoleEntry>,
    position: u64,
    files: Vec<LogFile>,
}

pub(crate) fn read<R: Runtime>(app: &AppHandle<R>, request: &LogsRequest) -> Result<Logs, String> {
    let (console, position) = match app.try_state::<Console>() {
        Some(console) => console.after(request.console),
        None => (Vec::new(), 0),
    };
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|error| error.to_string())?;
    let files = read_files(&dir, &request.files).map_err(|error| error.to_string())?;
    Ok(Logs {
        console,
        position,
        files,
    })
}

/// The `*.log` files of `dir`, each from its offset. An app that writes no log
/// files has no such directory.
fn read_files(dir: &Path, offsets: &BTreeMap<String, u64>) -> std::io::Result<Vec<LogFile>> {
    let listing = match std::fs::read_dir(dir) {
        Ok(listing) => listing,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut names: Vec<String> = Vec::new();
    for entry in listing {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".log") && entry.file_type()?.is_file() {
            names.push(name);
        }
    }
    names.sort();
    names
        .into_iter()
        .map(|name| {
            let offset = offsets.get(&name).copied().unwrap_or(0);
            read_file(&dir.join(&name), name, offset)
        })
        .collect()
}

fn read_file(path: &Path, name: String, offset: u64) -> std::io::Result<LogFile> {
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    // A file shorter than what was read of it has been rotated: start over.
    let start = if offset > size { 0 } else { offset };
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(MAX_CHUNK).read_to_end(&mut bytes)?;
    let full = bytes.len() as u64 == MAX_CHUNK;
    // Up to the last whole line: the app may be writing the next one. A line
    // longer than a chunk goes out in pieces instead of never.
    match bytes.iter().rposition(|&byte| byte == b'\n') {
        Some(end) => bytes.truncate(end + 1),
        None if !full => bytes.clear(),
        None => {}
    }
    let end = start + bytes.len() as u64;
    Ok(LogFile {
        name,
        text: String::from_utf8_lossy(&bytes).into_owned(),
        offset: end,
        more: full && end < size,
    })
}

/// The page's way to hand over its console (`console.js`).
#[tauri::command]
pub(crate) fn console<R: Runtime>(window: WebviewWindow<R>, entries: Vec<ConsoleLine>) {
    // Only an isolated instance keeps them, and only its pages send any.
    if let Some(console) = window.try_state::<Console>() {
        console.push(window.label(), entries);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str) -> ConsoleLine {
        ConsoleLine {
            time: 1.0,
            level: "info".into(),
            text: text.into(),
        }
    }

    fn texts(entries: &[ConsoleEntry]) -> Vec<&str> {
        entries.iter().map(|entry| entry.text.as_str()).collect()
    }

    #[test]
    fn a_client_reads_the_console_on_from_its_position() {
        let console = Console::default();
        console.push("main", vec![line("a"), line("b")]);
        let (entries, position) = console.after(0);
        assert_eq!(texts(&entries), ["a", "b"]);
        console.push("main", vec![line("c")]);
        let (entries, position) = console.after(position);
        assert_eq!(texts(&entries), ["c"]);
        assert_eq!(position, 3);
        assert!(console.after(position).0.is_empty());
    }

    #[test]
    fn the_console_keeps_the_newest_lines() {
        let console = Console::default();
        let lines = (0..MAX_CONSOLE + 5).map(|n| line(&n.to_string()));
        console.push("main", lines.collect());
        let (entries, position) = console.after(0);
        assert_eq!(entries.len(), MAX_CONSOLE);
        assert_eq!(entries[0].text, "5");
        assert_eq!(position, MAX_CONSOLE as u64 + 5);
    }

    #[test]
    fn log_files_are_read_line_by_line_from_an_offset() {
        let dir = std::env::temp_dir().join(format!("understudy-logs-{}", uuid::Uuid::new_v4()));
        assert_eq!(read_files(&dir, &BTreeMap::new()).unwrap(), []);
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("app.log");
        std::fs::write(&path, "one\ntwo\nthr").unwrap();
        std::fs::write(dir.join("notes.txt"), "not a log\n").unwrap();

        let files = read_files(&dir, &BTreeMap::new()).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!((files[0].text.as_str(), files[0].offset), ("one\ntwo\n", 8));

        std::fs::write(&path, "one\ntwo\nthree\n").unwrap();
        let offsets = BTreeMap::from([("app.log".to_owned(), 8)]);
        assert_eq!(read_files(&dir, &offsets).unwrap()[0].text, "three\n");

        // Rotated: a new file under the same name.
        std::fs::write(&path, "new\n").unwrap();
        assert_eq!(read_files(&dir, &offsets).unwrap()[0].text, "new\n");

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
