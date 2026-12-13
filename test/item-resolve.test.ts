import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig, type RegistryConfig } from "../src/config";
import { clearItemCache, fetchItem, fetchItemFromUrl } from "../src/item";
import { renderInstallCommand, resolveItem } from "../src/resolve";
import type { Result } from "../src/registry";

// Offline tests for fetchItem / resolveItem against local Bun.serve
// registries. No live network: every server is loopback and allowlisted.

const servers: Array<ReturnType<typeof Bun.serve>> = [];

let svBase = "";
let officialBase = "";
let aBase = "";
let bBase = "";
let namespaceBase = "";
let cycleBase = "";
let brokenBase = "";
let diamondBase = "";
let fallbackBase = "";

let svItemText = "";
let svItemFixture: { files: Array<{ content: string; target: string }> } | null = null;

function testConfig(overrides: Partial<RegistryConfig> = {}): RegistryConfig {
  return loadConfig({
    overrides: { allowedHosts: ["127.0.0.1"], ...overrides },
  });
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error("expected ok result, got " + result.code + ": " + result.message);
  }
  return result.value;
}

function makeItem(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    title: name,
    type: "registry:component",
    dependencies: [],
    devDependencies: [],
    registryDependencies: [],
    files: [{ content: "// " + name + "\n", type: "registry:component", target: name + ".ts" }],
    ...extra,
  };
}

function makeRServer(items: Map<string, Record<string, unknown>>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/r/index.json") {
        return Response.json(
          [...items.entries()].map(([key, item]) => ({
            name: key,
            title: typeof item.title === "string" ? item.title : key,
            type: typeof item.type === "string" ? item.type : "registry:component",
            relativeUrl: key + ".json",
            dependencies: Array.isArray(item.dependencies) ? item.dependencies : [],
            registryDependencies: Array.isArray(item.registryDependencies)
              ? item.registryDependencies
              : [],
          })),
        );
      }
      if (pathname.startsWith("/r/") && pathname.endsWith(".json")) {
        const key = pathname.slice("/r/".length, -".json".length);
        const item = items.get(key);
        if (item === undefined) return new Response("missing", { status: 404 });
        return Response.json(item);
      }
      return new Response("missing", { status: 404 });
    },
  });
  servers.push(server);
  return { server, base: "http://127.0.0.1:" + (server.port ?? 0) };
}

