import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { clearItemCache, fetchItem } from "../src/item";
import {
  DEFAULT_DISCOVER_MAX_PROBES,
  clearRegistryCache,
  discover,
  fetchIndex,
  itemUrlFor,
  search,
  type Result,
} from "../src/registry";

// Offline tests against local Bun.serve registries backed by recorded fixtures.
// No live network: every server is loopback and allowlisted in the test config.

let svServer: ReturnType<typeof Bun.serve>;
let officialServer: ReturnType<typeof Bun.serve>;
let directoryServer: ReturnType<typeof Bun.serve>;
let itemOnlyServer: ReturnType<typeof Bun.serve>;
let notFoundServer: ReturnType<typeof Bun.serve>;
let subServer: ReturnType<typeof Bun.serve>;
let pageServer: ReturnType<typeof Bun.serve>;

let svBase = "";
let officialBase = "";
let directoryBase = "";
let itemOnlyBase = "";
let notFoundBase = "";
let subBase = "";
let pageBase = "";

let svIndexText = "";
let svItemText = "";
let officialIndexText = "";
let officialButtonText = "";
let svIndexCount = 0;
let itemOnlyHits = 0;
let svIndexHits = 0;
let notFoundHits = 0;
let officialIndexCount = 0;

function testConfig() {
  return loadConfig({ overrides: { allowedHosts: ["127.0.0.1"] } });
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok result, got ${result.code}: ${result.message}`);
  }
  return result.value;
}

beforeAll(async () => {
  const fixturesDir = join(import.meta.dir, "fixtures");
  svIndexText = await Bun.file(join(fixturesDir, "sv-index.json")).text();
  svItemText = await Bun.file(join(fixturesDir, "sv-item.json")).text();
  officialIndexText = await Bun.file(join(fixturesDir, "official-index.json")).text();
  officialButtonText = await Bun.file(join(fixturesDir, "official-button.json")).text();
  svIndexCount = (JSON.parse(svIndexText) as unknown[]).length;
  officialIndexCount = (JSON.parse(officialIndexText) as unknown[]).length;

  // (a) sv-shaped server: /r/index.json plus /r/{name}.json items.
  svServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/r/index.json") {
        svIndexHits += 1;
        return new Response(svIndexText, { headers: { "content-type": "application/json" } });
      }
      if (pathname === "/r/animated-background.json") {
        return new Response(svItemText, { headers: { "content-type": "application/json" } });
      }
      if (pathname.startsWith("/r/") && pathname.endsWith(".json")) {
        const name = pathname.slice("/r/".length, -".json".length);
        return Response.json({
          name,
          type: "registry:block",
          files: [{ content: "// fixture item", target: "component.ts", type: "registry:component" }],
        });
      }
      return new Response("missing", { status: 404 });
    },
  });
  svBase = `http://127.0.0.1:${svServer.port ?? 0}`;

  // (b) official-shaped server: /registry/index.json plus /registry/button.json.
  officialServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/registry/index.json") {
        return new Response(officialIndexText, { headers: { "content-type": "application/json" } });
      }
      if (pathname === "/registry/button.json") {
        return new Response(officialButtonText, { headers: { "content-type": "application/json" } });
      }
      return new Response("missing", { status: 404 });
    },
  });
  officialBase = `http://127.0.0.1:${officialServer.port ?? 0}`;

  // (c) directory server linking out to (a) and (b); it is not itself a registry.
  directoryServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/") {
        return new Response(
          `<!doctype html><html><body><a href="${svBase}">sv animations</a><a href="${officialBase}">official</a><a href="/about">about</a></body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      return new Response("missing", { status: 404 });
    },
  });
  directoryBase = `http://127.0.0.1:${directoryServer.port ?? 0}`;

  // Item-only server: no index anywhere, one item at /r/custom.json.
  itemOnlyServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/r/custom.json") {
        itemOnlyHits += 1;
        return Response.json({
          name: "custom",
          title: "Custom",
          type: "registry:ui",
          files: [{ content: "export {};", target: "custom.ts", type: "registry:component" }],
        });
      }
      return new Response("missing", { status: 404 });
    },
  });
  itemOnlyBase = `http://127.0.0.1:${itemOnlyServer.port ?? 0}`;

  // 404 server: nothing verifies anywhere.
  notFoundServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      notFoundHits += 1;
      return new Response("nope", { status: 404 });
    },
  });
  notFoundBase = `http://127.0.0.1:${notFoundServer.port ?? 0}`;

  // Subpath registry mounted under /sub.
  subServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/sub/r/index.json") {
        return Response.json([{ name: "subitem", title: "Sub Item", type: "registry:component", relativeUrl: "subitem.json" }]);
      }
      if (pathname === "/sub/r/subitem.json") {
        return Response.json({ name: "subitem", title: "Sub Item", type: "registry:component", files: [{ content: "// sub\n", target: "sub.ts", type: "registry:component" }] });
      }
      return new Response("missing", { status: 404 });
    },
  });
  subBase = `http://127.0.0.1:${subServer.port ?? 0}`;

  // Page linking many same-origin .json candidates (all 404).
  pageServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/") {
        const links = Array.from({ length: 15 }, (_u, i) => `<a href="/c${i}.json">c${i}</a>`).join("");
        return new Response(`<!doctype html><html><body>${links}</body></html>`, { headers: { "content-type": "text/html" } });
      }
      return new Response("missing", { status: 404 });
    },
  });
  pageBase = `http://127.0.0.1:${pageServer.port ?? 0}`;
});

