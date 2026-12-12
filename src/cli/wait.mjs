/**
 * `rn-devtools-hub wait`: blocks until the app emits a matching event.
 *
 * wait_for_event caps a call at two minutes, because an MCP request held
 * open longer is killed by clients and runtimes alike. A one-hour run
 * therefore cost an agent about thirty calls, each one a model turn, or a
 * hand-written loop over Metro's log. This is the shell version: an agent
 * starts it in the background and is told when it exits.
 *
 * It chains wait_for_event calls and carries the cursor from one to the
 * next, so an event landing between two calls is still seen. With
 * --fail-on-disconnect it stops as soon as the app goes away, with the
 * reason the OS gave when there is one.
 *
 * Exit codes: 0 a match (the event printed as JSON), 2 the timeout, 3 the
 * app disconnected (the disconnect and its reason printed as JSON), 1 an
 * error (bad arguments, no hub, unknown device).
 */

import { discoverHubPort, hubServesProject } from "./stdio.mjs";

const DEFAULT_PORT = 8973;
const DEFAULT_TIMEOUT_SECONDS = 3600;
/** Under wait_for_event's 120 s cap and the hub's idle timeout */
const MAX_CALL_MS = 110000;
/** A disconnect answer may wait a few seconds for its exit reason */
const CALL_GRACE_MS = 20000;

export const WAIT_EXIT = { match: 0, error: 1, timeout: 2, disconnected: 3 };

export const parseWaitArgs = (argv) => {
  const options = {
    deviceId: undefined,
    type: undefined,
    contains: undefined,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    since: undefined,
    failOnDisconnect: false,
    port: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--device") options.deviceId = value();
    else if (flag === "--type") options.type = value();
    else if (flag === "--contains") options.contains = value();
    else if (flag === "--timeout") options.timeoutSeconds = Number(value());
    else if (flag === "--since") options.since = Number(value());
    else if (flag === "--fail-on-disconnect") options.failOnDisconnect = true;
    else if (flag === "--port") options.port = Number(value());
    else throw new Error(`Unexpected argument: ${flag}`);
  }
  if (!options.type && !options.contains) throw new Error("Pass --type, --contains, or both");
  if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0) {
    throw new Error("--timeout is a number of seconds greater than 0");
  }
  if (options.since !== undefined && (!Number.isInteger(options.since) || options.since < 0)) {
    throw new Error("--since is a cursor: an integer of 0 or more");
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) {
    throw new Error("--port must be a number between 1 and 65535");
  }
  return options;
};

const callTool = async (fetchImpl, port, name, args, timeoutMs) => {
  const response = await fetchImpl(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `wait-${name}`,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Hub request failed with status ${response.status}`);
  const message = await response.json();
  const text = message?.result?.content?.find((entry) => entry.type === "text")?.text;
  if (typeof text !== "string") throw new Error(message?.error?.message ?? "The hub returned no result");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = { message: text };
  }
  return { value, isError: message.result.isError === true };
};

/**
 * The device to follow, fixed once. Without --device, the one connected
 * device; several, or none, is an error rather than a guess, because
 * following the wrong app for an hour is the expensive mistake.
 */
const resolveDevice = async (fetchImpl, port, requested) => {
  if (requested) return requested;
  const { value } = await callTool(fetchImpl, port, "list_devices", {}, 5000);
  const connected = (value?.devices ?? []).filter((device) => device.connected);
  if (connected.length === 1) return connected[0].id;
  if (!connected.length) throw new Error("No app is connected to the hub: start it, or pass --device");
  throw new Error(`${connected.length} apps are connected, pass --device: ${connected.map((device) => `${device.id} (${device.appName})`).join(", ")}`);
};

export const runWaitCommand = async (argv, io = {}) => {
  const options = parseWaitArgs(argv);
  const cwd = io.cwd ?? process.cwd();
  const fetchImpl = io.fetchImpl ?? fetch;
  const now = io.now ?? Date.now;
  const write = io.write ?? ((line) => process.stdout.write(`${line}\n`));
  const report = io.report ?? ((line) => process.stderr.write(`${line}\n`));

  const port = options.port ?? discoverHubPort(cwd) ?? DEFAULT_PORT;
  if (!(await hubServesProject(port, cwd, fetchImpl))) {
    throw new Error(`No rn-devtools-hub for this project is reachable on port ${port}`);
  }
  const deviceId = await resolveDevice(fetchImpl, port, options.deviceId);
  const deadline = now() + options.timeoutSeconds * 1000;

  // Without --since, "from now": the current cursor is taken first, so an
  // event emitted between two calls is never lost
  let since = options.since;
  if (since === undefined) {
    const current = await callTool(fetchImpl, port, "get_events_since", { deviceId, limit: 1 }, 5000);
    if (current.isError) throw new Error(current.value?.message ?? "Cannot read the device cursor");
    since = Number(current.value?.cursor ?? 0);
  }
  report(`Waiting on ${deviceId} for ${[options.type && `type "${options.type}"`, options.contains && `"${options.contains}"`].filter(Boolean).join(" with ")}, up to ${options.timeoutSeconds} s, from cursor ${since}`);

  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      report(`Timed out after ${options.timeoutSeconds} s. Resume with --since ${since}`);
      write(JSON.stringify({ timedOut: true, deviceId, cursor: since }));
      return WAIT_EXIT.timeout;
    }
    const timeoutMs = Math.max(500, Math.min(remaining, MAX_CALL_MS));
    const { value, isError } = await callTool(fetchImpl, port, "wait_for_event", {
      deviceId,
      ...(options.type ? { type: options.type } : {}),
      ...(options.contains ? { payloadContains: options.contains } : {}),
      since,
      timeoutMs,
      ...(options.failOnDisconnect ? { failOnDisconnect: true } : {}),
    }, timeoutMs + CALL_GRACE_MS);
    if (value?.disconnected) {
      const reason = value.exit?.reason ?? "unknown reason";
      report(`The app disconnected (${reason})${value.exit?.description ? `: ${value.exit.description}` : ""}`);
      write(JSON.stringify({ disconnected: true, deviceId, cursor: value.cursor ?? since, event: value.event ?? null, exit: value.exit ?? null }));
      return WAIT_EXIT.disconnected;
    }
    if (isError) throw new Error(value?.message ?? "wait_for_event failed");
    if (value?.timedOut) {
      since = Number(value.cursor ?? since);
      continue;
    }
    write(JSON.stringify(value?.event ?? null));
    return WAIT_EXIT.match;
  }
};
