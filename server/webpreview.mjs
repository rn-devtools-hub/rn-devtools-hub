/**
 * Web preview: the app's own JavaScript, running in a headless Chrome that
 * plays a phone, attached to this hub like any other device.
 *
 * It answers the case where there is no simulator to boot: not enough disk
 * for Xcode or an Android emulator, or no wish to wait for a build to see
 * a screen. The page is the app as Metro serves it to a browser (rendered
 * by react-native-web), and the hub turns that page into a device:
 *
 * - a phone screen: viewport, pixel density, touch input, user agent and
 *   safe areas of a real model, through the Chrome DevTools Protocol;
 * - the same SDK connection as a phone, so get_ui_tree, query_ui, ui_act,
 *   assert, the network and the logs work unchanged through the fiber;
 * - a screen the dashboard mirrors and the agent captures and taps, as
 *   target `web:<device>`;
 * - native modules completed rather than crashing (web-preview-runtime.js),
 *   with every simulated call reported.
 *
 * What it is not: native code. A camera, biometrics or push notifications
 * are stand-ins here, and layout comes from the browser's flexbox rather
 * than Yoga. The answers say so; the final check stays on a device.
 *
 * No dependency: Chrome is spawned with --remote-debugging-port and driven
 * over the WebSocket client that Node 22+ and Bun both provide.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_PATH = fileURLToPath(new URL("./web-preview-runtime.js", import.meta.url));
const SDK_DIR = fileURLToPath(new URL("../dist/client/", import.meta.url));

const IOS_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

/**
 * Phones the preview can play. Sizes are CSS points (what React Native
 * calls dp), insets are the portrait safe areas of the real model.
 */
export const WEB_DEVICES = {
  "iphone-15": { name: "iPhone 15", os: "ios", width: 393, height: 852, scale: 3, insets: { top: 59, bottom: 34, left: 0, right: 0 }, userAgent: IOS_UA },
  "iphone-15-pro-max": { name: "iPhone 15 Pro Max", os: "ios", width: 430, height: 932, scale: 3, insets: { top: 59, bottom: 34, left: 0, right: 0 }, userAgent: IOS_UA },
  "iphone-se": { name: "iPhone SE", os: "ios", width: 375, height: 667, scale: 2, insets: { top: 20, bottom: 0, left: 0, right: 0 }, userAgent: IOS_UA },
  "pixel-8": { name: "Pixel 8", os: "android", width: 412, height: 915, scale: 2.625, insets: { top: 24, bottom: 16, left: 0, right: 0 }, userAgent: ANDROID_UA },
  "ipad-air": { name: "iPad Air", os: "ios", width: 820, height: 1180, scale: 2, insets: { top: 24, bottom: 20, left: 0, right: 0 }, userAgent: IPAD_UA },
};

export const DEFAULT_WEB_DEVICE = "iphone-15";
export const DEFAULT_METRO_URL = "http://localhost:8081";

const previews = new Map();

// ====================================================================
// Chrome discovery
// ====================================================================

const onPath = (name, env) => {
  for (const dir of String(env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    if (existsSync(full)) return full;
  }
  return null;
};

/** Where Chrome (or a Chromium build that speaks the same protocol) lives */
export const chromeCandidates = (platform = process.platform, env = process.env) => {
  const list = [];
  if (env.RN_DEVTOOLS_CHROME) list.push(env.RN_DEVTOOLS_CHROME);
  if (platform === "darwin") {
    for (const root of ["/Applications", env.HOME ? join(env.HOME, "Applications") : null]) {
      if (!root) continue;
      list.push(
        join(root, "Google Chrome.app/Contents/MacOS/Google Chrome"),
        join(root, "Chromium.app/Contents/MacOS/Chromium"),
        join(root, "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        join(root, "Brave Browser.app/Contents/MacOS/Brave Browser"),
      );
    }
  } else if (platform === "win32") {
    for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]) {
      if (!root) continue;
      list.push(
        join(root, "Google", "Chrome", "Application", "chrome.exe"),
        join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
      );
    }
  } else {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]) {
      const found = onPath(name, env);
      if (found) list.push(found);
    }
  }
  return list;
};

export const findChrome = ({ platform = process.platform, env = process.env, exists = existsSync } = {}) =>
  chromeCandidates(platform, env).find((candidate) => exists(candidate)) ?? null;

export const NO_CHROME_HINT =
  "The web preview needs Chrome, Chromium, Edge or Brave. Install one, or point RN_DEVTOOLS_CHROME at its binary.";

export const NO_WEBSOCKET_HINT =
  "The web preview drives Chrome over a WebSocket client, which this runtime lacks. Run the hub on Bun or Node 22+.";

// ====================================================================
// Native module files: the web halves the runtime may complete
// ====================================================================

const SOURCE_FILE = /\.(js|jsx|ts|tsx|mjs|cjs)$/;
const PLATFORM_SPLIT = /\.(native|ios|android)\.(js|jsx|ts|tsx|mjs|cjs)$/;
const WEB_FILE = /\.web\.(js|jsx|ts|tsx|mjs|cjs)$/;