afterAll(() => {
  svServer.stop(true);
  officialServer.stop(true);
  directoryServer.stop(true);
  itemOnlyServer.stop(true);
  notFoundServer.stop(true);
  subServer.stop(true);
  pageServer.stop(true);
});

describe("discover", () => {
  test("finds the r-index shape on the sv-shaped server", async () => {
    const result = unwrap(await discover(svBase, testConfig()));
    expect(result.shape).toBe("r-index");
    expect(result.base).toBe(svBase);
    expect(result.indexUrl).toBe(`${svBase}/r/index.json`);
    expect(result.count).toBe(svIndexCount);
    expect(result.evidence.some((e) => e.url === `${svBase}/r/index.json` && e.status === 200)).toBe(true);
  });

  test("finds the official-index shape on the official-shaped server", async () => {
    const result = unwrap(await discover(officialBase, testConfig()));
    expect(result.shape).toBe("official-index");
    expect(result.base).toBe(officialBase);
    expect(result.indexUrl).toBe(`${officialBase}/registry/index.json`);
    expect(result.count).toBe(officialIndexCount);
    expect(result.evidence.some((e) => e.url === `${officialBase}/r/index.json` && e.status === 404)).toBe(true);
  });

  test("names a linking page a directory with candidate bases", async () => {
    const result = unwrap(await discover(directoryBase, testConfig()));
    expect(result.shape).toBe("directory");
    expect(result.indexUrl).toBeUndefined();
    expect(result.candidateBases).toBeDefined();
    const candidates = result.candidateBases ?? [];
    expect(candidates).toContainEqual({
      base: svBase,
      indexUrl: `${svBase}/r/index.json`,
      shape: "r-index",
      count: svIndexCount,
    });
    expect(candidates).toContainEqual({
      base: officialBase,
      indexUrl: `${officialBase}/registry/index.json`,
      shape: "official-index",
      count: officialIndexCount,
    });
  });

  test("returns item-only for an item URL whose origin has no index", async () => {
    const itemUrl = `${itemOnlyBase}/r/custom.json`;
    const result = unwrap(await discover(itemUrl, testConfig()));
    expect(result.shape).toBe("item-only");
    expect(result.base).toBe(itemOnlyBase);
    expect(result.itemUrl).toBe(itemUrl);
    expect(result.indexUrl).toBeUndefined();
  });

  test("returns not-a-registry with evidence for a 404 server", async () => {
    const result = await discover(notFoundBase, testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("not-a-registry");
    const triedUrls = (result.evidence ?? []).map((e) => e.url);
    expect(triedUrls).toContain(`${notFoundBase}/r/index.json`);
    expect(triedUrls).toContain(`${notFoundBase}/registry/index.json`);
    expect(triedUrls).toContain(`${notFoundBase}/r/registry.json`);
    expect(triedUrls).toContain(`${notFoundBase}/registry.json`);
    expect(triedUrls).toContain(`${notFoundBase}/`);
    for (const entry of result.evidence ?? []) {
      expect(entry.status).toBe(404);
      expect(entry.note.length).toBeGreaterThan(0);
    }
  });

  test("rejects an invalid URL with blocked-url evidence", async () => {
    const result = await discover("not a url", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("blocked-url");
  });
});

describe("fetchIndex", () => {
  test("normalizes sv entries, tolerating missing dependencies", async () => {
    const index = unwrap(await fetchIndex(svBase, testConfig()));
    expect(index.shape).toBe("r-index");
    expect(index.base).toBe(svBase);
    expect(index.indexUrl).toBe(`${svBase}/r/index.json`);
    expect(index.sourceUrl).toBe(index.indexUrl);
    expect(index.count).toBe(svIndexCount);
    expect(Number.isNaN(Date.parse(index.fetchedAt))).toBe(false);

    const first = index.entries.find((e) => e.name === "animated-background");
    expect(first).toBeDefined();
    expect(first?.title).toBe("Animated Background");
    expect(first?.dependencies).toContain("motion-sv");
    expect(first?.categories).toContain("background");
    expect(first?.relativeUrl).toBe("animated-background.json");
    expect(first?.sourceUrl).toBe(index.indexUrl);

    // Recorded fixture omits `dependencies` on this entry; normalizer defaults to [].
    const gradient = index.entries.find((e) => e.name === "animated-gradient-text");
    expect(gradient).toBeDefined();
    expect(gradient?.dependencies).toEqual([]);
    expect(gradient?.categories).toContain("gradient");
  });

  test("normalizes official entries, defaulting title to name", async () => {
    const index = unwrap(await fetchIndex(officialBase, testConfig()));
    expect(index.shape).toBe("official-index");
    expect(index.count).toBe(officialIndexCount);
    const button = index.entries.find((e) => e.name === "button");
    expect(button).toBeDefined();
    expect(button?.title).toBe("button");
    expect(button?.description).toBeUndefined();
    expect(button?.dependencies).toEqual([]);
    expect(button?.categories).toEqual([]);
    expect(button?.registryDependencies).toEqual([]);
    expect(button?.relativeUrl).toBe("button.json");
  });

  test("accepts a direct index URL", async () => {
    const index = unwrap(await fetchIndex(`${svBase}/r/index.json`, testConfig()));
    expect(index.count).toBe(svIndexCount);
    expect(index.indexUrl).toBe(`${svBase}/r/index.json`);
  });

  test("serves repeat fetches from the TTL cache", async () => {
    const first = unwrap(await fetchIndex(svBase, testConfig()));
    const second = unwrap(await fetchIndex(svBase, testConfig()));
    expect(second.fetchedAt).toBe(first.fetchedAt);
    expect(second.count).toBe(first.count);
  });

  test("refuses a directory base with candidate bases named in the message", async () => {
    const result = await fetchIndex(directoryBase, testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("not-a-registry");
    expect(result.message).toContain(svBase);
    expect((result.evidence ?? []).length).toBeGreaterThan(0);
  });
});

describe("search", () => {
  test("ranks animated-gradient-text in the top 3 for 'gradient text'", async () => {
    const hits = unwrap(await search(svBase, "gradient text", {}, testConfig()));
    expect(hits.length).toBeGreaterThan(0);
    const names = hits.map((h) => h.entry.name);
    expect(names.indexOf("animated-gradient-text")).toBeLessThan(3);
    expect(names[0]).toBe("animated-gradient-text");
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1]?.score ?? 0).toBeGreaterThanOrEqual(hits[i]?.score ?? 0);
    }
  });

  test("scores an exact name match at 100", async () => {
    const hits = unwrap(await search(svBase, "animated-gradient-text", {}, testConfig()));
    expect(hits[0]?.entry.name).toBe("animated-gradient-text");
    expect(hits[0]?.score).toBe(100);
  });

  test("filters by type", async () => {
    const blocks = unwrap(await search(svBase, "gradient", { type: "registry:block" }, testConfig()));
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.every((h) => h.entry.type === "registry:block")).toBe(true);
    const ui = unwrap(await search(svBase, "gradient", { type: "registry:ui" }, testConfig()));
    expect(ui).toEqual([]);
  });

  test("respects the limit", async () => {
    const hits = unwrap(await search(svBase, "gradient", { limit: 2 }, testConfig()));
    expect(hits).toHaveLength(2);
  });
});

