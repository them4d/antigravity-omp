# antigravity-omp — Antigravity direct provider for omp

Workspace for an omp extension that plugs into Antigravity's Cloud Code backend
without spawning the `agy` CLI, while keeping omp's own agent features intact.

## Hard rules

- **Never send live requests with the user's account from our client.** All
  testing must target a local mock endpoint. Only `agy` itself may talk to
  Google normally; our helper must not hit `daily-cloudcode-pa.googleapis.com`
  or `aicode.googleapis.com` with real credentials during development/verification.
- The user accepts ToS risk but explicitly does not want to get banned. Do not
  claim safety guarantees. Do not run live tests; the user tests live themselves.
- **Do not lobotomize omp.** Keep omp's system prompt, tools, history, thinking,
  compaction, and agent loop. Never substitute agy's prompt/tools for omp's,
  never fake agy tool schemas, and never strip omp features to mimic agy.
  Wire/protocol mimicry is allowed; agent-loop behavior stays omp's.
- **User-Agent is agy's exact CLI form.** Account telemetry is a server-side
  setting (the user's account has it off), not a client flag. Our client sends no
  telemetry, and the UA matches agy's with telemetry off: no
  `datacollection_opt_in`, no `host_path`.
- Version/CL constants are pinned in Go. Never read them from agy at runtime and
  never spawn agy from the extension or helper.
- Do not edit omp's system prompt in tests; run omp normally against the mock.
- Never leave mock data in omp's model cache: after any omp run that is not
  isolated with `PI_CODING_AGENT_DIR`, delete `model_cache` rows where
  `provider_id='antigravity'` from `~/.omp/agent/models.db`.
- `plugins/antigravity/helper.wasm.br` and `wasm_exec.js` are the only committed
  build output. Only `helper/build.sh` writes them, and CI rebuilds and compares.

## Deliverable layout

```
.omp-plugin/marketplace.json  omp marketplace catalog: plugin "antigravity" -> ./plugins/antigravity
plugins/antigravity/
  package.json             plugin manifest (`omp.extensions: ["./index.ts"]`, version)
  index.ts                 omp extension: provider "antigravity", API "antigravity-ccpa"
  agy-system-prompt.txt    static prefix of agy 1.6.7 system prompt (ends at </cli_overrides>)
  helper-worker.ts         Worker that runs helper.wasm.br: sockets, CA roots, credential store
  helper.wasm.br           build output of helper/, Brotli-compressed (committed)
  wasm_exec.js             Go's JS runtime for the pinned toolchain (committed copy)
  helper/
    go.mod                 module antigravitydirect, `go 1.28`, `toolchain go1.28rc1` (TLS parity)
    main.go                platform-free helper: auth, project, roster, boot traffic, ACL, stream, retry
    host_js.go             host seam to helper-worker.ts: messages, dialer, roots, credential, AES order
    host_stub_test.go      native stand-ins for the seam, so `go test` runs
    build.sh               reproducible build of helper.wasm.br + wasm_exec.js
.gitattributes             helper.wasm.br is binary; wasm_exec.js and *.sh stay LF
.github/workflows/helper-check.yml     go test, rebuild, compare with the committed output
tools/agy_parity.py        opt-in wire diff: installed agy vs omp+helper, both on a mock
tests/test_antigravity_direct.py       offline unittest suite
tests/helper_stdio.ts      JSON-lines bridge from the suite to helper-worker.ts
```

Users install it from the marketplace: `/marketplace add them4d/antigravity-omp`,
then `/marketplace install antigravity@antigravity-omp`. The helper comes with the
plugin; nothing is downloaded on first use. Commit `helper.wasm.br` as a plain git
file, not with LFS: without git-lfs, users would get a pointer file. omp does not
auto-load the plugin when its cwd is this repo; load it explicitly with
`omp --no-extensions -e plugins/antigravity/index.ts`.

When you change anything users install, bump `version` in both
`plugins/antigravity/package.json` and `.omp-plugin/marketplace.json`.
`/marketplace upgrade` only reinstalls when the catalog version changes.

## Helper build and runtime

- `helper/build.sh` builds the wasm with `GOOS=js GOARCH=wasm CGO_ENABLED=0
  go build -trimpath -buildvcs=false -ldflags="-s -w -buildid= -checklinkname=0"`
  (`GOTOOLCHAIN` = go.mod's `toolchain` line) and copies that toolchain's
  `wasm_exec.js`. Windows and Linux builds are byte-identical. `encoding/json`
  runs on Go 1.28's default v2 engine, as in agy. Do not use the
  `nethttpomithttp2` tag to save space: it changes the OAuth refresh ALPN.
- Any Go ≥ 1.21 works as the launcher; it fetches go1.28rc1 itself.
  **Go 1.27.x does not reproduce agy's TLS ClientHello** (no GREASE ECH, sends
  `signature_algorithms_cert`, different curve order/key shares).
- `build.sh` then compresses the wasm with Node's Brotli (`NODE` picks another
  runtime): 11.4 MB becomes 2.2 MB, and the Worker unpacks it at startup. Brotli
  output varies with the library version, so `build.sh` keeps a committed file that
  already unpacks to the same wasm.
