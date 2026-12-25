// The page's commands and their permissions (`understudy:allow-stand-in`, …).
const COMMANDS: &[&str] = &["stand_in", "console"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
