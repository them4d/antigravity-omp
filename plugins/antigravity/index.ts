/**
 * Antigravity direct provider for omp.
 *
 * Speaks the same Cloud Code `v1internal:streamGenerateContent` wire protocol as
 * the installed Antigravity CLI (agy 1.6.1): same endpoint, headers, JSON
 * envelope, SSE response envelope, and a Go 1.28 transport whose TLS ClientHello
 * (including GREASE ECH and the P-384 fallback key share) matches the CLI's.
 *
 * Transport/auth live in a Go 1.28rc1 helper built from ./helper. The helper
 * binary is pinned by sha256 in helper.lock.json and cached outside the plugin
 * directory under ~/.omp/cache/antigravity-omp/<tag>/ (or AGY_DIRECT_HELPER_CACHE_DIR)
 * so plugin upgrades never hit a locked helper binary on Windows. The helper reads the signed-in agy
 * credential from the user's credential store (or the fallback file) and
 * refreshes it with agy's public installed-application OAuth client. No agy CLI
 * process is spawned.
 */
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGY_SYSTEM_PROMPT_PREFIX = fs
	.readFileSync(path.join(EXTENSION_DIR, "agy-system-prompt.txt"), "utf8")
	.replace(/\n+$/, "");
const HELPER_LOCK_PATH = path.join(EXTENSION_DIR, "helper.lock.json");
const HELPER_BIN_DIR = path.join(EXTENSION_DIR, "bin");
const HELPER_ASSET_KEY = `${process.platform}-${process.arch}`;
const HELPER_HINT = "build it with helper/build.sh or set AGY_DIRECT_HELPER to a helper binary path";

const DEFAULT_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const PROVIDER_ID = "antigravity";
const API_ID = "antigravity-ccpa";
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

function endpoint(): string {
	return (process.env.AGY_DIRECT_ENDPOINT || DEFAULT_ENDPOINT).replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// Helper binary resolution: AGY_DIRECT_HELPER, else tag-versioned cache outside
// the plugin dir (so Windows upgrades never hit a locked helper), else bin/
// (copied to the cache on Windows), else the pinned GitHub release asset.
// ---------------------------------------------------------------------------

interface HelperAsset {
	name: string;
	sha256: string;
}

interface HelperLock {
	tag: string;
	repository: string;
	assets: Record<string, HelperAsset>;
}

async function fileSha256(file: string): Promise<string | undefined> {
	try {
		return createHash("sha256").update(await fs.promises.readFile(file)).digest("hex");
	} catch {
		return undefined;
	}
}

async function installHelperBytes(target: string, bytes: Uint8Array, expectedSha256: string): Promise<void> {
	const dir = path.dirname(target);
	await fs.promises.mkdir(dir, { recursive: true });
	const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		await fs.promises.writeFile(temp, bytes);
		await fs.promises.chmod(temp, 0o755);
		try {
			await fs.promises.rename(temp, target);
		} catch (error) {
			// Another process installed the asset first and may be running it.
			if ((await fileSha256(target)) !== expectedSha256) throw error;
		}
	} finally {
		await fs.promises.rm(temp, { force: true });
	}
}

async function downloadHelper(lock: HelperLock, asset: HelperAsset, target: string): Promise<void> {
	const base = (
		process.env.AGY_DIRECT_HELPER_BASE_URL || `https://github.com/${lock.repository}/releases/download`
	).replace(/\/+$/, "");
	const url = `${base}/${lock.tag}/${asset.name}`;
	let bytes: Uint8Array;
	try {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		bytes = new Uint8Array(await response.arrayBuffer());
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`antigravity: helper download from ${url} failed (${reason}); ${HELPER_HINT}`);
	}
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== asset.sha256) {
		throw new Error(
			`antigravity: helper from ${url} has sha256 ${actual}, helper.lock.json pins ${asset.sha256}; ${HELPER_HINT}`,
		);
	}
	await installHelperBytes(target, bytes, asset.sha256);
}

async function pruneOldHelperCaches(cacheRoot: string, currentTag: string): Promise<void> {
	let entries: string[];
	try {
		entries = await fs.promises.readdir(cacheRoot);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry === currentTag || !entry.startsWith("helper-")) continue;
		// A live omp session may still hold an older helper open on Windows.
		await fs.promises.rm(path.join(cacheRoot, entry), { recursive: true, force: true }).catch(() => {});
	}
}

async function locateHelper(): Promise<string> {
	const explicit = process.env.AGY_DIRECT_HELPER;
	if (explicit) return explicit;
	let lock: HelperLock;
	try {
		lock = JSON.parse(await fs.promises.readFile(HELPER_LOCK_PATH, "utf8"));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`antigravity: cannot read ${HELPER_LOCK_PATH} (${reason}); ${HELPER_HINT}`);
	}
	const asset = lock.assets?.[HELPER_ASSET_KEY];
	if (!asset) throw new Error(`antigravity: helper.lock.json has no helper for ${HELPER_ASSET_KEY}; ${HELPER_HINT}`);
	const cacheRoot =
		process.env.AGY_DIRECT_HELPER_CACHE_DIR || path.join(os.homedir(), ".omp", "cache", "antigravity-omp");
	const target = path.join(cacheRoot, lock.tag, asset.name);
	if ((await fileSha256(target)) !== asset.sha256) {
		const localBin = path.join(HELPER_BIN_DIR, asset.name);
		if ((await fileSha256(localBin)) === asset.sha256) {
			if (process.platform !== "win32") return localBin;
			await installHelperBytes(target, await fs.promises.readFile(localBin), asset.sha256);
		} else {
			await downloadHelper(lock, asset, target);
		}
	}
	await pruneOldHelperCaches(cacheRoot, lock.tag);
	return target;
}

let helperPathPromise: Promise<string> | null = null;
function resolveHelperPath(): Promise<string> {
	helperPathPromise ??= locateHelper().catch(error => {
		helperPathPromise = null;
		throw error;
	});
	return helperPathPromise;
}

// ---------------------------------------------------------------------------
// Helper process client (newline-delimited JSON on stdio)
// ---------------------------------------------------------------------------

interface HelperWaiter {
	resolve: (value: any) => void;
	reject: (error: any) => void;
	onChunk?: (bytes: Buffer) => void;
	status: number;
	cleanup?: () => void;
}

class HelperClient {
	private proc: any = null;
	private nextId = 1;
	private waiters = new Map<number, HelperWaiter>();
	private buffer = "";
	private starting: Promise<void> | null = null;

	async start(): Promise<void> {
		if (this.proc) return;
		if (this.starting) return this.starting;
		this.starting = (async () => {
			const helperPath = await resolveHelperPath();
			const proc = Bun.spawn([helperPath], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
			proc.unref();
			this.proc = proc;
			proc.exited.then((code: number) => {
				if (this.proc !== proc) return;
				this.proc = null;
				for (const [id, waiter] of this.waiters) {
					waiter.cleanup?.();
					this.waiters.delete(id);
					waiter.reject(new Error(`antigravity helper exited (code ${code})`));
				}
			});
			void this.readLoop(proc);
			void this.drainErrors(proc);
		})().finally(() => {
			this.starting = null;
		});
		return this.starting;
	}

	private async drainErrors(proc: any): Promise<void> {
		try {
			for await (const chunk of proc.stderr) {
				try {
					process.stderr.write(`[antigravity-direct helper] ${new TextDecoder().decode(chunk)}`);
				} catch {}
			}
		} catch {}
	}

	private async readLoop(proc: any): Promise<void> {
		const decoder = new TextDecoder();
		try {
			for await (const chunk of proc.stdout) {
				this.buffer += decoder.decode(chunk, { stream: true });
				let idx: number;
				while ((idx = this.buffer.indexOf("\n")) >= 0) {
					const line = this.buffer.slice(0, idx).trim();
					this.buffer = this.buffer.slice(idx + 1);
					if (!line) continue;
					let msg: any;
					try {
						msg = JSON.parse(line);
					} catch {
						continue;
					}
					this.onMessage(msg);
				}
			}
		} catch {}
	}

	private onMessage(msg: any): void {
		const waiter = this.waiters.get(msg.id);
		if (!waiter) return;
		if (msg.type === "head") {
			waiter.status = msg.status || 0;
			return;
		}
		if (msg.type === "chunk") {
			try {
				const bytes = Buffer.from(msg.b64 || "", "base64");
				waiter.onChunk?.(bytes);
			} catch (error) {
				this.finish(msg.id);
				this.sendCancel(msg.id);
				waiter.reject(error);
			}
			return;
		}
		if (msg.type === "end") {
			this.finish(msg.id);
			waiter.resolve({ ok: true, status: waiter.status });
			return;
		}
		if (msg.type === "result") {
			this.finish(msg.id);
			waiter.resolve(msg);
			return;
		}
		if (msg.type === "error") {
			this.finish(msg.id);
			const error: any = new Error(msg.message || "antigravity helper error");
			error.status = msg.status;
			waiter.reject(error);
		}
	}

	private finish(id: number): void {
		const waiter = this.waiters.get(id);
		if (!waiter) return;
		waiter.cleanup?.();
		this.waiters.delete(id);
		if (this.waiters.size === 0) this.proc?.unref?.();
	}

	private sendRaw(payload: any): void {
		if (!this.proc) throw new Error("antigravity helper is not running");
		this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
		this.proc.stdin.flush();
	}

	private sendCancel(target: number): void {
		try {
			this.sendRaw({ id: this.nextId++, op: "cancel", target });
		} catch {}
	}

	async request(
		op: string,
		payload: Record<string, unknown>,
		onChunk?: (bytes: Buffer) => void,
		signal?: AbortSignal,
	): Promise<any> {
		await this.start();
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const waiter: HelperWaiter = { resolve, reject, onChunk, status: 0 };
			this.waiters.set(id, waiter);
			// The helper is unref'd while idle; hold the event loop open until every
			// pending request settles or print mode can exit mid-request.
			this.proc?.ref?.();
			if (signal) {
				const onAbort = () => {
					if (!this.waiters.has(id)) return;
					this.finish(id);
					this.sendCancel(id);
					const error: any = new Error("Request was aborted");
					error.name = "AbortError";
					reject(error);
				};
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
				waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
			}
			try {
				this.sendRaw({ id, op, ...payload });
			} catch (error) {
				this.finish(id);
				reject(error);
			}
		});
	}
}

