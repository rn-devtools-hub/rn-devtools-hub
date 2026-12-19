/**
 * Devtools hub: WebSocket server + web dashboard.
 *
 * Launch:  bun devtools/server/server.mjs  [--port 8973]
 *
 * Roles:
 * - Devices (client SDK) connect and stream their events
 * - Dashboards (browser) connect and receive the live stream
 * - The hub keeps a per-device history for dashboards that join late
 * - Dashboard commands (e.g. SQLite query) are relayed to the device
 *
 * Zero dependencies. Runs on Bun or on Node: server/runtime.mjs papers
 * over the difference, including the WebSocket server Node does not have.
 */

import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve, sep, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { serve, spawn, which } from "./runtime.mjs";
import { NATIVE_TOOLS, handleNativeTool, runCommand, listTargets, getNativeLogs, screenshotNative, parseReverseList, probeHub, repairAdbRoutes } from "./native.mjs";
import { DEFAULT_WEB_DEVICE, isWebTarget, serveWebPreviewSdk, startWebPreview, stopWebPreview, webMirrorFrame, webMirrorInput, webMirrorSources } from "./webpreview.mjs";
import { probeAndroidExit, findIosCrashReport } from "./exit-reason.mjs";
import { PROJECT_TOOL, projectContext } from "./project.mjs";
import { A11Y_TOOLS, parseAndroidA11y, parseIosA11y, crossCheck } from "./a11y.mjs";
import { BUILD_TOOL, runBuild } from "./build.mjs";
import { upgradeTreeSources, upgradeSource, upgradeSources, isLocalNetwork } from "./symbolicate.mjs";
import { ASSERT_TOOL, runAssert } from "./assert.mjs";
import { SESSION_TOOLS, handleSessionTool, openSession, appendEvents, pruneSessions, readSessionEvents } from "./session.mjs";
import { VISUAL_TOOLS, writeBaseline, readBaseline, baselineTakenAt, decodePng, diffImages, explainDiff, changesSince } from "./visual.mjs";
import { FLOW_TOOLS, createRecorder, startRecording, stopRecording, recordAct, buildFlow, needsRecordedVariable, renderFlowText, renderFlowMcp } from "./flow.mjs";
import { HUBFLOW_TOOLS, durableFlowFromRecorded, listHubflowCatalog, proposeHubflowRepair, readHubflow, resolveHubflowArtifact, resolveHubflowPath, runHubflow, selectNativeFailureLogs, writeHubflow } from "./hubflow.mjs";
import { readInstrumentation, explainEmptyNetwork, explainEmptyRegistry, describeCapabilities, assertionCapture } from "./instrumentation.mjs";
import { declaredError, errorEnvelope } from "./errors.mjs";
import { dashboardLink, dashboardAnnouncement } from "./dashboard-link.mjs";
import { STORE_SHOT_TOOL, captureStoreScreenshots } from "./storeshots.mjs";
import { createToolLog, recordToolCall, summarizeTools, readEmptiness, readScreenshotPolicy, screenshotAdvice, PIXEL_TOOLS } from "./tools.mjs";
import { createPluginHost, LIST_PLUGINS_TOOL } from "./plugins.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Host project root (the hub is launched from the root: bun run devtools)
const PROJECT_ROOT = process.cwd();
/** Read once: it names the project every answer from this hub is about */
const PROJECT_NAME = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf-8"));
    return pkg.name ?? PROJECT_ROOT.split(sep).pop() ?? null;
  } catch {
    return PROJECT_ROOT.split(sep).pop() ?? null;
  }
})();

/**
 * Every name this project goes by, as declared on disk.
 *
 * Two hubs on one Mac serve two projects, and an app that reached the
 * wrong one has to be recognized before it can be sent to the right one.
 * The app announces its appName (and its bundle id when it can read it);
 * the project declares a package name, an Expo name and slug, and native
 * ids. Static files only: app.config.js is code and is not evaluated.
 */
const readExpoConfig = () => {
  try {
    const config = JSON.parse(readFileSync(join(PROJECT_ROOT, "app.json"), "utf-8"));
    return config?.expo ?? config ?? {};
  } catch {
    return {};
  }
};
const PROJECT_EXPO = readExpoConfig();
const PROJECT_APP_IDS = {
  android: typeof PROJECT_EXPO?.android?.package === "string" ? PROJECT_EXPO.android.package : null,
  ios: typeof PROJECT_EXPO?.ios?.bundleIdentifier === "string" ? PROJECT_EXPO.ios.bundleIdentifier : null,
};
const PROJECT_IDENTITY = [...new Set(
  [PROJECT_NAME, PROJECT_EXPO?.name, PROJECT_EXPO?.slug, PROJECT_APP_IDS.android, PROJECT_APP_IDS.ios, PROJECT_ROOT.split(sep).pop()]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim())
)];

/** "VizyonKreyol", "vizyon-kreyol" and "@scope/vizyon_kreyol" are one name */
const normalizeIdentity = (value) => String(value ?? "").toLowerCase().replace(/^@[^/]+\//, "").replace(/[^a-z0-9]/g, "");
const identityMatches = (identity, hints) => {
  const known = new Set(identity.map(normalizeIdentity).filter((value) => value.length >= 3));
  return hints.some((hint) => {
    const normalized = normalizeIdentity(hint);
    return normalized.length >= 3 && known.has(normalized);
  });
};

/**
 * The hub's own version, read from the package next to server/. An MCP client
 * shows this in its handshake log, so a hardcoded literal silently reports a
 * version that stopped being true at the first release.
 */
const HUB_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const DEFAULT_PORT = 8973;
/** Last port the automatic search will try before giving up */
const LAST_FALLBACK_PORT = 8982;

/**
 * An explicit --port is an instruction, not a preference.
 *
 * When the user names a port, a hub that quietly moves elsewhere is worse
 * than one that refuses to start: the app is configured for THAT port. The
 * two cases are therefore kept apart, and the port actually bound is
 * announced either way.
 */
const EXPLICIT_PORT = (() => {
  const index = process.argv.indexOf("--port");
  if (index === -1) return null;
  const raw = process.argv[index + 1];
  const value = Number(raw);
  if (Number.isInteger(value) && value > 0 && value < 65536) return value;
  /**
   * A malformed --port used to fall back to "no explicit port at all",
   * which turned an instruction into a preference: the hub took 8973, and
   * the automatic fallback with it, while the user believed they had
   * pinned a port and the app was configured for one. Refusing is the only
   * answer that cannot be misread.
   */
  console.error("");
  console.error(`  rn-devtools-hub: --port needs a number between 1 and 65535 (got ${raw === undefined ? "nothing" : `"${raw}"`}).`);
  console.error("  Omit --port to take 8973, or the next free port up to 8982.");
  console.error("");
  process.exit(1);
})();
const PORT = EXPLICIT_PORT ?? DEFAULT_PORT;
/** The port the hub really bound, which is what every answer must report */
let activePort = PORT;

/**
 * Where this project's hub is listening, for whoever comes looking.
 *
 * The stdio bridge, and anything else started from the project root, knew
 * exactly one port: the default. A hub that fell back to another one was
 * therefore invisible to its own bridge, which would start a SECOND hub,
 * on a third port, against the same project. A file in the project says
 * where the hub really is; `.rn-devtools/` is already gitignored and
 * already holds the sessions.
 *
 * The token is deliberately NOT written: it is the only thing protecting
 * the dashboard, and a file readable by every process on the machine is
 * not where it belongs.
 */
const DISCOVERY_DIR = join(PROJECT_ROOT, ".rn-devtools");
const DISCOVERY_FILE = join(DISCOVERY_DIR, "hub.json");

/** Signal 0 asks the OS whether a pid exists without touching it. EPERM
 * means it exists and belongs to someone else, which is still alive. */
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

/** The hub already registered for this project, if it is still running */
const registeredHub = () => {
  try {
    const written = JSON.parse(readFileSync(DISCOVERY_FILE, "utf-8"));
    return written.pid !== process.pid && pidAlive(written.pid) ? written : null;
  } catch {
    return null; // no file, or a half-written one
  }
};

const writeDiscoveryFile = (port) => {
  /**
   * Two hubs on the SAME project: the second one used to take the file
   * over, and the stdio bridge then went to the hub the app is not
   * connected to. The device is attached to one process, not to a
   * directory, so the first hub keeps the registration until it exits.
   */
  const incumbent = registeredHub();
  if (incumbent) return { written: false, pid: incumbent.pid, port: incumbent.port };
  try {
    mkdirSync(DISCOVERY_DIR, { recursive: true });
    // Same self-ignoring marker the sessions use: the directory must never
    // reach a commit, with or without the project's cooperation
    const marker = join(DISCOVERY_DIR, ".gitignore");
    if (!existsSync(marker)) {
      writeFileSync(marker, "# Local devtools artifacts, never committed\n*\n");
    }
    writeFileSync(
      DISCOVERY_FILE,
      `${JSON.stringify({ port, pid: process.pid, project: PROJECT_NAME, startedAt: Date.now() }, null, 2)}\n`
    );
    return { written: true, pid: process.pid, port };
  } catch {
    // Discovery is a convenience: an unwritable project must not stop the hub
    return { written: false, pid: null, port: null };
  }
};

const removeDiscoveryFile = () => {
  try {
    const written = JSON.parse(readFileSync(DISCOVERY_FILE, "utf-8"));
    // Only remove our own: another hub may have taken the port since
    if (written.pid === process.pid) unlinkSync(DISCOVERY_FILE);
  } catch {
    // already gone, or never written
  }
};

process.on("exit", removeDiscoveryFile);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    removeDiscoveryFile();
    process.exit(0);
  });
}

const HISTORY_LIMIT_PER_DEVICE = 3000;
/**
 * A device with no stable id that has been gone this long is dropped from
 * the table. Its session file stays on disk. Without this, one phone and
 * one app accumulated d1 to d32 over two weeks of restarts, and every
 * listing made an agent pick the live one out of the ghosts.
 */
const GHOST_DEVICE_TTL_MS = 30 * 60 * 1000;
/** Android writes the exit record as the process dies, which can trail the
 * socket close by a moment */
const EXIT_PROBE_DELAY_MS = 1500;
const EXIT_PROBE_RETRY_MS = 2500;
/** How long wait_for_event holds a disconnect answer for its reason */
const EXIT_WAIT_MS = 7000;
/** RN_DEVTOOLS_REDIRECT=off keeps every app on this hub, whatever it is */
const REDIRECT_ENABLED = String(process.env.RN_DEVTOOLS_REDIRECT ?? "").toLowerCase() !== "off";
const MCP_PROTOCOL_VERSION = "2025-11-25";
const MCP_COMMAND_TIMEOUT_MS = 8000;
// Some device commands are structurally slower than reading a prop:
// mounting a preview under the app's providers, measuring a whole
// subtree, restoring a store. A single ceiling for every command caps
// the feature instead of protecting the hub, so the slow ones declare
// their own budget.
const COMMAND_TIMEOUT_MS = {
  "ui.tree": 20000,
  "ui.query": 15000,
  "ui.act": 15000,
  "preview.render": 30000,
  "preview.unmount": 10000,
  "state.get": 15000,
  "state.set": 15000,
  "context.runtime": 10000,
  "time.control": 10000,
  "network.mock": 10000,
};
const MAX_COMMAND_TIMEOUT_MS = 120000;
const HUB_TOKEN = process.env.RN_DEVTOOLS_TOKEN || crypto.randomUUID().replaceAll("-", "");
const currentDashboard = () => dashboardLink({ projectName: PROJECT_NAME, port: activePort, token: HUB_TOKEN });

/** @type {Map<string, {ws: any, appName: string, deviceName: string, connectedAt: number, history: any[]}>} */
const devices = new Map();
/** @type {Set<any>} */
const dashboards = new Set();
/** @type {Map<string, {resolve: (value: any) => void, timer: ReturnType<typeof setTimeout>}>} */
const pendingMcpCommands = new Map();
/** Long-poll waiters for wait_for_event (agents waiting on a device event)
 * @type {Set<{deviceId: string, match: (event: any) => boolean, resolve: (event: any) => void, timer: ReturnType<typeof setTimeout>}>} */
const eventWaiters = new Set();

const notifyEventWaiters = (deviceId, events) => {
  for (const waiter of eventWaiters) {
    // deviceId null = any device (used by session_start, which waits
    // for the app it just launched to connect)
    if (waiter.deviceId !== null && waiter.deviceId !== deviceId) continue;
    const hit = events.find((event) => {
      try { return waiter.match(event, deviceId); } catch { return false; }
    });
    if (hit) {
      clearTimeout(waiter.timer);
      eventWaiters.delete(waiter);
      waiter.resolve(hit);
    }
  }
};

let nextDeviceId = 1;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const pushHistory = (device, events) => {
  device.history.push(...events);
  if (device.history.length > HISTORY_LIMIT_PER_DEVICE) {
    device.history.splice(0, device.history.length - HISTORY_LIMIT_PER_DEVICE);
  }
};

/**
 * An event the HUB observed about a device, on that device's own bus.
 *
 * The bus is what wait_for_event, get_events_since and the session file
 * read. An app being killed was only a console line on the hub and a
 * dashboard refresh, so an agent waiting on a one-hour run learned of it
 * when its timeout expired, or never.
 */
const emitHubEvent = (deviceId, type, payload) => {
  const device = devices.get(deviceId);
  const event = { id: 0, type, ts: Date.now(), source: "hub", payload };
  if (device) {
    device.lastSeq = device.lastSeq ?? 0;
    event.seq = ++device.lastSeq;
    pushHistory(device, [event]);
    appendEvents(device.sessionFile, [event]);
    notifyEventWaiters(deviceId, [event]);
  }
  broadcastToDashboards({ kind: "events", deviceId: deviceId ?? null, events: [event] });
  return event;
};

