import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PROTOCOL_VERSION, parseSession } from "./session";

const driver = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

const session = {
  version: PROTOCOL_VERSION,
  plugin: "0.1.0",
  pid: 1,
  port: 4000,
  token: "t",
  identifier: "a",
  isolated: false,
};

test("a session in this driver's protocol parses", () => {
  expect(parseSession(JSON.stringify(session), "session.json")).toEqual(session);
});

test("a session in another protocol names the plugin and the driver with their versions", () => {
  const other = JSON.stringify({ ...session, version: PROTOCOL_VERSION + 1, plugin: "0.9.0" });
  expect(() => parseSession(other, "session.json")).toThrow(
    `session.json was written by tauri-plugin-understudy 0.9.0, which speaks Understudy protocol ${PROTOCOL_VERSION + 1}; ${driver.name} ${driver.version} speaks protocol ${PROTOCOL_VERSION}.`,
  );
});

test("a session without its endpoint is malformed", () => {
  expect(() => parseSession(JSON.stringify({ ...session, port: undefined }), "session.json")).toThrow(
    "Malformed Understudy session in session.json",
  );
});
