---
name: rn-devtools-hub
description: Drive a running React Native or Expo app from inside its JS runtime. Use whenever working on an RN/Expo app with the rn-devtools-hub MCP server connected, and specifically when you need to see what is on screen, act on it without coordinates, find which file produced an element, prove a change worked, reproduce a scenario deterministically, or investigate a bug after the fact. Triggers on "check it works in the app", "tap the button", "why is this screen empty", "which file renders this", "did I break the layout", "make this test reproducible", "the app behaves impossibly".
license: MIT
metadata:
  author: rn-devtools-hub
  version: "1.0.0"
  tags: react-native, expo, mcp, ui-automation, testing, agent
---

# rn-devtools-hub

The SDK runs **inside the app's JavaScript runtime**. That is the whole
reason this tool exists, and it changes how you should work: you are not
looking at pixels, you are reading React's own state and calling the app's
own handlers.

Three habits follow, and they are the difference between an agent that
guesses and one that knows.

1. **Never verify with a screenshot.** Use `assert`. A screenshot cannot
   show a request that failed silently or a promise that rejected, and it
   bills about a megabyte of context to not show them. The hub counts
   those bytes, says so on the second capture taken with nothing asserted
   in between, and can have `screenshot_native` switched off entirely.
2. **Never sleep.** Use `wait_for_event`. Sleeping is a race you lose on
   a slow machine and waste time on a fast one.
3. **Never grep the repo for a component you can see.** Every node carries
   `source` with its file and line.

## Before anything else

Before starting each testing or debugging task, announce the project and a
clickable dashboard link in the user's language, then continue immediately.
For example: "Project X: [watch the tests](<dashboard.url>). I am starting
verification."

Use the exact `dashboard.projectName` and `dashboard.url` provided by the hub.
They are supplied in MCP initialization instructions and in `list_devices`,
`get_project_context` and `session_start` results. If the link is not yet in
context, call `list_devices` first; it works even before the app connects.
Never guess port 8973 or omit the token. Announce once per task and again if
the project or URL changes. Do not wait for the user to open the link or ask
for permission to continue. Keep the authenticated local link in the chat,
not in committed files or public reports. If an older hub returns no link,
say it is unavailable instead of inventing one.

If the app behaves impossibly (a library is missing, a prop does nothing, a
feature that worked is gone), call `get_project_context` **first**. It
returns what the project declares, what the app actually runs, and the
contradictions between them.

```
divergence: [{ field: "newArchitecture", declared: true, runtime: false,
               severity: "high",
               hint: "the native build predates the change. Rebuild." }]
```

Most "impossible" bugs are a stale native binary. Spending twenty minutes
reading code before checking this is the single most common waste.

## The loop

```
session_start        launch or switch app, target Metro, wait for expected appName
get_capabilities     see what this app attached and how to enable what is missing
query_ui             find the element by role + accessible name
ui_act               tap / type / scroll through the app's own props
wait_for_event       block on the consequence, never sleep
assert               prove the outcome, with evidence on failure
```

Selector preference, best first: **role + accessible name**, then `testID`,
then `placeholder` for a form field that carries neither, then `text`. If a
selector is ambiguous, `ui_act` returns the candidates with their rects
instead of guessing: pass `index`, or narrow with `within`.

Each `query_ui` match carries the `index` that `ui_act` addresses with the
same selector: the two walk the tree in the same order, so a position read
from one is valid in the other.

Prefer a selector that matches the input itself over one that matches the
row or card around it. A selector that matches a container holding several
inputs is refused, with the placeholders listed, rather than resolved to
whichever input came first.

Every MCP tool failure carries `{code, message, hint, details}`. A declared
`ok: false` refusal also keeps its original payload and evidence. Follow the
`hint` before replanning.

Read `execution` after an action. `mode: "js-handler"` means tap or
longPress invoked the handler inside the runtime. `nativeGesture: false`
means native hit testing and touch reachability were not exercised. Use
native actions when the gesture or an overlay blocking touch is under test.

