/**
 * What the app looked like when a test failed: a picture of its window, its
 * page as an ARIA tree and the end of its log, kept per failure in a directory
 * of its own. `understudy test` names the directory (`SCENES_ENV`) and lists
 * the scenes in an `index.html` when the run is over; without it nothing here
 * does anything.
 *
 * An action or an assertion that fails is caught in the act, before the test's
 * own cleanup. What else fails a test (bun:test's `expect`, an exception, the
 * test's time running out) is known to the `test` of this package (test.ts),
 * which also names the scenes and drops those of a test that went on and passed.
 *
 * With `HOLD_ENV` the app stays as it was at the failure, and the test with it,
 * until `understudy release` (hold.ts).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { App } from "./app";
import { hold, holdLimit, type Verdict } from "./hold";

/** The directory scenes are kept in; unset where nobody asked for them. */
export const SCENES_ENV = "UNDERSTUDY_SCENES";
/** A scene's description, beside its pictures. */
export const SCENE_FILE = "scene.json";

/** One app in a scene. Each part names a file of the scene, or is absent when the app did not answer. */
export interface SceneApp {
  pid: number;
  screen?: string;
  /** The page as an ARIA tree, as `app.snapshot()` gives it. */
  page?: string;
  log?: string;
  /** What could not be had, and why. */
  missing: string[];
}

export interface Scene {
  /** The scene's directory, inside `SCENES_ENV`'s. */
  name: string;
  /** The test file's name. */
  file: string;
  /** Unknown for a failure outside a test of this package's `test`: in a hook, or in a test of bun:test's own. */
  test?: string;
  error: string;
  /** ISO 8601. */
  time: string;
  /** The app that failed first, then the others this process had open. */
  apps: SceneApp[];
}

/** A test while it runs. */
export interface TestRun {
  readonly name: string;
  /** Scenes of failures the test met, with the error each was taken for. */
  readonly scenes: { scene: Scene; error: unknown }[];
  /** The last sight of apps the test closed, for a failure that shows only later. */
  readonly closed: Look[];
}

/** The parts of a scene, read from an app and not yet written. */
interface Look {
  pid: number;
  screen?: Uint8Array;
  page?: string;
  log?: string;
  missing: string[];
}

/** The test whose code is running. */
export const currentTest = new AsyncLocalStorage<TestRun>();
/** Set while failures are part of the work: `toPass` tries again, and looking at an app may fail. */
const expectingFailures = new AsyncLocalStorage<boolean>();

/** Apps this process drives, oldest first. */
const open = new Set<App>();
/** The app a repeated check failed on last: where the check fails for good, that is the one it was about. */
let lastTried: App | undefined;
/** Apps in one scene at most; a test drives a few devices, a fault may leave many behind. */
const MOST_APPS = 4;
/** How long an app may take to show a part of itself. A hung one is worth a scene too. */
const LOOK_TIMEOUT_MS = 5_000;
const LOG_LINES = 400;

export const scenesDir = (): string | undefined => process.env[SCENES_ENV] || undefined;

/** Has `app` in the scenes of this process until `leaves`. */
export function enters(app: App): void {
  if (scenesDir()) open.add(app);
}

/**
 * Takes `app` out of the scenes; called before it closes, while it can still
 * be looked at. `unseen` for one that comes back at once, by a restart.
 */
export async function leaves(app: App, { unseen = false } = {}): Promise<void> {
  if (!open.delete(app) || unseen) return;
  // A test that fails on a value has often closed its app by the time it is known to have failed.
  const run = currentTest.getStore();
  if (run) run.closed.push(await lookAt(app));
}

/** Runs `work`, whose failures are no scenes: it tries again, or handles them. */
export function withoutScenes<T>(work: () => T): T {
  return expectingFailures.run(true, work);
}

