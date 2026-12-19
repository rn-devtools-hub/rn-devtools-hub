/**
 * The hub's web preview, seen from inside the app.
 *
 * When the hub runs the app in its headless Chrome (start_web_preview), it
 * defines `__RN_DEVTOOLS_PREVIEW__` before the bundle runs. The SDK reads
 * it to connect to the hub that launched the page, under the name and
 * stable id the hub waits for, whatever the glue computed: on the web
 * Metro's host is not always the hub's, and the hub needs to recognise
 * the page it opened.
 *
 * Outside a preview the global is absent and nothing here applies.
 */
export interface WebPreviewInfo {
  /** web:<device>, the native-tool target of this preview */
  target: string;
  /** Device model the preview plays, e.g. iphone-15 */
  device: string;
  /** "ios" or "android": the model's platform, not the runtime's */
  os: string;
  deviceName: string;
  stableId: string;
  /** ws://127.0.0.1:<port> of the hub that opened the page */
  hubUrl: string;
}

export const readWebPreview = (): WebPreviewInfo | null => {
  const info = (globalThis as Record<string, any>).__RN_DEVTOOLS_PREVIEW__;
  if (!info || typeof info !== "object") return null;
  if (typeof info.target !== "string" || !info.target.startsWith("web:")) return null;
  if (typeof info.hubUrl !== "string" || typeof info.deviceName !== "string") return null;
  return info as WebPreviewInfo;
};

/** A browser page, as opposed to a React Native runtime */
export const isBrowserRuntime = (): boolean => {
  const g = globalThis as Record<string, any>;
  return typeof g.document === "object" && typeof g.navigator === "object" &&
    g.navigator?.product !== "ReactNative";
};