Read `verified` after a `type`. `ok: true` means the action ran;
`verified: "exact"` means the field holds the text. `transformed` means the
app rewrote it (mask, maxLength), `unverifiable` means the input is
uncontrolled and React cannot read it back, and an unchanged value comes
back as `ok: false, reason: "value-unchanged"`. `committed` only says React
rendered something somewhere, which is not the same claim.

If a UI path is long or fragile, skip it. `list_actions` shows what the app
registered (`nav:*`, `auth:*`, `seed:*`, `reset:*`) and `run_action` jumps
straight there. `set_state` goes further and puts the app in an exact state
without walking any screen at all.

## Which tool answers which question

| Question | Tool |
|---|---|
| Why does this behave impossibly? | `get_project_context` |
| What did this app actually attach? | `get_capabilities` |
| What is on screen? | `get_ui_tree`, `query_ui` |
| Which file renders this? | the `source` field on any node or match |
| Metro timed out resolving that source | `resolve_source` with the returned stack |
| Act on it | `ui_act`, or `run_action` to skip the path |
| Did it work? | `assert` |
| Did the expected HTTP response arrive? | `assert` kind `network_response`, with `urlContains`, `method`, `status`, and `since` |
| Did anything break that has no pixel? | `assert` kind `network_ok`, `no_console_error`, `no_crash` |
| How many did it render? | `assert` kind `count`, with `equals`, `min` or `max` |
| What happened after my action? | `get_events_since`, `wait_for_event` |
| What did JavaScript log? | `get_logs` (with `since`, pages back through the whole run) |
| Wait for something that takes longer than 2 minutes | `npx rn-devtools-hub wait --contains <text> --fail-on-disconnect` in a background shell |
| Did the app die, and why? | `wait_for_event` with `failOnDisconnect`, the `device.exit` event |
| Put test data inside the app | `push_file` (and `pull_file` for results) |
| Did I break the layout? | `snapshot_baseline` then `compare_snapshot` |
| Does this component render correctly? | `render_component` |
| Why did it fail an hour ago? | `export_session` |
| Make this repeatable | `freeze_time`, `mock_network`, `set_state` |
| Turn what I just did into a test | `start_recording`, `export_flow` |
| Is it usable with a screen reader? | `audit_accessibility` |
| Did the build I uploaded finish processing? | `asc_list_builds` |
| Where is the version in review, what is production serving? | `asc_list_versions`, `gplay_list_tracks` |

If a Hub restart, USB reconnect, or native activity suspends the app, let the
SDK heartbeat reconnect before repeating the action. `session_start` restores
Android routes during a launch; `repair_adb_routes` restores them without one.
Native captures infer the target only when exactly one compatible target is
ready. Multiple ready targets are deliberately refused as ambiguous.

## Chains that matter

### Verify a change you just made

```
wait_for_event  type: "ui.change"          # the reload landed
query_ui        by: "role", value: "button", name: "Commander"
ui_act          action: "tap", by: "role", value: "button", name: "Commander"
assert          kind: "network_response", urlContains: "/orders", method: "POST", status: 201, since: <cursor from before the tap>
assert          kind: "visible", by: "text", value: "Commande confirmée"
assert          kind: "network_ok", since: <cursor from before the tap>
```

`network_response` requires an observed response and retains its evidence on
success. It retries until timeoutMs and excludes mocks unless
`allowMocked: true`. `network_ok` only checks for observed errors; an empty
window does not prove a request completed. Negative event assertions require
current capture coverage. An unavailable observer returns `ok: false`,
`conclusive: false`, `reason: "observation-unavailable"`. `no_crash` covers
JS errors and unhandled rejections, not native crashes.

Pass `since` to `wait_for_event` too: it first checks retained events, so it
can find a ready event emitted during the action.

The last line checks for additional observed network errors. Take the cursor from
`get_events_since` **before** acting, so the window covers exactly your step
and nothing else.

### Fix an element you can see

`query_ui` returns `source: { file, line, column, componentName, via }`.
Edit that file directly. Read `via` before trusting it:

| `via` | Meaning |
|---|---|
| `debugSource`, `sourceProp`, `inspector` | Exact source location |
| `owner` | The location of the component that rendered it, usually what you want |
| `stack` | **Bundle** coordinates, not source: symbolicate before using |
| `componentOnly` | No location, but the component name is searchable |