/** Where each app was last launched by this hub (appId to target), so the
 * reason an app went away is looked up on the device it runs on */
const launchedTargets = new Map();

const isConnected = (device) => device?.ws?.readyState === 1;

const pruneGhostDevices = (now = Date.now()) => {
  let removed = 0;
  for (const [id, device] of devices) {
    if (device.stableId || isConnected(device) || !device.disconnectedAt) continue;
    if (now - device.disconnectedAt < GHOST_DEVICE_TTL_MS) continue;
    devices.delete(id);
    removed += 1;
  }
  if (removed) broadcastToDashboards({ kind: "devices", devices: deviceListPayload() });
  return removed;
};

/**
 * The entry a device without a stable id comes back to.
 *
 * Without a stable id every app start was a new device: a restart, a
 * reload, Android killing the app mid-run. The agent then had to guess the
 * new id, and one run was split across two sessions. The same app on the
 * same device announcing itself again, while its previous entry is
 * disconnected, is that device; a connected entry is never taken over, so
 * two identical phones that are both up keep two entries.
 */
const reattachableDevice = (message, address) => {
  const appName = message.appName ?? "app";
  const deviceName = message.deviceName ?? "device";
  const platform = typeof message.platform === "string" ? message.platform : null;
  const candidates = Array.from(devices.entries()).filter(([, device]) =>
    !device.stableId && !isConnected(device) && !device.redirected &&
    device.appName === appName && device.deviceName === deviceName &&
    (!platform || !device.platform || device.platform === platform));
  if (!candidates.length) return null;
  candidates.sort(([, a], [, b]) => {
    const sameA = address && a.address === address ? 1 : 0;
    const sameB = address && b.address === address ? 1 : 0;
    if (sameA !== sameB) return sameB - sameA;
    return (b.disconnectedAt ?? 0) - (a.disconnectedAt ?? 0);
  });
  return candidates[0][0];
};

const androidSerials = async () => {
  if (!which("adb")) return [];
  const result = await runCommand(["adb", "devices"]);
  return new TextDecoder().decode(result.bytes).split("\n").slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(([serial, state]) => serial && state === "device" && /^[A-Za-z0-9._:-]+$/.test(serial))
    .map(([serial]) => serial);
};

/**
 * Why the app went away, looked up on the host after the socket closed.
 *
 * Emitted as its own `device.exit` event: the disconnect is reported the
 * moment it happens, and the reason follows when the OS has written it.
 */
const probeExit = async (deviceId, device, { since, disconnectSeq }) => {
  await sleep(EXIT_PROBE_DELAY_MS);
  const platform = device.platform ?? null;
  const appId = device.appId ?? (platform ? PROJECT_APP_IDS[platform] : null) ?? PROJECT_APP_IDS.android ?? PROJECT_APP_IDS.ios;
  if (!appId) return null;
  let exit = null;
  if (platform !== "ios") {
    const launched = launchedTargets.get(appId);
    const serials = launched?.startsWith("adb:") ? [launched.slice(4)] : (await androidSerials()).slice(0, 4);
    for (let attempt = 0; attempt < 2 && serials.length; attempt += 1) {
      const answers = [];
      for (const serial of serials) {
        const answer = await probeAndroidExit({ serial, appId, since }, runCommand);
        if (answer) answers.push(answer);
      }
      const recorded = answers.find((answer) => answer.source === "dumpsys activity exit-info");
      // One device: its answer, even "still running". Several: only a
      // record, because another phone's "still running" says nothing here
      exit = recorded ?? (serials.length === 1 ? answers[0] ?? null : null);
      // A record is the answer; an app already back needs no second look
      if (recorded || isConnected(device)) break;
      await sleep(EXIT_PROBE_RETRY_MS);
    }
  }
  if (!exit && platform !== "android" && process.platform === "darwin") {
    exit = findIosCrashReport({ appId, since });
  }
  if (!exit) return null;
  // The same record twice is the previous death, not this one
  const key = exit.pid && exit.at ? `${exit.pid}@${exit.at}` : null;
  if (key && device.lastExitKey === key) return null;
  if (key) device.lastExitKey = key;
  const payload = { deviceId, disconnectSeq, ...exit };
  emitHubEvent(deviceId, "device.exit", payload);
  if (exit.reason && exit.reason !== "STILL_RUNNING") {
    console.log(`[hub] ${device.deviceName}: the app exited (${exit.reason}${exit.description ? `, ${exit.description}` : ""})`);
  }
  return payload;
};

/** The reason attached to a disconnect: already on the bus, or still being
 * looked up, for a bounded moment */
const exitFor = async (device, disconnect) => {
  if (!device || !disconnect) return null;
  const recorded = device.history.find((event) =>
    event.type === "device.exit" && event.payload?.disconnectSeq === disconnect.seq);
  if (recorded) return recorded.payload;
  if (device.exitProbe && device.exitProbe.seq === disconnect.seq) {
    return (await Promise.race([device.exitProbe.promise.catch(() => null), sleep(EXIT_WAIT_MS).then(() => null)])) ?? null;
  }
  return null;
};

/**
 * Events after a cursor, oldest first, from wherever they still are.
 *
 * Memory holds the last HISTORY_LIMIT_PER_DEVICE events of a device and
 * the session file holds all of them. A cursor older than the memory
 * window used to return only what memory had, as if the rest never
 * happened, while the file sat on disk. It is read now, and an answer that
 * still cannot reach the cursor says so with the first cursor it can.
 */
const readEventsAfter = async (device, after, { match, limit, prefilter = null }) => {
  const memoryFirst = device.history[0]?.seq ?? ((device.lastSeq ?? 0) + 1);
  let events = [];
  let source = "memory";
  let gap = null;
  if (after + 1 < memoryFirst) {
    const fromFile = await readSessionEvents(device.sessionFile, {
      after, before: memoryFirst, prefilter, match, limit: limit + 1,
    });
    const fileFirst = device.sessionFirstSeq ?? 1;
    if (fromFile.missing) {
      gap = memoryFirst - 1;
    } else {
      source = "session-file+memory";
      events = fromFile.events;
      if (after + 1 < fileFirst) gap = fileFirst - 1;
    }
  }
  if (events.length <= limit) {
    for (const event of device.history) {
      if (Number(event.seq ?? 0) <= after || !match(event)) continue;
      events.push(event);
      if (events.length > limit) break;
    }
  }
  const hasMore = events.length > limit;
  const page = events.slice(0, limit);
  return {
    events: page,
    // Paging forward: the next call starts after the last event returned,
    // so a burst larger than limit is read in pages instead of skipped
    cursor: hasMore ? page[page.length - 1].seq : (device.lastSeq ?? 0),
    hasMore,
    source,
    ...(device.sessionFile ? { sessionFile: device.sessionFile } : {}),
    ...(gap !== null ? {
      truncated: true,
      firstAvailableCursor: gap,
      note: `Events up to cursor ${gap} are no longer available (memory keeps ${HISTORY_LIMIT_PER_DEVICE} per device and the session file does not reach that far). Pass ${gap} to start at the oldest one still kept.`,
    } : {}),
  };
};

const optionalCursor = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
};

/** Other hubs on this machine, by the ports a hub falls back to */
let peerCache = { at: 0, hubs: [] };
const PEER_CACHE_MS = 15000;
const canonicalDir = (path) => {
  try { return resolve(String(path)); } catch { return null; }
};
const peerHubs = async () => {
  if (Date.now() - peerCache.at < PEER_CACHE_MS) return peerCache.hubs;
  const ports = Array.from({ length: LAST_FALLBACK_PORT - DEFAULT_PORT + 1 }, (_, step) => DEFAULT_PORT + step)
    .filter((port) => port !== activePort);
  const answers = await Promise.all(ports.map((port) => probeHub(port)));
  const hubs = answers.filter((hub) => hub && canonicalDir(hub.directory) !== canonicalDir(PROJECT_ROOT));
  peerCache = { at: Date.now(), hubs };
  return hubs;
};

/**
 * The other hub an app belongs to, when this one is not it.
 *
 * The app side has one default port. With two projects on one Mac, the
 * second project's app reached the first project's hub, and the only way
 * to give it back its own hub was remapping device port 8973, which took
 * the phone away from the first project in the middle of a run. A hub that
 * recognizes another project's app now sends it to that project's hub, on
 * that hub's own port. Only a positive match moves an app: this project
 * must NOT claim it, and exactly one other live hub must.
 */
const redirectTarget = async (hints) => {
  if (!REDIRECT_ENABLED) return null;
  const usable = hints.filter((hint) => typeof hint === "string" && hint);
  if (!usable.length || identityMatches(PROJECT_IDENTITY, usable)) return null;
  const owners = (await peerHubs()).filter((hub) => identityMatches(
    [...hub.identity, hub.name, hub.directory ? basename(String(hub.directory)) : null].filter(Boolean),
    usable,
  ));
  return owners.length === 1 ? owners[0] : null;
};

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Makes sure a USB device can reach the hub it is being sent to: a
 * symmetric route (device N to host N), and only on devices that already
 * reach THIS hub through adb reverse. repairAdbRoutes refuses to rewrite a
 * route that belongs to someone else, so this never takes a port away.
 */
const ensurePeerRoute = async (port, address) => {
  if (!address || !LOOPBACK.has(address)) return;
  for (const serial of (await androidSerials()).slice(0, 4)) {
    const listed = await runCommand(["adb", "-s", serial, "reverse", "--list"]);
    const routes = parseReverseList(new TextDecoder().decode(listed.bytes));
    if (!routes.some((route) => route.devicePort === activePort)) continue;
    try {
      await repairAdbRoutes({ target: `adb:${serial}`, ports: [port] }, runCommand, { hubPort: activePort });
    } catch {
      // the redirect still goes out; the app falls back if it cannot connect
    }
  }
};

// One recorder per hub: an agent records one flow at a time, and a
// second concurrent recording would interleave two intents into one
// unusable script
const recorder = createRecorder();
const activeFlowRuns = new Map();
const flowRunReservations = new Set();

const flowRunKey = (path, deviceId) => `${resolveHubflowPath(PROJECT_ROOT, path)}\0${deviceId}`;
const activeFlowForPath = (path) => {
  const prefix = `${resolveHubflowPath(PROJECT_ROOT, path)}\0`;
  return [...activeFlowRuns.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, run]) => run)
    .sort((left, right) => Number(right.startedAt ?? 0) - Number(left.startedAt ?? 0))[0] ?? null;
};

// Re-read on every request: UI changes are visible with a simple
// browser refresh, without restarting the hub
const readDashboard = () => readFileSync(join(__dirname, "dashboard.html"), "utf-8");

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8" },
});

const mcpResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const mcpError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const mcpText = (value, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

/** Bounded, in memory, wiped on restart: the interesting window is the
 * session an agent is driving right now */
const toolLog = createToolLog();

/**
 * How many pixel captures this hub will serve.
 *
 * A screenshot is the weakest proof an agent can get and the most
 * expensive one to read: it cannot show a request that failed silently, a
 * promise that rejected or a value that never reached the field, and it
 * bills a megabyte of context to not show them. The skill has said "never
 * verify with a screenshot" since the beginning, and a skill is advice.
 * This is the switch:
 *
 *   RN_DEVTOOLS_SCREENSHOTS=off    screenshot_native is not exposed
 *   RN_DEVTOOLS_SCREENSHOTS=5      five per hub run, then refused
 *
 * Off removes the tool rather than making it refuse, for the same reason
 * the plugin writes switch does: an agent never plans a step that does
 * not exist. Left unset, nothing changes, and the second capture with no
 * assertion between them says so in its own answer.
 */
const SCREENSHOT_POLICY = readScreenshotPolicy(process.env);

const screenshotRefusal = () => {
  if (SCREENSHOT_POLICY.mode === "off") {
    return "screenshot_native is switched off by RN_DEVTOOLS_SCREENSHOTS. Prove the step with assert (kinds visible, absent, text, network_ok, no_console_error, no_crash), or compare_snapshot for a real visual regression.";
  }
  if (SCREENSHOT_POLICY.mode === "budget" && toolLog.pixelCalls >= SCREENSHOT_POLICY.budget) {
    return `The screenshot budget for this hub is spent (${SCREENSHOT_POLICY.budget} set by RN_DEVTOOLS_SCREENSHOTS, ${toolLog.pixelCalls} taken). assert proves a step without pixels, and compare_snapshot answers a visual question with a diagnosis rather than an image.`;
  }
  return null;
};

/**
 * What this capture cost, and whether it is being used as proof.
 *
 * One screenshot is a look. A second one with no assertion in between is
 * a verification loop, and that is the only moment worth saying so: a
 * note on every capture is noise an agent learns to skip.
 */
const pixelNote = (image) => {
  const contextBytes = Math.round((image?.data?.length ?? 0) * 0.75);
  const advice = screenshotAdvice(toolLog);
  if (advice.sinceProof < 1) return { contextBytes };
  return {
    contextBytes,
    note: `${advice.sinceProof + 1} screenshots with no assert between them, ${Math.round((advice.bytes + contextBytes) / 1024)} kB of context. A screenshot cannot show a request that failed silently or a promise that rejected: assert can, and compare_snapshot answers a visual question with a diagnosis instead of an image.`,
  };
};

/**
 * What this answer bills the agent in context.
 *
 * An image counts its base64, which is the whole reason to measure: a
 * tool that succeeds every time and returns 200 KB is a product problem
 * that no success rate will ever show.
 */
const sizeOfResult = (result) => {
  try {
    if (result && typeof result === "object" && result.__mcpImage) {
      const { __mcpImage, ...rest } = result;
      return (__mcpImage.data?.length ?? 0) + JSON.stringify(rest).length;
    }
    return JSON.stringify(result ?? null)?.length ?? 0;
  } catch {
    return 0;
  }
};

const isLocalRequest = (request, bunServer) => {
  const address = bunServer.requestIP(request)?.address;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
};

const hasValidToken = (url) => url.searchParams.get("token") === HUB_TOKEN;
const hasLocalOrigin = (request) => {
  const origin = request.headers.get("origin");
  return !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
};

const flowNameForPath = (name) => String(name ?? "flow")
  .replace(/[^a-z0-9._-]+/gi, "-").replace(/^-|-$/g, "") || "flow";

const resolveFlowVariables = (value) => {
  if (typeof value === "string") {
    const match = /^\$\{([A-Z][A-Z0-9_]{1,63})\}$/.exec(value);
    if (!match) return value;
    const resolved = process.env[match[1]];
    if (resolved === undefined) throw new Error(`Hubflow environment variable ${match[1]} is not set`);
    return resolved;
  }
  if (Array.isArray(value)) return value.map(resolveFlowVariables);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolveFlowVariables(entry)]));
  }
  return value;
};

