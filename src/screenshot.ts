import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type RegistryConfig } from "./config";
import {
  FetchGuardError,
  validateRequestUrl,
  type ResolveHostFn,
} from "./fetch-guard";

// Screenshot lane (protocol section 4, milestones M5 / spike S1 candidate (a)).
// Headless Chrome is driven over CDP (DevTools protocol on a loopback
// remote-debugging port): Fetch interception pauses every request Chrome
// makes (main-frame navigations, redirects, meta refreshes, subresources)
// and each one is vetted with the fetch-guard rules before it is allowed
// to connect. No pre-vetting fetch happens, so the vetting view and the
// browser view can never diverge (method/UA-sensitive servers included).
// The initial URL is also vetted once before launch so a refused URL never
// starts a browser at all; in-browser interception is the enforcement.

export type ScreenshotErrorCode =
  | "blocked-url"
  | "http-error"
  | "too-large"
  | "timeout"
  | "invalid-json"
  | "browser-missing"
  | "screenshot-unavailable";

export interface ScreenshotEvidenceEntry { url: string; status: number | null; note: string }

export interface BlockedAttempt { url: string; resourceType?: string; reason?: string }

export type Result<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: ScreenshotErrorCode;
      message: string;
      evidence?: ScreenshotEvidenceEntry[];
      blockedAttempts?: BlockedAttempt[];
    };

export interface ScreenshotOutput {
  pngPath: string;
  bytes: number;
  finalUrl: string;
  width: number;
  height: number;
  theme: "dark" | "light";
  settled: boolean;
  fullPageApplied: boolean;
  blockedAttempts: BlockedAttempt[];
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
  return collapsed === "" ? "" : ` [chrome: ${collapsed.slice(0, 500)}]`;
}

class ScreenshotTimeout extends Error {
  constructor(timeoutMs: number, url: string) {
    super(`Chrome screenshot timed out after ${timeoutMs}ms for ${url}`);
    this.name = "ScreenshotTimeout";
  }
}

type CdpHandler = (params: Record<string, unknown>) => void;

class CdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly handlers = new Map<string, CdpHandler[]>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = message.id;
      if (typeof id === "number") {
        const pending = this.pending.get(id);
        if (pending !== undefined) {
          this.pending.delete(id);
          if (message.error !== undefined) {
            pending.reject(new Error(`CDP error: ${JSON.stringify(message.error)}`));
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
    });
    const failAll = () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    };
    ws.addEventListener("close", failAll);
    ws.addEventListener("error", failAll);
  }

  on(method: string, handler: CdpHandler): void {
    const existing = this.handlers.get(method);
    if (existing !== undefined) existing.push(handler);
    else this.handlers.set(method, [handler]);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    try {
      this.ws.close();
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
      reject(new Error(`could not connect to Chrome DevTools at ${wsUrl}`));
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
  });
  return new CdpClient(ws);
}

