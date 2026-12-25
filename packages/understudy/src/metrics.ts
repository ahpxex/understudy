/**
 * Numbers a test run leaves behind: `metric(name, samples, …)` checks a limit
 * and notes the value, `understudy test --metrics=<file>` gathers what every
 * test file noted, and `--baseline=<file>` compares it with an earlier run.
 */
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { median } from "./performance";

/** Directory where the workers of one run note their metrics; the runner sets it. */
export const METRICS_ENV = "UNDERSTUDY_METRICS";

export type MetricUnit = "ms" | "bytes" | "count" | "ratio";

export interface MetricOptions {
  unit: MetricUnit;
  /** The test fails above this value. */
  max?: number;
  /** Changes up to this size are noise when runs are compared; see `DEFAULT_NOISE`. */
  noise?: number;
}

export interface Metric extends MetricOptions {
  name: string;
  /** The median of the samples. */
  value: number;
  samples: number[];
}

export interface MetricsReport {
  /** Figures of two machines do not compare. */
  machine: { platform: string; release: string; arch: string; cpu: string; cores: number; memory: number };
  date: string;
  metrics: Metric[];
}

/** What a repeated run differs by without any change to the app. */
const DEFAULT_NOISE: Record<MetricUnit, number> = { ms: 15, bytes: 10 * 1024 * 1024, count: 1, ratio: 0.02 };
/** How much worse than the baseline a metric may get by default. */
export const DEFAULT_TOLERANCE = 0.25;

export function formatMetric(value: number, unit: MetricUnit): string {
  switch (unit) {
    case "ms":
      return value >= 10_000 ? `${(value / 1000).toFixed(1)} s` : `${value.toFixed(value < 100 ? 1 : 0)} ms`;
    case "bytes":
      return `${(value / 1024 / 1024).toFixed(1)} MB`;
    case "count":
      return Number.isInteger(value) ? String(value) : value.toFixed(1);
    case "ratio":
      return `${(value * 100).toFixed(1)}%`;
  }
}

/**
 * Notes a figure under `name` (unique in the run) and answers its median.
 * Throws when that is above `max`, after noting it, so the report has the
 * value that failed.
 */
export function metric(name: string, samples: number | number[], options: MetricOptions): number {
  const values = [samples].flat();
  if (values.length === 0) throw new Error(`The metric ${name} has no samples`);
  const entry: Metric = { name, ...options, value: median(values), samples: values };
  const dir = process.env[METRICS_ENV];
  // One file per worker process, so that parallel test files never share one.
  if (dir) appendFileSync(join(dir, `${process.pid}.jsonl`), `${JSON.stringify(entry)}\n`);
  if (options.max !== undefined && entry.value > options.max) {
    const show = (value: number) => formatMetric(value, options.unit);
    throw new Error(
      `${name}: ${show(entry.value)} is above the limit of ${show(options.max)}` +
        (values.length > 1 ? ` (median of ${values.map(show).join(", ")})` : ""),
    );
  }
  return entry.value;
}

/** Everything the workers noted in `dir`; a metric noted again, by a retried test, counts once. */
export function collectMetrics(dir: string): Metric[] {
  const metrics = new Map<string, Metric>();
  for (const name of readdirSync(dir).filter((name) => name.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line) as Metric;
      metrics.set(entry.name, entry);
    }
  }
  return [...metrics.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function metricsReport(metrics: Metric[]): MetricsReport {
  const processors = cpus();
  return {
    machine: {
      platform: platform(),
      release: release(),
      arch: arch(),
      cpu: processors[0]?.model ?? "unknown",
      cores: processors.length,
      memory: totalmem(),
    },
    date: new Date().toISOString(),
    metrics,
  };
}

export type Verdict = "worse" | "better" | "same" | "new";

export interface MetricChange {
  metric: Metric;
  before?: number;
  verdict: Verdict;
}

/** Compares a run with an earlier one. A change counts once it is above both the tolerance and the noise. */
export function compareMetrics(metrics: Metric[], baseline: Metric[], tolerance = DEFAULT_TOLERANCE): MetricChange[] {
  const earlier = new Map(baseline.map((entry) => [entry.name, entry.value]));
  return metrics.map((metric): MetricChange => {
    const before = earlier.get(metric.name);
    if (before === undefined) return { metric, verdict: "new" };
    const change = metric.value - before;
    const small =
      Math.abs(change) <= (metric.noise ?? DEFAULT_NOISE[metric.unit]) ||
      Math.abs(change) <= Math.abs(before) * tolerance;
    return { metric, before, verdict: small ? "same" : change > 0 ? "worse" : "better" };
  });
}

/** One line per metric, for the end of a run. */
export function describeMetrics(changes: MetricChange[]): string {
  const rows = changes.map(({ metric, before, verdict }) => [
    metric.name,
    formatMetric(metric.value, metric.unit),
    metric.max === undefined ? "" : `limit ${formatMetric(metric.max, metric.unit)}`,
    before === undefined ? "" : `before ${formatMetric(before, metric.unit)}`,
    verdict === "worse" || verdict === "better" ? verdict : "",
  ]);
  const widths = [0, 1, 2, 3, 4].map((column) => Math.max(0, ...rows.map((row) => row[column].length)));
  return rows
    .map((row) =>
      row
        .map((cell, column) => (column === 1 ? cell.padStart(widths[column]) : cell.padEnd(widths[column])))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
