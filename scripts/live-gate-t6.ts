// Manual live gate for T6 (not part of bun test): run with `bun scripts/live-gate-t6.ts`.
// Spawns the real MCP server over stdio, speaks raw JSON-RPC, and calls
// discover + item against https://sv-animations.vercel.app. Prints a
// summary only (never full file contents). Exits 1 on any failure.

import { join } from "node:path";

const BASE = "https://sv-animations.vercel.app";
const REQUEST_TIMEOUT_MS = 60_000;
const repoRoot = join(import.meta.dir, "..");

type JsonRpcResponse = {
  jsonrpc: string;
  id?: number | string;
  result?: any;
  error?: any;
};

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error("ASSERT FAILED: " + label);
}

const proc = Bun.spawn(["bun", "run", join(repoRoot, "src/index.ts")], {
  cwd: repoRoot,
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
});

const pending = new Map<
  number,
  { resolve: (m: JsonRpcResponse) => void; reject: (e: Error) => void }
>();

void (async () => {
  try {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line !== "") {
          const message = JSON.parse(line) as JsonRpcResponse;
          if (typeof message.id === "number") {
            const waiter = pending.get(message.id);
            if (waiter !== undefined) {
              pending.delete(message.id);
              waiter.resolve(message);
            }
          }
        }
        idx = buffer.indexOf("\n");
      }
    }
  } catch {
    // surfaced as a request timeout below
  } finally {
    for (const [id, waiter] of pending) {
      pending.delete(id);
      waiter.reject(new Error("server stdout closed before response id=" + id));
    }
  }
})();

void (async () => {
  try {
    if (proc.stderr && typeof proc.stderr !== "number") {
      await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
    }
  } catch {
    // drain only
  }
})();

let nextId = 0;
function send(message: Record<string, unknown>): void {
  if (proc.stdin && typeof proc.stdin !== "number") {
    proc.stdin.write(JSON.stringify(message) + "\n");
  }
}
function request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
  nextId += 1;
  const id = nextId;
  const promise = new Promise<JsonRpcResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("timed out after " + REQUEST_TIMEOUT_MS + "ms waiting for " + method));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      resolve: (m) => { clearTimeout(timer); resolve(m); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
  });
  send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
  return promise;
}
function textPayload(response: JsonRpcResponse, label: string): any {
  assert(response.error === undefined, label + ": no JSON-RPC error, got " + JSON.stringify(response.error));
  const text = response.result?.content?.find((entry: any) => entry?.type === "text")?.text;
  assert(typeof text === "string", label + ": text content present");
  return JSON.parse(text as string);
}

let failed = false;
try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "live-gate-t6", version: "0.0.0" },
  });
  assert(init.error === undefined, "initialize: no error");
  const instructions: string = init.result.instructions;
  assert(typeof instructions === "string", "initialize: result.instructions is a string");
  for (const action of ["discover", "index", "search", "item", "resolve", "screenshot"]) {
    assert(instructions.includes(action), "instructions mention action " + action);
  }
  console.log(
    "initialize protocolVersion=" + init.result.protocolVersion +
      " serverInfo=" + init.result.serverInfo.name + "@" + init.result.serverInfo.version +
      " instructionsChars=" + instructions.length,
  );

  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const list = await request("tools/list", {});
  const toolNames = (list.result?.tools ?? []).map((t: any) => t?.name);
  assert(toolNames.includes("shadcn_registry"), "tools/list includes shadcn_registry, got " + JSON.stringify(toolNames));
  console.log("tools/list tools=" + JSON.stringify(toolNames));

  const discoverPayload = textPayload(
    await request("tools/call", { name: "shadcn_registry", arguments: { action: "discover", url: BASE } }),
    "discover",
  );
  console.log("discover " + JSON.stringify({
    ok: discoverPayload.ok,
    shape: discoverPayload.value?.shape,
    base: discoverPayload.value?.base,
    indexUrl: discoverPayload.value?.indexUrl,
    count: discoverPayload.value?.count,
    code: discoverPayload.code,
    message: discoverPayload.message,
  }));
  assert(discoverPayload.ok === true, "discover ok");
  assert(discoverPayload.value.shape === "r-index", "discover shape r-index");
  assert(typeof discoverPayload.value.count === "number" && discoverPayload.value.count >= 50, "discover count >= 50");

  const itemPayload = textPayload(
    await request("tools/call", {
      name: "shadcn_registry",
      arguments: { action: "item", base: BASE, name: "animated-background" },
    }),
    "item",
  );
  const item = itemPayload.value;
  console.log("item " + JSON.stringify({
    ok: itemPayload.ok,
    name: item?.name,
    title: item?.title,
    type: item?.type,
    dependencies: item?.dependencies,
    registryDependencies: item?.registryDependencies,
    aliasTokensPresent: item?.aliasTokensPresent,
    files: Array.isArray(item?.files)
      ? item.files.map((f: any) => ({
          target: f.target,
          type: f.type,
          truncated: f.truncated,
          originalBytes: f.originalBytes,
          hasContent: typeof f.content === "string",
        }))
      : undefined,
    sourceUrl: item?.sourceUrl,
    code: itemPayload.code,
    message: itemPayload.message,
  }));
  assert(itemPayload.ok === true, "item ok");
  assert(item.name === "animated-background", "item name animated-background");
  assert(Array.isArray(item.files) && item.files.length > 0, "item has files");
  assert(item.files.every((f: any) => typeof f.content === "string"), "item files carry content by default");

  console.log("live-gate-t6 PASS discover(r-index,count=" + discoverPayload.value.count + ") item(animated-background,files=" + item.files.length + ")");
} catch (error) {
  failed = true;
  console.error("live-gate-t6 FAIL " + (error instanceof Error ? error.message : String(error)));
} finally {
  try { proc.kill("SIGTERM"); } catch { /* already exited */ }
  try {
    await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 2000))]);
  } catch { /* SIGKILL below */ }
  try { if (proc.exitCode === null) proc.kill("SIGKILL"); } catch { /* already exited */ }
}

if (failed) process.exit(1);
