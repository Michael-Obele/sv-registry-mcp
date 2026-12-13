import { loadConfig } from "../src/config";
import { discover, search } from "../src/registry";

// Manual live gate for M3 (not part of bun test): run with `bun scripts/live-gate-t3.ts`.
const config = loadConfig();

for (const url of ["https://sv-animations.vercel.app", "https://bhide.dev"]) {
  console.log(`=== discover ${url} ===`);
  const result = await discover(url, config);
  console.log(JSON.stringify(result, null, 2));
}

console.log('=== search https://sv-animations.vercel.app "gradient text" ===');
const found = await search("https://sv-animations.vercel.app", "gradient text", {}, config);
if (!found.ok) {
  console.log(JSON.stringify(found, null, 2));
} else {
  console.log(`hits: ${found.value.length}`);
  for (const hit of found.value) {
    console.log(`${hit.score}\t${hit.entry.name}\t${hit.entry.title}`);
  }
}