- After changing `helper/`, run `bash helper/build.sh` and commit `helper.wasm.br`
  and `wasm_exec.js`. `.github/workflows/helper-check.yml` fails if a rebuild
  differs from them. Releases named `helper-*` serve plugin versions up to 0.1.10;
  leave them published.
- `index.ts` starts one Worker on the first request. It holds omp's event loop
  open only while a request is pending. If the Worker fails, every pending request
  fails and the next one starts a new Worker.
- Go keeps HTTP and TLS; `helper-worker.ts` only moves bytes over `node:net`, so
  the ClientHello stays Go's. Both HTTP clients must use `dialHost` and
  `hostRoots()`: without a dialer, net/http on js/wasm sends requests through Bun's
  `fetch`, with Bun's fingerprint.
- CA roots are Bun's default list (including `NODE_EXTRA_CA_CERTS`) plus the OS store.
- The helper sees only `AGY_DIRECT_*` and `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`
  (either case). `ANTIGRAVITY_GEMINI_DIR` is read by `helper-worker.ts`.

## Protocol/parity facts (agy 1.6.7, captured offline)

Captured from the installed agy 1.6.1 (`agy -p`, `agy acp`) pointed at a local
mock via `CLOUD_CODE_URL` / `AICODE_ENDPOINT_URL`, agy's own logs, and IDA.
`tools/agy_parity.py` confirmed the request headers and body shape, the Cloud
Code startup calls, and the UA for 1.6.7. Its `crypto/tls` functions are the
same size as in 1.6.1. Retry timing, token refresh, and AICode traffic were not
rechecked on 1.6.7.

- Hosts: Cloud Code `https://daily-cloudcode-pa.googleapis.com` (override
  `AGY_DIRECT_ENDPOINT`), AICode `https://aicode.googleapis.com` (override
  `AGY_DIRECT_AICODE_ENDPOINT`). Same transport, TLS, UA, headers, and retry
  policy on both.
- Headers/order, POST: `Host`, `User-Agent`, `Content-Length`, `Authorization:
  Bearer <token>`, `Content-Type: application/json`, `X-Aicode-Account-Track:
  consumer`, `Accept-Encoding: gzip`. GET: `Host`, `User-Agent`,
  `Authorization`, `X-Aicode-Account-Track`, `Accept-Encoding`.
- User-Agent (every host): `antigravity/cli/1.6.7 (aidev_client;
  os_type=<windows|linux|darwin>; arch=<amd64|arm64>; cl=1055525670;
  auth_method=consumer)`. agy adds `datacollection_opt_in=false;
  telemetry_force_disabled=true` only when the server forces
  `userDataCollectionForceDisabled`, and `host_path=<client>/<version>` only in
  ACP mode with clientInfo. Account telemetry on/off gives byte-identical Cloud
  Code requests.
- TLS: Go 1.28rc1, `go 1.28` module, `TLSClientConfig{MinVersion: TLS1.2,
  NextProtos: ["http/1.1"]}`, `ForceAttemptHTTP2: false`. ClientHello matches
  agy on both hosts: 1857 bytes at IP endpoint, 13 cipher suites same order,
  extensions `[11,65281,23,18,65037(ECH 314),5,10,13,16,43,51]`, groups
  `[4588,4587,4589,24,25,29,23]`, key shares `[4588:1216, 24:97]`, ALPN `http/1.1`.
  crypto/tls sees no AES hardware on wasm and would offer ChaCha20 first, so
  `host_js.go` sets `hasAESGCMHardwareSupport` through `go:linkname`.
- OAuth refresh: a clone of Go's `http.DefaultTransport`, so its ClientHello is
  that of Go's default client, with ALPN `h2`, `http/1.1`.