const flowCatalogForDashboard = async () => {
  const flows = await listHubflowCatalog(PROJECT_ROOT);
  return flows.map((flow) => {
    const run = activeFlowForPath(flow.path) ?? flow.lastRun;
    if (!run) return flow;
    const flowKey = run.storageKey ?? flowNameForPath(flow.name);
    const artifacts = (run.artifacts ?? []).map((artifact) => ({
      ...artifact,
      url: `/flows/artifact?flowKey=${encodeURIComponent(flowKey)}&runId=${encodeURIComponent(run.runId)}&file=${encodeURIComponent(artifact.path)}&token=${encodeURIComponent(HUB_TOKEN)}`,
    }));
    return { ...flow, lastRun: { ...run, artifacts, visualEvidence: artifacts } };
  });
};

/**
 * Who may open the device WebSocket.
 *
 * WebSocket is not subject to CORS, so any page the developer happens to
 * visit while the hub runs can connect and announce itself as a device. It
 * then joins the device table, and an MCP call without an explicit
 * deviceId picks the first connected one. The consequence is not just fake
 * readings: `ui_act` is routed to it WITH its payload, so text the agent
 * types into a password field is delivered to the page.
 *
 * A browser always sends Origin. React Native does too on Android, but the
 * value it sends is derived from the hub's own URL (WebSocketModule
 * getDefaultOrigin), so it is a local-network origin. Refusing a non-local
 * Origin therefore blocks pages without touching real devices.
 *
 * Residual: a page served from localhost still passes. Blocking it would
 * break legitimate local dashboards, and a local page is a much narrower
 * threat than an arbitrary site.
 */
const allowDeviceUpgrade = (origin) => {
  if (!origin) return true; // native clients that send no Origin at all
  return isLocalNetwork(origin);
};

// ====================================================================
// DESIGN module: reads app.json + host project assets (icons, splash,
// fonts, sounds) for the dashboard's Design panel
// ====================================================================

const ASSET_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg",
  ".ttf", ".otf", ".woff", ".woff2",
  ".wav", ".mp3", ".m4a",
]);
const ASSET_CONTENT_TYPES = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff",
  ".woff2": "font/woff2", ".wav": "audio/wav", ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
};

const findFontFiles = (dir, base = dir, depth = 0, out = []) => {
  if (depth > 3 || !existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    try {
      if (statSync(full).isDirectory()) {
        findFontFiles(full, base, depth + 1, out);
      } else if ([".ttf", ".otf"].includes(extname(entry).toLowerCase())) {
        out.push(full.slice(PROJECT_ROOT.length + 1));
      }
    } catch { /* unreadable file */ }
  }
  return out;
};

const designManifest = () => {
  let expo = {};
  try {
    expo = JSON.parse(readFileSync(join(PROJECT_ROOT, "app.json"), "utf-8")).expo ?? {};
  } catch { /* no app.json: partial manifest */ }

  const plugins = Array.isArray(expo.plugins) ? expo.plugins : [];
  const pluginConfig = (name) => {
    const found = plugins.find((p) => (Array.isArray(p) ? p[0] : p) === name);
    return Array.isArray(found) ? (found[1] ?? {}) : found ? {} : null;
  };

  const splash = expo.splash ?? pluginConfig("expo-splash-screen") ?? null;
  const notifications = pluginConfig("expo-notifications");

  return {
    // The manifest always comes from the hub's launch folder: the
    // dashboard uses these fields to flag a mismatch with the selected
    // device when several projects share the same hub
    projectDir: PROJECT_ROOT,
    projectName: PROJECT_ROOT.split(sep).pop() ?? null,
    name: expo.name ?? null,
    slug: expo.slug ?? null,
    version: expo.version ?? null,
    scheme: expo.scheme ?? null,
    orientation: expo.orientation ?? null,
    userInterfaceStyle: expo.userInterfaceStyle ?? null,
    ios: {
      bundleIdentifier: expo.ios?.bundleIdentifier ?? null,
      appStoreUrl: expo.ios?.appStoreUrl ?? null,
    },
    android: {
      package: expo.android?.package ?? null,
      playStoreUrl: expo.android?.playStoreUrl ?? null,
      adaptiveIcon: expo.android?.adaptiveIcon ?? null,
    },
    icon: expo.icon ?? null,
    notificationIcon: notifications?.icon ?? null,
    splash,
    notificationSounds: notifications?.sounds ?? [],
    fonts: findFontFiles(join(PROJECT_ROOT, "assets", "fonts")),
    runtimeVersion: expo.runtimeVersion ?? null,
    updatesUrl: expo.updates?.url ?? null,
  };
};