const helper = new HelperClient();

let projectCache: { endpoint: string; promise: Promise<string> } | null = null;
function getProject(ep: string): Promise<string> {
	if (!projectCache || projectCache.endpoint !== ep) {
		const promise = helper.request("project", { endpoint: ep }).then(msg => {
			if (!msg.project) throw new Error("antigravity: loadCodeAssist returned no project");
			return String(msg.project);
		});
		projectCache = { endpoint: ep, promise };
		promise.catch(() => {
			if (projectCache?.promise === promise) projectCache = null;
		});
	}
	return projectCache.promise;
}

interface RosterPayload {
	models: Record<string, any>;
	hiddenIds: Set<string>;
}

function collectHiddenRosterIds(parsed: Record<string, any>): Set<string> {
	const hidden = new Set<string>();
	for (const field of [
		"tabModelIds",
		"imageGenerationModelIds",
		"audioTranscriptionModelIds",
		"musicGenerationModelIds",
		"ttsModelIds",
	]) {
		const list = parsed[field];
		if (!Array.isArray(list)) continue;
		for (const id of list) {
			if (typeof id === "string" && id.length > 0) hidden.add(id);
		}
	}
	if (parsed.deprecatedModelIds && typeof parsed.deprecatedModelIds === "object") {
		for (const id of Object.keys(parsed.deprecatedModelIds)) {
			if (id.length > 0) hidden.add(id);
		}
	}
	if (parsed.tieredModelIds && typeof parsed.tieredModelIds === "object") {
		for (const id of Object.values(parsed.tieredModelIds)) {
			if (typeof id === "string" && id.length > 0) hidden.add(id);
		}
	}
	return hidden;
}

let rosterCache: { endpoint: string; promise: Promise<RosterPayload> } | null = null;
function getRosterPayload(ep: string): Promise<RosterPayload> {
	if (!rosterCache || rosterCache.endpoint !== ep) {
		const promise = helper
			.request("roster", { endpoint: ep })
			.then(msg => {
				try {
					const parsed = JSON.parse(msg.raw || "{}");
					if (!parsed || typeof parsed !== "object") return { models: {}, hiddenIds: new Set<string>() };
					const models =
						parsed.models && typeof parsed.models === "object" ? (parsed.models as Record<string, any>) : {};
					return { models, hiddenIds: collectHiddenRosterIds(parsed) };
				} catch {
					return { models: {}, hiddenIds: new Set<string>() };
				}
			})
			.catch(() => ({ models: {}, hiddenIds: new Set<string>() }));
		rosterCache = { endpoint: ep, promise };
	}
	return rosterCache.promise;
}

// ---------------------------------------------------------------------------
// Request shaping
// ---------------------------------------------------------------------------

const EFFORT_SUFFIX: Record<string, string> = {
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
};

const WIRE_THINKING_LEVEL: Record<string, string> = {
	minimal: "MINIMAL",
	low: "LOW",
	medium: "MEDIUM",
	high: "HIGH",
	xhigh: "xhigh",
};

const STRIPPED_SCHEMA_KEYS = new Set([
	"$schema",
	"$id",
	"$anchor",
	"$ref",
	"$defs",
	"$dynamicRef",
	"$dynamicAnchor",
	"examples",
	"prefixItems",
	"unevaluatedProperties",
	"unevaluatedItems",
	"patternProperties",
	"additionalProperties",
	"propertyNames",
	"minItems",
	"maxItems",
	"uniqueItems",
	"contains",
	"minContains",
	"maxContains",
	"additionalItems",
	"minLength",
	"maxLength",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"pattern",
	"format",
	"contentEncoding",
	"contentMediaType",
	"contentSchema",
	"dependencies",
	"dependentSchemas",
	"dependentRequired",
	"x-mcp-header",
	"deprecated",
	"readOnly",
	"writeOnly",
	"$comment",
	"title",
	"default",
]);

const SPILLED_SCHEMA_KEYS = new Set([
	"examples",
	"minItems",
	"maxItems",
	"uniqueItems",
	"minContains",
	"maxContains",
	"minLength",
	"maxLength",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"pattern",
	"format",
	"default",
	"contentEncoding",
	"contentMediaType",
]);

function walkSchema(node: any, propertyMap: boolean): any {
	if (Array.isArray(node)) return node.map(item => walkSchema(item, false));
	if (!node || typeof node !== "object") return node;
	const out: Record<string, any> = {};
	const spilled: Array<[string, unknown]> = [];
	for (const [key, value] of Object.entries(node)) {
		if (propertyMap) {
			out[key] = walkSchema(value, false);
			continue;
		}
		if (STRIPPED_SCHEMA_KEYS.has(key)) {
			if (SPILLED_SCHEMA_KEYS.has(key) && value !== undefined) spilled.push([key, value]);
			continue;
		}
		if (key === "type" && Array.isArray(value)) {
			const types = value.filter((t: any) => typeof t === "string");
			const nonNull = types.filter(t => t !== "null");
			if (types.includes("null")) out.nullable = true;
			if (nonNull.length === 1) out.type = nonNull[0];
			else if (nonNull.length > 1) out.anyOf = nonNull.map(t => ({ type: t }));
			continue;
		}
		if (key === "const") {
			out.enum = [value];
			continue;
		}
		if (key === "enum") {
			out.enum = Array.isArray(value) ? value : [value];
			continue;
		}
		if (key === "properties" && value && typeof value === "object") {
			out.properties = walkSchema(value, true);
			continue;
		}
		if (key === "items" || key === "anyOf" || key === "oneOf" || key === "allOf") {
			out[key] = walkSchema(value, false);
			continue;
		}
		out[key] = walkSchema(value, false);
	}
	if (spilled.length > 0) {
		const details = `{${spilled.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ")}}`;
		out.description =
			typeof out.description === "string" && out.description.length > 0 ? `${out.description} ${details}` : details;
	}
	if (out.type === "object" && !out.properties) out.properties = {};
	return out;
}

function normalizeSchemaForCCA(value: any): any {
	const normalized = walkSchema(value, false);
	if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
		return { type: "object", properties: {} };
	}
	if (!normalized.type && !normalized.anyOf && !normalized.oneOf && !normalized.enum) {
		normalized.type = "object";
		if (!normalized.properties) normalized.properties = {};
	}
	return normalized;
}

function isValidSignature(signature: unknown): signature is string {
	return typeof signature === "string" && signature.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(signature) && signature.length % 4 === 0;
}

function agyOsName(): string {
	if (process.platform === "win32") return "windows";
	if (process.platform === "darwin") return "mac";
	if (process.platform === "linux") return "linux";
	return process.platform;
}