describe("itemUrlFor", () => {
  test("builds r-index URLs from relativeUrl", () => {
    expect(itemUrlFor(svBase, "r-index", { name: "animated-background", relativeUrl: "animated-background.json" })).toBe(
      `${svBase}/r/animated-background.json`,
    );
  });

  test("builds r-index URLs from the name when relativeUrl is absent", () => {
    expect(itemUrlFor(`${svBase}/`, "r-index", { name: "foo" })).toBe(`${svBase}/r/foo.json`);
    expect(itemUrlFor(svBase, "r-index", { name: "foo", relativeUrl: "/r/foo.json" })).toBe(`${svBase}/r/foo.json`);
  });

  test("prefers relativeUrl for official-index, else builds from the name", () => {
    expect(itemUrlFor(officialBase, "official-index", { name: "button", relativeUrl: "ignored.json" })).toBe(
      `${officialBase}/registry/ignored.json`,
    );
    expect(itemUrlFor(officialBase, "official-index", { name: "button" })).toBe(
      `${officialBase}/registry/button.json`,
    );
  });
});

describe("subpath registries", () => {
  test("discover finds the /sub r-index with base path /sub", async () => {
    const result = unwrap(await discover(`${subBase}/sub`, testConfig()));
    expect(result.shape).toBe("r-index");
    expect(result.base).toBe(`${subBase}/sub`);
    expect(result.indexUrl).toBe(`${subBase}/sub/r/index.json`);
  });

  test("fetchIndex and fetchItem work under /sub", async () => {
    clearItemCache();
    const index = unwrap(await fetchIndex(`${subBase}/sub`, testConfig()));
    expect(index.base).toBe(`${subBase}/sub`);
    const item = unwrap(await fetchItem(`${subBase}/sub`, "subitem", testConfig()));
    expect(item.name).toBe("subitem");
    expect(item.sourceUrl).toBe(`${subBase}/sub/r/subitem.json`);
  });
});

