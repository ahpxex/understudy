/**
 * `understudy test --hold`: a failing step stops where it is, with the app, the
 * servers of its test and the state it built up, so that someone can look
 * around, try the rest by hand and let the step run again. The test process
 * waits for a file in the scene's directory, which `understudy release` writes.
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { App } from "./app";
import type { Scene } from "./scenes";
import { isAlive } from "./session";

/** How long a failure is held at most, in milliseconds; unset in runs that do not hold. */
export const HOLD_ENV = "UNDERSTUDY_HOLD_MS";
export const DEFAULT_HOLD_MINUTES = 30;

/** `retry`: run the failed step again and go on with the test if it passes. */
export type Verdict = "fail" | "retry";

const HELD_FILE = "held.json";
/** A session of the app for `--session`; the app's own may be out of reach, inside a device. */
const SESSION_FILE = "session.json";
const RELEASE_FILE = "release.json";
const POLL_MS = 150;

export interface Held {
  /** The scene's directory. */
  dir: string;
  /** The process that runs the test. */
  pid: number;
  /** The session file of the app, for `--session`. */
  session: string;
  file: string;
  test?: string;
  error: string;
  /** When it goes on by itself, ISO 8601. */
  until: string;
}

export const holdLimit = (): number => Number(process.env[HOLD_ENV] ?? 0) || 0;

/** Waits with `app` as it is until it is released, its time is up, or the app is gone. */
export async function hold(dir: string, scene: Scene, app: App): Promise<Verdict> {
  const deadline = Date.now() + holdLimit();
  const files = [HELD_FILE, SESSION_FILE, RELEASE_FILE].map((name) => join(dir, name));
  const [heldFile, session, releaseFile] = files as [string, string, string];
  const held: Held = {
    dir,
    pid: process.pid,
    session,
    file: scene.file,
    test: scene.test,
    error: scene.error,
    until: new Date(deadline).toISOString(),
  };
  // It holds the endpoint's token.
  writeFileSync(session, JSON.stringify(app.session), { mode: 0o600 });
  writeFileSync(heldFile, `${JSON.stringify(held, null, 2)}\n`);
  let silent = 0;
  try {
    while (Date.now() < deadline) {
      if (existsSync(releaseFile))
        return (JSON.parse(readFileSync(releaseFile, "utf8")) as { verdict: Verdict }).verdict;
      await Bun.sleep(POLL_MS);
      // Quit by hand, crashed, or a device that went away.
      const answers = await app.endpoint.info().then(
        () => true,
        () => false,
      );
      silent = answers ? 0 : silent + 1;
      if (silent * POLL_MS > 3_000) return "fail";
    }
    return "fail";
  } finally {
    for (const file of files) rmSync(file, { force: true });
  }
}

/** The failures held in `scenes`, by tests that still run. */
export function heldIn(scenes: string): Held[] {
  if (!existsSync(scenes)) return [];
  return readdirSync(scenes).flatMap((name) => {
    try {
      const held = JSON.parse(readFileSync(join(scenes, name, HELD_FILE), "utf8")) as Held;
      return isAlive(held) ? [held] : [];
    } catch {
      // Not held, or released while we looked.
      return [];
    }
  });
}

/** Lets a held test go on. */
export function release(held: Held, verdict: Verdict): void {
  const file = join(held.dir, RELEASE_FILE);
  // Renaming would be needed were it read halfway; it is one short write into a new file.
  writeFileSync(file, JSON.stringify({ verdict }));
}

export function describeHeld({ dir, file, test, error, until }: Held): string {
  const minutes = Math.max(0, Math.round((Date.parse(until) - Date.now()) / 60_000));
  return [
    `Held: ${file}${test ? ` > ${test}` : ""} (${basename(dir)}, for ${minutes} min)`,
    ...error.split("\n").map((line) => `  ${line}`),
    `  ${dir}`,
  ].join("\n");
}
