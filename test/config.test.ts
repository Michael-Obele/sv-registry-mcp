import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_EXAMPLES,
  applyScreenshotDerivation,
  bundledExampleBase,
  bundledExampleBases,
  loadConfig,
  mergePerRequestOverrides,
  screenshotDerivationTemplate,
} from "../src/config";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "shadcn-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadConfig defaults", () => {
  test("returns bundled defaults in an empty directory", () => {
    const config = loadConfig({ cwd: tempDir(), env: {} });
    expect(config.namespaces).toEqual({
      "@official": "https://www.shadcn-svelte.com",
    });
    expect(config.packageManager).toBe("bun");
    expect(config.allowedHosts).toBeUndefined();
    expect(config.chromePath).toBeUndefined();
    expect(config.maxIndexBytes).toBe(5_000_000);
    expect(config.maxItemBytes).toBe(10_000_000);
    expect(config.maxPageBytes).toBe(2_000_000);
    expect(config.bundledExamples).toBe(true);
    expect(config.screenshotDerivations).toEqual({ "sv-animations.vercel.app": "/magic/docs/components/{name}" });
  });

  test("exports the bundled example bases", () => {
    expect(BUNDLED_EXAMPLES).toEqual([
      { name: "official", base: "https://www.shadcn-svelte.com" },
      { name: "sv-animations", base: "https://sv-animations.vercel.app" },
    ]);
    expect(bundledExampleBases({ bundledExamples: true })).toEqual(BUNDLED_EXAMPLES);
    expect(bundledExampleBases({ bundledExamples: false })).toEqual([]);
  });
});

describe("loadConfig precedence", () => {
  test("environment overrides the workspace file and defaults", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "shadcn-registry.config.json"),
      JSON.stringify({ packageManager: "npm", maxItemBytes: 111 }),
    );
    const config = loadConfig({
      cwd,
      env: {
        SHADCN_REGISTRY_PACKAGE_MANAGER: "pnpm",
        SHADCN_REGISTRY_BUNDLED_EXAMPLES: "false",
        SHADCN_REGISTRY_ALLOWED_HOSTS: "acme.example, other.example:8443",
        SHADCN_REGISTRY_MAX_INDEX_BYTES: "1234",
        SHADCN_REGISTRY_CHROME_PATH: "/usr/bin/chromium",
      },
    });
    expect(config.packageManager).toBe("pnpm");
    expect(config.bundledExamples).toBe(false);
    expect(config.allowedHosts).toEqual(["acme.example", "other.example:8443"]);
    expect(config.maxIndexBytes).toBe(1234);
    expect(config.chromePath).toBe("/usr/bin/chromium");
    expect(config.maxItemBytes).toBe(111);
  });

  test("workspace file overrides defaults", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "shadcn-registry.config.json"),
      JSON.stringify({
        namespaces: { "@acme": "https://acme.example" },
        packageManager: "yarn",
        allowedHosts: ["acme.example"],
        maxPageBytes: 999,
      }),
    );
    const config = loadConfig({ cwd, env: {} });
    expect(config.namespaces).toEqual({ "@acme": "https://acme.example" });
    expect(config.packageManager).toBe("yarn");
    expect(config.allowedHosts).toEqual(["acme.example"]);
    expect(config.maxPageBytes).toBe(999);
  });

  test("overrides win over environment and file", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "shadcn-registry.config.json"),
      JSON.stringify({ packageManager: "npm" }),
    );
    const config = loadConfig({
      cwd,
      env: { SHADCN_REGISTRY_PACKAGE_MANAGER: "pnpm" },
      overrides: { packageManager: "bun", bundledExamples: false },
    });
    expect(config.packageManager).toBe("bun");
    expect(config.bundledExamples).toBe(false);
  });

  test("environment namespaces JSON replaces the default map", () => {
    const config = loadConfig({
      cwd: tempDir(),
      env: {
        SHADCN_REGISTRY_NAMESPACES: JSON.stringify({
          "@acme": "https://acme.example",
        }),
      },
    });
    expect(config.namespaces).toEqual({ "@acme": "https://acme.example" });
  });

  test("reads process.env when no env option is given", () => {
    const name = "SHADCN_REGISTRY_PACKAGE_MANAGER";
    const previous = process.env[name];
    process.env[name] = "yarn";
    try {
      expect(loadConfig({ cwd: tempDir() }).packageManager).toBe("yarn");
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });
});

