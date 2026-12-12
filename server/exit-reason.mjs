/**
 * Why an app went away.
 *
 * A closed socket says that the app is gone, not why. On a one-hour run the
 * difference decides the next step: LOW_MEMORY means the run needs less
 * memory, CRASH means a bug, USER_REQUESTED means someone (or an agent)
 * force-stopped it, and a process that is still alive means the socket
 * dropped while the app kept running (a reload, a network blip).
 *
 * Android 11 and later keep that record: `dumpsys activity exit-info <pkg>`
 * lists the last exits of a package with a reason. iOS simulators write a
 * crash report to the host's DiagnosticReports folder. Both are read on the
 * host, so nothing is needed in the app, and each degrades to "unknown"
 * rather than guessing.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const APP_ID = /^[A-Za-z0-9._-]+$/;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

/** How far a record may predate the disconnect and still be about it. The
 * record is written when the process dies, which is just before the socket
 * closes, but the two clocks are a device and a host. */
const RECORD_SLACK_MS = 60000;

/**
 * Parses `dumpsys activity exit-info <pkg>`, most recent first.
 *
 * Reasons are normalized to the ApplicationExitInfo constant names
 * (`USER REQUESTED` becomes `USER_REQUESTED`), and the label as printed is
 * kept next to them.
 */
export const parseExitInfo = (text) => {
  const records = [];
  const blocks = String(text ?? "").split(/ApplicationExitInfo #\d+:/).slice(1);
  for (const block of blocks) {
    const timestamp = /timestamp=(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)/.exec(block)?.[1] ?? null;
    const reason = /reason=(\d+) \(([^)]*)\)/.exec(block);
    const subreason = /subreason=(\d+) \(([^)]*)\)/.exec(block);
    const description = /description=(.*?) state=/.exec(block)?.[1] ?? null;
    records.push({
      timestamp,
      pid: Number(/\bpid=(\d+)/.exec(block)?.[1]) || null,
      process: /process=(\S+)/.exec(block)?.[1] ?? null,
      reasonCode: reason ? Number(reason[1]) : null,
      reason: reason ? reason[2].trim().replace(/\s+/g, "_") : null,
      reasonLabel: reason ? reason[2].trim() : null,
      subreason: subreason ? subreason[2].trim().replace(/\s+/g, "_") : null,
      importance: Number(/importance=(\d+)/.exec(block)?.[1]) || null,
      rss: /\brss=(\S+)/.exec(block)?.[1] ?? null,
      description: description && description !== "null" ? description : null,
    });
  }
  return records;
};

/**
 * "2026-12-09 15:44:41.969" on a device whose `date +%z` is "-0500" to an
 * epoch. The timestamp is printed in the DEVICE's local time, and the host
 * may sit in another zone, so the device's own offset is what converts it.
 */
export const deviceTimeToEpoch = (stamp, offset) => {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(String(stamp ?? ""));
  const zone = /^([+-])(\d{2}):?(\d{2})$/.exec(String(offset ?? "").trim());
  if (!match || !zone) return null;
  const [, y, mo, d, h, mi, s, frac] = match;
  const ms = frac ? Number(frac.padEnd(3, "0").slice(0, 3)) : 0;
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms);
  const sign = zone[1] === "-" ? -1 : 1;
  const offsetMs = sign * (Number(zone[2]) * 60 + Number(zone[3])) * 60000;
  return utc - offsetMs;
};

const textOf = (result) => new TextDecoder().decode(result?.bytes ?? new Uint8Array()).trim();

/**
 * Reads the most recent exit of `appId` on one Android device.
 *
 * Returns the record only when it belongs to this disconnect (written after
 * `since`, minus a small slack for the two clocks), plus whether the process
 * is still running, which is the other half of the answer: alive with no
 * fresh record means the socket dropped, not the app.
 */
export const probeAndroidExit = async ({ serial, appId, since }, runner) => {
  if (!SAFE_ID.test(String(serial ?? "")) || !APP_ID.test(String(appId ?? ""))) return null;
  const [dump, zone, pid] = await Promise.all([
    runner(["adb", "-s", serial, "shell", "dumpsys", "activity", "exit-info", appId], 8000),
    runner(["adb", "-s", serial, "shell", "date", "+%z"], 4000),
    runner(["adb", "-s", serial, "shell", "pidof", appId], 4000),
  ]);
  const processAlive = pid?.ok === true && /\d/.test(textOf(pid));
  const latest = parseExitInfo(textOf(dump))[0] ?? null;
  const at = latest ? deviceTimeToEpoch(latest.timestamp, textOf(zone)) : null;
  const fresh = latest && at !== null && at >= Number(since ?? 0) - RECORD_SLACK_MS;
  const base = { platform: "android", target: `adb:${serial}`, appId, processAlive };
  if (!fresh) {
    return {
      ...base,
      reason: processAlive ? "STILL_RUNNING" : null,
      source: processAlive ? "pidof" : null,
      note: processAlive
        ? "The app process is still running: the socket dropped (a reload, a network change, a hub restart), not the app."
        : dump?.ok === false
          ? `dumpsys activity exit-info failed: ${dump.error || "unknown error"} (needs Android 11 or later)`
          : "No exit record newer than this connection: the reason is unknown.",
    };
  }
  return {
    ...base,
    reason: latest.reason,
    reasonCode: latest.reasonCode,
    reasonLabel: latest.reasonLabel,
    subreason: latest.subreason,
    description: latest.description,
    pid: latest.pid,
    rss: latest.rss,
    at,
    source: "dumpsys activity exit-info",
  };
};

/** Where an iOS simulator's crash reports land on the host */
export const DIAGNOSTIC_REPORTS_DIR = join(homedir(), "Library", "Logs", "DiagnosticReports");

/**
 * The crash report an iOS simulator app left behind, if any.
 *
 * Simulator apps run as host processes, so their crash reports are written
 * to the host's DiagnosticReports folder as .ips files. The first line of an
 * .ips is a JSON header carrying the bundle id; the rest is the report, with
 * the exception type and signal.
 */
export const findIosCrashReport = ({ appId, since, dir = DIAGNOSTIC_REPORTS_DIR }) => {
  if (!APP_ID.test(String(appId ?? ""))) return null;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const floor = Number(since ?? 0) - RECORD_SLACK_MS;
  const candidates = entries
    .filter((name) => name.endsWith(".ips"))
    .map((name) => {
      const file = join(dir, name);
      try {
        return { file, modifiedAt: statSync(file).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((entry) => entry && entry.modifiedAt >= floor)
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
  for (const { file, modifiedAt } of candidates.slice(0, 20)) {
    let raw;
    try {
      raw = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    const newline = raw.indexOf("\n");
    let header;
    try {
      header = JSON.parse(newline === -1 ? raw : raw.slice(0, newline));
    } catch {
      continue;
    }
    if (header?.bundleID !== appId) continue;
    let exception = null;
    try {
      const body = JSON.parse(raw.slice(newline + 1));
      exception = body?.exception ? {
        type: body.exception.type ?? null,
        signal: body.exception.signal ?? null,
      } : null;
    } catch {
      // a report still being written, or an older text format
    }
    return {
      platform: "ios",
      appId,
      reason: "CRASH",
      exception,
      crashReport: file,
      at: modifiedAt,
      source: "DiagnosticReports",
    };
  }
  return null;
};
