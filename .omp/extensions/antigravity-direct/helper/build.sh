#!/usr/bin/env bash
# Build the Antigravity direct transport helper for every platform omp ships, then
# record the asset hashes in ../helper.lock.json.
#
# The toolchain is the `toolchain` line of go.mod (go1.28rc1, required for agy's TLS
# ClientHello). Any Go >= 1.21 on PATH fetches it; set GO=/path/to/go to pick the
# launcher. Builds are reproducible (CGO off, -trimpath, no VCS stamp, empty build
# id, pinned GOAMD64/GOARM64), so CI rebuilding the same source must produce the
# same lock file.
#
# omp release targets: darwin-arm64, darwin-x64, linux-arm64, linux-musl-arm64,
# linux-musl-x64, linux-x64, windows-arm64, windows-x64. The static Linux builds
# serve both glibc and musl hosts; omp's process.platform/process.arch maps them.
#
# The lock tag is content-addressed: "helper-" + the first 12 hex digits of the
# sha256 of the sorted asset sha256 hex digests, one per line ("\n"-terminated).
set -euo pipefail

GO="${GO:-go}"
cd "$(dirname "$0")"

GOTOOLCHAIN="$(awk '$1 == "toolchain" { print $2 }' go.mod)"
export GOTOOLCHAIN CGO_ENABLED=0 GOAMD64=v1 GOARM64=v8.0
unset GOFLAGS GOEXPERIMENT

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum | cut -d' ' -f1
	else
		shasum -a 256 | cut -d' ' -f1
	fi
}

# lock key, GOOS, GOARCH, asset name
TARGETS=(
	"win32-x64 windows amd64 agy-direct-helper-win32-x64.exe"
	"win32-arm64 windows arm64 agy-direct-helper-win32-arm64.exe"
	"linux-x64 linux amd64 agy-direct-helper-linux-x64"
	"linux-arm64 linux arm64 agy-direct-helper-linux-arm64"
	"darwin-x64 darwin amd64 agy-direct-helper-darwin-x64"
	"darwin-arm64 darwin arm64 agy-direct-helper-darwin-arm64"
)

mkdir -p ../bin
entries=()
hashes=()
for target in "${TARGETS[@]}"; do
	read -r key goos goarch name <<<"$target"
	echo "building $goos/$goarch -> bin/$name"
	GOOS="$goos" GOARCH="$goarch" "$GO" build -trimpath -buildvcs=false -ldflags=-buildid= -o "../bin/$name" .
	hash="$(sha256 <"../bin/$name")"
	hashes+=("$hash")
	entries+=("    \"$key\": {\"name\": \"$name\", \"sha256\": \"$hash\"}")
done

digest="$(printf '%s\n' "${hashes[@]}" | LC_ALL=C sort | sha256)"
tag="helper-${digest:0:12}"

{
	printf '{\n  "tag": "%s",\n  "repository": "them4d/antigravity-omp",\n  "assets": {\n' "$tag"
	for i in "${!entries[@]}"; do
		if ((i < ${#entries[@]} - 1)); then
			printf '%s,\n' "${entries[$i]}"
		else
			printf '%s\n' "${entries[$i]}"
		fi
	done
	printf '  }\n}\n'
} >../helper.lock.json
echo "wrote helper.lock.json ($tag)"
