import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type RegistryConfig } from "./config";
import {
  FetchGuardError,
  hostResolverRuleArg,
  resolveFinalUrl,
  type ResolveHostFn,
} from "./fetch-guard";

// Screenshot lane (protocol section 4, milestones M5 / spike S1 candidate (a)).
// Direct headless-Chrome spawn with a fixed argv list: no shell, no driver
// library, no browser download. The URL is vetted by fetch-guard before spawn
// and passed after "--" so it can never be read as a Chrome flag (D10/R3).

export type ScreenshotErrorCode =
  | "blocked-url"
  | "browser-missing"
  | "timeout"
  | "screenshot-unavailable";

export interface ScreenshotEvidenceEntry { url: string; status: number | null; note: string }

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; code: ScreenshotErrorCode; message: string; evidence?: ScreenshotEvidenceEntry[]; redirectChain?: string[] };

export interface ScreenshotOutput {
  pngPath: string;
  bytes: number;
  finalUrl: string;
  redirectChain: string[];
  hostResolverPinned: boolean;
  pinNote?: string;
  width: number;
  height: number;
  theme: "dark" | "light";
  settled: boolean;
  fullPageApplied: boolean;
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

  // Vet every redirect hop first; Chrome only ever sees the vetted final URL.
  let resolved: Awaited<ReturnType<typeof resolveFinalUrl>>;
  try {
    resolved = await resolveFinalUrl(url, { allowedHosts: config.allowedHosts }, { resolveHost: options.resolveHost });
  } catch (error) {
    if (error instanceof FetchGuardError) {
      const code: ScreenshotErrorCode = error.code === "timeout" ? "timeout" : "blocked-url";
      const chain = error.redirectChain ?? [];
      const evidence: ScreenshotEvidenceEntry[] = chain.length > 0
        ? chain.map((entry) => ({ url: entry, status: null, note: error.message }))
        : [{ url, status: null, note: error.message }];
      return { ok: false, code, message: error.message, evidence, redirectChain: [...chain] };
    }
    return { ok: false, code: "blocked-url", message: errorMessage(error), evidence: [{ url, status: null, note: errorMessage(error) }], redirectChain: [] };
  }
  const validated = new URL(resolved.finalUrl);
  const pinArg = hostResolverRuleArg(validated.hostname, resolved.validatedIps);
  const hostResolverPinned = pinArg !== undefined;
  const pinNote = hostResolverPinned
    ? undefined
    : `DNS pin skipped for ${validated.hostname}: no validated IPv4 address (loopback, IP literal, or IPv6-only host)`;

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

  const width = clampInt(options.width, DEFAULT_WIDTH, 320, 2560);
  let height = clampInt(options.height, DEFAULT_HEIGHT, 200, 2160);
  const dark = options.dark ?? false;
  const fullPage = options.fullPage ?? false;
  let fullPageApplied = false;
  if (fullPage) {
    // Direct spawn has no full-page capture flag; a very tall window is the
    // only mechanism available, so the enlarged viewport is reported via
    // fullPageApplied rather than pretending to stitch a full page.
    height = Math.min(8000, Math.max(height, 4000));
    fullPageApplied = true;
  }
  const waitMs = clampInt(options.waitMs, DEFAULT_WAIT_MS, 0, 15000);
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;

  const dir = join(tmpdir(), "shadcn-registry-shots");
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: `Could not create screenshot temp directory ${dir}: ${errorMessage(error)}`,
    };
  }
  const pngPath = join(dir, `${randomUUID()}.png`);

  const argv: string[] = [
    chrome,
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--hide-scrollbars",
    "--force-device-scale-factor=1",
    `--window-size=${width}x${height}`,
    `--virtual-time-budget=${waitMs + 5000}`,
    // Chrome 159 ignores --force-prefers-color-scheme (matchMedia stays
    // light, captures byte-identical); --force-dark-mode is the flag that
    // actually flips prefers-color-scheme there (proven by dump-dom probe,
    // combined flags still match dark). Pass both for other builds.
    ...(dark
      ? ["--force-dark-mode", "--force-prefers-color-scheme=dark"]
      : []),
    ...(options.extraChromeArgs ?? []),
    ...(pinArg !== undefined ? [pinArg] : []),
    `--screenshot=${pngPath}`,
    "--",
    validated.href,
  ];

  let proc: ReturnType<typeof Bun.spawn>;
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
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: `Could not spawn Chrome (${chrome}) for ${validated.href}: ${message}`,
    };
  }

  const stderrPromise: Promise<string> = (async () => {
    try {
      if (proc.stderr && typeof proc.stderr !== "number")
        return await new Response(proc.stderr).text();
    } catch {
      // best effort diagnostics only
    }
    return "";
  })();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, timeoutMs);

  let exitCode: number;
  try {
    exitCode = await proc.exited;
  } catch (error) {
    clearTimeout(timer);
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: `Chrome process failed for ${validated.href}: ${errorMessage(error)}${snippet(await stderrPromise)}`,
    };
  } finally {
    clearTimeout(timer);
  }
  const stderr = await stderrPromise;

  if (timedOut) {
    return {
      ok: false,
      code: "timeout",
      message: `Chrome screenshot timed out after ${timeoutMs}ms for ${validated.href}${snippet(stderr)}`,
    };
  }

  let bytes: number;
  try {
    bytes = (await stat(pngPath)).size;
  } catch (error) {
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: `Chrome exited ${exitCode} without producing a PNG at ${pngPath} for ${validated.href} (${errorMessage(error)})${snippet(stderr)}`,
    };
  }

  if (bytes < PNG_MAGIC.length) {
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: `Chrome output at ${pngPath} is not a valid PNG (${bytes} bytes, exit ${exitCode}) for ${validated.href}${snippet(stderr)}`,
    };
  }

  let head: Buffer;
  try {
    const handle = await open(pngPath, "r");
    try {
      head = Buffer.alloc(PNG_MAGIC.length);
      await handle.read(head, 0, PNG_MAGIC.length, 0);
    } finally {
      await handle.close();
    }
  } catch (error) {
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: `Could not read Chrome output at ${pngPath} (${errorMessage(error)})${snippet(stderr)}`,
    };
  }

  const isPng = PNG_MAGIC.every((byte, index) => head[index] === byte);
  if (!isPng) {
    const hex = Array.from(head).map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
    return {
      ok: false,
      code: "screenshot-unavailable",
      message: `Chrome output at ${pngPath} is not a valid PNG (magic bytes ${hex}, ${bytes} bytes, exit ${exitCode}) for ${validated.href}${snippet(stderr)}`,
    };
  }

  // settled: Chrome exited cleanly and produced a substantive PNG within the
  // virtual-time budget. A valid PNG with a dirty exit is still returned,
  // flagged settled:false so the caller knows the frame may be mid-animation.
  const settled = exitCode === 0 && bytes > 1024;

  return {
    ok: true,
    value: {
      pngPath,
      bytes,
      // Only the vetted final URL was handed to Chrome.
      finalUrl: validated.href,
      redirectChain: [...resolved.redirectChain],
      hostResolverPinned,
      ...(pinNote !== undefined ? { pinNote } : {}),
      width,
      height,
      theme: dark ? "dark" : "light",
      settled,
      fullPageApplied,
    },
  };
}