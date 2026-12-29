/** HTTP client of the Understudy endpoint (crates/tauri-plugin-understudy). */
import type { LogsAnswer } from "./logs";
import type { AppProcess } from "./performance";
import type { SessionInfo } from "./session";

export class UnderstudyError extends Error {
  constructor(
    /** `understudy/*` from the endpoint, or a driver code such as `timeout` or `strict`. */
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UnderstudyError";
  }

  /** Adds where outside this package the failed step was asked for, from an error made at that moment. */
  calledFrom({ stack = "" }: Error): void {
    const outside = stack
      .split("\n")
      .filter((line) => /^\s*at /.test(line) && /[/\\][^/\\]+:\d+:\d+\)?$/.test(line))
      .filter((line) => !line.includes(import.meta.dir) && !line.includes("node:"))
      .slice(0, 3);
    if (outside.length > 0) this.message += `\n${outside.map((line) => `  ${line.trim()}`).join("\n")}`;
  }
}

export interface WindowGeometry {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  visible: boolean;
  focused: boolean;
}

export class Endpoint {
  readonly #base: string;
  readonly #headers: Record<string, string>;
  /** Why this endpoint no longer leads to the app, once its instance ended. */
  #retired: string | undefined;

  constructor(readonly session: SessionInfo) {
    this.#base = `http://127.0.0.1:${session.port}`;
    this.#headers = { authorization: `Bearer ${session.token}`, "content-type": "application/json" };
  }

  /** Makes later requests fail with `reason` instead of a connection error. */
  retire(reason: string): void {
    this.#retired = reason;
  }

  async #request(path: string, body?: unknown): Promise<Response> {
    if (this.#retired !== undefined) throw new UnderstudyError("understudy/retired", this.#retired);
    let response: Response;
    try {
      response = await fetch(this.#base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: this.#headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new UnderstudyError(
        "understudy/disconnected",
        `The app (pid ${this.session.pid}) is not answering on port ${this.session.port}: ${String(error)}`,
      );
    }
    if (!response.ok) {
      // A failure without a JSON body still reports its status below.
      const payload = (await response.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
      const code = payload?.error?.code ?? "understudy/http";
      const message = payload?.error?.message ?? `HTTP ${response.status} from ${path}`;
      throw new UnderstudyError(
        code,
        code === "understudy/not-found"
          ? `${message} in tauri-plugin-understudy ${this.session.plugin ?? "(an older release)"}; use the release of this driver`
          : message,
      );
    }
    return response;
  }

  async evaluate(expression: string, options: { timeoutMs?: number; window?: string } = {}): Promise<unknown> {
    const response = await this.#request("/v1/eval", { expression, ...options });
    return ((await response.json()) as { value: unknown }).value;
  }

  async screenshot(options: { format?: "png" | "jpeg"; window?: string } = {}): Promise<Uint8Array> {
    const response = await this.#request("/v1/screenshot", options);
    return new Uint8Array(await response.arrayBuffer());
  }

  async window(options: { window?: string; size?: { width: number; height: number } } = {}): Promise<WindowGeometry> {
    const response = await this.#request("/v1/window", options);
    return (await response.json()) as WindowGeometry;
  }

  async info(): Promise<{ identifier: string; pid: number; isolated: boolean; windows: string[] }> {
    const response = await this.#request("/v1/session");
    return (await response.json()) as { identifier: string; pid: number; isolated: boolean; windows: string[] };
  }

  /** The app's processes with the memory and CPU time each uses. */
  async processes(): Promise<AppProcess[]> {
    const response = await this.#request("/v1/processes");
    return ((await response.json()) as { processes: AppProcess[] }).processes;
  }

  /** What the app logged since a position of its console and byte offsets of its log files. */
  async logs(after: { console: number; files: Record<string, number> }): Promise<LogsAnswer> {
    const response = await this.#request("/v1/logs", after);
    return (await response.json()) as LogsAnswer;
  }

  async quit(): Promise<void> {
    await this.#request("/v1/quit", {});
  }

  /** Requests the app made of its stand-ins, oldest first, and answers queued per kind. */
  async standIns(): Promise<StandInsState> {
    const response = await this.#request("/v1/stand-ins");
    return (await response.json()) as StandInsState;
  }

  async queueStandIn(kind: string, answer: unknown): Promise<void> {
    await this.#request("/v1/stand-ins/queue", { kind, answer: answer ?? null });
  }

  async respondToStandIn(id: number, answer: unknown): Promise<void> {
    await this.#request("/v1/stand-ins/respond", { id, answer: answer ?? null });
  }

  async resetStandIns(): Promise<void> {
    await this.#request("/v1/stand-ins/reset", {});
  }
}

/** A request the app made of a stand-in (see `StandIns`). */
export interface RecordedStandIn {
  id: number;
  kind: string;
  request: unknown;
  /** `unanswered`: no answer came in time, or a reset dropped it. */
  status: "pending" | "answered" | "unanswered";
  answer: unknown;
}

export interface StandInsState {
  requests: RecordedStandIn[];
  /** Answers still queued, per kind. */
  queued: Record<string, number>;
}
