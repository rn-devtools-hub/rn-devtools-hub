import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const RUNTIME = readFileSync(new URL("../server/web-preview-runtime.js", import.meta.url), "utf8");

type Module = { exports: any };

/**
 * A page with the runtime installed and a minimal Metro module system:
 * `define` is what the bundle's prelude assigns to global.__d, and
 * `load` runs a module the way Metro does on first require.
 */
const page = (config: Record<string, unknown> = {}, globals: Record<string, unknown> = {}) => {
  const storage = new Map<string, string>();
  const context = createContext({
    ...globals,
    console: { info: () => {} },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  runInContext("globalThis.__RN_DEVTOOLS_PREVIEW__ = " + JSON.stringify(config), context);
  runInContext(RUNTIME, context);
  const factories = new Map<number, (...args: unknown[]) => void>();
  // The bundle's prelude publishes define; the runtime wraps it
  runInContext("globalThis.__d = function (factory, id) { globalThis.__factories.set(id, factory); };", Object.assign(context, { __factories: factories }));
  let nextId = 1;
  const load = (verboseName: string, body: (module: Module) => void): Module => {
    const id = nextId++;
    const module: Module = { exports: {} };
    (context as any).__d((global: unknown, require: unknown, a: unknown, b: unknown, mod: Module) => body(mod), id, [], verboseName);
    factories.get(id)!({}, null, null, null, module, module.exports, []);
    return module;
  };
  return { context: context as any, load, storage, info: () => (context as any).__RN_DEVTOOLS_PREVIEW__ };
};

const esModule = (value: unknown) => (module: Module) => {
  module.exports = { __esModule: true, default: value };
};

describe("web preview runtime", () => {
  it("installs a React DevTools hook that remembers fiber roots", () => {
    const { context } = page();
    const hook = context.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    expect(hook.supportsFiber).toBe(true);
    const id = hook.inject({});
    const root = { current: { memoizedState: { element: {} } } };
    hook.onCommitFiberRoot(id, root);
    expect([...hook.getFiberRoots(id)]).toEqual([root]);
    hook.onCommitFiberRoot(id, { ...root, current: { memoizedState: { element: null } } });
    expect(hook.getFiberRoots(id).size).toBe(1);
  });

  it("completes an empty native module and keeps the real methods first", async () => {
    const { load, info } = page({ nativeModuleFiles: ["expo-notifications/build/NotificationsEmitterModule.js"] });
    const real = () => "real";
    const module = load(
      "node_modules/expo-notifications/build/NotificationsEmitterModule.js",
      esModule({ addListener: real }),
    );
    const emitter = module.exports.default;
    expect(emitter.addListener).toBe(real);
    // Synchronous unless named *Async: a promise here was mapped as data
    expect(emitter.getLastNotificationResponse()).toBeNull();
    await expect(emitter.getPermissionsAsync()).resolves.toMatchObject({ status: "granted", granted: true });
    expect(emitter.addPushTokenListener()).toHaveProperty("remove");
    // Constants and thenable probes stay absent
    expect(emitter.SOME_CONSTANT).toBeUndefined();
    expect(emitter.then).toBeUndefined();
    expect("getLastNotificationResponse" in emitter).toBe(true);
    expect(info().simulated).toMatchObject({
      "NotificationsEmitterModule.getLastNotificationResponse": 1,
      "NotificationsEmitterModule.getPermissionsAsync": 1,
    });
  });

  it("backs secure storage with localStorage so a login survives a reload", async () => {
    const { load, storage } = page({ nativeModuleFiles: ["expo-secure-store/build/ExpoSecureStore.js"] });
    const store = load("node_modules/expo-secure-store/build/ExpoSecureStore.js", esModule({})).exports.default;
    await store.setValueWithKeyAsync("token-123", "auth", {});
    expect(await store.getValueWithKeyAsync("auth", {})).toBe("token-123");
    expect([...storage.keys()]).toEqual(["rn-devtools-preview:secure-store:default:auth"]);
    await store.deleteValueWithKeyAsync("auth", {});
    expect(store.getValueWithKeySync("auth", {})).toBeNull();
  });

  it("leaves modules the hub did not list untouched", () => {
    const { load } = page({ nativeModuleFiles: [] });
    const value = {};
    const module = load("node_modules/expo-secure-store/build/ExpoSecureStore.js", esModule(value));
    expect(Object.getPrototypeOf(module.exports.default)).toBe(Object.getPrototypeOf({}));
    expect(module.exports.default.getValueWithKeyAsync).toBeUndefined();
  });

  it("answers requireNativeModule with a stand-in instead of throwing", () => {
    const { load } = page();
    const core = load("node_modules/expo-modules-core/src/requireNativeModule.web.ts", (module) => {
      module.exports.requireOptionalNativeModule = (name: string) => (name === "Present" ? { real: true } : null);
      module.exports.requireNativeModule = (name: string) => {
        throw new Error(`Cannot find native module '${name}'`);
      };
    });
    expect(core.exports.requireNativeModule("Present")).toEqual({ real: true });
    const standIn = core.exports.requireNativeModule("ExpoMissing");
    expect(standIn.doSomething()).toBeNull();
    // Optional lookups keep answering null: code probing for a module
    // must still learn that it is absent
    expect(core.exports.requireOptionalNativeModule("ExpoMissing")).toBeNull();
  });

  it("replaces react-native-webview's red fallback with an iframe component", () => {
    const { load, info } = page();
    const created: Array<{ type: unknown; props: any }> = [];
    load("node_modules/react/index.js", (module) => {
      module.exports = {
        forwardRef: (render: (props: unknown, ref: unknown) => unknown) => ({ render }),
        createElement: (type: unknown, props: unknown, ...children: unknown[]) => {
          created.push({ type, props: { ...(props as object), children } });
          return { type, props };
        },
      };
    });
    load("node_modules/react-native-web/dist/index.js", (module) => { module.exports = { View: "View" }; });
    const webview = load("node_modules/react-native-webview/lib/WebView.js", (module) => {
      module.exports = { WebView: () => "red text", default: () => "red text" };
    });
    expect(webview.exports.WebView).toBe(webview.exports.default);
    webview.exports.WebView.render({ source: { html: "<svg></svg>" }, style: { width: 300 } }, null);
    const frame = created.find((c) => c.type === "iframe");
    expect(frame?.props.srcDoc).toBe("<svg></svg>");
    expect(created.find((c) => c.type === "View")?.props.style).toEqual({ width: 300 });
    expect(info().simulated["react-native-webview.WebView rendered as an iframe"]).toBe(1);
  });

  it("draws Alert.alert in the page and runs the button's onPress", () => {
    const { context, load, info } = page({ os: "ios" });
    const nodes: any[] = [];
    const makeNode = (tag: string) => {
      const node: any = {
        tag, style: {}, children: [] as any[], attributes: {} as Record<string, string>, listeners: {} as Record<string, () => void>,
        parentNode: null,
        appendChild(child: any) { child.parentNode = node; node.children.push(child); return child; },
        removeChild(child: any) { node.children = node.children.filter((c: any) => c !== child); child.parentNode = null; },
        setAttribute(name: string, value: string) { node.attributes[name] = value; },
        addEventListener(type: string, listener: () => void) { node.listeners[type] = listener; },
      };
      nodes.push(node);
      return node;
    };
    context.document = { body: makeNode("body"), createElement: makeNode, addEventListener: () => {} };
    const Alert: { alert: (...args: unknown[]) => void } = { alert: () => {} };
    load("node_modules/react-native-web/dist/exports/Alert/index.js", esModule(Alert));
    let pressed = 0;
    Alert.alert("Mot de passe oublié", "Contactez le support.", [{ text: "Fermer", style: "cancel" }, { text: "Écrire", onPress: () => { pressed += 1; } }]);
    const buttons = nodes.filter((n) => n.tag === "button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Fermer", "Écrire"]);
    expect(info().alerts[0]).toMatchObject({ title: "Mot de passe oublié", open: true });
    buttons[1].listeners.click();
    expect(pressed).toBe(1);
    expect(info().alerts[0].open).toBe(false);
    expect(context.document.body.children).toHaveLength(0);
  });

  it("keeps the focus on the input a tap just focused, and still closes the keyboard elsewhere", () => {
    const listeners: Record<string, (event: unknown) => void> = {};
    const addEventListener = (type: string, listener: (event: unknown) => void) => { listeners[type] = listener; };
    const { context, load, info } = page({}, { addEventListener });
    const input: Record<string, unknown> = { tagName: "INPUT" };
    input.contains = (node: unknown) => node === input;
    context.document = { activeElement: input };
    let dismissed = 0;
    const Keyboard = { dismiss: () => { dismissed += 1; } };
    // Metro exports default through a getter that cannot be redefined
    load("node_modules/react-native-web/dist/exports/Keyboard/index.js", (module) => {
      Object.defineProperty(module.exports, "__esModule", { value: true });
      Object.defineProperty(module.exports, "default", { enumerable: true, get: () => Keyboard });
    });
    listeners.pointerdown({ target: input });
    Keyboard.dismiss();
    expect(dismissed).toBe(0);
    listeners.pointerdown({ target: { tagName: "DIV" } });
    Keyboard.dismiss();
    expect(dismissed).toBe(1);
    expect(info().patchErrors).toEqual([]);
    expect(info().simulated["Keyboard.dismiss ignored for the tap that focused an input"]).toBe(1);
  });
});
