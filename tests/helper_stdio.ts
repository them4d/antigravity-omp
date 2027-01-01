const worker = new Worker(new URL("../plugins/antigravity/helper-worker.ts", import.meta.url).href);
const ready = Promise.withResolvers<void>();
worker.onmessage = ({ data }) => (data.type === "ready" ? ready.resolve() : console.log(JSON.stringify(data)));
worker.onerror = event => {
	console.error(event.message);
	process.exit(1);
};
await ready.promise;
for await (const line of console) worker.postMessage(JSON.parse(line));
process.exit(0);
