/**
 * The runner, a fixture's tests and the CLI as someone uses them, over an
 * endpoint that answers for an app: what a failed test leaves behind, and a
 * failure that is held until it is released.
 */
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startScenes } from "./report";
import { splitArguments, takeHoldArgument } from "./runner";
import type { Scene } from "./scenes";

const CLI = join(import.meta.dir, "cli.ts");
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A project whose app is a file: a button is there once `<name>` stands in it.
 * `press` adds one, which the fixture's endpoint does for a click.
 */
function project(tests: string): { dir: string; scenes: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "understudy-scenes-")));
  made.push(dir);
  mkdirSync(join(dir, "e2e"));
  writeFileSync(join(dir, "understudy.config.ts"), `export default { test: { dir: "e2e", scenes: "scenes" } };\n`);
  writeFileSync(
    join(dir, "e2e/fixture.ts"),
    `import { App, Endpoint } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
import { enters, leaves } from ${JSON.stringify(join(import.meta.dir, "scenes.ts"))};
export { expect, test } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
export function open(name = "app") {
  const there = new Set(["Save"]);
  const server = Bun.serve({
    // Without it the port may be one another program holds on 127.0.0.1, which would then get the requests.
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.json() : {};
      if (path === "/v1/session") return Response.json({ identifier: name, pid: process.pid, isolated: true, windows: [] });
      if (path === "/v1/screenshot") return new Response(\`picture of \${name}: \${[...there]}\`);
      if (path === "/v1/logs")
        return Response.json({ console: [{ window: "main", text: \`\${name} logged\`, time: 0, level: "info" }], position: 1, files: [] });
      if (path !== "/v1/eval") return new Response(null, { status: 404 });
      const operation = JSON.parse(/\\.run\\((\\{.*?\\})\\) :/s.exec(body.expression)?.[1] ?? "{}");
      if (operation.op === "snapshot") return Response.json({ value: { ok: true, value: \`page of \${name}\` } });
      const wanted = /"source":"([^"]+)"|"name":"([^"]+)"/.exec(JSON.stringify(operation.selector));
      const button = wanted?.[1] ?? wanted?.[2] ?? "";
      if (there.has(button)) return Response.json({ value: { ok: true, value: null } });
      if (operation.op === "act" && button.startsWith("+")) {
        there.add(button.slice(1));
        return Response.json({ value: { ok: true, value: null } });
      }
      return Response.json({ value: { ok: false, code: "timeout", message: \`no button \${button}\` } });
    },
  });
  const app = new App(
    new Endpoint({ version: 1, pid: process.pid, port: server.port, token: "t", identifier: name, isolated: true }),
    { close: async () => { await leaves(app); await server.stop(true); } },
  );
  app.defaultTimeout = 200;
  enters(app);
  return app;
}
export const button = (app, name) => app.getByRole("button", { name });
`,
  );
  writeFileSync(join(dir, "e2e/fixture.e2e.ts"), `import { button, expect, open, test } from "./fixture";\n${tests}`);
  return { dir, scenes: join(dir, "scenes") };
}

function understudy(dir: string, ...args: string[]) {
  // Without what this test's own run tells its tests.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("UNDERSTUDY_")));
  return Bun.spawn([process.execPath, CLI, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
}

async function finished(run: ReturnType<typeof understudy>): Promise<{ status: number; output: string }> {
  const [out, err, status] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  return { status, output: out + err };
}

const scenesOf = (dir: string): Scene[] =>
  readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "scene.json")))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name, "scene.json"), "utf8")) as Scene);