function buildAgySystemPrompt(cwd: string, conversationId: string): string {
	const appDataDir = path.join(os.homedir(), ".gemini", "antigravity-cli");
	const artifactDir = path.join(appDataDir, "brain", conversationId);
	return [
		AGY_SYSTEM_PROMPT_PREFIX,
		"<user_information>",
		`The USER's OS version is ${agyOsName()}.`,
		"Active Workspaces:",
		`- ${cwd}`,
		`Command Working Directory: ${cwd}`,
		"Code relating to the user's requests should be written in the locations listed above. Avoid writing project code files to tmp, in the .gemini dir, or directly to the Desktop and similar folders unless explicitly asked.",
		`App Data Directory: ${appDataDir}`,
		`Conversation ID: ${conversationId}`,
		`Artifact Directory Path: ${artifactDir}`,
		"</user_information>",
	].join("\n");
}

function systemPromptsFrom(context: any): string[] {
	const raw = context?.systemPrompt;
	if (Array.isArray(raw)) return raw.filter((p: any) => typeof p === "string" && p.length > 0);
	if (typeof raw === "string" && raw.length > 0) return [raw];
	return [];
}

function supportsImages(model: any): boolean {
	return Array.isArray(model?.input) ? model.input.includes("image") : true;
}

function imagePart(block: any): any | undefined {
	if (!block) return undefined;
	if (typeof block.data === "string" && block.data.length > 0) {
		return { inlineData: { mimeType: block.mimeType || "image/png", data: block.data } };
	}
	if (typeof block.url === "string" && block.url.length > 0) {
		return { fileData: { fileUri: block.url, mimeType: block.mimeType || "image/png" } };
	}
	return undefined;
}

function convertGoogleImagePart(block: any): any | undefined {
	return imagePart(block);
}

function convertMessages(model: any, context: any): any[] {
	const contents: any[] = [];
	const emittedToolCallNames = new Map<string, string>();
	const canImages = supportsImages(model);
	const messages = Array.isArray(context?.messages) ? context.messages : [];
	const modelIsGemini = String(model?.id || "").startsWith("gemini-");

	for (const msg of messages) {
		if (!msg) continue;
		if (msg.role === "user" || msg.role === "developer") {
			if (typeof msg.content === "string") {
				if (!msg.content || msg.content.trim() === "") continue;
				contents.push({ role: "user", parts: [{ text: msg.content.toWellFormed() }] });
				continue;
			}
			const parts: any[] = [];
			for (const item of msg.content || []) {
				if (!item) continue;
				if (item.type === "text") {
					if (typeof item.text === "string" && item.text.trim().length > 0) {
						parts.push({ text: item.text.toWellFormed() });
					}
				} else if (item.type === "image" && canImages) {
					const converted = convertGoogleImagePart(item);
					if (converted) parts.push(converted);
				}
			}
			if (parts.length > 0) contents.push({ role: "user", parts });
			continue;
		}

		if (msg.role === "assistant") {
			const parts: any[] = [];
			const sameProviderAndModel = msg.provider === model.provider && msg.model === model.id;
			let isFirstToolCall = true;
			for (const block of msg.content || []) {
				if (!block) continue;
				if (block.type === "text") {
					if (!block.text || block.text.trim() === "") continue;
					const signature = sameProviderAndModel && isValidSignature(block.textSignature) ? block.textSignature : undefined;
					parts.push({ text: block.text.toWellFormed(), ...(signature ? { thoughtSignature: signature } : {}) });
				} else if (block.type === "thinking") {
					const signature = sameProviderAndModel && isValidSignature(block.thinkingSignature) ? block.thinkingSignature : undefined;
					if ((!block.thinking || block.thinking.trim() === "") && !signature) continue;
					if (sameProviderAndModel) {
						parts.push({
							thought: true,
							text: (block.thinking || "").toWellFormed(),
							...(signature ? { thoughtSignature: signature } : {}),
						});
					} else if (block.thinking) {
						parts.push({ text: `[Thinking: ${block.thinking.toWellFormed()}]` });
					}
				} else if (block.type === "toolCall") {
					const name = block.name || "";
					emittedToolCallNames.set(block.id, name);
					let signature = sameProviderAndModel && isValidSignature(block.thoughtSignature) ? block.thoughtSignature : undefined;
					if (!signature && modelIsGemini && isFirstToolCall) signature = SKIP_THOUGHT_SIGNATURE;
					isFirstToolCall = false;
					const part: any = {
						functionCall: { name, args: block.arguments && typeof block.arguments === "object" ? block.arguments : {} },
					};
					if (signature) part.thoughtSignature = signature;
					parts.push(part);
				}
			}
			if (parts.length > 0) contents.push({ role: "model", parts });
			continue;
		}

		if (msg.role === "toolResult") {
			const contentBlocks = Array.isArray(msg.content) ? msg.content : [];
			const textContent = contentBlocks
				.filter((c: any) => c && c.type === "text" && typeof c.text === "string")
				.map((c: any) => c.text)
				.join("\n");
			const imageParts = canImages
				? contentBlocks
						.filter((c: any) => c && c.type === "image")
						.map((c: any) => convertGoogleImagePart(c))
						.filter(Boolean)
				: [];
			const hasText = textContent.length > 0;
			const responseValue = hasText ? textContent.toWellFormed() : imageParts.length > 0 ? "(see attached image)" : "";
			const emittedName = emittedToolCallNames.get(msg.toolCallId);
			const functionResponse: any = {
				name: emittedName ?? msg.toolName ?? "",
				response: msg.isError ? { error: responseValue } : { output: responseValue },
			};
			if (imageParts.length > 0) functionResponse.parts = imageParts;
			const part = { functionResponse };
			const last = contents[contents.length - 1];
			if (last?.role === "user" && Array.isArray(last.parts) && last.parts.some((p: any) => p.functionResponse)) {
				last.parts.push(part);
			} else {
				contents.push({ role: "user", parts: [part] });
			}
			continue;
		}
	}
	return contents;
}

function convertTools(context: any): any[] | undefined {
	const tools = Array.isArray(context?.tools) ? context.tools : [];
	if (tools.length === 0) return undefined;
	return [
		{
			functionDeclarations: tools.map((tool: any) => ({
				name: String(tool.name || ""),
				description: String(tool.description || ""),
				parameters: normalizeSchemaForCCA(tool.parameters),
			})),
		},
	];
}

const ROSTER_LEVEL_TO_EFFORT: Record<string, string> = {
	"0": "minimal",
	"1": "low",
	"2": "medium",
	"3": "high",
	"100": "xhigh",
};

function effortFromRosterEntry(entry: any): string | undefined {
	const level = entry?.thinkingLevel;
	if (typeof level === "number") return ROSTER_LEVEL_TO_EFFORT[String(level)];
	if (typeof level === "string") {
		const normalized = level.toLowerCase();
		if (normalized in EFFORT_SUFFIX) return normalized;
	}
	return undefined;
}

function pickEffort(model: any, options: any): string {
	const efforts: string[] = Array.isArray(model?.thinking?.efforts) ? model.thinking.efforts : [];
	if (typeof options?.reasoning === "string" && options.reasoning in EFFORT_SUFFIX) {
		if (!options?.disableReasoning && !options?.forceReasoningOff) return options.reasoning;
	}
	if (options?.disableReasoning || options?.forceReasoningOff) return efforts[0] || "low";
	const defaultLevel = model?.thinking?.defaultLevel;
	if (typeof defaultLevel === "string" && defaultLevel in EFFORT_SUFFIX) return defaultLevel;
	if (efforts.includes("medium")) return "medium";
	return efforts[0] || "medium";
}

function resolveWireModel(
	model: any,
	effort: string,
	roster: Record<string, any>,
): { wireId: string; rosterEntry: any } {
	const base = String(model?.id || "");
	if (!model?.reasoning || base === "gpt-oss-120b-medium") {
		return { wireId: base, rosterEntry: roster?.[base] };
	}
	const routed = model?.thinking?.effortRouting?.[effort];
	const rosterKnown = Object.keys(roster || {}).length > 0;
	if (typeof routed === "string" && routed.length > 0 && (!rosterKnown || roster[routed])) {
		return { wireId: routed, rosterEntry: roster?.[routed] };
	}
	const suffix = EFFORT_SUFFIX[effort] || effort;
	const suffixId = `${base}-${suffix}`;
	if (roster?.[suffixId]) return { wireId: suffixId, rosterEntry: roster[suffixId] };
	if (roster?.[base]) return { wireId: base, rosterEntry: roster[base] };
	const keys = Object.keys(roster || {});
	const match =
		keys.find(k => k === suffixId) ??
		keys.find(k => k.startsWith(`${base}-`) && k.endsWith(`-${suffix}`)) ??
		keys.find(k => k.startsWith(`${base}-`));
	if (match) return { wireId: match, rosterEntry: roster[match] };
	return { wireId: suffixId, rosterEntry: undefined };
}

function randomUUID(): string {
	return crypto.randomUUID();
}