describe("loadConfig lockfile detection", () => {
  test("detects bun from bun.lock", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "bun.lock"), "");
    expect(loadConfig({ cwd, env: {} }).packageManager).toBe("bun");
  });

  test("detects pnpm, yarn and npm lockfiles", () => {
    const pnpmDir = tempDir();
    writeFileSync(join(pnpmDir, "pnpm-lock.yaml"), "");
    expect(loadConfig({ cwd: pnpmDir, env: {} }).packageManager).toBe("pnpm");

    const yarnDir = tempDir();
    writeFileSync(join(yarnDir, "yarn.lock"), "");
    expect(loadConfig({ cwd: yarnDir, env: {} }).packageManager).toBe("yarn");

    const npmDir = tempDir();
    writeFileSync(join(npmDir, "package-lock.json"), "{}");
    expect(loadConfig({ cwd: npmDir, env: {} }).packageManager).toBe("npm");
  });

  test("explicit packageManager beats lockfile detection", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "bun.lock"), "");
    const config = loadConfig({ cwd, env: {}, overrides: { packageManager: "npm" } });
    expect(config.packageManager).toBe("npm");
  });
});

describe("loadConfig validation", () => {
  test("invalid workspace packageManager throws naming the field", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "shadcn-registry.config.json"),
      JSON.stringify({ packageManager: "deno" }),
    );
    expect(() => loadConfig({ cwd, env: {} })).toThrow(/packageManager/);
  });

  test("invalid workspace JSON throws naming the file", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "shadcn-registry.config.json"), "{not json");
    expect(() => loadConfig({ cwd, env: {} })).toThrow(
      /shadcn-registry\.config\.json/,
    );
  });

  test("invalid namespace URL throws naming the field", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "shadcn-registry.config.json"),
      JSON.stringify({ namespaces: { "@bad": "not a url" } }),
    );
    expect(() => loadConfig({ cwd, env: {} })).toThrow(/namespaces/);
  });

  test("invalid environment values throw naming the field", () => {
    const cwd = tempDir();
    expect(() =>
      loadConfig({ cwd, env: { SHADCN_REGISTRY_PACKAGE_MANAGER: "deno" } }),
    ).toThrow(/packageManager/);
    expect(() =>
      loadConfig({ cwd, env: { SHADCN_REGISTRY_BUNDLED_EXAMPLES: "maybe" } }),
    ).toThrow(/bundledExamples/);
    expect(() =>
      loadConfig({ cwd, env: { SHADCN_REGISTRY_MAX_INDEX_BYTES: "0" } }),
    ).toThrow(/maxIndexBytes/);
  });

  test("invalid overrides throw naming the field", () => {
    expect(() =>
      loadConfig({ cwd: tempDir(), env: {}, overrides: { maxItemBytes: -1 } }),
    ).toThrow(/maxItemBytes/);
  });

  test("screenshotDerivations without {name} throws naming the field", () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "shadcn-registry.config.json"), JSON.stringify({ screenshotDerivations: { "x.example": "/docs/item" } }));
    expect(() => loadConfig({ cwd, env: {} })).toThrow(/screenshotDerivations/);
  });
});

describe("screenshotDerivations and per-request overrides", () => {
  test("workspace screenshotDerivations replaces the default map", () => {
    const cwd = tempDir();
    writeFileSync(
      join(cwd, "shadcn-registry.config.json"),
      JSON.stringify({ screenshotDerivations: { "docs.example": "/preview/{name}" } }),
    );
    const config = loadConfig({ cwd, env: {} });
    expect(config.screenshotDerivations).toEqual({ "docs.example": "/preview/{name}" });
    expect(screenshotDerivationTemplate(config, "DOCS.example")).toBe("/preview/{name}");
    expect(applyScreenshotDerivation("/preview/{name}", "my item")).toBe("/preview/my%20item");
  });

  test("screenshotDerivations keys are normalized to lowercase in loadConfig", () => {
    const config = loadConfig({
      cwd: tempDir(),
      env: {},
      overrides: { screenshotDerivations: { "EXAMPLE.COM": "/preview/{name}", "Docs.Example": "/d/{name}" } },
    });
    expect(config.screenshotDerivations).toEqual({ "example.com": "/preview/{name}", "docs.example": "/d/{name}" });
  });

  test("bundledExampleBase respects the bundledExamples flag", () => {
    expect(bundledExampleBase("official", { bundledExamples: true })).toBe("https://www.shadcn-svelte.com");
    expect(bundledExampleBase("official", { bundledExamples: false })).toBeUndefined();
    expect(bundledExampleBase("nope", { bundledExamples: true })).toBeUndefined();
  });

  test("mergePerRequestOverrides merges without mutating the base config", () => {
    const base = loadConfig({ cwd: tempDir(), env: {} });
    const merged = mergePerRequestOverrides(base, { packageManager: "npm", namespaces: { "@acme": "https://acme.example" } });
    expect(merged.packageManager).toBe("npm");
    expect(merged.namespaces["@acme"]).toBe("https://acme.example");
    expect(merged.namespaces["@official"]).toBe("https://www.shadcn-svelte.com");
    expect(base.packageManager).toBe("bun");
    expect(base.namespaces["@acme"]).toBeUndefined();
  });
});