describe("discover probe budget", () => {
  test("maxProbes truncation adds probe-budget-exhausted evidence", async () => {
    const result = await discover(pageBase + "/?p=1", testConfig(), { maxProbes: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect((result.evidence ?? []).some((e) => e.note === "probe-budget-exhausted")).toBe(true);
  });

  test("elapsed deadline adds probe-budget-exhausted evidence", async () => {
    const result = await discover(pageBase + "/?p=2", testConfig(), { deadlineMs: -1 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect((result.evidence ?? []).some((e) => e.note === "probe-budget-exhausted")).toBe(true);
  });

  test("fetchIndex total probe hits on a deep 404 path stay within the shared budget", async () => {
    clearRegistryCache();
    notFoundHits = 0;
    const result = await fetchIndex(`${notFoundBase}/a/b/c/d/e`, testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("not-a-registry");
    // Counting: every GET to the 404 server counts. fetchIndex probes the
    // 24 distinct index candidates (5 prefixes x 4 paths + 4 root paths)
    // once; discover() then reuses the same budget and tried set and adds
    // only the single page fetch: 25 hits, within the default budget of 40.
    expect(notFoundHits).toBeLessThanOrEqual(DEFAULT_DISCOVER_MAX_PROBES);
    expect(notFoundHits).toBe(25);
  });
  test("same-origin .json candidates are capped at 10 by default", async () => {
    const result = await discover(pageBase, testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    const urls = (result.evidence ?? []).map((e) => e.url);
    expect(urls).toContain(`${pageBase}/c0.json`);
    expect(urls).not.toContain(`${pageBase}/c14.json`);
    expect((result.evidence ?? []).some((e) => e.note === "probe-budget-exhausted")).toBe(true);
  });
});

describe("discover cache fingerprint", () => {
  test("a tiny maxPageBytes config does not reuse a larger-cap cached discovery", async () => {
    clearRegistryCache();
    svIndexHits = 0;
    const first = unwrap(await discover(svBase, testConfig()));
    expect(first.shape).toBe("r-index");
    const hitsAfterFirst = svIndexHits;
    expect(hitsAfterFirst).toBeGreaterThan(0);
    const tiny = loadConfig({ overrides: { allowedHosts: ["127.0.0.1"], maxPageBytes: 10 } });
    const second = unwrap(await discover(svBase, tiny));
    expect(second.shape).toBe("r-index");
    expect(svIndexHits).toBeGreaterThan(hitsAfterFirst);
  });
  test("a tiny maxItemBytes config does not reuse a larger-cap cached direct-.json discovery", async () => {
    clearRegistryCache();
    itemOnlyHits = 0;
    const itemUrl = `${itemOnlyBase}/r/custom.json`;
    const first = unwrap(await discover(itemUrl, testConfig()));
    expect(first.shape).toBe("item-only");
    const hitsAfterFirst = itemOnlyHits;
    expect(hitsAfterFirst).toBeGreaterThan(0);
    const tiny = loadConfig({ overrides: { allowedHosts: ["127.0.0.1"], maxItemBytes: 10 } });
    const second = unwrap(await discover(itemUrl, tiny));
    expect(second.shape).toBe("item-only");
    // Fingerprint miss: the tiny-cap config must refetch, not reuse.
    expect(itemOnlyHits).toBeGreaterThan(hitsAfterFirst);
  });
  test("a different allowedHosts config does not reuse the cached discovery", async () => {
    const first = unwrap(await discover(svBase, testConfig()));
    expect(first.shape).toBe("r-index");
    const other = loadConfig({ overrides: { allowedHosts: ["other.example"] } });
    const second = await discover(svBase, other);
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("expected failure for non-allowlisted config");
    expect(second.code).toBe("not-a-registry");
  });
});
