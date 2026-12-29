/**
 * Retrying assertions on locators, evaluated in the page until they hold or
 * time out: `await expect(app.getByRole("button", { name: "Import" })).toBeVisible()`,
 * and on blocks of other checks: `await expect(async () => { … }).toPass()`.
 * On an app they check what it logs and whether it keeps its memory:
 * `await expect(app).toHoldMemory(async () => { … }, { perRound: 2_000_000 })`.
 * This is separate from bun:test's `expect`, which checks plain values once.
 */
import { App } from "./app";
import type { Locator } from "./locator";
import { lineMatches, type LogMatch, type LogQuery } from "./logs";
import { type MemoryTrend, type MemoryTrendOptions, megabytes, memoryTrend } from "./performance";
import type { Assertion } from "./protocol";
import { onFailure, withoutScenes } from "./scenes";
import { toMatcher } from "./selector";

export interface AssertionOptions {
  timeout?: number;
}

export class LocatorAssertions {
  constructor(
    readonly locator: Locator,
    readonly negated: boolean,
    readonly timeout?: number,
  ) {}

  /** The same assertions, negated. */
  get not(): LocatorAssertions {
    return new LocatorAssertions(this.locator, !this.negated, this.timeout);
  }

  async #assert(assertion: Assertion, options?: AssertionOptions, not = this.negated): Promise<void> {
    await this.locator.app.run({
      op: "expect",
      selector: this.locator.selector,
      assertion,
      not,
      timeout: options?.timeout ?? this.timeout ?? this.locator.app.defaultTimeout,
    });
  }

  toBeVisible(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "visible" }, options);
  }

  /** Not visible, or not in the page at all. */
  toBeHidden(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "hidden" }, options);
  }

  toBeAttached(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "attached" }, options);
  }

  toBeEnabled(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "enabled" }, options);
  }

  toBeDisabled(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "enabled" }, options, !this.negated);
  }

  toBeChecked(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "checked" }, options);
  }

  toBeFocused(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "focused" }, options);
  }

  toBeEditable(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "editable" }, options);
  }

  /** Partly on screen: not clipped away by scrolling containers, frames or the window. */
  toBeInViewport(options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "inViewport" }, options);
  }

  toHaveCount(expected: number, options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "count", expected }, options);
  }

  /** The whole rendered text, whitespace-normalized; a string must match exactly. */
  toHaveText(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "text", expected: toMatcher(expected), contains: false }, options);
  }

  /** A case-sensitive substring of the rendered text, or a regex match. */
  toContainText(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "text", expected: toMatcher(expected), contains: true }, options);
  }

  toHaveValue(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
    return this.#assert({ type: "value", expected: toMatcher(expected) }, options);
  }

  /** With `expected` omitted, only that the attribute is present. */
  toHaveAttribute(name: string, expected?: string | RegExp, options?: AssertionOptions): Promise<void> {
    return this.#assert(
      { type: "attribute", name, expected: expected === undefined ? { source: "", flags: "" } : toMatcher(expected) },
      options,
    );
  }
}

/** Default limit of `toPass`, as of locator assertions. */
const DEFAULT_PASS_TIMEOUT = 10_000;
/** Pauses between `toPass` attempts; the last one repeats. */
const PASS_INTERVALS = [50, 100, 250, 500, 1_000];

export class BlockAssertions {
  constructor(
    readonly block: () => unknown,
    readonly timeout?: number,
  ) {}

  /**
   * Runs the block until it completes without throwing, for checks that read
   * values (a computed style, an invoked command's result) rather than
   * elements. Rejects with the last failure once the timeout passes.
   */
  async toPass(options: AssertionOptions & { intervals?: number[] } = {}): Promise<void> {
    const timeout = options.timeout ?? this.timeout ?? DEFAULT_PASS_TIMEOUT;
    const intervals = options.intervals ?? PASS_INTERVALS;
    let deadline = Date.now() + timeout;
    for (let attempt = 0; ; attempt++) {
      try {
        await withoutScenes(this.block);
        return;
      } catch (error) {
        const pause = intervals[Math.min(attempt, intervals.length - 1)];
        if (Date.now() + pause > deadline) {
          const failure = new Error(`toPass: still failing after ${timeout} ms`, { cause: error });
          if ((await onFailure(failure)) === "fail") throw failure;
          deadline = Date.now() + timeout;
        }
        await Bun.sleep(pause);
      }
    }
  }
}

export interface HoldMemoryOptions extends MemoryTrendOptions {
  /** Bytes the app may keep per round once warmed up. */
  perRound: number;
  /** Bytes the app may hold at any reading. */
  peak?: number;
}

export interface LoggedErrorOptions extends Pick<LogQuery, "since" | "source" | "level"> {
  /** Lines that are expected. */
  except?: LogMatch[];
}

export class AppAssertions {
  constructor(
    readonly app: App,
    readonly timeout?: number,
  ) {}

  /** Waits until the app has logged a matching line. */
  async toHaveLogged(match: LogMatch, options: Omit<LogQuery, "match"> & AssertionOptions = {}): Promise<void> {
    await this.app.logs.waitFor(match, { ...options, timeout: options.timeout ?? this.timeout });
  }

  /** The app has logged no errors so far, or nothing from another `level` up. */
  async toHaveLoggedNoErrors({ except = [], ...query }: LoggedErrorOptions = {}): Promise<void> {
    const entries = await this.app.logs.read({ level: "error", ...query });
    const found = entries.filter((entry) => !except.some((match) => lineMatches(entry, match)));
    if (found.length === 0) return;
    const listed = found.slice(0, 20).map((entry) => `  [${entry.source}] ${entry.text}`);
    const more = found.length > listed.length ? `\n  … and ${found.length - listed.length} more` : "";
    throw new Error(`The app logged ${found.length} error(s):\n${listed.join("\n")}${more}`);
  }

  /**
   * Repeats a step and checks that the app does not keep more memory with
   * every round. Resolves to the readings.
   */
  async toHoldMemory(step: (round: number) => unknown, options: HoldMemoryOptions): Promise<MemoryTrend> {
    const trend = await memoryTrend(this.app, step, options);
    const { perRound, peak } = options;
    const problems: string[] = [];
    if (trend.growth > perRound) {
      problems.push(`it keeps ${megabytes(trend.growth)} more per round; at most ${megabytes(perRound)} is allowed`);
    }
    if (peak !== undefined && trend.peak > peak) {
      problems.push(`it held ${megabytes(trend.peak)}; at most ${megabytes(peak)} is allowed`);
    }
    if (problems.length === 0) return trend;
    const readings = trend.samples.map(
      ({ total, app, page, gpu }, round) =>
        `  ${round === 0 ? "before" : `round ${round}`}: ${megabytes(total)} (app ${megabytes(app)}, page ${megabytes(page)}, gpu ${megabytes(gpu)})`,
    );
    throw new Error(`The app does not hold its memory: ${problems.join(", and ")}\n${readings.join("\n")}`);
  }
}

export function expect(locator: Locator, options?: AssertionOptions): LocatorAssertions;
export function expect(app: App, options?: AssertionOptions): AppAssertions;
export function expect(block: () => unknown, options?: AssertionOptions): BlockAssertions;
export function expect(
  subject: Locator | App | (() => unknown),
  options: AssertionOptions = {},
): LocatorAssertions | AppAssertions | BlockAssertions {
  if (subject instanceof App) return new AppAssertions(subject, options.timeout);
  if (typeof subject === "function") return new BlockAssertions(subject, options.timeout);
  return new LocatorAssertions(subject, false, options.timeout);
}
