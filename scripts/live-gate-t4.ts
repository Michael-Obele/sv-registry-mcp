import { loadConfig } from "../src/config";
import { fetchItem } from "../src/item";
import { resolveItem } from "../src/resolve";

// Manual live gate for M4 (not part of bun test): run with `bun scripts/live-gate-t4.ts`.
// Fetches the official button item and resolves animated-background on
// sv-animations; prints JSON summaries and asserts the rendered command.

const config = loadConfig({ overrides: { packageManager: "bun" } });

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(
      label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual),
    );
  }
}

console.log("=== fetchItem https://www.shadcn-svelte.com button ===");
const itemResult = await fetchItem("https://www.shadcn-svelte.com", "button", config);
if (!itemResult.ok) {
  console.log(JSON.stringify(itemResult, null, 2));
  throw new Error("fetchItem official button failed: " + itemResult.code + ": " + itemResult.message);
}
const item = itemResult.value;
console.log(
  JSON.stringify(
    {
      name: item.name,
      title: item.title,
      type: item.type,
      dependencies: item.dependencies,
      devDependencies: item.devDependencies,
      registryDependencies: item.registryDependencies,
      categories: item.categories,
      aliasTokensPresent: item.aliasTokensPresent,
      files: item.files.map((file) => ({
        target: file.target,
        type: file.type,
        truncated: file.truncated,
        originalBytes: file.originalBytes,
        hasContent: typeof file.content === "string",
        contentBytes: typeof file.content === "string" ? file.content.length : 0,
      })),
      sourceUrl: item.sourceUrl,
      fetchedAt: item.fetchedAt,
    },
    null,
    2,
  ),
);
if (!item.aliasTokensPresent.includes("$UTILS$")) {
  throw new Error("official button: expected $UTILS$ in aliasTokensPresent");
}

console.log("=== resolveItem https://sv-animations.vercel.app animated-background ===");
const resolveResult = await resolveItem(
  "https://sv-animations.vercel.app",
  "animated-background",
  config,
);
if (!resolveResult.ok) {
  console.log(JSON.stringify(resolveResult, null, 2));
  throw new Error(
    "resolveItem animated-background failed: " +
      resolveResult.code +
      ": " +
      resolveResult.message,
  );
}
const plan = resolveResult.value;
console.log(
  JSON.stringify(
    {
      name: plan.name,
      title: plan.title,
      type: plan.type,
      sourceUrl: plan.sourceUrl,
      packageManager: plan.packageManager,
      dependencies: plan.dependencies,
      devDependencies: plan.devDependencies,
      unresolved: plan.unresolved,
      items: plan.items,
      resolvedRegistryDependencies: plan.resolvedRegistryDependencies,
      targetFiles: plan.targetFiles,
      installCommand: plan.installCommand,
      fetchedAt: plan.fetchedAt,
    },
    null,
    2,
  ),
);

assertEqual(plan.installCommand, "bunx shadcn-svelte@latest add https://sv-animations.vercel.app/r/animated-background.json", "installCommand");
if (!plan.dependencies.includes("motion-sv")) {
  throw new Error("resolve plan: expected dependencies to include motion-sv");
}
if (!plan.dependencies.includes("runed")) {
  throw new Error("resolve plan: expected dependencies to include runed");
}
console.log("LIVE GATE T4 PASS");
