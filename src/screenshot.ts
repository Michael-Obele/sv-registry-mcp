import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { connect as netConnect, type Socket as NetSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type RegistryConfig } from "./config";
import {
  FetchGuardError,
  validateRequestUrl,
  type ResolveHostFn,
} from "./fetch-guard";
import { startGuardProxy, type GuardProxyHandle } from "./guard-proxy";

// Screenshot lane (protocol section 4, milestones M5 / spike S1 candidate (a)).
// Two layers, one rule set:
// 1. CDP Fetch interception pauses page requests Chrome exposes (main-frame
//    navigations, redirects, meta refreshes, subresources) and vets each
//    before continuing it. This is the recording layer.
// 2. An egress guard proxy (src/guard-proxy.ts) is the TCP backstop:
//    Chrome is launched with --proxy-server pointing at a loopback proxy
//    that vets CONNECT tunnels, absolute-form requests, and WebSocket
//    upgrades (lanes CDP Fetch does not see: WebSockets and service-worker
//    fetches), then pins allowed connects to validated IPs.
// The initial URL is also vetted once before launch so a refused URL never
// starts a browser at all.

export type ScreenshotErrorCode =
  | "blocked-url"
  | "http-error"
  | "too-large"
  | "timeout"
  | "invalid-json"
  | "browser-missing"
  | "screenshot-unavailable";

export interface ScreenshotEvidenceEntry { url: string; status: number | null; note: string }

export interface BlockedAttempt {
  url: string;
  resourceType?: string;
  reason?: string;
  kind?: "cdp" | "proxy";
}

export type Result<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: ScreenshotErrorCode;
      message: string;
      evidence?: ScreenshotEvidenceEntry[];
      blockedAttempts?: BlockedAttempt[];
      cleanupError?: string;
    };

export interface ScreenshotOutput {
  pngPath: string;
  bytes: number;
  finalUrl: string;
  // width/height are the actual captured PNG dimensions (IHDR); for a
  // full-page capture they exceed the viewport, hence the separate fields.
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  theme: "dark" | "light";
  settled: boolean;
  fullPageApplied: boolean;
  blockedAttempts: BlockedAttempt[];
  cleanupError?: string;
}

export type ScreenshotResult = Result<ScreenshotOutput>;

export interface ScreenshotOptions {
  width?: number;
  height?: number;
  dark?: boolean;
  fullPage?: boolean;
  waitMs?: number;
  resolveHost?: ResolveHostFn;
  timeoutMs?: number;
  extraChromeArgs?: string[];
}

export const CHROME_CANDIDATE_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
] as const;

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_WAIT_MS = 3000;
const DEFAULT_TIMEOUT_MS = 30_000;
const CDP_POLL_MS = 10_000;
const LOAD_WAIT_MS = 20_000;
const KILL_WAIT_MS = 3000;
// PNG signature: 89 50 4E 47 0D 0A 1A 0A (first four bytes verified).
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47] as const;

export function findChrome(
  config?: Pick<RegistryConfig, "chromePath"> | { chromePath?: string } | null,
): string | null {
  const configured = config?.chromePath?.trim();
  if (configured) {
    if (configured.includes("/")) return existsSync(configured) ? configured : null;
    return Bun.which(configured);
  }
  for (const name of CHROME_CANDIDATE_NAMES) {
    const found = Bun.which(name);
    if (found) return found;
  }
  return null;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function snippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed === "" ? "" : " [chrome: " + collapsed.slice(0, 500) + "]";
}

class ScreenshotTimeout extends Error {
  constructor(timeoutMs: number, url: string) {
    super("Chrome screenshot timed out after " + String(timeoutMs) + "ms for " + url);
    this.name = "ScreenshotTimeout";
  }
}

type CdpHandler = (params: Record<string, unknown>) => void;

interface CdpTransport {
  sendText(text: string): void;
  close(): void;
  onText: ((text: string) => void) | null;
  onClose: (() => void) | null;
}

class CdpClient {
  private readonly transport: CdpTransport;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly handlers = new Map<string, CdpHandler[]>();
  sessionId: string | undefined;