- Boot, once per helper Worker, after the first `loadCodeAssist`
  (`{"metadata":{"ideType":"ANTIGRAVITY"}}`; a second one with
  `cloudaicompanionProject` when there is no `paidTier`). Cloud Code, phases in
  order, calls within a phase concurrent, bodies `{"project": <project>}`:
  `{fetchAdminControls, retrieveUserQuotaSummary, fetchUserInfo}` (plus
  `fetchAvailableModels` from the extension's roster op) → `loadCodeAssist` →
  `{listExperiments, fetchUserInfo}` → `loadCodeAssist` → `listExperiments`.
  Totals: loadCodeAssist×3, fetchAdminControls×1, retrieveUserQuotaSummary×1,
  fetchUserInfo×2, listExperiments×2, fetchAvailableModels×1.
  AICode: POST `/v1internal:fetchUserInfo` `{"project":"aicode-consumers"}`×2,
  GET `/v1alpha:fetchConfig`×3, GET `/v1alpha:fetchLicenses`×1 (agy logs "CCPA
  routed this account to AICode"; our order within the AICode set is a guess).
- Periodic: every 6 minutes after boot, `fetchAvailableModels` then
  `loadCodeAssist`, for the life of the helper Worker.
- Per trajectory, once, right before its first `streamGenerateContent`: AICode
  POST `/v1internal:writeTrajectoryAcls` `{"trajectoryId": "<trajectoryId>"}`
  (helper op `trajectory`). It waits up to 10 s for the AICode boot calls and
  gets 20 s itself; failures are ignored, as agy answers without it.
- Request body top-level order: `project`, `requestId`, `request`, `model`,
  `userAgent` (`"antigravity"`), `requestType` (`"agent"`). `request` keys:
  `contents`, `systemInstruction`, `tools`, `labels`, `generationConfig`,
  `sessionId`.
- agy writes this body with `protojson`. It leaves `<`, `>` and `&` unescaped, as
  `JSON.stringify` does, and sorts map keys, so `labels` are sent in key order.
  Google's build seeds protojson's output jitter with agy's build number (`cl=`):
  an even number, such as 1055525670, gives compact JSON; an odd one puts a space
  after every comma (read statically from agy.exe). When you pin a new agy version
  with an odd number, the body must do the same.
- `sessionId`: JSON **string** holding a uniformly random signed int64 (often
  negative), constant for the conversation.
- One trajectory per omp session (state keyed by omp `sessionId` only); switching
  models keeps the cascade/trajectory. `requestId`:
  `agent/<cascadeId>/<ms>/<trajectoryId>/<step>`; multi-turn steps 1,3,5;
  labels `last_step_index` = step-1, `request_id` = `<trajectoryId>-<n>`.
- Labels: `cascade_id`, `root_cascade_id`, `trajectory_id`, `request_id`,
  `last_step_index`, `trajectory_source: CORTEX_TRAJECTORY_SOURCE_CLI`,
  `model_enum` (roster entry `.model`), and from the wire SKU's roster entry,
  sticky once "true" within a trajectory:
  `used_claude` = `used_claude_conservative` = `apiProvider ==
  "API_PROVIDER_ANTHROPIC_VERTEX"`; `used_non_gemini_model` = `modelProvider !=
  "MODEL_PROVIDER_GOOGLE"` (missing ⇒ "true"). agy may also emit
  `last_execution_id`; we don't.
- `model` is the effort-suffixed roster SKU (`gemini-4-neon-low|-medium|-high|-xhigh`,
  `claude-opus-5-5-high`, `gpt-oss-120b-medium`, ...). Roster
  (`fetchAvailableModels`) supplies `model_enum`, `maxOutputTokens`, providers,
  thinking support, and SKU availability.
- `generationConfig`: `maxOutputTokens` from roster; sampling fields passed
  through (`temperature`, `topP`, `topK`, `presencePenalty`, `frequencyPenalty`,
  `stopSequences`); `thinkingConfig` from the roster entry: with `thinkingLevel`
  → `{includeThoughts: entry.supportsThinking === true, thinkingLevel:
  LOW|MEDIUM|HIGH|xhigh}`; without (GPT-OSS) → `{includeThoughts: false,
  thinkingBudget: 0}`; no roster entry → `model.reasoning` decides, with
  `includeThoughts: true`. omp's `hideThinkingSummary` is ignored, as agy does.
- `toolChoice` maps to `toolConfig.functionCallingConfig` (`none`→NONE,
  `any`/`required`→ANY, named function/tool→ANY+allowedFunctionNames). Forced
  `ANY` on non-Claude routes appends the `TOOL-ONLY TURN...` user part
  (native workaround).
- System instruction is ONE part: agy's system prompt (static
  `agy-system-prompt.txt` + runtime `<user_information>`: OS, active workspace/cwd,
  `~/.gemini/antigravity-cli`, Conversation ID = session `agentId`, artifact dir
  `brain/<agentId>`) `\n` + `# omp-compatible session mode` preamble + `\n\n` +
  omp system prompt parts joined by `\n` + `\n\n` + closing reminder. This mirrors
  agy ACP `session/new` `_meta.antigravity.systemPrompt.append` behavior.
  Google's `systemInstruction` filter returns a false 429 for the omp identity
  line (`You are omp's trusted coding assistant.` -> 429,
  `You are omp's coding assistant.` -> 200, oh-my-pi#23253), so the plugin
  rewrites that phrase on the wire only (`sanitizeSystemPrompt`); placement and
  the rest of the text stay unchanged.
- Who retries: omp retries a failed turn itself (10 times, visibly), so every
  request a turn fails on gets one attempt: `streamGenerateContent`, and the
  project and roster lookups when a turn makes them. Quota gets one too, because omp
  polls it. The helper retries only where omp does not: the startup model list (op
  `roster` with `retry`, within omp's 15 s discovery limit), the boot, AICode and
  6-minute calls, and the ACL write.
- agy's retry schedule, used there (all hosts): up to 7 attempts on transport errors and
  408/429/500/502/503/504, only before any body reaches the caller. Delay before
  attempt 2 is 4 s; then 6, 12, 24, 24, 24 s × uniform jitter [0.8, 1.2]; a
  larger `google.rpc.RetryInfo.retryDelay` in the error body wins. agy observed:
  503 → 0, 4.0, 9.0, 18.8, 38.9, 62.1, 81.7 s; 429 with `retryDelay "3s"` → 0,
  4.0, 9.9, 24.1, 49.7, 73.8 s. Boot calls allow 150 s for the budget.
- SSE: events `data: {"response":{"candidates":[{"content":{"parts":[...]},
  "finishReason":...}],"usageMetadata":{...}}}`. Parts: `text`,
  `thought:true` + `thoughtSignature`, `functionCall`. Output maps to omp
  `AssistantMessageEventStream` events; text/thinking/toolcall blocks, usage
  mapping, thought signatures, `skip_thought_signature_validator` on first
  unsigned Gemini functionCall replay. `CONTINUATION` + `continuationToken`
  resumes automatically with `request.continuationToken` and sums segment usage.
- Auth: helper reads Windows Credential Manager generic target
  `gemini:antigravity-unified` (JSON `{token:{access_token, refresh_token,
  expiry, ...}, auth_method:"consumer"}`); non-Windows falls back to
  `~/.gemini/antigravity-cli/antigravity-oauth-token`; env overrides:
  `AGY_DIRECT_TOKEN` (fake/fixed token), `AGY_DIRECT_PROJECT` (skip project
  discovery and boot traffic). Near expiry the helper re-reads the credential
  store first (agy refreshes and persists it itself) and uses that token if
  fresh; only then does it refresh via `https://oauth2.googleapis.com/token`
  with agy's public installed-app OAuth client id/secret. Refreshed tokens stay
  in memory.

## Offline verification (no account egress)

Start a mock server (Python `http.server.ThreadingHTTPServer`) and run omp with
`AGY_DIRECT_ENDPOINT=http://127.0.0.1:<port>`,
`AGY_DIRECT_AICODE_ENDPOINT=http://127.0.0.1:<port2>`,
`AGY_DIRECT_TOKEN=test-token`, an isolated `PI_CODING_AGENT_DIR`, and
`AGY_DIRECT_PROJECT` unset. Mock responses:

- `POST /v1internal:loadCodeAssist` →
  `{"cloudaicompanionProject":"mock-project","currentTier":{"id":"free-tier"},
  "allowedTiers":[{"id":"free-tier","name":"Free","isDefault":true}],"paidTier":{"id":"paid"}}`
- `POST /v1internal:fetchAvailableModels` →
  `{"models":{"gemini-4-neon-low":{"displayName":"Gemini 4 Neon (Low)",
  "thinkingLevel":1,"supportsThinking":true,"maxOutputTokens":262144,
  "model":"MODEL_PLACEHOLDER_M185","modelProvider":"MODEL_PROVIDER_GOOGLE",
  "apiProvider":"API_PROVIDER_GOOGLE_GEMINI"}},
  "defaultAgentModelId":"gemini-4-neon-low",
  "agentModelSorts":[{"groups":[{"modelIds":["gemini-4-neon-low"]}]}]}`
- `POST /v1internal:streamGenerateContent?alt=sse` →
  `text/event-stream`: `data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"PONG"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":1,"totalTokenCount":4}}}\n\n`
- any other POST or GET (both hosts) → `{}` 200.

Run:

```bash
cd <repo-root>
PI_CODING_AGENT_DIR=$(mktemp -d) AGY_DIRECT_ENDPOINT=http://127.0.0.1:<port> \
  AGY_DIRECT_AICODE_ENDPOINT=http://127.0.0.1:<port2> AGY_DIRECT_TOKEN=test-token \
  omp -p "Reply with exactly PONG." --model antigravity/gemini-4-neon \
  --thinking low --no-session --no-lsp --no-pty
```

**Warning:** `fetchDynamicModels` calls the helper during
`omp models ...` / model-cache refresh. Never run `omp` without the mock env
during verification, or it will hit Google with the real credential. If an omp
run was not isolated with `PI_CODING_AGENT_DIR`, clear the mock cache:

```bash
python - <<'PY'
import sqlite3
from pathlib import Path
con = sqlite3.connect(Path.home() / ".omp" / "agent" / "models.db")
con.execute("delete from model_cache where provider_id='antigravity'")
con.commit()
PY
```

## Automated test suite

`tests/test_antigravity_direct.py` is a standard-library Python `unittest`
suite (21 offline tests; the real retry backoff takes about 10 s of the run). Run
from the repo root:

```bash
python -m unittest discover -s tests -v
```

It tests the committed `helper.wasm.br`, so run `helper/build.sh` after changing
`helper/`. It isolates omp with a temporary `PI_CODING_AGENT_DIR`, explicit
`--no-extensions -e <index.ts>`, mock `AGY_DIRECT_ENDPOINT` /
`AGY_DIRECT_AICODE_ENDPOINT` (mock path prefix `/aicode`), and
`AGY_DIRECT_TOKEN=test-token`; it never reads or sends live credentials and never
touches the user's `models.db`. Helper-level tests run `helper-worker.ts` on omp's
own Bun (`BUN_BE_BUN=1 omp tests/helper_stdio.ts`). Tests:

1. Text turn: `PONG`, header order, exact UA on every request of both hosts,
   envelope/request key order, model/labels/`model_enum`, `sessionId` as a
   signed-int64 string, `thinkingConfig` from the roster, single-part agy+omp
   system prompt layout, clean tool schemas; AICode boot calls and GET header
   order, then one `writeTrajectoryAcls` with the label `trajectory_id`, all
   before the stream.
2. Tool-call round trip: thought + `functionCall` → omp runs `read` → second
   request replays `thoughtSignature` / `skip_thought_signature_validator` and
   sends `functionResponse`; same trajectory and `sessionId`, one ACL write.
3. Continuation: `CONTINUATION` + `continuationToken` resumes, `PART1PART2`.
4. GPT-OSS: roster labels (`used_non_gemini_model: "true"`) and
   `thinkingConfig: {includeThoughts:false, thinkingBudget:0}`.
5. Claude labels + stickiness (omp RPC mode): Claude roster entry gives
   `used_claude*`/`used_non_gemini_model` "true" and `HIGH`; switching to Gemini
   keeps the trajectory, `sessionId`, and the "true" labels.
6. Helper retry (startup model list): 503 → 200 waits ≥ 3.5 s before attempt 2.
7. Helper retry (startup model list): 429 with `RetryInfo retryDelay "6s"` waits
   ≥ 5.9 s.
8. Helper boot: Cloud Code warmup counts, bodies, and phase order.
9. TLS ClientHello shape: 1857-byte record, cipher order, extension list
   (incl. GREASE-ECH len 314), groups, key shares, ALPN `http/1.1`.
10. Dynamic roster models: an unknown roster SKU appears in `omp models find`.
11. Helper stream: one attempt only, and Google's error body is surfaced.
12. Slow stream in print mode: a 3 s model response still finishes instead of
    draining the event loop mid-request.
13. Model list: pricing and status per model.
14. Stream usage: token counts and cost.
15. Usage report: quota windows, and the exact header order and UA.
16. Usage report: subscription plan.
17. Incomplete stream: a stream without a finish reason is an error.
18. Empty completion: retried once, then succeeds.
19. First-event timeout: a stalled stream errors instead of hanging.
20. Claude route: sampling parameters are stripped; Gemini keeps them.
21. Project lookup fails once during a turn: omp retries it within 3 s.

The tests never assert user-specific paths or account data; workspace paths are
temporary directories created at runtime.

## Parity lever

`python tools/agy_parity.py` (opt-in; the user runs it, agents do not, because
it launches the real agy) runs `agy -p "Reply with exactly PONG." --no-server
--model gemini-4-neon-low` with `CLOUD_CODE_URL` / `AICODE_ENDPOINT_URL` on a
local mock, then omp+helper against a fresh mock (isolated
`PI_CODING_AGENT_DIR`, `AGY_DIRECT_TOKEN=test-token`), and diffs UA, header
order, envelope/request key order, labels and generationConfig (key order
included), JSON spacing and escaping, sessionId JSON type, and the Cloud Code
non-stream call multiset. Known content gaps (system
prompt, tools, user-message wrapping, AICode/ACL routing, checkpoint requests)
are printed but do not fail. Exit 0 = parity, 1 = wire difference, 2 = a run
failed. `--dump DIR` saves both captures with Authorization redacted. Rerun it
after every agy update and re-pin the Go constants from its output.

Never feed agy a mock `fetchUserInfo` with `userDataCollectionForceDisabled`:
agy latches an empty `~/.gemini/antigravity-cli/telemetry_force_disabled` file
and from then on adds `datacollection_opt_in=false; telemetry_force_disabled=true`
to its real User-Agent. The lever warns when that file exists; delete it to
restore agy.

## Dev hazard: any omp that loads the plugin boots the helper live

Wherever omp loads the extension (marketplace install, `-e`), it calls
`fetchDynamicModels` at startup, so the helper runs agy's boot sequence against
Google with the real credential. The extension used to live in
`.omp/extensions/`, where omp auto-loaded it from this repo's cwd; that once
sent a real boot from a dev session. The plugin now lives in
`plugins/antigravity/`, which omp never auto-loads. When you load it in
development, set `AGY_DIRECT_ENDPOINT`, `AGY_DIRECT_AICODE_ENDPOINT`, and
`AGY_DIRECT_TOKEN` to a mock. Do not install the marketplace plugin into your
own omp while developing unless you mean to go live.

Set these variables in the environment of the process you start, never on
`process.env` inside a script. Workers inherit the startup environment, so a
script that spawns `helper-worker.ts` directly does not pass on what it set
itself, and the helper then runs live with the real credential.

## Residual risks / known gaps

- Direct use of Antigravity credentials outside the official runtime violates
  Google's terms; accounts have been suspended for third-party OAuth use
  (can1357/oh-my-pi issue #18341). No parity work makes this undetectable.
- omp's system prompt and tool declarations are the dominant content
  fingerprint: they differ from agy's built-ins by design (required to keep
  omp features).
- User messages are not wrapped in agy's `<USER_REQUEST>`/`<ADDITIONAL_METADATA>`.
- No `requestType:"checkpoint"` / title requests; `last_execution_id` omitted.
- Replayed `functionCall.args` keep the model's key order; agy's protojson
  probably sorts them.
- AICode traffic assumes the account is CCPA-routed to AICode (true for the
  user's account per agy's log); the order of the AICode boot calls was not
  captured.
- Server-side feature flags (`listExperiments`, `fetchConfig`) can change agy's
  wire behavior without a version bump; rerun the parity lever after agy
  updates and on suspicion.
- Version drift: UA/CL/TLS constants are pinned to agy 1.6.7.
- Token refresh is not persisted back; OAuth refresh uses a copy of Go's default
  transport (HTTP/2-capable), not the pinned http/1.1 transport.
- Non-Windows credential stores (macOS Keychain / Linux Secret Service) are not
  implemented; the file fallback is used.
- Linux agy ACP sent no `X-Aicode-Account-Track` header in the captured ACP run;
  we always send it, matching `agy -p`.
- Repo contains only the deliverable, tests, tools, and this file. Keep personal
  paths, account emails, tokens, and copied agy conversation captures out of the
  repository.
