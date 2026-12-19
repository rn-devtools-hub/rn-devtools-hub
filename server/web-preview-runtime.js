/**
 * rn-devtools-hub web preview runtime.
 *
 * The hub injects this file into the page of its web preview with
 * Page.addScriptToEvaluateOnNewDocument, so it runs BEFORE the app's
 * bundle. It never ships in an app, and a normal browser opening the same
 * Metro URL gets none of it: the preview is the only place it exists.
 *
 * It does three things, all of them so the app's own JavaScript can run
 * unchanged on react-native-web and be driven like the native app:
 *
 * 1. A React DevTools hook, installed before React loads. react-dom only
 *    reports its fiber roots to a hook that already exists when it
 *    initialises, and the SDK's UI automation reads the tree from there.
 *    In a native dev build React Native installs one; in a browser nothing
 *    does unless the DevTools extension is present.
 *
 * 2. Native modules completed instead of crashing. On the web an Expo
 *    module with no web implementation is an empty object
 *    (`export default {}`), and the package's wrapper throws
 *    UnavailabilityError the moment the app calls it; a module reached
 *    through requireNativeModule throws at import. The runtime wraps
 *    Metro's module definition (`__d`) and, for the files the hub listed
 *    as the web half of a native module, slips a stand-in BEHIND the
 *    object: methods the module really has still win, missing ones resolve
 *    to an honest default (null, a granted permission, a removable
 *    subscription). Secure storage is backed by localStorage so a login
 *    survives a reload, as it would on a phone.
 *
 * 3. Every stand-in that was CALLED is recorded, by module and method, in
 *    __RN_DEVTOOLS_PREVIEW__.simulated. The hub returns that list, because
 *    a preview that silently fakes the camera is the same lie as an action
 *    reported as done: what was simulated has to be said.
 *
 * Plain ES5-compatible JavaScript, no dependencies, no build step.
 */