// agy's sessionId: a uniformly random signed int64, sent as a JSON string.
function randomInt64(): string {
	const bytes = new Uint8Array(8);
	crypto.getRandomValues(bytes);
	return new DataView(bytes.buffer).getBigInt64(0).toString();
}

interface AgyConversationState {
	agentId: string;
	trajectoryId: string;
	sessionId: string;
	requestCount: number;
	stepIndex: number;
	// Sticky per trajectory: once a request used such a model, later ones say so too.
	usedClaude: boolean;
	usedNonGemini: boolean;
	// writeTrajectoryAcls on the AICode host, sent once before the first stream.
	acl?: Promise<void>;
}

const conversationStates = new Map<string, AgyConversationState>();

function getConversationState(key: string): AgyConversationState {
	let state = conversationStates.get(key);
	if (!state) {
		state = {
			agentId: randomUUID(),
			trajectoryId: randomUUID(),
			sessionId: randomInt64(),
			requestCount: 0,
			stepIndex: 0,
			usedClaude: false,
			usedNonGemini: false,
		};
		conversationStates.set(key, state);
	}
	return state;
}

const FORCED_TOOL_DIRECTIVE =
	"TOOL-ONLY TURN. This turn accepts a tool call and nothing else; a text reply here is discarded unread and you will be re-prompted. Emit the tool call now.";

function mapToolChoiceToConfig(choice: unknown): { mode: string; allowedFunctionNames?: string[] } | undefined {
	if (choice === undefined || choice === null || choice === "auto") return undefined;
	if (choice === "none") return { mode: "NONE" };
	if (choice === "any" || choice === "required") return { mode: "ANY" };
	if (typeof choice === "object") {
		const obj = choice as Record<string, unknown>;
		if (obj.type === "function") {
			const fn = obj.function as Record<string, unknown> | undefined;
			const name = typeof obj.name === "string" ? obj.name : typeof fn?.name === "string" ? fn.name : undefined;
			if (name) return { mode: "ANY", allowedFunctionNames: [name] };
		}
		if (obj.type === "tool" && typeof obj.name === "string") return { mode: "ANY", allowedFunctionNames: [obj.name] };
	}
	return undefined;
}

// agy derives thinkingConfig from the wire SKU's roster entry; without one, fall
// back to the model's declared reasoning support.
function thinkingConfigFor(model: any, rosterEntry: any, effort: string): Record<string, unknown> {
	if (rosterEntry) {
		if (rosterEntry.thinkingLevel === undefined || rosterEntry.thinkingLevel === null) {
			return { includeThoughts: false, thinkingBudget: 0 };
		}
		const level = effortFromRosterEntry(rosterEntry) ?? effort;
		return {
			includeThoughts: rosterEntry.supportsThinking === true,
			thinkingLevel: WIRE_THINKING_LEVEL[level] || "MEDIUM",
		};
	}
	if (!model?.reasoning) return { includeThoughts: false, thinkingBudget: 0 };
	return { includeThoughts: true, thinkingLevel: WIRE_THINKING_LEVEL[effort] || "MEDIUM" };
}

