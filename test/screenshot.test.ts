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
let wsServer: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let secretBase = "";
let wsBase = "";
let port = 0;
let wsPort = 0;
const secretCounters = { secret: 0, pic: 0, swfetch: 0 };
const wsCounters = { upgrades: 0, messages: 0 };
const aSwReports: string[] = [];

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
  // Disallowed WebSocket host B: counts upgrades and messages.
  wsServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, ws) {
      if (ws.upgrade(request, { data: undefined })) return;
      return new Response("missing", { status: 404 });
    },
    websocket: {
      open() {
        wsCounters.upgrades += 1;
      },
      message(_ws, _message) {
        wsCounters.messages += 1;
      },
    },
  });
  wsPort = wsServer.port ?? 0;
  wsBase = "http://127.0.0.1:" + String(wsPort);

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
      if (pathname === "/swfetch") {
        secretCounters.swfetch += 1;
        return new Response("swfetch-ok", { headers: { "content-type": "text/plain" } });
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
      if (pathname === "/ws-page") {
        return new Response(
          "<!doctype html><html><body><h1>ws page</h1><script>try{const ws=new WebSocket('ws://127.0.0.1:" + String(wsPort) + "/ws');ws.onopen=()=>{try{ws.send('x');}catch(e){}};}catch(e){}</script></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/sw.js") {
        const swSource =
          "self.addEventListener('install',function(e){self.skipWaiting();});" +
          "self.addEventListener('activate',function(e){e.waitUntil(self.clients.claim());});" +
          "self.addEventListener('fetch',function(e){" +
          "var u=new URL(e.request.url);" +
          "if(u.pathname.indexOf('/swscope/')===0){e.respondWith((async function(){" +
          "try{var r=await fetch('" + secretBase + "/swfetch');return new Response('swfetch:'+r.status,{headers:{'content-type':'text/plain'}});}" +
          "catch(err){return new Response('swfetch:error',{headers:{'content-type':'text/plain'}});}" +
          "})());}});";
        return new Response(swSource, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      }
      if (pathname === "/sw-hit") {
        aSwReports.push(new URL(request.url).searchParams.get("state") ?? "");
        return new Response(null, { status: 204 });
      }
      if (pathname === "/sw-page") {
        const swPage =
          "<!doctype html><html><body><h1>sw page</h1><script>" +
          "(function(){" +
          "var reported=false;" +
          "async function report(state){if(reported)return;reported=true;try{await fetch('/sw-hit?state='+encodeURIComponent(state));}catch(e){}}" +
          "async function trigger(){var controlled=!!navigator.serviceWorker.controller;try{var r=await fetch('/swscope/probe');var txt=await r.text();await report('controlled='+controlled+' result='+txt);}catch(e){await report('controlled='+controlled+' result=fetch-error');}}" +
          "if('serviceWorker' in navigator){" +
          "navigator.serviceWorker.register('/sw.js').then(function(){" +
          "if(navigator.serviceWorker.controller){trigger();}" +
          "else{var onChange=function(){if(navigator.serviceWorker.controller){navigator.serviceWorker.removeEventListener('controllerchange',onChange);trigger();}};" +
          "navigator.serviceWorker.addEventListener('controllerchange',onChange);" +
          "setTimeout(function(){if(!reported){if(navigator.serviceWorker.controller){trigger();}else{report('controlled=false result=no-controller');}}},4000);}" +
          "}).catch(function(e){report('controlled=false result=register-error:'+e.message);});" +
          "}else{report('controlled=false result=no-sw-support');}" +
          "})();" +
          "</script></body></html>";
        return new Response(swPage, { headers: { "content-type": "text/html; charset=utf-8" } });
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
  wsServer.stop(true);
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
      expect(value.viewportWidth).toBe(800);
      expect(value.viewportHeight).toBe(600);
      expect(value.theme).toBe("light");
      expect(value.fullPageApplied).toBe(false);
      expect(value.finalUrl).toBe(`${baseUrl}/`);
      expect(value.settled).toBe(true);
      expect(value.blockedAttempts).toEqual([]);
      expect(value.bytes).toBeGreaterThan(1024);
      const bytes = await readFile(value.pngPath);
      expect(bytes.length).toBe(value.bytes);
      expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      // Reported dimensions are the actual PNG IHDR dimensions.
      expect(bytes.readUInt32BE(16)).toBe(value.width);
      expect(bytes.readUInt32BE(20)).toBe(value.height);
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
  test("argv tries CDP pipe first, then port=0 fallback, always via the egress proxy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-chrome-cap-"));
    const capture = join(dir, "argv.jsonl");
    const fake = writeFakeChrome(
      "#!/usr/bin/env bun\n" +
      "const { appendFileSync } = await import('node:fs');\n" +
      "appendFileSync(" + JSON.stringify(capture) + ", JSON.stringify(process.argv.slice(2)) + '\\n');\n",
    );
    const config = loadConfig({ overrides: { allowedHosts: ["127.0.0.1:" + String(port)], chromePath: fake } });
    const result = await screenshot(baseUrl + "/", config, { width: 800, height: 600, waitMs: 100 });
    // The fake never answers CDP (pipe or port), so both attempts fail.
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected screenshot-unavailable failure");
    expect(result.code).toBe("screenshot-unavailable");
    const lines = (await readFile(capture, "utf8")).trim().split("\n").filter((l) => l !== "");
    const invocations = lines.map((l) => JSON.parse(l) as string[]);
    expect(invocations.length).toBeGreaterThanOrEqual(1);
    const first = invocations[0] ?? [];
    // Pipe is tried first: no TCP debugging endpoint at all.
    expect(first).toContain("--remote-debugging-pipe");
    expect(first.some((a) => a.startsWith("--remote-debugging-port="))).toBe(false);
    // Fallback (when it runs) uses port=0 discovery, never a guessed port.
    const fallback = invocations.find((args) => args.some((a) => a.startsWith("--remote-debugging-port=")));
    if (fallback !== undefined) {
      expect(fallback).toContain("--remote-debugging-port=0");
      expect(fallback).toContain("--remote-debugging-address=127.0.0.1");
    }
    for (const args of invocations) {
      expect(args.some((a) => /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/.test(a))).toBe(true);
      expect(args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
      expect(args).toContain("--proxy-bypass-list=<-loopback>");
      expect(args[args.length - 1]).toBe("about:blank");
      expect(args[0]).toContain("--headless");
      expect(args.filter((a) => a === "--")).toHaveLength(0);
      expect(args.some((a) => a.startsWith("--screenshot="))).toBe(false);
      expect(args.some((a) => a.startsWith("--host-resolver-rules"))).toBe(false);
      expect(args.some((a) => a.startsWith("--virtual-time-budget"))).toBe(false);
    }
  }, 30_000);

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


describe("screenshot lanes CDP Fetch cannot see (egress proxy)", () => {
  chromeTest("WebSocket to a disallowed host never reaches it", async () => {
    wsCounters.upgrades = 0;
    wsCounters.messages = 0;
    const result = await screenshot(baseUrl + "/ws-page", loopbackConfig(), { width: 800, height: 600, waitMs: 1500 });
    expect(wsCounters.upgrades).toBe(0);
    expect(wsCounters.messages).toBe(0);
    const attempts = result.ok ? result.value.blockedAttempts : (result.blockedAttempts ?? []);
    expect(attempts.some((a) => a.url.includes(String(wsPort)))).toBe(true);
    expect(attempts.some((a) => a.kind === "proxy")).toBe(true);
  }, 30_000);

  chromeTest("service-worker fetch to a disallowed host never reaches it", async () => {
    secretCounters.swfetch = 0;
    aSwReports.length = 0;
    const result = await screenshot(baseUrl + "/sw-page", loopbackConfig(), { width: 800, height: 600, waitMs: 6000 });
    // The invariant: B saw zero service-worker fetches.
    expect(secretCounters.swfetch).toBe(0);
    if (!result.ok) throw new Error("sw screenshot failed: " + result.code + ": " + result.message);
    // A-side report notes the SW-active status. If headless Chrome policy
    // prevented registration in some environment, B==0 above still holds
    // and the report says so; when the SW did run, its fetch to B must be
    // among the recorded blocked attempts.
    const report = aSwReports.join(" | ");
    if (report.includes("controlled=true")) {
      expect(report).toContain("swfetch:");
      const attempts = result.value.blockedAttempts;
      expect(
        attempts.some((a) => a.url.includes("/swfetch") || a.url.includes(secretBase)),
      ).toBe(true);
    }
  }, 45_000);
});

describe("screenshot fullPage smoke", () => {
  chromeTest("fullPage=true reports fullPageApplied with substantive PNG", async () => {
    const result = await screenshot(`${baseUrl}/`, loopbackConfig(), { width: 800, height: 600, fullPage: true, waitMs: 500 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`screenshot failed: ${result.code}: ${result.message}`);
    expect(result.value.fullPageApplied).toBe(true);
    expect(result.value.bytes).toBeGreaterThan(1024);
    expect(result.value.viewportWidth).toBe(800);
    expect(result.value.viewportHeight).toBe(600);
    const pngBytes = await readFile(result.value.pngPath);
    expect(pngBytes.readUInt32BE(16)).toBe(result.value.width);
    expect(pngBytes.readUInt32BE(20)).toBe(result.value.height);
  }, 30_000);
});