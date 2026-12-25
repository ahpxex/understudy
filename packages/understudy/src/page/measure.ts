/**
 * The page's side of `app.measure`: from `begin` to `end` it notes every
 * frame, every input the driver sends and every Tauri command the page calls,
 * and watches for the condition that ends the measured time. All of it is
 * timed here, on the page's own clock, so the driver's requests cost nothing.
 *
 * WebKit offers neither long tasks nor long animation frames, and its event
 * timing ignores synthetic input, so these figures come from the frames
 * themselves: one that comes late means the page's thread was busy.
 */
import type { CommandCall, MeasuredInput, PageMeasurement } from "../protocol";

/** Frames watched before the action, to learn the display's rate. */
const RATE_FRAMES = 15;
/** Rates a display runs at; the sampled one is one of these. */
const RATES = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240];
/** Longest list of commands and frames kept: minutes of measuring. */
const MAX_ENTRIES = 200_000;

export interface Recording {
  /** Resolves once the condition has held and the frame showing it is out, or with the reason it did not. */
  end(timeout: number, settle: number): Promise<PageMeasurement>;
  /** Stops without a result. */
  abandon(): void;
  /** Runs one input of the driver and notes how long the page took to answer it. */
  input<T>(type: string, target: () => string, send: () => T): T;
}

let current: Recording | undefined;

/** The recording that is on, if any. */
export function recording(): Recording | undefined {
  return current;
}

/** Longer than any page stays busy: without a frame for this long, it renders none. */
const NO_FRAME_MS = 2_000;

/** One frame's time, or undefined where the page renders none. */
function frame(): Promise<number | undefined> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(undefined), NO_FRAME_MS);
    requestAnimationFrame((time) => {
      clearTimeout(timer);
      done(time);
    });
  });
}

/** Runs once the frame being prepared has been handed over for display. */
function afterThisFrame(run: () => void): void {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    run();
  };
  port2.postMessage(null);
}

/** The time between two frames of an undisturbed page, in milliseconds. */
async function frameInterval(): Promise<number> {
  const times: number[] = [];
  while (times.length <= RATE_FRAMES) {
    const time = await frame();
    if (time === undefined)
      throw new Error(`The page rendered no frame for ${NO_FRAME_MS} ms: its window is hidden, or its thread is stuck`);
    times.push(time);
  }
  const gaps = times.slice(1).map((time, index) => time - times[index]);
  // The clock counts whole milliseconds and a late frame shortens the next
  // gap, so neither the quickest gap nor the average tells; the middle one does.
  gaps.sort((a, b) => a - b);
  const sampled = 1000 / Math.max(gaps[gaps.length >> 1], 1);
  const rate = RATES.reduce((best, rate) => (Math.abs(rate - sampled) < Math.abs(best - sampled) ? rate : best));
  return 1000 / rate;
}

/**
 * Notes the Tauri commands the page calls. Tauri sends one as a request to its
 * `ipc:` scheme, so the page's `fetch` sees every command with its answer.
 */
function watchCommands(calls: CommandCall[]): () => void {
  const original = window.fetch;
  const internals = (window as { __TAURI_INTERNALS__?: { convertFileSrc(path: string, scheme: string): string } })
    .__TAURI_INTERNALS__;
  const base = internals?.convertFileSrc("", "ipc");
  if (!base) return () => {};
  const watching: typeof fetch = Object.assign(async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const [resource, init] = args;
    const url = typeof resource === "string" ? resource : resource instanceof URL ? resource.href : resource.url;
    if (!url.startsWith(base)) return original.apply(window, args);
    const command = decodeURIComponent(url.slice(base.length).split("?")[0]);
    // Understudy's own traffic is not the app's.
    if (command.startsWith("plugin:understudy|") || calls.length >= MAX_ENTRIES) return original.apply(window, args);
    const call: CommandCall = {
      command,
      start: performance.now(),
      duration: null,
      decode: 0,
      sent: sizeOf(init?.body),
      received: 0,
      failed: false,
    };
    calls.push(call);
    const response = await original.apply(window, args);
    call.duration = performance.now() - call.start;
    call.failed = response.headers.get("Tauri-Response") !== "ok";
    return measureBody(response, call);
  }, original);
  window.fetch = watching;
  return () => {
    // Someone wrapped it since: their wrapper keeps calling ours, which then
    // only fills a list no one reads.
    if (window.fetch === watching) window.fetch = original;
  };
}

