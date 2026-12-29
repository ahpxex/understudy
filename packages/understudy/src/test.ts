/**
 * bun:test's `test`, for tests that drive an app: the same function with the
 * same variants (`test.each`, `test.if`, `test.skip`, …), which also knows which
 * test runs and how it ends. A failure of any kind gets a scene with the test's
 * name (scenes.ts), and a test that passes leaves none behind.
 */
import { test as bunTest } from "bun:test";
import { holdLimit } from "./hold";
import { currentTest, dropScene, onFailure, type Scene, scenesDir, takeScene, type TestRun } from "./scenes";

/** The time a test gets when it names none, as the runner told bun:test. */
export const TEST_TIMEOUT_ENV = "UNDERSTUDY_TEST_TIMEOUT";
/** A picture of a test that runs out of time is taken this long before, while its app is still there. */
const BEFORE_TIMEOUT_MS = 2_000;

type Body = (...args: unknown[]) => unknown;
type Limits = number | { timeout?: number } | undefined;

const timeoutOf = (limits: Limits): number | undefined => (typeof limits === "number" ? limits : limits?.timeout);

/** Errors `error` was made from, itself first. */
function causes(error: unknown): unknown[] {
  const all: unknown[] = [];
  for (let at = error; at !== undefined && !all.includes(at); at = at instanceof Error ? at.cause : undefined) {
    all.push(at);
  }
  return all;
}

function tell(run: TestRun, scenes: Scene[]): void {
  for (const { name } of scenes) console.error(`Scene of "${run.name}": ${scenesDir()}/${name}`);
}

async function watched(name: string, timeout: number, body: () => unknown): Promise<void> {
  const run: TestRun = { name, scenes: [], closed: [] };
  let outOfTime: Scene | undefined;
  const nearEnd =
    timeout > 2 * BEFORE_TIMEOUT_MS
      ? setTimeout(() => {
          void currentTest
            .run(run, () => takeScene(new Error(`The test had run for nearly all of its ${timeout} ms`)))
            .then((scene) => {
              outOfTime = scene;
            })
            .catch((error: unknown) => console.warn(`No scene of "${name}" before its time was up:`, error));
        }, timeout - BEFORE_TIMEOUT_MS)
      : undefined;
  // bun:test goes on without a test that is out of time and never says so to its function.
  const atEnd = setTimeout(() => outOfTime && tell(run, [outOfTime]), timeout);
  nearEnd?.unref();
  atEnd.unref();
  const started = Date.now();
  try {
    await currentTest.run(run, async () => {
      try {
        await body();
      } catch (error) {
        // Its app was closed under it; the scene from before says more.
        if (Date.now() - started >= timeout) throw error;
        const chain = causes(error);
        const known = () => run.scenes.filter((entry) => chain.includes(entry.error));
        if (known().length === 0) await onFailure(error);
        // Where cleanup failed after the test had, the failure before it is the one to see.
        const kept = new Set([...known(), ...run.scenes.slice(-2)].map((entry) => entry.scene));
        for (const { scene } of run.scenes) if (!kept.has(scene)) dropScene(scene);
        tell(run, [...kept]);
        throw error;
      }
    });
    for (const { scene } of run.scenes) dropScene(scene);
  } finally {
    clearTimeout(nearEnd);
    clearTimeout(atEnd);
  }
}

/** `%s` and the like in the name of `test.each`, filled in as far as a name on disk needs it. */
function named(name: string, row: unknown[]): string {
  let next = 0;
  return name
    .replace(/%[sdifjop]/g, () => (next < row.length ? printed(row[next++]) : "%"))
    .replace(/\$(\w+)/g, (whole, key: string) => {
      const [first] = row;
      return first && typeof first === "object" && key in first
        ? printed((first as Record<string, unknown>)[key])
        : whole;
    });
}

const printed = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));

/** `limits` with the time a held failure may take on top. */
function extended(limits: Limits): Limits {
  const timeout = timeoutOf(limits);
  if (timeout === undefined || holdLimit() === 0) return limits;
  return typeof limits === "number" ? timeout + holdLimit() : { ...limits, timeout: timeout + holdLimit() };
}

function wrapBody(name: string, body: Body, limits: Limits): Body {
  const timeout = timeoutOf(extended(limits)) ?? Number(process.env[TEST_TIMEOUT_ENV] ?? 5_000);
  const wrapped = (...args: unknown[]) => watched(named(name, args), timeout, () => body(...args));
  // bun:test hands a function that takes one argument more than its row a `done` to call: it stays bun:test's.
  Object.defineProperty(wrapped, "length", { value: body.length });
  return wrapped;
}

/** Whether `args` declare a test: a name and its function, in the order bun:test takes them. */
function declares(args: unknown[]): args is [string, Body, Limits] {
  return typeof args[0] === "string" && typeof args[1] === "function";
}

function wrap<T extends object>(original: T): T {
  return new Proxy(original, {
    apply(target, _self, args: unknown[]) {
      const call = target as unknown as (...args: unknown[]) => unknown;
      if (declares(args)) {
        const [name, body, limits] = args;
        return call(name, wrapBody(name, body, limits), extended(limits));
      }
      // `test.if(…)`, `test.each(…)` answer the function that declares the test.
      const made = call(...args);
      return typeof made === "function" ? wrap(made) : made;
    },
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return wrap(
        key === "each" || key === "if" || key === "skipIf" || key === "todoIf" || key === "failingIf"
          ? (value.bind(target) as object)
          : value,
      );
    },
  });
}

/** Declares a test, as bun:test's `test` does, whose failures leave a scene of the app behind. */
export const test: typeof bunTest = scenesDir() ? wrap(bunTest) : bunTest;
