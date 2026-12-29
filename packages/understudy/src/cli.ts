#!/usr/bin/env bun
/**
 * `understudy`: drive a running app from a shell, for agents and quick checks,
 * launch isolated instances, and run the end-to-end tests. App specifics come
 * from the nearest `understudy.config.ts` (or --config).
 */
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { App } from "./app";
import { loadConfig, scenesOf } from "./config";
import { Endpoint, UnderstudyError } from "./endpoint";
import { expect } from "./expect";
import { describeHeld, type Held, heldIn, release } from "./hold";
import { closeIsolated, type Viewport } from "./launch";
import type { LogEntry, LogLevel } from "./logs";
import { commandTotals, megabytes, memoryOf } from "./performance";
import { runTests } from "./runner";
import { defaultSessionPath, isAlive, readSession } from "./session";
import type { Handshake } from "./supervisor";

const SUPERVISOR = join(import.meta.dir, "supervisor.ts");

const USAGE = `Usage: understudy [options] <command> [arguments]

Drives the app of --session, of --identifier, or else the config's development
build (devIdentifier).

Commands:
  status                           the connected app and its window
  snapshot [selector]              ARIA tree; [ref=eN] handles work as ref=eN selectors
  click <selector> [--double|--right]
                                   click, after waiting until the element can take it
  fill <selector> <text>           replace an input's or editable region's text
  type <text> [--into <selector>]  type into the focused element (or the selector)
  press <key> [--on <selector>]    press a key or chord, e.g. Enter, ArrowRight, ControlOrMeta+K
  hover <selector>
  select-text <selector> [text]    drag-select the element's text, or the first [text] in it
  check <selector> | uncheck <selector>
  select <selector> <value...>     choose options of a native <select>
  wait <selector> [--state visible|hidden|attached|detached]
  text <selector>                  rendered text of one element
  count <selector>                 matches now, without waiting
  describe <selector>              role, accessible name, visibility and box
  eval <expression>                evaluate in the page; prints JSON
  invoke <command> [json-args]     call a Tauri command as the frontend does
  screenshot <file>                capture the webview (.png or .jpg)
  logs [text] [--level <level>] [--source file|output|console] [--follow]
                                   what the app logged, from this level up
  memory                           bytes per process of the app, the webview's included
  measure [seconds]                watch the app for a while (default 5): late frames, Tauri
                                   commands and CPU time, whoever drives it
  viewport [<width>x<height>]      print or set the window's viewport
  stand-ins                        what an isolated instance asked its stand-ins, and queued answers
  answer <kind> <json>             queue the answer to the next <kind> request, e.g.
                                   answer dialog.open '["/tmp/book.epub"]' (null cancels)
  respond <id> <json>              answer a stand-in request that waits
  launch [--viewport WxH] [-- <app arguments>]
                                   start an isolated instance in the background through
                                   the config; prints its session file for --session
  close                            quit the app, and remove the profile of one that launch started
  test [filter...] [bun test options]
                                   prepare once, then run the config's test files in parallel;
                                   --metrics=<file> keeps the figures they noted,
                                   --baseline=<file> compares them with an earlier run;
                                   --hold[=<minutes>] stops at a failure with the app as it is
                                   (30 minutes at most), for --held, until release
  held                             the failures held now
  release [--retry]                let the held test go on: it fails, or with --retry runs the
                                   failed step again and goes on if it passes
  run <file.ts>                    run the function the file default-exports with the app:
                                   export default async (app, { expect }) => { … }

Selectors: role=button[name="Import"], text=Library, text="Exact", label=…, placeholder=…,
title=…, alt=…, testid=…, ref=e12, css=… or bare CSS; chain with " >> ", pick with nth=0,
enter iframes with "frame".

Options:
  --config <file>       project config (default: the nearest understudy.config.ts)
  --session <file>      session file of the app to drive
  --identifier <id>     app identity whose default session to use
  --held                the app of the failure that test --hold holds
  --timeout <ms>        auto-wait limit for actions and waits (default 10000)
  --help`;

const OPTIONS = {
  config: { type: "string" },
  session: { type: "string" },
  identifier: { type: "string" },
  timeout: { type: "string" },
  double: { type: "boolean" },
  right: { type: "boolean" },
  into: { type: "string" },
  on: { type: "string" },
  state: { type: "string" },
  viewport: { type: "string" },
  level: { type: "string" },
  source: { type: "string" },
  follow: { type: "boolean" },
  held: { type: "boolean" },
  retry: { type: "boolean" },
  help: { type: "boolean" },
} as const;