(function () {
  "use strict";

  var config = globalThis.__RN_DEVTOOLS_PREVIEW__;
  if (!config || typeof config !== "object" || config.runtimeInstalled) return;
  config.runtimeInstalled = true;
  config.simulated = {};
  config.patchErrors = [];

  var nativeFiles = {};
  (config.nativeModuleFiles || []).forEach(function (key) { nativeFiles[key] = true; });

  // ------------------------------------------------------------------
  // 1. React DevTools hook
  // ------------------------------------------------------------------
  if (!globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
    var renderers = new Map();
    var rootsByRenderer = new Map();
    var nextRendererId = 1;
    var rootsOf = function (id) {
      var roots = rootsByRenderer.get(id);
      if (!roots) {
        roots = new Set();
        rootsByRenderer.set(id, roots);
      }
      return roots;
    };
    globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      isDisabled: false,
      renderers: renderers,
      inject: function (internals) {
        var id = nextRendererId++;
        renderers.set(id, internals);
        rootsOf(id);
        return id;
      },
      getFiberRoots: rootsOf,
      onScheduleFiberRoot: function () {},
      onCommitFiberRoot: function (id, root) {
        var current = root && root.current;
        var unmounted = current && current.memoizedState && current.memoizedState.element == null;
        if (unmounted) rootsOf(id).delete(root);
        else if (root) rootsOf(id).add(root);
      },
      onPostCommitFiberRoot: function () {},
      onCommitFiberUnmount: function () {},
      checkDCE: function () {},
    };
  }

  // ------------------------------------------------------------------
  // 2. Native module stand-ins
  // ------------------------------------------------------------------
  var GRANTED = { status: "granted", granted: true, canAskAgain: true, expires: "never" };

  var note = function (moduleName, method) {
    var key = moduleName + "." + method;
    var first = !config.simulated[key];
    config.simulated[key] = (config.simulated[key] || 0) + 1;
    if (first && globalThis.console && console.info) {
      console.info("[rn-devtools web preview] " + key + " is simulated: there is no native module in the browser");
    }
  };

  var defaultResult = function (method) {
    if (/permission/i.test(method)) {
      var result = {};
      for (var key in GRANTED) result[key] = GRANTED[key];
      return result;
    }
    return null;
  };

  // Expo names its asynchronous native methods *Async. Anything else is
  // answered synchronously: a promise where the wrapper expects a value is
  // truthy, and the wrapper then maps it as if it held data (that is how
  // getLastNotificationResponse crashed with a promise for a response)
  var standIn = function (moduleName, method) {
    return function () {
      note(moduleName, method);
      if (/^add\w*Listener$/.test(method)) return { remove: function () {} };
      if (/^remove\w*Listeners?$/.test(method)) return undefined;
      if (/Async$/.test(method)) return Promise.resolve(defaultResult(method));
      return defaultResult(method);
    };
  };

  // Names that must stay undefined: a defined `then` makes the module a
  // thenable that `await` would swallow, and the others are probed by
  // React, Babel interop and serializers
  var RESERVED = {
    then: true, toJSON: true, $$typeof: true, __esModule: true, default: true,
    prototype: true, displayName: true, name: true, length: true, nodeType: true,
    tagName: true, asymmetricMatch: true, constructor: true, "@@toStringTag": true,
  };

  var isMethodName = function (prop) {
    return typeof prop === "string" && !RESERVED[prop] && /^[a-z_$][\w$]*$/.test(prop);
  };

  // A prototype that answers every method name the object itself lacks.
  // Constants (UPPER_CASE) stay undefined: inventing a value for them is
  // worse than the absence the app already handles on the web
  var fillerFor = function (moduleName) {
    var cache = {};
    return new Proxy(Object.create(Object.prototype), {
      get: function (target, prop) {
        if (typeof prop !== "string") return Object.prototype[prop];
        if (prop in Object.prototype) return Object.prototype[prop];
        if (!isMethodName(prop)) return undefined;
        if (!cache[prop]) cache[prop] = standIn(moduleName, prop);
        return cache[prop];
      },
      has: function (target, prop) {
        return prop in Object.prototype || isMethodName(prop);
      },
    });
  };

  // An object literal from any realm (the page, an iframe): its prototype
  // is an Object.prototype, whose own prototype is null. Class instances
  // (registerWebModule implementations) are left alone.
  var isPlainObject = function (value) {
    if (!value || typeof value !== "object") return false;
    var proto = Object.getPrototypeOf(value);
    return proto !== null && Object.getPrototypeOf(proto) === null &&
      Object.prototype.toString.call(value) === "[object Object]";
  };

  // ---- Behaviour that matters more than a null ----
  var storageKey = function (key, options) {
    var service = options && options.keychainService ? options.keychainService : "default";
    return "rn-devtools-preview:secure-store:" + service + ":" + key;
  };
  var readStore = function (moduleName, method, key, options) {
    note(moduleName, method);
    try { return globalThis.localStorage.getItem(storageKey(key, options)); } catch (error) { return null; }
  };
  var writeStore = function (moduleName, method, key, value, options) {
    note(moduleName, method);
    try {
      if (value == null) globalThis.localStorage.removeItem(storageKey(key, options));
      else globalThis.localStorage.setItem(storageKey(key, options), String(value));
    } catch (error) { /* storage full or disabled: same as a failed keychain write */ }
  };

  var BEHAVIOUR = {
    ExpoSecureStore: function (name) {
      return {
        getValueWithKeyAsync: function (key, options) { return Promise.resolve(readStore(name, "getValueWithKeyAsync", key, options)); },
        getValueWithKeySync: function (key, options) { return readStore(name, "getValueWithKeySync", key, options); },
        setValueWithKeyAsync: function (value, key, options) { writeStore(name, "setValueWithKeyAsync", key, value, options); return Promise.resolve(); },
        setValueWithKeySync: function (value, key, options) { writeStore(name, "setValueWithKeySync", key, value, options); },
        deleteValueWithKeyAsync: function (key, options) { writeStore(name, "deleteValueWithKeyAsync", key, null, options); return Promise.resolve(); },
        canUseBiometricAuthentication: function () { note(name, "canUseBiometricAuthentication"); return false; },
      };
    },
  };

  var completeModule = function (object, moduleName) {
    if (!isPlainObject(object)) return false;
    var behaviour = BEHAVIOUR[moduleName] ? BEHAVIOUR[moduleName](moduleName) : null;
    if (behaviour) {
      for (var method in behaviour) {
        if (typeof object[method] !== "function") {
          try { object[method] = behaviour[method]; } catch (error) { /* frozen */ }
        }
      }
    }
    try {
      Object.setPrototypeOf(object, fillerFor(moduleName));
      return true;
    } catch (error) {
      config.patchErrors.push(moduleName + ": " + String(error && error.message || error));
      return false;
    }
  };

  var standInModule = function (moduleName) {
    var object = {};
    completeModule(object, moduleName);
    return object;
  };

  // "node_modules/expo-secure-store/build/ExpoSecureStore.js" ->
  // "expo-secure-store/build/ExpoSecureStore.js"
  var moduleKey = function (verboseName) {
    var path = String(verboseName).replace(/\\/g, "/");
    var at = path.lastIndexOf("node_modules/");
    return at === -1 ? null : path.slice(at + "node_modules/".length);
  };

  var baseName = function (key) {
    return key.split("/").pop().replace(/\.(web|native)?\.?(js|jsx|ts|tsx|mjs|cjs)$/, "").replace(/\.web$/, "");
  };

  var CORE_REQUIRE = /^expo-modules-core\/(src|build)\/requireNativeModule(\.web)?\.(js|ts)$/;

  // ---- Components with no web version: react-native-webview ----
  // Its fallback for platforms it does not support is a red sentence. In a
  // browser the honest equivalent of a WebView is an iframe: inline HTML
  // (an animated SVG, a receipt) and pages render as they would in the app.
  // React and react-native-web are taken from the bundle as they load, so
  // the component uses the app's own copies.
  var captured = { React: null, ReactNative: null };

  var flattenWebViewSource = function (source) {
    if (!source || typeof source !== "object") return {};
    return { uri: typeof source.uri === "string" ? source.uri : undefined, html: typeof source.html === "string" ? source.html : undefined };
  };

  var makeWebView = function () {
    var React = captured.React;
    var View = captured.ReactNative && captured.ReactNative.View;
    if (!React || !View || typeof React.createElement !== "function") return null;
    var WebView = React.forwardRef(function (props, ref) {
      note("react-native-webview", "WebView rendered as an iframe");
      var source = flattenWebViewSource(props.source);
      var event = { nativeEvent: { url: source.uri || "about:srcdoc", loading: false, title: "" } };
      var frame = React.createElement("iframe", {
        title: props.accessibilityLabel || "WebView",
        src: source.html ? undefined : source.uri,
        srcDoc: source.html,
        scrolling: props.scrollEnabled === false ? "no" : undefined,
        allow: "camera; microphone; geolocation; clipboard-read; clipboard-write",
        style: { border: 0, width: "100%", height: "100%", backgroundColor: "transparent", display: "block" },
        onLoad: function () {
          if (typeof props.onLoad === "function") props.onLoad(event);
          if (typeof props.onLoadEnd === "function") props.onLoadEnd(event);
        },
      });
      return React.createElement(View, { ref: ref, style: props.style, testID: props.testID }, frame);
    });
    WebView.displayName = "WebView";
    return WebView;
  };

  // ---- Alert.alert: a no-op in react-native-web ----
  // On a phone it opens a native dialog; in a browser nothing happens, and
  // a screen that relies on it (a confirmation, an error, a choice) looks
  // broken. The preview draws the dialog in the page, in the style of the
  // phone it plays, and each button runs its onPress in the app.
  config.alerts = [];

  var el = function (tag, style, text) {
    var node = document.createElement(tag);
    for (var key in style) node.style[key] = style[key];
    if (text != null) node.textContent = text;
    return node;
  };

  var showAlert = function (title, message, buttons, options) {
    note("Alert", "alert drawn in the page");
    var list = Array.isArray(buttons) && buttons.length ? buttons : [{ text: "OK" }];
    var ios = config.os !== "android";
    var record = { title: title == null ? "" : String(title), message: message == null ? null : String(message), buttons: list.map(function (b) { return { text: String(b && b.text != null ? b.text : "OK"), style: b && b.style || "default" }; }), open: true };
    config.alerts.push(record);
    var mount = function () {
      var backdrop = el("div", { position: "fixed", inset: "0", background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: "2147483647", fontFamily: ios ? "-apple-system, system-ui, sans-serif" : "Roboto, system-ui, sans-serif" });
      backdrop.setAttribute("data-rn-devtools-alert", "");
      var box = el("div", ios
        ? { width: "270px", background: "rgba(242,242,247,0.98)", borderRadius: "14px", overflow: "hidden", textAlign: "center" }
        : { width: "min(312px, 86vw)", background: "#fff", borderRadius: "28px", padding: "24px 24px 18px", boxShadow: "0 8px 30px rgba(0,0,0,0.25)" });
      var head = el("div", ios ? { padding: "19px 16px 15px" } : {});
      if (record.title) head.appendChild(el("div", ios ? { fontSize: "17px", fontWeight: "600", color: "#000" } : { fontSize: "22px", color: "#1d1b20", marginBottom: "14px" }, record.title));
      if (record.message) head.appendChild(el("div", ios ? { fontSize: "13px", color: "#000", marginTop: "3px", lineHeight: "1.35" } : { fontSize: "14px", color: "#49454f", lineHeight: "1.45" }, record.message));
      box.appendChild(head);
      var row = el("div", ios
        ? { display: "flex", flexDirection: list.length === 2 ? "row" : "column", borderTop: "0.5px solid rgba(60,60,67,0.29)" }
        : { display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "8px", marginTop: "20px" });
      var close = function () {
        record.open = false;
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      };
      list.forEach(function (button, index) {
        var style = button && button.style;
        var text = String(button && button.text != null ? button.text : "OK");
        var node = el("button", ios
          ? { flex: "1", minHeight: "44px", border: "0", background: "transparent", fontSize: "17px", color: style === "destructive" ? "#FF3B30" : "#007AFF", fontWeight: style === "cancel" ? "600" : "400", borderLeft: list.length === 2 && index === 1 ? "0.5px solid rgba(60,60,67,0.29)" : "0", borderTop: list.length !== 2 && index > 0 ? "0.5px solid rgba(60,60,67,0.29)" : "0", cursor: "pointer", fontFamily: "inherit" }
          : { border: "0", background: "transparent", padding: "10px 12px", fontSize: "14px", fontWeight: "500", color: style === "destructive" ? "#b3261e" : "#6750a4", cursor: "pointer", fontFamily: "inherit" }, text);
        node.setAttribute("data-rn-devtools-alert-button", text);
        node.addEventListener("click", function () {
          close();
          if (button && typeof button.onPress === "function") button.onPress();
        });
        row.appendChild(node);
      });
      box.appendChild(row);
      backdrop.appendChild(box);
      if (options && options.cancelable) {
        backdrop.addEventListener("click", function (event) {
          if (event.target !== backdrop) return;
          close();
          if (typeof options.onDismiss === "function") options.onDismiss();
        });
      }
      document.body.appendChild(backdrop);
    };
    if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);
  };

  // ---- No browser focus ring ----
  // A phone draws no outline around a focused field or a pressed button;
  // the app's own focus style is the only one it shows
  var addPhoneStyle = function () {
    var style = document.createElement("style");
    style.setAttribute("data-rn-devtools-preview", "");
    style.textContent = "*:focus, *:focus-visible { outline: none !important; }";
    (document.head || document.documentElement).appendChild(style);
  };
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    if (document.head) addPhoneStyle(); else document.addEventListener("DOMContentLoaded", addPhoneStyle);
  }

  // ---- Keyboard.dismiss on the tap that focused an input ----
  // A form wrapped in <TouchableWithoutFeedback onPress={Keyboard.dismiss}>
  // is the usual way to close the keyboard. On a phone the TextInput takes
  // the touch and the wrapper never fires; in a browser the click bubbles
  // up to it and the input loses focus the moment it gets it, so nothing
  // can be typed. A dismiss caused by the tap that just landed on the
  // focused input is dropped; a tap anywhere else still closes it.
  var lastTap = { target: null, at: 0 };
  var rememberTap = function (event) {
    lastTap = { target: event.target, at: Date.now() };
  };
  if (typeof addEventListener === "function") {
    addEventListener("pointerdown", rememberTap, true);
    addEventListener("touchstart", rememberTap, true);
  }
  var tapLandedOnFocusedInput = function () {
    var active = typeof document !== "undefined" ? document.activeElement : null;
    if (!active || !/^(INPUT|TEXTAREA)$/.test(active.tagName || "")) return false;
    if (Date.now() - lastTap.at > 1500 || !lastTap.target) return false;
    return lastTap.target === active || (typeof active.contains === "function" && active.contains(lastTap.target));
  };
  // Metro exports `default` through a getter that cannot be redefined, so
  // the Keyboard object it returns is patched rather than the module
  var patchKeyboard = function (module) {
    var exported = module.exports;
    var Keyboard = exported && exported.__esModule ? exported.default : exported;
    if (!Keyboard || typeof Keyboard.dismiss !== "function") return;
    var original = Keyboard.dismiss;
    try {
      Keyboard.dismiss = function () {
        if (tapLandedOnFocusedInput()) {
          note("Keyboard", "dismiss ignored for the tap that focused an input");
          return undefined;
        }
        return original.apply(Keyboard, arguments);
      };
    } catch (error) {
      config.patchErrors.push("Keyboard: " + String(error && error.message || error));
    }
  };

  var SPECIAL = [
    {
      test: /^react-native-web\/dist\/(cjs\/)?exports\/Keyboard\/index\.js$/,
      patch: patchKeyboard,
    },
    {
      test: /^react-native-web\/dist\/(cjs\/)?exports\/Alert\/index\.js$/,
      patch: function (module) {
        var exported = module.exports;
        var Alert = exported && exported.__esModule ? exported.default : exported;
        if (Alert) {
          try { Alert.alert = showAlert; } catch (error) { config.patchErrors.push("Alert: " + String(error && error.message || error)); }
        }
      },
    },
    {
      test: /^react\/index\.js$/,
      patch: function (module) { captured.React = module.exports; },
    },
    {
      test: /^react-native-web\/dist\/(cjs\/)?index\.js$/,
      patch: function (module) { captured.ReactNative = module.exports; },
    },
    {
      test: /^react-native-webview\/lib\/WebView\.js$/,
      patch: function (module) {
        var WebView = makeWebView();
        if (!WebView) return;
        var exports = module.exports;
        try {
          exports.WebView = WebView;
          exports.default = WebView;
        } catch (error) {
          config.patchErrors.push("react-native-webview: " + String(error && error.message || error));
        }
      },
    },
  ];

  var specialFor = function (key) {
    for (var i = 0; i < SPECIAL.length; i += 1) if (SPECIAL[i].test.test(key)) return SPECIAL[i];
    return null;
  };

  var patchCore = function (exports) {
    var original = exports && exports.requireNativeModule;
    var optional = exports && exports.requireOptionalNativeModule;
    if (typeof original !== "function" || typeof optional !== "function") return;
    var replacement = function (moduleName) {
      var found = optional(moduleName);
      return found || standInModule(moduleName);
    };
    try {
      exports.requireNativeModule = replacement;
    } catch (error) {
      try {
        Object.defineProperty(exports, "requireNativeModule", { configurable: true, enumerable: true, value: replacement });
      } catch (inner) {
        config.patchErrors.push("requireNativeModule: " + String(inner && inner.message || inner));
      }
    }
  };

  var patchModule = function (key, module) {
    var special = specialFor(key);
    if (special) {
      special.patch(module);
      return;
    }
    if (CORE_REQUIRE.test(key)) {
      patchCore(module.exports);
      return;
    }
    var exported = module.exports;
    var target = exported && exported.__esModule ? exported.default : exported;
    completeModule(target, baseName(key));
  };

  var wrapFactory = function (factory, key) {
    return function () {
      var result = factory.apply(this, arguments);
      try {
        // Metro factories receive (global, require, importDefault,
        // importAll, module, exports, dependencyMap)
        var module = arguments[4];
        if (module) patchModule(key, module);
      } catch (error) {
        config.patchErrors.push(key + ": " + String(error && error.message || error));
      }
      return result;
    };
  };

  var wrapDefine = function (define) {
    return function (factory, moduleId, dependencyMap, verboseName) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof factory === "function" && typeof verboseName === "string") {
        var key = moduleKey(verboseName);
        if (key && (nativeFiles[key] || CORE_REQUIRE.test(key) || specialFor(key))) args[0] = wrapFactory(factory, key);
      }
      return define.apply(this, args);
    };
  };

  // Metro's require polyfill publishes `define` as global.__d (with the
  // bundle's global prefix, empty for Expo). Wrapping the assignment
  // catches the main bundle, lazy chunks and Fast Refresh updates alike.
  var prefix = typeof config.metroGlobalPrefix === "string" ? config.metroGlobalPrefix : "";
  var defineName = prefix + "__d";
  var currentDefine;
  try {
    Object.defineProperty(globalThis, defineName, {
      configurable: true,
      enumerable: false,
      get: function () { return currentDefine; },
      set: function (value) { currentDefine = typeof value === "function" ? wrapDefine(value) : value; },
    });
  } catch (error) {
    config.patchErrors.push("__d: " + String(error && error.message || error));
  }
})();