const walk = (dir, depth, visit) => {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "__tests__" || entry.name === "__mocks__") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) walk(full, depth - 1, visit);
    } else if (SOURCE_FILE.test(entry.name) && !entry.name.endsWith(".d.ts") && !entry.name.endsWith(".map")) {
      visit(full, entry.name);
    }
  }
};

/**
 * The files that are the web half of a native module in Expo packages:
 * `X.web.js`, or `X.js` next to an `X.native.js` / `X.ios.js`. Read from
 * disk here, because the browser cannot tell an empty native stand-in from
 * an ordinary object, and completing the wrong object would invent methods
 * on something that never promised any.
 */
export const scanNativeModuleFiles = (projectRoot) => {
  const keys = new Set();
  const nodeModules = join(projectRoot, "node_modules");
  const packages = [];
  let top;
  try { top = readdirSync(nodeModules, { withFileTypes: true }); } catch { return []; }
  for (const entry of top) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name === "expo" || entry.name.startsWith("expo-")) packages.push(entry.name);
    if (entry.name === "@expo") {
      try {
        for (const scoped of readdirSync(join(nodeModules, "@expo"))) packages.push(`@expo/${scoped}`);
      } catch { /* unreadable scope */ }
    }
  }
  for (const pkg of packages) {
    const root = join(nodeModules, pkg);
    for (const sub of ["build", "src"]) {
      const dir = join(root, sub);
      if (!existsSync(dir)) continue;
      const byDir = new Map();
      walk(dir, 4, (full, name) => {
        const folder = full.slice(0, full.length - name.length);
        if (!byDir.has(folder)) byDir.set(folder, new Set());
        byDir.get(folder).add(name);
      });
      for (const [folder, names] of byDir) {
        for (const name of names) {
          const key = `${pkg}/${relative(root, join(folder, name)).split("\\").join("/")}`;
          if (WEB_FILE.test(name)) { keys.add(key); continue; }
          if (PLATFORM_SPLIT.test(name)) continue;
          const stem = name.replace(SOURCE_FILE, "");
          const hasNativeTwin = [...names].some((other) =>
            PLATFORM_SPLIT.test(other) && other.replace(PLATFORM_SPLIT, "") === stem);
          if (hasNativeTwin) keys.add(key);
        }
      }
    }
  }
  return [...keys].sort();
};

// ====================================================================
// Chrome DevTools Protocol over the built-in WebSocket client
// ====================================================================

export class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    socket.addEventListener("message", (event) => this.receive(event.data));
    socket.addEventListener("close", () => this.shutdown("Chrome closed the DevTools connection"));
    socket.addEventListener("error", () => this.shutdown("DevTools connection error"));
  }

  static open(url, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.WebSocket !== "function") {
        reject(new Error(NO_WEBSOCKET_HINT));
        return;
      }
      const socket = new globalThis.WebSocket(url);
      const timer = setTimeout(() => {
        try { socket.close(); } catch { /* already closed */ }
        reject(new Error(`Chrome did not accept the DevTools connection within ${timeoutMs} ms`));
      }, timeoutMs);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(new CdpConnection(socket)); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Could not reach Chrome's DevTools endpoint")); }, { once: true });
    });
  }

  receive(data) {
    let message;
    try { message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
    if (message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result ?? {});
      return;
    }
    for (const listener of this.listeners) {
      try { listener(message); } catch { /* a listener must not break the others */ }
    }
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error("The web preview's browser is gone"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer from Chrome within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  shutdown(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    this.pending.clear();
  }

  close() {
    this.shutdown("closed");
    try { this.socket.close(); } catch { /* already closed */ }
  }
}

// ====================================================================
// Preview lifecycle
// ====================================================================

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const webTargetOf = (deviceKey) => `web:${deviceKey}`;

export const isWebTarget = (raw) => typeof raw === "string" && raw.startsWith("web:");

export const parseWebTarget = (raw) => {
  const key = String(raw ?? "").slice("web:".length);
  if (!WEB_DEVICES[key]) {
    throw new Error(`Unknown web target "${raw}": use one of ${Object.keys(WEB_DEVICES).map(webTargetOf).join(", ")}`);
  }
  return key;
};

/** Normalises the Metro URL and refuses anything that is not http(s) */
export const normaliseMetroUrl = (raw) => {
  const value = String(raw ?? DEFAULT_METRO_URL).trim();
  let url;
  try { url = new URL(value); } catch { throw new Error(`Invalid Metro URL: ${raw}`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`Invalid Metro URL: ${raw}`);
  return url.toString();
};

/**
 * Metro answers browsers on "/" with the web app's HTML when the project
 * can render on the web. Anything else means the preview would open on an
 * error page and every later answer would be about that page.
 */
export const probeMetroWeb = async (url, fetchImpl = fetch) => {
  let response;
  try {
    response = await fetchImpl(url, { headers: { Accept: "text/html" }, signal: AbortSignal.timeout(8000) });
  } catch {
    return { ok: false, reason: `Nothing answers at ${url}. Start Metro first (npx expo start), or pass url.` };
  }
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !type.includes("text/html")) {
    return {
      ok: false,
      reason: `Metro at ${url} does not serve the web app (HTTP ${response.status}, ${type || "no content type"}). The project needs react-native-web and react-dom: npx expo install react-dom react-native-web, then restart Metro.`,
    };
  }
  return { ok: true };
};

/** Chrome writes the port it picked, then the browser path, in this file */
export const parseDevToolsActivePort = (text) => {
  const [port, path] = String(text).trim().split("\n");
  const number = Number(port);
  if (!Number.isInteger(number) || number <= 0 || !path?.startsWith("/devtools/browser/")) return null;
  return `ws://127.0.0.1:${number}${path}`;
};

export const chromeArgs = ({ userDataDir, device, visible }) => [
  `--user-data-dir=${userDataDir}`,
  "--remote-debugging-port=0",
  "--remote-allow-origins=*",
  ...(visible ? [] : ["--headless=new"]),
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-features=Translate,MediaRouter",
  "--mute-audio",
  "--hide-scrollbars",
  // The camera gets Chrome's synthetic test pattern and no prompt, so a
  // screen that opens it renders instead of hanging on a dialog
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream",
  `--window-size=${device.width},${device.height + (visible ? 88 : 0)}`,
  "about:blank",
];

/** "DevTools listening on ws://..." as Chrome prints it on stderr */
export const parseDevToolsBanner = (text) =>
  String(text).match(/DevTools listening on (ws:\/\/\S+)/)?.[1] ?? null;

/**
 * Chrome announces its DevTools endpoint twice: on stderr, and in the
 * DevToolsActivePort file of its profile. Either is enough; an exit before
 * both is reported with the last lines Chrome wrote, because "did not
 * start" alone sends the reader looking in the wrong place.
 */
const waitForDevTools = async (child, portFile, timeoutMs) => {
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fromBanner = parseDevToolsBanner(stderr);
    if (fromBanner) return { url: fromBanner };
    try {
      const fromFile = parseDevToolsActivePort(readFileSync(portFile, "utf8"));
      if (fromFile) return { url: fromFile };
    } catch { /* not written yet */ }
    if (child.exitCode !== null || child.signalCode) {
      return { url: null, exit: child.exitCode ?? child.signalCode, stderr };
    }
    await sleep(100);
  }
  return { url: null, exit: null, stderr };
};