beforeAll(async () => {
  clearItemCache();
  const fixturesDir = join(import.meta.dir, "fixtures");
  const svIndexText = await Bun.file(join(fixturesDir, "sv-index.json")).text();
  svItemText = await Bun.file(join(fixturesDir, "sv-item.json")).text();
  const officialIndexText = await Bun.file(join(fixturesDir, "official-index.json")).text();
  const officialButtonText = await Bun.file(join(fixturesDir, "official-button.json")).text();
  svItemFixture = JSON.parse(svItemText) as { files: Array<{ content: string; target: string }> };

  const svServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/r/index.json") {
        return new Response(svIndexText, { headers: { "content-type": "application/json" } });
      }
      if (pathname === "/r/animated-background.json") {
        return new Response(svItemText, { headers: { "content-type": "application/json" } });
      }
      return new Response("missing", { status: 404 });
    },
  });
  servers.push(svServer);
  svBase = "http://127.0.0.1:" + (svServer.port ?? 0);

  const officialServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/registry/index.json") {
        return new Response(officialIndexText, {
          headers: { "content-type": "application/json" },
        });
      }
      if (pathname === "/registry/button.json") {
        return new Response(officialButtonText, {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("missing", { status: 404 });
    },
  });
  servers.push(officialServer);
  officialBase = "http://127.0.0.1:" + (officialServer.port ?? 0);

  // Server B: the cross-registry target.
  const bItems = new Map<string, Record<string, unknown>>([
    [
      "shared-widget",
      makeItem("shared-widget", {
        dependencies: ["b-dep", "a-dep"],
        devDependencies: ["shared-dev"],
        files: [
          {
            content: "// shared widget\n",
            type: "registry:component",
            target: "shared/shared-widget.svelte",
          },
        ],
      }),
    ],
  ]);
  bBase = makeRServer(bItems).base;

  // Server A: root item depends on B by full URL.
  const aItems = new Map<string, Record<string, unknown>>([
    [
      "cross-root",
      makeItem("cross-root", {
        dependencies: ["a-dep", "z-dep"],
        devDependencies: ["a-dev"],
        registryDependencies: [bBase + "/r/shared-widget.json"],
        files: [
          { content: "// cross root\n", type: "registry:component", target: "cross/root.ts" },
        ],
      }),
    ],
  ]);
  aBase = makeRServer(aItems).base;

  // Namespace server: one mapped dep, one unmapped dep (@nope).
  const nsItems = new Map<string, Record<string, unknown>>([
    [
      "dupbad",
      makeItem("dupbad", {
        registryDependencies: ["@nope/widget", "@nope/widget", "https://192.168.1.1/r/x.json"],
      }),
    ],
    [
      "ns-root",
      makeItem("ns-root", {
        dependencies: ["ns-dep"],
        registryDependencies: ["@official/button", "@nope/widget"],
        files: [
          { content: "// ns root\n", type: "registry:component", target: "ns/root.ts" },
        ],
      }),
    ],
  ]);
  namespaceBase = makeRServer(nsItems).base;

  // Cycle A <-> B plus a depth chain for the limit case.
  const cycleItems = new Map<string, Record<string, unknown>>();
  cycleItems.set(
    "cycle-a",
    makeItem("cycle-a", {
      dependencies: ["cycle-a-dep"],
      registryDependencies: ["cycle-b"],
    }),
  );
  cycleItems.set(
    "cycle-b",
    makeItem("cycle-b", {
      dependencies: ["cycle-b-dep"],
      registryDependencies: ["cycle-a"],
    }),
  );
  for (let i = 0; i <= 7; i++) {
    cycleItems.set(
      "chain-" + i,
      makeItem("chain-" + i, {
        registryDependencies: i < 7 ? ["chain-" + (i + 1)] : [],
      }),
    );
  }
  for (let i = 1; i <= 60; i++) {
    cycleItems.set("wide-" + i, makeItem("wide-" + i));
  }
  cycleItems.set(
    "wide-root",
    makeItem("wide-root", {
      registryDependencies: Array.from({ length: 60 }, (_unused, index) => "wide-" + (index + 1)),
    }),
  );
  cycleBase = makeRServer(cycleItems).base;

  // Broken / extra-field server.
  const brokenItems = new Map<string, Record<string, unknown>>();
  brokenItems.set("broken", {
    type: "registry:component",
    files: [{ content: "x", type: "registry:component", target: "x.ts" }],
  });
  brokenItems.set("nofiles", { name: "nofiles", type: "registry:component" });
  brokenItems.set(
    "extra",
    makeItem("extra", { extraField: 123, anotherExtra: { nested: true } }),
  );
  brokenItems.set("baddeps", makeItem("baddeps", { dependencies: "motion-sv" }));
  brokenItems.set("badcontent", {
    name: "badcontent",
    title: "Bad Content",
    type: "registry:component",
    files: [{ content: 42, target: "x.ts", type: "registry:component" }],
  });
  brokenItems.set("badtitle", makeItem("badtitle", { title: 123 }));
  brokenItems.set("badcategories", makeItem("badcategories", { categories: "oops" }));
  brokenItems.set("badfiletype", makeItem("badfiletype", { files: [{ content: "x", type: 123, target: "x.ts" }] }));
  brokenItems.set("badfiletarget", makeItem("badfiletarget", { files: [{ content: "x", type: "registry:component", target: 123 }] }));
  brokenItems.set("baddescription", makeItem("baddescription", { description: 42 }));
  brokenItems.set("badauthor", makeItem("badauthor", { author: 42 }));
  brokenItems.set("baddocs", makeItem("baddocs", { docs: 42 }));
  brokenItems.set("badtype", makeItem("badtype", { type: 123 }));
  brokenItems.set("schemabad", makeItem("schemabad", { $schema: "https://example.com/other.json" }));
  brokenBase = makeRServer(brokenItems).base;

  const diamondItems = new Map<string, Record<string, unknown>>([
    ["root", makeItem("root", { registryDependencies: ["a", "b"] })],
    ["a", makeItem("a", { registryDependencies: ["c"] })],
    ["b", makeItem("b", { registryDependencies: ["c"] })],
    ["c", makeItem("c")],
  ]);
  diamondBase = makeRServer(diamondItems).base;

  // Index claims r-shape, but the item is only served at the official path.
  const fallbackServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/r/index.json") {
        return Response.json([{ name: "fb", title: "FB", type: "registry:component", relativeUrl: "fb.json" }]);
      }
      if (pathname === "/registry/fb.json") {
        return Response.json(makeItem("fb"));
      }
      return new Response("missing", { status: 404 });
    },
  });
  servers.push(fallbackServer);
  fallbackBase = "http://127.0.0.1:" + (fallbackServer.port ?? 0);
});

