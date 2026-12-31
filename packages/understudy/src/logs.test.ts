import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "./app";
import { Endpoint } from "./endpoint";
import { expect as expectApp } from "./expect";
import { type LogEntry, type LogsAnswer, levelOf, withoutEchoes } from "./logs";
import { PROTOCOL_VERSION } from "./session";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** An app whose log the test writes, served as the plugin does. */
function loggingApp() {
  const files: Record<string, string> = {};
  const console: LogsAnswer["console"] = [];
  const server = Bun.serve({
    // Without it the port may be one another program holds on 127.0.0.1, which would then get the requests.
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const after = (await request.json()) as { console: number; files: Record<string, number> };
      const answer: LogsAnswer = {
        console: console.filter((entry) => entry.seq > after.console),
        position: console.length,
        files: Object.entries(files).map(([name, text]) => ({
          name,
          text: text.slice(after.files[name] ?? 0),
          offset: text.length,
          more: false,
        })),
      };
      return Response.json(answer);
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "understudy-logs-test-"));
  const outputFile = join(dir, "app.log");
  writeFileSync(outputFile, "");
  cleanups.push(
    () => server.stop(true),
    () => rmSync(dir, { recursive: true, force: true }),
  );
  const endpoint = new Endpoint({
    version: PROTOCOL_VERSION,
    pid: process.pid,
    port: server.port as number,
    token: "token",
    identifier: "com.example.app",
  } as Endpoint["session"]);
  let output = "";
  return {
    app: new App(endpoint, { outputFile }),
    file: (line: string) => {
      files["app.log"] = `${files["app.log"] ?? ""}${line}\n`;
    },
    print: (line: string) => {
      output += `${line}\n`;
      writeFileSync(outputFile, output);
    },
    page: (level: string, text: string) => {
      console.push({ seq: console.length + 1, window: "main", time: 1, level, text });
    },
  };
}

const texts = (entries: LogEntry[]) => entries.map((entry) => entry.text);

test("levels are read from the formats loggers use", () => {
  expect(levelOf("[2026-12-25][10:00:00][WARN][app::sync] offline")).toBe("warn");
  expect(levelOf("[2026-12-25][10:00:00][app::sync][ERROR] offline")).toBe("error");
  expect(levelOf("[2026-12-25T10:00:00Z INFO  app] ready")).toBe("info");
  expect(levelOf("2026-12-25T10:00:00.000Z  WARN app: slow")).toBe("warn");
  expect(levelOf("ERROR: no such file")).toBe("error");
  expect(levelOf("thread 'main' panicked at src/main.rs:4:5:")).toBe("error");
  expect(levelOf("thread 'main' (1234) panicked at src/main.rs:4:5:")).toBe("error");
  expect(levelOf("the word ERRORS is no level")).toBeUndefined();
});

test("a line both written and printed is read once, also when its copy comes later", () => {
  const file = (text: string): LogEntry => ({ source: "file", text });
  const printed = (text: string): LogEntry => ({ source: "output", text });
  const first = withoutEchoes([file("a"), file("b")], [printed("a"), printed("only printed")]);
  expect(texts(first.output)).toEqual(["only printed"]);
  expect(first.unechoed).toEqual(["b"]);
  const second = withoutEchoes([file("c")], [printed("b"), printed("c"), printed("c")], first.unechoed);
  // Written once but printed twice: the second one is not a copy.
  expect(texts(second.output)).toEqual(["c"]);
  expect(second.unechoed).toEqual([]);
});

test("reads every source, by level, text and position", async () => {
  const { app, file, print, page } = loggingApp();
  file("[INFO] started");
  print("\u001b[32m[INFO] started\u001b[0m");
  print("raw");
  page("error", "Uncaught Error: boom");
  expect(await app.logs.read()).toMatchObject([
    { source: "output", text: "raw" },
    { source: "file", text: "[INFO] started", level: "info", origin: "app.log" },
    { source: "console", text: "Uncaught Error: boom", level: "error", origin: "main" },
  ]);
  const mark = await app.logs.mark();
  expect(await app.logs.read({ since: mark })).toEqual([]);
  file("[WARN] later");
  expect(texts(await app.logs.read({ since: mark }))).toEqual(["[WARN] later"]);
  expect(texts(await app.logs.read({ level: "warn" }))).toEqual(["[WARN] later", "Uncaught Error: boom"]);
  expect(texts(await app.logs.read({ match: /^\[info/gi }))).toEqual(["[INFO] started"]);
  expect(texts(await app.logs.read({ source: ["output"] }))).toEqual(["raw"]);
});

test("waits for a line, and says which one did not come", async () => {
  const { app, file } = loggingApp();
  setTimeout(() => file("[INFO] synced 3 books"), 80);
  expect((await app.logs.waitFor(/synced \d+ books/)).text).toBe("[INFO] synced 3 books");
  await expectApp(app).toHaveLogged("synced");
  await expect(app.logs.waitFor("never", { timeout: 60 })).rejects.toThrow("The app did not log never within 60 ms");
});

test("unexpected errors fail with their lines", async () => {
  const { app, file, page } = loggingApp();
  file("[WARN] slow");
  await expectApp(app).toHaveLoggedNoErrors();
  file("[ERROR] offline");
  page("error", "Uncaught TypeError: x");
  await expectApp(app).toHaveLoggedNoErrors({ except: ["offline", /TypeError/] });
  await expect(expectApp(app).toHaveLoggedNoErrors({ except: ["offline"] })).rejects.toThrow(
    "The app logged 1 error(s):\n  [console] Uncaught TypeError: x",
  );
});
