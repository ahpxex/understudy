import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectMetrics,
  compareMetrics,
  describeMetrics,
  formatMetric,
  METRICS_ENV,
  type Metric,
  metric,
} from "./metrics";
import {
  type AppProcess,
  commandTotals,
  cpuBetween,
  frameStats,
  growthPerRound,
  median,
  memoryOf,
} from "./performance";
import type { CommandCall } from "./protocol";
import { takeMetricsArguments } from "./runner";

const process_ = (pid: number, role: AppProcess["role"], memory: number, cpuMs: number): AppProcess => ({
  pid,
  role,
  memory,
  peakMemory: null,
  cpuMs,
});

test("memory adds up per role", () => {
  const use = memoryOf([process_(1, "app", 10, 0), process_(2, "page", 5, 0), process_(3, "page", 7, 0)]);
  expect(use).toEqual({ total: 22, app: 10, page: 12, gpu: 0, network: 0, other: 0 });
});

test("CPU time counts what was used in between, a new process from its start", () => {
  const before = [process_(1, "app", 0, 100), process_(2, "page", 0, 500)];
  const after = [process_(1, "app", 0, 150), process_(3, "page", 0, 40)];
  expect(cpuBetween(before, after, 200)).toMatchObject({ app: 50, page: 40, total: 90, elapsed: 200, load: 0.45 });
});

test("frame statistics find the late frames", () => {
  const interval = 1000 / 60;
  // Two on time, one three frames late, one on time.
  const times = [0, 17, 33, 100, 117];
  const stats = frameStats(times, 10, interval);
  expect(stats).toMatchObject({ count: 4, dropped: 3, longest: 67, median: 17 });
  expect(stats.stalls).toEqual([{ at: 23, duration: 67 }]);
  expect(frameStats([5], 0, interval)).toMatchObject({ count: 0, dropped: 0, longest: 0, rate: 0 });
});

test("growth follows the trend, not a collection in the middle", () => {
  expect(growthPerRound([100, 110, 120, 130, 140])).toBe(10);
  expect(growthPerRound([100, 160, 101, 159, 100, 161, 99])).toBeLessThan(2);
  expect(growthPerRound([100, 110, 40, 130, 140, 150])).toBe(10);
  expect(median([3, 1, 2, 10])).toBe(2.5);
});

test("commands add up by name, the most expensive first", () => {
  const call = (command: string, duration: number | null, failed = false): CommandCall => ({
    command,
    start: 0,
    duration,
    decode: 0,
    sent: 1,
    received: 2,
    failed,
  });
  expect(commandTotals([call("a", 5), call("b", 20), call("a", 7, true), call("a", null)])).toEqual([
    { command: "b", count: 1, total: 20, longest: 20, sent: 1, received: 2, failed: 0, pending: 0 },
    { command: "a", count: 3, total: 12, longest: 7, sent: 3, received: 6, failed: 1, pending: 1 },
  ]);
});

const dirs: string[] = [];
afterEach(() => {
  delete process.env[METRICS_ENV];
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a metric is noted, then checked against its limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "understudy-metrics-test-"));
  dirs.push(dir);
  process.env[METRICS_ENV] = dir;
  expect(metric("open", [30, 10, 20], { unit: "ms", max: 25 })).toBe(20);
  expect(() => metric("search", [40, 60, 50], { unit: "ms", max: 45 })).toThrow(
    "search: 50.0 ms is above the limit of 45.0 ms (median of 40.0 ms, 60.0 ms, 50.0 ms)",
  );
  // A retry's figure replaces the first one.
  metric("open", 21, { unit: "ms" });
  expect(collectMetrics(dir).map(({ name, value }) => [name, value])).toEqual([
    ["open", 21],
    ["search", 50],
  ]);
});

test("a change counts above the tolerance and the noise", () => {
  const entry = (name: string, value: number): Metric => ({ name, unit: "ms", value, samples: [value] });
  const changes = compareMetrics(
    [entry("noise", 14), entry("slower", 200), entry("faster", 100), entry("near", 1100), entry("fresh", 1)],
    [entry("noise", 2), entry("slower", 100), entry("faster", 200), entry("near", 1000)],
  );
  expect(changes.map(({ metric, verdict }) => [metric.name, verdict])).toEqual([
    ["noise", "same"],
    ["slower", "worse"],
    ["faster", "better"],
    ["near", "same"],
    ["fresh", "new"],
  ]);
  expect(describeMetrics(changes).split("\n")[1]).toBe("slower   200 ms    before 100 ms   worse");
  expect(formatMetric(12_345, "ms")).toBe("12.3 s");
  expect(formatMetric(0.034, "ratio")).toBe("3.4%");
});

test("the runner keeps its own options from bun test", () => {
  expect(
    takeMetricsArguments(["perf", "--metrics=a.json", "--baseline=b=c.json", "--bail", "--tolerance=0.5"]),
  ).toEqual({ own: { metrics: "a.json", baseline: "b=c.json", tolerance: 0.5 }, rest: ["perf", "--bail"] });
  expect(() => takeMetricsArguments(["--metrics"])).toThrow("--metrics needs a value");
  expect(() => takeMetricsArguments(["--tolerance=high"])).toThrow("--tolerance");
});
