#!/usr/bin/env node
/**
 * rn-devtools-hub CLI.
 *
 *   npx rn-devtools-hub          start the hub (dashboard + WebSocket + MCP)
 *   npx rn-devtools-hub init     wire the SDK into this project (codemod)
 *   npx rn-devtools-hub --help
 *
 * The hub runs on Bun or on Node: Bun when present, Node otherwise. No
 * dependency either way. `init` and `mcp` are plain Node.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInit } from "../src/cli/init.mjs";
import { runStdioBridge } from "../src/cli/stdio.mjs";
import { runFlowCommand } from "../src/cli/run-flow.mjs";
import { runWaitCommand } from "../src/cli/wait.mjs";
import { runFileCommand } from "../src/cli/files.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [command, ...rest] = process.argv.slice(2);

if (command === "--help" || command === "-h" || command === "help") {
  console.log(`
  rn-devtools-hub

    npx rn-devtools-hub            Start the hub, prints the dashboard URL
    npx rn-devtools-hub mcp        Speak MCP over stdio (bridges to the hub)
    npx rn-devtools-hub init       Wire the SDK into this project
    npx rn-devtools-hub run <file> Run a .hubflow scenario on the connected app
      --dry-run                    Show what would change, write nothing
      --force                      Regenerate the glue file if it exists
      --port <number>              Hub port to write into the glue (default 8973)

    npx rn-devtools-hub wait       Block until the app emits a matching event
      --type <text>                Event type contains this (console, network...)
      --contains <text>            Payload contains this ("[Batch] done")
      --device <id|stableId>       Required when several apps are connected
      --timeout <seconds>          Default 3600
      --since <cursor>             Start after this cursor (default: now)
      --fail-on-disconnect         Stop when the app goes away, with the reason
                                   Exit: 0 match, 2 timeout, 3 disconnected

    npx rn-devtools-hub push <file> <dest> --app <appId>
                                   Copy a file into the app's data directory,
                                   md5 checked (Android debuggable builds,
                                   iOS simulators). dest is relative to it.
    npx rn-devtools-hub pull <path> <file> --app <appId> [--overwrite]
                                   Copy a file out of the app's data directory
      --target <sim:udid|adb:serial>  Needed when several devices are booted
      --md5 <hex>                  Expected md5

  Options for the hub:
    --port <number>                Listen on this port, and fail if it is taken.
                                   Without it the hub takes 8973, or the next
                                   free port up to 8982, and says which loudly.

  Environment:
    RN_DEVTOOLS_TOKEN              Pin the dashboard token (default: random)
    RN_DEVTOOLS_REDIRECT=off       Keep every app on this hub, even one another
                                   running hub recognizes as its own
    EXPO_PUBLIC_RN_DEVTOOLS_PORT   Read by the app: the port it connects to.
                                   Set it when the hub is not on 8973, and
                                   restart Metro so it is inlined.

  The hub writes .rn-devtools/hub.json in the project (port and pid, never
  the token), so \`mcp\` finds this project's hub wherever it landed.

  Docs: https://rn-devtools-hub.github.io/rn-devtools-hub/
`);
  process.exit(0);
}

if (command === "init") {
  process.exit(runInit(rest));
}

if (command === "mcp") {
  // stdio transport for clients that do not speak HTTP. Nothing may be
  // written to stdout except JSON-RPC, so failures go to stderr.
  try {
    await runStdioBridge(rest);
    process.exit(0);
  } catch (error) {
    console.error(`rn-devtools-hub mcp: ${error?.message ?? error}`);
    process.exit(1);
  }
}

if (command === "wait") {
  try {
    process.exit(await runWaitCommand(rest));
  } catch (error) {
    console.error(`rn-devtools-hub wait: ${error?.message ?? error}`);
    process.exit(1);
  }
}

if (command === "push" || command === "pull") {
  try {
    process.exit(await runFileCommand(command, rest));
  } catch (error) {
    console.error(`rn-devtools-hub ${command}: ${error?.message ?? error}`);
    process.exit(1);
  }
}

if (command === "run") {
  try {
    process.exit(await runFlowCommand(rest));
  } catch (error) {
    console.error(`rn-devtools-hub run: ${error?.message ?? error}`);
    process.exit(1);
  }
}

// Default: start the hub.
//
// Bun when it is there, because it starts faster, and Node otherwise. The
// hub itself runs on both: server/runtime.mjs papers over the difference,
// including the WebSocket server Node does not ship. Requiring a second
// runtime to try a tool whose whole argument is the absence of friction
// was a barrier, not a design.
const hub = join(here, "..", "server", "server.mjs");
const args = process.argv.slice(2);
const useBun = !spawnSync("bun", ["--version"], { stdio: "ignore" }).error;

if (!useBun && Number(process.versions.node.split(".")[0]) < 20) {
  console.error("");
  console.error(`  rn-devtools-hub: Node 20 or newer is required (found ${process.versions.node}).`);
  console.error("  Alternatively, install Bun: curl -fsSL https://bun.sh/install | bash");
  console.error("");
  process.exit(1);
}

const result = useBun
  ? spawnSync("bun", [hub, ...args], { stdio: "inherit", cwd: process.cwd() })
  : spawnSync(process.execPath, [hub, ...args], { stdio: "inherit", cwd: process.cwd() });
process.exit(result.status ?? 0);
