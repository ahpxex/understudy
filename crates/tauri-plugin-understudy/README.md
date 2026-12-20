# tauri-plugin-understudy

The Tauri 2 plugin behind [Understudy](https://github.com/ahpxex/understudy): an
authenticated loopback endpoint that end-to-end tests and agents drive an app
through, isolated launches that never take focus, background rendering and webview
captures. Tests talk to it with the
[`@ahpx/understudy`](https://www.npmjs.com/package/@ahpx/understudy) driver.

It evaluates arbitrary scripts on request, so it refuses to compile into a release
build. Put it behind a feature that only debug and test builds enable:

```toml
[features]
understudy = ["dep:tauri-plugin-understudy"]

[dependencies]
tauri-plugin-understudy = { version = "0.2", optional = true }
```

```rust
#[cfg(feature = "understudy")]
let builder = builder.plugin(tauri_plugin_understudy::Builder::new().build());
```

In an isolated instance, `stand_ins(&app)` lets a test answer what the app would ask
the operating system, such as a file dialog's choice. Isolated launches, window
presentation, stand-ins, phones and the protocol are described in the
[project README](https://github.com/ahpxex/understudy#readme).

MIT licensed.