  constructor(transport: CdpTransport) {
    this.transport = transport;
    transport.onText = (text) => this.handleText(text);
    const failAll = () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error("CDP connection closed"));
      }
      this.pending.clear();
    };
    transport.onClose = failAll;
  }

  private handleText(text: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = message.id;
    if (typeof id === "number") {
      const pending = this.pending.get(id);
      if (pending !== undefined) {
        this.pending.delete(id);
        if (message.error !== undefined) {
          pending.reject(new Error("CDP error: " + JSON.stringify(message.error)));
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }
    const method = message.method;
    if (typeof method === "string") {
      const params = (message.params ?? {}) as Record<string, unknown>;
      for (const handler of this.handlers.get(method) ?? []) {
        try {
          handler(params);
        } catch {
          // event handlers must never break the message loop
        }
      }
    }
  }

  on(method: string, handler: CdpHandler): void {
    const existing = this.handlers.get(method);
    if (existing !== undefined) existing.push(handler);
    else this.handlers.set(method, [handler]);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { id, method, params };
    if (this.sessionId !== undefined) payload.sessionId = this.sessionId;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.transport.sendText(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    try {
      this.transport.close();
    } catch {
      // already closed
    }
  }
}

async function connectCdp(wsUrl: string): Promise<CdpClient> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("could not connect to Chrome DevTools at " + wsUrl));
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
  });
  const transport: CdpTransport = {
    sendText(text) {
      ws.send(text);
    },
    close() {
      try {
        ws.close();
      } catch {
        // already closed
      }
    },
    onText: null,
    onClose: null,
  };
  ws.addEventListener("message", (event) => {
    transport.onText?.(String(event.data));
  });
  const notifyClose = () => transport.onClose?.();
  ws.addEventListener("close", notifyClose);
  ws.addEventListener("error", notifyClose);
  return new CdpClient(transport);
}

// CDP over --remote-debugging-pipe: parent writes commands to the child
// fd 3 socketpair end and reads responses from fd 4, NUL-delimited JSON.
// A throwaway probe (.nonstop/probe-cdp-pipe.ts) proved Bun.spawn
// "socket-fd" plumbing works in this environment (Browser.getVersion
// answered over the pipe), so pipe is tried first at launch; the
// --remote-debugging-port=0 + DevToolsActivePort path is the fallback.
function connectCdpPipe(procStdio: unknown): CdpClient {
  const stdio = procStdio as Array<unknown> | undefined;
  const fdIn = stdio?.[3];
  const fdOut = stdio?.[4];
  if (typeof fdIn !== "number" || typeof fdOut !== "number") {
    throw new Error("Chrome pipe fds unavailable from Bun.spawn stdio");
  }
  const writeSock: NetSocket = netConnect({ fd: fdIn } as never);
  const readSock: NetSocket = netConnect({ fd: fdOut } as never);
  writeSock.on("error", () => undefined);
  const transport: CdpTransport = {
    sendText(text) {
      // Pipe framing is NUL-delimited JSON (unlike the WebSocket transport).
      writeSock.write(text + "\0");
    },
    close() {
      try {
        writeSock.destroy();
      } catch { /* already gone */ }
      try {
        readSock.destroy();
      } catch { /* already gone */ }
    },
    onText: null,
    onClose: null,
  };
  const decoder = new TextDecoder();
  let buffer = "";
  readSock.on("data", (chunk: Buffer) => {
    buffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const end = buffer.indexOf("\0");
      if (end === -1) break;
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (frame !== "") transport.onText?.(frame);
    }
  });
  const notifyClose = () => transport.onClose?.();
  readSock.on("close", notifyClose);
  readSock.on("error", notifyClose);
  writeSock.on("close", notifyClose);
  return new CdpClient(transport);
}

