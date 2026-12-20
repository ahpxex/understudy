/**
 * Stand-ins (crates/tauri-plugin-understudy/src/stand_ins.rs): in an isolated
 * instance, a test answers what the app would ask the operating system, such
 * as which files a file dialog opens. The app asks where it would present the
 * native panel; the answer is the oldest one queued for that kind of request,
 * or else the one a test responds with while the request waits.
 */
import { type RecordedStandIn, UnderstudyError, type Endpoint } from "./endpoint";

export interface DialogFilter {
  /** Absent where the native panel names no filter. */
  name?: string;
  extensions: string[];
}

/** An open dialog: files, or a folder with `directory`. */
export interface OpenDialogRequest {
  title?: string;
  directory?: boolean;
  multiple?: boolean;
  filters?: DialogFilter[];
  defaultPath?: string;
}

export interface SaveDialogRequest {
  title?: string;
  /** The suggested file name or path. */
  defaultPath?: string;
  filters?: DialogFilter[];
}

/** A message, confirmation or question the app shows in a native alert. */
export interface MessageDialogRequest {
  title?: string;
  message: string;
  kind?: "info" | "warning" | "error";
  /** The buttons, e.g. `["Yes", "No"]`; the answer says whether the first was chosen. */
  buttons?: string[];
}

/**
 * The kinds Understudy names, with the request the app describes and the
 * answer a test gives. Apps may use other kinds; their shapes are what the
 * app and its tests agree on.
 */
export interface StandInKinds {
  /** Chosen paths; `null` when the user cancels. */
  "dialog.open": { request: OpenDialogRequest; answer: string[] | null };
  /** The chosen path; `null` when the user cancels. */
  "dialog.save": { request: SaveDialogRequest; answer: string | null };
  /** Whether the user confirmed (the first button, OK or Yes). */
  "dialog.message": { request: MessageDialogRequest; answer: boolean };
}

export type StandInKind = keyof StandInKinds | (string & {});
export type StandInAnswer<K extends StandInKind> = K extends keyof StandInKinds ? StandInKinds[K]["answer"] : unknown;
export type StandInRequestOf<K extends StandInKind> = K extends keyof StandInKinds
  ? StandInKinds[K]["request"]
  : unknown;

/** A request the app made, as the test sees it. */
export interface StandInRequest<K extends StandInKind = StandInKind> {
  id: number;
  kind: K;
  request: StandInRequestOf<K>;
  status: RecordedStandIn["status"];
  /** The answer it got; `null` while it waits. */
  answer: StandInAnswer<K> | null;
}

/** The stand-ins of a connected isolated instance: `app.standIns`. */
export class StandIns {
  /** The newest request `waitForRequest` returned. */
  #seen = -1;

  constructor(
    readonly endpoint: Endpoint,
    /** Timeout of `waitForRequest` when none is given, in milliseconds. */
    readonly defaultTimeout: () => number,
  ) {}

  /** Queues the answer for the next request of `kind`; answers of one kind are used in order. */
  async queue<K extends StandInKind>(kind: K, answer: StandInAnswer<K>): Promise<void> {
    await this.#call(() => this.endpoint.queueStandIn(kind, answer));
  }

  /** Requests the app made, oldest first; only those of `kind` when given. */
  async requests<K extends StandInKind>(kind?: K): Promise<StandInRequest<K>[]> {
    const { requests } = await this.#call(() => this.endpoint.standIns());
    return requests.filter((request) => kind === undefined || request.kind === kind) as StandInRequest<K>[];
  }

  /**
   * The next request of `kind` that this method has not returned before,
   * whether a queued answer already met it or it waits for `respond`.
   */
  async waitForRequest<K extends StandInKind>(kind: K, options: { timeout?: number } = {}): Promise<StandInRequest<K>> {
    const timeout = options.timeout ?? this.defaultTimeout();
    const deadline = Date.now() + timeout;
    for (;;) {
      const next = (await this.requests(kind)).find((request) => request.id > this.#seen);
      if (next) {
        this.#seen = next.id;
        return next;
      }
      if (Date.now() >= deadline) {
        throw new UnderstudyError("timeout", `The app made no ${kind} request within ${timeout} ms`);
      }
      await Bun.sleep(25);
    }
  }

  /** Answers a request that waits (one without a queued answer). */
  async respond<K extends StandInKind>(request: StandInRequest<K> | number, answer: StandInAnswer<K>): Promise<void> {
    const id = typeof request === "number" ? request : request.id;
    await this.#call(() => this.endpoint.respondToStandIn(id, answer));
  }

  /** Forgets queued answers and recorded requests; requests that wait fail. */
  async reset(): Promise<void> {
    await this.#call(() => this.endpoint.resetStandIns());
  }

  async #call<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      // A plugin before 0.2.0 has no such routes.
      if (error instanceof UnderstudyError && error.code === "understudy/not-found") {
        const plugin = this.endpoint.session.plugin;
        throw new UnderstudyError(
          "understudy/unsupported",
          `${plugin ? `tauri-plugin-understudy ${plugin}` : "The app's tauri-plugin-understudy"} has no stand-ins; they need 0.2.0 or later`,
        );
      }
      throw error;
    }
  }
}
