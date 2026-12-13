import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// Offline checks against the recorded fixtures in test/fixtures/.
const fixturesDir = join(import.meta.dir, "fixtures");
const fixturePath = (name: string) => join(fixturesDir, name);

describe("recorded fixtures", () => {
  test("manifest lists six 200 responses with matching byte counts", async () => {
    const manifest = (await Bun.file(fixturePath("manifest.json")).json()) as Array<{
      file: string;
      url: string;
      fetchedAt: string;
      status: number;
      bytes: number;
    }>;
    expect(manifest).toHaveLength(6);
    for (const entry of manifest) {
      expect(entry.status).toBe(200);
      expect(entry.url.startsWith("https://")).toBe(true);
      expect(Number.isNaN(Date.parse(entry.fetchedAt))).toBe(false);
      const file = Bun.file(fixturePath(entry.file));
      expect(await file.exists()).toBe(true);
      expect(file.size).toBe(entry.bytes);
    }
  });

  test("registry JSON fixtures parse with expected shapes", async () => {
    const svIndex = (await Bun.file(fixturePath("sv-index.json")).json()) as unknown[];
    expect(Array.isArray(svIndex)).toBe(true);
    expect(svIndex.length).toBeGreaterThanOrEqual(50);

    const svItem = (await Bun.file(fixturePath("sv-item.json")).json()) as { name: string; files: unknown[] };
    expect(svItem.name).toBe("animated-background");
    expect(svItem.files.length).toBeGreaterThan(0);

    const button = (await Bun.file(fixturePath("official-button.json")).json()) as { name: string; files: unknown[] };
    expect(button.name).toBe("button");
    expect(button.files.length).toBeGreaterThan(0);
  });

  test("bhide.html is non-empty HTML under 2MB", async () => {
    const file = Bun.file(fixturePath("bhide.html"));
    expect(file.size).toBeGreaterThan(0);
    expect(file.size).toBeLessThan(2 * 1024 * 1024);
    expect(await file.text()).toContain("<html");
  });

  test("skill file lists all six actions and the egress proxy sentence", async () => {
    const skill = await Bun.file(join(import.meta.dir, "..", "skills", "shadcn-registry", "SKILL.md")).text();
    for (const action of ["discover", "index", "search", "item", "resolve", "screenshot"]) {
      expect(skill).toContain("`" + action + "`");
    }
    expect(skill).toContain("closing DNS rebinding inside TLS tunnels");
  });

  test("Q1 verdict matches probe evidence", async () => {
    const probe = (await Bun.file(fixturePath("q1-probe.json")).json()) as Array<{ qualifies: boolean }>;
    const verdict = (await Bun.file(fixturePath("q1-verdict.txt")).text()).trim();
    expect(["Branch A", "Branch B"]).toContain(verdict);
    expect(verdict).toBe(probe.some((p) => p.qualifies) ? "Branch A" : "Branch B");
  });
});
