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
 *
 * Other options go to `bun test` unchanged.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type LoadedConfig, PREPARED_ENV, type Prepared } from "./config";
import {
  collectMetrics,
  compareMetrics,
  DEFAULT_TOLERANCE,
  describeMetrics,
  METRICS_ENV,
  type MetricsReport,
  metricsReport,
} from "./metrics";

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

export async function runTests({ config, path }: LoadedConfig, args: string[]): Promise<number> {
  if (!config.test) throw new Error(`${path} defines no test directory`);
  const dir = resolve(dirname(path), config.test.dir);
  const suffix = config.test.suffix ?? ".e2e.ts";
  const { own, rest } = takeMetricsArguments(args);
  const filters = rest.filter((arg) => !arg.startsWith("-"));
  const options = rest.filter((arg) => arg.startsWith("-"));
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
    .map((name) => join(dir, name));
  if (files.length === 0) throw new Error(`No *${suffix} files in ${dir} match ${filters.join(", ") || "anything"}`);

  const metricsDir = mkdtempSync(join(tmpdir(), "understudy-metrics-"));
  const started = performance.now();
  let prepared: Prepared | undefined;
  try {
    prepared = await config.prepare?.((line) => console.log(line));
    console.log(`Prepared in ${((performance.now() - started) / 1000).toFixed(1)} s`);
    const parallel = options.some((option) => option.startsWith("--parallel"))
      ? []
      : [`--parallel=${Math.min(files.length, config.test.parallel ?? 4)}`];
    const timeout = options.some((option) => option.startsWith("--timeout"))
      ? []
      : [`--timeout=${config.test.timeout ?? 120_000}`];
    const test = Bun.spawn([process.execPath, "test", ...timeout, ...parallel, ...options, ...files], {
      cwd: dir,
      env: { ...process.env, [PREPARED_ENV]: "1", [METRICS_ENV]: metricsDir },
      stdout: "inherit",
      stderr: "inherit",
    });
    const status = await test.exited;
    const worse = await reportMetrics(metricsDir, own);
    return status || (worse ? 1 : 0);
  } finally {
    await prepared?.stop?.();
    rmSync(metricsDir, { recursive: true, force: true });
  }
}