function sizeOf(body: BodyInit | null | undefined): number {
  if (typeof body === "string") return body.length;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  return 0;
}

/** Notes the size of the answer Tauri reads, and the time the page spends taking it in. */
function measureBody(response: Response, call: CommandCall): Response {
  const text = response.text.bind(response);
  const bytes = response.arrayBuffer.bind(response);
  const timed =
    <T>(read: () => Promise<{ value: T; size: number; decode: number }>) =>
    async (): Promise<T> => {
      const { value, size, decode } = await read();
      call.duration = performance.now() - call.start;
      call.received = size;
      call.decode = decode;
      return value;
    };
  response.text = timed(async () => {
    const value = await text();
    return { value, size: value.length, decode: 0 };
  });
  response.json = timed(async () => {
    const source = await text();
    const started = performance.now();
    const value: unknown = JSON.parse(source);
    return { value, size: source.length, decode: performance.now() - started };
  });
  response.arrayBuffer = timed(async () => {
    const value = await bytes();
    return { value, size: value.byteLength, decode: 0 };
  });
  return response;
}

/**
 * Starts recording. `holds` is the condition that ends the measured time; it
 * must not hold yet. Without one the time ends when the last input's effect
 * is on screen.
 */
export async function begin(holds?: () => unknown): Promise<void> {
  current?.abandon();
  if (await holds?.()) {
    throw new Error("The condition to measure until already holds before the action");
  }
  const interval = await frameInterval();

  const frames: number[] = [];
  const inputs: MeasuredInput[] = [];
  const commands: CommandCall[] = [];
  const stopCommands = watchCommands(commands);
  let on = true;
  /** When the condition's frame was out. */
  let reached: number | undefined;
  let failure: unknown;
  let checking = false;

  const check = async (): Promise<void> => {
    if (!holds || checking || reached !== undefined || failure !== undefined) return;
    checking = true;
    try {
      if (await holds()) {
        // Seen inside a frame's callbacks: the frame that shows it is this one.
        // An asynchronous condition may answer later; then it is the next one.
        afterThisFrame(() => (reached ??= performance.now()));
      }
    } catch (error) {
      failure = error;
    } finally {
      checking = false;
    }
  };
  const tick = (time: number): void => {
    if (!on) return;
    if (frames.length < MAX_ENTRIES) frames.push(time);
    void check();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // Work the action starts at once would otherwise come before the first
  // frame, and its pause would show between no two frames.
  if ((await frame()) === undefined)
    throw new Error(`The page rendered no frame for ${NO_FRAME_MS} ms: its window is hidden, or its thread is stuck`);
  const armed = performance.now();

  const stop = (): void => {
    on = false;
    stopCommands();
    if (current === self) current = undefined;
  };

  const self: Recording = {
    abandon: stop,
    input(type, target, send) {
      const entry: MeasuredInput = { type, target: target(), start: performance.now(), handled: 0, painted: null };
      inputs.push(entry);
      try {
        return send();
      } finally {
        entry.handled = performance.now() - entry.start;
        requestAnimationFrame(() =>
          afterThisFrame(() => {
            entry.painted = performance.now() - entry.start;
          }),
        );
      }
    },
    async end(timeout, settle) {
      const start = inputs[0]?.start ?? armed;
      const deadline = performance.now() + timeout;
      const ended = (): number | undefined => {
        if (holds) return reached;
        if (inputs.length === 0) return performance.now();
        const last = inputs[inputs.length - 1];
        return last.painted === null ? undefined : last.start + last.painted;
      };
      try {
        let end = ended();
        while (end === undefined) {
          if (failure !== undefined) throw failure;
          if (performance.now() > deadline) {
            throw new Error(
              holds
                ? `The condition to measure until did not hold within ${timeout} ms after the action`
                : `The page showed no frame within ${timeout} ms after the action`,
            );
          }
          await frame();
          end = ended();
        }
        if (settle > 0) await new Promise((done) => setTimeout(done, settle));
        // The frame under way when recording ends belongs to it.
        await frame();
        const until = performance.now();
        return {
          start,
          duration: end - start,
          interval,
          // From the frame the start fell into.
          frames: frames.filter((time, index) => time <= until && (frames[index + 1] ?? time) >= start),
          inputs,
          commands: commands.filter((call) => call.start >= start),
        };
      } finally {
        stop();
      }
    },
  };
  current = self;
}