const lastLines = (text, count = 4) => String(text ?? "").trim().split("\n").slice(-count).join(" | ");

const summary = (preview) => ({
  target: preview.target,
  platform: "web",
  name: `Web preview (${preview.device.name})`,
  device: preview.deviceKey,
  emulates: preview.device.os,
  state: preview.ready ? "ready" : "starting",
  url: preview.url,
  visible: preview.visible,
  size: { width: preview.width, height: preview.height, scale: preview.device.scale },
  orientation: preview.orientation,
  appearance: preview.appearance,
  deviceName: preview.deviceName,
});

export const listWebPreviews = () => [...previews.values()].map(summary);

export const webPreviewFor = (raw) => {
  const preview = previews.get(parseWebTarget(raw));
  if (!preview) {
    throw new Error(`${raw} is not running: start it with start_web_preview`);
  }
  return preview;
};

const applyMetrics = async (preview) => {
  const { cdp, sessionId, device } = preview;
  const landscape = preview.orientation === "landscape";
  preview.width = landscape ? device.height : device.width;
  preview.height = landscape ? device.width : device.height;
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: preview.width,
    height: preview.height,
    deviceScaleFactor: device.scale,
    mobile: true,
    screenWidth: preview.width,
    screenHeight: preview.height,
    screenOrientation: landscape
      ? { type: "landscapePrimary", angle: 90 }
      : { type: "portraitPrimary", angle: 0 },
  }, sessionId);
  // Safe areas: react-native-safe-area-context reads env(safe-area-inset-*)
  // on the web. Recent Chrome lets DevTools set them; older ones answer an
  // error and the insets stay at zero, which the summary reports.
  const insets = landscape
    ? { top: 0, bottom: device.insets.bottom ? 21 : 0, left: device.insets.top, right: device.insets.top }
    : device.insets;
  try {
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets }, sessionId);
    preview.safeArea = insets;
  } catch {
    preview.safeArea = null;
  }
};

const applyAppearance = async (preview) => {
  await preview.cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: preview.appearance }],
  }, preview.sessionId);
};

const startScreencast = async (preview) => {
  await preview.cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 80,
    maxWidth: Math.round(preview.width * preview.device.scale),
    maxHeight: Math.round(preview.height * preview.device.scale),
    everyNthFrame: 1,
  }, preview.sessionId);
};

/**
 * A screencast started while a page loads can keep the device scale of the
 * moment it started: every frame is then the top-left third of the screen,
 * three times too big. Restarting it once the page has rendered gives the
 * right frames, and costs one frame.
 */
const restartScreencast = async (preview) => {
  await preview.cdp.send("Page.stopScreencast", {}, preview.sessionId).catch(() => {});
  preview.frame = null;
  await startScreencast(preview);
};

/** The project's name, as the generated glue reports it (package.json) */
const projectAppName = (projectRoot) => {
  try {
    return JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")).name ?? "app";
  } catch {
    return "app";
  }
};

