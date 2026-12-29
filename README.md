# Understudy

Drive a Tauri app from code: end-to-end tests with Playwright-style locators and
retrying assertions, and a CLI that agents and developers use against a running app.

- **Fast.** Every operation is one loopback HTTP request that runs a page runtime
  inside the webview; an action waits for its element in the page instead of
  polling from outside. Evaluations take well under a millisecond, a screenshot
  about 25 ms (macOS).
- **Never takes focus.** Input is synthesized as DOM events, so the window needs no
  OS focus. Isolated test instances start without activating the app, have no Dock
  icon, open behind other windows and keep rendering at full rate there. Their page
  still reports focus (`document.hasFocus()`), as browser automation emulates it, so
  behavior that waits for the user's attention runs as in front of the user, and a
  field that saves when it loses focus does (on Windows through WebView2's focus
  emulation, since Chromium sends no focus events to an unfocused page). On macOS
  the user's own pointer passes through their windows, so moving or clicking the
  mouse where one shows does not reach a test.
- **Code first.** Tests are ordinary `bun test` files that run in parallel, each
  with its own throwaway profile.

It has two halves:

| Part | Package | Source | Role |
| --- | --- | --- | --- |
| Plugin | [`tauri-plugin-understudy`](https://crates.io/crates/tauri-plugin-understudy) (crates.io) | `crates/tauri-plugin-understudy` | Rust: authenticated loopback endpoint, isolated launches, background rendering, webview captures |
| Driver | [`@ahpx/understudy`](https://www.npmjs.com/package/@ahpx/understudy) (npm) | `packages/understudy` | TypeScript: connections, locators, assertions, isolated launches, test runner and CLI |

## Install

```sh
cargo add tauri-plugin-understudy --optional   # in the app's src-tauri
bun add -d @ahpx/understudy @types/bun       # where the tests live
```

The plugin needs Tauri 2. The driver runs on [Bun](https://bun.sh) 1.4 or newer:
tests are `bun test` files, and it bundles its page runtime with `Bun.build`. Its
command is `understudy` (`bunx understudy …`).

The plugin and the driver speak a versioned protocol. Each session the plugin
publishes carries its protocol and crate version, and a driver that does not speak
that protocol says which releases it found instead of failing later. Use releases of
both with the same minor version.

## Add it to an app

The plugin evaluates arbitrary scripts on request, so it refuses to compile into a
release build. Put it behind a cargo feature that only debug and test builds enable:

```toml
[features]
understudy = ["dep:tauri-plugin-understudy"]

[dependencies]
tauri-plugin-understudy = { version = "0.4", optional = true }
```

```rust
let context = tauri::generate_context!();
// Before building: refuse isolated launches under any identity but the one this
// app reserves for tests (None refuses them all).
#[cfg(feature = "understudy")]
tauri_plugin_understudy::validate(context.config(), Some("com.example.app.e2e"))?;

// Skip what is keyed by identity rather than profile, such as a single-instance
// lock, and on macOS do not activate an isolated instance at launch.
#[cfg(target_os = "macos")]
let builder = builder.activate_ignoring_other_apps(!isolated());

#[cfg(feature = "understudy")]
let builder = builder.plugin(
    tauri_plugin_understudy::Builder::new()
        // Optional: quit the way a user does (confirmations, flushing state).
        .on_quit(|app| app.exit(0))
        .build(),
);

// Desktop: build the main window hidden, and unfocused when isolated, then:
#[cfg(all(feature = "understudy", desktop))]
tauri_plugin_understudy::present(&window)?;

/// Whether this is an isolated test instance; false without the feature.
fn isolated() -> bool {
    #[cfg(feature = "understudy")]
    return tauri_plugin_understudy::isolated();
    #[cfg(not(feature = "understudy"))]
    false
}
```

`present` keeps the webview rendering behind other windows, and on macOS the app out of
App Nap, which otherwise slows it after half a minute there; for an isolated instance
it also applies the requested viewport and shows the window behind the others. Do not
restore or save window placement in an isolated instance. On iOS and Android the
plugin registers the same way (keep the optional dependency out of a desktop-only
target table); `present` does not exist there, as the one window fills the screen.

Then describe the app in an `understudy.config.ts` beside it:

```ts
import { defineConfig, launch } from "@ahpx/understudy";

export default defineConfig({
  devIdentifier: "com.example.app.dev", // what the CLI drives by default
  async prepare(log) {
    // Build the binary with the feature and the test identity, start the dev
    // server; return { stop } for anything that must outlive one instance.
    return {};
  },
  // A relative binary resolves against the current directory.
  launch: ({ viewport }) =>
    launch({ binary: "target/e2e/example", identifier: "com.example.app.e2e", viewport }),
  test: { dir: "e2e" },
});
```

## Write tests

```ts
import { afterAll, beforeAll } from "bun:test";
import { expect, launch, type LaunchedApp, test } from "@ahpx/understudy";

let app: LaunchedApp;
beforeAll(async () => {
  app = await launch({
    binary,
    identifier: "com.example.app.e2e",
    seed: async (profile) => {/* write fixtures into profile.dataDir */},
    ready: async (app, timeout) => {/* e.g. wait for a splash screen to go */},
  });
});
afterAll(() => app?.close());

test("saves a note", async () => {
  await app.getByRole("button", { name: "New note" }).click();
  await app.getByLabel("Title").fill("Groceries");
  await expect(app.getByRole("listitem").filter({ hasText: "Groceries" })).toBeVisible();
});
```

`understudy test` calls the config's `prepare` once, sets `UNDERSTUDY_PREPARED=1`
and runs the test files with `bun test --parallel`. Name filters and `bun test`
options pass through: `understudy test notes --parallel=1`.

- `launch()` creates a throwaway profile (`$TMPDIR/understudy-*`) whose `home/` is
  the app's HOME, fills it with `seed`, starts the binary, and resolves once the
  document has loaded and `ready` passed. `close()` quits through the app's quit hook
  and removes the profile. `restart()` quits and starts the app again on the same
  profile, for state that must survive a relaunch, and resolves to the new instance
  (`app = await app.restart()`); the old one then refuses requests with
  `understudy/retired`. `locale: "en-US"` pins the language
  the system reports, so the UI does not follow the host's.
- `App.connect({ identifier })` attaches to a running debug build instead.
- **Locators** are lazy and strict: `getByRole`, `getByText`, `getByLabel`,
  `getByPlaceholder`, `getByTitle`, `getByAltText`, `getByTestId`, `locator(css)`,
  chained, filtered (`filter({ hasText, has, visible })`), indexed (`nth`, `first`,
  `last`), and `frame()` to enter iframes. Queries pierce shadow roots, closed ones
  included, and same-origin frames.
- **Actions** (`click`, `fill`, `press`, `pressSequentially`, `check`, `selectOption`,
  `hover`, `selectText`, …) first wait until the element is visible, enabled, stable and
  not covered, inside its frame or by anything drawn over the frame. Stable means still
  on screen for a frame: a frame's content that a scrolling or animating container
  carries (a paginated reader turning a page) counts as moving. An element that a
  scrolling container clips is scrolled into view first. `click({ button: "right" })`
  opens context menus (`auxclick` and `contextmenu`); Tab and Shift+Tab move focus.
  `selectText({ text })` selects a phrase as a mouse drag would, with the pointer events
  a drag sends; synthetic input cannot make the browser select text itself.
- **Assertions** (`expect(locator).toBeVisible()`, `toHaveText`, `toHaveCount`,
  `toBeInViewport`, `.not`, …) retry until they pass or time out, as does
  `expect(async () => { … }).toPass()` for checks on values rather than elements. Name
  the `bun:test` `expect` differently in files that use both. `toBeVisible` reflects rendering;
  content scrolled or paginated out of view is still visible, so use
  `toBeInViewport` for "on screen".
- `app.snapshot()` prints the ARIA tree with `[ref=eN]` handles; `ref=eN` works as a
  selector until the next snapshot. `app.screenshot()`, `app.evaluate()`,
  `locator.evaluate(fn, arg)` (with the element), `app.invoke(command, args)` (a Tauri
  command, as the frontend calls it), `app.setViewport()` and `app.keyboard` round it out.

Selector strings: `role=button[name="Save"]`, `text=Save`, `text="Exact"`,
`label=…`, `placeholder=…`, `title=…`, `alt=…`, `testid=…`, `ref=e12`, `css=…` or bare
CSS; chain with ` >> `, pick with `nth=0`, enter an iframe with `frame`.

## See why a test failed

`understudy test` keeps a scene of every failure: a picture of each app the test had
open, its page as an ARIA tree and the end of its log. A failed run ends with the path
of a page that lists them; `test.scenes` in the config names their directory
(`.understudy/scenes`; keep it out of version control). Every run empties it, and a run
that passes leaves nothing.

- The scene is taken when an action or an assertion gives up, before the test's own
  cleanup. Attempts inside `toPass` count only once the block has failed for good.
- Import `test` from `@ahpx/understudy`: it is `bun:test`'s, with `test.each`, `test.if`
  and the rest, and knows which test runs and how it ends. Scenes then carry the test's
  name, a wrong value (`bun:test`'s `expect`) or a test about to run out of time gets one
  too, and failures a passing test caught leave none.
- `test.concurrent` tests share the process's apps, so a scene shows all of them.

```sh
understudy test notes --hold              # stop at a failure, for 30 minutes at most
understudy --held snapshot                # look at the app as the failure left it
understudy --held click 'text=Save'       # try the rest by hand
understudy --held run step.ts             # or in code, with the test's own helpers
understudy release --retry                # run the failed step again and go on
understudy release                        # let the test fail
```

While a failure is held, the test process waits inside the failed step, so the servers
and the state the test made are there too. `run` calls the function a file
default-exports, `export default async (app, { expect }) => { … }`, and works on any
app the CLI drives. `--hold=5` holds for five minutes; it runs one file at a time unless
`--parallel` says otherwise. A timeout given to a hook (`beforeAll(fn, 60_000)`) still
ends that hook.

## Measure performance

`app.measure(action, { until })` does something in the app and answers what it cost,
seen from the page and from the operating system at once:

```ts
import { expect, metric, repeat } from "@ahpx/understudy";

const opened = await app.measure(() => app.getByRole("button", { name: "Open" }).click(), {
  until: app.getByRole("article"), // the effect, watched in the page on every frame
  settle: 1_000, // keep recording for an animation that goes on
});
opened.duration; // ms from the input to the first frame with the effect
opened.frames; // { count, dropped, longest, median, p95, rate, interval, stalls }
opened.inputs; // per input: the page's own work, and when the next frame was out
opened.commands; // every Tauri command: name, time, duration, size, failure
opened.cpu; // ms per process role, and the load as a share of one core
opened.memory; // { before, after }, bytes per process role
```

- `until` is a locator, `{ locator, state }`, or a function that runs in the page. It
  must not hold before the action, so a measurement cannot end before it began.
- `app.memory()`, `app.cpu(during)` and `app.processes()` read the app's processes,
  the webview's included (page, GPU, network), which the system lists apart from the
  app. `app.startup` has when a launched app first painted, had loaded and was ready.
- `await expect(app).toHoldMemory(step, { perRound, rounds, warmup, settle, peak })`
  repeats a step and fails if the app keeps more with every round. It takes the median
  slope of the readings after the warm-up, so one late garbage collection does not
  decide it. A webview gives some memory back only after seconds of idling: raise
  `settle` before you call something a leak.
- `commandTotals(measured.commands)` adds the commands up by name.
- `metric(name, samples, { unit, max })` notes a figure, the median of its samples,
  and fails the test above `max`; `repeat(times, sample)` collects the samples.
  `understudy test --metrics=now.json` writes what all files noted, with the machine it
  ran on, and prints it; `--baseline=before.json` compares it with an earlier report and
  fails the run if a figure is worse by more than `--tolerance` (0.25) and its noise.

Measure a build with the optimizations of a release, one test file at a time
(`--parallel=1`), on a machine that has nothing else to do.

## Read the app's log

`app.logs` reads three sources as one: the files in the app's log directory (where
`tauri-plugin-log` writes them), what the process prints, and the pages' console with
the errors and rejections no one caught. A line that the app writes to its file and to
stdout is listed once.

```ts
const before = await app.logs.mark();
await app.getByRole("button", { name: "Sync" }).click();
await app.logs.waitFor(/sync finished in \d+ ms/, { since: before });
const problems = await app.logs.read({ since: before, level: "warn" });

await expect(app).toHaveLogged("sync finished", { since: before });
await expect(app).toHaveLoggedNoErrors({ except: ["the relay is offline"] });
```

## Native panels: stand-ins

Synthetic events cannot reach a native open or save panel, and an isolated instance
must never put one in front of the user. So in an isolated instance the test answers
what the app would ask the operating system: the app asks Understudy's stand-ins at
the line where it would present the panel, and everything above that line (the
request, and the handling of the files it gets back) runs as it does for a user.
In any other launch nothing changes: the app opens the panel.

The app asks from Rust, or from the page:

```rust
// Where the app would show an open panel:
#[cfg(feature = "understudy")]
if let Some(stand_ins) = tauri_plugin_understudy::stand_ins(&app) {
    let request = serde_json::json!({ "title": title, "multiple": true, "directory": false });
    let paths: Option<Vec<PathBuf>> = stand_ins.answer("dialog.open", &request).await?;
    return Ok(paths); // None: the user cancelled
}
```

```ts
// In the page, only an isolated instance has the global:
const standIns = window.__understudyStandIns;
const paths = standIns
  ? await standIns.answer("dialog.open", { title, multiple: true })
  : await open({ title, multiple: true }); // @tauri-apps/plugin-dialog
```

A test queues the answer before it acts, then checks what the app asked:

```ts
await app.standIns.queue("dialog.open", ["/path/to/fixture.epub"]); // null cancels
await app.getByRole("button", { name: "Import" }).click();
const { request } = await app.standIns.waitForRequest("dialog.open");
expect(request.title).toBe("Import books");
```

A request takes the oldest answer queued for its kind; without one it waits for
`app.standIns.respond(request, answer)` (after `waitForRequest`) for up to 30 seconds,
then fails with `understudy/stand-in-unanswered`. `requests(kind?)` lists every
request, and `reset()` forgets queued answers and recorded requests. Understudy
names three kinds; an app may add its own, whose shapes it and its tests agree on:

| Kind | Request | Answer |
| --- | --- | --- |
| `dialog.open` | `{ title?, directory?, multiple?, filters?: [{ name?, extensions }], defaultPath? }` | paths, or `null` |
| `dialog.save` | `{ title?, defaultPath?, filters? }` | a path, or `null` |
| `dialog.message` | `{ title?, message, kind?, buttons? }` | `true` when confirmed |

The page's `answer` goes through the plugin's `stand_in` command; an isolated
instance grants its windows that command at runtime (`understudy:allow-stand-in`),
so the app's capability files need no change. From a shell: `understudy answer
dialog.open '["/tmp/a.epub"]'`, `understudy stand-ins`, `understudy respond <id>
<json>`.

## Phones: iOS simulator and Android emulator

The same API drives a debug build in a simulator or an emulator; nothing appears on
screen. Give tests a device of their own: `IosSimulator.ensure({ name, deviceType })`
creates one on the newest iOS runtime and `boot()` starts it headless;
`AndroidEmulator.start({ sdk, avd, systemImage, device, port })` creates a virtual
device and runs it without a window on its own console port. A mobile build keeps the
app's real identity and has no isolated profiles, so a test resets the app on that
device instead: `uninstall` and `install` on iOS, `clearData` on Android.

```ts
const simulator = await IosSimulator.ensure({ name: "Example E2E", deviceType: "iPhone 17 Pro" });
await simulator.boot();
await simulator.install("…/Example.app");
const app = await launchOnSimulator({ simulator, bundleId: "com.example.app", args: ["-AppleLanguages", "(en)"] });

const emulator = await AndroidEmulator.start({ sdk: { root: androidHome }, avd: "Example_E2E",
  systemImage: "system-images;android-36;google_apis;arm64-v8a", device: "pixel_7", port: 5580 });
await emulator.install("…/app-universal-debug.apk");
const app = await launchOnEmulator({ emulator, packageName: "com.example.app", activity: ".MainActivity" });
```

- A simulated app is a process of the Mac: its endpoint is on the Mac's loopback and
  its data container (`dataContainer(bundleId)`) is a directory there, so fixtures are
  written straight into it. `launchOnSimulator` passes `UNDERSTUDY_SESSION` into the
  container's `tmp/`.
- An emulated app reads its session from `cache/understudy-session.json` through
  `run-as` (debuggable builds), and the endpoint is reached through `adb forward` on
  the same port, which its `Host` check requires. `reverse` lets the app reach a server
  of this computer at its own `localhost`; `copyIntoApp` puts a directory into the
  app's data directory.
- `restart()` ends the process and launches it again with its data; `close()` ends it
  (and on Android removes its forward). `boot()` resolves to whether it booted the
  simulator and `emulator.launched` says whether `start` launched the emulator, so a
  config's `prepare` can return a `stop` that shuts down only a device it started;
  the emulator's `stop` waits until adb no longer lists it.
  Screenshots come from the device (`simctl io screenshot`, `screencap`) and show the
  whole screen, status bar included.

## Drive from a shell

```sh
understudy snapshot                       # the dev build named by devIdentifier
understudy click 'role=button[name="New note"]'
understudy press ControlOrMeta+K
understudy screenshot /tmp/shot.png
understudy logs --level warn --follow     # the log as it is written
understudy memory                         # bytes per process
understudy measure 10                     # frames, commands and CPU of the next 10 s
understudy run step.ts                    # a function of the app, in TypeScript

understudy launch -- <app arguments>      # an isolated instance; prints its session file
understudy snapshot --session <file>
understudy close --session <file>
```

`launch` hands the instance to a detached supervisor and returns once it is ready.
The supervisor removes the profile when the app exits, and stops what `prepare`
started after the last launched instance of the app is gone. `understudy --help`
lists every command.

## Protocol

The session file (JSON, mode 0600) holds `pid`, `port`, `token`, `identifier`,
`isolated` and, for an isolated instance, its profile `root`. An isolated instance
writes it where `UNDERSTUDY_SESSION` says; otherwise it goes to
`understudy-session.json` in the app's cache directory. It appears once the main
page has loaded and is removed on exit. The endpoint listens on `127.0.0.1` only,
requires `Authorization: Bearer <token>`, and refuses requests with an `Origin`
header or a foreign `Host`.

| Request | Body | Answer |
| --- | --- | --- |
| `GET /v1/session` | | identity, pid, windows, isolation |
| `POST /v1/eval` | `{ expression, window?, timeoutMs? }` | `{ value }`; promises are awaited |
| `POST /v1/screenshot` | `{ window?, format?: "png" \| "jpeg" }` | image bytes (desktop) |
| `POST /v1/window` | `{ window?, size?: { width, height } }` | window geometry |
| `GET /v1/processes` | | `{ processes: [{ pid, role, memory, peakMemory, cpuMs }] }` (desktop) |
| `POST /v1/logs` | `{ console?, files? }`, the positions of the last answer | `{ console, position, files }` from there on |
| `POST /v1/quit` | | 202, then the app's quit hook |
| `GET /v1/stand-ins` | | `{ requests, queued }` (isolated instances) |
| `POST /v1/stand-ins/queue` | `{ kind, answer }` | 204 |
| `POST /v1/stand-ins/respond` | `{ id, answer }` | 204 |
| `POST /v1/stand-ins/reset` | | 204 |

Failures answer `{ error: { code: "understudy/…", message } }`.

An isolated launch sets `UNDERSTUDY_ROOT` (the profile), `UNDERSTUDY_SESSION` and
`UNDERSTUDY_VIEWPORT` (`<width>x<height>`), and points `HOME` (with
`CFFIXED_USER_HOME` on macOS, `XDG_DATA_HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME` on
Linux; on Windows `USERPROFILE`, `APPDATA` and `LOCALAPPDATA` instead) into the
profile. `validate` rejects the launch unless all of them stay inside
it, and the plugin checks the data and cache directories Tauri resolved before the
app stores anything.

## Limits

- Debug builds only.
- Synthetic events do not trigger CSS `:hover`, native dialogs or the menu bar. Native
  file panels and alerts are answered by [stand-ins](#native-panels-stand-ins) where the
  app asks them; the panels themselves, and the menu bar, need a check by hand or with
  OS-level tools. Tab and Shift+Tab move focus through the
  document's sequential focus order as the browser would, within one document: they
  do not step into or out of frames, and past the last stop focus wraps to the first.
- On Linux an instance needs a display (`xvfb-run` gives a headless machine one), and
  its window opens in front: X11 and Wayland leave stacking to the window manager.
- An isolated profile holds files. State the system keeps by user account, such as the
  Windows registry and credential store, is shared between instances of one identity.
- Frames are those the page's thread prepares (`requestAnimationFrame`). Scrolling and
  animations that the compositor runs alone can be smoother than they say, or stutter
  without showing there. A stall says when and for how long, not which code: use the
  webview's own profiler for that.
- Commands are timed where Tauri sends them over its custom protocol: not on Android,
  and not for a page whose policy makes Tauri fall back to messages.
- Memory is what each system bills a process: the physical footprint on macOS, the
  proportional set size with swap on Linux, private bytes on Windows. Compare figures of
  one machine only. Processes are read on desktops, not on phones.
- The console is recorded in isolated instances only; log files and process output in
  every instance the driver can read them from.
- Phones: the iOS simulator and the Android emulator (exercised on Apple silicon with
  an arm64 image), not physical devices. Synthetic input is DOM events there too:
  touch gestures such as swipes are not synthesized.

## License

[MIT](LICENSE)