async function within<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no ${what} within ${LOOK_TIMEOUT_MS} ms`)), LOOK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The log up to now: from the app, or what it printed if it no longer answers. */
async function logOf(app: App): Promise<string> {
  const lines = await app.logs
    .read()
    .then((entries) => entries.map(({ source, text }) => `${source.padEnd(7)} ${text}`))
    .catch(async (error: unknown) => {
      if (!app.logs.outputFile) throw error;
      return (await Bun.file(app.logs.outputFile).text()).split("\n");
    });
  return `${lines.slice(-LOG_LINES).join("\n")}\n`;
}

function lookAt(app: App): Promise<Look> {
  return withoutScenes(async () => {
    const look: Look = { pid: app.session.pid, missing: [] };
    const part = async <K extends "screen" | "page" | "log">(key: K, read: () => Promise<Look[K]>) => {
      try {
        look[key] = await within(key, read());
      } catch (error) {
        look.missing.push(`${key}: ${messageOf(error)}`);
      }
    };
    await Promise.all([
      part("screen", () => app.screenshot({ format: "png" })),
      part("page", () => app.snapshot({ timeout: LOOK_TIMEOUT_MS })),
      part("log", () => logOf(app)),
    ]);
    return look;
  });
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `what` as part of a file name. */
function slug(what: string): string {
  return what
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** A new directory in the scenes', named after the test; several processes make theirs at once. */
function makeSceneDir(root: string, file: string, test: string | undefined): string {
  mkdirSync(root, { recursive: true });
  const base = [slug(file.replace(/\.[^.]*\.?[jt]sx?$/, "")), slug(test ?? "")].filter(Boolean).join("--") || "scene";
  for (let count = 1; ; count++) {
    const name = count === 1 ? base : `${base}-${count}`;
    try {
      mkdirSync(join(root, name));
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Writes down how the open apps look now, `failed` first. */
export async function takeScene(error: unknown, failed?: App): Promise<Scene | undefined> {
  const root = scenesDir();
  if (!root) return undefined;
  const run = currentTest.getStore();
  const apps = [...new Set([...(failed ? [failed] : []), ...open])].slice(0, MOST_APPS);
  const looks = [...(await Promise.all(apps.map(lookAt))), ...(run?.closed ?? []).slice(-MOST_APPS)];
  const file = basename(Bun.main);
  const name = makeSceneDir(root, file, run?.name);
  const scene: Scene = {
    name,
    file,
    test: run?.name,
    error: messageOf(error),
    time: new Date().toISOString(),
    apps: looks.map(({ pid, missing, ...parts }, index) => {
      const app: SceneApp = { pid, missing };
      const prefix = index === 0 ? "" : `${index + 1}-`;
      for (const [part, extension] of [
        ["screen", "png"],
        ["page", "txt"],
        ["log", "txt"],
      ] as const) {
        const content = parts[part];
        if (content === undefined) continue;
        app[part] = `${prefix}${part}.${extension}`;
        writeFileSync(join(root, name, app[part]), content);
      }
      return app;
    }),
  };
  writeFileSync(join(root, name, SCENE_FILE), `${JSON.stringify(scene, null, 2)}\n`);
  run?.scenes.push({ scene, error });
  return scene;
}

export function dropScene(scene: Scene): void {
  const root = scenesDir();
  if (root) rmSync(join(root, scene.name), { recursive: true, force: true });
}

/**
 * Called with what an action or an assertion on `app` failed with, before the
 * test hears of it: takes the scene and, in a run that holds, waits there.
 * Resolves to whether to try the same step again.
 */
export async function onFailure(error: unknown, app?: App): Promise<Verdict> {
  const root = scenesDir();
  if (!root) return "fail";
  if (expectingFailures.getStore()) {
    lastTried = app ?? lastTried;
    return "fail";
  }
  const shown = app ?? (lastTried && open.has(lastTried) ? lastTried : [...open][0]);
  const scene = await takeScene(error, shown);
  if (!scene) return "fail";
  if (holdLimit() > 0 && shown) {
    const verdict = await hold(join(root, scene.name), scene, shown);
    if (verdict === "retry") {
      // The step gets another chance; a scene of its next failure takes this one's place.
      dropScene(scene);
      const scenes = currentTest.getStore()?.scenes;
      scenes?.splice(0, scenes.length, ...scenes.filter((entry) => entry.scene !== scene));
      return "retry";
    }
  } else if (!currentTest.getStore() && error instanceof Error) {
    // Nobody else says where it is.
    error.message += `\nScene: ${join(root, scene.name)}`;
  }
  return "fail";
}
