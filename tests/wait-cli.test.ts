/**
 * `rn-devtools-hub wait`: chained wait_for_event calls that carry the
 * cursor forward, with exit codes a shell can branch on.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error - plain ESM module, no types
import { parseWaitArgs, runWaitCommand, WAIT_EXIT } from "../src/cli/wait.mjs";

type Call = { name: string; args: Record<string, unknown> };
type Answer = (call: Call) => { value: unknown; isError?: boolean };

/** A hub that serves `cwd` and answers each tool call through `answer` */
const fakeHub = (cwd: string, answer: Answer) => {
  const calls: Call[] = [];
  const fetchImpl = async (_url: string, init: { body: string }) => {
    const message = JSON.parse(init.body);
    const call = { name: message.params.name, args: message.params.arguments };
    calls.push(call);
    const reply = call.name === "list_devices"
      ? { value: { project: { directory: cwd }, devices: [{ id: "d1", appName: "demo", connected: true }] } }
      : answer(call);
    return new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: JSON.stringify(reply.value) }], ...(reply.isError ? { isError: true } : {}) },
    }));
  };
  return { calls, fetchImpl };
};

const project = () => realpathSync(mkdtempSync(join(tmpdir(), "rn-devtools-wait-")));
const quiet = { report: () => {} };

describe("parseWaitArgs", () => {
  it("reads the flags of the long-run use case", () => {
    expect(parseWaitArgs(["--device", "s-a16", "--type", "console", "--contains", "[Batch] done", "--timeout", "3600", "--since", "12832", "--fail-on-disconnect"]))
      .toMatchObject({ deviceId: "s-a16", type: "console", contains: "[Batch] done", timeoutSeconds: 3600, since: 12832, failOnDisconnect: true });
  });

  it("refuses a wait with nothing to wait for, and malformed numbers", () => {
    expect(() => parseWaitArgs([])).toThrow(/--type, --contains/);
    expect(() => parseWaitArgs(["--type", "console", "--timeout", "soon"])).toThrow(/--timeout/);
    expect(() => parseWaitArgs(["--type", "console", "--since", "-1"])).toThrow(/--since/);
    expect(() => parseWaitArgs(["--type"])).toThrow(/needs a value/);
  });
});

describe("runWaitCommand", () => {
  it("prints the matching event and exits 0", async () => {
    const cwd = project();
    const lines: string[] = [];
    const hub = fakeHub(cwd, (call) => call.name === "get_events_since"
      ? { value: { cursor: 40 } }
      : { value: { timedOut: false, cursor: 42, event: { seq: 42, type: "console", payload: { args: ["[Batch] done"] } } } });
    const code = await runWaitCommand(["--port", "8973", "--contains", "[Batch] done"], { cwd, fetchImpl: hub.fetchImpl, write: (line: string) => lines.push(line), ...quiet });
    expect(code).toBe(WAIT_EXIT.match);
    expect(JSON.parse(lines[0]).seq).toBe(42);
    const wait = hub.calls.find((call) => call.name === "wait_for_event");
    expect(wait?.args).toMatchObject({ deviceId: "d1", since: 40, payloadContains: "[Batch] done" });
  });

  it("carries the cursor from one call to the next, so nothing between calls is missed", async () => {
    const cwd = project();
    let round = 0;
    const hub = fakeHub(cwd, (call) => {
      if (call.name !== "wait_for_event") return { value: { cursor: 0 } };
      round += 1;
      return round < 3
        ? { value: { timedOut: true, cursor: round * 100, event: null } }
        : { value: { timedOut: false, cursor: 301, event: { seq: 301, type: "console" } } };
    });
    const code = await runWaitCommand(["--port", "8973", "--type", "console", "--since", "7"], { cwd, fetchImpl: hub.fetchImpl, write: () => {}, ...quiet });
    expect(code).toBe(WAIT_EXIT.match);
    expect(hub.calls.filter((call) => call.name === "wait_for_event").map((call) => call.args.since)).toEqual([7, 100, 200]);
  });

  it("exits 2 at the deadline and prints the cursor to resume from", async () => {
    const cwd = project();
    let clock = 0;
    const lines: string[] = [];
    const hub = fakeHub(cwd, (call) => {
      if (call.name === "wait_for_event") {
        clock += 60000;
        return { value: { timedOut: true, cursor: 55, event: null } };
      }
      return { value: { cursor: 50 } };
    });
    const code = await runWaitCommand(["--port", "8973", "--type", "console", "--timeout", "100"], { cwd, fetchImpl: hub.fetchImpl, now: () => clock, write: (line: string) => lines.push(line), ...quiet });
    expect(code).toBe(WAIT_EXIT.timeout);
    expect(JSON.parse(lines[0])).toEqual({ timedOut: true, deviceId: "d1", cursor: 55 });
  });

  it("exits 3 when the app goes away, with the reason", async () => {
    const cwd = project();
    const lines: string[] = [];
    const hub = fakeHub(cwd, (call) => call.name === "wait_for_event"
      ? { isError: true, value: { ok: false, code: "device-disconnected", disconnected: true, cursor: 900, event: { seq: 900, type: "device.disconnected" }, exit: { reason: "LOW_MEMORY" } } }
      : { value: { cursor: 10 } });
    const code = await runWaitCommand(["--port", "8973", "--type", "console", "--fail-on-disconnect"], { cwd, fetchImpl: hub.fetchImpl, write: (line: string) => lines.push(line), ...quiet });
    expect(code).toBe(WAIT_EXIT.disconnected);
    expect(JSON.parse(lines[0])).toMatchObject({ disconnected: true, exit: { reason: "LOW_MEMORY" } });
    expect(hub.calls.find((call) => call.name === "wait_for_event")?.args.failOnDisconnect).toBe(true);
  });

  it("fails loudly when no hub serves this project", async () => {
    const fetchImpl = async () => { throw new Error("connection refused"); };
    await expect(runWaitCommand(["--port", "8973", "--type", "console"], { cwd: project(), fetchImpl, ...quiet })).rejects.toThrow(/No rn-devtools-hub/);
  });
});
