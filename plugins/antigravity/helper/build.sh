#!/usr/bin/env bash
# The toolchain is the `toolchain` line of go.mod (go1.28rc1, required for agy's TLS
# ClientHello). Any Go >= 1.21 on PATH fetches it; set GO=/path/to/go to pick the
# launcher. Node compresses the result; set NODE to use another runtime, such as bun.
set -euo pipefail

GO="${GO:-go}"
NODE="${NODE:-node}"
cd "$(dirname "$0")"

GOTOOLCHAIN="$(awk '$1 == "toolchain" { print $2 }' go.mod)"
export GOTOOLCHAIN
unset GOFLAGS GOEXPERIMENT GOWASM
# Call the pinned toolchain directly: an older launcher panics on a GOEXPERIMENT it does not know.
GOROOT="$("$GO" env GOROOT)"
export GOROOT GOOS=js GOARCH=wasm CGO_ENABLED=0
export GOEXPERIMENT=nojsonv2 # Go 1.28's json v2 adds 0.9 MB

# -checklinkname=0: host_js.go sets an unexported crypto/tls variable.
trap 'rm -f helper.wasm' EXIT
"$GOROOT/bin/go" build -trimpath -buildvcs=false -ldflags="-s -w -buildid= -checklinkname=0" -o helper.wasm .

# Brotli output varies with the library version, so a file that already holds this build stays.
"$NODE" -e '
const fs = require("node:fs"), zlib = require("node:zlib");
const wasm = fs.readFileSync("helper.wasm"), out = "../helper.wasm.br";
if (!fs.existsSync(out) || !zlib.brotliDecompressSync(fs.readFileSync(out)).equals(wasm)) {
	const { BROTLI_PARAM_LGWIN, BROTLI_PARAM_SIZE_HINT } = zlib.constants;
	const params = { [BROTLI_PARAM_LGWIN]: 24, [BROTLI_PARAM_SIZE_HINT]: wasm.length };
	fs.writeFileSync(out, zlib.brotliCompressSync(wasm, { params }));
}
'
cp "$GOROOT/lib/wasm/wasm_exec.js" ../wasm_exec.js
chmod 644 ../helper.wasm.br ../wasm_exec.js
echo "helper.wasm.br and wasm_exec.js are up to date"
