/**
 * Two hubs, one phone: the device-side port is a single slot, and repairing
 * routes must never take it away from the other project.
 */
import { describe, it, expect } from "vitest";
// @ts-expect-error - plain ESM module, no types
import { parseReverseList, repairAdbRoutes } from "../server/native.mjs";

type Result = { ok: boolean; bytes: Uint8Array; error: string };
const out = (text: string): Result => ({ ok: true, bytes: new TextEncoder().encode(text), error: "" });

/** A fake adb holding a route table, recording every rewrite */
const fakeAdb = (listing: string) => {
  const writes: string[][] = [];
  const runner = async (argv: string[]): Promise<Result> => {
    if (argv.includes("--list")) return out(listing);
    writes.push(argv);
    return out("");
  };
  return { runner, writes };
};

const noHub = async () => null;
const notListening = async () => false;

describe("parseReverseList", () => {
  it("reads the device port and the host port of every route", () => {
    expect(parseReverseList("UsbFfs tcp:8973 tcp:8974\n(reverse) tcp:8081 tcp:8081\n\n")).toEqual([
      { devicePort: 8973, hostPort: 8974 },
      { devicePort: 8081, hostPort: 8081 },
    ]);
    expect(parseReverseList("")).toEqual([]);
  });
});

describe("repairAdbRoutes", () => {
  it("leaves a device port routed to another live hub alone, naming that hub", async () => {
    const adb = fakeAdb("UsbFfs tcp:8973 tcp:8974\n");
    const result = await repairAdbRoutes({ target: "adb:RFGYB4BN3EW", ports: [8973] }, adb.runner, {
      hubPort: 8975,
      probeHub: async (port: number) => (port === 8974 ? { port, name: "other-app", directory: "/work/other-app", identity: [] } : null),
      isPortListening: notListening,
    });
    expect(result.ok).toBe(false);
    expect(result.routes[0]).toMatchObject({
      port: 8973,
      ok: false,
      reason: "route-in-use",
      route: "tcp:8973 -> tcp:8974",
      owner: { port: 8974, directory: "/work/other-app" },
    });
    expect(result.routes[0].hint).toMatch(/\/work\/other-app/);
    expect(result.routes[0].hint).toMatch(/EXPO_PUBLIC_RN_DEVTOOLS_PORT=8975/);
    expect(adb.writes).toEqual([]);
  });

  it("also protects a route to a process that is listening but is not a hub", async () => {
    const adb = fakeAdb("UsbFfs tcp:8081 tcp:8082\n");
    const result = await repairAdbRoutes({ target: "adb:X1", ports: [8081] }, adb.runner, {
      probeHub: noHub,
      isPortListening: async () => true,
    });
    expect(result.routes[0]).toMatchObject({ ok: false, reason: "route-in-use" });
    expect(adb.writes).toEqual([]);
  });

  it("replaces a route to nothing, and says what it replaced", async () => {
    const adb = fakeAdb("UsbFfs tcp:8973 tcp:8979\n");
    const result = await repairAdbRoutes({ target: "adb:X1", ports: [8973] }, adb.runner, {
      probeHub: noHub,
      isPortListening: notListening,
    });
    expect(result.ok).toBe(true);
    expect(result.routes[0]).toEqual({ port: 8973, ok: true, replaced: "tcp:8979" });
    expect(adb.writes).toEqual([["adb", "-s", "X1", "reverse", "tcp:8973", "tcp:8973"]]);
  });

  it("overwrites a route in use only when forced", async () => {
    const adb = fakeAdb("UsbFfs tcp:8973 tcp:8974\n");
    const result = await repairAdbRoutes({ target: "adb:X1", ports: [8973], force: true }, adb.runner, {
      probeHub: async (port: number) => ({ port, name: "other", directory: "/work/other", identity: [] }),
      isPortListening: notListening,
    });
    expect(result.ok).toBe(true);
    expect(adb.writes).toHaveLength(1);
  });

  it("always writes symmetric routes, and rewrites a symmetric one without probing", async () => {
    const adb = fakeAdb("UsbFfs tcp:8081 tcp:8081\n");
    let probed = false;
    const result = await repairAdbRoutes({ target: "adb:X1", ports: [8081, 8974] }, adb.runner, {
      probeHub: async () => { probed = true; return null; },
      isPortListening: notListening,
    });
    expect(result.ok).toBe(true);
    expect(probed).toBe(false);
    expect(adb.writes).toEqual([
      ["adb", "-s", "X1", "reverse", "tcp:8081", "tcp:8081"],
      ["adb", "-s", "X1", "reverse", "tcp:8974", "tcp:8974"],
    ]);
  });

  it("warns about a foreign device port routed to this hub, the setup that caused the collision", async () => {
    const adb = fakeAdb("UsbFfs tcp:8973 tcp:8974\n");
    const result = await repairAdbRoutes({ target: "adb:RFGYB4BN3EW", ports: [8974] }, adb.runner, {
      hubPort: 8974,
      probeHub: noHub,
      isPortListening: notListening,
    });
    expect(result.ok).toBe(true);
    expect(result.warnings?.[0]).toMatch(/Device port 8973 is routed to this hub/);
    expect(result.warnings?.[0]).toMatch(/reverse --remove tcp:8973/);
  });
});
