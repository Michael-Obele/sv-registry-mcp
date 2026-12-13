import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { loadConfig } from "../src/config";
import { assertUrlAllowed } from "../src/fetch-guard";
import { findChrome, screenshot } from "../src/screenshot";

let server: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let port = 0;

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
      return new Response("missing", { status: 404 });
    },
  });
  port = server.port ?? 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  server.stop(true);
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