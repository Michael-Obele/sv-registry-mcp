import { mkdir } from "node:fs/promises";
import { join } from "node:path";

// Record the official registry index fixture into test/fixtures/. Re-runnable; never invents data.
const file = "official-index.json";
const url = "https://www.shadcn-svelte.com/registry/index.json";
const outDir = join(import.meta.dir, "..", "test", "fixtures");
await mkdir(outDir, { recursive: true });

async function fetchWithRetry(target: string): Promise<{ status: number; body: Uint8Array }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(target);
      const body = new Uint8Array(await res.arrayBuffer());
      if (!res.ok && attempt === 0) {
        lastError = new Error(`HTTP ${res.status} for ${target}`);
        continue;
      }
      return { status: res.status, body };
    } catch (err) {
      lastError = err;
      if (attempt === 1) throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

const { status, body } = await fetchWithRetry(url);
if (status !== 200) {
  throw new Error(`Fixture fetch failed: ${file} from ${url} returned HTTP ${status}`);
}
const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown;
if (!Array.isArray(parsed)) {
  throw new Error(`Fixture fetch failed: ${file} from ${url} is not a JSON array`);
}
const fetchedAt = new Date().toISOString();
await Bun.write(join(outDir, file), body);
console.log(`${file}: HTTP ${status}, ${body.byteLength} bytes, ${parsed.length} entries`);
const first = parsed[0] as Record<string, unknown> | undefined;
console.log(`first entry keys: ${first ? Object.keys(first).join(", ") : "(empty)"}`);

// Update manifest.json in place: replace any existing entry for this file.
const manifestPath = join(outDir, "manifest.json");
let manifest: Array<{ file: string; url: string; fetchedAt: string; status: number; bytes: number }> = [];
try {
  const existing = await Bun.file(manifestPath).json();
  if (Array.isArray(existing)) manifest = existing;
} catch {
  manifest = [];
}
manifest = manifest.filter((entry) => entry.file !== file);
manifest.push({ file, url, fetchedAt, status, bytes: body.byteLength });
await Bun.write(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
console.log(`manifest.json: ${manifest.length} fixtures recorded`);
