import { afterEach, describe, expect, it, vi } from "vitest";

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const sdk = async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal("__DEV__", true);
  vi.stubGlobal("WebSocket", class { close() {} });
  const { devtools } = await import("../src/client/index");
  devtools.init({ serverUrl: "ws://localhost:1", appName: "xhr-test" });
  stop = () => devtools.__transport?.stop();
  const emitted: Array<{ type: string; payload: Record<string, any> }> = [];
  vi.spyOn(devtools, "emit").mockImplementation((type: string, payload: unknown) => {
    emitted.push({ type, payload: payload as Record<string, any> });
  });
  return { devtools, emitted };
};

/** The part of XMLHttpRequest axios touches */
const fakeXhrClass = () =>
  class FakeXhr {
    listeners: Record<string, () => void> = {};
    status = 0;
    responseType = "";
    responseText = "";
    response: unknown = null;
    sentBody: unknown;
    open(_method: string, _url: string) {}
    setRequestHeader(_name: string, _value: string) {}
    send(body?: unknown) { this.sentBody = body; }
    addEventListener(type: string, listener: () => void) { this.listeners[type] = listener; }
    getAllResponseHeaders() { return "content-type: application/json\r\nset-cookie: session=abc\r\n"; }
  };

describe("attachXhr", () => {
  it("reports a request and its response, secrets redacted", async () => {
    const { devtools, emitted } = await sdk();
    const Xhr = fakeXhrClass();
    devtools.attachXhr(Xhr, "xhr");
    const xhr = new Xhr();
    xhr.open("post", "http://localhost:8000/api/v1/login");
    xhr.setRequestHeader("Authorization", "Bearer secret-token");
    xhr.send('{"email":"client@test.com"}');
    expect(xhr.sentBody).toBe('{"email":"client@test.com"}');
    xhr.status = 200;
    xhr.responseText = '{"ok":true}';
    xhr.listeners.load();

    const request = emitted.find((e) => e.type === "network.request")!.payload;
    expect(request).toMatchObject({ source: "xhr", method: "POST", url: "http://localhost:8000/api/v1/login" });
    expect(JSON.stringify(request.headers)).not.toContain("secret-token");
    const response = emitted.find((e) => e.type === "network.response")!.payload;
    expect(response).toMatchObject({ requestId: request.requestId, status: 200 });
    expect(response.headers["content-type"]).toBe("application/json");
    expect(JSON.stringify(response.headers)).not.toContain("session=abc");
    expect(response.body).toBeDefined();
  });

  it("reports a failure once, whatever ends the request", async () => {
    const { devtools, emitted } = await sdk();
    const Xhr = fakeXhrClass();
    devtools.attachXhr(Xhr, "xhr");
    const xhr = new Xhr();
    xhr.open("GET", "http://localhost:8000/api/v1/me");
    xhr.send();
    xhr.listeners.timeout();
    xhr.listeners.error();
    const errors = emitted.filter((e) => e.type === "network.error");
    expect(errors).toHaveLength(1);
    expect(errors[0].payload).toMatchObject({ message: "Timed out", status: null });
  });

  it("instruments a class once, and says so in the instrumentation report", async () => {
    const { devtools, emitted } = await sdk();
    const Xhr = fakeXhrClass();
    devtools.attachXhr(Xhr, "xhr");
    devtools.attachXhr(Xhr, "xhr");
    const xhr = new Xhr();
    xhr.open("GET", "http://localhost:8000/api/v1/rates");
    xhr.send();
    expect(emitted.filter((e) => e.type === "network.request")).toHaveLength(1);
    expect(devtools.instrumentation().network.wraps).toContainEqual({ kind: "xhr", label: "xhr", active: true });
  });

  it("does nothing on a runtime without XMLHttpRequest", async () => {
    const { devtools } = await sdk();
    expect(() => devtools.attachXhr(undefined, "xhr")).not.toThrow();
    expect(devtools.instrumentation().network.wraps).toContainEqual({ kind: "xhr", label: "xhr", active: false });
  });
});