test("a failed test leaves the app as it was, whatever failed, and a passed one leaves nothing", async () => {
  const { dir, scenes } = project(`
const app = open();
test("an action fails", async () => {
  try { await button(app, "Send").click(); } finally { await button(app, "+Cleaned up").click(); }
});
test("a value is wrong", () => { throw new Error("one is not two"); });
test("the app was closed by the time it shows", async () => {
  const own = open("closed");
  try { throw new Error("wrong"); } finally { await own.close(); }
});
test("a failure that is caught", async () => {
  await button(app, "Send").click().catch(() => {});
});
test("a check that passes in the end", async () => {
  let tries = 0;
  await expect(async () => { if (++tries < 3) await button(app, "Send").click(); }).toPass();
});
test("a check that never passes", async () => {
  await expect(() => button(app, "Never").click()).toPass({ timeout: 100 });
});
`);
  const { status, output } = await finished(understudy(dir, "test"));
  expect(output).toContain("4 fail");
  expect(status).toBe(1);
  const found = scenesOf(scenes);
  expect(found.map(({ test }) => test).sort()).toEqual([
    "a check that never passes",
    "a value is wrong",
    "an action fails",
    "the app was closed by the time it shows",
  ]);
  const scene = (test: string) => found.find((one) => one.test === test) as Scene;
  const read = (one: Scene, file: string | undefined) =>
    readFileSync(join(scenes, one.name, file ?? "missing"), "utf8");
  const action = scene("an action fails");
  expect(action.error).toContain("no button Send");
  expect(action.error).toContain("fixture.e2e.ts:5:");
  // Before the test cleaned up after itself.
  expect(read(action, action.apps[0]?.screen)).toBe("picture of app: Save");
  expect(read(action, action.apps[0]?.page)).toBe("page of app");
  expect(read(action, action.apps[0]?.log)).toContain("app logged");
  const closed = scene("the app was closed by the time it shows");
  expect(closed.apps.map((app) => read(closed, app.screen))).toContain("picture of closed: Save");
  expect(output).toContain(join(scenes, "index.html"));
  expect(readFileSync(join(scenes, "index.html"), "utf8")).toContain("one is not two");
}, 60_000);

test("a run that passes clears the scenes of the one before", async () => {
  const { dir, scenes } = project(`test("passes", () => {});`);
  startScenes(scenes);
  writeFileSync(join(scenes, "run.json"), JSON.stringify({ pid: 2 ** 30 }));
  mkdirSync(join(scenes, "old"));
  expect((await finished(understudy(dir, "test"))).status).toBe(0);
  expect(existsSync(scenes)).toBe(false);
}, 60_000);

test("a held failure can be looked at and mended by hand, and its test goes on", async () => {
  const { dir, scenes } = project(`
const app = open();
test("sends", async () => {
  await button(app, "Send").click();
  await button(app, "Sent").click();
});
`);
  const run = understudy(dir, "test", "--hold");
  const over = finished(run);
  const held = async (text: string) => {
    for (let tries = 0; tries < 100; tries++) {
      const { output } = await finished(understudy(dir, "held"));
      if (output.includes(text)) return output;
      await Bun.sleep(100);
    }
    throw new Error(`never held: ${text}`);
  };
  try {
    expect(await held("no button Send")).toContain("fixture.e2e.ts > sends");
    expect((await finished(understudy(dir, "--held", "snapshot"))).output).toContain("page of app");
    writeFileSync(
      join(dir, "step.ts"),
      `export default async (app) => { await app.getByRole("button", { name: "+Send" }).click(); return "added"; };`,
    );
    expect((await finished(understudy(dir, "--held", "run", "step.ts"))).output).toContain("added");
    // The step passes now, and the next one is held in turn.
    expect((await finished(understudy(dir, "release", "--retry"))).output).toContain("no button Sent");
    expect((await finished(understudy(dir, "release"))).output).toContain("The tests are over.");
    const { status, output } = await over;
    expect(status).toBe(1);
    expect(output).toContain("Held: fixture.e2e.ts > sends");
    expect(scenesOf(scenes).map(({ error }) => error)).toEqual([expect.stringContaining("no button Sent")]);
    // The token of the app's endpoint does not stay behind.
    expect(readdirSync(join(scenes, scenesOf(scenes)[0]?.name as string))).not.toContain("session.json");
  } finally {
    run.kill();
  }
}, 60_000);

test("the scenes' directory is never one with other files", () => {
  const dir = mkdtempSync(join(tmpdir(), "understudy-scenes-"));
  made.push(dir);
  writeFileSync(join(dir, "notes.txt"), "mine");
  expect(() => startScenes(dir)).toThrow("holds other files");
  expect(existsSync(join(dir, "notes.txt"))).toBe(true);
});

test("an option's value is no file name", () => {
  expect(splitArguments(["reader", "-t", "turns a page", "--bail", "shelf"])).toEqual({
    filters: ["reader", "shelf"],
    options: ["--test-name-pattern=turns a page", "--bail"],
  });
});

test("--hold takes minutes", () => {
  expect(takeHoldArgument(["reader", "--hold"])).toEqual({ minutes: 30, rest: ["reader"] });
  expect(takeHoldArgument(["--hold=5", "--bail"])).toEqual({ minutes: 5, rest: ["--bail"] });
  expect(() => takeHoldArgument(["--hold=soon"])).toThrow("minutes");
});
