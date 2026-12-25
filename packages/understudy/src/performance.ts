/**
 * What an action costs: `app.measure(action, { until })` answers how long it
 * took until its effect was on screen, which frames came late meanwhile, how
 * fast the page answered each input, which Tauri commands it called and how
 * much CPU time every process of the app used. `app.memory()` and `app.cpu()`
 * read the processes alone.
 */
import type { App } from "./app";
import { Locator } from "./locator";
import type { CommandCall, MeasuredInput, Operation, PageMeasurement, WaitState } from "./protocol";

/** `other`: what else the webview runs, such as WebView2's browser process. */
export type ProcessRole = "app" | "page" | "gpu" | "network" | "other";

/** One process of the app and what it uses. */
export interface AppProcess {
  pid: number;
  role: ProcessRole;
  /**
   * Bytes, as the system bills them: the physical footprint on macOS, the
   * proportional set size with swap on Linux, private bytes on Windows.
   */
  memory: number;
  /** The most bytes since the process started; null on Linux. */
  peakMemory: number | null;
  /** User and system time since the process started, in milliseconds. */
  cpuMs: number;
}

/** Bytes per role, all processes of a role added up. */
export interface MemoryUse extends Record<ProcessRole, number> {
  total: number;
}

/** CPU time used in a stretch of time, in milliseconds per role. */
export interface CpuUse extends Record<ProcessRole, number> {
  total: number;
  /** The stretch itself. */
  elapsed: number;
  /** `total` as a share of one core: 1 is one core busy all the time. */
  load: number;
}

export interface FrameStats {
  count: number;
  /** Frames the display could have shown but the page's thread was too busy to prepare. */
  dropped: number;
  /** The longest time between two frames, in milliseconds: how long the page stood still at worst. */
  longest: number;
  median: number;
  p95: number;
  /** Frames per second over the whole recording. */
  rate: number;
  /** Between two frames of the display, in milliseconds. */
  interval: number;
  /** Every pause longer than 50 ms, from `at` ms after the start. */
  stalls: { at: number; duration: number }[];
}

export interface Measurement {
  /** From the first input the action sent (or its start, if it sent none) until its effect was on screen, in milliseconds. */
  duration: number;
  frames: FrameStats;
  /** Every input the driver sent. `handled`: the page's own work; `painted`: until the next frame was out. */
  inputs: MeasuredInput[];
  /** Every Tauri command the page called, in order; `commandTotals` adds them up. */
  commands: CommandCall[];
  cpu: CpuUse;
  /** Before the action, and once it was over. */
  memory: { before: MemoryUse; after: MemoryUse };
}

/** What ends the measured time: an element, by its locator, visible unless `state` says otherwise. */
export type MeasureCondition = Locator | { locator: Locator; state: WaitState };

export interface MeasureOptions<A = unknown> {
  /**
   * The effect that ends the measured time, watched on every frame in the
   * page: an element, or a function that runs in the page and answers true.
   * It must not hold before the action. Without it, the frame after the last
   * input ends the time.
   */
  until?: MeasureCondition | ((arg: A) => unknown);
  /** A JSON-serializable argument for an `until` function, which cannot see the test's variables. */
  arg?: A;
  /** Keep recording frames for this long after the effect, in milliseconds, for an animation that goes on. */
  settle?: number;
  /** How long the effect may take after the action returned. */
  timeout?: number;
}

const ROLES: ProcessRole[] = ["app", "page", "gpu", "network", "other"];
/** A pause a user notices, and the limit browsers report long tasks from. */
const STALL_MS = 50;

function perRole(amount: (role: ProcessRole) => number): Record<ProcessRole, number> & { total: number } {
  const use = { total: 0 } as Record<ProcessRole, number> & { total: number };
  for (const role of ROLES) {
    use[role] = amount(role);
    use.total += use[role];
  }
  return use;
}

export function memoryOf(processes: AppProcess[]): MemoryUse {
  return perRole((role) =>
    processes.filter((process) => process.role === role).reduce((sum, process) => sum + process.memory, 0),
  );
}

/** CPU time between two readings. A process that appeared in between counts from its start. */
export function cpuBetween(before: AppProcess[], after: AppProcess[], elapsed: number): CpuUse {
  const used = perRole((role) =>
    after
      .filter((process) => process.role === role)
      .reduce((sum, process) => {
        const earlier = before.find((candidate) => candidate.pid === process.pid);
        return sum + Math.max(0, process.cpuMs - (earlier?.cpuMs ?? 0));
      }, 0),
  );
  return { ...used, elapsed, load: elapsed > 0 ? used.total / elapsed : 0 };
}

/** What the frame times of a recording say. */
export function frameStats(times: number[], start: number, interval: number): FrameStats {
  const gaps = times.slice(1).map((time, index) => ({ at: times[index] - start, duration: time - times[index] }));
  const sorted = gaps.map((gap) => gap.duration).sort((a, b) => a - b);
  const elapsed = times.length > 1 ? times[times.length - 1] - times[0] : 0;
  return {
    count: gaps.length,
    dropped: gaps.reduce((sum, gap) => sum + Math.max(0, Math.round(gap.duration / interval) - 1), 0),
    longest: sorted.at(-1) ?? 0,
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    rate: elapsed > 0 ? (gaps.length * 1000) / elapsed : 0,
    interval,
    stalls: gaps.filter((gap) => gap.duration > STALL_MS),
  };
}