/**
 * The SDK modules, served to the preview page so it can import them when
 * the app does not bring its own. Same files as the npm package, so
 * nothing about the app is exposed, and only names from dist/client.
 */
export const serveWebPreviewSdk = (pathname) => {
  const name = pathname.slice("/web-preview/sdk/".length);
  const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
  if (!/^[A-Za-z0-9_-]+(\.js)?$/.test(name)) return new Response("Not found", { status: 404, headers });
  const file = join(SDK_DIR, name.endsWith(".js") ? name : `${name}.js`);
  try {
    return new Response(readFileSync(file, "utf8"), {
      headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" },
    });
  } catch {
    return new Response("SDK not built: run npm run build in rn-devtools-hub", { status: 404, headers });
  }
};

/**
 * Loads the hub's own SDK into the page when the app did not start one.
 *
 * The app's glue, when present, connects while the app starts. Without
 * it, a preview would show pixels and nothing else: the SDK is attached
 * from outside (console, crashes, fetch, and the UI automation reading
 * the fiber through the hook the runtime installed), which is what makes
 * ui_act and assert work on an app that installed nothing. Runs again
 * after every page load, since a reload takes the injected SDK with it.
 */
const SDK_BOOT = (sdkUrl) => `(async () => {
  const info = globalThis.__RN_DEVTOOLS_PREVIEW__;
  if (!info || globalThis.__RN_DEVTOOLS_SDK_ACTIVE__) return "app";
  const { devtools } = await import(${JSON.stringify(sdkUrl)});
  if (globalThis.__RN_DEVTOOLS_SDK_ACTIVE__) return "app";
  devtools.init({ serverUrl: info.hubUrl, appName: info.appName, deviceName: info.deviceName, stableId: info.stableId });
  devtools.attachConsole();
  devtools.attachCrashReporting();
  devtools.attachUiAutomation();
  if (typeof devtools.startPerformanceSampler === "function") devtools.startPerformanceSampler();
  if (typeof globalThis.fetch === "function" && !globalThis.fetch.__rnDevtools) {
    const wrapped = devtools.wrapFetch(globalThis.fetch.bind(globalThis), "fetch");
    wrapped.__rnDevtools = true;
    globalThis.fetch = wrapped;
  }
  // axios goes through XMLHttpRequest in a browser
  if (typeof devtools.attachXhr === "function") devtools.attachXhr(globalThis.XMLHttpRequest, "xhr");
  info.sdk = "hub";
  return "hub";
})()`;

const ensureSdk = async (preview, waitForApp, timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs;
  // Wait for the app to render: its glue, if any, has run by then
  while (Date.now() < deadline) {
    const rendered = await evaluate(preview,
      `!!(document.getElementById("root") || document.body) && (document.getElementById("root") || document.body).childElementCount > 0`).catch(() => false);
    if (rendered) break;
    await sleep(300);
  }
  const own = await evaluate(preview, "!!globalThis.__RN_DEVTOOLS_SDK_ACTIVE__").catch(() => false);
  if (own) {
    preview.sdk = (await evaluate(preview, "globalThis.__RN_DEVTOOLS_PREVIEW__ && globalThis.__RN_DEVTOOLS_PREVIEW__.sdk").catch(() => null)) === "hub" ? "hub" : "app";
    return preview.sdk;
  }
  const waiting = waitForApp
    ? waitForApp({ type: "device.connected", timeoutMs: 15000, deviceName: preview.deviceName })
    : null;
  try {
    preview.sdk = await evaluate(preview, SDK_BOOT(preview.sdkUrl));
  } catch (error) {
    preview.sdk = null;
    preview.sdkError = error.message;
    return null;
  }
  if (waiting && preview.sdk === "hub") {
    const result = await waiting;
    if (!result.timedOut) {
      preview.appConnected = true;
      preview.deviceId = result.event?.payload?.deviceId ?? preview.deviceId ?? null;
    }
  }
  return preview.sdk;
};

const runtimeSource = (config) =>
  `globalThis.__RN_DEVTOOLS_PREVIEW__ = ${JSON.stringify(config)};\n${readFileSync(RUNTIME_PATH, "utf8")}`;

const killChrome = (preview) => {
  const child = preview.chrome;
  if (!child || child.exitCode !== null) return;
  try { child.kill("SIGTERM"); } catch { /* already gone */ }
  setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }, 2000).unref?.();
};

let exitHookInstalled = false;
const installExitHook = () => {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  const stopAll = () => { for (const preview of previews.values()) killChrome(preview); };
  process.on("exit", stopAll);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => { stopAll(); process.exit(0); });
  }
};

/**
 * Starts (or reuses) the preview for one device model.
 *
 * `waitForApp` is the hub's any-device wait: the preview is ready when the
 * app's SDK has connected from the page, which is what every tool other
 * than the pixel ones needs.
 */
