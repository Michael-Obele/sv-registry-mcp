import { mkdir } from "node:fs/promises";
import { join } from "node:path";

// Record live registry fixtures into test/fixtures/. Re-runnable; never invents data.
const fixtures = [
  { file: "sv-index.json", url: "https://sv-animations.vercel.app/r/index.json" },
  { file: "sv-item.json", url: "https://sv-animations.vercel.app/r/animated-background.json" },
  { file: "official-button.json", url: "https://www.shadcn-svelte.com/registry/button.json" },
  { file: "registry-item-schema.json", url: "https://shadcn-svelte.com/schema/registry-item.json" },
  { file: "bhide.html", url: "https://bhide.dev/" },
] as const;

const MAX_BHIDE_BYTES = 2 * 1024 * 1024;
const outDir = join(import.meta.dir, "..", "test", "fixtures");
await mkdir(outDir, { recursive: true });

async function fetchWithRetry(url: string): Promise<{ status: number; body: Uint8Array }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url);
      const body = new Uint8Array(await res.arrayBuffer());
      if (!res.ok && attempt === 0) {
        // Retry once on a non-OK status before giving up.
        lastError = new Error(`HTTP ${res.status} for ${url}`);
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

const manifest: Array<{ file: string; url: string; fetchedAt: string; status: number; bytes: number }> = [];

for (const { file, url } of fixtures) {
  const { status, body } = await fetchWithRetry(url);
  if (status !== 200) {
    throw new Error(`Fixture fetch failed: ${file} from ${url} returned HTTP ${status}`);
  }
  if (file === "bhide.html" && body.byteLength > MAX_BHIDE_BYTES) {
    throw new Error(`bhide.html exceeds 2MB cap: ${body.byteLength} bytes`);
  }
  const fetchedAt = new Date().toISOString();
  await Bun.write(join(outDir, file), body);
  manifest.push({ file, url, fetchedAt, status, bytes: body.byteLength });
  console.log(`${file}: HTTP ${status}, ${body.byteLength} bytes`);
}

await Bun.write(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`manifest.json: ${manifest.length} fixtures recorded`);
