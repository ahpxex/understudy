import { afterEach, expect, test } from "bun:test";
import { Endpoint, type RecordedStandIn, UnderstudyError } from "./endpoint";
import { PROTOCOL_VERSION, type SessionInfo } from "./session";
import { StandIns } from "./stand-ins";

/** A stand-in endpoint as the plugin serves it, keeping its state in memory. */
function fakePlugin(options: { routes?: boolean } = {}) {
  const requests: RecordedStandIn[] = [];
  const queued: Record<string, unknown[]> = {};
  const bodies: { path: string; body: unknown }[] = [];
  const server = Bun.serve({
    // Without it the port may be one another program holds on 127.0.0.1, which would then get the requests.
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.headers.get("authorization") !== "Bearer token") return new Response(null, { status: 401 });
      if (options.routes === false) {
        return Response.json(
          { error: { code: "understudy/not-found", message: `No route for ${path}` } },
          { status: 404 },
        );
      }
      const body = request.method === "POST" ? await request.json() : undefined;
      bodies.push({ path, body });
      switch (path) {
        case "/v1/stand-ins":
          return Response.json({
            requests,
            queued: Object.fromEntries(Object.entries(queued).map(([kind, answers]) => [kind, answers.length])),
          });
        case "/v1/stand-ins/queue": {
          const { kind, answer } = body as { kind: string; answer: unknown };
          (queued[kind] ??= []).push(answer);
          return new Response(null, { status: 204 });
        }
        case "/v1/stand-ins/respond": {
          const { id, answer } = body as { id: number; answer: unknown };
          const record = requests.find((request) => request.id === id);
          if (!record || record.status !== "pending") {
            return Response.json(
              { error: { code: "understudy/stand-in-answered", message: `Stand-in request ${id} no longer waits` } },
              { status: 409 },
            );
          }
          Object.assign(record, { status: "answered", answer });
          return new Response(null, { status: 204 });
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const session: SessionInfo = {
    version: PROTOCOL_VERSION,
    plugin: options.routes === false ? "0.1.1" : "0.2.0",
    pid: process.pid,
    port: server.port as number,
    token: "token",
    identifier: "com.example.app.e2e",
    isolated: true,
  };
  /** The app asks: a queued answer meets the request, else it waits. */
  const ask = (kind: string, request: unknown) => {
    const answers = queued[kind] ?? [];
    const answered = answers.length > 0;
    const answer = answered ? answers.shift() : null;
    requests.push({ id: requests.length, kind, request, status: answered ? "answered" : "pending", answer });
  };
  servers.push(server);
  return { standIns: new StandIns(new Endpoint(session), () => 1_000), ask, bodies, requests };
}

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

test("answers are queued per kind, and a cancel travels as null", async () => {
  const plugin = fakePlugin();
  await plugin.standIns.queue("dialog.open", ["/books/a.epub"]);
  await plugin.standIns.queue("dialog.save", null);
  expect(plugin.bodies).toEqual([
    { path: "/v1/stand-ins/queue", body: { kind: "dialog.open", answer: ["/books/a.epub"] } },
    { path: "/v1/stand-ins/queue", body: { kind: "dialog.save", answer: null } },
  ]);
});

test("waitForRequest returns each request of its kind once, in order", async () => {
  const plugin = fakePlugin();
  await plugin.standIns.queue("dialog.open", ["/a"]);
  plugin.ask("dialog.save", { defaultPath: "out.txt" });
  plugin.ask("dialog.open", { multiple: true });
  setTimeout(() => plugin.ask("dialog.open", { directory: true }), 50);

  const first = await plugin.standIns.waitForRequest("dialog.open");
  expect(first).toMatchObject({ kind: "dialog.open", request: { multiple: true }, status: "answered", answer: ["/a"] });
  const second = await plugin.standIns.waitForRequest("dialog.open");
  expect(second).toMatchObject({ request: { directory: true }, status: "pending", answer: null });

  await plugin.standIns.respond(second, ["/folder"]);
  expect(plugin.requests[2]).toMatchObject({ status: "answered", answer: ["/folder"] });
  expect((await plugin.standIns.requests("dialog.save")).map((request) => request.request)).toEqual([
    { defaultPath: "out.txt" },
  ]);
});

test("waitForRequest times out when the app asks nothing", async () => {
  const plugin = fakePlugin();
  const error = await plugin.standIns.waitForRequest("dialog.message", { timeout: 60 }).catch((error) => error);
  expect(error).toBeInstanceOf(UnderstudyError);
  expect(error.message).toBe("The app made no dialog.message request within 60 ms");
});

test("responding to a request that no longer waits fails with the plugin's code", async () => {
  const plugin = fakePlugin();
  await plugin.standIns.queue("dialog.message", true);
  plugin.ask("dialog.message", { message: "Delete?" });
  const error = await plugin.standIns.respond(0, false).catch((error) => error);
  expect(error).toMatchObject({ code: "understudy/stand-in-answered" });
});

test("a plugin without stand-ins is named with its version", async () => {
  const plugin = fakePlugin({ routes: false });
  const error = await plugin.standIns.queue("dialog.open", null).catch((error) => error);
  expect(error).toMatchObject({
    code: "understudy/unsupported",
    message: "tauri-plugin-understudy 0.1.1 has no stand-ins; they need 0.2.0 or later",
  });
});
