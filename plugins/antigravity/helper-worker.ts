import { dlopen, FFIType, type Pointer, ptr, read, toArrayBuffer } from "bun:ffi";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import "./wasm_exec.js";

type Message = Record<string, unknown> & { bytes?: Uint8Array<ArrayBuffer> };

declare const self: Worker;
declare global {
	var fs: { writeSync(fd: number, bytes: Uint8Array): number };
	var Go: new () => {
		env: Record<string, string>;
		exit: (code: number) => void;
		importObject: WebAssembly.Imports;
		run(instance: WebAssembly.Instance): Promise<void>;
	};
	var agyHost: object;
}

// wasm_exec.js prints Go's stderr through console.log, which is omp's output.
const stderrDecoder = new TextDecoder();
let stderrTail = "";
globalThis.fs.writeSync = (_fd, bytes) => {
	const lines = (stderrTail + stderrDecoder.decode(bytes, { stream: true })).split("\n");
	stderrTail = lines.pop() ?? "";
	for (const line of lines) process.stderr.write(`[antigravity-direct helper] ${line}\n`);
	return bytes.length;
};

function readWindowsCredential(): Uint8Array {
	const { symbols, close } = dlopen("advapi32.dll", {
		CredReadW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
		CredFree: { args: [FFIType.ptr], returns: FFIType.void },
	});
	try {
		const target = Buffer.from("gemini:antigravity-unified\0", "utf16le");
		const out = new BigUint64Array(1);
		const CRED_TYPE_GENERIC = 1;
		if (!symbols.CredReadW(ptr(target), CRED_TYPE_GENERIC, 0, ptr(out))) {
			throw new Error("CredReadW failed for gemini:antigravity-unified");
		}
		const credential = Number(out[0]) as Pointer;
		try {
			// CREDENTIALW: CredentialBlobSize at 32, CredentialBlob at 40.
			const size = read.u32(credential, 32);
			if (size === 0) throw new Error("credential blob is empty");
			return new Uint8Array(toArrayBuffer(read.ptr(credential, 40) as Pointer, 0, size)).slice();
		} finally {
			symbols.CredFree(credential);
		}
	} finally {
		close();
	}
}

function readCredentialFile(): Uint8Array {
	const geminiDirs = [process.env.ANTIGRAVITY_GEMINI_DIR, path.join(os.homedir(), ".gemini")];
	for (const dir of geminiDirs) {
		if (!dir) continue;
		try {
			return fs.readFileSync(path.join(dir, "antigravity-cli", "antigravity-oauth-token"));
		} catch {}
	}
	throw new Error("antigravity credential file not found");
}

globalThis.agyHost = {
	os: process.platform === "win32" ? "windows" : process.platform,
	arch: process.arch === "x64" ? "amd64" : process.arch,
	roots(): string {
		return [...new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")])].join("\n");
	},
	readCredential(): { bytes: Uint8Array } | { error: string } {
		try {
			return { bytes: process.platform === "win32" ? readWindowsCredential() : readCredentialFile() };
		} catch (error) {
			return { error: (error as Error).message };
		}
	},
	dial(
		host: string,
		port: string,
		onConnect: () => void,
		onReadable: () => void,
		onClose: (reason: string) => void,
	): net.Socket {
		let reason = "connection closed";
		return net
			.connect({ host, port: Number(port), noDelay: true, keepAlive: true, keepAliveInitialDelay: 15_000 })
			.on("connect", onConnect)
			.on("readable", onReadable)
			.on("error", error => {
				reason = error.message;
			})
			.on("close", () => onClose(reason));
	},
	emit(msg: Message): void {
		self.postMessage(msg, msg.bytes ? [msg.bytes.buffer] : []);
	},
	serve(handle: (msg: Message) => void): void {
		self.onmessage = event => handle(event.data);
		self.postMessage({ type: "ready" });
	},
};

const go = new Go();
// Only what the helper reads: wasm_exec.js has little room for the environment.
for (const [name, value] of Object.entries(process.env)) {
	if (value && /^AGY_DIRECT_|^(https?|no)_proxy$/i.test(name)) go.env[name] = value;
}
let exitCode = 0;
go.exit = code => {
	exitCode = code;
};
const wasm = zlib.brotliDecompressSync(fs.readFileSync(new URL("./helper.wasm.br", import.meta.url)));
const { instance } = await WebAssembly.instantiate(wasm, go.importObject);
await go.run(instance);
throw new Error(`antigravity helper exited (code ${exitCode})`);
