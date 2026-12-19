import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromeCandidates,
  deepLinkToPath,
  findChrome,
  isWebTarget,
  normaliseMetroUrl,
  parseDevToolsActivePort,
  parseDevToolsBanner,
  parseWebTarget,
  probeMetroWeb,
  registerWebPreviewForTests,
  resetWebPreviewsForTests,
  scanNativeModuleFiles,
  serveWebPreviewSdk,
  webMirrorInput,
  WEB_DEVICES,
  WEB_NATIVE_HANDLERS,
  // @ts-expect-error - plain ESM module, no types
} from "../server/webpreview.mjs";
// @ts-expect-error - plain ESM module, no types
import { handleNativeTool } from "../server/native.mjs";

type Sent = { method: string; params: Record<string, unknown> };

/** A preview whose browser only records what it was asked to do */
const fakePreview = (deviceKey = "iphone-15") => {
  const sent: Sent[] = [];
  const device = WEB_DEVICES[deviceKey];
  const preview = {
    deviceKey,
    device,
    target: `web:${deviceKey}`,
    deviceName: `Web preview (${device.name})`,
    url: "http://localhost:8081/",
    width: device.width,
    height: device.height,
    orientation: "portrait",
    appearance: "light",
    visible: false,
    ready: true,
    sessionId: "session",
    cdp: {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, params });
        if (method === "Page.captureScreenshot") return { data: "iVBORw0KGgo=" };
        return {};
      },
    },
  };
  registerWebPreviewForTests(preview);
  return { preview, sent };
};

afterEach(() => resetWebPreviewsForTests());

