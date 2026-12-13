import { mkdir } from "node:fs/promises";
import { join } from "node:path";

// Q1 probe: does the official site publish a full registry index at any candidate path?
const base = "https://www.shadcn-svelte.com";
const paths = ["/registry/index.json", "/r/registry.json", "/registry.json", "/r/index.json"];

const outDir = join(import.meta.dir, "..", "test", "fixtures");
await mkdir(outDir, { recursive: true });

type ProbeResult = {
  path: string;
  url: string;
  status: number;
  isArray: boolean;
  entryCount: number | null;
  entriesWithNameAndType: number;
  qualifies: boolean;
  fetchedAt: string;
};

async function probe(path: string): Promise<Omit<ProbeResult, "path" | "url">> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(base + path);
      const text = await res.text();
      const fetchedAt = new Date().toISOString();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const isArray = Array.isArray(parsed);
      const entries = isArray ? (parsed as unknown[]) : [];
      const entriesWithNameAndType = entries.filter((e) => {
        if (typeof e !== "object" || e === null) return false;
        const rec = e as Record<string, unknown>;
        return typeof rec.name === "string" && typeof rec.type === "string";
      }).length;
      const qualifies = res.status === 200 && isArray && entriesWithNameAndType >= 50;

      return {
        status: res.status,
        isArray,
        entryCount: isArray ? entries.length : null,
        entriesWithNameAndType,
        qualifies,
        fetchedAt,
      };
    } catch (err) {
      lastError = err;
      if (attempt === 1) throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

const results: ProbeResult[] = [];
for (const path of paths) {
  const r = await probe(path);
  const entry: ProbeResult = { path, url: base + path, ...r };
  results.push(entry);
  console.log(`${path}: HTTP ${r.status}, array=${r.isArray}, withNameType=${r.entriesWithNameAndType}, qualifies=${r.qualifies}`);
}

const verdict = results.some((r) => r.qualifies) ? "Branch A" : "Branch B";
await Bun.write(join(outDir, "q1-probe.json"), JSON.stringify(results, null, 2) + "\n");
await Bun.write(join(outDir, "q1-verdict.txt"), verdict);
console.log(`verdict: ${verdict}`);
