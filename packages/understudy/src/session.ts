/**
 * Sessions the plugin publishes (crates/tauri-plugin-understudy): where the
 * endpoint listens and its token.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The session and endpoint protocol this driver speaks (the plugin's `SESSION_VERSION`). */
export const PROTOCOL_VERSION = 1;

export interface SessionInfo {
  version: number;
  /** The plugin's crate version; absent from sessions of plugins before 0.1.0 was published. */
  plugin?: string;
  pid: number;
  port: number;
  token: string;
  identifier: string;
  isolated: boolean;
  /** The profile root of an isolated instance. */
  root?: string;
  /** The device the app runs on, in sessions this driver wrote for an app it holds (hold.ts). */
  device?: DeviceScreen;
}

/** Where to capture the screen of an app that is not on this computer. */
export type DeviceScreen = { kind: "ios"; udid: string } | { kind: "android"; sdk: string; serial: string };

/**
 * Where an app started without an explicit session path publishes it: its
 * cache directory, as Tauri's `app_cache_dir` resolves it (`dirs::cache_dir`
 * joined with the identifier), which only the user can write to.
 */
export function defaultSessionPath(identifier: string): string {
  return join(userCacheDir(), identifier, "understudy-session.json");
}

function userCacheDir(): string {
  const env = process.env;
  switch (process.platform) {
    case "darwin":
      return join(homedir(), "Library", "Caches");
    case "win32":
      if (!env.LOCALAPPDATA) throw new Error("LOCALAPPDATA is not set");
      return env.LOCALAPPDATA;
    default:
      // XDG ignores a relative XDG_CACHE_HOME, as `dirs` does.
      return env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : join(homedir(), ".cache");
  }
}

export function readSession(path: string): SessionInfo {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `No Understudy session at ${path}. Start a debug build of the app with the plugin, ` +
          "or launch an isolated instance.",
      );
    }
    throw error;
  }
  return parseSession(text, path);
}

/** Reads a published session's text; `source` names where it came from in errors. */
export function parseSession(text: string, source: string): SessionInfo {
  const session = JSON.parse(text) as SessionInfo;
  if (session.version !== PROTOCOL_VERSION) {
    const plugin = session.plugin ? `tauri-plugin-understudy ${session.plugin}` : "the app's tauri-plugin-understudy";
    throw new Error(
      `${source} was written by ${plugin}, which speaks Understudy protocol ${session.version}; ` +
        `${driverName()} speaks protocol ${PROTOCOL_VERSION}. ` +
        "Use releases of the plugin and the driver that speak the same protocol.",
    );
  }
  if (typeof session.port !== "number" || typeof session.token !== "string") {
    throw new Error(`Malformed Understudy session in ${source}`);
  }
  return session;
}

/** This driver's package and version, as its package.json (shipped with it) names them. */
function driverName(): string {
  const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    name: string;
    version: string;
  };
  return `${name} ${version}`;
}

/** Whether the process that published the session, or left another note of its pid, still runs. */
export function isAlive(session: { pid: number }): boolean {
  try {
    process.kill(session.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
