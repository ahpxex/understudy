/**
 * The app's log: the files it writes (`tauri-plugin-log`), what its process
 * prints, and its pages' console with the errors no one caught. `read`
 * answers what is there, `mark` and `since` pick out what an action caused,
 * and `waitFor` waits for a line.
 */
import type { App } from "./app";
import { UnderstudyError } from "./endpoint";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";

export interface LogEntry {
  /**
   * `file`: the app's log files; `output`: its stdout and stderr, for an
   * instance `launch` started; `console`: a page's console, for an isolated
   * instance.
   */
  source: "file" | "output" | "console";
  /** The line, without terminal colors. */
  text: string;
  /** As far as the line names one in a common format; always known for the console. */
  level?: LogLevel;
  /** When a page logged it, in milliseconds since the epoch (console only). */
  time?: number;
  /** The log file, or the label of the window whose page logged it. */
  origin?: string;
}

/** A point in the app's log, from `mark`. */
export interface LogMark {
  readonly console: number;
  readonly files: Readonly<Record<string, number>>;
  readonly output: number;
  /** The last lines of the files that stdout had not repeated yet. */
  readonly unechoed: readonly string[];
}

/** Part of the line, a pattern, or a check of the entry. */
export type LogMatch = string | RegExp | ((entry: LogEntry) => boolean);

export interface LogQuery {
  /** Only what was logged after this point. */
  since?: LogMark;
  /** This level or a more serious one. Lines without a recognized level never match. */
  level?: LogLevel;
  match?: LogMatch;
  source?: LogEntry["source"] | LogEntry["source"][];
}

/** The answer of `POST /v1/logs`. */
export interface LogsAnswer {
  console: { seq: number; window: string; time: number; level: string; text: string }[];
  position: number;
  files: { name: string; text: string; offset: number; more: boolean }[];
}

const LEVELS: LogLevel[] = ["trace", "debug", "info", "warn", "error"];
const POLL_MS = 50;

/** SGR sequences, which loggers print even where no terminal reads them. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape character starts them.
const COLORS = /\u001b\[[0-9;]*m/g;
/** `[INFO]`, ` WARN ` or `ERROR:` near the start of a line, as log, env_logger, tracing and the like write it. */
const LEVEL = /(?:^|[\s[|])(TRACE|DEBUG|INFO|WARN|WARNING|ERROR)(?=[\s\]:|])/;
const LEVEL_WITHIN = 120;

export function levelOf(line: string): LogLevel | undefined {
  // The standard library's panic message names no level.
  if (/^thread '.*' (\(\d+\) )?panicked at /.test(line)) return "error";
  const found = LEVEL.exec(line.slice(0, LEVEL_WITHIN))?.[1].toLowerCase();
  if (found === "warning") return "warn";
  return found as LogLevel | undefined;
}

function entriesOf(source: "file" | "output", text: string, origin?: string): LogEntry[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\r$/, "").replace(COLORS, ""))
    .filter((line) => line !== "")
    .map((line) => ({ source, text: line, level: levelOf(line), origin }));
}

/** File lines a reading may leave behind, waiting for their copy on stdout. */
const MAX_UNECHOED = 50;

/**
 * An app that logs to a file and to stdout says everything twice; the file's
 * copy stays. The two are not read at the same instant, so the last lines of
 * the file (`unechoed`) may still have to appear on stdout next time.
 */
export function withoutEchoes(
  files: LogEntry[],
  output: LogEntry[],
  unechoed: readonly string[] = [],
): { output: LogEntry[]; unechoed: string[] } {
  const written = [...unechoed, ...files.map((entry) => entry.text)];
  const places = new Map<string, number[]>();
  written.forEach((text, index) => {
    const known = places.get(text);
    if (known) known.push(index);
    else places.set(text, [index]);
  });
  let last = -1;
  const own = output.filter(({ text }) => {
    const index = places.get(text)?.shift();
    if (index === undefined) return true;
    last = Math.max(last, index);
    return false;
  });
  return { output: own, unechoed: written.slice(last + 1).slice(-MAX_UNECHOED) };
}

