/**
 * `understudy test`: prepares the app once through the config, then runs the
 * test files with `bun test`, several files at a time in worker processes.
 * Every file launches its own isolated instances.
 *
 *   understudy test                  every test file
 *   understudy test reader           files whose name contains "reader"
 *   understudy test --parallel=1     one file at a time
 *   understudy test --metrics=now.json --baseline=before.json [--tolerance=0.25]
 *                                    keep the figures the tests noted with
 *                                    `metric`, and fail if one got worse
 *   understudy test reader --hold    stop at a failure, with the app as it is,
 *                                    until `understudy release` or 30 minutes
 *                                    (`--hold=5`: 5 minutes)
 *
 * What the app looked like at each failure is kept (scenes.ts) and listed in
 * one page at the end.
 *
 * Other options go to `bun test` unchanged.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CONFIG_FILE, type LoadedConfig, PREPARED_ENV, type Prepared, scenesOf } from "./config";
import { DEFAULT_HOLD_MINUTES, describeHeld, HOLD_ENV, heldIn } from "./hold";
import {
  collectMetrics,
  compareMetrics,
  DEFAULT_TOLERANCE,
  describeMetrics,
  METRICS_ENV,
  type MetricsReport,
  metricsReport,
} from "./metrics";
import { scenesIn, startScenes, writeScenesIndex } from "./report";
import { SCENES_ENV } from "./scenes";
import { TEST_TIMEOUT_ENV } from "./test";

/** The runner's own options; everything else belongs to `bun test`. */
interface MetricsArguments {
  /** Where to write the report. */
  metrics?: string;
  /** An earlier report to compare with. */
  baseline?: string;
  tolerance: number;
}

export function takeMetricsArguments(args: string[]): { own: MetricsArguments; rest: string[] } {
  const own: MetricsArguments = { tolerance: DEFAULT_TOLERANCE };
  const rest = args.filter((arg) => {
    const [, name, value] = /^--(metrics|baseline|tolerance)=(.+)$/s.exec(arg) ?? [];
    if (name === "metrics" || name === "baseline") own[name] = value;
    else if (name === "tolerance") own.tolerance = Number(value);
    else if (/^--(metrics|baseline|tolerance)$/.test(arg)) throw new Error(`${arg} needs a value: ${arg}=…`);
    else return true;
    return false;
  });
  if (!(own.tolerance >= 0)) throw new Error("--tolerance is a share of the earlier value, such as 0.25");
  return { own, rest };
}

/** Takes `--hold` or `--hold=<minutes>` out of the arguments; 0 minutes without it. */
export function takeHoldArgument(args: string[]): { minutes: number; rest: string[] } {
  let minutes = 0;
  const rest = args.filter((arg) => {
    const [found, , value] = /^--hold(=(.*))?$/.exec(arg) ?? [];
    if (found === undefined) return true;
    minutes = value === undefined ? DEFAULT_HOLD_MINUTES : Number(value);
    if (!(minutes > 0)) throw new Error("--hold takes minutes: --hold=30");
    return false;
  });
  return { minutes, rest };
}

/** Tells the names of files from options for bun:test, some of which take their value as the next argument. */
export function splitArguments(args: string[]): { filters: string[]; options: string[] } {
  const filters: string[] = [];
  const options: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (!arg.startsWith("-")) filters.push(arg);
    else if (/^(-t|--test-name-pattern|--timeout|--seed|--retry|--rerun-each)$/.test(arg) && index + 1 < args.length) {
      options.push(`${arg === "-t" ? "--test-name-pattern" : arg}=${args[++index]}`);
    } else options.push(arg);
  }
  return { filters, options };
}

/** Says of every failure that is held, once, until `ended` settles: the tests' own output may come much later. */
async function announceHeld(scenes: string, how: string, ended: Promise<unknown>): Promise<void> {
  let over = false;
  void ended.finally(() => {
    over = true;
  });
  const told = new Set<string>();
  while (!over) {
    for (const held of heldIn(scenes)) {
      const once = `${held.dir} ${held.until}`;
      if (told.has(once)) continue;
      told.add(once);
      console.log(`\n${describeHeld(held)}\n${how}\n`);
    }
    await Bun.sleep(300);
  }
}