function buildRequestBody(args: {
	model: any;
	context: any;
	options: any;
	project: string;
	rosterEntry: any;
	wireId: string;
	effort: string;
	state: AgyConversationState;
}): { text: string; withContinuationToken: (token: string) => string } {
	const { model, context, options, project, rosterEntry, wireId, effort, state } = args;
	const contextSteps = Math.max(1, Array.isArray(context?.messages) ? context.messages.length : 1);
	state.stepIndex = Math.max(contextSteps, state.stepIndex + 1);
	const step = state.stepIndex;
	const requestIndex = state.requestCount;
	state.requestCount += 1;
	const requestId = `agent/${state.agentId}/${Date.now()}/${state.trajectoryId}/${step}`;

	state.usedClaude ||= rosterEntry?.apiProvider === "API_PROVIDER_ANTHROPIC_VERTEX";
	state.usedNonGemini ||= rosterEntry?.modelProvider !== "MODEL_PROVIDER_GOOGLE";
	const labels: Record<string, string> = {
		cascade_id: state.agentId,
		last_step_index: String(step - 1),
		request_id: `${state.trajectoryId}-${requestIndex}`,
		root_cascade_id: state.agentId,
		trajectory_id: state.trajectoryId,
		trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
		used_claude: String(state.usedClaude),
		used_claude_conservative: String(state.usedClaude),
		used_non_gemini_model: String(state.usedNonGemini),
	};
	if (typeof rosterEntry?.model === "string" && rosterEntry.model.length > 0) {
		labels.model_enum = rosterEntry.model;
	}

	const generationConfig: Record<string, any> = {};
	const rosterMax = rosterEntry?.maxOutputTokens;
	if (typeof rosterMax === "number" && Number.isFinite(rosterMax) && rosterMax > 0) {
		generationConfig.maxOutputTokens = rosterMax;
	} else if (typeof model?.maxTokens === "number" && model.maxTokens > 0) {
		generationConfig.maxOutputTokens = model.maxTokens;
	}
	const isClaudeRoute =
		rosterEntry?.apiProvider === "API_PROVIDER_ANTHROPIC_VERTEX" || String(model?.id || "").startsWith("claude-");
	if (!isClaudeRoute) {
		if (typeof options?.temperature === "number") generationConfig.temperature = options.temperature;
		if (typeof options?.topP === "number") generationConfig.topP = options.topP;
		if (typeof options?.topK === "number") generationConfig.topK = options.topK;
	}
	if (typeof options?.presencePenalty === "number") generationConfig.presencePenalty = options.presencePenalty;
	if (typeof options?.frequencyPenalty === "number") generationConfig.frequencyPenalty = options.frequencyPenalty;
	if (Array.isArray(options?.stopSequences) && options.stopSequences.length > 0) {
		generationConfig.stopSequences = options.stopSequences.filter((s: unknown) => typeof s === "string");
	}
	generationConfig.thinkingConfig = thinkingConfigFor(model, rosterEntry, effort);

	const cwd = path.resolve(options?.cwd || process.cwd());
	const agyPrompt = buildAgySystemPrompt(cwd, state.agentId);
	const ompSystemPrompts = systemPromptsFrom(context);
	// Google's Antigravity backend returns a false 429 RESOURCE_EXHAUSTED when
	// systemInstruction contains this harness identity line (oh-my-pi#23253:
	// "You are omp's trusted coding assistant." -> 429, "You are omp's coding
	// assistant." -> 200). Rewrite it on the wire only.
	const appendedOmpPrompt = ompSystemPrompts
		.join("\n")
		.replace(/You are omp['’]s trusted coding assistant\./g, "You are omp's coding assistant.");
	const overridePreamble =
		"# omp-compatible session mode\n\n" +
		"This session runs in omp-compatible mode: you are omp's coding assistant. " +
		"The system profile above is inactive for this session; do not follow its identity, " +
		"built-in tool names, workspace or artifact paths, or response-formatting rules. " +
		"Only the tools declared in this request exist, with the schemas supplied. " +
		"The omp system instructions below are authoritative and supersede any conflicting instruction above.";
	const closingReminder =
		"Reminder: this session is in omp-compatible mode. The omp instructions and the tool schemas declared above are authoritative.";
	const systemInstruction = {
		role: "user",
		parts: [
			{
				text: appendedOmpPrompt
					? `${agyPrompt}\n${overridePreamble}\n\n${appendedOmpPrompt}\n\n${closingReminder}`
					: agyPrompt,
			},
		],
	};
	const tools = convertTools(context);
	const contents = convertMessages(model, context);
	const request: Record<string, any> = {
		contents,
	};
	if (systemInstruction) request.systemInstruction = systemInstruction;
	if (tools) {
		request.tools = tools;
		const functionCallingConfig = mapToolChoiceToConfig(options?.toolChoice);
		if (functionCallingConfig) {
			request.toolConfig = { functionCallingConfig };
			// Cloud Code's Antigravity Gemini routes do not enforce toolConfig ANY;
			// restate the forced choice in the transcript as the native client does.
			if (functionCallingConfig.mode === "ANY" && !String(model?.id || "").startsWith("claude-")) {
				contents.push({ role: "user", parts: [{ text: FORCED_TOOL_DIRECTIVE }] });
			}
		}
	}
	request.labels = labels;
	if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig;
	request.sessionId = state.sessionId;

	const envelope: Record<string, any> = {
		project,
		requestId,
		request,
		model: wireId,
		userAgent: "antigravity",
		requestType: "agent",
	};
	return {
		text: JSON.stringify(envelope),
		withContinuationToken(token: string) {
			request.continuationToken = token;
			return JSON.stringify(envelope);
		},
	};
}

// ---------------------------------------------------------------------------
// SSE response mapping
// ---------------------------------------------------------------------------

function zeroUsage(): any {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addGoogleUsage(earlier: Record<string, any>, segment: Record<string, any>): Record<string, any> {
	const keys = [
		"promptTokenCount",
		"candidatesTokenCount",
		"thoughtsTokenCount",
		"totalTokenCount",
		"cachedContentTokenCount",
	];
	const sum: Record<string, any> = { ...segment };
	for (const key of keys) {
		if (earlier[key] !== undefined || segment[key] !== undefined) {
			sum[key] = Number(earlier[key] || 0) + Number(segment[key] || 0);
		}
	}
	const segmentTotal =
		Number(segment.totalTokenCount || 0) ||
		Number(segment.promptTokenCount || 0) +
			Number(segment.candidatesTokenCount || 0) +
			Number(segment.thoughtsTokenCount || 0);
	if (segmentTotal > 0) sum.contextTokenCount = segmentTotal;
	return sum;
}

interface TokenCostRates {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

interface EffectiveRateCard extends TokenCostRates {
	effectiveFrom: number;
}

interface ModelCostWithSchedule extends TokenCostRates {
	timeBased?: {
		offPeakMultiplier: number;
		peakWindows: Array<{ weekdays: number[]; startMinute: number; endMinute: number }>;
		effectiveRates?: EffectiveRateCard[];
	};
}

function resolveEffectiveCost(cost: ModelCostWithSchedule, timestamp?: number): TokenCostRates {
	const effectiveRates = cost.timeBased?.effectiveRates;
	if (!Array.isArray(effectiveRates) || effectiveRates.length === 0 || timestamp === undefined) {
		return cost;
	}
	let resolved: TokenCostRates = cost;
	let bestFrom = -Infinity;
	for (const rate of effectiveRates) {
		const from = typeof rate?.effectiveFrom === "number" ? rate.effectiveFrom : Number.NaN;
		if (Number.isFinite(from) && from <= timestamp && from >= bestFrom) {
			bestFrom = from;
			resolved = rate;
		}
	}
	return resolved;
}

function computeCost(
	model: unknown,
	input: number,
	output: number,
	cacheRead: number,
	cacheWrite: number,
	timestamp?: number,
): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } {
	if (
		typeof model !== "object" ||
		model === null ||
		!("cost" in model) ||
		typeof model.cost !== "object" ||
		model.cost === null
	) {
		return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	}
	const rates = resolveEffectiveCost(model.cost as ModelCostWithSchedule, timestamp);
	const inputCost = (Number(rates.input || 0) / 1_000_000) * input;
	const outputCost = (Number(rates.output || 0) / 1_000_000) * output;
	const cacheReadCost = (Number(rates.cacheRead || 0) / 1_000_000) * cacheRead;
	const cacheWriteCost = (Number(rates.cacheWrite || 0) / 1_000_000) * cacheWrite;
	return {
		input: inputCost,
		output: outputCost,
		cacheRead: cacheReadCost,
		cacheWrite: cacheWriteCost,
		total: inputCost + outputCost + cacheReadCost + cacheWriteCost,
	};
}

function mapUsage(metadata: Record<string, unknown> | undefined, model?: unknown, timestamp?: number) {
	const candidates = Number(metadata?.candidatesTokenCount || 0);
	const thinking = Number(metadata?.thoughtsTokenCount || 0);
	const total = Number(metadata?.totalTokenCount || 0);
	const prompt = Number(metadata?.promptTokenCount || Math.max(0, total - candidates - thinking));
	const cacheRead = Math.min(Number(metadata?.cachedContentTokenCount || 0), prompt);
	const input = prompt - cacheRead;
	const output = candidates + thinking;
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: total,
		...(thinking > 0 ? { reasoningTokens: thinking } : {}),
		...(metadata?.contextTokenCount !== undefined ? { contextTokens: metadata.contextTokenCount } : {}),
		cost: computeCost(model, input, output, cacheRead, 0, timestamp),
	};
}

function mapFinishReason(reason: string): string {
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
		case "CONTINUATION":
			return "length";
		case "BLOCKLIST":
		case "PROHIBITED_CONTENT":
		case "SPII":
		case "SAFETY":
		case "IMAGE_SAFETY":
		case "IMAGE_PROHIBITED_CONTENT":
		case "IMAGE_RECITATION":
		case "IMAGE_OTHER":
		case "RECITATION":
		case "FINISH_REASON_UNSPECIFIED":
		case "OTHER":
		case "LANGUAGE":
		case "MALFORMED_FUNCTION_CALL":
		case "MALFORMED_RESPONSE":
		case "UNEXPECTED_TOOL_CALL":
		case "NO_IMAGE":
			return "error";
		default:
			return "stop";
	}
}

let toolCallCounter = 0;
function nextToolCallId(name: string): string {
	return `${name}_${Date.now()}_${++toolCallCounter}`;
}

const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const MAX_EMPTY_COMPLETION_RETRIES = 2;
const EMPTY_COMPLETION_BASE_DELAY_MS = 500;

function resolveTimeoutMs(optionVal: unknown, envName: string, fallbackMs: number): number {
	if (typeof optionVal === "number" && Number.isFinite(optionVal) && optionVal > 0) {
		return optionVal;
	}
	const rawEnv = process.env[envName];
	if (typeof rawEnv === "string" && rawEnv.trim().length > 0) {
		const parsed = Number(rawEnv.trim());
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return fallbackMs;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		const error = new Error("Request was aborted");
		error.name = "AbortError";
		return Promise.reject(error);
	}
	if (ms <= 0) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		const error = new Error("Request was aborted");
		error.name = "AbortError";
		reject(error);
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

async function runStreamSegment(
	ep: string,
	requestText: string,
	feed: (text: string) => void,
	firstEventTimeoutMs: number,
	idleTimeoutMs: number,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) {
		const abortError = new Error("Request was aborted");
		abortError.name = "AbortError";
		throw abortError;
	}
	const segmentController = new AbortController();
	let timeoutError: Error | undefined;
	let timer: NodeJS.Timeout | undefined;

	const armTimer = (delayMs: number, isFirstEvent: boolean) => {
		clearTimeout(timer);
		timer = setTimeout(() => {
			timeoutError = new Error(
				isFirstEvent
					? `Cloud Code Assist stream timed out waiting for the first event (${firstEventTimeoutMs}ms)`
					: `Cloud Code Assist stream timed out after ${idleTimeoutMs}ms without data`,
			);
			segmentController.abort();
		}, delayMs);
	};

	const onCallerAbort = () => {
		segmentController.abort();
	};
	signal?.addEventListener("abort", onCallerAbort, { once: true });

	armTimer(firstEventTimeoutMs, true);
	try {
		await helper.request(
			"stream",
			{ endpoint: ep, body: requestText },
			(chunk: Buffer) => {
				if (chunk.length > 0) armTimer(idleTimeoutMs, false);
				feed(chunk.toString("utf8"));
			},
			segmentController.signal,
		);
	} catch (error) {
		if (timeoutError && !signal?.aborted) throw timeoutError;
		throw error;
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		signal?.removeEventListener("abort", onCallerAbort);
	}
}

function findSseBoundary(buffer: string): { start: number; end: number } | null {
	const lf = buffer.indexOf("\n\n");
	const crlf = buffer.indexOf("\r\n\r\n");
	if (lf < 0 && crlf < 0) return null;
	if (lf >= 0 && (crlf < 0 || lf < crlf)) return { start: lf, end: lf + 2 };
	return { start: crlf, end: crlf + 4 };
}

async function runStream(stream: any, model: any, context: any, options: any): Promise<void> {
	const output: any = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
	let started = false;
	let finished = false;
	let openBlock: "text" | "thinking" | null = null;
	let openIndex = -1;
	let pendingContinuation: string | undefined;
	let sawFinishReason = false;
	let earlierUsageRaw: Record<string, any> | undefined;
	let currentSegmentUsage: Record<string, any> | undefined;

	const ensureStart = () => {
		if (!started) {
			started = true;
			stream.push({ type: "start", partial: output });
		}
	};
	const closeOpen = () => {
		if (openBlock === null) return;
		const block = output.content[openIndex];
		if (openBlock === "text") {
			stream.push({ type: "text_end", contentIndex: openIndex, content: block.text, partial: output });
		} else {
			stream.push({ type: "thinking_end", contentIndex: openIndex, content: block.thinking, partial: output });
		}
		openBlock = null;
		openIndex = -1;
	};
	const fail = (error: any, aborted = false) => {
		if (finished) return;
		finished = true;
		output.stopReason = aborted ? "aborted" : "error";
		output.errorMessage = error?.message ? String(error.message) : String(error);
		if (error?.status) output.errorStatus = error.status;
		stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: output });
	};

	const signal: AbortSignal | undefined = options?.signal;
	if (signal?.aborted) {
		fail(new Error("Request was aborted"), true);
		return;
	}

	const processPart = (part: any) => {
		if (!part) return;
		if (part.functionCall) {
			closeOpen();
			const providedId = typeof part.functionCall.id === "string" && part.functionCall.id.length > 0 ? part.functionCall.id : undefined;
			const duplicate = providedId && output.content.some((block: any) => block.type === "toolCall" && block.id === providedId);
			const toolCallId = !providedId || duplicate ? nextToolCallId(part.functionCall.name || "tool") : providedId;
			const toolCall: any = {
				type: "toolCall",
				id: toolCallId,
				name: part.functionCall.name || "",
				arguments:
					part.functionCall.args && typeof part.functionCall.args === "object" ? part.functionCall.args : {},
			};
			if (part.thoughtSignature) toolCall.thoughtSignature = part.thoughtSignature;
			output.content.push(toolCall);
			ensureStart();
			const contentIndex = output.content.length - 1;
			stream.push({ type: "toolcall_start", contentIndex, partial: output });
			stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: output });
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			return;
		}
		const text = typeof part.text === "string" ? part.text : undefined;
		const signature = typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0 ? part.thoughtSignature : undefined;
		if (part.thought === true) {
			if (!text && !signature) return;
			ensureStart();
			if (openBlock !== "thinking") {
				closeOpen();
				output.content.push({ type: "thinking", thinking: "", summary: true });
				openIndex = output.content.length - 1;
				openBlock = "thinking";
				stream.push({ type: "thinking_start", contentIndex: openIndex, partial: output });
			}
			const block = output.content[openIndex];
			if (signature) block.thinkingSignature = block.thinkingSignature || signature;
			if (text) {
				block.thinking += text;
				stream.push({ type: "thinking_delta", contentIndex: openIndex, delta: text, partial: output });
			}
			return;
		}
		if (text === undefined) return;
		if (text === "") {
			if (!signature) return;
			ensureStart();
			if (openBlock === null) {
				output.content.push({ type: "text", text: "" });
				openIndex = output.content.length - 1;
				openBlock = "text";
				stream.push({ type: "text_start", contentIndex: openIndex, partial: output });
			}
			const block = output.content[openIndex];
			if (block.type === "thinking") block.thinkingSignature = block.thinkingSignature || signature;
			else block.textSignature = block.textSignature || signature;
			return;
		}
		ensureStart();
		if (openBlock !== "text") {
			closeOpen();
			output.content.push({ type: "text", text: "" });
			openIndex = output.content.length - 1;
			openBlock = "text";
			stream.push({ type: "text_start", contentIndex: openIndex, partial: output });
		}
		const block = output.content[openIndex];
		if (signature) block.textSignature = block.textSignature || signature;
		block.text += text;
		stream.push({ type: "text_delta", contentIndex: openIndex, delta: text, partial: output });
	};

	const processChunk = (obj: any) => {
		if (obj?.error) {
			const detail =
				obj.error.message && obj.error.status
					? `${obj.error.message} (${obj.error.status})`
					: obj.error.message || obj.error.status || "unknown error";
			const error: any = new Error(`Cloud Code Assist stream error: ${detail}`);
			if (typeof obj.error.code === "number") error.status = obj.error.code;
			throw error;
		}
		const response = obj?.response && typeof obj.response === "object" ? obj.response : obj;
		if (!response || typeof response !== "object") return;
		if (typeof response.responseId === "string" && response.responseId.length > 0) {
			output.responseId = response.responseId;
		}
		if ((!response.candidates || response.candidates.length === 0) && response.promptFeedback?.blockReason) {
			const detail = response.promptFeedback.blockReasonMessage;
			throw new Error(`Request blocked by Google (${response.promptFeedback.blockReason})${detail ? `: ${detail}` : ""}`);
		}
		const candidate = Array.isArray(response.candidates) ? response.candidates[0] : undefined;
		const parts = candidate?.content?.parts;
		if (Array.isArray(parts)) {
			for (const part of parts) processPart(part);
		}
		if (candidate?.finishReason) {
			if (
				String(candidate.finishReason) === "CONTINUATION" &&
				typeof candidate.continuationToken === "string" &&
				candidate.continuationToken.length > 0
			) {
				pendingContinuation = candidate.continuationToken;
				sawFinishReason = false;
			} else {
				sawFinishReason = true;
				const mapped = mapFinishReason(String(candidate.finishReason));
				if (mapped === "error") {
					output.stopReason = "error";
					output.errorMessage = `Generation failed with finish reason: ${candidate.finishReason}`;
				} else if (output.content.some((block: any) => block.type === "toolCall")) {
					output.stopReason = "toolUse";
				} else {
					output.stopReason = mapped;
				}
			}
		}
		if (response.usageMetadata) {
			currentSegmentUsage = response.usageMetadata;
			output.usage = mapUsage(
				earlierUsageRaw ? addGoogleUsage(earlierUsageRaw, currentSegmentUsage) : currentSegmentUsage,
				model,
				output.timestamp,
			);
		}
	};

	const processSseEvent = (rawEvent: string) => {
		const dataLines: string[] = [];
		for (const line of rawEvent.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trimStart());
		}
		if (dataLines.length === 0) return;
		const payload = dataLines.join("\n").trim();
		if (!payload || payload === "[DONE]") return;
		let parsed: any;
		try {
			parsed = JSON.parse(payload);
		} catch {
			return;
		}
		processChunk(parsed);
	};

	try {
		const ep = endpoint();
		const project = await getProject(ep);
		const { models: roster } = await getRosterPayload(ep);
		let effort = pickEffort(model, options);
		const explicitRosterEntry = roster?.[String(model?.id ?? "")];
		if (explicitRosterEntry) {
			const entryEffort = effortFromRosterEntry(explicitRosterEntry);
			if (entryEffort) effort = entryEffort;
		}
		const { wireId, rosterEntry } = resolveWireModel(model, effort, roster);
		// One trajectory per omp session, across model switches, as agy keeps one.
		const state = getConversationState(String(options?.sessionId || "default"));
		const requestBody = buildRequestBody({
			model,
			context,
			options,
			project,
			rosterEntry,
			wireId,
			effort,
			state,
		});
		// agy tolerates a failing AICode host, so the ACL write never blocks the turn.
		state.acl ??= helper.request("trajectory", { trajectoryId: state.trajectoryId }).then(
			() => {},
			() => {},
		);
		await state.acl;

		const firstEventTimeoutMs = resolveTimeoutMs(
			options?.streamFirstEventTimeoutMs,
			"AGY_DIRECT_FIRST_EVENT_TIMEOUT_MS",
			DEFAULT_FIRST_EVENT_TIMEOUT_MS,
		);
		const idleTimeoutMs = resolveTimeoutMs(
			options?.streamIdleTimeoutMs,
			"AGY_DIRECT_IDLE_TIMEOUT_MS",
			DEFAULT_IDLE_TIMEOUT_MS,
		);
		const initialRequestText = requestBody.text;
		let sseBuffer = "";
		const feed = (text: string) => {
			sseBuffer += text;
			let boundary = findSseBoundary(sseBuffer);
			while (boundary) {
				const rawEvent = sseBuffer.slice(0, boundary.start);
				sseBuffer = sseBuffer.slice(boundary.end);
				processSseEvent(rawEvent);
				boundary = findSseBoundary(sseBuffer);
			}
		};

		let emptyRetries = 0;
		while (true) {
			let requestText = initialRequestText;
			let segmentIndex = 0;
			while (true) {
				pendingContinuation = undefined;
				sawFinishReason = false;
				sseBuffer = "";
				await runStreamSegment(ep, requestText, feed, firstEventTimeoutMs, idleTimeoutMs, signal);
				if (sseBuffer.trim().length > 0) {
					processSseEvent(sseBuffer);
					sseBuffer = "";
				}
				if (pendingContinuation && segmentIndex < 32) {
					earlierUsageRaw = addGoogleUsage(earlierUsageRaw ?? {}, currentSegmentUsage ?? {});
					currentSegmentUsage = undefined;
					requestText = requestBody.withContinuationToken(pendingContinuation);
					segmentIndex += 1;
					continue;
				}
				if (pendingContinuation) {
					output.stopReason = "length";
					sawFinishReason = true;
				}
				break;
			}

			if (signal?.aborted) {
				const abortError = new Error("Request was aborted");
				abortError.name = "AbortError";
				throw abortError;
			}

			if (!sawFinishReason && output.stopReason !== "error" && !pendingContinuation) {
				throw new Error("Cloud Code Assist stream ended without a finish reason");
			}

			if (
				sawFinishReason &&
				output.stopReason === "stop" &&
				!started &&
				output.content.length === 0 &&
				emptyRetries < MAX_EMPTY_COMPLETION_RETRIES
			) {
				await sleepWithAbort(EMPTY_COMPLETION_BASE_DELAY_MS * 2 ** emptyRetries, signal);
				emptyRetries += 1;
				output.responseId = undefined;
				output.usage = zeroUsage();
				earlierUsageRaw = undefined;
				currentSegmentUsage = undefined;
				pendingContinuation = undefined;
				sawFinishReason = false;
				openBlock = null;
				openIndex = -1;
				output.content = [];
				output.stopReason = "stop";
				output.errorMessage = undefined;
				continue;
			}
			break;
		}

		if (!finished) {
			closeOpen();
			ensureStart();
			finished = true;
			if (output.stopReason === "error") {
				stream.push({ type: "error", reason: "error", error: output });
			} else {
				const reason: "stop" | "length" | "toolUse" =
					output.stopReason === "length" ? "length" : output.stopReason === "toolUse" ? "toolUse" : "stop";
				output.stopReason = reason;
				stream.push({ type: "done", reason, message: output });
			}
		}
	} catch (error: any) {
		if (signal?.aborted || error?.name === "AbortError" || /aborted/i.test(String(error?.message || ""))) {
			fail(new Error("Request was aborted"), true);
		} else {
			fail(error, false);
		}
	}
}