async function pollForTarget(
  port: number,
  isExited: () => boolean,
  deadlineAbs: number,
): Promise<string | null> {
  while (Date.now() < deadlineAbs) {
    if (isExited()) return null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 500);
      try {
        const response = await fetch("http://127.0.0.1:" + String(port) + "/json/list", {
          signal: controller.signal,
        });
        if (response.ok) {
          const data: unknown = await response.json().catch(() => null);
          if (Array.isArray(data)) {
            for (const entry of data as Array<Record<string, unknown>>) {
              if (entry.type === "page" && typeof entry.webSocketDebuggerUrl === "string") {
                return entry.webSocketDebuggerUrl;
              }
            }
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // not up yet
    }
    await Bun.sleep(100);
  }
  return null;
}

// Read the endpoint Chrome itself published inside our private profile
// dir (DevToolsActivePort: line 1 port, line 2 browser ws path). Living
// in the per-run profile is what proves the endpoint is ours, unlike a
// guessed free TCP port another local process could squat.
async function pollDevToolsActivePort(
  profileDir: string,
  isExited: () => boolean,
  deadlineAbs: number,
): Promise<{ port: number; path: string } | null> {
  const file = join(profileDir, "DevToolsActivePort");
  while (Date.now() < deadlineAbs) {
    if (isExited()) return null;
    try {
      const text = await readFile(file, "utf8");
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
      const port = Number(lines[0] ?? "");
      if (Number.isInteger(port) && port > 0 && lines[1] !== undefined && lines[1] !== "") {
        return { port, path: lines[1] ?? "" };
      }
    } catch {
      // not written yet
    }
    await Bun.sleep(50);
  }
  return null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}


// Chrome's own service endpoints (time sync, accounts, component and
// optimisation-guide probes). The proxy still blocks these when they
// are outside allowedHosts; they are simply not page attempts, so
// they are not reported in blockedAttempts. Page requests to these
// hosts are still reported by the CDP layer when Chrome exposes them.
const CHROME_SERVICE_SUFFIXES = [
  ".google.com",
  "google.com",
  ".googleapis.com",
  ".gstatic.com",
  ".gvt1.com",
  ".googleusercontent.com",
] as const;

function isChromeServiceAttempt(recordUrl: string): boolean {
  let host = "";
  if (recordUrl.startsWith("CONNECT ")) {
    const authority = recordUrl.slice("CONNECT ".length);
    host = authority.startsWith("[")
      ? authority.slice(1, authority.indexOf("]"))
      : authority.split(":")[0] ?? "";
  } else {
    try {
      host = new URL(recordUrl).hostname;
    } catch {
      return false;
    }
  }
  host = host.toLowerCase();
  return CHROME_SERVICE_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(suffix.startsWith(".") ? suffix : "." + suffix),
  );
}

