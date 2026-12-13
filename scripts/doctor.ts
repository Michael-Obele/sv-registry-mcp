// Doctor check for shadcn-registry-mcp (M7).
// Loads config, runs discover on the bundled examples (or the official
// registry alone when bundledExamples is off), and checks for a system
// Chrome. Prints one line per check: PASS or FAIL plus evidence.
// Exit 1 when config loading fails or the official discover fails.
// Other failures are printed as FAIL lines; see final summary line.
// Run by hand (needs network for discover): bun scripts/doctor.ts
import { loadConfig, bundledExampleBases, type RegistryConfig } from "../src/config";
import { discover } from "../src/registry";
import { findChrome } from "../src/screenshot";

const OFFICIAL_BASE = "https://www.shadcn-svelte.com";

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

let config: RegistryConfig;
try {
  config = loadConfig();
  const namespaces = Object.keys(config.namespaces).join(",") || "(none)";
  console.log(
    "PASS config: loaded packageManager=" + config.packageManager +
      " bundledExamples=" + String(config.bundledExamples) +
      " namespaces=" + namespaces +
      " maxIndexBytes=" + String(config.maxIndexBytes) +
      " maxItemBytes=" + String(config.maxItemBytes) +
      " maxPageBytes=" + String(config.maxPageBytes),
  );
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.log("FAIL config: " + oneLine(message));
  process.exit(1);
}

const targets =
  config.bundledExamples
    ? bundledExampleBases(config).map((example) => ({ name: example.name, base: example.base }))
    : [{ name: "official", base: OFFICIAL_BASE }];

// The official discover must be attempted even if a future bundled list
// changed, because its failure is the exit-1 condition.
const hasOfficial = targets.some((target) => target.base === OFFICIAL_BASE);
if (!hasOfficial) targets.unshift({ name: "official", base: OFFICIAL_BASE });

let officialFailed = false;
let anyFailed = false;
for (const target of targets) {
  const isOfficial = target.base === OFFICIAL_BASE;
  const result = await discover(target.base, config);
  if (result.ok) {
    const value = result.value;
    console.log(
      "PASS discover " + target.name + ": base=" + value.base +
        " shape=" + value.shape +
        " indexUrl=" + (value.indexUrl ?? "(none)") +
        " count=" + String(value.count ?? "(none)") +
        " sourceUrl=" + value.sourceUrl,
    );
  } else {
    anyFailed = true;
    if (isOfficial) officialFailed = true;
    const evidenceCount = result.evidence?.length ?? 0;
    const firstEvidence = result.evidence?.[0];
    const evidenceText = firstEvidence
      ? " firstEvidence=" + firstEvidence.url + " status=" + String(firstEvidence.status) + " note=" + firstEvidence.note
      : "";
    console.log(
      "FAIL discover " + target.name + ": code=" + result.code +
        " message=" + oneLine(result.message) +
        " evidenceEntries=" + String(evidenceCount) + oneLine(evidenceText),
    );
  }
}

const chrome = findChrome(config);
if (chrome !== null) {
  console.log("PASS chrome: found " + chrome + " (system Chrome/Chromium; no download)");
} else {
  anyFailed = true;
  console.log(
    "FAIL chrome: no Chrome/Chromium found on PATH; set SHADCN_REGISTRY_CHROME_PATH " +
      "or chromePath in shadcn-registry.config.json (screenshot action only)",
  );
}

if (officialFailed) {
  console.log("FAIL doctor: official discover failed");
  process.exit(1);
}
void anyFailed;