export const startWebPreview = async (args = {}, helpers = {}) => {
  const { projectRoot, hubPort, fetchImpl = fetch } = helpers;
  // The MCP dispatcher hands the any-device wait over as waitForEvent
  const waitForApp = helpers.waitForApp ?? helpers.waitForEvent;
  const deviceKey = args.device ?? DEFAULT_WEB_DEVICE;
  const device = WEB_DEVICES[deviceKey];
  if (!device) throw new Error(`Unknown device "${deviceKey}": use one of ${Object.keys(WEB_DEVICES).join(", ")}`);
  const url = normaliseMetroUrl(args.url);
  const appearance = args.appearance === "dark" ? "dark" : "light";
  const waitMs = Math.min(Math.max(Number(args.waitMs) || 45000, 0), 120000);

  const existing = previews.get(deviceKey);
  if (existing) {
    if (existing.url !== url || args.reload) {
      existing.url = url;
      await navigate(existing, url, waitForApp, waitMs);
    }
    return { ok: true, reused: true, ...summary(existing), ...(await appStatus(existing)) };
  }

  if (typeof globalThis.WebSocket !== "function") throw new Error(NO_WEBSOCKET_HINT);
  const chromePath = findChrome();
  if (!chromePath) throw new Error(NO_CHROME_HINT);
  const metro = await probeMetroWeb(url, fetchImpl);
  if (!metro.ok) throw new Error(metro.reason);

  const userDataDir = join(projectRoot, ".rn-devtools", "web-preview", deviceKey);
  mkdirSync(userDataDir, { recursive: true });
  const portFile = join(userDataDir, "DevToolsActivePort");
  rmSync(portFile, { force: true });

  const visible = args.visible === true;
  const chrome = spawn(chromePath, chromeArgs({ userDataDir, device, visible }), { stdio: ["ignore", "ignore", "pipe"] });
  const preview = {
    deviceKey,
    device,
    target: webTargetOf(deviceKey),
    deviceName: `Web preview (${device.name})`,
    stableId: `web-preview-${deviceKey}`,
    url,
    visible,
    appearance,
    orientation: "portrait",
    chrome,
    cdp: null,
    sessionId: null,
    frame: null,
    ready: false,
    startedAt: Date.now(),
    width: device.width,
    height: device.height,
    safeArea: null,
  };
  previews.set(deviceKey, preview);
  installExitHook();
  chrome.on("exit", () => {
    preview.cdp?.shutdown("Chrome exited");
    if (previews.get(deviceKey) === preview) previews.delete(deviceKey);
  });

  try {
    const devtools = await waitForDevTools(chrome, portFile, 30000);
    if (!devtools.url) {
      throw new Error(devtools.exit !== null && devtools.exit !== undefined
        ? `Chrome (${chromePath}) exited with ${devtools.exit} before opening its DevTools port${devtools.stderr ? `: ${lastLines(devtools.stderr)}` : ""}`
        : `Chrome (${chromePath}) did not open its DevTools port within 30 s${devtools.stderr ? `: ${lastLines(devtools.stderr)}` : ""}`);
    }
    preview.cdp = await CdpConnection.open(devtools.url);

    const { targetInfos } = await preview.cdp.send("Target.getTargets");
    let page = targetInfos.find((info) => info.type === "page");
    if (!page) {
      const { targetId } = await preview.cdp.send("Target.createTarget", { url: "about:blank" });
      page = { targetId };
    }
    const { sessionId } = await preview.cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    preview.sessionId = sessionId;

    preview.cdp.onEvent((message) => {
      if (message.sessionId !== preview.sessionId) return;
      if (message.method === "Page.screencastFrame") {
        preview.frame = { bytes: Buffer.from(message.params.data, "base64"), at: Date.now() };
        preview.cdp.send("Page.screencastFrameAck", { sessionId: message.params.sessionId }, preview.sessionId).catch(() => {});
      }
    });

    await preview.cdp.send("Page.enable", {}, sessionId);
    await preview.cdp.send("Runtime.enable", {}, sessionId);
    await applyMetrics(preview);
    await preview.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId);
    await preview.cdp.send("Emulation.setUserAgentOverride", {
      userAgent: device.userAgent,
      platform: device.os === "ios" ? "iPhone" : "Linux armv8l",
    }, sessionId);
    await applyAppearance(preview);

    const origin = new URL(url).origin;
    await preview.cdp.send("Browser.grantPermissions", {
      origin,
      permissions: ["videoCapture", "audioCapture", "geolocation", "notifications", "clipboardReadWrite", "clipboardSanitizedWrite"],
    }).catch(() => {});

    const config = {
      target: preview.target,
      device: deviceKey,
      os: device.os,
      deviceName: preview.deviceName,
      stableId: preview.stableId,
      hubUrl: `ws://127.0.0.1:${hubPort}`,
      appName: projectAppName(projectRoot),
      nativeModuleFiles: scanNativeModuleFiles(projectRoot),
    };
    preview.sdkUrl = `http://127.0.0.1:${hubPort}/web-preview/sdk/index.js`;
    preview.waitForApp = waitForApp;
    // A reload (Fast Refresh falling back, a crash, the agent) drops an
    // injected SDK: put it back once the new page has rendered
    preview.cdp.onEvent((message) => {
      if (message.sessionId !== preview.sessionId || message.method !== "Page.loadEventFired") return;
      if (preview.navigating) return;
      setTimeout(() => restartScreencast(preview).catch(() => {}), 300);
      ensureSdk(preview, waitForApp).catch(() => {});
    });
    await preview.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: runtimeSource(config) }, sessionId);
    await startScreencast(preview);
    await navigate(preview, url, waitForApp, waitMs);
    await restartScreencast(preview);
    return { ok: true, reused: false, ...summary(preview), safeArea: preview.safeArea, ...(await appStatus(preview)) };
  } catch (error) {
    await stopWebPreview({ target: preview.target }).catch(() => {});
    throw error;
  }
};

