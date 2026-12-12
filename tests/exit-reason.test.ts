/**
 * Why an app went away: Android exit-info parsing, device clock conversion,
 * the freshness rule, and iOS simulator crash reports.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error - plain ESM module, no types
import { parseExitInfo, deviceTimeToEpoch, probeAndroidExit, findIosCrashReport } from "../server/exit-reason.mjs";

// Verbatim from a Galaxy A16 on Android 16
const DUMP = `ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)
Last Timestamp of Persistence Into Persistent Storage: 2026-12-11 20:36:53.474
  package: ht.vizionkreyol.app.dev
    Historical Process Exit for uid=10415
        ApplicationExitInfo #0:
          timestamp=2026-12-09 15:44:41.969 pid=22782 realUid=10415 packageUid=10415 definingUid=10415 user=0
          process=ht.vizionkreyol.app.dev reason=3 (LOW_MEMORY) subreason=0 (UNKNOWN) status=0
          importance=400 pss=0.00 rss=199MB description=null state=empty trace=null
        ApplicationExitInfo #1:
          timestamp=2026-12-03 21:41:26.644 pid=19759 realUid=10415 packageUid=10415 definingUid=10415 user=0
          process=ht.vizionkreyol.app.dev reason=10 (USER REQUESTED) subreason=21 (FORCE STOP) status=0
          importance=100 pss=0.00 rss=610MB description=stop ht.vizionkreyol.app.dev due to from pid 4296 state=empty trace=null
`;

type Runner = (argv: string[], timeoutMs?: number) => Promise<{ ok: boolean; bytes: Uint8Array; error: string }>;
const out = (text: string, ok = true) => ({ ok, bytes: new TextEncoder().encode(text), error: ok ? "" : text });

const fakeAdb = (answers: { dump?: string; zone?: string; pid?: string | null; dumpFails?: boolean }): Runner =>
  async (argv) => {
    const command = argv.slice(3).join(" ");
    if (command.startsWith("shell dumpsys")) return answers.dumpFails ? out("unknown command", false) : out(answers.dump ?? "");
    if (command.startsWith("shell date")) return out(answers.zone ?? "-0500");
    if (command.startsWith("shell pidof")) return answers.pid ? out(answers.pid) : out("", false);
    return out("", false);
  };

describe("parseExitInfo", () => {
  it("reads every record, most recent first, with normalized reasons", () => {
    const records = parseExitInfo(DUMP);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      timestamp: "2026-12-09 15:44:41.969",
      pid: 22782,
      process: "ht.vizionkreyol.app.dev",
      reasonCode: 3,
      reason: "LOW_MEMORY",
      subreason: "UNKNOWN",
      importance: 400,
      rss: "199MB",
      description: null,
    });
    // Printed with a space, named with an underscore by the platform
    expect(records[1].reason).toBe("USER_REQUESTED");
    expect(records[1].reasonLabel).toBe("USER REQUESTED");
    expect(records[1].subreason).toBe("FORCE_STOP");
    expect(records[1].description).toBe("stop ht.vizionkreyol.app.dev due to from pid 4296");
  });

  it("returns nothing for a package with no history or an empty dump", () => {
    expect(parseExitInfo("")).toEqual([]);
    expect(parseExitInfo("ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)\n")).toEqual([]);
  });
});

describe("deviceTimeToEpoch", () => {
  it("converts the device's local time with the device's own offset", () => {
    expect(deviceTimeToEpoch("2026-12-09 15:44:41.969", "-0500")).toBe(Date.UTC(2026, 11, 9, 20, 44, 41, 969));
    expect(deviceTimeToEpoch("2026-12-09 15:44:41", "+0100")).toBe(Date.UTC(2026, 11, 9, 14, 44, 41));
  });

  it("refuses what it cannot read rather than guessing a zone", () => {
    expect(deviceTimeToEpoch("2026-12-09 15:44:41", "")).toBeNull();
    expect(deviceTimeToEpoch("yesterday", "-0500")).toBeNull();
  });
});

describe("probeAndroidExit", () => {
  const killedAt = Date.UTC(2026, 11, 9, 20, 44, 41, 969);

  it("reports the reason of an exit that happened during this connection", async () => {
    const exit = await probeAndroidExit(
      { serial: "RFGYB4BN3EW", appId: "ht.vizionkreyol.app.dev", since: killedAt - 3600000 },
      fakeAdb({ dump: DUMP })
    );
    expect(exit).toMatchObject({
      reason: "LOW_MEMORY",
      reasonCode: 3,
      pid: 22782,
      at: killedAt,
      processAlive: false,
      target: "adb:RFGYB4BN3EW",
      source: "dumpsys activity exit-info",
    });
  });

  it("does not blame an old record for a new disconnect", async () => {
    const exit = await probeAndroidExit(
      { serial: "RFGYB4BN3EW", appId: "ht.vizionkreyol.app.dev", since: killedAt + 3600000 },
      fakeAdb({ dump: DUMP })
    );
    expect(exit?.reason).toBeNull();
    expect(exit?.note).toMatch(/unknown/);
  });

  it("says the app is still running when the socket dropped but the process did not", async () => {
    const exit = await probeAndroidExit(
      { serial: "RFGYB4BN3EW", appId: "ht.vizionkreyol.app.dev", since: killedAt + 3600000 },
      fakeAdb({ dump: DUMP, pid: "31337" })
    );
    expect(exit).toMatchObject({ reason: "STILL_RUNNING", processAlive: true, source: "pidof" });
  });

  it("explains a device too old for exit-info", async () => {
    const exit = await probeAndroidExit(
      { serial: "emulator-5554", appId: "com.example.app", since: 0 },
      fakeAdb({ dumpFails: true })
    );
    expect(exit?.reason).toBeNull();
    expect(exit?.note).toMatch(/Android 11/);
  });

  it("refuses unsafe ids before reaching the shell", async () => {
    const runner = fakeAdb({ dump: DUMP });
    expect(await probeAndroidExit({ serial: "x;rm", appId: "com.example.app", since: 0 }, runner)).toBeNull();
    expect(await probeAndroidExit({ serial: "emulator-5554", appId: "a b", since: 0 }, runner)).toBeNull();
  });
});

describe("findIosCrashReport", () => {
  const writeReport = (dir: string, name: string, bundleID: string, ageMs = 0) => {
    const file = join(dir, name);
    writeFileSync(file, `${JSON.stringify({ app_name: "Demo", bundleID, bug_type: "309" })}\n${JSON.stringify({ exception: { type: "EXC_CRASH", signal: "SIGABRT" } })}`);
    const when = (Date.now() - ageMs) / 1000;
    utimesSync(file, when, when);
    return file;
  };

  it("finds the report of this app written since the connection started", () => {
    const dir = mkdtempSync(join(tmpdir(), "rn-devtools-ips-"));
    writeReport(dir, "Other-2026.ips", "com.other.app");
    const mine = writeReport(dir, "Demo-2026.ips", "com.example.demo");
    const report = findIosCrashReport({ appId: "com.example.demo", since: Date.now() - 10000, dir });
    expect(report).toMatchObject({
      reason: "CRASH",
      crashReport: mine,
      exception: { type: "EXC_CRASH", signal: "SIGABRT" },
    });
  });

  it("ignores reports older than the connection", () => {
    const dir = mkdtempSync(join(tmpdir(), "rn-devtools-ips-"));
    writeReport(dir, "Demo-old.ips", "com.example.demo", 3600000);
    expect(findIosCrashReport({ appId: "com.example.demo", since: Date.now() - 1000, dir })).toBeNull();
  });

  it("answers null when the folder does not exist", () => {
    expect(findIosCrashReport({ appId: "com.example.demo", since: 0, dir: "/nonexistent/folder" })).toBeNull();
  });
});