function matches(entry: LogEntry, { level, match, source }: LogQuery): boolean {
  if (source !== undefined && ![source].flat().includes(entry.source)) return false;
  if (level !== undefined && (!entry.level || LEVELS.indexOf(entry.level) < LEVELS.indexOf(level))) return false;
  return match === undefined || lineMatches(entry, match);
}

export function lineMatches(entry: LogEntry, match: LogMatch): boolean {
  if (typeof match === "string") return entry.text.includes(match);
  if (typeof match === "function") return match(entry);
  // A global or sticky pattern would remember where it stopped.
  return new RegExp(match.source, match.flags.replace(/[gy]/g, "")).test(entry.text);
}

export class Logs {
  constructor(
    readonly app: App,
    /** The file that holds the process's stdout and stderr, if this driver started it. */
    readonly outputFile?: string,
  ) {}

  async #collect(since?: LogMark): Promise<{ entries: LogEntry[]; mark: LogMark }> {
    let output = since?.output ?? 0;
    let printed: LogEntry[] = [];
    if (this.outputFile) {
      const bytes = new Uint8Array(await Bun.file(this.outputFile).slice(output).arrayBuffer());
      // Up to the last whole line: the app may be printing the next one.
      const end = bytes.lastIndexOf(0x0a) + 1;
      output += end;
      printed = entriesOf("output", new TextDecoder().decode(bytes.subarray(0, end)));
    }
    const files: Record<string, number> = { ...since?.files };
    const fromFiles: LogEntry[] = [];
    const fromConsole: LogEntry[] = [];
    let position = since?.console ?? 0;
    for (let more = true; more; ) {
      const answer = await this.app.endpoint.logs({ console: position, files });
      position = answer.position;
      for (const { text, window, time, level } of answer.console) {
        fromConsole.push({ source: "console", text, level: level as LogLevel, time, origin: window });
      }
      more = false;
      for (const file of answer.files) {
        files[file.name] = file.offset;
        fromFiles.push(...entriesOf("file", file.text, file.name));
        more ||= file.more;
      }
    }
    const own = withoutEchoes(fromFiles, printed, since?.unechoed);
    return {
      entries: [...own.output, ...fromFiles, ...fromConsole],
      mark: { console: position, files, output, unechoed: own.unechoed },
    };
  }

  /** What the app logged, each source in its own order: what it printed, its files, then its pages. */
  async read(query: LogQuery = {}): Promise<LogEntry[]> {
    const { entries } = await this.#collect(query.since);
    return entries.filter((entry) => matches(entry, query));
  }

  /** The point the log is at now, to read on from. */
  async mark(): Promise<LogMark> {
    return (await this.#collect()).mark;
  }

  /** Waits for a matching line, already there or yet to come, and resolves to it. */
  async waitFor(match: LogMatch, options: Omit<LogQuery, "match"> & { timeout?: number } = {}): Promise<LogEntry> {
    const timeout = options.timeout ?? this.app.defaultTimeout;
    const deadline = Date.now() + timeout;
    let since = options.since;
    for (;;) {
      const { entries, mark } = await this.#collect(since);
      const found = entries.find((entry) => matches(entry, { ...options, match }));
      if (found) return found;
      if (Date.now() >= deadline) {
        const wanted = typeof match === "function" ? "a line that passes the check" : String(match);
        throw new UnderstudyError("timeout", `The app did not log ${wanted} within ${timeout} ms`);
      }
      since = mark;
      await Bun.sleep(POLL_MS);
    }
  }

  /** Calls `on` with every matching line as it comes, until `signal` aborts. */
  async follow(on: (entry: LogEntry) => void, query: LogQuery & { signal: AbortSignal }): Promise<void> {
    let since = query.since;
    while (!query.signal.aborted) {
      const { entries, mark } = await this.#collect(since);
      for (const entry of entries) if (matches(entry, query)) on(entry);
      since = mark;
      await Bun.sleep(POLL_MS * 4);
    }
  }
}