const navigate = async (preview, url, waitForApp, waitMs) => {
  preview.ready = false;
  preview.navigating = true;
  const waiting = waitForApp && waitMs > 0
    ? waitForApp({ type: "device.connected", timeoutMs: waitMs, deviceName: preview.deviceName })
    : null;
  try {
    await preview.cdp.send("Page.navigate", { url }, preview.sessionId);
    if (waitMs > 0) {
      await ensureSdk(preview, null, waitMs);
      if (waiting) {
        const result = await waiting;
        preview.appConnected = !result.timedOut;
        preview.deviceId = result.event?.payload?.deviceId ?? preview.deviceId ?? null;
      }
    } else {
      // The dashboard does not wait: attach in the background
      ensureSdk(preview, waitForApp).catch(() => {});
    }
  } finally {
    preview.navigating = false;
  }
  preview.ready = true;
};

/** What the page itself says: is the app up, what did it have to fake */
const evaluate = async (preview, expression) => {
  const { result, exceptionDetails } = await preview.cdp.send("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  }, preview.sessionId);
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result?.value;
};

const appStatus = async (preview) => {
  let page = null;
  try {
    page = await evaluate(preview, `(() => {
      const info = globalThis.__RN_DEVTOOLS_PREVIEW__ || {};
      const root = document.getElementById("root") || document.body;
      return {
        title: document.title,
        location: location.pathname + location.search,
        rendered: !!root && root.childElementCount > 0,
        simulated: info.simulated || {},
        patchErrors: info.patchErrors || [],
        // An Alert.alert drawn by the runtime, with its buttons in points,
        // so tap_native can answer it
        alert: (() => {
          const box = document.querySelector("[data-rn-devtools-alert]");
          if (!box) return null;
          const open = (info.alerts || []).filter((a) => a.open).pop() || {};
          return {
            title: open.title ?? null,
            message: open.message ?? null,
            buttons: [...box.querySelectorAll("[data-rn-devtools-alert-button]")].map((b) => {
              const r = b.getBoundingClientRect();
              return { text: b.getAttribute("data-rn-devtools-alert-button"), center: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } };
            }),
          };
        })(),
      };
    })()`);
  } catch { /* page navigating */ }
  return {
    appConnected: preview.appConnected ?? false,
    deviceId: preview.deviceId ?? null,
    // "app": the app's own glue; "hub": loaded by the preview (console,
    // crashes, fetch and UI automation; no custom attachments)
    sdk: preview.sdk ?? null,
    ...(preview.sdkError ? { sdkError: preview.sdkError } : {}),
    page,
    note: preview.appConnected
      ? "The app's SDK is connected: ui_act, query_ui, assert and the event tools act on this preview. Native modules without a web implementation are simulated (see page.simulated)."
      : "The page loaded but no SDK connected to the hub from it (see sdkError). Pixels, taps and the mirror work; the UI tools need the SDK.",
  };
};

export const getWebPreview = async ({ target }) => {
  const preview = webPreviewFor(target ?? soleWebTarget());
  return { ...summary(preview), safeArea: preview.safeArea, ...(await appStatus(preview)) };
};

export const stopWebPreview = async ({ target } = {}) => {
  const raw = target ?? soleWebTarget();
  const key = parseWebTarget(raw);
  const preview = previews.get(key);
  if (!preview) return { ok: true, target: raw, note: "Was not running" };
  previews.delete(key);
  try { await preview.cdp?.send("Browser.close", {}, undefined, 3000); } catch { /* fall back to the signal */ }
  preview.cdp?.close();
  killChrome(preview);
  return { ok: true, target: preview.target };
};

export const soleWebTarget = () => {
  const running = [...previews.values()];
  if (running.length === 1) return running[0].target;
  throw new Error(running.length === 0
    ? "No web preview is running: start one with start_web_preview"
    : `${running.length} web previews are running: pass target (${running.map((p) => p.target).join(", ")})`);
};

// ====================================================================
// Screen and input
// ====================================================================

/**
 * A capture in CSS points (scale 1), so a pixel of the image is a point a
 * tap can be sent to, and the image costs a ninth of a 3x capture.
 */
export const webScreenshot = async ({ target, fullResolution = false }) => {
  const preview = webPreviewFor(target);
  const { data } = await preview.cdp.send("Page.captureScreenshot", {
    format: "png",
    ...(fullResolution ? {} : { clip: { x: 0, y: 0, width: preview.width, height: preview.height, scale: 1 } }),
  }, preview.sessionId);
  return {
    __mcpImage: { data, mimeType: "image/png" },
    target: preview.target,
    size: fullResolution
      ? { width: Math.round(preview.width * preview.device.scale), height: Math.round(preview.height * preview.device.scale), unit: "pixels" }
      : { width: preview.width, height: preview.height, unit: "points" },
  };
};

/** The latest screencast frame, for the dashboard mirror */
export const webMirrorFrame = async (target) => {
  const preview = webPreviewFor(target);
  if (preview.frame) return { bytes: preview.frame.bytes, mimeType: "image/jpeg" };
  const { data } = await preview.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, preview.sessionId);
  return { bytes: Buffer.from(data, "base64"), mimeType: "image/jpeg" };
};

