/** A connection to a running app. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_GLOBAL } from "./globals";
import { UnderstudyError, Endpoint, type WindowGeometry } from "./endpoint";
import { Locator, type RoleLocatorOptions, type TextLocatorOptions } from "./locator";
import { Logs } from "./logs";
import { pageScript } from "./page-script";
import {
  type AppProcess,
  type CpuUse,
  cpu,
  type Measurement,
  type MeasureOptions,
  type MemoryUse,
  measure,
  memoryOf,
} from "./performance";
import type { Operation, Outcome } from "./protocol";
import { onFailure } from "./scenes";
import { parseSelector, type Selector } from "./selector";
import { defaultSessionPath, type DeviceScreen, readSession, type SessionInfo } from "./session";
import { StandIns } from "./stand-ins";

/**
 * What "ready" means for an app beyond a loaded document, e.g. a splash screen
 * gone; it throws if the app is not ready within `timeout` milliseconds.
 */
export type ReadyCheck = (app: App, timeout: number) => Promise<void>;

export interface AppOptions {
  /** Ends the app; `close()` quits it through the endpoint otherwise. */
  close?: () => Promise<void>;
  ready?: ReadyCheck;
  /**
   * Captures the screen another way than the endpoint's webview capture
   * (desktop): a simulator or an emulator captures its whole screen.
   */
  screenshot?: (format: "png" | "jpeg") => Promise<Uint8Array>;
  /** The file that holds the app's stdout and stderr, for `logs`. */
  outputFile?: string;
}

export interface ConnectOptions {
  /** A session file. */
  session?: string;
  /** Use the default session of the app with this identifier instead. */
  identifier?: string;
  ready?: ReadyCheck;
}

/** The app's stdout and stderr, in the root of the profile `launch` creates. */
export const OUTPUT_FILE = "app.log";

/** Operations that change nothing and may run again after a page reload. */
const RETRYABLE = new Set<Operation["op"]>(["count", "wait", "read", "expect", "snapshot"]);
/** Time the endpoint gets beyond an operation's own timeout. */
const TRANSPORT_MARGIN_MS = 5_000;

export class App {
  /** Timeout of auto-waiting actions and assertions, in milliseconds. */
  defaultTimeout = 10_000;
  readonly keyboard: Keyboard;
  /** Answers to what an isolated instance would ask the operating system, such as file dialogs. */
  readonly standIns: StandIns;
  /** What the app logs: its files, its output and its pages' console. */
  readonly logs: Logs;
  readonly #options: AppOptions;

  constructor(
    readonly endpoint: Endpoint,
    options: AppOptions = {},
  ) {
    this.keyboard = new Keyboard(this);
    this.standIns = new StandIns(endpoint, () => this.defaultTimeout);
    this.logs = new Logs(this, options.outputFile);
    this.#options = options;
  }

  static async connect(options: ConnectOptions): Promise<App> {
    const path = options.session ?? (options.identifier ? defaultSessionPath(options.identifier) : undefined);
    if (!path) throw new Error("App.connect needs a session file or an app identifier");
    const session = readSession(path);
    const { device } = session;
    // `launch`, here or in another process, keeps the output beside the profile.
    const output = session.root ? join(session.root, OUTPUT_FILE) : undefined;
    const app = new App(new Endpoint(session), {
      ready: options.ready,
      outputFile: output && existsSync(output) ? output : undefined,
      screenshot: device && ((format) => screenOf(device, format)),
    });
    await app.endpoint.info();
    return app;
  }

  get session(): SessionInfo {
    return this.endpoint.session;
  }

  locator(selector: string | Selector): Locator {
    return new Locator(this, typeof selector === "string" ? parseSelector(selector) : selector);
  }

  getByRole(role: string, options: RoleLocatorOptions = {}): Locator {
    return this.locator([]).getByRole(role, options);
  }

  getByText(text: string | RegExp, options: TextLocatorOptions = {}): Locator {
    return this.locator([]).getByText(text, options);
  }

  getByLabel(text: string | RegExp, options: TextLocatorOptions = {}): Locator {
    return this.locator([]).getByLabel(text, options);
  }

  getByPlaceholder(text: string | RegExp, options: TextLocatorOptions = {}): Locator {
    return this.locator([]).getByPlaceholder(text, options);
  }