afterAll(() => {
  for (const server of servers) server.stop(true);
});

describe("fetchItem", () => {
  test("fetches the sv fixture item with verbatim content and byte counts", async () => {
    const item = unwrap(await fetchItem(svBase, "animated-background", testConfig()));
    expect(item.name).toBe("animated-background");
    expect(item.title).toBe("Animated Background");
    expect(item.type).toBe("registry:block");
    expect(item.dependencies).toEqual(["motion-sv", "runed"]);
    expect(item.categories).toContain("background");
    expect(item.sourceUrl).toBe(svBase + "/r/animated-background.json");
    expect(Number.isNaN(Date.parse(item.fetchedAt))).toBe(false);
    expect(item.files).toHaveLength(4);
    const first = item.files[0];
    const fixtureFirst = svItemFixture?.files[0];
    expect(first?.content).toBe(fixtureFirst?.content);
    expect(first?.target ?? "").toBe(fixtureFirst?.target ?? "");
    expect(first?.truncated).toBe(false);
    expect(first?.originalBytes).toBe(
      new TextEncoder().encode(fixtureFirst?.content ?? "").byteLength,
    );
    expect(item.aliasTokensPresent).toContain("#lib/");
  });

  test("accepts an index-entry object as the item reference", async () => {
    const item = unwrap(
      await fetchItem(
        svBase,
        { name: "animated-background", relativeUrl: "animated-background.json" },
        testConfig(),
      ),
    );
    expect(item.name).toBe("animated-background");
    expect(item.sourceUrl).toBe(svBase + "/r/animated-background.json");
  });

  test("omits content when includeContent is false but keeps byte counts and alias flags", async () => {
    const item = unwrap(
      await fetchItem(svBase, "animated-background", testConfig(), { includeContent: false }),
    );
    expect(item.files.length).toBeGreaterThan(0);
    for (const file of item.files) {
      expect(file.content).toBeUndefined();
      expect(file.originalBytes).toBeGreaterThan(0);
      expect(file.truncated).toBe(false);
    }
    expect(item.aliasTokensPresent).toContain("#lib/");
  });

  test("truncates content over maxContentBytes and flags it", async () => {
    const item = unwrap(
      await fetchItem(officialBase, "button", testConfig(), { maxContentBytes: 10 }),
    );
    const first = item.files[0];
    expect(first?.truncated).toBe(true);
    expect(first?.originalBytes).toBeGreaterThan(10);
    expect(new TextEncoder().encode(first?.content ?? "").byteLength).toBe(10);
  });

  test("flags the $UTILS$ token on the official button fixture", async () => {
    const item = unwrap(await fetchItem(officialBase, "button", testConfig()));
    expect(item.name).toBe("button");
    expect(item.title).toBe("button");
    expect(item.type).toBe("registry:ui");
    expect(item.devDependencies).toContain("tailwind-variants@^3.2.2");
    expect(item.files).toHaveLength(2);
    expect(item.sourceUrl).toBe(officialBase + "/registry/button.json");
    expect(item.aliasTokensPresent).toContain("$UTILS$");
    expect(item.files[0]?.content ?? "").toContain("$UTILS$");
  });

  test("tolerates unknown extra fields", async () => {
    const item = unwrap(await fetchItem(brokenBase, "extra", testConfig()));
    expect(item.name).toBe("extra");
    expect((item as unknown as Record<string, unknown>).extraField).toBeUndefined();
  });

  test("reports invalid-item with the failing field when name is missing", async () => {
    const result = await fetchItem(brokenBase, "broken", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("invalid-item");
    expect(result.message).toContain("name");
  });

  test("reports invalid-item with the failing field when files is missing", async () => {
    const result = await fetchItem(brokenBase, "nofiles", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("invalid-item");
    expect(result.message).toContain("files");
  });

  test("fetches a direct item URL via fetchItemFromUrl", async () => {
    const item = unwrap(
      await fetchItemFromUrl(bBase + "/r/shared-widget.json", testConfig()),
    );
    expect(item.name).toBe("shared-widget");
    expect(item.sourceUrl).toBe(bBase + "/r/shared-widget.json");
    expect(item.triedCandidates.length).toBeGreaterThan(0);
    expect(item.warnings).toEqual([]);
  });

  test("records shapeAssumed and triedCandidates on success", async () => {
    clearItemCache();
    const item = unwrap(await fetchItem(svBase, "animated-background", testConfig()));
    expect(item.shapeAssumed).toBe("r-index");
    expect(item.triedCandidates.length).toBeGreaterThan(0);
    const last = item.triedCandidates[item.triedCandidates.length - 1];
    expect(last?.url).toBe(svBase + "/r/animated-background.json");
    expect(last?.status).toBe(200);
  });

  test("records fallback history when the alternate pattern serves the item", async () => {
    clearItemCache();
    const item = unwrap(await fetchItem(fallbackBase, "fb", testConfig()));
    expect(item.name).toBe("fb");
    expect(item.shapeAssumed).toBe("official-index");
    expect(item.triedCandidates.map((c) => c.url)).toEqual([
      fallbackBase + "/r/fb.json",
      fallbackBase + "/registry/fb.json",
    ]);
    expect(item.triedCandidates[0]?.status).toBe(404);
    expect(item.triedCandidates[1]?.status).toBe(200);
  });

  test("wrong-typed dependencies fails invalid-item naming dependencies", async () => {
    const result = await fetchItem(brokenBase, "baddeps", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("invalid-item");
    expect(result.message).toContain("dependencies");
  });

  test("non-string file content fails invalid-item naming files", async () => {
    const result = await fetchItem(brokenBase, "badcontent", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("invalid-item");
    expect(result.message).toContain("files");
  });

  test("non-string title fails invalid-item naming title", async () => {
    const result = await fetchItem(brokenBase, "badtitle", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("invalid-item");
    expect(result.message).toContain("title");
  });

  test("wrong-typed categories/file.type/file.target/description/author/docs/type fail invalid-item naming the field", async () => {
    const cases: Array<[string, string]> = [
      ["badcategories", "categories"],
      ["badfiletype", "file.type"],
      ["badfiletarget", "file.target"],
      ["baddescription", "description"],
      ["badauthor", "author"],
      ["baddocs", "docs"],
      ["badtype", "type"],
    ];
    for (const [name, field] of cases) {
      const result = await fetchItem(brokenBase, name, testConfig());
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error(`expected failure for ${name}`);
      expect(result.code).toBe("invalid-item");
      expect(result.message).toContain(field);
      expect(result.triedCandidates?.length).toBeGreaterThan(0);
      expect(result.shapeAssumed).toBeDefined();
    }
  });

  test("failure results carry triedCandidates and shapeAssumed", async () => {
    clearItemCache();
    const result = await fetchItem(svBase, "does-not-exist", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.triedCandidates).toHaveLength(2);
    expect(result.shapeAssumed).toBe("r-index");

    const direct = await fetchItemFromUrl(`${svBase}/r/does-not-exist.json`, testConfig());
    expect(direct.ok).toBe(false);
    if (direct.ok) throw new Error("expected direct failure");
    expect(direct.triedCandidates).toEqual([{ url: `${svBase}/r/does-not-exist.json`, status: 404 }]);
    expect(direct.shapeAssumed).toBe("r-index");
  });
  test("unexpected $schema adds a schema-mismatch warning", async () => {
    const item = unwrap(await fetchItem(brokenBase, "schemabad", testConfig()));
    expect(item.warnings).toContain("schema-mismatch:https://example.com/other.json");
  });
});

describe("resolveItem", () => {
  test("M4 gate: animated-background lists motion-sv and runed with the bun command", async () => {
    const plan = unwrap(await resolveItem(svBase, "animated-background", testConfig()));
    expect(plan.dependencies).toEqual(["motion-sv", "runed"]);
    expect(plan.devDependencies).toEqual([]);
    expect(plan.unresolved).toEqual([]);
    expect(plan.items).toEqual([
      { name: "animated-background", sourceUrl: svBase + "/r/animated-background.json" },
    ]);
    expect(plan.targetFiles).toHaveLength(4);
    expect(plan.targetFiles.every((f) => f.fromItem === "animated-background")).toBe(true);
    expect(plan.installCommand).toBe(
      "bunx shadcn-svelte@latest add " + svBase + "/r/animated-background.json",
    );
  });

  test("renders the install command for each package manager (root URL only)", async () => {
    const cases: Array<[RegistryConfig["packageManager"], string]> = [
      ["bun", "bunx shadcn-svelte@latest add "],
      ["npm", "npx shadcn-svelte@latest add "],
      ["pnpm", "pnpm dlx shadcn-svelte@latest add "],
      ["yarn", "yarn dlx shadcn-svelte@latest add "],
    ];
    for (const [pm, prefix] of cases) {
      const plan = unwrap(
        await resolveItem(
          svBase,
          "animated-background",
          testConfig({ packageManager: pm as RegistryConfig["packageManager"] }),
        ),
      );
      expect(plan.packageManager).toBe(pm);
      expect(plan.installCommand).toBe(
        prefix + svBase + "/r/animated-background.json",
      );
    }
  });

  test("resolves a cross-registry URL dependency, unioning sorted deps", async () => {
    const plan = unwrap(await resolveItem(aBase, "cross-root", testConfig()));
    expect(plan.dependencies).toEqual(["a-dep", "b-dep", "z-dep"]);
    expect(plan.devDependencies).toEqual(["a-dev", "shared-dev"]);
    expect(plan.unresolved).toEqual([]);
    expect(plan.items).toContainEqual({
      name: "shared-widget",
      sourceUrl: bBase + "/r/shared-widget.json",
    });
    expect(plan.targetFiles).toContainEqual({
      target: "shared/shared-widget.svelte",
      fromItem: "shared-widget",
    });
    expect(plan.targetFiles).toContainEqual({
      target: "cross/root.ts",
      fromItem: "cross-root",
    });
    expect(plan.resolvedRegistryDependencies).toContainEqual(
      expect.objectContaining({
        dep: bBase + "/r/shared-widget.json",
        name: "shared-widget",
        via: "url",
      }),
    );
  });

  test("resolves @namespace deps via config and reports unmapped ones as unresolved", async () => {
    const config = testConfig({ namespaces: { "@official": officialBase } });
    const plan = unwrap(await resolveItem(namespaceBase, "ns-root", config));
    expect(plan.items).toContainEqual({
      name: "button",
      sourceUrl: officialBase + "/registry/button.json",
    });
    expect(plan.devDependencies).toContain("tailwind-variants@^3.2.2");
    const unmapped = plan.unresolved.find((entry) => entry.dep === "@nope/widget");
    expect(unmapped).toBeDefined();
    expect(unmapped?.reason).toContain("@nope");
    expect(unmapped?.reason).toContain("unmapped namespace");
  });

  test("terminates on a same-registry cycle A <-> B", async () => {
    const plan = unwrap(await resolveItem(cycleBase, "cycle-a", testConfig()));
    expect(plan.items.map((item) => item.name)).toEqual(["cycle-a", "cycle-b"]);
    expect(plan.unresolved).toEqual([]);
    expect(plan.dependencies).toEqual(["cycle-a-dep", "cycle-b-dep"]);
    expect(plan.targetFiles).toContainEqual({ target: "cycle-a.ts", fromItem: "cycle-a" });
    expect(plan.targetFiles).toContainEqual({ target: "cycle-b.ts", fromItem: "cycle-b" });
  });

  test("diamond dependency is recorded once as shared, not a cycle", async () => {
    const plan = unwrap(await resolveItem(diamondBase, "root", testConfig()));
    const cRecords = plan.resolvedRegistryDependencies.filter((r) => r.dep === "c");
    expect(cRecords).toHaveLength(1);
    expect(cRecords[0]?.via).not.toBe("cycle");
    expect(cRecords[0]?.note).not.toBe("cycle");
    expect([...plan.items.map((i) => i.name)].sort()).toEqual(["a", "b", "c", "root"]);
    expect(plan.unresolved).toEqual([]);
  });
  test("records the cycle back-edge with via cycle", async () => {
    const plan = unwrap(await resolveItem(cycleBase, "cycle-a", testConfig()));
    expect(plan.resolvedRegistryDependencies).toContainEqual(
      expect.objectContaining({ dep: "cycle-a", via: "cycle", note: "cycle" }),
    );
  });

  test("dedupes unresolved and prefixes blocked reasons with the code", async () => {
    const plan = unwrap(await resolveItem(namespaceBase, "dupbad", testConfig()));
    const nope = plan.unresolved.filter((entry) => entry.dep === "@nope/widget");
    expect(nope).toHaveLength(1);
    const blocked = plan.unresolved.find((entry) => entry.dep.startsWith("https://192.168.1.1"));
    expect(blocked).toBeDefined();
    expect(blocked?.reason.startsWith("blocked-url:")).toBe(true);
  });

  test("records limit as the unresolved reason beyond maxDepth 5", async () => {
    const plan = unwrap(await resolveItem(cycleBase, "chain-0", testConfig()));
    expect(plan.items.map((item) => item.name)).toEqual([
      "chain-0",
      "chain-1",
      "chain-2",
      "chain-3",
      "chain-4",
      "chain-5",
    ]);
    expect(plan.unresolved).toEqual([{ dep: "chain-6", reason: "limit" }]);
  });

  test("records limit as the unresolved reason beyond maxItems 50", async () => {
    const plan = unwrap(await resolveItem(cycleBase, "wide-root", testConfig()));
    expect(plan.items).toHaveLength(50);
    expect(plan.items[0]?.name).toBe("wide-root");
    expect(plan.unresolved.length).toBe(11);
    expect(plan.unresolved.every((entry) => entry.reason === "limit")).toBe(true);
    expect(plan.unresolved).toContainEqual({ dep: "wide-50", reason: "limit" });
  });

  test("propagates a root failure instead of returning a plan", async () => {
    const result = await resolveItem(svBase, "does-not-exist", testConfig());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("http-error");
  });
});

describe("renderInstallCommand", () => {
  test("renders all four package-manager prefixes with a bare URL", async () => {
    const url = "https://sv-animations.vercel.app/r/animated-background.json";
    expect(renderInstallCommand("bun", url)).toBe(
      "bunx shadcn-svelte@latest add " + url,
    );
    expect(renderInstallCommand("npm", url)).toBe("npx shadcn-svelte@latest add " + url);
    expect(renderInstallCommand("pnpm", url)).toBe(
      "pnpm dlx shadcn-svelte@latest add " + url,
    );
    expect(renderInstallCommand("yarn", url)).toBe(
      "yarn dlx shadcn-svelte@latest add " + url,
    );
  });

  test("throws TypeError for dash-prefixed and non-http URLs", async () => {
    expect(() => renderInstallCommand("bun", "-rf")).toThrow(TypeError);
    expect(() => renderInstallCommand("bun", "not a url")).toThrow(TypeError);
    expect(() => renderInstallCommand("bun", "ftp://example.com/r/x.json")).toThrow(TypeError);
  });

  test("single-quotes URLs containing shell-special characters", async () => {
    const cmd = renderInstallCommand("bun", "https://example.com/r/a b's.json");
    expect(cmd).toContain("'https://example.com/r/a b'");
    expect(cmd).toContain("\\''");
    expect(cmd.startsWith("bunx shadcn-svelte@latest add '")).toBe(true);
  });
});
