import { loadConfig, type PackageManager, type RegistryConfig } from "./config";
import { fetchItem, fetchItemFromUrl, type ItemDetail } from "./item";
import { createProbeBudget, type Result } from "./registry";

// Dependency closure + install-plan rendering (protocol sections 2, 4, 5).
// BFS over registryDependencies: bare names stay on the same registry, full
// URLs are fetched directly, and `@namespace/item` resolves through
// config.namespaces. Per-dependency failures land in `unresolved`; only a
// root failure aborts the plan. The install command is rendered as text
// and never executed.

export type ResolveVia = "same-registry" | "url" | "namespace" | "cycle";

export interface ResolvedItemRef {
  name: string;
  sourceUrl: string;
}

export interface ResolveTargetFile {
  target: string;
  fromItem: string;
}

export interface UnresolvedDependency {
  dep: string;
  reason: string;
}

export type UnresolvedDep = UnresolvedDependency;

export interface ResolvedRegistryDependency {
  dep: string;
  name: string;
  sourceUrl: string;
  via: ResolveVia;
  namespace?: string;
  note?: string;
}

export interface ResolvePlan {
  name: string;
  title: string;
  type: string;
  sourceUrl: string;
  fetchedAt: string;
  packageManager: PackageManager;
  dependencies: string[];
  devDependencies: string[];
  unresolved: UnresolvedDependency[];
  targetFiles: ResolveTargetFile[];
  items: ResolvedItemRef[];
  resolvedRegistryDependencies: ResolvedRegistryDependency[];
  installCommand: string;
}

export interface ResolveOptions {
  maxDepth?: number;
  maxItems?: number;
}

export const RESOLVE_MAX_DEPTH = 5;
export const RESOLVE_MAX_ITEMS = 50;
export const MAX_RESOLVE_DEPTH = RESOLVE_MAX_DEPTH;
export const MAX_RESOLVE_ITEMS = RESOLVE_MAX_ITEMS;

