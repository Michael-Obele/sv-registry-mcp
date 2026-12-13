import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { assertUrlAllowed } from "../src/fetch-guard";
import { findChrome, screenshot } from "../src/screenshot";

let server: ReturnType<typeof Bun.serve>;
let secretServer: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let secretBase = "";
let port = 0;
const secretCounters = { secret: 0, pic: 0 };

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const PAGE = [
  "<!doctype html>",
  '<html lang="en"><head><meta charset="utf-8">',
  '<meta name="color-scheme" content="light dark">',
  "<title>screenshot fixture</title><style>",
  "html{color-scheme:light dark}",
  "body{margin:0;font-family:sans-serif;background:#ffffff;color:#111111}",
  ".hero{height:260px;background:linear-gradient(90deg,#e11d48,#f59e0b,#22c55e,#3b82f6)}",
  ".blocks{display:flex;gap:8px;padding:8px}",
  ".block{flex:1;height:220px}",
  ".b1{background:#dc2626}.b2{background:#16a34a}.b3{background:#2563eb}.b4{background:#9333ea}",
  "@media (prefers-color-scheme: dark){body{background:#000000;color:#f5f5f5}}",
  "</style></head><body>",
  '<div class="hero"></div>',
  "<h1>Screenshot fixture heading</h1>",
  "<p>Colourful blocks, a gradient hero and text, so a real capture is a substantive PNG.</p>",
  '<div class="blocks"><div class="block b1"></div><div class="block b2"></div><div class="block b3"></div><div class="block b4"></div></div>',
  "</body></html>",
].join("");

beforeAll(() => {
  // Disallowed host B: must never receive a request when A is allowlisted.
  secretServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/secret") {
        secretCounters.secret += 1;
        return new Response(PAGE, { headers: { "content-type": "text/html" } });
      }
      if (pathname === "/pic") {
        secretCounters.pic += 1;
        return new Response(TINY_PNG, { headers: { "content-type": "image/png" } });
      }
      return new Response("missing", { status: 404 });
    },
  });
  secretBase = `http://127.0.0.1:${secretServer.port ?? 0}`;

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/") {
        return new Response(PAGE, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname === "/redir") {
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      }
      if (pathname === "/redir-ok") {
        return new Response(null, { status: 302, headers: { location: "/ok" } });
      }
      if (pathname === "/ok") {
        return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (pathname === "/sneaky") {
        if (request.method === "HEAD") {
          return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        return new Response(null, { status: 302, headers: { location: `${secretBase}/secret` } });
      }
      if (pathname === "/sneaky-ua") {
        const ua = request.headers.get("user-agent") ?? "";
        if (ua.includes("HeadlessChrome")) {
          return new Response(null, { status: 302, headers: { location: `${secretBase}/secret` } });
        }
        return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (pathname === "/meta") {
        return new Response(
          `<!doctype html><html><head><meta http-equiv="refresh" content="0; url=${secretBase}/secret"></head><body><h1>meta refresh page</h1></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/subresource") {
        return new Response(
          `<!doctype html><html><body><h1>subresource page</h1><img src="${secretBase}/pic" alt="blocked"></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("missing", { status: 404 });
    },
  });
  port = server.port ?? 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  server.stop(true);
  secretServer.stop(true);
});

function loopbackConfig() {
  return loadConfig({ overrides: { allowedHosts: [`127.0.0.1:${port}`] } });
}

const hasChrome = findChrome({}) !== null;
// Run the real-Chrome tests only when a browser exists on this machine.
const chromeTest = (hasChrome ? test : test.skip) as typeof test;