/** The value below which `share` of the sorted numbers lie, between the two nearest ones. */
export function quantile(sorted: number[], share: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * share;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

export function median(values: number[]): number {
  return quantile(
    [...values].sort((a, b) => a - b),
    0.5,
  );
}

export interface CommandTotal {
  command: string;
  count: number;
  /** Milliseconds, over all calls that were answered. */
  total: number;
  longest: number;
  /** Characters of JSON, or bytes of binary bodies, over all calls. */
  sent: number;
  received: number;
  failed: number;
  /** Calls still without an answer when the recording ended. */
  pending: number;
}

/** Adds up a measurement's commands by name, the most expensive first. */
export function commandTotals(calls: CommandCall[]): CommandTotal[] {
  const totals = new Map<string, CommandTotal>();
  for (const call of calls) {
    let entry = totals.get(call.command);
    if (!entry) {
      entry = { command: call.command, count: 0, total: 0, longest: 0, sent: 0, received: 0, failed: 0, pending: 0 };
      totals.set(call.command, entry);
    }
    entry.count++;
    entry.total += call.duration ?? 0;
    entry.longest = Math.max(entry.longest, call.duration ?? 0);
    entry.sent += call.sent;
    entry.received += call.received;
    if (call.failed) entry.failed++;
    if (call.duration === null) entry.pending++;
  }
  return [...totals.values()].sort((a, b) => b.total - a.total);
}

export async function measure<A>(
  app: App,
  action: () => unknown,
  options: MeasureOptions<A> = {},
): Promise<Measurement> {
  const { until, arg, settle = 0, timeout = app.defaultTimeout } = options;
  const start: Extract<Operation, { op: "measure" }> = { op: "measure", arg };
  if (until && typeof until !== "function") {
    const { locator, state } = until instanceof Locator ? { locator: until, state: "visible" as const } : until;
    start.until = { selector: locator.selector, state };
  }
  const before = await app.processes();
  const began = performance.now();
  await app.run(start, typeof until === "function" ? (until as (arg: never) => unknown) : undefined);
  let page: PageMeasurement;
  try {
    await action();
    page = await app.run<PageMeasurement>({ op: "measured", timeout: timeout + settle, settle });
  } catch (error) {
    // The first failure is the one to report; a page that is gone records nothing more.
    await app.run({ op: "unmeasure" }).catch(() => {});
    throw error;
  }
  const after = await app.processes();
  return {
    duration: page.duration,
    frames: frameStats(page.frames, page.start, page.interval),
    inputs: page.inputs,
    commands: page.commands,
    cpu: cpuBetween(before, after, performance.now() - began),
    memory: { before: memoryOf(before), after: memoryOf(after) },
  };
}

export async function cpu(app: App, during: number | (() => unknown)): Promise<CpuUse> {
  const before = await app.processes();
  const began = performance.now();
  if (typeof during === "number") await Bun.sleep(during);
  else await during();
  const after = await app.processes();
  return cpuBetween(before, after, performance.now() - began);
}

export interface MemoryTrendOptions {
  /** How often to repeat the step, 10 times by default. */
  rounds?: number;
  /** Rounds that may fill caches before growth counts; 3 by default. */
  warmup?: number;
  /** Pause before each reading, in milliseconds, for the page to collect garbage; 500 by default. */
  settle?: number;
}

export interface MemoryTrend {
  /** Before the first round, then after each. */
  samples: MemoryUse[];
  /** Bytes the app keeps per round after the warm-up: the median slope between any two readings. */
  growth: number;
  /** The highest total of any reading. */
  peak: number;
}

/**
 * The slope the readings follow, robust against a few that garbage collection
 * moved up or down (Theil–Sen: the median of the slopes between all pairs).
 */
export function growthPerRound(totals: number[]): number {
  const slopes: number[] = [];
  for (let a = 0; a < totals.length; a++) {
    for (let b = a + 1; b < totals.length; b++) slopes.push((totals[b] - totals[a]) / (b - a));
  }
  return median(slopes);
}

/** Repeats a step and reads the app's memory after every round. */
export async function memoryTrend(
  app: App,
  step: (round: number) => unknown,
  { rounds = 10, warmup = 3, settle = 500 }: MemoryTrendOptions = {},
): Promise<MemoryTrend> {
  if (rounds - warmup < 3) throw new Error("Growth needs at least 3 rounds after the warm-up");
  const samples = [await app.memory()];
  for (let round = 0; round < rounds; round++) {
    await step(round);
    await Bun.sleep(settle);
    samples.push(await app.memory());
  }
  const totals = samples.map((sample) => sample.total);
  return { samples, growth: growthPerRound(totals.slice(warmup + 1)), peak: Math.max(...totals) };
}

/** Runs `sample` several times, one after another, and resolves to what each run answered. */
export async function repeat<T>(times: number, sample: (run: number) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  for (let run = 0; run < times; run++) results.push(await sample(run));
  return results;
}

export function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