const INSTALL_PREFIX: Record<PackageManager, string> = {
  bun: "bunx shadcn-svelte@latest add",
  npm: "npx shadcn-svelte@latest add",
  pnpm: "pnpm dlx shadcn-svelte@latest add",
  yarn: "yarn dlx shadcn-svelte@latest add",
};

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function renderInstallCommand(packageManager: PackageManager, itemUrl: string): string {
  if (typeof itemUrl !== "string" || itemUrl.trim().startsWith("-") || !isHttpUrl(itemUrl)) {
    throw new TypeError(`Invalid item URL for install command: ${String(itemUrl)}`);
  }
  return `${INSTALL_PREFIX[packageManager]} ${shellQuote(itemUrl)}`;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function stripJsonSuffix(name: string): string {
  return name.replace(/\.json$/i, "");
}

function originKey(base: string): string {
  try {
    return new URL(base).origin;
  } catch {
    return base.replace(/\/+$/, "");
  }
}

function baseFromItemUrl(itemUrl: string): string {
  try {
    const url = new URL(itemUrl);
    const paths = ["/r/", "/registry/"];
    for (const marker of paths) {
      const idx = url.pathname.lastIndexOf(marker);
      if (idx > 0) return url.origin + url.pathname.slice(0, idx);
      if (idx === 0) return url.origin;
    }
    return url.origin;
  } catch {
    return itemUrl;
  }
}

interface QueueEntry {
  dep: string;
  via: ResolveVia;
  fetchBase: string;
  itemName: string;
  directUrl?: string;
  namespace?: string;
  depth: number;
  ancestors: string[];
  logicalKey: string;
}

type ClassifyResult =
  | { ok: true; entry: Omit<QueueEntry, "depth" | "ancestors"> }
  | { ok: false; reason: string };

function classifyDep(
  rawDep: string,
  currentBase: string,
  config: RegistryConfig,
): ClassifyResult {
  const dep = rawDep.trim();
  if (dep === "") {
    return { ok: false, reason: "empty registry dependency" };
  }

  if (dep.startsWith("http://") || dep.startsWith("https://")) {
    if (!isHttpUrl(dep)) {
      return { ok: false, reason: `invalid URL dependency "${dep}"` };
    }
    let href = dep;
    try {
      href = new URL(dep).href;
    } catch {
      return { ok: false, reason: `invalid URL dependency "${dep}"` };
    }
    return {
      ok: true,
      entry: {
        dep,
        via: "url",
        fetchBase: baseFromItemUrl(href),
        itemName: stripJsonSuffix(dep.split("/").pop() ?? dep),
        directUrl: href,
        logicalKey: `url:${href}`,
      },
    };
  }

  if (dep.startsWith("@")) {
    const match = /^@([^/]+)\/(.+)$/.exec(dep);
    if (match === null) {
      return { ok: false, reason: `malformed namespace dependency "${dep}"` };
    }
    const namespace = `@${match[1]}`;
    const itemName = stripJsonSuffix(match[2] ?? "");
    const mappedBase = config.namespaces[namespace];
    if (mappedBase === undefined) {
      return {
        ok: false,
        reason: `unmapped namespace "${namespace}": no mapping in config.namespaces`,
      };
    }
    return {
      ok: true,
      entry: {
        dep,
        via: "namespace",
        fetchBase: mappedBase,
        itemName,
        namespace,
        logicalKey: `namespace:${originKey(mappedBase)}:${itemName}`,
      },
    };
  }

  const itemName = stripJsonSuffix(dep);
  return {
    ok: true,
    entry: {
      dep,
      via: "same-registry",
      fetchBase: currentBase,
      itemName,
      logicalKey: `same:${originKey(currentBase)}:${itemName}`,
    },
  };
}

function sortedStrings(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function splitConfigAndOptions(
  config: RegistryConfig,
  options: ResolveOptions,
): { config: RegistryConfig; options: ResolveOptions } {
  const maybe = config as unknown as Record<string, unknown>;
  const looksLikeOptions =
    config.namespaces === undefined &&
    ("maxDepth" in maybe || "maxItems" in maybe);
  if (looksLikeOptions) {
    return { config: loadConfig(), options: config as unknown as ResolveOptions };
  }
  return { config, options };
}

export async function resolveItem(
  base: string,
  name: string,
  config: RegistryConfig = loadConfig(),
  options: ResolveOptions = {},
): Promise<Result<ResolvePlan>> {
  const resolvedArgs = splitConfigAndOptions(config, options);
  config = resolvedArgs.config;
  options = resolvedArgs.options;

  const maxDepth = Number.isFinite(options.maxDepth ?? NaN)
    ? Math.max(0, Math.trunc(options.maxDepth as number))
    : RESOLVE_MAX_DEPTH;
  const maxItems = Number.isFinite(options.maxItems ?? NaN)
    ? Math.max(1, Math.trunc(options.maxItems as number))
    : RESOLVE_MAX_ITEMS;

  const rootClassified = classifyDep(name, base, config);
  if (!rootClassified.ok) {
    return {
      ok: false,
      code: "not-a-registry",
      message: `Cannot resolve root item "${name}": ${rootClassified.reason}`,
    };
  }

  const visitedLogical = new Set<string>();
  const queue: QueueEntry[] = [];
  const enqueue = (entry: QueueEntry): boolean => {
    if (visitedLogical.has(entry.logicalKey)) return false;
    visitedLogical.add(entry.logicalKey);
    queue.push(entry);
    return true;
  };
  enqueue({ ...rootClassified.entry, depth: 0, ancestors: [] });

  const logicalRef = new Map<string, { name: string; sourceUrl: string }>();
  const visitedSourceUrls = new Set<string>();
  const items: ResolvedItemRef[] = [];
  const targetFiles: ResolveTargetFile[] = [];
  const unresolved: UnresolvedDependency[] = [];
  const resolvedRegistryDependencies: ResolvedRegistryDependency[] = [];
  const npmDeps = new Set<string>();
  const devDeps = new Set<string>();
  let rootItem: ItemDetail | null = null;

  const budget = createProbeBudget();
  const pendingRevisit: Array<{ logicalKey: string; record: ResolvedRegistryDependency }> = [];
  const revisitKeys = new Set<string>();

  const recordResolved = (entry: QueueEntry, item: ItemDetail): void => {
    const already = resolvedRegistryDependencies.some(
      (record) =>
        record.dep === entry.dep &&
        record.sourceUrl === item.sourceUrl &&
        record.via === entry.via,
    );
    if (already) return;
    const record: ResolvedRegistryDependency = {
      dep: entry.dep,
      name: item.name,
      sourceUrl: item.sourceUrl,
      via: entry.via,
    };
    if (entry.namespace !== undefined) record.namespace = entry.namespace;
    resolvedRegistryDependencies.push(record);
  };

  while (queue.length > 0) {
    const entry = queue.shift() as QueueEntry;

    if (entry.depth > maxDepth) {
      unresolved.push({ dep: entry.dep, reason: "limit" });
      continue;
    }
    if (items.length >= maxItems) {
      unresolved.push({ dep: entry.dep, reason: "limit" });
      continue;
    }

    const result =
      entry.directUrl !== undefined
        ? await fetchItemFromUrl(entry.directUrl, config, { includeContent: false, _budget: budget })
        : await fetchItem(entry.fetchBase, entry.itemName, config, {
            includeContent: false,
            _budget: budget,
          });

    if (!result.ok) {
      if (entry.depth === 0) {
        return {
          ok: false,
          code: result.code,
          message: result.message,
          ...(result.evidence !== undefined ? { evidence: result.evidence } : {}),
        };
      }
      unresolved.push({ dep: entry.dep, reason: `${result.code}: ${result.message}` });
      continue;
    }

    const item = result.value;
    // Fill in any revisit record (shared/cycle) that pointed at this item
    // before it was fetched, keyed by logical identity not dep spelling.
    for (const pending of pendingRevisit) {
      if (pending.logicalKey === entry.logicalKey) {
        pending.record.sourceUrl = item.sourceUrl;
        pending.record.name = item.name;
      }
    }
    if (entry.depth === 0) rootItem = item;
    else recordResolved(entry, item);
    logicalRef.set(entry.logicalKey, { name: item.name, sourceUrl: item.sourceUrl });

    // Cross-form cycle guard: the same source URL reached a second time
    // (e.g. once as a bare name, once as a full URL) is not re-processed.
    if (visitedSourceUrls.has(item.sourceUrl)) continue;
    visitedSourceUrls.add(item.sourceUrl);

    items.push({ name: item.name, sourceUrl: item.sourceUrl });
    for (const dep of item.dependencies) npmDeps.add(dep);
    for (const dep of item.devDependencies) devDeps.add(dep);
    for (const file of item.files) {
      if (file.target !== "") {
        targetFiles.push({ target: file.target, fromItem: item.name });
      }
    }

    const childBase = baseFromItemUrl(item.sourceUrl);
    for (const dep of item.registryDependencies) {
      const classified = classifyDep(dep, childBase, config);
      if (!classified.ok) {
        unresolved.push({ dep: dep.trim(), reason: classified.reason });
        continue;
      }
      const enqueued = enqueue({
        ...classified.entry,
        depth: entry.depth + 1,
        ancestors: [...entry.ancestors, entry.logicalKey],
      });
      if (!enqueued) {
        // Already queued or visited. In the ancestor chain (including the
        // current item) it is a true cycle; a queued/visited non-ancestor
        // is shared, recorded once with its original via.
        const chain = [...entry.ancestors, entry.logicalKey];
        const isCycle = chain.includes(classified.entry.logicalKey);
        const via: ResolveVia = isCycle ? "cycle" : classified.entry.via;
        const note = isCycle ? "cycle" : "shared";
        const revisitKey = `${classified.entry.logicalKey}|${via}|${note}`;
        if (!revisitKeys.has(revisitKey)) {
          revisitKeys.add(revisitKey);
          const ref = logicalRef.get(classified.entry.logicalKey);
          const record: ResolvedRegistryDependency = ref !== undefined
            ? { dep: classified.entry.dep, name: ref.name, sourceUrl: ref.sourceUrl, via, note }
            : { dep: classified.entry.dep, name: classified.entry.itemName, sourceUrl: "", via, note };
          if (!resolvedRegistryDependencies.some((r) => r.dep === record.dep && r.sourceUrl === record.sourceUrl && r.via === record.via)) {
            resolvedRegistryDependencies.push(record);
            if (ref === undefined) {
              pendingRevisit.push({ logicalKey: classified.entry.logicalKey, record });
            }
          }
        }
      }
    }
  }

  if (rootItem === null) {
    return {
      ok: false,
      code: "http-error",
      message: `Could not resolve root item "${name}" from ${base}`,
    };
  }
  const root: ItemDetail = rootItem;
  const dedupedUnresolved: UnresolvedDependency[] = [];
  {
    const seen = new Set<string>();
    for (const entry of unresolved) {
      const key = `${entry.dep}\0${entry.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dedupedUnresolved.push(entry);
    }
  }

  return {
    ok: true,
    value: {
      name: root.name,
      title: root.title,
      type: root.type,
      sourceUrl: root.sourceUrl,
      fetchedAt: root.fetchedAt,
      packageManager: config.packageManager,
      dependencies: sortedStrings(npmDeps),
      devDependencies: sortedStrings(devDeps),
      unresolved: dedupedUnresolved,
      targetFiles,
      items,
      resolvedRegistryDependencies,
      installCommand: renderInstallCommand(config.packageManager, root.sourceUrl),
    },
  };
}