async function freePort(): Promise<number> {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {},
      data() {},
      close() {},
      error() {},
    },
  });
  const port = server.port;
  server.stop();
  return port;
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
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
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

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export async function screenshot(
  url: string,
  config: Pick<RegistryConfig, "allowedHosts" | "chromePath"> = loadConfig(),
  options: ScreenshotOptions = {},
): Promise<ScreenshotResult> {
  // Extra Chrome args are allowlisted; everything else is a caller bug.
  for (const arg of options.extraChromeArgs ?? []) {
    if (!/^--force-[a-z-]+(=.*)?$/.test(arg) && !/^--enable-features=[A-Za-z,]+$/.test(arg)) {
      throw new TypeError(`extraChromeArgs entry not allowed: ${arg}`);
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
  // Races subscribe later (or never, during the launch poll); keep a
  // no-op handler attached so the deadline rejection is never unhandled.
  deadlinePromise.catch(() => undefined);
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort();
    rejectDeadline(new ScreenshotTimeout(timeoutMs, url));
  }, timeoutMs);
  const withDeadline = <T>(promise: Promise<T>): Promise<T> =>
    Promise.race([promise, deadlinePromise]);

  const blockedAttempts: BlockedAttempt[] = [];
  const blockedSeen = new Set<string>();
  const recordBlocked = (attempt: BlockedAttempt): void => {
    const key = `${attempt.url}\0${attempt.resourceType ?? ""}`;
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
  let stderrText = "";
  const profileDir = join(tmpdir(), "shadcn-registry-shots", `profile-${randomUUID()}`);

  try {
    // Vet the initial URL before spending a browser launch on it. Guard
    // codes pass through unchanged; blocked-url stays blocked-url.
    let initialUrl: URL;
    try {
      initialUrl = await validateRequestUrl(
        url,
        { allowedHosts: config.allowedHosts },
        options.resolveHost,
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
        message: `Could not create screenshot temp directory ${dir}: ${errorMessage(error)}`,
      };
    }
    const pngPath = join(dir, `${randomUUID()}.png`);

    // Launch Chrome with a loopback DevTools port. The free-port probe can
    // lose a race locally, so a failed launch is retried once.
    let launched = false;
    let lastLaunchError = "";
    for (let attempt = 0; attempt < 2 && !launched; attempt++) {
      if (Date.now() >= overallDeadline) {
        throw new ScreenshotTimeout(timeoutMs, initialUrl.href);
      }
      const port = await freePort();
      const argv: string[] = [
        chrome,
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        `--window-size=${width}x${height}`,
        `--remote-debugging-port=${port}`,
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${profileDir}`,
        ...(options.extraChromeArgs ?? []),
        "about:blank",
      ];
      stderrText = "";
      try {
        proc = Bun.spawn(argv, { stdout: "ignore", stderr: "pipe" });
      } catch (error) {
        const message = errorMessage(error);
        if (/ENOENT|not found|No such file/i.test(message)) {
          return {
            ok: false,
            code: "browser-missing",
            message:
              `Chrome executable ${chrome} could not be spawned (${message}). ` +
              "Set SHADCN_REGISTRY_CHROME_PATH (or chromePath in config) to a valid " +
              "Chrome/Chromium binary.",
          };
        }
        lastLaunchError = `Could not spawn Chrome (${chrome}) for ${initialUrl.href}: ${message}`;
        proc = undefined;
        continue;
      }
      const currentProc = proc;
      let exited = false;
      void currentProc.exited.then(
        () => {
          exited = true;
        },
        () => {
          exited = true;
        },
      );
      void (async () => {
        try {
          if (currentProc.stderr && typeof currentProc.stderr !== "number") {
            const reader = (currentProc.stderr as ReadableStream<Uint8Array>).getReader();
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
      const pollDeadline = Math.min(Date.now() + CDP_POLL_MS, overallDeadline);
      const wsUrl = await pollForTarget(port, () => exited, pollDeadline);
      if (wsUrl !== null) {
        try {
          client = await withDeadline(connectCdp(wsUrl));
          launched = true;
          break;
        } catch (error) {
          if (error instanceof ScreenshotTimeout) throw error;
          lastLaunchError = `Chrome DevTools connection failed for ${initialUrl.href}: ${errorMessage(error)}${snippet(stderrText)}`;
        }
      } else if (Date.now() >= overallDeadline) {
        throw new ScreenshotTimeout(timeoutMs, initialUrl.href);
      } else {
        lastLaunchError = exited
          ? `Chrome exited before opening its DevTools port for ${initialUrl.href}${snippet(stderrText)}`
          : `Chrome did not open its DevTools port within ${CDP_POLL_MS}ms for ${initialUrl.href}${snippet(stderrText)}`;
      }
      try {
        currentProc.kill("SIGKILL");
      } catch {
        try {
          currentProc.kill("SIGTERM");
        } catch {
          // already exited
        }
      }
      proc = undefined;
      client = undefined;
    }
    if (!launched || client === undefined) {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: lastLaunchError || `Chrome could not be launched for ${initialUrl.href}`,
        blockedAttempts: [...blockedAttempts],
      };
    }
    const cdp = client;

    // In-browser interception: pause every request, vet it with the same
    // rules as the fetch lane, then continue or fail it before connect.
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
            options.resolveHost,
            { signal: deadlineController.signal },
          );
          await cdp.send("Fetch.continueRequest", { requestId });
        } catch (error) {
          recordBlocked({
            url: requestUrl,
            ...(resourceType !== undefined ? { resourceType } : {}),
            reason: errorMessage(error),
          });
          try {
            await cdp.send("Fetch.failRequest", {
              requestId,
              errorReason: "BlockedByClient",
            });
          } catch {
            // the browser may already be gone (overall timeout)
          }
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

    const navigateResult = recordOf(
      await withDeadline(cdp.send("Page.navigate", { url: initialUrl.href })),
    );
    const errorText =
      typeof navigateResult.errorText === "string" ? navigateResult.errorText : "";
    if (errorText !== "") {
      const documentBlocked = blockedAttempts.some((a) => a.resourceType === "Document");
      if (errorText.includes("ERR_BLOCKED_BY_CLIENT") || documentBlocked) {
        if (blockedAttempts.length === 0) {
          recordBlocked({ url: initialUrl.href, resourceType: "Document", reason: errorText });
        }
        return {
          ok: false,
          code: "blocked-url",
          message: `Navigation to ${initialUrl.href} was blocked by the fetch guard (${errorText})`,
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
          message: `Navigation to ${initialUrl.href} timed out (${errorText})`,
          evidence: blockedEvidence(),
          blockedAttempts: [...blockedAttempts],
        };
      }
      if (/ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION|ERR_FAILED|ERR_INVALID|ERR_ABORTED|ERR_HTTP/.test(errorText)) {
        return {
          ok: false,
          code: "http-error",
          message: `Navigation to ${initialUrl.href} failed (${errorText})`,
          evidence: blockedEvidence(),
          blockedAttempts: [...blockedAttempts],
        };
      }
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: `Navigation to ${initialUrl.href} failed (${errorText})${snippet(stderrText)}`,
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
        message: `Chrome returned no screenshot data for ${initialUrl.href}${snippet(stderrText)}`,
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
        message: `Chrome screenshot for ${initialUrl.href} is not a valid PNG (${png.length} bytes)${snippet(stderrText)}`,
        blockedAttempts: [...blockedAttempts],
      };
    }
    try {
      await writeFile(pngPath, png);
    } catch (error) {
      return {
        ok: false,
        code: "screenshot-unavailable",
        message: `Could not write screenshot PNG at ${pngPath} for ${initialUrl.href}: ${errorMessage(error)}`,
        blockedAttempts: [...blockedAttempts],
      };
    }

    return {
      ok: true,
      value: {
        pngPath,
        bytes: png.length,
        finalUrl,
        width,
        height,
        theme: dark ? "dark" : "light",
        settled: loadFired,
        fullPageApplied: fullPage,
        blockedAttempts: [...blockedAttempts],
      },
    };
  } catch (error) {
    if (error instanceof ScreenshotTimeout) {
      return {
        ok: false,
        code: "timeout",
        message: `${error.message}${snippet(stderrText)}`,
        evidence: blockedEvidence(),
        blockedAttempts: [...blockedAttempts],
      };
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
      message: `Chrome screenshot failed for ${url}: ${errorMessage(error)}${snippet(stderrText)}`,
      blockedAttempts: [...blockedAttempts],
    };
  } finally {
    clearTimeout(deadlineTimer);
    try {
      client?.close();
    } catch {
      // already closed
    }
    if (proc !== undefined) {
      try {
        proc.kill("SIGKILL");
      } catch {
        try {
          proc.kill("SIGTERM");
        } catch {
          // already exited
        }
      }
    }
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
