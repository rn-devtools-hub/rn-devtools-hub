# Bug-fix pilot

This directory turns `docs/benchmark-pilot.md` into a versioned experimental
contract. The benchmark must not start from `manifest.template.json`.

## Frozen so far

`candidates.json` (frozen 2026-12-14) fixes the reference app and the
candidate bugs before anyone looked at what the hub shows for any of them:

- Reference: Joplin's mobile app (`packages/app-mobile`, React Native 0.86,
  Expo 57), at tag `android-v3.8.3`. It runs offline with no account, so
  every bug reproduces without an external service, and its mobile fixes
  name the user's issue.
- Platform: an Android emulator, API 35, Pixel 7 profile.
- All 79 fix commits from the year before the reference are listed: 43
  candidates (24 where the hub is expected to help, 19 negative controls:
  purely visual defects and code that runs inside a WebView) and 36
  exclusions, each with its reason. Native or dependency changes, iOS or
  web only, and anything needing Joplin Cloud, a sync target or a plugin
  download are excluded.
- The seed is drand mainnet round 6726288, fetched after the screening was
  hashed; `seedSource` says how to check that.

`admission-order.json` is the order drawn from that seed
(`npm run benchmark:pilot -- candidates benchmarks/pilot/candidates.json`).
Candidates are tried in that order against the dynamic criteria in
`candidates.json` (clean revert, hidden target test, green regression
suite, 9 of 10 cold reproductions). The first six expected-help candidates
and the first two negative controls that pass are the eight bugs. Every
candidate tried is recorded, admitted or not, with the check it failed.

Joplin's network code is its sync, which needs accounts, so no network bug
survived the screening. The pilot therefore measures the hub where it has
the least to show on network traffic, and the write-up says so.

Before the first attempt:

1. Copy the template to `manifest.json`.
2. Pin the reference repository and revision, client version and exact model.
3. Select eight historical bugs before inspecting what the hub exposes.
4. Include at least two negative controls where the hub is not expected to
   help.
5. Add the byte-exact user report, reproduction command, hidden target-test
   command, regression command and SHA-256 of the hidden test for every bug.
6. Commit `manifest.json`, the hidden-test hashes and the analysis code.
7. Generate the fixed order with `npm run benchmark:pilot -- plan
   benchmarks/pilot/manifest.json` and commit that output as `plan.json`.

Each completed attempt is one JSON object in `attempts.jsonl`:

```json
{"attemptId":"bug-01:r1:hub","resolved":true,"targetTestPassed":true,"regressionPassed":true,"declaredSuccess":true,"termination":"final","durationMs":420000,"toolCalls":18,"tokens":85000,"falseDiagnosis":false,"falseClaim":false,"regressions":0}
```

The analyzer refuses duplicate, missing and unexpected attempt IDs:

```bash
npm run benchmark:pilot -- analyze benchmarks/pilot/manifest.json attempts.jsonl
```

Raw transcripts, diffs and test logs belong under
`.rn-devtools/benchmarks/bugfix-pilot/`. That directory is local and ignored.
The published result must include a content hash for each raw artifact so an
auditor can verify that aggregate tables came from the recorded attempts.
