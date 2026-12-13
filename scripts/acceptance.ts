// M7 acceptance journey over the LIBRARY API (not the MCP protocol;
// T6 covered the protocol handshake). Run by hand, needs network + Chrome:
//   bun scripts/acceptance.ts
// Steps: discover bhide.dev directory, index sv-animations, search,
// item animated-background, resolve, screenshot of its docs page.
// Prints one PASS line per step. Exits non-zero on the first failure.
import { statSync } from "node:fs";
import { existsSync } from "node:fs";
import { loadConfig } from "../src/config";
import { discover, fetchIndex, search } from "../src/registry";
import { fetchItem } from "../src/item";
import { resolveItem } from "../src/resolve";
import { screenshot } from "../src/screenshot";

const BHIDE_URL = "https://bhide.dev";
const SV_BASE = "https://sv-animations.vercel.app";
const EXPECTED_INSTALL_COMMAND =
  "bunx shadcn-svelte@latest add https://sv-animations.vercel.app/r/animated-background.json";
// Screenshot derivation (T5 / src/index.ts handler): base+name on
// sv-animations.vercel.app derives /magic/docs/components/{name}.
// deriveScreenshotUrl is not exported from src/index.ts, so this script
// calls screenshot() with the explicit derived URL, per the T7 task.
const SCREENSHOT_URL =
  "https://sv-animations.vercel.app/magic/docs/components/animated-background";

function pass(step: string, evidence: string): void {
  console.log("PASS " + step + ": " + evidence.replace(/\s+/g, " ").trim());
}

function fail(step: string, evidence: string): never {
  console.log("FAIL " + step + ": " + evidence.replace(/\s+/g, " ").trim());
  throw new Error(step + " failed: " + evidence);
}

function expect(step: string, condition: boolean, evidence: string): asserts condition {
  if (!condition) fail(step, evidence);
  pass(step, evidence);
}

async function main(): Promise<void> {
  const config = loadConfig();
  pass(
    "config",
    "packageManager=" + config.packageManager +
      " bundledExamples=" + String(config.bundledExamples),
  );

  // 1. discover https://bhide.dev, expect a directory with an
  //    sv-animations candidate base.
  const discovered = await discover(BHIDE_URL, config);
  if (!discovered.ok) {
    fail("discover bhide.dev", "code=" + discovered.code + " message=" + discovered.message);
  }
  const candidates = discovered.value.candidateBases ?? [];
  const candidateBases = candidates.map((c) => c.base).join(", ");
  expect(
    "discover bhide.dev",
    discovered.value.shape === "directory" &&
      candidates.some((c) => c.base.includes("sv-animations.vercel.app")),
    "shape=" + discovered.value.shape +
      " candidates=[" + candidateBases + "] sourceUrl=" + discovered.value.sourceUrl,
  );

  // 2. index sv-animations, expect at least 60 entries (68 at last count).
  const indexed = await fetchIndex(SV_BASE, config);
  if (!indexed.ok) {
    fail("index sv-animations", "code=" + indexed.code + " message=" + indexed.message);
  }
  expect(
    "index sv-animations",
    indexed.value.count >= 60,
    "shape=" + indexed.value.shape + " count=" + String(indexed.value.count) +
      " indexUrl=" + indexed.value.indexUrl,
  );

  // 3. search "gradient text", top hit is animated-gradient-text.
  const searched = await search(SV_BASE, "gradient text", {}, config);
  if (!searched.ok) {
    fail("search gradient text", "code=" + searched.code + " message=" + searched.message);
  }
  const topNames = searched.value.slice(0, 3).map((h) => h.entry.name).join(", ");
  expect(
    "search gradient text",
    searched.value[0]?.entry.name === "animated-gradient-text",
    "top=" + (searched.value[0]?.entry.name ?? "(none)") +
      " score=" + String(searched.value[0]?.score ?? "(none)") +
      " top3=[" + topNames + "]",
  );

  // 4. item animated-background: 4 files, content present in each file.
  const item = await fetchItem(SV_BASE, "animated-background", config);
  if (!item.ok) {
    fail("item animated-background", "code=" + item.code + " message=" + item.message);
  }
  const everyFileHasContent = item.value.files.every(
    (f) => typeof f.content === "string" && f.content.length > 0,
  );
  expect(
    "item animated-background",
    item.value.files.length === 4 && everyFileHasContent,
    "files=" + String(item.value.files.length) +
      " targets=[" + item.value.files.map((f) => f.target).join(", ") + "]" +
      " contentPresent=" + String(everyFileHasContent) +
      " sourceUrl=" + item.value.sourceUrl,
  );

  // 5. resolve animated-background: motion-sv and runed, no unresolved,
  //    and the exact install command (bun default).
  const resolved = await resolveItem(SV_BASE, "animated-background", config);
  if (!resolved.ok) {
    fail("resolve animated-background", "code=" + resolved.code + " message=" + resolved.message);
  }
  expect(
    "resolve animated-background",
    resolved.value.dependencies.includes("motion-sv") &&
      resolved.value.dependencies.includes("runed") &&
      resolved.value.unresolved.length === 0 &&
      resolved.value.installCommand === EXPECTED_INSTALL_COMMAND,
    "dependencies=[" + resolved.value.dependencies.join(", ") + "]" +
      " unresolved=" + String(resolved.value.unresolved.length) +
      " installCommand=" + resolved.value.installCommand,
  );

  // 6. screenshot derivation path for animated-background docs page.
  //    Asserts a PNG exists on disk and is larger than 10 KB.
  const shot = await screenshot(SCREENSHOT_URL, config);
  if (!shot.ok) {
    fail("screenshot animated-background", "code=" + shot.code + " message=" + shot.message);
  }
  const pngPath = shot.value.pngPath;
  const onDiskBytes = existsSync(pngPath) ? statSync(pngPath).size : 0;
  expect(
    "screenshot animated-background",
    existsSync(pngPath) && onDiskBytes > 10_000 && shot.value.bytes > 10_000,
    "url=" + SCREENSHOT_URL + " finalUrl=" + shot.value.finalUrl +
      " pngPath=" + pngPath + " bytes=" + String(shot.value.bytes) +
      " onDiskBytes=" + String(onDiskBytes) +
      " width=" + String(shot.value.width) + " height=" + String(shot.value.height) +
      " settled=" + String(shot.value.settled),
  );

  console.log("PASS acceptance: all steps passed");
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error("acceptance failed: " + message);
  process.exit(1);
}