### Build a component without navigating to it

```
list_previews                                   # is the outlet mounted?
render_component  name: "ServiceCard", props: { title: "Test" }
                                                # returns rect + rendered tree
unmount_component
```

The component mounts inside the running app under its real providers, so
nothing has to be mocked. It needs `devtools.registerPreview` in the app
plus a four-line outlet; `list_previews` says so if it is missing.

### Make a scenario reproducible

```
freeze_time    iso: "2026-01-15T10:00:00Z"     # kills relative-date drift
mock_network   action: "rules", rules: [{ urlContains: "/orders", status: 201, body: {...} }]
set_state      store: "auth", value: { user: { id: 1 } }   # skip the login
... run the scenario ...
restore_time
mock_network   action: "reset"
```

Deterministic at the **JS level only**: `Date` and the instrumented fetch.
Native animations and Reanimated read native clocks. If a test still
flickers, that is why; use `set_animations` on Android.

### Turn exploration into a regression test

```
start_recording  name: "checkout"
... drive the app with ui_act ...
stop_recording
save_flow        path: "checkout.hubflow"
run_flow         path: "tests/hub/checkout.hubflow"
```

Each action comes back paired with subsequently observed events.
`attribution: "temporal"` does not prove causality: review background
traffic before treating it as an expectation. If `clean: false`, the
recording captured a failure: fix it before treating it as a test.

The saved file is versioned in Git. Reports and selected screenshots stay
under `.rn-devtools/flows/runs`. By default the runner captures the starting
state, marked important steps, the validated final state and the exact
failure state. It does not capture every step.

For a sensitive type action, pass `recordAs: "TEST_PASSWORD"`. The live
value reaches the app, while the recording keeps only `${TEST_PASSWORD}`.
The recorder refuses recognized password, OTP, token and secure text targets
without that variable. Pass the native `target` from `list_targets` to
`run_flow` when screenshots are enabled. `RN_DEVTOOLS_SCREENSHOTS=off`
disables these captures too.

When a replay reports `target-mismatch`, inspect its bounded candidates.
`propose_flow_repair` writes a sibling `.candidate.hubflow` only when the
testID matches, or the component and source file together prove strong
identity. It never edits the original flow or changes an assertion to make a
regression pass.

### See the app without a build

When there is no simulator, no device or no room for a build,
`start_web_preview` runs the app from Metro's web bundle in a headless
browser that plays a phone. It answers with `target: "web:iphone-15"` and
`appConnected: true`; from there `get_ui_tree`, `query_ui`, `ui_act` and
`assert` work as on a device, and `screenshot_native`, `tap_native` and
`swipe_native` take the `web:` target.

It is react-native-web, not the native renderer: trust it for screens,
copy, navigation and form logic, not for a native-only behaviour. Native
modules answer with stand-ins; `get_web_preview` lists them in `simulated`,
and an open `Alert.alert` with its buttons in `alert`. Say which checks ran
on the web preview when you report, and verify a release on a device.

### Investigate after the fact

```
list_sessions
export_session  format: "markdown"
```

One timeline: network, console, crashes, navigation. Pastes into an issue
unedited. Sessions survive hub restarts and app reloads.

### Check a layout regression

```
snapshot_baseline  name: "cart"
... make the change ...
compare_snapshot   name: "cart"
```

The answer names the component that owns the changed region, with its
source file, and what the bus recorded since the baseline. Not a
percentage: a diagnosis.

### Check where a release stands

```
asc_list_builds                     is the build usable yet
asc_list_versions                   where the submission stands
gplay_list_tracks                   what production is actually serving
```

These read the stores, not the app, so they need no device and answer
things the runtime cannot know: a build stuck in `PROCESSING`, a version
still `WAITING_FOR_REVIEW`, a staged rollout parked at 10%. They exist only
when their plugin is configured; `list_plugins` says which ones are, what
the others are missing, and every host they contact.

The same plugins also DRIVE a release (`asc_distribute_build`,
`asc_submit_for_review`, `gplay_promote_release`, `gplay_update_track`).
That is a separate skill, `rn-devtools-release`, installed alongside this
one: read it before shipping anything.

## Reading failures