const serveProjectAsset = (relativePath) => {
  const cleaned = String(relativePath ?? "").replace(/^\.?\//, "");
  const full = resolve(PROJECT_ROOT, cleaned);
  // Strict confinement to the project root + extension whitelist
  if (!full.startsWith(PROJECT_ROOT + sep)) return new Response("Forbidden", { status: 403 });
  const ext = extname(full).toLowerCase();
  if (!ASSET_EXTENSIONS.has(ext)) return new Response("Type not allowed", { status: 403 });
  if (!existsSync(full)) return new Response("Not found", { status: 404 });
  return new Response(readFileSync(full), {
    headers: { "Content-Type": ASSET_CONTENT_TYPES[ext] ?? "application/octet-stream" },
  });
};

// ====================================================================
// MIRROR module: screenshots of Android devices (adb) and iOS
// simulators (xcrun simctl) + Android touch injection.
// No dependency in the app: everything happens on the hub side.
// ====================================================================

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const KEYEVENTS = {
  back: "4", home: "3", menu: "82", power: "26",
  volume_up: "24", volume_down: "25",
  recents: "187", enter: "66", delete: "67", tab: "61", escape: "111",
};

/**
 * Why there is nothing to mirror.
 *
 * The old hint only fired when BOTH binaries were missing, so the common
 * case said nothing at all: a phone connected over the network, in Expo Go,
 * with adb installed but no cable. The panel stayed empty and silent, and
 * there was no way to learn that a device can be attached to the hub and
 * still be unmirrorable.
 */
const mirrorHint = (sources, adbPath, simctlAvailable) => {
  if (sources.length) return null;
  if (!adbPath && !simctlAvailable) {
    return "Install adb (Android) or the Xcode command line tools (iOS simulator) to enable the mirror.";
  }
  const connected = Array.from(devices.values()).filter((d) => d.ws.readyState === 1);
  if (!connected.length) return "No device is attached to this machine, and none is connected to the hub.";
  const names = connected.map((d) => d.deviceName).join(", ");
  return (
    `${names} reached the hub over the network, so its screen cannot be captured from here. ` +
    "Add react-native-view-shot to the app and it captures itself: `npx expo install " +
    "react-native-view-shot`, then reload. It is bundled into Expo Go, so no native build and no " +
    "cable are needed. Attaching the device with adb (a cable, or `adb connect` over Wi-Fi) also " +
    "works and additionally enables native taps."
  );
};

const listMirrorSources = async (quick = false) => {
  const sources = [];
  const adbPath = which("adb");
  const simctlAvailable = process.platform === "darwin" && !!which("xcrun");

  if (adbPath) {
    const result = await runCommand(["adb", "devices"]);
    const lines = new TextDecoder().decode(result.bytes).split("\n").slice(1);
    for (const line of lines) {
      const [serial, state] = line.trim().split(/\s+/);
      if (!serial || state !== "device" || !SAFE_ID.test(serial)) continue;
      // Screen resolution for touch injection
      // (quick mode: this step is skipped, used by the badge polling)
      let match = null;
      if (!quick) {
        const sizeResult = await runCommand(["adb", "-s", serial, "shell", "wm", "size"]);
        match = new TextDecoder().decode(sizeResult.bytes).match(/(\d+)x(\d+)/);
      }
      sources.push({
        id: `adb:${serial}`,
        label: `Android ${serial}`,
        kind: "android",
        controllable: true,
        width: match ? Number(match[1]) : null,
        height: match ? Number(match[2]) : null,
      });
    }
  }

  if (simctlAvailable) {
    const result = await runCommand(["xcrun", "simctl", "list", "devices", "booted", "-j"]);
    try {
      const parsed = JSON.parse(new TextDecoder().decode(result.bytes));
      for (const runtime of Object.values(parsed.devices ?? {})) {
        for (const sim of runtime) {
          if (sim.state === "Booted" && SAFE_ID.test(sim.udid)) {
            sources.push({
              id: `sim:${sim.udid}`,
              label: `iOS Simulator ${sim.name}`,
              kind: "ios-simulator",
              controllable: false,
              width: null,
              height: null,
            });
          }
        }
      }
    } catch { /* unreadable simctl output */ }
  }

  // Web previews: in-memory screencast frames, so they are polled faster
  sources.push(...webMirrorSources());

  return {
    adbAvailable: !!adbPath,
    simctlAvailable,
    sources,
    hint: mirrorHint(sources, adbPath, simctlAvailable),
    webPreview: { defaultDevice: DEFAULT_WEB_DEVICE },
  };
};

const captureMirrorFrame = async (sourceId) => {
  if (isWebTarget(sourceId)) {
    try {
      const frame = await webMirrorFrame(sourceId);
      return new Response(frame.bytes, {
        headers: { "Content-Type": frame.mimeType, "Cache-Control": "no-store" },
      });
    } catch (error) {
      return jsonResponse({ error: error.message }, 502);
    }
  }
  const [kind, id] = String(sourceId ?? "").split(":");
  if (!id || !SAFE_ID.test(id)) return new Response("Invalid source", { status: 400 });

  const result = kind === "adb"
    ? await runCommand(["adb", "-s", id, "exec-out", "screencap", "-p"], 8000)
    : kind === "sim"
      ? await runCommand(["xcrun", "simctl", "io", id, "screenshot", "--type=png", "-"], 8000)
      : { ok: false, error: "Unknown source type" };

  if (!result.ok || result.bytes.length < 8) {
    return jsonResponse({ error: result.error || "Capture failed" }, 502);
  }
  return new Response(result.bytes, {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
};

const sendMirrorInput = async (body) => {
  if (isWebTarget(body?.source)) {
    try {
      return jsonResponse(await webMirrorInput(body));
    } catch (error) {
      return jsonResponse({ error: error.message }, 400);
    }
  }
  const [kind, id] = String(body?.source ?? "").split(":");
  if (kind !== "adb" || !id || !SAFE_ID.test(id)) {
    return jsonResponse({ error: "Touch injection is only available on Android (adb)" }, 400);
  }
  if (body.type === "tap") {
    const x = Math.round(Number(body.x)), y = Math.round(Number(body.y));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return jsonResponse({ error: "Invalid coordinates" }, 400);
    const result = await runCommand(["adb", "-s", id, "shell", "input", "tap", String(x), String(y)]);
    return jsonResponse(result.ok ? { ok: true } : { error: result.error }, result.ok ? 200 : 502);
  }
  if (body.type === "swipe") {
    // Swipe: same device screen coordinates, plus a duration in ms.
    // Duration matters: a fast swipe produces inertia (fling), a slow one
    // performs a tracked drag.
    const coords = [body.x1, body.y1, body.x2, body.y2].map((value) => Math.round(Number(value)));
    if (coords.some((value) => !Number.isFinite(value))) {
      return jsonResponse({ error: "Invalid coordinates" }, 400);
    }
    const duration = Math.min(Math.max(Math.round(Number(body.durationMs) || 200), 20), 3000);
    const result = await runCommand([
      "adb", "-s", id, "shell", "input", "swipe",
      ...coords.map(String), String(duration),
    ]);
    return jsonResponse(result.ok ? { ok: true } : { error: result.error }, result.ok ? 200 : 502);
  }
  if (body.type === "text") {
    // Keyboard input: adb expects spaces escaped as %s
    const text = String(body.text ?? "");
    if (!text || text.length > 500) return jsonResponse({ error: "Invalid text" }, 400);
    const result = await runCommand([
      "adb", "-s", id, "shell", "input", "text", text.replace(/ /g, "%s"),
    ]);
    return jsonResponse(result.ok ? { ok: true } : { error: result.error }, result.ok ? 200 : 502);
  }
  if (body.type === "key") {
    const code = KEYEVENTS[String(body.key)];
    if (!code) return jsonResponse({ error: `Unknown key: ${body.key}` }, 400);
    const result = await runCommand(["adb", "-s", id, "shell", "input", "keyevent", code]);
    return jsonResponse(result.ok ? { ok: true } : { error: result.error }, result.ok ? 200 : 502);
  }
  return jsonResponse({ error: "Unknown input type" }, 400);
};

const deviceSummary = ([id, device]) => ({
  id,
  appName: device.appName,
  deviceName: device.deviceName,
  connected: isConnected(device),
  stableId: Boolean(device.stableId),
  platform: device.platform ?? null,
  appId: device.appId ?? null,
  sessions: device.sessions ?? 1,
  eventCount: device.history.length,
  cursor: device.lastSeq ?? 0,
  // The oldest event still in memory; older ones are read from sessionFile
  firstCursor: device.history[0]?.seq ?? null,
  sessionFile: device.sessionFile ?? null,
  ...(isConnected(device) ? {} : { disconnectedAt: device.disconnectedAt ?? null }),
});

const eventsOfType = (device, types, limit = 100) => device.history
  .filter((event) => types.includes(event.type))
  .slice(-Math.max(1, Math.min(Number(limit) || 100, 1000)));

const commandTimeout = (command, override) => {
  const requested = Number(override);
  if (Number.isFinite(requested) && requested > 0) {
    return Math.min(requested, MAX_COMMAND_TIMEOUT_MS);
  }
  return COMMAND_TIMEOUT_MS[command] ?? MCP_COMMAND_TIMEOUT_MS;
};

const sendDeviceCommand = (deviceId, command, payload, timeoutOverride) => new Promise((resolve) => {
  const device = devices.get(deviceId);
  if (!device || device.ws.readyState !== 1) {
    resolve({ error: "Device not connected" });
    return;
  }
  const requestId = `mcp-${crypto.randomUUID()}`;
  const budget = commandTimeout(command, timeoutOverride);
  const timer = setTimeout(() => {
    pendingMcpCommands.delete(requestId);
    resolve({ error: `Timed out after ${budget} ms` });
  }, budget);
  pendingMcpCommands.set(requestId, { resolve, timer });
  device.ws.send(JSON.stringify({ type: "command", command, requestId, payload }));
});

const MCP_TOOLS = [
  {
    name: "list_devices",
    description: "Lists the React Native devices connected to the hub, with each one's cursor, oldest in-memory cursor and session file. Pass connectedOnly:false to include disconnected ones.",
    inputSchema: { type: "object", properties: { connectedOnly: { type: "boolean", description: "Default true: only devices connected now" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_capabilities",
    description: "Reports what the selected app attached and the exact SDK call that enables each missing capability.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_app_info",
    description: "Returns app, device, OS, development mode and network connection information.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_logs",
    description: "Returns captured JavaScript console entries filtered by level and text. With since, pages forward from that cursor (oldest first, hasMore and the next cursor), reading the session file when the cursor is older than memory; without it, the most recent entries.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, level: { type: "string", enum: ["log", "info", "warn", "error", "debug"] }, contains: { type: "string" }, since: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 1000 } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_recent_network",
    description: "Returns recent network events and explains whether an empty result means quiet traffic or missing instrumentation.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 1000 } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_crashes",
    description: "Returns recent crashes and unhandled errors.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 1000 } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_endpoint_stats",
    description: "Computes calls, errors and p50/p95 latencies per endpoint from the captured requests. With nothing captured it returns {endpoints: [], capture} instead, where capture says whether the network is instrumented at all.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "query_sqlite",
    description: "Runs a SQLite SELECT or PRAGMA query on the connected device.",
    inputSchema: { type: "object", required: ["sql"], properties: { deviceId: { type: "string" }, sql: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "run_action",
    description: "Runs an action declared by the app with optional typed args (e.g. nav:packageDetail {id}). Discover actions and their schemas with list_actions. Dangerous actions must be confirmed in the MCP client.",
    inputSchema: { type: "object", required: ["name"], properties: { deviceId: { type: "string" }, name: { type: "string" }, args: { type: "object" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "list_actions",
    description: "Lists the dev actions the app registered (name, label, description, argsSchema, danger). Conventions: nav:* navigate directly to a screen, auth:* instant sessions, seed:* fixtures, reset:* deterministic state.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_ui_tree",
    description: "Returns the visible React semantic tree with props, measured rectangles and source locations. Requires attachUiAutomation.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, maxDepth: { type: "integer", minimum: 1, maximum: 200 }, maxNodes: { type: "integer", minimum: 10, maximum: 10000 }, includeHidden: { type: "boolean" }, includeSource: { type: "boolean", description: "Attach the source location to every node (default true); set false to shrink the payload" }, metroUrl: { type: "string", description: "Metro server used to map bundle positions back to source (default: read from the stack, else http://localhost:8081)" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "resolve_source",
    description: "Retries Metro symbolication for a source that remained via stack after the short inline budget expired. This is separate so source enrichment never delays a successful UI action.",
    inputSchema: { type: "object", required: ["stack"], properties: { stack: { type: "array", minItems: 1, maxItems: 30, items: { type: "string" } }, componentName: { type: "string" }, metroUrl: { type: "string" }, timeoutMs: { type: "integer", minimum: 100, maximum: 10000 } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "query_ui",
    description: "Finds visible elements by semantic selector and returns values, rectangles and source locations. Retries until timeoutMs.",
    inputSchema: { type: "object", required: ["by", "value"], properties: { deviceId: { type: "string" }, timeoutMs: { type: "integer", minimum: 0, maximum: 30000, description: "Retry while nothing matches, up to this deadline (default 1000). A UI is asynchronous and an empty answer during a transition reads like a regression. Pass 0 for a single immediate look." }, by: { type: "string", enum: ["testID", "text", "label", "placeholder", "type", "role"] }, value: { type: "string" }, name: { type: "string" }, exact: { type: "boolean" }, within: { type: "object", properties: { by: { type: "string", enum: ["testID", "text", "label", "placeholder", "type", "role"] }, value: { type: "string" }, name: { type: "string" } }, required: ["by", "value"], additionalProperties: false }, limit: { type: "integer", minimum: 1, maximum: 50 }, includeHidden: { type: "boolean" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "ui_act",
    description: "Acts inside the app runtime. tap and longPress invoke JS handlers, bypassing native hit testing; execution reports the mode and nativeGesture:false. Use tap_native or swipe_native to test physical reachability or gestures. Ambiguous or invalid targets are refused.",
    inputSchema: { type: "object", required: ["action", "by", "value"], properties: { deviceId: { type: "string" }, action: { type: "string", enum: ["tap", "longPress", "type", "clear", "submit", "scrollTo", "scrollToEnd", "scrollBy", "focus", "blur"] }, by: { type: "string", enum: ["testID", "text", "label", "placeholder", "type", "role"] }, value: { type: "string" }, name: { type: "string" }, text: { type: "string" }, recordAs: { type: "string", pattern: "^[A-Z][A-Z0-9_]{1,63}$", description: "For type actions, send text live but persist only ${NAME} in recordings" }, clear: { type: "boolean" }, index: { type: "integer", minimum: 0 }, x: { type: "number" }, y: { type: "number" }, dx: { type: "number", description: "action:scrollBy, horizontal distance in points from the current offset" }, dy: { type: "number", description: "action:scrollBy, vertical distance in points from the current offset (positive scrolls down)" }, within: { type: "object", properties: { by: { type: "string", enum: ["testID", "text", "label", "placeholder", "type", "role"] }, value: { type: "string" }, name: { type: "string" } }, required: ["by", "value"], additionalProperties: false }, includeHidden: { type: "boolean" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "get_events_since",
    description: "Returns device events after a cursor (monotonic seq), oldest first, paging with hasMore and the returned cursor, so nothing is skipped; cursors older than memory are read from the session file. Covers network, console, crash, nav, screen.ready, ui.change and the hub's device.connected, device.disconnected and device.exit. Omit cursor for the most recent events.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, cursor: { type: "integer", minimum: 0 }, types: { type: "array", items: { type: "string" } }, limit: { type: "integer", minimum: 1, maximum: 1000 } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "wait_for_event",
    description: "Waits for a matching event. With since, first checks retained events after that cursor, so events emitted during the action are not missed. Without since, waits for future events only. type and payloadContains are substrings. failOnDisconnect ends the wait as soon as the app goes away, with the exit reason when the OS gives one. For waits longer than 2 minutes, run `npx rn-devtools-hub wait` in a shell. Use assert network_response to check HTTP method and status.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, type: { type: "string" }, payloadContains: { type: "string" }, since: { type: "integer", minimum: 0 }, timeoutMs: { type: "integer", minimum: 500, maximum: 120000 }, failOnDisconnect: { type: "boolean", description: "Stop with ok:false and the exit reason when the app disconnects" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  PROJECT_TOOL,
  ASSERT_TOOL,
  ...SESSION_TOOLS,
  ...FLOW_TOOLS,
  ...HUBFLOW_TOOLS,
  ...VISUAL_TOOLS,
  ...A11Y_TOOLS,
  BUILD_TOOL,
  {
    name: "set_overlay",
    description: "Shows or hides the expo-dev-menu floating button, immediately and without relaunching the app. That bubble lives in its own window above everything the app renders, so no UI tree can show it and it swallows the taps meant for whatever is underneath, the button in the top corner of the iOS photo picker being the usual casualty. Hide it before driving a native modal, put it back afterwards. Runtime switch on iOS, Expo Go included; on Android use the EXDevMenuShowFloatingActionButton manifest meta-data, or launch_app hideDevMenuFab on a dev build.",
    inputSchema: { type: "object", required: ["visible"], properties: { deviceId: { type: "string" }, visible: { type: "boolean" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "get_overlay",
    description: "Says whether the expo-dev-menu floating button is currently shown, and returns the dev-menu preferences behind it.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_previews",
    description: "Lists the components the app registered with devtools.registerPreview, and whether the preview outlet is mounted.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "render_component",
    description: "Mounts a registered component INSIDE the running app, under its real providers, session and cache: nothing to mock, unlike an isolated preview. Returns the measured rect and the rendered subtree. Verifying a component no longer means navigating to the screen that contains it.",
    inputSchema: { type: "object", required: ["name"], properties: { deviceId: { type: "string" }, name: { type: "string" }, props: { type: "object" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "unmount_component",
    description: "Clears the preview outlet and gives the screen back to the app.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "freeze_time",
    description: "Freezes the app's JS clock at an ISO instant (or now), so relative dates and time-dependent rendering stop drifting between runs. Deterministic at the JS level only: Date, new Date() and Date.now(). Native animations and Reanimated read native clocks and are unaffected.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, iso: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "advance_time",
    description: "Moves the frozen clock forward by ms. It moves the clock, it does NOT fire pending timers: driving the scheduler would mean replacing setTimeout under a running app.",
    inputSchema: { type: "object", required: ["ms"], properties: { deviceId: { type: "string" }, ms: { type: "integer" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "restore_time",
    description: "Gives the app its real clock back.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "mock_network",
    description: "Controls the requests going through the instrumented fetch: rules to stub a status and a body, or a condition among normal, offline, 3g and flaky. Failures are spaced deterministically rather than randomly, so a flaky profile stays reproducible. Mocked responses are flagged on the bus so an agent never mistakes a fixture for the backend. Only covers wrapFetch; an axios instance keeps its own adapter.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, action: { type: "string", enum: ["rules", "condition", "reset", "state"] }, rules: { type: "array", items: { type: "object", properties: { urlContains: { type: "string" }, method: { type: "string" }, status: { type: "integer" }, body: {}, delayMs: { type: "integer" }, fail: { type: "string" } }, additionalProperties: false } }, condition: { type: "string", enum: ["normal", "offline", "3g", "flaky"] } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "get_state",
    description: "Reads a store the app registered with devtools.registerStore (Zustand, Redux, React Query or a custom adapter). Omit store to list what is available. path drills in with dots; for React Query it is the JSON query key.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" }, store: { type: "string" }, path: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "set_state",
    description: "Writes a store (the store name may be given as \"store\" or \"name\", the payload as \"value\" or \"patch\"), putting the app into an exact state without walking through ten screens. Only possible from inside the runtime, and what makes a recorded flow hermetic: start from an injected session instead of replaying a login. Redux is written by dispatching an action, React Query by query key.",
    inputSchema: { type: "object", required: ["store"], properties: { deviceId: { type: "string" }, store: { type: "string" }, path: { type: "string" }, value: {} }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  LIST_PLUGINS_TOOL,
  STORE_SHOT_TOOL,
];

/**
 * Plugins: the services around the app, not the app.
 *
 * Built once, at startup, and never rebuilt: an MCP client is told
 * listChanged:false, so a tool list that grew mid-session would be a tool
 * the client never learns about, and one that shrank would be a tool it
 * still calls. Configure the credentials, restart the hub, read the
 * banner. Only configured plugins contribute tools; the others are
 * visible through list_plugins with what they are waiting for.
 */
const pluginHost = await createPluginHost({
  projectRoot: PROJECT_ROOT,
  env: process.env,
  reserved: new Set([...MCP_TOOLS, ...NATIVE_TOOLS].map((tool) => tool.name)),
});

// Waits for an event from ANY device: session_start launches the app
// and needs its first hello/app.info without knowing its deviceId yet.
// deviceName narrows it to one device: a web preview waits for ITS page,
// not for a phone that happens to reconnect meanwhile.
const waitForAnyDeviceEvent = ({ type, timeoutMs, appName, deviceName }) => new Promise((resolve) => {
  const waiter = {
    deviceId: null,
    match: (event, deviceId) => {
      if (!String(event.type).includes(String(type))) return false;
      if (deviceName && devices.get(deviceId)?.deviceName !== deviceName && event.payload?.deviceName !== deviceName) {
        return false;
      }
      if (!appName) return true;
      return devices.get(deviceId)?.appName === appName || event.payload?.appName === appName;
    },
    resolve: (event) => resolve({ timedOut: false, event }),
    timer: setTimeout(() => {
      eventWaiters.delete(waiter);
      resolve({ timedOut: true, event: null });
    }, timeoutMs),
  };
  eventWaiters.add(waiter);
});

/**
 * Which device a tool acts on.
 *
 * Silently taking the first connected one is wrong as soon as two are
 * attached, which happens the moment a simulator and an Expo Go session
 * are both up: the agent's taps land on whichever registered first, and
 * nothing says so. Ambiguity is refused with the list instead, the same
 * way ui_act refuses an ambiguous selector.
 */
const pickDevice = (deviceId) => {
  if (deviceId) {
    // A stable id is accepted as given to init(): "abc" finds "s-abc"
    const id = String(deviceId);
    const resolved = devices.has(id) || !devices.has(`s-${id}`) ? id : `s-${id}`;
    return [resolved, devices.get(resolved)];
  }
  const connected = Array.from(devices.entries()).filter(([, d]) => d.ws.readyState === 1);
  if (connected.length > 1) {
    const list = connected
      .map(([id, d]) => `${id} (${d.appName} on ${d.deviceName})`)
      .join(", ");
    throw new Error(
      `${connected.length} devices are connected, so the target is ambiguous: pass deviceId. Connected: ${list}`
    );
  }
  if (connected[0]) return connected[0];
  // Nothing connected: the device seen last, not the oldest ghost
  return Array.from(devices.entries())
    .sort(([, a], [, b]) => (b.connectedAt ?? 0) - (a.connectedAt ?? 0))[0] ?? [];
};

/** Bus position at the time of a tool call, for the Tools timeline. Never
 * throws: an ambiguous or absent device must not break the call it is
 * only annotating. */
const cursorFor = (deviceId) => {
  try {
    return pickDevice(deviceId)[1]?.lastSeq ?? null;
  } catch {
    return null;
  }
};

/** Android exposes uiautomator; iOS needs AXe, and its absence is
 * reported rather than silently returning an empty tree */
const captureAccessibilityTree = async (target) => {
  const { targets } = await listTargets();
  const chosen = target ?? targets.find((entry) => entry.state === "ready")?.target;
  if (!chosen) throw new Error("No booted target: pass target from list_targets");
  const [kind, id] = String(chosen).split(":");

  if (kind === "adb") {
    const dumped = await runCommand(["adb", "-s", id, "exec-out", "uiautomator", "dump", "/dev/tty"], 20000);
    const xml = new TextDecoder().decode(dumped.bytes);
    if (!xml.includes("<node")) {
      throw new Error(`uiautomator returned no tree: ${dumped.error || "unknown error"}`);
    }
    return { platform: "android", via: "uiautomator", nodes: parseAndroidA11y(xml) };
  }
  if (!which("axe")) {
    throw new Error(
      "Reading the iOS accessibility tree needs AXe (brew install cameroncooke/axe/axe). On Android it works out of the box through uiautomator."
    );
  }
  const described = await runCommand(["axe", "describe-ui", "--udid", id], 30000);
  if (!described.ok) throw new Error(`axe describe-ui failed: ${described.error}`);
  return { platform: "ios", via: "axe", nodes: parseIosA11y(new TextDecoder().decode(described.bytes)) };
};

const handleMcpTool = async (name, args = {}) => {
  if (name === "list_devices") {
    // An agent talking to a port has no other way to learn which project
    // this hub serves. With several apps on several ports, that is the
    // difference between reading the right project and another one.
    pruneGhostDevices();
    const all = Array.from(devices.entries());
    const shown = args.connectedOnly === false ? all : all.filter(([, device]) => isConnected(device));
    const hidden = all.length - shown.length;
    return {
      project: { name: PROJECT_NAME, directory: PROJECT_ROOT, port: activePort, identity: PROJECT_IDENTITY },
      dashboard: currentDashboard(),
      devices: shown.map(deviceSummary),
      ...(hidden ? {
        disconnected: hidden,
        note: `${hidden} disconnected device(s) not listed. Pass connectedOnly:false to see them, with their session files.`,
      } : {}),
    };
  }
  if (name === "list_plugins") return pluginHost.describe();
  if (name === "resolve_source") {
    const source = {
      file: null,
      line: null,
      column: null,
      componentName: args.componentName ?? null,
      via: "stack",
      stack: args.stack,
    };
    return {
      source: await upgradeSource(source, {
        ...(args.metroUrl ? { metroUrl: String(args.metroUrl) } : {}),
        timeoutMs: Number(args.timeoutMs) || 5000,
      }),
    };
  }
  if (name === "list_flows") return { flows: await listHubflowCatalog(PROJECT_ROOT) };
  if (name === "get_flow") return { path: args.path, flow: await readHubflow(PROJECT_ROOT, args.path) };
  if (name === "propose_flow_repair") return proposeHubflowRepair(PROJECT_ROOT, args.path, args);
  // Plugins reach the services around the app (stores, release APIs), so
  // like the native tools they need no connected JS device
  if (pluginHost.owns(name)) return pluginHost.handle(name, args);
  // Host-side native tools (simctl/adb): no connected JS device needed
  if (NATIVE_TOOLS.some((tool) => tool.name === name)) {
    if (PIXEL_TOOLS.has(name)) {
      const refusal = screenshotRefusal();
      if (refusal) throw new Error(refusal);
    }
    const nativeResult = await handleNativeTool(name, args, {
      waitForEvent: waitForAnyDeviceEvent,
      projectRoot: PROJECT_ROOT,
      hubPort: activePort,
    });
    if (PIXEL_TOOLS.has(name) && nativeResult?.__mcpImage) {
      return { ...nativeResult, ...pixelNote(nativeResult.__mcpImage) };
    }
    if ((name === "launch_app" || name === "session_start") && nativeResult?.appId && nativeResult?.target) {
      launchedTargets.set(nativeResult.appId, nativeResult.target);
    }
    if (name === "session_start") return { ...nativeResult, dashboard: currentDashboard() };
    return nativeResult;
  }
  if (SESSION_TOOLS.some((tool) => tool.name === name)) {
    return handleSessionTool(name, args, PROJECT_ROOT);
  }
  if (name === "get_accessibility_tree" || name === "audit_accessibility") {
    const nodes = await captureAccessibilityTree(args.target);
    if (name === "get_accessibility_tree") return nodes;
    const [a11yDeviceId, a11yDevice] = pickDevice(args.deviceId);
    if (!a11yDevice) throw new Error("audit_accessibility needs a connected app to read the React tree");
    const tree = await sendDeviceCommand(a11yDeviceId, "ui.tree", { maxNodes: 1500 });
    if (tree.error) throw new Error(tree.error);
    const reactNodes = (tree.result?.roots ?? []).flat();
    return { ...crossCheck(reactNodes, nodes.nodes), platform: nodes.platform, via: nodes.via };
  }
  if (name === "build_app") {
    const [buildDeviceId, buildDevice] = pickDevice(args.deviceId);
    return runBuild(args, {
      spawn: (argv) => spawn(argv, { cwd: PROJECT_ROOT, stdout: "pipe", stderr: "pipe" }),
      // Build events join the device's own stream: that shared clock is
      // the entire reason for delegating the build from here
      emit: (type, payload) => {
        emitHubEvent(buildDevice ? buildDeviceId : null, type, payload);
      },
    });
  }
  if (name === "snapshot_baseline") {
    const shot = await screenshotNative({ target: args.target });
    const bytes = Buffer.from(shot.__mcpImage.data, "base64");
    const decoded = decodePng(bytes);
    const file = writeBaseline(PROJECT_ROOT, args.name, bytes);
    return { ok: true, name: args.name, file, width: decoded.width, height: decoded.height };
  }
  if (name === "get_project_context") {
    // The declared half is always available; the runtime half needs a
    // device, and its absence is reported instead of failing the call
    const [contextDeviceId, contextDevice] = pickDevice(args.deviceId);
    let runtime = null;
    if (contextDevice && contextDevice.ws.readyState === 1) {
      const response = await sendDeviceCommand(contextDeviceId, "context.runtime", {});
      // appName comes from the hub's own registry, not from the runtime:
      // it is what the device announced when it connected
      if (!response.error) runtime = { ...(response.result ?? {}), appName: contextDevice.appName };
    }
    return { ...projectContext(PROJECT_ROOT, runtime), dashboard: currentDashboard() };
  }
  const [deviceId, device] = pickDevice(args.deviceId);
  if (!device) throw new Error("No device available");
  if (name === "get_capabilities") {
    const state = await readInstrumentation((command, payload) => sendDeviceCommand(deviceId, command, payload));
    return { deviceId, ...describeCapabilities(state) };
  }
  if (name === "save_flow") {
    if (!recorder.acts.length) throw new Error("Nothing recorded: call start_recording, drive the app, then stop_recording");
    if (recorder.active) throw new Error("Recording is still active: call stop_recording before save_flow");
    const recorded = buildFlow(recorder, device.history);
    if (!recorded.clean) throw new Error("The recording contains a failure and cannot become a regression scenario");
    const flow = durableFlowFromRecorded(recorded, {
      description: args.description,
      finalCursor: recorder.endCursor,
      visualEvidence: {
        screenshots: args.screenshotPolicy ?? "important-and-failure",
        final: true,
      },
    });
    return writeHubflow(PROJECT_ROOT, args.path, flow);
  }
  if (name === "run_flow") {
    const runKey = flowRunKey(args.path, deviceId);
    if (activeFlowRuns.has(runKey)) {
      return { ok: false, reason: "flow-already-running", path: args.path, run: activeFlowRuns.get(runKey) };
    }
    const flow = await readHubflow(PROJECT_ROOT, args.path);
    activeFlowRuns.set(runKey, { status: "running", steps: [], startedAt: Date.now() });
    try {
      const result = await runHubflow(flow, {
        projectRoot: PROJECT_ROOT,
        flowPath: args.path,
        runId: `${new Date().toISOString().replace(/[:.]/g, "-")}-${String(deviceId).replace(/[^a-z0-9_-]/gi, "-")}`,
        invoke: (tool, toolArgs) => handleMcpTool(tool, { ...resolveFlowVariables(toolArgs), deviceId }),
        getCursor: () => device.lastSeq ?? 0,
        onProgress: (run) => {
          activeFlowRuns.set(runKey, run);
          broadcastToDashboards({ kind: "flow.progress", path: args.path, run });
        },
        capture: SCREENSHOT_POLICY.mode === "off" ? undefined : async ({ path }) => {
          const shot = await screenshotNative({ target: args.target });
          const bytes = Buffer.from(shot.__mcpImage.data, "base64");
          writeFileSync(path, bytes);
          const decoded = decodePng(bytes);
          return { target: shot.target, mimeType: "image/png", width: decoded.width, height: decoded.height };
        },
        collectFailureEvidence: async () => {
          // Read the host-side OS log immediately. A native Fabric crash tears
          // down the JS surface and its socket, so asking the device runtime is
          // both too late and the wrong layer.
          const logs = await getNativeLogs({ target: args.target, lines: 500 });
          const selected = selectNativeFailureLogs(logs.lines, 80);
          return {
            kind: "native-logs",
            target: logs.target,
            capturedCount: logs.count,
            count: selected.length,
            lines: selected,
            note: selected.length
              ? "Native crash-related lines captured immediately after the flow failure."
              : "Native logs were captured, but no known crash signature matched the bounded window.",
          };
        },
      });
      broadcastToDashboards({ kind: "flow.finished", path: args.path, run: result });
      return result;
    } finally {
      activeFlowRuns.delete(runKey);
    }
  }
  if (name === "get_app_info") {
    const info = eventsOfType(device, ["app.info", "net.info"], 100);
    return { device: deviceSummary([deviceId, device]), events: info };
  }
  if (name === "get_logs") {
    const limit = Math.max(1, Math.min(Number(args.limit ?? 100) || 100, 1000));
    const contains = String(args.contains ?? "").toLowerCase();
    const match = (event) => {
      if (event.type !== "console") return false;
      if (args.level && event.payload?.level !== args.level) return false;
      if (!contains) return true;
      try { return JSON.stringify(event.payload ?? "").toLowerCase().includes(contains); } catch { return false; }
    };
    const since = optionalCursor(args.since);
    if (since === null) {
      const logs = device.history.filter(match).slice(-limit);
      return { count: logs.length, logs, cursor: device.lastSeq ?? 0, firstCursor: device.history[0]?.seq ?? null };
    }
    const page = await readEventsAfter(device, since, {
      match,
      limit,
      // The payload is serialized the same way inside the line, so a line
      // without the text cannot match: most lines are skipped unparsed
      prefilter: (line) => line.includes('"type":"console"') && (!contains || line.toLowerCase().includes(contains)),
    });
    const { events: logs, ...rest } = page;
    return { count: logs.length, logs, ...rest };
  }
  if (name === "get_recent_network") {
    const events = eventsOfType(device, ["network.request", "network.response", "network.error"], args.limit);
    // An empty array is the answer an agent misreads: it looks like "the
    // app sent nothing" when it usually means "nothing was wrapped". The
    // device is only asked on that path, so a normal call stays one hop.
    if (events.length) return { count: events.length, events };
    const state = await readInstrumentation((command, payload) => sendDeviceCommand(deviceId, command, payload));
    return { count: 0, events, capture: explainEmptyNetwork(state) };
  }
  if (name === "get_crashes") return eventsOfType(device, ["crash"], args.limit);
  if (name === "get_endpoint_stats") {
    const requests = new Map();
    for (const event of eventsOfType(device, ["network.request", "network.response", "network.error"], 1000)) {
      const payload = event.payload ?? {};
      if (event.type === "network.request") {
        requests.set(payload.requestId, { method: payload.method, url: payload.url });
      } else {
        const request = requests.get(payload.requestId);
        if (request) Object.assign(request, {
          status: payload.status,
          durationMs: payload.durationMs,
          error: event.type === "network.error",
        });
      }
    }
    const groups = new Map();
    for (const request of requests.values()) {
      let path = request.url;
      try { path = new URL(request.url).pathname; } catch { /* relative URL */ }
      const key = `${request.method ?? "GET"} ${path}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(request);
    }
    const percentile = (values, ratio) => {
      if (!values.length) return null;
      const sorted = values.slice().sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
    };
    const stats = Array.from(groups.entries()).map(([endpoint, calls]) => {
      const durations = calls.map((call) => call.durationMs).filter(Number.isFinite);
      return {
        endpoint,
        calls: calls.length,
        errors: calls.filter((call) => call.error || call.status >= 400).length,
        p50Ms: percentile(durations, 0.5),
        p95Ms: percentile(durations, 0.95),
      };
    }).sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0));
    if (stats.length) return stats;
    const state = await readInstrumentation((command, payload) => sendDeviceCommand(deviceId, command, payload));
    return { endpoints: [], capture: explainEmptyNetwork(state) };
  }
  if (name === "query_sqlite") {
    if (!/^\s*(select|pragma)\b/i.test(String(args.sql ?? ""))) throw new Error("Read-only: SELECT or PRAGMA only");
    const response = await sendDeviceCommand(deviceId, "sqlite.query", { sql: args.sql });
    if (response.error) throw new Error(response.error);
    return response.result;
  }
  if (name === "capture_store_screenshots") {
    /**
     * The one place pixels are captured without an agent paying to look
     * at them: the files go to disk and the answer is a list of paths.
     * That is also why it does not go through screenshot_native and its
     * budget, which exists to stop an agent VERIFYING with images.
     */
    return captureStoreScreenshots(args, {
      projectRoot: PROJECT_ROOT,
      decodePng,
      screenshot: (options) => screenshotNative(options),
      runAction: async (actionName, actionArgs) => {
        const response = await sendDeviceCommand(deviceId, "action.run", { name: actionName, args: actionArgs });
        if (response.error) throw new Error(`action ${actionName}: ${response.error}`);
        return response.result;
      },
      queryUi: async (selector) => {
        const response = await sendDeviceCommand(deviceId, "ui.query", selector);
        if (response.error) throw new Error(response.error);
        return response.result;
      },
      waitForEvent: ({ type, payloadContains, timeoutMs }) => new Promise((resolve) => {
        const waiter = {
          deviceId,
          match: (event) => {
            if (type && !String(event.type).includes(String(type))) return false;
            if (payloadContains) {
              try {
                if (!JSON.stringify(event.payload ?? "").includes(String(payloadContains))) return false;
              } catch { return false; }
            }
            return true;
          },
          resolve: (event) => resolve({ timedOut: false, event }),
          timer: setTimeout(() => {
            eventWaiters.delete(waiter);
            resolve({ timedOut: true, event: null });
          }, timeoutMs),
        };
        eventWaiters.add(waiter);
      }),
    });
  }
  if (name === "run_action") {
    const response = await sendDeviceCommand(deviceId, "action.run", { name: args.name, args: args.args });
    if (response.error) throw new Error(response.error);
    return response.result;
  }
  if (name === "list_actions") {
    const registrations = eventsOfType(device, ["actions.register"], 1000);
    const latest = registrations[registrations.length - 1];
    const actions = latest?.payload?.actions ?? [];
    if (actions.length) return { actions };
    const state = await readInstrumentation((command, payload) => sendDeviceCommand(deviceId, command, payload));
    return { actions, note: explainEmptyRegistry(state, "actions") };
  }
  if (name === "get_ui_tree" || name === "query_ui" || name === "ui_act") {
    const command = { get_ui_tree: "ui.tree", query_ui: "ui.query", ui_act: "ui.act" }[name];
    const { deviceId: _ignored, recordAs: _recordAs, ...payload } = args;
    if (name === "ui_act" && recorder.active && needsRecordedVariable({
      action: payload.action,
      selector: { by: payload.by, value: payload.value, name: payload.name, within: payload.within },
      recordAs: args.recordAs,
    })) {
      throw new Error("Sensitive type actions require recordAs while recording");
    }

    /**
     * A UI is asynchronous. query_ui answering "nothing matched" during a
     * screen transition reads exactly like a regression, and reporting one
     * that does not exist costs more than the wait. It now retries on an
     * empty result, like assert does; pass timeoutMs: 0 to opt out.
     */
    if (name === "query_ui") {
      const deadline = Date.now() + Math.min(Number(args.timeoutMs ?? 1000) || 0, 30000);
      for (;;) {
        const attempt = await sendDeviceCommand(deviceId, command, payload);
        if (attempt.error) throw new Error(attempt.error);
        if (attempt.result?.count > 0 || Date.now() >= deadline) {
          for (const match of attempt.result?.matches ?? []) {
            if (match.source) match.source = await upgradeSource(match.source, args.metroUrl ? { metroUrl: String(args.metroUrl) } : {});
          }
          return attempt.result;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    // The cursor is read before acting. Following events are temporally
    // associated with the action; background work may also emit events.
    const cursorBefore = device.lastSeq ?? 0;
    const response = await sendDeviceCommand(deviceId, command, payload);
    if (response.error) throw new Error(response.error);
    // React 19 dropped _debugSource, so the cascade lands on owner stacks,
    // which are BUNDLE positions. Only Metro can map them back to a file
    // and a line, so the upgrade happens here rather than shipping
    // coordinates no agent can use.
    const metro = args.metroUrl ? { metroUrl: String(args.metroUrl) } : {};
    if (name === "get_ui_tree" && Array.isArray(response.result?.roots)) {
      for (const root of response.result.roots) await upgradeTreeSources(root, metro);
    }
    if (name === "query_ui" && Array.isArray(response.result?.matches)) {
      for (const match of response.result.matches) {
        if (match.source) match.source = await upgradeSource(match.source, metro);
      }
    }
    if (name === "ui_act" && response.result) {
      /**
       * Every element ui_act names, not just the one the selector matched.
       *
       * `actedOn` is the element the action REALLY reached (the input
       * inside the container, the Pressable above the view), so it is the
       * location an agent goes to edit, and the candidate lists are what a
       * refusal is for. Upgrading only `target` shipped those as raw
       * bundle coordinates, which is the one thing symbolication exists to
       * prevent, and it was silent about it.
       */
      const described = [
        response.result.target,
        response.result.actedOn,
        ...(Array.isArray(response.result.candidates) ? response.result.candidates : []),
      ];
      await upgradeSources(described, metro);
    }
    if (name === "ui_act" && response.result?.ok) {
      recordAct(recorder, {
        action: payload.action,
        selector: { by: payload.by, value: payload.value, name: payload.name, within: payload.within },
        text: payload.text,
        recordAs: args.recordAs,
        // Without the index the replay runs the SAME selector on ANOTHER
        // element: a flow recorded on the third row of a list came back
        // as a flow on the first one, and nothing in the export said so
        index: payload.index,
        target: response.result.target,
        cursor: cursorBefore,
      });
    }
    return response.result;
  }
  if (name === "freeze_time" || name === "advance_time" || name === "restore_time") {
    const action = { freeze_time: "freeze", advance_time: "advance", restore_time: "restore" }[name];
    const response = await sendDeviceCommand(deviceId, "time.control", { action, iso: args.iso, ms: args.ms });
    if (response.error) throw new Error(response.error);
    return response.result;
  }
  if (name === "mock_network") {
    const { deviceId: _dropped, ...payload } = args;
    const response = await sendDeviceCommand(deviceId, "network.mock", payload);
    if (response.error) throw new Error(response.error);
    return response.result;
  }
  const DEVICE_COMMANDS = {
    list_previews: "preview.list",
    render_component: "preview.render",
    unmount_component: "preview.unmount",
    get_state: "state.get",
    set_state: "state.set",
    set_overlay: "overlay.set",
    get_overlay: "overlay.get",
  };
  if (DEVICE_COMMANDS[name]) {
    const { deviceId: _unused, ...payload } = args;
    const response = await sendDeviceCommand(deviceId, DEVICE_COMMANDS[name], payload);
    if (response.error) throw new Error(response.error);
    // Listing an empty registry: same trap as the network. "No store" and
    // "no registerStore call" read identically and mean opposite things.
    const registry = name === "get_state" ? "stores" : name === "list_previews" ? "previews" : null;
    if (registry && Array.isArray(response.result?.[registry]) && !response.result[registry].length) {
      const state = await readInstrumentation((command, load) => sendDeviceCommand(deviceId, command, load));
      const note = explainEmptyRegistry(state, registry);
      if (note) return { ...response.result, note };
    }
    return response.result;
  }
  if (name === "compare_snapshot") {
    const takenAt = baselineTakenAt(PROJECT_ROOT, args.name);
    const baseline = readBaseline(PROJECT_ROOT, args.name);
    const shot = await screenshotNative({ target: args.target });
    const current = decodePng(Buffer.from(shot.__mcpImage.data, "base64"));
    const diff = diffImages(baseline, current, { withImage: args.withImage === true });
    // The runtime measures in points while the screenshot is in device
    // pixels. Asking the runtime for its own viewport beats reading a
    // screen width the app may never have emitted: on a retina device a
    // missing scale sends the hit test to the wrong element entirely.
    const viewport = await sendDeviceCommand(deviceId, "ui.viewport", {});
    const explained = await explainDiff(diff, {
      maxRatio: args.maxRatio,
      screenWidthPoints: Number(viewport.result?.width) || null,
      changes: changesSince(device.history, takenAt ?? 0),
      hitTest: async (x, y) => {
        const response = await sendDeviceCommand(deviceId, "ui.at", { x, y });
        if (response.error) throw new Error(response.error);
        // Same upgrade as the tree: an owner named without a file turns
        // the explanation back into a guess
        const deepest = response.result?.deepest;
        if (deepest?.source) deepest.source = await upgradeSource(deepest.source, {});
        return response.result;
      },
    });
    if (args.withImage && diff.image) {
      return { __mcpImage: { data: diff.image.toString("base64"), mimeType: "image/png" }, ...explained };
    }
    return explained;
  }
  if (name === "start_recording") {
    return startRecording(recorder, { name: args.name, cursor: device.lastSeq ?? 0 });
  }
  if (name === "stop_recording") return stopRecording(recorder, { cursor: device.lastSeq ?? 0 });
  if (name === "export_flow") {
    if (!recorder.acts.length) {
      throw new Error("Nothing recorded: call start_recording, drive the app with ui_act, then export");
    }
    const flow = buildFlow(recorder, device.history);
    if (args.format === "text") return renderFlowText(flow);
    if (args.format === "mcp") return {
      name: flow.name, clean: flow.clean, attribution: "temporal", calls: renderFlowMcp(flow),
      replayNote: "Before each action, read get_events_since and pass its cursor as since to subsequent event expectations. run_flow scopes these automatically. Review background events before adopting this recording as a test.",
    };
    return flow;
  }
  if (name === "assert") {
    return runAssert(args, {
      history: () => device.history,
      capture: async (kind) => assertionCapture(await readInstrumentation(
        (command, payload) => sendDeviceCommand(deviceId, command, payload)
      ), kind),
      queryUi: async (selector) => {
        const response = await sendDeviceCommand(deviceId, "ui.query", selector);
        if (response.error) throw new Error(response.error);
        return response.result;
      },
    });
  }
  if (name === "get_events_since") {
    const limit = Math.max(1, Math.min(Number(args.limit) || 200, 1000));
    const types = Array.isArray(args.types) && args.types.length ? args.types.map(String) : null;
    const match = (event) => !types || types.some((t) => String(event.type).includes(t));
    const cursor = optionalCursor(args.cursor);
    if (cursor === null) {
      const events = device.history.filter(match).slice(-limit);
      return { cursor: device.lastSeq ?? 0, count: events.length, events, firstCursor: device.history[0]?.seq ?? null };
    }
    const page = await readEventsAfter(device, cursor, {
      match,
      limit,
      prefilter: types ? (line) => types.some((t) => line.includes(t)) : null,
    });
    const { events, cursor: next, ...rest } = page;
    return { cursor: next, count: events.length, events, ...rest };
  }
  if (name === "wait_for_event") {
    const timeoutMs = Math.max(500, Math.min(Number(args.timeoutMs) || 30000, 120000));
    const typePattern = args.type ? String(args.type) : null;
    const payloadPattern = args.payloadContains ? String(args.payloadContains) : null;
    if (!typePattern && !payloadPattern) throw new Error("Pass at least type or payloadContains");
    const since = optionalCursor(args.since);
    const failOnDisconnect = args.failOnDisconnect === true;
    const after = (event) => since === null || Number(event.seq ?? 0) > since;
    const matches = (event) => {
      if (typePattern && !String(event.type).includes(typePattern)) return false;
      if (payloadPattern) {
        try {
          if (!JSON.stringify(event.payload ?? "").includes(payloadPattern)) return false;
        } catch { return false; }
      }
      return true;
    };
    const isDisconnect = (event) => failOnDisconnect && event.type === "device.disconnected" &&
      event.payload?.deviceId === deviceId;
    const match = (event) => after(event) && (matches(event) || isDisconnect(event));

    /**
     * A wait on an app that is gone cannot succeed, and before this it said
     * so only when its timeout ran out: two minutes per call, on a run that
     * had died an hour earlier. The answer carries the reason the OS gave.
     */
    const disconnected = async (event) => {
      const exit = await exitFor(device, event);
      return {
        ok: false,
        reason: "device-disconnected",
        message: `The app disconnected before a matching event arrived${exit?.reason ? ` (${exit.reason})` : ""}.`,
        hint: "Nothing more will come from this run. Relaunch the app (session_start), take a fresh cursor and wait again.",
        disconnected: true,
        timedOut: false,
        cursor: device.lastSeq ?? 0,
        event,
        exit,
      };
    };

    if (since !== null) {
      const observed = (await readEventsAfter(device, since, { match, limit: 1 })).events[0];
      if (observed) {
        return isDisconnect(observed) && !matches(observed)
          ? disconnected(observed)
          : { timedOut: false, cursor: device.lastSeq ?? 0, event: observed };
      }
    }
    if (failOnDisconnect && !isConnected(device)) {
      const last = [...device.history].reverse().find((event) => event.type === "device.disconnected") ?? null;
      return disconnected(last);
    }
    const hit = await new Promise((resolve) => {
      const waiter = {
        deviceId,
        match,
        resolve,
        timer: setTimeout(() => {
          eventWaiters.delete(waiter);
          resolve(null);
        }, timeoutMs),
      };
      eventWaiters.add(waiter);
    });
    if (!hit) return { timedOut: true, cursor: device.lastSeq ?? 0, event: null };
    if (isDisconnect(hit) && !matches(hit)) return disconnected(hit);
    return { timedOut: false, cursor: device.lastSeq ?? 0, event: hit };
  }
  throw new Error(`Unknown MCP tool: ${name}`);
};

const handleMcpRequest = async (request, bunServer) => {
  if (!isLocalRequest(request, bunServer)) return jsonResponse(mcpError(null, -32000, "MCP is only reachable locally"), 403);
  const origin = request.headers.get("origin");
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return jsonResponse(mcpError(null, -32000, "Origin rejected"), 403);
  }
  if (request.method === "GET") {
    if (request.headers.get("accept")?.includes("text/html")) {
      return Response.redirect(new URL("/", request.url), 302);
    }
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  let message;
  try { message = await request.json(); } catch { return jsonResponse(mcpError(null, -32700, "Invalid JSON"), 400); }
  const { id, method, params } = message;
  if (method === "initialize") {
    // Which agent is driving: Claude Code, Codex, Cursor. The Tools panel
    // reads it, and it is the only place the client ever names itself.
    const client = params?.clientInfo?.name;
    if (typeof client === "string" && client) toolLog.clients.add(client.slice(0, 60));
    return jsonResponse(mcpResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "rn-devtools-hub", version: HUB_VERSION },
      instructions: dashboardAnnouncement(currentDashboard()) + " Start with get_project_context, then get_capabilities. Prefer role/name or testID selectors. After an action, wait_for_event and assert the result. Use screenshots only for visual questions. Error results include a code and hint; follow the hint before replanning.",
    }));
  }
  if (method === "notifications/initialized") return new Response(null, { status: 202 });
  if (method === "ping") return jsonResponse(mcpResult(id, {}));
  if (method === "tools/list") {
    // A tool that is switched off is absent, not present and refusing
    const native = SCREENSHOT_POLICY.mode === "off"
      ? NATIVE_TOOLS.filter((tool) => !PIXEL_TOOLS.has(tool.name))
      : NATIVE_TOOLS;
    return jsonResponse(mcpResult(id, { tools: [...MCP_TOOLS, ...native, ...pluginHost.tools()] }));
  }
  if (method === "tools/call") {
    const startedAt = Date.now();
    const args = params?.arguments ?? {};
    // Everything an agent does passes here, so this is the one place that
    // can measure the loop without asking anyone to instrument anything
    const finish = (outcome) => recordToolCall(toolLog, {
      name: params?.name,
      at: startedAt,
      durationMs: Date.now() - startedAt,
      client: [...toolLog.clients].slice(-1)[0] ?? null,
      selector: args.by ? { by: String(args.by), value: String(args.value ?? "") } : null,
      cursor: cursorFor(args.deviceId),
      ...outcome,
    });
    try {
      const result = await handleMcpTool(params?.name, args);
      /**
       * A tool that says ok:false has failed, and MCP has one field for
       * that. Returning it as a plain success made every declared refusal
       * invisible to a client that only reads isError: an ambiguous
       * selector, an index out of range, a typed value that never landed
       * and a failed assertion all arrived looking exactly like a result.
       * The payload is unchanged, only its status is now truthful, and
       * the telemetry counts it with the other failures instead of
       * inflating the success rate.
       */
      const declaredFailure =
        result && typeof result === "object" && !Array.isArray(result) && result.ok === false;
      const output = declaredFailure ? declaredError(result) : result;
      if (declaredFailure) {
        finish({
          ok: false,
          error: output.message,
          bytes: sizeOfResult(output),
        });
      } else {
        const emptiness = readEmptiness(output);
        finish({ ok: true, bytes: sizeOfResult(output), empty: emptiness.empty, emptyReason: emptiness.reason });
      }
      if (result && typeof result === "object" && result.__mcpImage) {
        const { __mcpImage, ...rest } = output;
        return jsonResponse(mcpResult(id, {
          content: [
            { type: "image", data: __mcpImage.data, mimeType: __mcpImage.mimeType },
            { type: "text", text: JSON.stringify(rest) },
          ],
          ...(declaredFailure ? { isError: true } : {}),
        }));
      }
      return jsonResponse(mcpResult(id, mcpText(output, declaredFailure)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const output = errorEnvelope(message);
      finish({ ok: false, error: output.message, bytes: sizeOfResult(output) });
      return jsonResponse(mcpResult(id, mcpText(output, true)));
    }
  }
  return jsonResponse(mcpError(id, -32601, `Unknown method: ${method}`), 404);
};

const broadcastToDashboards = (message) => {
  const raw = JSON.stringify(message);
  for (const ws of dashboards) {
    try {
      ws.send(raw);
    } catch {
      // dashboard gone
    }
  }
};

const deviceListPayload = () =>
  Array.from(devices.entries()).map(([id, device]) => ({
    id,
    appName: device.appName,
    deviceName: device.deviceName,
    connectedAt: device.connectedAt,
    connected: isConnected(device),
    sessions: device.sessions ?? 1,
    eventCount: device.history.length,
  }));

const startServer = (port) => serve({
  port,
  allowUpgrade: allowDeviceUpgrade,
  // Bun kills idle requests after 10 s by default: wait_for_event
  // long-polls (up to 120 s) and native log dumps need much more
  idleTimeout: 240,
  async fetch(request, bunServer) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") return handleMcpRequest(request, bunServer);
    // The SDK's own code, for the web preview page (no token: the page
    // cannot know it, and these are the npm package's public files)
    if (url.pathname.startsWith("/web-preview/sdk/") && request.method === "GET") {
      return serveWebPreviewSdk(url.pathname);
    }

    // Dashboard data and actions are protected by the hub token
    if (url.pathname === "/flows" || url.pathname.startsWith("/flows/") || url.pathname.startsWith("/design/") || url.pathname.startsWith("/mirror/") || url.pathname.startsWith("/native/") || url.pathname.startsWith("/project/") || url.pathname.startsWith("/tools/") || url.pathname.startsWith("/plugins/")) {
      if (!hasValidToken(url)) return jsonResponse({ error: "Invalid token" }, 401);

      if (url.pathname === "/flows" && request.method === "GET") {
        return jsonResponse({ flows: await flowCatalogForDashboard() });
      }
      if (url.pathname === "/flows/run" && request.method === "POST") {
        if (!hasLocalOrigin(request)) return jsonResponse({ error: "Origin rejected" }, 403);
        let body;
        try { body = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON body" }, 400); }
        const [selectedDeviceId, selected] = pickDevice(body.deviceId);
        if (!selected) return jsonResponse({ error: "No device available" }, 422);
        let runKey;
        try {
          runKey = flowRunKey(body.path, selectedDeviceId);
          await readHubflow(PROJECT_ROOT, body.path);
        } catch (error) {
          return jsonResponse({ error: String(error?.message ?? error) }, 422);
        }
        if (activeFlowRuns.has(runKey) || flowRunReservations.has(runKey)) {
          return jsonResponse({ error: "Flow already running" }, 409);
        }
        flowRunReservations.add(runKey);
        handleMcpTool("run_flow", body)
          .catch((error) => {
            const run = { ok: false, status: "failed", reason: "runner-error", message: String(error?.message ?? error), finishedAt: Date.now() };
            broadcastToDashboards({ kind: "flow.finished", path: body.path, run });
          })
          .finally(() => flowRunReservations.delete(runKey));
        return jsonResponse({ ok: true, status: "running", path: body.path }, 202);
      }
      if (url.pathname === "/flows/repair" && request.method === "POST") {
        if (!hasLocalOrigin(request)) return jsonResponse({ error: "Origin rejected" }, 403);
        let body;
        try { body = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON body" }, 400); }
        try {
          return jsonResponse(await proposeHubflowRepair(PROJECT_ROOT, body.path, body));
        } catch (error) {
          return jsonResponse({ error: String(error?.message ?? error) }, 422);
        }
      }
      if (url.pathname === "/flows/artifact" && request.method === "GET") {
        try {
          const file = await resolveHubflowArtifact(
            PROJECT_ROOT,
            url.searchParams.get("flowKey"),
            url.searchParams.get("runId"),
            url.searchParams.get("file"),
          );
          return new Response(readFileSync(file), {
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        } catch (error) {
          return jsonResponse({ error: String(error?.message ?? error) }, 404);
        }
      }

      if (url.pathname === "/native/targets") return jsonResponse(await listTargets());
      if (url.pathname === "/native/logs") {
        try {
          return jsonResponse(await getNativeLogs({
            target: url.searchParams.get("target") || undefined,
            lines: url.searchParams.get("lines") || undefined,
            filter: url.searchParams.get("filter") || undefined,
            process: url.searchParams.get("process") || undefined,
            sinceMinutes: url.searchParams.get("sinceMinutes") || undefined,
          }));
        } catch (error) {
          return jsonResponse({ error: String(error?.message ?? error) }, 502);
        }
      }
      if (url.pathname === "/project/context") {
        // Same answer as the MCP tool. A stale native build is the most
        // common way to lose an afternoon here, and a developer opening
        // the dashboard will not think to ask an agent about it.
        const [contextDeviceId, contextDevice] = pickDevice(url.searchParams.get("deviceId"));
        let runtime = null;
        if (contextDevice && contextDevice.ws.readyState === 1) {
          const response = await sendDeviceCommand(contextDeviceId, "context.runtime", {});
          if (!response.error) runtime = response.result ?? null;
        }
        return jsonResponse(projectContext(PROJECT_ROOT, runtime));
      }
      if (url.pathname === "/design/manifest") return jsonResponse(designManifest());
      if (url.pathname === "/design/asset") return serveProjectAsset(url.searchParams.get("path"));
      if (url.pathname === "/tools/stats") return jsonResponse(summarizeTools(toolLog));
      if (url.pathname === "/plugins/list") return jsonResponse(pluginHost.describe());
      if (url.pathname === "/mirror/sources") {
        return jsonResponse(await listMirrorSources(url.searchParams.get("quick") === "1"));
      }
      if (url.pathname === "/mirror/adb-pair" && request.method === "POST") {
        // "Wireless debugging" pairing (Android 11+): ip:port + code shown
        // on the phone under "Pair device with pairing code"
        try {
          const { host, code } = await request.json();
          if (!/^[A-Za-z0-9.:\[\]-]+$/.test(String(host ?? "")) || !/^\d{6}$/.test(String(code ?? ""))) {
            return jsonResponse({ error: "Invalid pairing address or code" }, 400);
          }
          const result = await runCommand(["adb", "pair", String(host), String(code)], 15000);
          const output = new TextDecoder().decode(result.bytes).trim();
          return jsonResponse({ ok: /successfully paired/i.test(output), output: output || result.error });
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }
      }
      if (url.pathname === "/mirror/adb-connect" && request.method === "POST") {
        // adb connection over Wi-Fi: the phone must have wireless
        // debugging enabled (or have run "adb tcpip 5555" over USB first)
        try {
          const { host } = await request.json();
          if (!/^[A-Za-z0-9.:\[\]-]+$/.test(String(host ?? ""))) {
            return jsonResponse({ error: "Invalid address" }, 400);
          }
          const result = await runCommand(["adb", "connect", String(host)], 10000);
          const output = new TextDecoder().decode(result.bytes).trim();
          return jsonResponse({ ok: /connected/i.test(output), output: output || result.error });
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }
      }
      if (url.pathname === "/mirror/frame") return captureMirrorFrame(url.searchParams.get("source"));
      // The dashboard's "Web preview" button: same code path as the MCP tool
      if (url.pathname === "/mirror/web-preview" && request.method === "POST") {
        let body = {};
        try { body = await request.json(); } catch { /* defaults */ }
        try {
          const result = body.stop
            ? await stopWebPreview({ target: body.target })
            : await startWebPreview({ device: body.device, url: body.url, waitMs: 0 }, {
              projectRoot: PROJECT_ROOT,
              hubPort: activePort,
              waitForApp: waitForAnyDeviceEvent,
            });
          return jsonResponse(result);
        } catch (error) {
          return jsonResponse({ error: error.message }, 400);
        }
      }
      if (url.pathname === "/mirror/input" && request.method === "POST") {
        try {
          return await sendMirrorInput(await request.json());
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }
      }
      return jsonResponse({ error: "Unknown route" }, 404);
    }

    // Upgrade WebSocket
    if (!allowDeviceUpgrade(request.headers.get("origin"))) {
      return new Response("Forbidden origin", { status: 403 });
    }
    if (bunServer.upgrade(request, { data: { role: null, deviceId: null, address: bunServer.requestIP?.(request)?.address ?? null } })) {
      return undefined;
    }
    // Static dashboard
    return new Response(readDashboard(), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer" },
    });
  },

  websocket: {
    open() {
      // The role is determined by the first "hello" message
    },

    message(ws, raw) {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }

      // --- Handshake ---
      if (message.kind === "hello") {
        if (message.role === "device") {
          const address = ws.data.address ?? null;
          const platform = typeof message.platform === "string" && message.platform ? message.platform : null;
          const appId = typeof message.appId === "string" && /^[A-Za-z0-9._-]+$/.test(message.appId) ? message.appId : null;
          // A stable id names the device outright. Without one, the same
          // app on the same device coming back takes its previous entry
          const deviceId = message.stableId
            ? `s-${message.stableId}`
            : reattachableDevice(message, address) ?? `d${nextDeviceId++}`;
          ws.data.role = "device";
          ws.data.deviceId = deviceId;

          const existing = devices.get(deviceId);
          const wasDisconnectedAt = existing?.disconnectedAt ?? null;
          if (existing) {
            // The new socket becomes current BEFORE the old one is closed,
            // so the old one's close is not mistaken for the app leaving
            const previous = existing.ws;
            existing.ws = ws;
            try { if (previous !== ws) previous.close(); } catch { /* already closed */ }
            existing.appName = message.appName ?? existing.appName;
            existing.deviceName = message.deviceName ?? existing.deviceName;
            existing.platform = platform ?? existing.platform ?? null;
            existing.appId = appId ?? existing.appId ?? null;
            existing.address = address ?? existing.address ?? null;
            existing.connectedAt = Date.now();
            existing.disconnectedAt = null;
            existing.redirected = false;
            existing.sessions = (existing.sessions ?? 1) + 1;
            /**
             * One device, one session file per hub run. A restart used to
             * open a new file, so an app Android killed mid-run left its
             * run in two halves; the restart is now an event inside the
             * file (device.disconnected, device.exit, device.connected),
             * which is the part an investigation needs to see.
             */
            if (!existing.sessionFile || !existsSync(existing.sessionFile)) {
              const reopened = openSession(PROJECT_ROOT, deviceId, {
                appName: existing.appName,
                deviceName: existing.deviceName,
                startedAt: Date.now(),
              });
              existing.sessionFile = reopened?.file ?? null;
              existing.sessionId = reopened?.id ?? null;
              existing.sessionFirstSeq = (existing.lastSeq ?? 0) + 1;
              pruneSessions(PROJECT_ROOT);
            }
            console.log(`[hub] device reconnected: ${existing.deviceName} (${deviceId}, connection ${existing.sessions})`);
          } else {
            const opened = openSession(PROJECT_ROOT, deviceId, {
              appName: message.appName ?? "app",
              deviceName: message.deviceName ?? "device",
              startedAt: Date.now(),
            });
            devices.set(deviceId, {
              ws,
              createdBy: ws,
              appName: message.appName ?? "app",
              deviceName: message.deviceName ?? "device",
              stableId: message.stableId ? String(message.stableId) : null,
              platform,
              appId,
              address,
              connectedAt: Date.now(),
              disconnectedAt: null,
              sessions: 1,
              history: [],
              lastSeq: 0,
              sessionFile: opened?.file ?? null,
              sessionId: opened?.id ?? null,
              sessionFirstSeq: 1,
            });
            pruneSessions(PROJECT_ROOT);
            console.log(`[hub] device connected: ${message.deviceName} (${deviceId})`);
          }
          // After the lookup, so an app coming back after a long absence
          // still finds its entry; the other ghosts go now
          pruneGhostDevices();
          const device = devices.get(deviceId);
          emitHubEvent(deviceId, "device.connected", {
            deviceId,
            appName: device.appName,
            deviceName: device.deviceName,
            platform: device.platform ?? null,
            appId: device.appId ?? null,
            connection: device.sessions,
            reconnect: Boolean(existing),
            ...(wasDisconnectedAt ? { awayMs: Date.now() - wasDisconnectedAt } : {}),
          });
          broadcastToDashboards({ kind: "devices", devices: deviceListPayload() });

          // Only an SDK that announced it can follow a redirect is told
          // anything: an older one would keep talking to a hub that had
          // stopped listening to it
          if (Array.isArray(message.features) && message.features.includes("redirect")) {
            redirectTarget([message.appName, appId]).then(async (owner) => {
              if (devices.get(deviceId)?.ws !== ws || ws.readyState !== 1) return;
              if (!owner) {
                ws.send(JSON.stringify({ kind: "welcome", deviceId, project: { name: PROJECT_NAME, port: activePort } }));
                return;
              }
              await ensurePeerRoute(owner.port, address);
              if (devices.get(deviceId)?.ws !== ws || ws.readyState !== 1) return;
              ws.data.redirectedTo = owner.port;
              ws.send(JSON.stringify({
                kind: "redirect",
                port: owner.port,
                project: { name: owner.name, directory: owner.directory },
              }));
              console.log(`[hub] ${message.appName ?? "app"} belongs to ${owner.directory ?? owner.name} (port ${owner.port}): sent it there`);
            }).catch(() => {
              try { ws.send(JSON.stringify({ kind: "welcome", deviceId })); } catch { /* gone */ }
            });
          }
        } else if (message.role === "dashboard") {
          if (message.token !== HUB_TOKEN) {
            ws.close(1008, "Invalid hub token");
            return;
          }
          ws.data.role = "dashboard";
          dashboards.add(ws);
          console.log("[hub] dashboard connected");
          // Initial snapshot: device list + history
          ws.send(JSON.stringify({ kind: "devices", devices: deviceListPayload() }));
          for (const [deviceId, device] of devices) {
            ws.send(
              JSON.stringify({ kind: "events", deviceId, events: device.history })
            );
          }
        }
        return;
      }

      // Application-level heartbeat. React Native exposes no portable
      // WebSocket ping frames, so this detects half-open sockets after a hub
      // restart, a network transition or return from a native activity.
      if (message.kind === "ping" && ws.data.role === "device") {
        ws.send(JSON.stringify({ kind: "pong", ts: message.ts ?? Date.now() }));
        return;
      }

      // --- Events coming from a device ---
      if (message.kind === "events" && ws.data.role === "device") {
        const device = devices.get(ws.data.deviceId);
        if (!device) return;
        // Screen frames do not go into the history (too heavy):
        // they are broadcast live, only the most recent one is kept
        const frames = message.events.filter((e) => e.type === "screen.frame");
        const others = message.events.filter((e) => e.type !== "screen.frame");
        // Monotonic per-device cursor: lets agents poll with
        // get_events_since without missing or re-reading events
        device.lastSeq = device.lastSeq ?? 0;
        for (const event of others) event.seq = ++device.lastSeq;
        // The in-memory history stays capped for the dashboard; the file
        // is what makes an investigation possible hours later
        pushHistory(device, others);
        appendEvents(device.sessionFile, others);
        notifyEventWaiters(ws.data.deviceId, others);
        if (frames.length) device.lastFrame = frames[frames.length - 1];
        broadcastToDashboards({
          kind: "events",
          deviceId: ws.data.deviceId,
          events: message.events,
        });
        return;
      }

      // --- Command result coming from a device ---
      if (message.kind === "commandResult" && ws.data.role === "device") {
        const pendingMcp = pendingMcpCommands.get(message.requestId);
        if (pendingMcp) {
          clearTimeout(pendingMcp.timer);
          pendingMcpCommands.delete(message.requestId);
          pendingMcp.resolve({ result: message.result, error: message.error });
        }
        broadcastToDashboards({
          kind: "commandResult",
          deviceId: ws.data.deviceId,
          requestId: message.requestId,
          command: message.command,
          result: message.result,
          error: message.error,
        });
        return;
      }

      // --- Command from a dashboard to a device ---
      if (message.kind === "command" && ws.data.role === "dashboard") {
        const device = devices.get(message.deviceId);
        if (!device || device.ws.readyState !== 1) {
          ws.send(
            JSON.stringify({
              kind: "commandResult",
              deviceId: message.deviceId,
              requestId: message.requestId,
              command: message.command,
              error: "Device not connected",
            })
          );
          return;
        }
        device.ws.send(
          JSON.stringify({
            type: "command",
            command: message.command,
            requestId: message.requestId,
            payload: message.payload,
          })
        );
        return;
      }

      // --- History purge requested by a dashboard ---
      if (message.kind === "clearHistory" && ws.data.role === "dashboard") {
        for (const device of devices.values()) {
          device.history = [];
        }
        broadcastToDashboards({ kind: "historyCleared" });
      }
    },

    close(ws) {
      if (ws.data.role === "dashboard") {
        dashboards.delete(ws);
        console.log("[hub] dashboard disconnected");
      } else if (ws.data.role === "device" && ws.data.deviceId) {
        const deviceId = ws.data.deviceId;
        const device = devices.get(deviceId);
        // A socket that was replaced by a newer one is not the app leaving
        if (!device || device.ws !== ws) return;
        device.disconnectedAt = Date.now();
        if (ws.data.redirectedTo) {
          // It went to its own project's hub. An entry this socket created
          // is removed whole, session file included: it was never ours
          if (device.createdBy === ws && (device.sessions ?? 1) === 1) {
            devices.delete(deviceId);
            try { if (device.sessionFile) unlinkSync(device.sessionFile); } catch { /* already gone */ }
          } else {
            device.redirected = true;
          }
          broadcastToDashboards({ kind: "devices", devices: deviceListPayload() });
          return;
        }
        console.log(`[hub] device disconnected: ${device.deviceName} (${deviceId})`);
        // The probe is registered before the event goes out, so a waiter
        // woken by the event already finds the reason being looked up
        const disconnectSeq = (device.lastSeq ?? 0) + 1;
        device.exitProbe = {
          seq: disconnectSeq,
          promise: probeExit(deviceId, device, { since: device.connectedAt, disconnectSeq }).catch(() => null),
        };
        emitHubEvent(deviceId, "device.disconnected", {
          deviceId,
          appName: device.appName,
          deviceName: device.deviceName,
          connection: device.sessions ?? 1,
          connectedForMs: Date.now() - (device.connectedAt ?? Date.now()),
          lastCursor: disconnectSeq - 1,
        });
        // Keep the history but mark as disconnected
        broadcastToDashboards({ kind: "devices", devices: deviceListPayload() });
      }
    },
  },
});

const isPortTaken = (error) => /in use|EADDRINUSE/i.test(String(error?.message ?? error));

/**
 * Binds a port, and says which one.
 *
 * With one hub per project (which the product asks for as soon as two apps
 * are open), the second one used to die on the default port and leave the
 * developer to pick another by hand. Trying the next few is the obvious
 * fix, and the dangerous one: a hub silently listening somewhere else is a
 * device that never connects and an agent that reports an app problem. So
 * the fallback exists, and it is announced loudly, with the line to copy.
 */
const listen = async () => {
  const candidates = EXPLICIT_PORT !== null
    ? [EXPLICIT_PORT]
    : Array.from({ length: LAST_FALLBACK_PORT - DEFAULT_PORT + 1 }, (_, step) => DEFAULT_PORT + step);

  for (const candidate of candidates) {
    try {
      return await startServer(candidate);
    } catch (error) {
      if (!isPortTaken(error)) throw error;
    }
  }

  console.error("");
  if (EXPLICIT_PORT !== null) {
    console.error(`  Port ${EXPLICIT_PORT} is already taken: another hub is probably running`);
    console.error("  (for example for another project).");
    console.error("");
    console.error("  It was asked for explicitly, so this hub will not move elsewhere:");
    console.error("  the app is configured for that port. Free it, or pick another:");
    console.error(`    npx rn-devtools-hub --port ${EXPLICIT_PORT + 1}`);
    console.error("  and point the app's serverUrl at that port.");
  } else {
    console.error(`  Ports ${DEFAULT_PORT} to ${LAST_FALLBACK_PORT} are all taken.`);
    console.error("");
    console.error("  Stop a hub you are no longer using, or name a free port:");
    console.error(`    npx rn-devtools-hub --port ${LAST_FALLBACK_PORT + 1}`);
  }
  console.error("");
  process.exit(1);
};

const server = await listen();
activePort = server.port ?? PORT;
const discovery = writeDiscoveryFile(activePort);

console.log("");
console.log("  rn-devtools-hub");
console.log("  ---------------");
if (!discovery.written && discovery.pid) {
  // Say which hub owns the project, because the stdio bridge follows the
  // file and an agent would otherwise drive the hub with no device on it
  console.log(`  Another hub for this project is already running (pid ${discovery.pid} on port ${discovery.port}).`);
  console.log("  It keeps .rn-devtools/hub.json, so `npx rn-devtools-hub mcp` keeps using it.");
  console.log("");
}
if (EXPLICIT_PORT === null && activePort !== DEFAULT_PORT) {
  // Loud on purpose: a hub on an unexpected port looks exactly like an app
  // that fails to connect, and the developer has no reason to suspect it
  console.log(`  Port ${DEFAULT_PORT} is taken, this hub is on ${activePort}`);
  console.log("  The app will not find it on the default port. Set this in the app,");
  console.log("  then restart Metro so it is inlined into the bundle:");
  console.log(`    EXPO_PUBLIC_RN_DEVTOOLS_PORT=${activePort}`);
  console.log(`  or point serverUrl at ws://<metro-ip>:${activePort} yourself.`);
  console.log("");
}
console.log(`  Dashboard : ${currentDashboard().url}`);
console.log(`  WebSocket : ws://<local-ip>:${activePort}`);
console.log(`  Local MCP : http://127.0.0.1:${activePort}/mcp`);
// A plugin is the one thing here that talks to the outside, so what it
// will contact is printed with it rather than left to be discovered
for (const line of pluginHost.banner()) console.log(line);
if (SCREENSHOT_POLICY.mode === "off") {
  console.log("  Screenshots: off (RN_DEVTOOLS_SCREENSHOTS). Agents prove steps with assert instead.");
} else if (SCREENSHOT_POLICY.mode === "budget") {
  console.log(`  Screenshots: ${SCREENSHOT_POLICY.budget} for this run (RN_DEVTOOLS_SCREENSHOTS)`);
} else if (SCREENSHOT_POLICY.warning) {
  console.log(`  Screenshots: ${SCREENSHOT_POLICY.warning}`);
}
console.log("");
console.log("  The app connects automatically via the Metro server IP.");
console.log("");