describe("assertUrlAllowed (fetch-guard helper)", () => {
  test("allows the loopback fixture when allowlisted", async () => {
    const url = await assertUrlAllowed(`${baseUrl}/`, loopbackConfig());
    expect(url.href).toBe(`${baseUrl}/`);
  });

  test("blocks the metadata IP literal without DNS", async () => {
    let error: unknown;
    try {
      await assertUrlAllowed("https://169.254.169.254/latest/meta-data/", undefined, async () => {
        throw new Error("DNS must not be called");
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe("blocked-url");
  });
});

describe("screenshot blocked and missing-browser cases", () => {
  test("nonexistent chromePath returns browser-missing naming the env var", async () => {
    const config = loadConfig({
      overrides: {
        allowedHosts: [`127.0.0.1:${port}`],
        chromePath: "/nonexistent/shadcn-no-such-chrome",
      },
    });
    const result = await screenshot(`${baseUrl}/`, config, { waitMs: 100 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected browser-missing failure");
    expect(result.code).toBe("browser-missing");
    expect(result.message).toContain("SHADCN_REGISTRY_CHROME_PATH");
  });

  test("cloud metadata IP returns blocked-url", async () => {
    const result = await screenshot("http://169.254.169.254/", loopbackConfig(), {
      resolveHost: async () => {
        throw new Error("DNS must not be called for a blocked URL");
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected blocked-url failure");
    expect(result.code).toBe("blocked-url");
  });

  test("credential-bearing URL returns blocked-url", async () => {
    const result = await screenshot("https://user:pass@example.com/", loopbackConfig(), {
      resolveHost: async () => {
        throw new Error("DNS must not be called for a credential URL");
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected blocked-url failure");
    expect(result.code).toBe("blocked-url");
  });
});

describe("screenshot with a real Chrome", () => {
  chromeTest(
    "returns a PNG with magic bytes and more than 1024 bytes for the local page",
    async () => {
      const result = await screenshot(`${baseUrl}/`, loopbackConfig(), {
        width: 800,
        height: 600,
        waitMs: 500,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`screenshot failed: ${result.code}: ${result.message}`);
      const value = result.value;
      expect(value.width).toBe(800);
      expect(value.height).toBe(600);
      expect(value.theme).toBe("light");
      expect(value.fullPageApplied).toBe(false);
      expect(value.finalUrl).toBe(`${baseUrl}/`);
      expect(value.settled).toBe(true);
      expect(value.blockedAttempts).toEqual([]);
      expect(value.bytes).toBeGreaterThan(1024);
      const bytes = await readFile(value.pngPath);
      expect(bytes.length).toBe(value.bytes);
      expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    },
    30_000,
  );

  chromeTest(
    "dark=true produces different bytes than light",
    async () => {
      const config = loopbackConfig();
      const light = await screenshot(`${baseUrl}/`, config, {
        width: 800,
        height: 600,
        waitMs: 500,
      });
      if (!light.ok) throw new Error(`light screenshot failed: ${light.code}: ${light.message}`);
      const dark = await screenshot(`${baseUrl}/`, config, {
        width: 800,
        height: 600,
        dark: true,
        waitMs: 500,
      });
      if (!dark.ok) throw new Error(`dark screenshot failed: ${dark.code}: ${dark.message}`);
      expect(dark.value.theme).toBe("dark");
      expect(dark.value.bytes).toBeGreaterThan(1024);
      const lightBytes = await readFile(light.value.pngPath);
      const darkBytes = await readFile(dark.value.pngPath);
      expect(Buffer.compare(lightBytes, darkBytes)).not.toBe(0);
    },
    30_000,
  );
});

describe("screenshot redirect interception", () => {
  chromeTest("redirect to the metadata IP returns blocked-url with evidence", async () => {
    const result = await screenshot(`${baseUrl}/redir`, loopbackConfig(), { width: 800, height: 600, waitMs: 100 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected blocked-url failure");
    expect(result.code).toBe("blocked-url");
    expect(result.blockedAttempts?.some((a) => a.url.includes("169.254.169.254"))).toBe(true);
    expect(result.evidence?.length).toBeGreaterThan(0);
  }, 30_000);

  chromeTest("same-host redirect succeeds and finalUrl ends /ok", async () => {
    const result = await screenshot(`${baseUrl}/redir-ok`, loopbackConfig(), { width: 800, height: 600, waitMs: 500 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`screenshot failed: ${result.code}: ${result.message}`);
    expect(result.value.finalUrl.endsWith("/ok")).toBe(true);
    expect(result.value.blockedAttempts).toEqual([]);
  }, 30_000);

  test("disallowed extraChromeArgs throws TypeError", async () => {
    let caught: unknown;
    try {
      await screenshot(`${baseUrl}/`, loopbackConfig(), { extraChromeArgs: ["--no-sandbox"] });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(TypeError);
  });

  test("allowed extraChromeArgs patterns pass validation (browser-missing path)", async () => {
    const config = loadConfig({ overrides: { allowedHosts: [`127.0.0.1:${port}`], chromePath: "/nonexistent/no-chrome-here" } });
    const result = await screenshot(`${baseUrl}/`, config, { extraChromeArgs: ["--force-device-scale-factor=2", "--enable-features=Foo,Bar"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected browser-missing failure");
    expect(result.code).toBe("browser-missing");
  });
});

function writeFakeChrome(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-chrome-"));
  const path = join(dir, "fake-chrome");
  writeFileSync(path, source);
  chmodSync(path, 0o755);
  return path;
}

describe("screenshot with a fake Chrome", () => {
  test("argv carries CDP port flags with about:blank last and no screenshot or pin flags", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-chrome-cap-"));
    const capture = join(dir, "argv.json");
    const fake = writeFakeChrome(
      "#!/usr/bin/env bun\n" +
      `await Bun.write(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)));\n`,
    );
    const config = loadConfig({ overrides: { allowedHosts: [`127.0.0.1:${port}`], chromePath: fake } });
    const result = await screenshot(`${baseUrl}/`, config, { width: 800, height: 600, waitMs: 100 });
    // The fake never opens a DevTools port, so launching fails after one retry.
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected screenshot-unavailable failure");
    expect(result.code).toBe("screenshot-unavailable");
    const args = JSON.parse(await readFile(capture, "utf8")) as string[];
    expect(args.some((a) => a.startsWith("--remote-debugging-port="))).toBe(true);
    expect(args).toContain("--remote-debugging-address=127.0.0.1");
    expect(args[args.length - 1]).toBe("about:blank");
    expect(args[0]).toContain("--headless");
    expect(args.filter((a) => a === "--")).toHaveLength(0);
    expect(args.some((a) => a.startsWith("--screenshot="))).toBe(false);
    expect(args.some((a) => a.startsWith("--host-resolver-rules"))).toBe(false);
    expect(args.some((a) => a.startsWith("--virtual-time-budget"))).toBe(false);
  }, 15_000);

  test("sleeping fake Chrome times out", async () => {
    const fake = writeFakeChrome("#!/usr/bin/env bun\nawait Bun.sleep(60000);\n");
    const config = loadConfig({ overrides: { allowedHosts: [`127.0.0.1:${port}`], chromePath: fake } });
    const result = await screenshot(`${baseUrl}/`, config, { waitMs: 100, timeoutMs: 300 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected timeout failure");
    expect(result.code).toBe("timeout");
  }, 15_000);
});

describe("screenshot in-browser interception", () => {
  chromeTest("method-sensitive redirect never reaches the disallowed host", async () => {
    secretCounters.secret = 0;
    const result = await screenshot(`${baseUrl}/sneaky`, loopbackConfig(), { width: 800, height: 600, waitMs: 500 });
    expect(secretCounters.secret).toBe(0);
    const attempts = result.ok ? result.value.blockedAttempts : (result.blockedAttempts ?? []);
    expect(attempts.some((a) => a.url === `${secretBase}/secret`)).toBe(true);
    if (result.ok) expect(result.value.finalUrl.startsWith(baseUrl)).toBe(true);
  }, 30_000);

  chromeTest("UA-sensitive redirect never reaches the disallowed host", async () => {
    secretCounters.secret = 0;
    const result = await screenshot(`${baseUrl}/sneaky-ua`, loopbackConfig(), { width: 800, height: 600, waitMs: 500 });
    expect(secretCounters.secret).toBe(0);
    const attempts = result.ok ? result.value.blockedAttempts : (result.blockedAttempts ?? []);
    expect(attempts.some((a) => a.url === `${secretBase}/secret`)).toBe(true);
    if (result.ok) expect(result.value.finalUrl.startsWith(baseUrl)).toBe(true);
  }, 30_000);

  chromeTest("meta refresh to a disallowed host is blocked and finalUrl stays on A", async () => {
    secretCounters.secret = 0;
    const result = await screenshot(`${baseUrl}/meta`, loopbackConfig(), { width: 800, height: 600, waitMs: 800 });
    expect(secretCounters.secret).toBe(0);
    if (!result.ok) throw new Error(`meta screenshot failed: ${result.code}: ${result.message}`);
    expect(result.value.finalUrl).toBe(`${baseUrl}/meta`);
    expect(result.value.blockedAttempts.some((a) => a.url === `${secretBase}/secret`)).toBe(true);
  }, 30_000);

  chromeTest("subresource to a disallowed host is blocked and the screenshot succeeds", async () => {
    secretCounters.pic = 0;
    const result = await screenshot(`${baseUrl}/subresource`, loopbackConfig(), { width: 800, height: 600, waitMs: 500 });
    expect(secretCounters.pic).toBe(0);
    if (!result.ok) throw new Error(`subresource screenshot failed: ${result.code}: ${result.message}`);
    expect(result.value.finalUrl).toBe(`${baseUrl}/subresource`);
    expect(result.value.blockedAttempts.some((a) => a.url === `${secretBase}/pic`)).toBe(true);
    expect(result.value.bytes).toBeGreaterThan(1024);
  }, 30_000);
});

describe("screenshot fullPage smoke", () => {
  chromeTest("fullPage=true reports fullPageApplied with substantive PNG", async () => {
    const result = await screenshot(`${baseUrl}/`, loopbackConfig(), { width: 800, height: 600, fullPage: true, waitMs: 500 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`screenshot failed: ${result.code}: ${result.message}`);
    expect(result.value.fullPageApplied).toBe(true);
    expect(result.value.bytes).toBeGreaterThan(1024);
  }, 30_000);
});