export async function screenshot(
  url: string,
  config: Pick<RegistryConfig, "allowedHosts" | "chromePath"> = loadConfig(),
  options: ScreenshotOptions = {},
): Promise<ScreenshotResult> {
  // Extra Chrome args are allowlisted; everything else is a caller bug.
  for (const arg of options.extraChromeArgs ?? []) {
    if (!/^--force-[a-z-]+(=.*)?$/.test(arg) && !/^--enable-features=[A-Za-z,]+$/.test(arg)) {
      throw new TypeError("extraChromeArgs entry not allowed: " + arg);
    }
  }

  const width = clampInt(options.width, DEFAULT_WIDTH, 320, 2560);
  const height = clampInt(options.height, DEFAULT_HEIGHT, 200, 2160);
  const dark = options.dark ?? false;
  const fullPage = options.fullPage ?? false;
  const waitMs = clampInt(options.waitMs, DEFAULT_WAIT_MS, 0, 15000);
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  const overallDeadline = startedAt + timeoutMs;

  const deadlineController = new AbortController();
  let rejectDeadline: (error: Error) => void = () => undefined;
  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  // Races subscribe later (or never, during a launch poll); keep a
  // no-op handler attached so the deadline rejection is never unhandled.
  deadlinePromise.catch(() => undefined);
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort();
    rejectDeadline(new ScreenshotTimeout(timeoutMs, url));
  }, timeoutMs);
  const withDeadline = <T>(promise: Promise<T>): Promise<T> =>
    Promise.race([promise, deadlinePromise]);

  // Per-screenshot DNS memo: a page load vets the same hosts many times
  // (CDP layer + proxy layer). Sharing one in-flight lookup per hostname
  // (60s TTL, evicted on failure) keeps the OS resolver threadpool from
  // becoming the long pole, and every caller still pins to the IPs this
  // single validated answer returned.
  const dnsCache = new Map<
    string,
    { expiresAt: number; promise: Promise<string[] | string | Array<{ address: string }>> }
  >();
  const cachedResolveHost: ResolveHostFn = (hostname) => {
    const hit = dnsCache.get(hostname);
    if (hit !== undefined && hit.expiresAt > Date.now()) return hit.promise;
    const promise = (async () => {
      if (options.resolveHost !== undefined) return options.resolveHost(hostname);
      const records = await lookup(hostname, { all: true });
      return records.map((record) => record.address);
    })();
    const entry = { expiresAt: Date.now() + 60_000, promise };
    dnsCache.set(hostname, entry);
    void promise.catch(() => {
      if (dnsCache.get(hostname) === entry) dnsCache.delete(hostname);
    });
    return promise;
  };

  const blockedAttempts: BlockedAttempt[] = [];
  // Proxy blocks are enforced from Chrome launch, but only recorded
  // once the page lane is armed (just before Page.navigate). Chrome's
  // own startup services (time sync, accounts, component probes in
  // the first hundreds of ms) also egress via the proxy and are
  // blocked, but they are not page attempts and must not pollute
  // blockedAttempts; arming at navigation captures every page-driven
  // lane (documents, subresources, WebSockets, service workers).
  let proxyRecordingArmed = false;
  const blockedSeen = new Set<string>();
  const recordBlocked = (attempt: BlockedAttempt): void => {
    const key = attempt.url + "\0" + (attempt.resourceType ?? "") + "\0" + (attempt.kind ?? "");
    if (blockedSeen.has(key)) return;
    blockedSeen.add(key);
    blockedAttempts.push(attempt);
  };
  const blockedEvidence = (): ScreenshotEvidenceEntry[] =>
    blockedAttempts.map((attempt) => ({
      url: attempt.url,
      status: null,
      note: attempt.reason ?? "blocked by fetch guard",
    }));

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let client: CdpClient | undefined;
  let proxy: GuardProxyHandle | undefined;
  let stderrText = "";
  let cleanupError: string | undefined;
  // Result object built in the catch block, so finally cleanup can
  // attach a late cleanupError to it before the caller sees it.
  let pendingResult: Record<string, unknown> | null = null;
  let cleanupDone = false;
  const profileDir = join(tmpdir(), "shadcn-registry-shots", "profile-" + randomUUID());

  const killAndWait = async (
    target: ReturnType<typeof Bun.spawn> | undefined,
  ): Promise<void> => {
    if (target === undefined) return;
    let exited = false;
    void Promise.resolve(target.exited).then(
      () => { exited = true; },
      () => { exited = true; },
    );
    const tryKill = () => {
      try {
        target.kill("SIGKILL");
      } catch {
        try {
          target.kill("SIGTERM");
        } catch {
          // already exited
        }
      }
    };
    tryKill();
    await Promise.race([
      Promise.resolve(target.exited).then(() => undefined, () => undefined),
      Bun.sleep(KILL_WAIT_MS),
    ]);
    if (!exited) {
      tryKill();
      await Promise.race([
        Promise.resolve(target.exited).then(() => undefined, () => undefined),
        Bun.sleep(KILL_WAIT_MS),
      ]);
    }
  };

  const cleanupAll = async (): Promise<void> => {
    if (cleanupDone) return;
    cleanupDone = true;
    try {
      client?.close();
    } catch {
      // already closed
    }
    if (proxy !== undefined) {
      try {
        await proxy.stop();
      } catch {
        // already stopped
      }
      proxy = undefined;
    }
    const currentProc = proc;
    await killAndWait(currentProc);
    proc = undefined;
    // Remove, then verify: retry after a beat while the dir persists
    // (Chrome may still be flushing on exit; orphaned children can
    // briefly recreate files). Failures surface in cleanupError.
    let lastError: unknown;
    let removed = false;
    for (let attempt = 0; attempt < 10 && !removed; attempt++) {
      try {
        await rm(profileDir, { recursive: true, force: true });
        if (!existsSync(profileDir)) removed = true;
      } catch (error) {
        lastError = error;
      }
      if (!removed) await Bun.sleep(200);
    }
    if (!removed) {
      cleanupError =
        "Could not remove Chrome profile dir " + profileDir + ": " + errorMessage(lastError);
    }
  };

  try {
    // Vet the initial URL before spending a browser launch on it.
    let initialUrl: URL;
    try {
      initialUrl = await validateRequestUrl(
        url,
        { allowedHosts: config.allowedHosts },
        cachedResolveHost,
        { signal: deadlineController.signal },
      );
    } catch (error) {
      if (error instanceof FetchGuardError) {
        recordBlocked({ url, reason: error.message });
        return {
          ok: false,
          code: error.code,
          message: error.message,
          evidence: [{ url, status: null, note: error.message }],
          blockedAttempts: [...blockedAttempts],
        };
      }
      throw error;
    }

    const chrome = findChrome(config);
    if (chrome === null) {
      return {
        ok: false,
        code: "browser-missing",
        message:
          "No Chrome/Chromium executable found (looked for config.chromePath, then " +
          CHROME_CANDIDATE_NAMES.join(", ") +
          " on PATH). Set the SHADCN_REGISTRY_CHROME_PATH environment variable " +
          "(or chromePath in shadcn-registry.config.json / config) to a Chrome or " +
          "Chromium binary. This server never downloads a browser.",
      };
    }

    const dir = join(tmpdir(), "shadcn-registry-shots");
    try {
      await mkdir(dir, { recursive: true });
      await mkdir(profileDir, { recursive: true });
    } catch (error) {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: "Could not create screenshot temp directory " + dir + ": " + errorMessage(error),
      };
    }
    const pngPath = join(dir, randomUUID() + ".png");

    // Egress backstop first: Chrome only launches once the proxy vets.
    try {
      proxy = await startGuardProxy({
        allowedHosts: config.allowedHosts,
        resolveHost: cachedResolveHost,
        signal: deadlineController.signal,
        onBlocked: (attempt) => {
          if (proxyRecordingArmed && !isChromeServiceAttempt(attempt.url)) {
            recordBlocked(attempt);
          }
        },
      });
    } catch (error) {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: "Could not start egress guard proxy for " + initialUrl.href + ": " + errorMessage(error),
        blockedAttempts: [...blockedAttempts],
      };
    }
    const proxyArg = "--proxy-server=http://127.0.0.1:" + String(proxy.port);

    const commonArgv: string[] = [
      chrome,
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      // Keep Chrome's own background services (update, sync, component
      // downloads) off the egress proxy: they are not page traffic and
      // would pollute blockedAttempts / waste the proxy.
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-default-apps",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-domain-reliability",
      "--disable-breakpad",
      proxyArg,
      // Chrome implicitly bypasses the proxy for loopback addresses;
      // "<-loopback>" negates that implicit rule so loopback lanes
      // (allowed and disallowed alike) reach the vetting proxy.
      // Empirically required: without it, WebSocket and service-worker
      // requests to 127.0.0.1 bypass the proxy entirely.
      "--proxy-bypass-list=<-loopback>",
      "--window-size=" + String(width) + "x" + String(height),
    ];

    const attachStderr = (
      target: ReturnType<typeof Bun.spawn>,
    ): { exited: boolean } => {
      const state = { exited: false };
      void Promise.resolve(target.exited).then(
        () => {
          state.exited = true;
        },
        () => {
          state.exited = true;
        },
      );
      void (async () => {
        try {
          const stream =
            (target as unknown as { stderr?: unknown }).stderr ??
            (target as unknown as { stdio?: unknown[] }).stdio?.[2];
          if (
            stream !== null &&
            stream !== undefined &&
            typeof stream === "object" &&
            "getReader" in (stream as Record<string, unknown>)
          ) {
            const reader = (stream as ReadableStream<Uint8Array>).getReader();
            const decoder = new TextDecoder();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value !== undefined) {
                stderrText = (stderrText + decoder.decode(value, { stream: true })).slice(-8000);
              }
            }
          }
        } catch {
          // best effort diagnostics only
        }
      })();
      return state;
    };

    const launchErrors: string[] = [];
    let launched = false;

    // Attempt 1: --remote-debugging-pipe (no TCP endpoint at all).
    if (Date.now() < overallDeadline) {
      stderrText = "";
      const argv: string[] = [
        ...commonArgv,
        "--remote-debugging-pipe",
        "--user-data-dir=" + profileDir,
        ...(options.extraChromeArgs ?? []),
        "about:blank",
      ];
      try {
        const spawned = Bun.spawn(argv, {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          stdio: ["ignore", "ignore", "pipe", "socket-fd", "socket-fd"],
        } as Parameters<typeof Bun.spawn>[1]);
        proc = spawned;
        attachStderr(spawned);
        const pipeClient = connectCdpPipe(
          (spawned as unknown as { stdio?: unknown }).stdio,
        );
        client = pipeClient;
        await withDeadline(pipeClient.send("Browser.getVersion"));
        const targetsResult = recordOf(await withDeadline(pipeClient.send("Target.getTargets")));
        const targets = Array.isArray(targetsResult.targetInfos)
          ? (targetsResult.targetInfos as Array<Record<string, unknown>>)
          : [];
        let targetId = "";
        for (const target of targets) {
          if (target.type === "page" && typeof target.targetId === "string") {
            targetId = target.targetId;
            break;
          }
        }
        if (targetId === "") {
          const created = recordOf(
            await withDeadline(pipeClient.send("Target.createTarget", { url: "about:blank" })),
          );
          if (typeof created.targetId === "string") targetId = created.targetId;
        }
        if (targetId === "") throw new Error("Chrome pipe exposed no page target");
        const attached = recordOf(
          await withDeadline(
            pipeClient.send("Target.attachToTarget", { targetId, flatten: true }),
          ),
        );
        if (typeof attached.sessionId !== "string") {
          throw new Error("Chrome pipe attach returned no sessionId");
        }
        pipeClient.sessionId = attached.sessionId;
        launched = true;
      } catch (error) {
        if (error instanceof ScreenshotTimeout) throw error;
        launchErrors.push(
          "pipe: " + errorMessage(error) + snippet(stderrText),
        );
        try {
          client?.close();
        } catch { /* already closed */ }
        client = undefined;
        const failedProc = proc;
        proc = undefined;
        await killAndWait(failedProc);
      }
    }

    // Attempt 2 (fallback): --remote-debugging-port=0, endpoint read
    // from DevToolsActivePort inside our private profile dir.
    if (!launched && Date.now() < overallDeadline) {
      stderrText = "";
      const argv: string[] = [
        ...commonArgv,
        "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1",
        "--user-data-dir=" + profileDir,
        ...(options.extraChromeArgs ?? []),
        "about:blank",
      ];
      try {
        proc = Bun.spawn(argv, { stdout: "ignore", stderr: "pipe" });
      } catch (error) {
        const message = errorMessage(error);
        if (/ENOENT|not found|No such file/i.test(message)) {
          return {
            ok: false,
            code: "browser-missing",
            message:
              "Chrome executable " + chrome + " could not be spawned (" + message + "). " +
              "Set SHADCN_REGISTRY_CHROME_PATH (or chromePath in config) to a valid " +
              "Chrome/Chromium binary.",
          };
        }
        launchErrors.push("port: could not spawn Chrome (" + chrome + "): " + message);
        proc = undefined;
      }
      if (proc !== undefined) {
        const currentProc = proc;
        const procState = attachStderr(currentProc);
        const pollDeadline = Math.min(Date.now() + CDP_POLL_MS, overallDeadline);
        const endpoint = await pollDevToolsActivePort(
          profileDir,
          () => procState.exited,
          pollDeadline,
        );
        let wsUrl: string | null = null;
        if (endpoint !== null) {
          wsUrl = await pollForTarget(
            endpoint.port,
            () => procState.exited,
            Math.min(Date.now() + Math.max(0, pollDeadline - Date.now()), overallDeadline),
          );
          if (wsUrl !== null) {
            try {
              const parsedWs = new URL(wsUrl);
              if (parsedWs.port !== String(endpoint.port)) wsUrl = null;
            } catch {
              wsUrl = null;
            }
          }
        }
        if (wsUrl !== null) {
          try {
            client = await withDeadline(connectCdp(wsUrl));
            launched = true;
          } catch (error) {
            if (error instanceof ScreenshotTimeout) throw error;
            launchErrors.push(
              "port: Chrome DevTools connection failed: " + errorMessage(error) + snippet(stderrText),
            );
          }
        } else if (Date.now() >= overallDeadline) {
          throw new ScreenshotTimeout(timeoutMs, initialUrl.href);
        } else {
          launchErrors.push(
            "port: " +
              (procState.exited
                ? "Chrome exited before publishing DevToolsActivePort"
                : "Chrome did not publish DevToolsActivePort within " + String(CDP_POLL_MS) + "ms") +
              " for " + initialUrl.href + snippet(stderrText),
          );
        }
        if (!launched) {
          try {
            client?.close();
          } catch { /* already closed */ }
          client = undefined;
          const failedProc = proc;
          proc = undefined;
          await killAndWait(failedProc);
        }
      }
    }
    if (!launched || client === undefined) {
      if (Date.now() >= overallDeadline) {
        throw new ScreenshotTimeout(timeoutMs, initialUrl.href);
      }
      return {
        ok: false,
        code: "screenshot-unavailable",
        message:
          "Chrome could not be launched for " + initialUrl.href +
          (launchErrors.length > 0 ? " (" + launchErrors.join("; ") + ")" : ""),
        blockedAttempts: [...blockedAttempts],
      };
    }
    const cdp = client;

    // In-browser interception (recording layer): pause every request
    // Chrome exposes, vet it, then continue or fail it before connect.
    // Continuation failures are swallowed: Chrome may have raced ahead,
    // and a failed continue is not evidence of a blocked attempt.
    cdp.on("Fetch.requestPaused", (params) => {
      void (async () => {
        const requestId = params.requestId;
        const request = recordOf(params.request);
        const requestUrl = typeof request.url === "string" ? request.url : "";
        const resourceType =
          typeof params.resourceType === "string" ? params.resourceType : undefined;
        try {
          await validateRequestUrl(
            requestUrl,
            { allowedHosts: config.allowedHosts },
            cachedResolveHost,
            { signal: deadlineController.signal },
          );
        } catch (error) {
          recordBlocked({
            url: requestUrl,
            ...(resourceType !== undefined ? { resourceType } : {}),
            reason: errorMessage(error),
            kind: "cdp",
          });
          try {
            await cdp.send("Fetch.failRequest", {
              requestId,
              errorReason: "BlockedByClient",
            });
          } catch {
            // the browser may already be gone (overall timeout)
          }
          return;
        }
        try {
          await cdp.send("Fetch.continueRequest", { requestId });
        } catch {
          // swallow: continuation raced/failure is not a blocked attempt
        }
      })();
    });

    // Last committed main-frame URL. A blocked in-page navigation (meta
    // refresh) lands on a chrome-error page; the committed URL is the
    // honest finalUrl for the page the user asked for.
    let lastCommittedMainUrl: string | undefined;
    cdp.on("Page.frameNavigated", (params) => {
      const frame = recordOf(params.frame);
      if (
        frame.parentId === undefined &&
        typeof frame.url === "string" &&
        /^(https?|data):/.test(frame.url)
      ) {
        lastCommittedMainUrl = frame.url;
      }
    });

    let loadFired = false;
    let resolveLoad: () => void = () => undefined;
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    cdp.on("Page.loadEventFired", () => {
      loadFired = true;
      resolveLoad();
    });

    await withDeadline(cdp.send("Page.enable"));
    try {
      await withDeadline(cdp.send("Network.enable"));
    } catch (error) {
      if (error instanceof ScreenshotTimeout) throw error;
      // Network events are optional diagnostics; interception does not need them.
    }
    await withDeadline(cdp.send("Runtime.enable"));
    await withDeadline(
      cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "*", requestStage: "Request" }],
      }),
    );
    await withDeadline(
      cdp.send("Emulation.setEmulatedMedia", {
        media: "",
        features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
      }),
    );
    await withDeadline(
      cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      }),
    );

    proxyRecordingArmed = true;
    const navigateResult = recordOf(
      await withDeadline(cdp.send("Page.navigate", { url: initialUrl.href })),
    );
    const errorText =
      typeof navigateResult.errorText === "string" ? navigateResult.errorText : "";
    if (errorText !== "") {
      const documentBlocked = blockedAttempts.some((a) => a.resourceType === "Document");
      if (errorText.includes("ERR_BLOCKED_BY_CLIENT") || documentBlocked) {
        if (blockedAttempts.length === 0) {
          recordBlocked({ url: initialUrl.href, resourceType: "Document", reason: errorText, kind: "cdp" });
        }
        return {
          ok: false,
          code: "blocked-url",
          message: "Navigation to " + initialUrl.href + " was blocked by the fetch guard (" + errorText + ")",
          evidence: blockedEvidence(),
          blockedAttempts: [...blockedAttempts],
        };
      }
      if (
        errorText.includes("ERR_TIMED_OUT") ||
        errorText.includes("ERR_CONNECTION_TIMED_OUT")
      ) {
        return {
          ok: false,
          code: "timeout",
          message: "Navigation to " + initialUrl.href + " timed out (" + errorText + ")",
          evidence: blockedEvidence(),
          blockedAttempts: [...blockedAttempts],
        };
      }
      if (/ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION|ERR_FAILED|ERR_INVALID|ERR_ABORTED|ERR_HTTP/.test(errorText)) {
        return {
          ok: false,
          code: "http-error",
          message: "Navigation to " + initialUrl.href + " failed (" + errorText + ")",
          evidence: blockedEvidence(),
          blockedAttempts: [...blockedAttempts],
        };
      }
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: "Navigation to " + initialUrl.href + " failed (" + errorText + ")" + snippet(stderrText),
        blockedAttempts: [...blockedAttempts],
      };
    }

    if (!loadFired) {
      const loaded = await withDeadline(
        Promise.race([
          loadPromise.then(() => true),
          Bun.sleep(LOAD_WAIT_MS).then(() => false),
        ]),
      );
      loadFired = loaded;
    }
    if (waitMs > 0) {
      await withDeadline(Bun.sleep(waitMs));
    }

    let finalUrl = initialUrl.href;
    try {
      const evaluated = recordOf(
        await withDeadline(
          cdp.send("Runtime.evaluate", {
            expression: "location.href",
            returnByValue: true,
          }),
        ),
      );
      const value = recordOf(evaluated.result).value;
      if (typeof value === "string" && /^(https?|data):/.test(value)) finalUrl = value;
      else if (lastCommittedMainUrl !== undefined) finalUrl = lastCommittedMainUrl;
    } catch (error) {
      if (error instanceof ScreenshotTimeout) throw error;
      // fall back to the last committed main-frame URL, else the navigated URL
      if (lastCommittedMainUrl !== undefined) finalUrl = lastCommittedMainUrl;
    }

    const shot = recordOf(
      await withDeadline(
        cdp.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: fullPage,
          fromSurface: true,
        }),
      ),
    );
    const data = shot.data;
    if (typeof data !== "string" || data === "") {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: "Chrome returned no screenshot data for " + initialUrl.href + snippet(stderrText),
        blockedAttempts: [...blockedAttempts],
      };
    }
    const png = Buffer.from(data, "base64");
    const isPng =
      png.length >= PNG_MAGIC.length && PNG_MAGIC.every((byte, index) => png[index] === byte);
    if (!isPng) {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: "Chrome screenshot for " + initialUrl.href + " is not a valid PNG (" + String(png.length) + " bytes)" + snippet(stderrText),
        blockedAttempts: [...blockedAttempts],
      };
    }
    // Actual image dimensions from the IHDR chunk (bytes 16..24,
    // big-endian width then height). A full-page capture is taller
    // than the viewport; width/height must not misreport it.
    if (png.length < 24 || png.toString("ascii", 12, 16) !== "IHDR") {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: "Chrome screenshot for " + initialUrl.href + " has no PNG IHDR chunk (" + String(png.length) + " bytes)" + snippet(stderrText),
        blockedAttempts: [...blockedAttempts],
      };
    }
    const imageWidth = png.readUInt32BE(16);
    const imageHeight = png.readUInt32BE(20);
    try {
      await writeFile(pngPath, png);
    } catch (error) {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: "Could not write screenshot PNG at " + pngPath + " for " + initialUrl.href + ": " + errorMessage(error),
        blockedAttempts: [...blockedAttempts],
      };
    }

    // Clean up before composing the success value so a profile-removal
    // failure can be surfaced in cleanupError. The finally block's
    // cleanupAll is then a no-op (guarded by cleanupDone).
    await cleanupAll();

    return {
      ok: true,
      value: {
        pngPath,
        bytes: png.length,
        finalUrl,
        width: imageWidth,
        height: imageHeight,
        viewportWidth: width,
        viewportHeight: height,
        theme: dark ? "dark" : "light",
        settled: loadFired,
        fullPageApplied: fullPage,
        blockedAttempts: [...blockedAttempts],
        ...(cleanupError !== undefined ? { cleanupError } : {}),
      },
    };
  } catch (error) {
    if (error instanceof ScreenshotTimeout) {
      pendingResult = {
        ok: false,
        code: "timeout",
        message: error.message + snippet(stderrText),
        evidence: blockedEvidence(),
        blockedAttempts: [...blockedAttempts],
        ...(cleanupError !== undefined ? { cleanupError } : {}),
      };
      return pendingResult as unknown as ScreenshotResult;
    }
    if (error instanceof FetchGuardError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        evidence: [{ url, status: error.status ?? null, note: error.message }],
        blockedAttempts: [...blockedAttempts],
      };
    }
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: "Chrome screenshot failed for " + url + ": " + errorMessage(error) + snippet(stderrText),
      blockedAttempts: [...blockedAttempts],
    };
  } finally {
    clearTimeout(deadlineTimer);
    await cleanupAll();
    if (cleanupError !== undefined && pendingResult !== null && !("cleanupError" in pendingResult)) {
      pendingResult.cleanupError = cleanupError;
    }
  }
}