/** Prints what the tests noted, writes the report and answers whether a figure got worse than the baseline. */
async function reportMetrics(dir: string, { metrics: file, baseline, tolerance }: MetricsArguments): Promise<boolean> {
  const metrics = collectMetrics(dir);
  if (metrics.length === 0) {
    if (file || baseline) console.error("The tests noted no metrics");
    return false;
  }
  const report = metricsReport(metrics);
  const earlier = baseline ? ((await Bun.file(baseline).json()) as MetricsReport) : undefined;
  if (file) await Bun.write(file, `${JSON.stringify(report, null, 2)}\n`);
  const changes = compareMetrics(metrics, earlier?.metrics ?? [], tolerance);
  console.log(`\nMetrics\n${describeMetrics(changes)}`);
  if (!earlier) return false;
  if (earlier.machine.cpu !== report.machine.cpu || earlier.machine.platform !== report.machine.platform) {
    console.error(
      `The baseline is from another machine (${earlier.machine.cpu}, ${earlier.machine.platform}): not comparable`,
    );
    return false;
  }
  const worse = changes.filter((change) => change.verdict === "worse");
  if (worse.length > 0) {
    console.error(`${worse.length} metric(s) got worse by more than ${(tolerance * 100).toFixed(0)}%`);
  }
  return worse.length > 0;
}

/** Says where the scenes of a failed run are; a run that passed leaves none. */
function reportScenes(dir: string, status: number): void {
  const scenes = scenesIn(dir);
  if (status !== 0 && scenes.length > 0) console.log(`\nWhat the app looked like: ${writeScenesIndex(dir, scenes)}`);
  else rmSync(dir, { recursive: true, force: true });
}

export async function runTests({ config, path }: LoadedConfig, args: string[]): Promise<number> {
  if (!config.test) throw new Error(`${path} defines no test directory`);
  const dir = resolve(dirname(path), config.test.dir);
  const suffix = config.test.suffix ?? ".e2e.ts";
  const hold = takeHoldArgument(args);
  const { own, rest } = takeMetricsArguments(hold.rest);
  const { filters, options } = splitArguments(rest);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
    .map((name) => join(dir, name));
  if (files.length === 0) throw new Error(`No *${suffix} files in ${dir} match ${filters.join(", ") || "anything"}`);

  const scenes = startScenes(scenesOf({ config, path }) as string);
  const metricsDir = mkdtempSync(join(tmpdir(), "understudy-metrics-"));
  const started = performance.now();
  let prepared: Prepared | undefined;
  try {
    prepared = await config.prepare?.((line) => console.log(line));
    console.log(`Prepared in ${((performance.now() - started) / 1000).toFixed(1)} s`);
    const parallel = options.some((option) => option.startsWith("--parallel"))
      ? []
      : // One failure to look at at a time.
        [`--parallel=${hold.minutes > 0 ? 1 : Math.min(files.length, config.test.parallel ?? 4)}`];
    const holdMs = hold.minutes * 60_000;
    const asked = options.map((option) => /^--timeout=(\d+)$/.exec(option)?.[1]).find(Boolean);
    // A test whose failures are held needs the time for that on top of its own.
    const timeout = (asked ? Number(asked) : (config.test.timeout ?? 120_000)) + holdMs;
    const others = options.filter((option) => !/^--timeout=\d+$/.test(option));
    const test = Bun.spawn([process.execPath, "test", `--timeout=${timeout}`, ...parallel, ...others, ...files], {
      cwd: dir,
      env: {
        ...process.env,
        [PREPARED_ENV]: "1",
        [METRICS_ENV]: metricsDir,
        [SCENES_ENV]: scenes,
        [TEST_TIMEOUT_ENV]: String(timeout),
        ...(holdMs > 0 && { [HOLD_ENV]: String(holdMs) }),
      },
      stdout: "inherit",
      stderr: "inherit",
    });
    if (holdMs > 0) {
      const own = basename(path) === CONFIG_FILE ? "" : ` --config ${path}`;
      await announceHeld(
        scenes,
        `  Look and try:  understudy${own} --held snapshot | click … | run <file.ts>\n` +
          `  Then go on:    understudy${own} release --retry   (runs the failed step again; without --retry the test fails)`,
        test.exited,
      );
    }
    const status = await test.exited;
    reportScenes(scenes, status);
    const worse = await reportMetrics(metricsDir, own);
    return status || (worse ? 1 : 0);
  } finally {
    await prepared?.stop?.();
    rmSync(metricsDir, { recursive: true, force: true });
  }
}
