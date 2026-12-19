# tauri-plugin-understudy

The Tauri 2 plugin behind [Understudy](https://github.com/ahpxex/understudy): an
authenticated loopback endpoint that end-to-end tests and agents drive an app
through, isolated launches that never take focus, background rendering and webview
captures. Tests talk to it with the
[`@ahpxex/understudy`](https://www.npmjs.com/package/@ahpxex/understudy) driver.

It evaluates arbitrary scripts on request, so it refuses to compile into a release
build. Put it behind a feature that only debug and test builds enable:

```toml
[features]
understudy = ["dep:tauri-plugin-understudy"]

[dependencies]
tauri-plugin-understudy = { version = "0.1", optional = true }
```

```rust
#[cfg(feature = "understudy")]
let builder = builder.plugin(tauri_plugin_understudy::Builder::new().build());
```

Isolated launches, window presentation, phones and the protocol are described in the
[project README](https://github.com/ahpxex/understudy#readme).

MIT licensed.
