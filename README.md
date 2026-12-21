# antigravity-omp

Use your Antigravity (`agy`) account as a model provider in [omp](https://github.com/can1357/oh-my-pi). omp keeps its own prompt, tools, and agent loop. A small helper talks to Antigravity the way the official `agy` CLI does, so omp never starts `agy`.

> [!WARNING]
> Using Antigravity credentials outside the official client violates Google's terms of service. Google has suspended accounts for third-party OAuth use ([oh-my-pi#18341](https://github.com/can1357/oh-my-pi/issues/18341)). Use this only if you accept that your account can be banned.

## Requirements

- omp.
- `agy` installed and signed in with `agy login`. The plugin reuses that login.
- Windows, macOS, or Linux on x64 or arm64. On macOS and Linux, the login must be in `~/.gemini/antigravity-cli/antigravity-oauth-token`. Keychain and Secret Service storage are not supported yet.

## Install

Add the marketplace:

```
/marketplace add them4d/antigravity-omp
```

Install the plugin:

```
/marketplace install antigravity@antigravity-omp
```

Restart omp. On first use, the plugin downloads its helper from this repository's releases and verifies its sha256.

## Use

```bash
omp --model antigravity/gemini-4-neon --thinking high
```

Run `omp models find antigravity` to see the models your account offers.

## Update

Refresh the catalog:

```
/marketplace update antigravity-omp
```

Upgrade the plugin:

```
/marketplace upgrade antigravity@antigravity-omp
```

Restart omp after the upgrade.

## Development

See [`AGENTS.md`](AGENTS.md) for the build, the offline tests, and the parity check against `agy`.