describe("Chrome discovery", () => {
  it("tries RN_DEVTOOLS_CHROME before the usual locations", () => {
    const list = chromeCandidates("darwin", { RN_DEVTOOLS_CHROME: "/opt/chrome", HOME: "/Users/me" });
    expect(list[0]).toBe("/opt/chrome");
    expect(list).toContain("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(list).toContain("/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  });

  it("picks the first candidate that exists, or null", () => {
    const exists = (path: string) => path.includes("Brave");
    expect(findChrome({ platform: "darwin", env: {}, exists })).toContain("Brave Browser");
    expect(findChrome({ platform: "darwin", env: {}, exists: () => false })).toBeNull();
  });
});

describe("DevTools endpoint", () => {
  it("reads the DevToolsActivePort file", () => {
    expect(parseDevToolsActivePort("53211\n/devtools/browser/abc-123\n"))
      .toBe("ws://127.0.0.1:53211/devtools/browser/abc-123");
    expect(parseDevToolsActivePort("garbage")).toBeNull();
  });

  it("reads the banner Chrome prints on stderr", () => {
    expect(parseDevToolsBanner("noise\nDevTools listening on ws://127.0.0.1:9333/devtools/browser/x\nmore"))
      .toBe("ws://127.0.0.1:9333/devtools/browser/x");
    expect(parseDevToolsBanner("nothing here")).toBeNull();
  });
});

describe("Metro", () => {
  it("accepts only http(s) URLs", () => {
    expect(normaliseMetroUrl(undefined)).toBe("http://localhost:8081/");
    expect(normaliseMetroUrl("http://192.168.1.4:8081")).toBe("http://192.168.1.4:8081/");
    expect(() => normaliseMetroUrl("file:///etc/passwd")).toThrow(/Invalid Metro URL/);
  });

  it("says why a Metro without web support cannot be previewed", async () => {
    const html = async () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
    const json = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
    const down = async () => { throw new Error("ECONNREFUSED"); };
    expect(await probeMetroWeb("http://localhost:8081/", html)).toEqual({ ok: true });
    expect((await probeMetroWeb("http://localhost:8081/", json)).reason).toMatch(/react-native-web and react-dom/);
    expect((await probeMetroWeb("http://localhost:8081/", down)).reason).toMatch(/Start Metro first/);
  });
});

describe("targets", () => {
  it("recognises and validates web targets", () => {
    expect(isWebTarget("web:iphone-15")).toBe(true);
    expect(isWebTarget("sim:ABC")).toBe(false);
    expect(parseWebTarget("web:pixel-8")).toBe("pixel-8");
    expect(() => parseWebTarget("web:nokia")).toThrow(/Unknown web target/);
  });

  it("opens deep links as paths of the web app", () => {
    const base = "http://localhost:8081/";
    expect(deepLinkToPath("mannitoks://transaction/42?x=1", base)).toBe("http://localhost:8081/transaction/42?x=1");
    expect(deepLinkToPath("mannitoks:///settings", base)).toBe("http://localhost:8081/settings");
    expect(deepLinkToPath("http://localhost:8081/login", base)).toBe("http://localhost:8081/login");
    expect(() => deepLinkToPath("https://example.com/x", base)).toThrow(/not served by the preview/);
  });
});

describe("scanNativeModuleFiles", () => {
  it("lists the web halves of native modules in Expo packages, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "rn-devtools-scan-"));
    try {
      const write = (path: string) => {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), "export default {};\n");
      };
      write("node_modules/expo-secure-store/build/ExpoSecureStore.js");
      write("node_modules/expo-secure-store/build/ExpoSecureStore.native.js");
      write("node_modules/expo-secure-store/build/SecureStore.js");
      write("node_modules/expo-haptics/build/ExpoHaptics.web.js");
      write("node_modules/@expo/vector-icons/build/IconModule.js");
      write("node_modules/@expo/vector-icons/build/IconModule.ios.js");
      write("node_modules/react-native-foo/build/Foo.js");
      write("node_modules/react-native-foo/build/Foo.native.js");
      expect(scanNativeModuleFiles(root)).toEqual([
        "@expo/vector-icons/build/IconModule.js",
        "expo-haptics/build/ExpoHaptics.web.js",
        "expo-secure-store/build/ExpoSecureStore.js",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("answers an empty list when there is no node_modules", () => {
    expect(scanNativeModuleFiles(join(tmpdir(), "rn-devtools-missing-project"))).toEqual([]);
  });
});

describe("input", () => {
  it("converts dashboard pixels into the points the page uses", async () => {
    const { sent } = fakePreview();
    await webMirrorInput({ source: "web:iphone-15", type: "tap", x: 588, y: 2142 });
    const taps = sent.filter((s) => s.method === "Input.synthesizeTapGesture");
    expect(taps).toHaveLength(1);
    expect(taps[0].params).toMatchObject({ x: 196, y: 714, gestureSourceType: "touch" });
  });

  it("refuses a point off the screen instead of tapping the edge", async () => {
    fakePreview();
    await expect(WEB_NATIVE_HANDLERS.tap_native({ target: "web:iphone-15", x: 500, y: 10 }))
      .rejects.toThrow(/off the 393x852 point screen/);
  });

  it("sends a swipe as a moving finger", async () => {
    const { sent } = fakePreview();
    await WEB_NATIVE_HANDLERS.swipe_native({ target: "web:iphone-15", x1: 200, y1: 700, x2: 200, y2: 200, durationMs: 64 });
    const types = sent.filter((s) => s.method === "Input.dispatchTouchEvent").map((s) => s.params.type);
    expect(types[0]).toBe("touchStart");
    expect(types.filter((t) => t === "touchMove").length).toBeGreaterThanOrEqual(2);
    expect(types[types.length - 1]).toBe("touchEnd");
  });

  it("points a label tap at ui_act, which reaches elements through the fiber", async () => {
    fakePreview();
    await expect(WEB_NATIVE_HANDLERS.tap_native({ target: "web:iphone-15", label: "Allow" }))
      .rejects.toThrow(/use ui_act/);
  });
});

describe("native tools on a web target", () => {
  it("routes tap_native and screenshot_native to the preview", async () => {
    const { sent } = fakePreview();
    const tap = await handleNativeTool("tap_native", { target: "web:iphone-15", x: 100, y: 100 }, {});
    expect(tap).toMatchObject({ ok: true, target: "web:iphone-15", unit: "points", via: "cdp-tap-gesture" });
    const shot = await handleNativeTool("screenshot_native", { target: "web:iphone-15" }, {});
    expect(shot.__mcpImage.mimeType).toBe("image/png");
    expect(shot.size).toEqual({ width: 393, height: 852, unit: "points" });
    // A capture at scale 1: a pixel of the image is a point a tap can use
    const capture = sent.find((s) => s.method === "Page.captureScreenshot");
    expect((capture?.params.clip as { scale: number }).scale).toBe(1);
  });

  it("refuses a web target that is not running", async () => {
    await expect(handleNativeTool("tap_native", { target: "web:pixel-8", x: 1, y: 1 }, {}))
      .rejects.toThrow(/not running: start it with start_web_preview/);
  });
});

describe("serveWebPreviewSdk", () => {
  it("serves only the built SDK files, never a path out of them", async () => {
    for (const path of ["/web-preview/sdk/../package.json", "/web-preview/sdk/%2e%2e%2fpackage.json", "/web-preview/sdk/a/b.js", "/web-preview/sdk/"]) {
      const response = serveWebPreviewSdk(path);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not found");
    }
  });

  it("answers a page on another origin, since the preview loads it from Metro", () => {
    const response = serveWebPreviewSdk("/web-preview/sdk/index.js");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});
