// The page's stand-in command and its permission (`understudy:allow-stand-in`).
const COMMANDS: &[&str] = &["stand_in"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
