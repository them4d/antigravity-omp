# antigravity-omp

An [omp](https://github.com/can1357/oh-my-pi) extension that runs omp on your Antigravity (`agy`) account. omp keeps its own system prompt, tools, thinking, and agent loop. A small Go helper sends the requests to Antigravity's Cloud Code backend in the same wire format as the official `agy` 1.6.1 CLI, so omp never starts `agy`.

> [!WARNING]
> Using Antigravity credentials outside the official client violates Google's terms of service. Google has suspended accounts for third-party OAuth use ([oh-my-pi#18341](https://github.com/can1357/oh-my-pi/issues/18341)). The helper matches `agy` on the wire, but every request still carries omp's system prompt and omp's tools, which `agy` never sends. Nothing in this project makes the traffic undetectable. Use it only if you accept that your account can be banned.

## What it matches

The helper copies these from `agy` 1.6.1. Each one was captured from the official CLI against a local mock server:

- TLS ClientHello, HTTP/1.1, header set and order, and the exact `agy` CLI User-Agent.
- The request envelope, labels, `sessionId`, and `thinkingConfig`, which the helper derives from the model roster the way `agy` does.
- The startup calls, the calls to the AICode host, the per-conversation `writeTrajectoryAcls` call, and the 6-minute model refresh.
- The retry schedule: 4 s, then about 6, 12, and 24 s, with the server's `retryDelay` honored.
- No telemetry. Your account's telemetry setting lives on Google's side. Turn it off in `agy` with `/config`.

[`AGENTS.md`](AGENTS.md) lists every captured value and the known gaps.

## Requirements

- omp.
- `agy` installed and signed in with `agy login`. The helper reuses that login.
  - Windows: the helper reads the Credential Manager entry `gemini:antigravity-unified`.
  - macOS and Linux: the helper reads `~/.gemini/antigravity-cli/antigravity-oauth-token`. Keychain and Secret Service storage are not supported yet.
- A 64-bit Windows, macOS, or Linux machine (x64 or arm64).

## Install

1. Copy the extension into your omp extensions directory:

	```bash
	git clone https://github.com/them4d/antigravity-omp
	cp -r antigravity-omp/.omp/extensions/antigravity-direct ~/.omp/agent/extensions/
	```

2. Start omp. On first use, the extension downloads the helper for your platform from this repository's GitHub release and checks it against the sha256 in [`helper.lock.json`](.omp/extensions/antigravity-direct/helper.lock.json). If the hash does not match, the extension stops and writes nothing.

## Use

Pick an Antigravity model:

```bash
omp --model antigravity/gemini-4-neon --thinking high
```

Run `omp models find antigravity` to list the models. The list includes the models your account's roster offers.

## Configuration

The extension and the helper read these environment variables. Leave them unset for normal use.

| Variable | Effect |
| --- | --- |
| `AGY_DIRECT_ENDPOINT` | Cloud Code base URL. Default: `https://daily-cloudcode-pa.googleapis.com`. |
| `AGY_DIRECT_AICODE_ENDPOINT` | AICode base URL. Default: `https://aicode.googleapis.com`. |
| `AGY_DIRECT_TOKEN` | Fixed access token. Replaces the `agy` login. Use it with a mock server only. |
| `AGY_DIRECT_PROJECT` | Cloud project ID. Skips project discovery. |
| `AGY_DIRECT_HELPER` | Path to a helper binary. Skips the download and the hash check. |
| `AGY_DIRECT_HELPER_BASE_URL` | Base URL for helper downloads. Default: `https://github.com/them4d/antigravity-omp/releases/download`. |
| `ANTIGRAVITY_GEMINI_DIR` | macOS and Linux: an extra directory to search for `antigravity-cli/antigravity-oauth-token`. |

## How helper binaries are released

The repository contains no binaries. [`helper/build.sh`](.omp/extensions/antigravity-direct/helper/build.sh) builds the helper for six platforms and writes their sha256 hashes to `helper.lock.json`. The build is reproducible: the same source always gives the same bytes. The release tag comes from the hashes, so it changes only when a binary changes.

On every push to `main` that touches the helper, [`helper-release.yml`](.github/workflows/helper-release.yml) rebuilds the binaries. If the hashes differ from the committed `helper.lock.json`, the workflow fails. Otherwise it publishes the binaries to the release named in `helper.lock.json`.

## Develop

> [!CAUTION]
> omp loads the extension automatically when you start omp in this repository. The helper then contacts Google with your real login. In this directory, start omp with `--no-extensions`, or point `AGY_DIRECT_ENDPOINT`, `AGY_DIRECT_AICODE_ENDPOINT`, and `AGY_DIRECT_TOKEN` at a mock server.

Build the helper. Any Go 1.21 or newer works, because `go.mod` pins the `go1.28rc1` toolchain and Go downloads it. Go 1.27 does not reproduce `agy`'s TLS handshake.

```bash
bash .omp/extensions/antigravity-direct/helper/build.sh
```

Run the offline tests from the repository root. They use local mock servers and a temporary omp directory, and they never use your login.

```bash
python -m unittest discover -s tests -v
```

After every `agy` update, compare the installed `agy` with the helper:

```bash
python tools/agy_parity.py
```

The parity check runs the real `agy` against a local mock, so `agy` sends your login token to that mock only. It then runs omp with the helper against a second mock and prints every difference. Exit code 0 means the wire format matches. If `agy`'s version or behavior changed, update the constants in `helper/main.go`, rebuild, and commit the new `helper.lock.json`.