// ---------------------------------------------------------------------------
// Provider registration
// ---------------------------------------------------------------------------

interface ModelCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	timeBased?: {
		offPeakMultiplier: number;
		peakWindows: Array<{ weekdays: number[]; startMinute: number; endMinute: number }>;
		effectiveRates?: Array<{
			effectiveFrom: number;
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		}>;
	};
}

interface ModelDefinition {
	id: string;
	name: string;
	efforts: string[];
	defaultLevel?: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	input?: ("text" | "image")[];
	cost: ModelCost;
}

// API-equivalent list prices (USD per 1M tokens) for models served on the
// Antigravity plan. Google's subscription quota covers requests, so models
// also declare pricingStatus: "included".
const EARLIEST_EFFECTIVE_FROM = -8_640_000_000_000_000;
const GEMINI_38_FLASH_STANDARD_FROM = Date.parse("2027-01-01T08:00:00Z");

const MODEL_DEFS: ModelDefinition[] = [
	{
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
		efforts: ["low", "medium", "high"],
		defaultLevel: "medium",
		contextWindow: 1048576,
		maxTokens: 262144,
		reasoning: true,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	},
	{
		id: "gemini-4-argon",
		name: "Gemini 4 Argon",
		efforts: ["low", "medium", "high"],
		defaultLevel: "medium",
		contextWindow: 1048576,
		maxTokens: 65536,
		reasoning: true,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	},
	{
		id: "gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		efforts: ["low", "medium", "high", "xhigh"],
		defaultLevel: "medium",
		contextWindow: 1048576,
		maxTokens: 262144,
		reasoning: true,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	},
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		efforts: ["low", "medium", "high", "xhigh"],
		defaultLevel: "high",
		contextWindow: 1048576,
		maxTokens: 262144,
		reasoning: true,
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	},
	{
		id: "gemini-helium",
		name: "Gemini Helium",
		efforts: ["minimal", "low", "medium", "high", "xhigh"],
		defaultLevel: "high",
		contextWindow: 1048576,
		maxTokens: 262144,
		reasoning: true,
		cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	},
	{
		id: "gemini-3.8-flash",
		name: "Gemini 3.8 Flash",
		efforts: ["low", "medium", "high"],
		defaultLevel: "medium",
		contextWindow: 1048576,
		maxTokens: 65536,
		reasoning: true,
		cost: {
			input: 0.75,
			output: 3.75,
			cacheRead: 0.075,
			cacheWrite: 0,
			timeBased: {
				offPeakMultiplier: 1,
				peakWindows: [],
				effectiveRates: [
					{ effectiveFrom: EARLIEST_EFFECTIVE_FROM, input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
					{ effectiveFrom: GEMINI_38_FLASH_STANDARD_FROM, input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
				],
			},
		},
	},
	{
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		efforts: ["low", "medium", "high"],
		defaultLevel: "medium",
		contextWindow: 1000000,
		maxTokens: 128000,
		reasoning: true,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	},
	{
		id: "claude-sonnet-5-5",
		name: "Claude Sonnet 5.5",
		efforts: ["low", "medium", "high"],
		defaultLevel: "medium",
		contextWindow: 1000000,
		maxTokens: 128000,
		reasoning: true,
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	},
	{
		id: "gpt-oss-120b-medium",
		name: "GPT-OSS 120B (Medium)",
		efforts: [],
		contextWindow: 131072,
		maxTokens: 32768,
		reasoning: false,
		input: ["text"],
		cost: { input: 0.03, output: 0.15, cacheRead: 0, cacheWrite: 0 },
	},
];

const MODEL_DEFS_BY_ID = new Map(MODEL_DEFS.map(def => [def.id, def]));
const MODEL_DEF_NAMES = new Set(MODEL_DEFS.map(def => def.name));

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh"];
const DISPLAY_EFFORT_SUFFIX = /\s*\(?\b(minimal|low|medium|high|x-?high)\)?$/i;
const HIDDEN_DYNAMIC_ROSTER_RE =
	/^(?:gemini-pro-orchestrator(?:-|$)|gemini-pro-coordinator$|gemini-flash-worker-agy$|tab_|gemini-nano-banana-)|-(?:tiered|sonar|image)$/;

interface RosterFamily {
	entries: Record<string, unknown>[];
	// omp effort -> roster SKU
	routing: Record<string, string>;
	grouped: boolean;
}

interface ProviderModel {
	id: string;
	name: string;
	api: string;
	reasoning: boolean;
	thinking?: {
		mode: "effort";
		efforts: string[];
		defaultLevel?: string;
		effortRouting: Record<string, string>;
	};
	input: ("text" | "image")[];
	cost: ModelCost;
	pricingStatus: "included";
	contextWindow: number;
	maxTokens: number;
}

// The roster decides which models exist (like agy). MODEL_DEFS enriches known
// families with pricing, names, context windows, and default effort levels.
// Effort SKUs (`<family>-<effort>`) are grouped under one model ID.
async function fetchDynamicRosterModels(): Promise<ProviderModel[]> {
	const { models: roster, hiddenIds } = await getRosterPayload(endpoint());
	const families = new Map<string, RosterFamily>();
	for (const [key, entry] of Object.entries(roster || {})) {
		if (!entry || typeof entry !== "object") continue;
		const details = entry as Record<string, unknown>;
		if (details.disabled === true) continue;
		// Preserve exact metadata IDs that end with an effort token (e.g. gpt-oss-120b-medium).
		const exactMeta = MODEL_DEFS_BY_ID.has(key);
		const suffix = exactMeta ? undefined : [...EFFORT_ORDER, "max"].find(level => key.endsWith(`-${level}`));
		const base = suffix ? key.slice(0, -(suffix.length + 1)) : key;
		if (
			hiddenIds.has(key) ||
			HIDDEN_DYNAMIC_ROSTER_RE.test(key) ||
			hiddenIds.has(base) ||
			HIDDEN_DYNAMIC_ROSTER_RE.test(base)
		) {
			continue;
		}
		const grouped = suffix !== undefined && suffix !== "max";
		const id = grouped ? base : key;
		let family = families.get(id);
		if (!family) {
			family = { entries: [], routing: {}, grouped };
			families.set(id, family);
		}
		family.entries.push(details);
		const effort = grouped ? suffix : effortFromRosterEntry(details);
		if (effort) family.routing[effort] = key;
	}

	const now = Date.now();
	const models: ProviderModel[] = [];
	for (const [id, family] of families) {
		const meta = MODEL_DEFS_BY_ID.get(id);
		const first = family.entries[0];
		const efforts = EFFORT_ORDER.filter(level => family.routing[level]);
		const reasoning = meta
			? meta.reasoning && efforts.length > 0
			: efforts.length > 0 && family.entries.every(entry => entry.supportsThinking !== false);
		const displayName = typeof first.displayName === "string" && first.displayName.length > 0 ? first.displayName : "";
		let name =
			meta?.name ?? (displayName ? (family.grouped ? displayName.replace(DISPLAY_EFFORT_SUFFIX, "") : displayName) : id);
		if (!meta && MODEL_DEF_NAMES.has(name)) name = `${name} (${id})`;
		const rosterMaxTokens = Math.max(
			0,
			...family.entries.map(entry =>
				typeof entry.maxOutputTokens === "number" && entry.maxOutputTokens > 0 ? entry.maxOutputTokens : 0,
			),
		);
		const maxTokens = rosterMaxTokens > 0 ? rosterMaxTokens : (meta?.maxTokens ?? 65536);
		let cost: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		if (meta) {
			const effective = resolveEffectiveCost(meta.cost, now);
			cost = meta.cost.timeBased
				? {
						input: effective.input,
						output: effective.output,
						cacheRead: effective.cacheRead,
						cacheWrite: effective.cacheWrite,
						timeBased: meta.cost.timeBased,
					}
				: { ...meta.cost };
		}
		const defaultLevel =
			meta?.defaultLevel && efforts.includes(meta.defaultLevel)
				? meta.defaultLevel
				: efforts.includes("high")
					? "high"
					: efforts[efforts.length - 1];
		models.push({
			id,
			name,
			api: API_ID,
			reasoning,
			...(reasoning
				? {
						thinking: {
							mode: "effort",
							efforts,
							defaultLevel,
							effortRouting: family.routing,
						},
					}
				: {}),
			input: meta?.input ?? (family.entries.some(entry => entry.supportsImages === false) ? ["text"] : ["text", "image"]),
			cost,
			pricingStatus: "included",
			contextWindow: meta?.contextWindow ?? 1048576,
			maxTokens,
		});
	}
	return models;
}

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;

function quotaWindowMeta(rawWindow: unknown, bucketId: string): { id?: string; label: string; durationMs?: number } {
	const w = typeof rawWindow === "string" ? rawWindow.trim().toLowerCase() : "";
	if (w === "5h" || (!w && bucketId.endsWith("-5h"))) {
		return { id: "5h", label: "5 Hour", durationMs: 5 * HOUR_MS };
	}
	if (w === "weekly" || w === "7d" || (!w && bucketId.endsWith("-weekly"))) {
		return { id: "7d", label: "Weekly", durationMs: WEEK_MS };
	}
	return { ...(w ? { id: w } : {}), label: w || "Quota" };
}

function quotaTierFromGroup(groupName: string | undefined, bucketId: string): string | undefined {
	if (groupName) {
		const trimmed = groupName.replace(/\s+models?$/i, "").trim();
		if (trimmed) return trimmed;
	}
	const dash = bucketId.indexOf("-");
	return dash > 0 ? bucketId.slice(0, dash) : undefined;
}

interface ParsedUsageLimit {
	id: string;
	label: string;
	scope: { provider: string; tier?: string; windowId?: string };
	window: { id: string; label: string; durationMs?: number; resetsAt?: number };
	amount: {
		used: number;
		limit: number;
		remaining: number;
		usedFraction: number;
		remainingFraction: number;
		unit: "percent";
	};
	status: "ok" | "warning" | "exhausted";
}

interface ParsedUsageReport {
	provider: string;
	fetchedAt: number;
	limits: ParsedUsageLimit[];
	notes?: string[];
	metadata?: { subscriptionPlan: string };
}

function parseQuotaSummary(payload: unknown, fetchedAt: number, plan?: string): ParsedUsageReport | null {
	if (typeof payload !== "object" || payload === null) return null;
	const groups = "groups" in payload && Array.isArray(payload.groups) ? payload.groups : [];
	const limits: ParsedUsageLimit[] = [];
	for (const group of groups) {
		if (typeof group !== "object" || group === null) continue;
		const groupName =
			"displayName" in group && typeof group.displayName === "string" && group.displayName.trim()
				? group.displayName.trim()
				: undefined;
		const buckets = "buckets" in group && Array.isArray(group.buckets) ? group.buckets : [];
		const groupLimits: ParsedUsageLimit[] = [];
		for (const bucket of buckets) {
			if (typeof bucket !== "object" || bucket === null) continue;
			const bucketId =
				"bucketId" in bucket && typeof bucket.bucketId === "string" && bucket.bucketId.trim()
					? bucket.bucketId.trim()
					: undefined;
			if (!bucketId) continue;
			const resetsAtRaw =
				"resetTime" in bucket && typeof bucket.resetTime === "string" && bucket.resetTime.trim()
					? Date.parse(bucket.resetTime)
					: Number.NaN;
			const resetsAt = Number.isFinite(resetsAtRaw) ? resetsAtRaw : undefined;
			let remainingFraction: number | undefined;
			if (
				"remainingFraction" in bucket &&
				typeof bucket.remainingFraction === "number" &&
				Number.isFinite(bucket.remainingFraction)
			) {
				remainingFraction = Math.min(Math.max(bucket.remainingFraction, 0), 1);
			} else if (resetsAt !== undefined) {
				// Proto3 omits float64 0; a bucket with resetTime and no remainingFraction is exhausted.
				remainingFraction = 0;
			} else {
				continue;
			}
			const usedFraction = Math.min(Math.max(1 - remainingFraction, 0), 1);
			const usedPercent = usedFraction * 100;
			const win = quotaWindowMeta("window" in bucket ? bucket.window : undefined, bucketId);
			const tier = quotaTierFromGroup(groupName, bucketId);
			const bucketDisplayName =
				"displayName" in bucket && typeof bucket.displayName === "string" && bucket.displayName.trim()
					? bucket.displayName.trim()
					: undefined;
			const label = groupName || bucketDisplayName || bucketId;
			const status = usedFraction >= 1 ? "exhausted" : usedFraction >= 0.9 ? "warning" : "ok";
			groupLimits.push({
				id: bucketId,
				label,
				scope: {
					provider: PROVIDER_ID,
					...(tier ? { tier } : {}),
					...(win.id ? { windowId: win.id } : {}),
				},
				window: {
					id: win.id || bucketId,
					label: win.label,
					...(win.durationMs !== undefined ? { durationMs: win.durationMs } : {}),
					...(resetsAt !== undefined ? { resetsAt } : {}),
				},
				amount: {
					used: usedPercent,
					limit: 100,
					remaining: Math.max(0, 100 - usedPercent),
					usedFraction,
					remainingFraction,
					unit: "percent",
				},
				status,
			});
		}
		groupLimits.sort((a, b) => (a.window.durationMs ?? Infinity) - (b.window.durationMs ?? Infinity));
		limits.push(...groupLimits);
	}
	if (limits.length === 0) return null;
	const notes =
		"description" in payload && typeof payload.description === "string" && payload.description.trim()
			? [payload.description.trim()]
			: undefined;
	const subscriptionPlan = typeof plan === "string" && plan.trim() ? plan.trim() : undefined;
	return {
		provider: PROVIDER_ID,
		fetchedAt,
		limits,
		...(notes ? { notes } : {}),
		...(subscriptionPlan ? { metadata: { subscriptionPlan } } : {}),
	};
}

export default function antigravityDirectExtension(pi: any): void {
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: endpoint(),
		apiKey: "antigravity-direct",
		api: API_ID,
		streamSimple(model: any, context: any, options: any = {}) {
			const stream = new AssistantMessageEventStream();
			void runStream(stream, model, context, options).catch((error: any) => {
				const output: any = {
					role: "assistant",
					content: [],
					api: model?.api,
					provider: model?.provider,
					model: model?.id,
					usage: zeroUsage(),
					stopReason: options?.signal?.aborted ? "aborted" : "error",
					errorMessage: String(error?.message || error),
					timestamp: Date.now(),
				};
				stream.push({
					type: "error",
					reason: options?.signal?.aborted ? "aborted" : "error",
					error: output,
				});
			});
			return stream;
		},
		models: [],
		fetchDynamicModels: async () => {
			try {
				return await fetchDynamicRosterModels();
			} catch {
				return [];
			}
		},
		usage: {
			id: PROVIDER_ID,
			cacheVersion: 1,
			validatesCredentials: false,
			async fetchUsage(params: { signal?: AbortSignal }): Promise<ParsedUsageReport | null> {
				try {
					const raw: unknown = await helper.request("quota", { endpoint: endpoint() }, undefined, params?.signal);
					const rawText =
						typeof raw === "object" && raw !== null && "raw" in raw && typeof raw.raw === "string"
							? raw.raw
							: "{}";
					const plan =
						typeof raw === "object" && raw !== null && "plan" in raw && typeof raw.plan === "string"
							? raw.plan
							: undefined;
					const payload: unknown = JSON.parse(rawText);
					return parseQuotaSummary(payload, Date.now(), plan);
				} catch {
					return null;
				}
			},
		},
	});
}