| Symptom | What it actually means |
|---|---|
| "React DevTools hook unavailable" | Release bundle, or `attachUiAutomation()` missing. Check `get_project_context` for `dev: false` |
| "No React root observed yet" | `attachUiAutomation()` runs too late. It belongs at startup, before the first render |
| Error code `ambiguous` | Several matches, listed in `details`. Pass `index` or scope with `within` |
| Error code `index-out-of-range` | The index asked for does not exist. Query again and use an index smaller than `count` |
| Error code `value-unchanged` | The text reached the input's props and the value did not move. Its `onChangeText` does not write back to the value it renders |
| `verified: "unverifiable"` after a `type` | The input is uncontrolled (no `value` prop): React has nothing to read back. Bind `value` to state, or confirm with a screenshot |
| A rect carries `rectFrom` | The element has no measurable instance of its own and a neighbour was measured instead. Treat the box as approximate |
| `scrollToEnd` stops short | A virtualized list only knows the end of what it has rendered. `result.atEnd` says whether the bottom was reached; call again or use `scrollBy` |
| A native button is unreachable under a floating bubble | That bubble is the expo-dev-menu FAB, in its own window, so it is not in `get_ui_tree` and no selector will ever find it. `set_overlay {visible:false}` hides it on the spot; put it back when you are done. Before a launch, `launch_app hideDevMenuFab` |
| Element in `get_ui_tree` but not in `query_ui` | It is in a hidden navigator screen. Only pass `includeHidden` if you know why |
| `assert` fails with empty `evidence` | Read `reason`, `conclusive` and `capture`: instrumentation may be missing, or the expected event was not observed. Use `since` from before the action |
| `source` is `null` everywhere | Production build, or a React version without dev bookkeeping |
| `audit_accessibility` returns `conclusive: false` | One of the two trees came back empty; the report is not a clean bill of health |
| A screenshot answers with a `note` about assert | This is the second capture with nothing asserted between them. The note is not decoration: the step being checked has an `assert` kind that proves it |
| An `asc_*` or `gplay_*` tool is nowhere in the tool list | Its plugin has no credentials, so it exposes nothing. `list_plugins` names the keys it wants; the hub reads them once, at startup, so it must be restarted afterwards |
| The `asc_*` reads exist but nothing writes | Writes are switched off for this hub (`RN_DEVTOOLS_PLUGIN_WRITES`). Say so instead of looking for another way in |

## Writing or editing the glue file

`devtools.emit` truncates payloads at 20 KB. That is right for logs and
network bodies and wrong for anything binary: a truncated base64 frame is
an undecodable image and a blank panel, with no error anywhere.

`screen.frame` is kept whole automatically, and any other type that gets
truncated warns once naming `emitRaw`. For your own binary events, reach
for `devtools.emitRaw(type, payload)` directly.

## What not to do

- Do not take a screenshot to check a result. `assert` is faster, cheaper
  and sees what pixels cannot. Pixels are for a question that is genuinely
  visual, and `compare_snapshot` answers that one with a diagnosis rather
  than an image. If `screenshot_native` does not exist in this session, it
  was switched off deliberately (`RN_DEVTOOLS_SCREENSHOTS`): prove the step
  another way rather than looking for a route around it.
- Do not use `tap_native` or `swipe_native` unless a native dialog is
  genuinely in the way, or unless the gesture itself is what you are
  testing (a Swipeable, a pan handler): both are coordinate-based and
  fragile. `set_permission` before launching removes most dialogs
  entirely, and `ui_act` with `scrollBy` or `scrollToEnd` moves a list
  without coordinates.
- Do not poll in a loop. `wait_for_event` blocks properly, and for a run
  longer than two minutes `npx rn-devtools-hub wait` blocks in a shell
  with no model turn at all.
- Do not remap a device port to another host port (`adb reverse tcp:8973
  tcp:8974`) to reach a second hub: it takes the phone away from the
  first project. Point the app at its own hub's port instead.
- Do not pass `includeHidden: true` to make a selector match. It usually
  means you are targeting the screen the user just left.
- Do not read `get_ui_tree` in full when you want one element. `query_ui`
  is scoped and far cheaper in tokens.