  getByTitle(text: string | RegExp, options: TextLocatorOptions = {}): Locator {
    return this.locator([]).getByTitle(text, options);
  }

  getByAltText(text: string | RegExp, options: TextLocatorOptions = {}): Locator {
    return this.locator([]).getByAltText(text, options);
  }

  getByTestId(id: string): Locator {
    return this.locator([{ kind: "testid", value: id }]);
  }

  /**
   * Runs `fn` in the page (main frame) with a JSON-serializable argument and
   * returns its JSON-serializable result. A string is evaluated as an expression.
   */
  async evaluate<R, A = undefined>(
    fn: string | ((arg: A) => R | Promise<R>),
    arg?: A,
    options: { timeout?: number } = {},
  ): Promise<Awaited<R>> {
    const expression = typeof fn === "string" ? fn : `(${fn.toString()})(${JSON.stringify(arg ?? null)})`;
    return (await this.endpoint.evaluate(expression, {
      timeoutMs: options.timeout ?? this.defaultTimeout,
    })) as Awaited<R>;
  }

  /** Invokes a Tauri command as the frontend would; a `CommandError` rejects with its JSON. */
  invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    return this.evaluate(
      ({ command, args }) =>
        (
          window as unknown as { __TAURI_INTERNALS__: { invoke: (c: string, a: unknown) => Promise<unknown> } }
        ).__TAURI_INTERNALS__.invoke(command, args),
      { command, args },
    ) as Promise<T>;
  }

  /** Polls `fn` in the page until it returns a truthy value, and returns that value. */
  async waitForFunction<R, A = undefined>(
    fn: string | ((arg: A) => R | Promise<R>),
    arg?: A,
    options: { timeout?: number; interval?: number } = {},
  ): Promise<Awaited<R>> {
    const timeout = options.timeout ?? this.defaultTimeout;
    let deadline = Date.now() + timeout;
    for (;;) {
      try {
        const value = await this.evaluate(fn, arg, { timeout: Math.max(1, deadline - Date.now()) });
        if (value) return value;
      } catch (error) {
        if (!isPageTransition(error)) throw error;
      }
      if (Date.now() >= deadline) {
        const error = new UnderstudyError("timeout", `waitForFunction timed out after ${timeout} ms`);
        if ((await onFailure(error, this)) === "fail") throw error;
        deadline = Date.now() + timeout;
      }
      await Bun.sleep(options.interval ?? 16);
    }
  }

  /** An ARIA snapshot with `[ref=…]` handles, usable as `ref=e12` selectors until the next snapshot. */
  snapshot(options: { selector?: string | Selector; timeout?: number; maxLines?: number } = {}): Promise<string> {
    const selector = typeof options.selector === "string" ? parseSelector(options.selector) : options.selector;
    return this.run<string>({
      op: "snapshot",
      selector,
      timeout: options.timeout ?? this.defaultTimeout,
      maxLines: options.maxLines,
    });
  }

  /** Captures the window's webview at device resolution, or a device's screen. */
  async screenshot(options: { path?: string; format?: "png" | "jpeg" } = {}): Promise<Uint8Array> {
    const format = options.format ?? (options.path?.match(/\.jpe?g$/i) ? "jpeg" : "png");
    const bytes = this.#options.screenshot
      ? await this.#options.screenshot(format)
      : await this.endpoint.screenshot({ format });
    if (options.path) await Bun.write(options.path, bytes);
    return bytes;
  }

  viewport(): Promise<WindowGeometry> {
    return this.endpoint.window();
  }

  /** Resizes the window so the page gets this viewport in CSS pixels. */
  setViewport(size: { width: number; height: number }): Promise<WindowGeometry> {
    return this.endpoint.window({ size });
  }

  /** Reloads the page and waits until the app is ready again. */
  async reload(): Promise<void> {
    await this.evaluate("(setTimeout(() => location.reload(), 0), null)");
    await Bun.sleep(50);
    await this.waitUntilReady();
  }

  /** Waits for a loaded document, then for the app's own ready check. */
  async waitUntilReady(timeout = 60_000): Promise<void> {
    const deadline = Date.now() + timeout;
    await this.waitForFunction(() => document.readyState === "complete", undefined, { timeout, interval: 25 });
    await this.#options.ready?.(this, Math.max(1, deadline - Date.now()));
  }

  /**
   * Runs `action` and answers what it cost: the time until its effect was on
   * screen, late frames, how fast each input was answered, the Tauri commands
   * it called, and the CPU time and memory of the app's processes.
   */
  measure<A>(action: () => unknown, options?: MeasureOptions<A>): Promise<Measurement> {
    return measure(this, action, options);
  }

  /** The app's processes, the webview's included, with the memory and CPU time each uses (desktop). */
  processes(): Promise<AppProcess[]> {
    return this.endpoint.processes();
  }

  /** The memory the app holds now, in bytes, per kind of process. */
  async memory(): Promise<MemoryUse> {
    return memoryOf(await this.processes());
  }

  /** The CPU time the app uses while `during` runs, or in that many milliseconds. */
  cpu(during: number | (() => unknown)): Promise<CpuUse> {
    return cpu(this, during);
  }

  /** Quits the app; an isolated instance is also awaited and its profile removed. */
  async close(): Promise<void> {
    if (this.#options.close) await this.#options.close();
    else await this.endpoint.quit();
  }

  /**
   * Runs a driver operation in the page, installing the runtime first when
   * needed. `fn` travels as source beside it, for operations that call one.
   */
  async run<T>(operation: Operation, fn?: (...args: never[]) => unknown): Promise<T> {
    // The stack of what fails later starts here, in an await: it no longer knows who called.
    const called = new Error();
    for (;;) {
      try {
        return await this.#attempt<T>(operation, fn);
      } catch (error) {
        if (error instanceof UnderstudyError) error.calledFrom(called);
        // Only a run that holds its failures asks for another try.
        if ((await onFailure(error, this)) === "fail") throw error;
      }
    }
  }

  async #attempt<T>(operation: Operation, fn?: (...args: never[]) => unknown): Promise<T> {
    const script = await pageScript();
    const payload = fn ? `${JSON.stringify(operation)}, (${fn.toString()})` : JSON.stringify(operation);
    const runtime = `window.${RUNTIME_GLOBAL}`;
    const call = `${runtime}?.version === ${JSON.stringify(script.version)} ? ${runtime}.run(${payload}) : { missing: true }`;
    const install = `(() => { ${script.source}; return ${runtime}.run(${payload}); })()`;
    const timeout = "timeout" in operation ? operation.timeout : this.defaultTimeout;
    const deadline = Date.now() + timeout + TRANSPORT_MARGIN_MS;
    for (;;) {
      const timeoutMs = Math.max(1, deadline - Date.now());
      try {
        let result = (await this.endpoint.evaluate(call, { timeoutMs })) as Outcome<T> | { missing: true };
        if ("missing" in result) result = (await this.endpoint.evaluate(install, { timeoutMs })) as Outcome<T>;
        if (result.ok) return result.value;
        throw new UnderstudyError(result.code, result.message);
      } catch (error) {
        if (RETRYABLE.has(operation.op) && isPageTransition(error) && Date.now() < deadline - TRANSPORT_MARGIN_MS) {
          await Bun.sleep(25);
          continue;
        }
        throw error;
      }
    }
  }
}

/** Captures a device's screen, as the app of a session it runs on can not. */
async function screenOf(device: DeviceScreen, format: "png" | "jpeg"): Promise<Uint8Array> {
  if (device.kind === "ios") return (await import("./devices/ios")).captureSimulator(device.udid, format);
  return (await import("./devices/android")).captureEmulator(device.sdk, device.serial, format);
}

/** The page was replaced or is still loading; a read may simply run again. */
function isPageTransition(error: unknown): boolean {
  return (
    error instanceof UnderstudyError &&
    (error.code === "understudy/navigated" || error.code === "understudy/unavailable")
  );
}

export class Keyboard {
  constructor(readonly app: App) {}

  /** Presses a key or chord (`Enter`, `ArrowRight`, `ControlOrMeta+K`) on the focused element. */
  async press(key: string): Promise<void> {
    await this.app.run({ op: "keyboard", action: { type: "press", key } });
  }

  /** Types text into the focused element, one key at a time. */
  async type(text: string): Promise<void> {
    await this.app.run({ op: "keyboard", action: { type: "type", text } });
  }
}