const touch = (preview, type, points) =>
  preview.cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: points.map(({ x, y }) => ({ x, y, radiusX: 2, radiusY: 2, force: 1, id: 0 })),
  }, preview.sessionId);

const requirePoint = (x, y, preview) => {
  const px = Number(x), py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error("Invalid coordinates");
  if (px < 0 || py < 0 || px > preview.width || py > preview.height) {
    throw new Error(`(${px}, ${py}) is off the ${preview.width}x${preview.height} point screen of ${preview.target}`);
  }
  return { x: px, y: py };
};

/** A finger down and up at a point, in CSS points */
export const webTap = async ({ target, x, y }) => {
  const preview = webPreviewFor(target);
  const point = requirePoint(x, y, preview);
  /**
   * A tap gesture goes through Chrome's own input pipeline, which turns it
   * into what a finger produces on a phone browser: touch events, then the
   * compatibility mouse events, the click and the focus. Raw touch events
   * alone pressed buttons but never focused an input, so nothing could be
   * typed after tapping a field.
   */
  await preview.cdp.send("Input.synthesizeTapGesture", {
    x: point.x,
    y: point.y,
    duration: 50,
    tapCount: 1,
    gestureSourceType: "touch",
  }, preview.sessionId);
  return { ok: true, target: preview.target, x: point.x, y: point.y, unit: "points", via: "cdp-tap-gesture" };
};

/** A moving finger: frames every 16 ms over durationMs, like a real drag */
export const webSwipe = async ({ target, x1, y1, x2, y2, durationMs }) => {
  const preview = webPreviewFor(target);
  const from = requirePoint(x1, y1, preview);
  const to = requirePoint(x2, y2, preview);
  const duration = Math.min(Math.max(Math.round(Number(durationMs) || 200), 20), 3000);
  const steps = Math.max(2, Math.round(duration / 16));
  await touch(preview, "touchStart", [from]);
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    await touch(preview, "touchMove", [{ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }]);
    await sleep(duration / steps);
  }
  await touch(preview, "touchEnd", []);
  return { ok: true, target: preview.target, from, to, durationMs: duration, unit: "points", via: "cdp-touch" };
};

export const webText = async ({ target, text }) => {
  const preview = webPreviewFor(target);
  await preview.cdp.send("Input.insertText", { text: String(text) }, preview.sessionId);
  return { ok: true, target: preview.target };
};

const KEYS = {
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  delete: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};

export const webKey = async ({ target, key }) => {
  const preview = webPreviewFor(target);
  if (key === "back") {
    await evaluate(preview, "history.back()");
    return { ok: true, target: preview.target, key };
  }
  if (key === "home") {
    await preview.cdp.send("Page.navigate", { url: preview.url }, preview.sessionId);
    return { ok: true, target: preview.target, key };
  }
  if (key === "menu" || key === "reload") {
    await preview.cdp.send("Page.reload", {}, preview.sessionId);
    return { ok: true, target: preview.target, key: "reload" };
  }
  const spec = KEYS[key];
  if (!spec) throw new Error(`Key "${key}" has no web equivalent (back, home, reload, enter, delete, tab, escape)`);
  await preview.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...spec }, preview.sessionId);
  await preview.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...spec, text: undefined }, preview.sessionId);
  return { ok: true, target: preview.target, key };
};

/** Deep links open as the matching path of the web app (expo-router) */
export const deepLinkToPath = (link, baseUrl) => {
  const base = new URL(baseUrl);
  let parsed;
  try { parsed = new URL(link); } catch { throw new Error(`Invalid URL: ${link}`); }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (parsed.origin !== base.origin) throw new Error(`${link} is not served by the preview's Metro (${base.origin})`);
    return parsed.toString();
  }
  // scheme://host/path -> /host/path; scheme:///path -> /path
  const path = `${parsed.host ? `/${parsed.host}` : ""}${parsed.pathname}`.replace(/\/{2,}/g, "/") || "/";
  return new URL(`${path}${parsed.search}`, base).toString();
};

export const webOpenUrl = async ({ target, url }) => {
  const preview = webPreviewFor(target);
  const resolved = deepLinkToPath(url, preview.url);
  await preview.cdp.send("Page.navigate", { url: resolved }, preview.sessionId);
  return { ok: true, target: preview.target, opened: resolved };
};

export const webSetAppearance = async ({ target, appearance }) => {
  const preview = webPreviewFor(target);
  if (appearance !== "dark" && appearance !== "light") throw new Error("appearance must be dark or light");
  preview.appearance = appearance;
  await applyAppearance(preview);
  return { ok: true, target: preview.target, appearance };
};

