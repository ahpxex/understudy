# @ahpx/understudy

Drive a Tauri app from code: end-to-end tests with Playwright-style locators and
retrying assertions, isolated launches that never take focus, iOS simulator and
Android emulator support, a picture of the app for every failed test, and a CLI that
agents and developers use against a running app.

This is the driver. The app needs the plugin,
[`tauri-plugin-understudy`](https://crates.io/crates/tauri-plugin-understudy),
in its debug builds.

```sh
bun add -d @ahpx/understudy @types/bun
```

```ts
import { afterAll, beforeAll } from "bun:test";
import { expect, launch, type LaunchedApp, test } from "@ahpx/understudy";

let app: LaunchedApp;
beforeAll(async () => {
  app = await launch({ binary: "target/debug/example", identifier: "com.example.app.e2e" });
});
afterAll(() => app?.close());

test("saves a note", async () => {
  await app.getByRole("button", { name: "New note" }).click();
  await app.getByLabel("Title").fill("Groceries");
  await expect(app.getByRole("listitem").filter({ hasText: "Groceries" })).toBeVisible();
});
```

Requires [Bun](https://bun.sh) 1.4 or newer. Setup, the full API, the CLI and the
protocol: [github.com/ahpxex/understudy](https://github.com/ahpxex/understudy#readme).

MIT licensed.