// Arguments after `--` belong to the app (`launch`) and are not parsed here.
const separator = process.argv.indexOf("--", 2);
const passThrough = separator >= 0 ? process.argv.slice(separator + 1) : [];
const cliArgs = separator >= 0 ? process.argv.slice(2, separator) : process.argv.slice(2);
const command = parseArgs({ args: cliArgs, allowPositionals: true, strict: false, options: OPTIONS }).positionals[0];
// `test` keeps --config and hands every other argument to the runner.
const testArgs: string[] = [];
const ownArgs: string[] = [];
if (command === "test") {
  let commandSeen = false;
  for (let index = 0; index < cliArgs.length; index++) {
    const arg = cliArgs[index];
    if (arg === "--config") ownArgs.push(arg, cliArgs[++index] ?? "");
    else if (arg.startsWith("--config=") || (arg === "test" && !commandSeen)) {
      ownArgs.push(arg);
      commandSeen ||= arg === "test";
    } else testArgs.push(arg);
  }
}
const { values: flags, positionals } = parseArgs({
  args: command === "test" ? ownArgs : cliArgs,
  allowPositionals: true,
  options: OPTIONS,
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseSize(value: string): { width: number; height: number } {
  const match = /^(\d+)x(\d+)$/.exec(value);
  if (!match) fail(`Expected <width>x<height>, got ${value}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** Every failure the config's tests hold now. */
async function allHeld(): Promise<Held[]> {
  const scenes = scenesOf(await loadConfig(flags.config));
  return scenes ? heldIn(scenes) : [];
}

/** The held failure commands are about: the only one, or the one --session names. */
async function theHeld(): Promise<Held> {
  const all = await allHeld();
  const held = flags.session ? all.filter(({ session }) => session === resolve(flags.session as string)) : all;
  if (held.length === 1) return held[0] as Held;
  if (held.length === 0) fail("No failure is held now; `understudy test <file> --hold` holds them.");
  fail(`Several failures are held; name one with --session:\n${held.map(({ session }) => `  ${session}`).join("\n")}`);
}

/**
 * Lets the held test go on and says what became of it, as far as that shows
 * within a moment: a step tried again may be held again at once.
 */
async function goOn(held: Held): Promise<void> {
  release(held, flags.retry ? "retry" : "fail");
  const until = Date.now() + (flags.timeout ? Number(flags.timeout) : 15_000);
  while (Date.now() < until) {
    await Bun.sleep(200);
    const next = (await allHeld()).find((other) => other.dir !== held.dir || other.until !== held.until);
    if (next) {
      print(describeHeld(next));
      return;
    }
    if (!isAlive(held)) {
      print("The tests are over.");
      return;
    }
  }
  print("The test goes on.");
}

async function sessionPath(): Promise<string> {
  if (flags.held) return (await theHeld()).session;
  if (flags.session) return flags.session;
  if (flags.identifier) return defaultSessionPath(flags.identifier);
  const { config, path } = await loadConfig(flags.config);
  if (!config.devIdentifier) fail(`${path} names no devIdentifier; pass --session or --identifier`);
  return defaultSessionPath(config.devIdentifier);
}

async function connect(): Promise<App> {
  const app = await App.connect({ session: await sessionPath() });
  if (flags.timeout) app.defaultTimeout = Number(flags.timeout);
  return app;
}

/**
 * Starts an isolated instance under a detached supervisor (supervisor.ts) and
 * resolves its session file once the app is ready; the instance keeps running
 * after this process exits, until `close`.
 */
async function launchInBackground(options: { viewport?: Viewport; args: string[] }): Promise<string> {
  const { path } = await loadConfig(flags.config);
  const supervisor = Bun.spawn([process.execPath, SUPERVISOR, path, JSON.stringify(options)], {
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let output = "";
  const decoder = new TextDecoder();
  const reader = supervisor.stdout.getReader();
  let handshake: Handshake | undefined;
  while (!handshake) {
    const { done, value } = await reader.read();
    if (done) break;
    output += decoder.decode(value, { stream: true });
    const end = output.indexOf("\n");
    if (end >= 0) handshake = JSON.parse(output.slice(0, end)) as Handshake;
  }
  await reader.cancel();
  supervisor.unref();
  if (handshake && "session" in handshake) return handshake.session;
  throw new Error(handshake?.error ?? "The launcher exited before the app was ready");
}

function need(index: number, name: string): string {
  const value = positionals[index];
  if (value === undefined) fail(`Missing ${name}.\n\n${USAGE}`);
  return value;
}

function print(value: unknown): void {
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

async function main(): Promise<void> {
  if (flags.help || !command) {
    console.log(USAGE);
    return;
  }
  if (command === "test") {
    process.exit(await runTests(await loadConfig(flags.config), testArgs));
  }
  if (command === "launch") {
    print(
      await launchInBackground({
        viewport: flags.viewport ? parseSize(flags.viewport) : undefined,
        args: passThrough,
      }),
    );
    return;
  }
  if (command === "close") {
    const session = readSession(await sessionPath());
    if (!session.isolated) {
      await new Endpoint(session).quit();
      return;
    }
    if (!session.root) fail("The isolated session does not name its profile root");
    if (!(await closeIsolated(session.root, { session }))) {
      console.error(`Left ${session.root} in place: \`understudy launch\` did not create it.`);
    }
    return;
  }
  if (command === "held") {
    const held = await allHeld();
    print(held.length > 0 ? held.map(describeHeld).join("\n\n") : "No failure is held now.");
    return;
  }
  if (command === "release") {
    await goOn(await theHeld());
    return;
  }
  const app = await connect();
  switch (command) {
    case "status":
      print({ ...(await app.endpoint.info()), window: await app.viewport() });
      break;
    case "snapshot":
      print(await app.snapshot({ selector: positionals[1] }));
      break;
    case "click":
      await app
        .locator(need(1, "selector"))
        .click({ clickCount: flags.double ? 2 : 1, button: flags.right ? "right" : "left" });
      break;
    case "fill":
      await app.locator(need(1, "selector")).fill(need(2, "text"));
      break;
    case "type":
      if (flags.into) await app.locator(flags.into).pressSequentially(need(1, "text"));
      else await app.keyboard.type(need(1, "text"));
      break;
    case "press":
      if (flags.on) await app.locator(flags.on).press(need(1, "key"));
      else await app.keyboard.press(need(1, "key"));
      break;
    case "hover":
      await app.locator(need(1, "selector")).hover();
      break;
    case "select-text":
      await app.locator(need(1, "selector")).selectText({ text: positionals[2] });
      break;
    case "check":
    case "uncheck":
      await app.locator(need(1, "selector")).setChecked(command === "check");
      break;
    case "select":
      print(await app.locator(need(1, "selector")).selectOption(positionals.slice(2)));
      break;
    case "wait": {
      const state = (flags.state ?? "visible") as "visible" | "hidden" | "attached" | "detached";
      if (!["visible", "hidden", "attached", "detached"].includes(state)) fail(`Unknown state ${state}`);
      await app.locator(need(1, "selector")).waitFor({ state });
      break;
    }
    case "text":
      print(await app.locator(need(1, "selector")).innerText());
      break;
    case "count":
      print(await app.locator(need(1, "selector")).count());
      break;
    case "describe":
      print(await app.locator(need(1, "selector")).describe());
      break;
    case "eval":
      print(await app.evaluate(need(1, "expression")));
      break;
    case "invoke":
      print(await app.invoke(need(1, "command"), positionals[2] ? JSON.parse(positionals[2]) : {}));
      break;
    case "screenshot": {
      const file = need(1, "file");
      await app.screenshot({ path: file });
      print(file);
      break;
    }
    case "logs": {
      const level = flags.level as LogLevel | undefined;
      if (level && !["trace", "debug", "info", "warn", "error"].includes(level)) fail(`Unknown level ${level}`);
      const source = flags.source as LogEntry["source"] | undefined;
      if (source && !["file", "output", "console"].includes(source)) fail(`Unknown source ${source}`);
      const query = { level, source, match: positionals[1] };
      const line = (entry: LogEntry) => console.log(`${entry.source.padEnd(7)} ${entry.text}`);
      if (flags.follow) {
        const stop = new AbortController();
        process.once("SIGINT", () => stop.abort());
        await app.logs.follow(line, { ...query, signal: stop.signal });
      } else for (const entry of await app.logs.read(query)) line(entry);
      break;
    }
    case "memory": {
      const processes = await app.processes();
      for (const { role, pid, memory, peakMemory } of processes) {
        const peak = peakMemory === null ? "" : `  peak ${megabytes(peakMemory)}`;
        print(`${role.padEnd(8)} ${String(pid).padStart(7)} ${megabytes(memory).padStart(11)}${peak}`);
      }
      print(`${"total".padEnd(16)} ${megabytes(memoryOf(processes).total).padStart(11)}`);
      break;
    }
    case "measure": {
      const seconds = Number(positionals[1] ?? 5);
      if (!(seconds > 0)) fail(`Expected seconds, got ${positionals[1]}`);
      const { frames, commands, cpu, memory } = await app.measure(() => Bun.sleep(seconds * 1000));
      print({
        frames: { ...frames, stalls: frames.stalls.length },
        cpu,
        memory: memory.after,
        commands: commandTotals(commands),
      });
      break;
    }
    case "run": {
      const file = resolve(need(1, "file"));
      const { default: step } = (await import(file)) as { default?: unknown };
      if (typeof step !== "function") fail(`${file} must default-export a function of the app`);
      const result: unknown = await step(app, { expect });
      if (result !== undefined) print(result);
      break;
    }
    case "stand-ins":
      print(await app.endpoint.standIns());
      break;
    case "answer":
      await app.standIns.queue(need(1, "kind"), JSON.parse(need(2, "answer")));
      break;
    case "respond":
      await app.standIns.respond(Number(need(1, "id")), JSON.parse(need(2, "answer")));
      break;
    case "viewport":
      print(positionals[1] ? await app.setViewport(parseSize(positionals[1])) : await app.viewport());
      break;
    default:
      fail(`Unknown command ${command}.\n\n${USAGE}`);
  }
}

main().catch((error: unknown) => {
  if (error instanceof UnderstudyError) fail(`${error.code}: ${error.message}`);
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
});