export const webSetLocation = async ({ target, latitude, longitude }) => {
  const preview = webPreviewFor(target);
  const lat = Number(latitude), lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new Error("Invalid coordinates");
  }
  await preview.cdp.send("Emulation.setGeolocationOverride", { latitude: lat, longitude: lng, accuracy: 10 }, preview.sessionId);
  return { ok: true, target: preview.target, latitude: lat, longitude: lng };
};

export const webSetOrientation = async ({ target, orientation }) => {
  const preview = webPreviewFor(target);
  if (orientation !== "portrait" && orientation !== "landscape") throw new Error("orientation must be portrait or landscape");
  preview.orientation = orientation;
  await applyMetrics(preview);
  await restartScreencast(preview);
  return { ok: true, target: preview.target, orientation };
};

export const webGetOrientation = async ({ target }) => {
  const preview = webPreviewFor(target);
  return { target: preview.target, orientation: preview.orientation };
};

// ====================================================================
// Mirror and MCP integration
// ====================================================================

export const webMirrorSources = () => [...previews.values()].map((preview) => ({
  id: preview.target,
  label: `Web preview ${preview.device.name}`,
  kind: "web",
  controllable: true,
  width: Math.round(preview.width * preview.device.scale),
  height: Math.round(preview.height * preview.device.scale),
  frameIntervalMs: 150,
}));

/** Dashboard input arrives in image pixels; the page wants points */
export const webMirrorInput = async (body) => {
  const preview = webPreviewFor(body.source);
  const scale = preview.device.scale;
  const point = (value) => Number(value) / scale;
  if (body.type === "tap") return webTap({ target: preview.target, x: point(body.x), y: point(body.y) });
  if (body.type === "swipe") {
    return webSwipe({
      target: preview.target,
      x1: point(body.x1), y1: point(body.y1), x2: point(body.x2), y2: point(body.y2),
      durationMs: body.durationMs,
    });
  }
  if (body.type === "text") return webText({ target: preview.target, text: body.text });
  if (body.type === "key") return webKey({ target: preview.target, key: body.key });
  throw new Error("Unknown input type");
};

/** Native tools that also speak to a web target, and how */
export const WEB_NATIVE_HANDLERS = {
  screenshot_native: webScreenshot,
  tap_native: async (args) => {
    if (args.label !== undefined && args.x === undefined) {
      throw new Error("A web target taps by point; to tap by label use ui_act, which reaches the element through the fiber");
    }
    return webTap(args);
  },
  swipe_native: webSwipe,
  open_url: webOpenUrl,
  set_appearance: webSetAppearance,
  set_location: webSetLocation,
  set_orientation: webSetOrientation,
  get_orientation: webGetOrientation,
};

const deviceProp = {
  type: "string",
  enum: Object.keys(WEB_DEVICES),
  description: `Phone to play: ${Object.entries(WEB_DEVICES).map(([key, d]) => `${key} (${d.width}x${d.height} @${d.scale}x)`).join(", ")}. Default ${DEFAULT_WEB_DEVICE}.`,
};

export const WEB_PREVIEW_TOOLS = [
  {
    name: "start_web_preview",
    description: "Runs the app in a headless Chrome that plays a phone (viewport, pixel density, touch, safe areas, user agent), loaded from Metro's web build, and attaches it like a device: target web:<device> for screenshot_native, tap_native and swipe_native (in points), the dashboard mirror, and, once the app's SDK connects from the page, every UI tool (ui_act, query_ui, assert, wait_for_event). For when no simulator is available or no build is wanted. Native modules without a web implementation are simulated and reported; rendering is react-native-web, so confirm native-only behaviour on a device. Reuses a running preview of the same device.",
    inputSchema: {
      type: "object",
      properties: {
        device: deviceProp,
        url: { type: "string", description: `Metro URL serving the web app (default ${DEFAULT_METRO_URL})` },
        appearance: { type: "string", enum: ["light", "dark"] },
        visible: { type: "boolean", description: "Open a visible Chrome window as well (default false: headless, seen through the dashboard mirror)" },
        reload: { type: "boolean", description: "Reload a preview that is already running" },
        waitMs: { type: "integer", description: "How long to wait for the app's SDK to connect, 0-120000 (default 45000)" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "get_web_preview",
    description: "State of a running web preview: device, size, URL, whether the app's SDK is connected, whether the page rendered, and which native module calls were simulated so far (module.method: count).",
    inputSchema: { type: "object", properties: { target: { type: "string", description: "web:<device>; omitted = the single running preview" } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "stop_web_preview",
    description: "Closes a web preview and its Chrome. Its storage (login, settings) is kept under .rn-devtools/web-preview for the next start.",
    inputSchema: { type: "object", properties: { target: { type: "string", description: "web:<device>; omitted = the single running preview" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

export const handleWebPreviewTool = async (name, args, helpers) => {
  switch (name) {
    case "start_web_preview": return startWebPreview(args, helpers);
    case "get_web_preview": return getWebPreview(args);
    case "stop_web_preview": return stopWebPreview(args);
    default: return undefined;
  }
};

/** For tests: forget every preview without touching a browser */
export const resetWebPreviewsForTests = () => previews.clear();

/** For tests: register a fake preview */
export const registerWebPreviewForTests = (preview) => previews.set(preview.deviceKey, preview);
