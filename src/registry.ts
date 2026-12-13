import { loadConfig, type RegistryConfig } from "./config";
import {
  FetchGuardError,
  fetchJson,
  fetchText,
  type FetchGuardConfig,
  type FetchGuardErrorCode,
} from "./fetch-guard";

// Registry discovery, index fetch and search (protocol sections 1-3).
// All network egress goes through fetch-guard; this module never calls fetch directly.

export type RegistryShape =
  | "r-index"
  | "official-index"
  | "directory"
  | "item-only"
  | "unknown";

export type IndexShape = "r-index" | "official-index";

export type RegistryErrorCode =
  | FetchGuardErrorCode
  | "not-a-registry"
  | "invalid-item";

export interface EvidenceEntry {
  url: string;
  status: number | null;
  note: string;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; code: RegistryErrorCode; message: string; evidence?: EvidenceEntry[] };

export interface IndexEntry {
  name: string;
  title: string;
  type: string;
  description?: string;
  dependencies: string[];
  registryDependencies: string[];
  categories: string[];
  relativeUrl?: string;
  sourceUrl: string;
}

export interface CandidateBase {
  base: string;
  indexUrl: string;
  shape: IndexShape;
  count: number;
}

export interface DiscoverResult {
  url: string;
  base: string;
  shape: RegistryShape;
  indexUrl?: string;
  count?: number;
  candidateBases?: CandidateBase[];
  itemUrl?: string;
  evidence: EvidenceEntry[];
  fetchedAt: string;
  sourceUrl: string;
}

export interface IndexResult {
  base: string;
  shape: RegistryShape;
  indexUrl: string;
  entries: IndexEntry[];
  count: number;
  fetchedAt: string;
  sourceUrl: string;
}

export interface SearchOptions {
  type?: string;
  limit?: number;
}

export interface SearchHit {
  entry: IndexEntry;
  score: number;
}

export type SearchResult = SearchHit;

export const INDEX_CANDIDATE_PATHS = [
  "/r/index.json",
  "/registry/index.json",
  "/r/registry.json",
  "/registry.json",
] as const;

// Simple TTL cache (5 minutes), keyed by index URL / discover input.
// fetch-guard does not expose ETag yet, so no conditional revalidation.
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_EXTERNAL_ORIGINS = 25;
const PROBE_CONCURRENCY = 5;
const MAX_SEARCH_LIMIT = 50;

const indexCache = new Map<string, { expiresAt: number; value: IndexResult }>();
const discoverCache = new Map<string, { expiresAt: number; value: DiscoverResult }>();

export function clearRegistryCache(): void {
  indexCache.clear();
  discoverCache.clear();
}

function cacheGetIndex(indexUrl: string): IndexResult | undefined {
  const hit = indexCache.get(indexUrl);
  if (hit === undefined) return undefined;
  if (hit.expiresAt <= Date.now()) {
    indexCache.delete(indexUrl);
    return undefined;
  }
  return hit.value;
}

function cachePutIndex(value: IndexResult): void {
  indexCache.set(value.indexUrl, { expiresAt: Date.now() + CACHE_TTL_MS, value });
}

function discoverCacheKeys(rawUrl: string): string[] {
  try {
    const url = new URL(rawUrl);
    return [url.href, url.origin, `${url.origin}/`];
  } catch {
    return [rawUrl];
  }
}

function cacheGetDiscover(rawUrl: string): DiscoverResult | undefined {
  for (const key of discoverCacheKeys(rawUrl)) {
    const hit = discoverCache.get(key);
    if (hit === undefined) continue;
    if (hit.expiresAt <= Date.now()) {
      discoverCache.delete(key);
      continue;
    }
    return hit.value;
  }
  return undefined;
}

function cachePutDiscover(rawUrl: string, value: DiscoverResult): void {
  for (const key of discoverCacheKeys(rawUrl)) {
    discoverCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  }
}

interface ProbeContext {
  config: RegistryConfig;
  evidence: EvidenceEntry[];
  tried: Set<string>;
  lastError: { code: RegistryErrorCode; message: string } | null;
}

function newContext(config: RegistryConfig, evidence: EvidenceEntry[] = []): ProbeContext {
  return { config, evidence, tried: new Set<string>(), lastError: null };
}

function guardConfig(config: RegistryConfig): FetchGuardConfig {
  return {
    allowedHosts: config.allowedHosts,
    maxIndexBytes: config.maxIndexBytes,
    maxItemBytes: config.maxItemBytes,
    maxPageBytes: config.maxPageBytes,
  };
}

function errorInfo(error: unknown): {
  code: RegistryErrorCode;
  message: string;
  status: number | null;
} {
  if (error instanceof FetchGuardError) {
    return {
      code: error.code,
      message: error.message,
      status: error.status ?? null,
    };
  }
  return {
    code: "http-error",
    message: error instanceof Error ? error.message : String(error),
    status: null,
  };
}

function shapeForIndexPath(pathname: string): IndexShape {
  if (
    pathname === "/registry/index.json" ||
    pathname === "/registry.json" ||
    pathname.startsWith("/registry/")
  ) {
    return "official-index";
  }
  return "r-index";
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function normalizeEntry(raw: unknown, sourceUrl: string): IndexEntry | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name === "") return null;
  const name = record.name;
  const meta =
    typeof record.meta === "object" && record.meta !== null && !Array.isArray(record.meta)
      ? (record.meta as Record<string, unknown>)
      : undefined;
  const metaCategories = meta !== undefined ? toStringArray(meta.categories) : [];
  const categories = metaCategories.length > 0 ? metaCategories : toStringArray(record.categories);
  return {
    name,
    // Official index entries carry no title; fall back to the name.
    title: typeof record.title === "string" && record.title !== "" ? record.title : name,
    type: typeof record.type === "string" ? record.type : "",
    description: typeof record.description === "string" ? record.description : undefined,
    dependencies: toStringArray(record.dependencies),
    registryDependencies: toStringArray(record.registryDependencies),
    categories,
    relativeUrl: typeof record.relativeUrl === "string" ? record.relativeUrl : undefined,
    sourceUrl,
  };
}

function normalizeEntries(rawEntries: unknown[], sourceUrl: string): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const raw of rawEntries) {
    const entry = normalizeEntry(raw, sourceUrl);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

function validateIndexArray(
  data: unknown,
): { ok: true; raw: unknown[] } | { ok: false; reason: string } {
  if (!Array.isArray(data)) return { ok: false, reason: "response is not a JSON array" };
  if (data.length === 0) return { ok: false, reason: "index array is empty" };
  let withNameAndType = 0;
  for (const raw of data) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (
      typeof record.name === "string" &&
      record.name !== "" &&
      typeof record.type === "string" &&
      record.type !== ""
    ) {
      withNameAndType += 1;
    }
  }
  if (withNameAndType / data.length < 0.8) {
    return {
      ok: false,
      reason: `only ${withNameAndType}/${data.length} entries have name+type (below 80%)`,
    };
  }
  return { ok: true, raw: data };
}

interface ProbeHit {
  base: string;
  shape: IndexShape;
  indexUrl: string;
  entries: IndexEntry[];
  fetchedAt: string;
}

function indexResultFromHit(hit: ProbeHit): IndexResult {
  return {
    base: hit.base,
    shape: hit.shape,
    indexUrl: hit.indexUrl,
    entries: hit.entries,
    count: hit.entries.length,
    fetchedAt: hit.fetchedAt,
    sourceUrl: hit.indexUrl,
  };
}

function makeHit(indexUrl: string, rawEntries: unknown[]): ProbeHit {
  const url = new URL(indexUrl);
  const entries = normalizeEntries(rawEntries, indexUrl);
  const hit: ProbeHit = {
    base: url.origin,
    shape: shapeForIndexPath(url.pathname),
    indexUrl,
    entries,
    fetchedAt: new Date().toISOString(),
  };
  cachePutIndex(indexResultFromHit(hit));
  return hit;
}

async function attemptIndexUrl(ctx: ProbeContext, indexUrl: string): Promise<ProbeHit | null> {
  try {
    new URL(indexUrl);
  } catch {
    ctx.lastError = { code: "blocked-url", message: `Invalid URL "${indexUrl}"` };
    ctx.evidence.push({ url: indexUrl, status: null, note: `blocked-url: Invalid URL "${indexUrl}"` });
    return null;
  }
  let data: unknown;
  try {
    data = await fetchJson<unknown>(indexUrl, {
      config: guardConfig(ctx.config),
      maxBytes: ctx.config.maxIndexBytes,
    });
  } catch (error) {
    const info = errorInfo(error);
    ctx.lastError = { code: info.code, message: info.message };
    ctx.evidence.push({ url: indexUrl, status: info.status, note: `${info.code}: ${info.message}` });
    return null;
  }
  const validation = validateIndexArray(data);
  if (!validation.ok) {
    ctx.lastError = {
      code: "not-a-registry",
      message: `Invalid index at ${indexUrl}: ${validation.reason}`,
    };
    ctx.evidence.push({
      url: indexUrl,
      status: 200,
      note: `invalid index: ${validation.reason}`,
    });
    return null;
  }
  const hit = makeHit(indexUrl, validation.raw);
  ctx.evidence.push({
    url: indexUrl,
    status: 200,
    note: `valid ${hit.shape} index (${hit.entries.length} entries)`,
  });
  return hit;
}

async function tryIndexUrl(ctx: ProbeContext, indexUrl: string): Promise<ProbeHit | null> {
  if (ctx.tried.has(indexUrl)) return null;
  ctx.tried.add(indexUrl);
  const hit = await attemptIndexUrl(ctx, indexUrl);
  if (hit !== null) return hit;
  // A timed-out probe (often a cold DNS lookup) is retried once; both
  // attempts are recorded in the evidence list.
  if (ctx.lastError?.code === "timeout") {
    return attemptIndexUrl(ctx, indexUrl);
  }
  return null;
}

async function probeOrigin(
  origin: string,
  config: RegistryConfig,
  evidence: EvidenceEntry[],
  tried: Set<string>,
): Promise<ProbeHit | null> {
  const ctx: ProbeContext = { config, evidence, tried, lastError: null };
  for (const path of INDEX_CANDIDATE_PATHS) {
    const hit = await tryIndexUrl(ctx, origin + path);
    if (hit !== null) return hit;
  }
  return null;
}

function extractHrefs(html: string, pageUrl: string): string[] {
  const hrefs: string[] = [];
  const seen = new Set<string>();
  const pattern = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (raw === "" || raw.startsWith("#")) continue;
    let url: URL;
    try {
      url = new URL(raw, pageUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    hrefs.push(url.href);
  }
  return hrefs;
}

function registryDiscoverResult(
  inputUrl: string,
  hit: ProbeHit,
  evidence: EvidenceEntry[],
): DiscoverResult {
  return {
    url: inputUrl,
    base: hit.base,
    shape: hit.shape,
    indexUrl: hit.indexUrl,
    count: hit.entries.length,
    evidence: [...evidence],
    fetchedAt: new Date().toISOString(),
    sourceUrl: hit.indexUrl,
  };
}

export async function discover(
  url: string,
  config: RegistryConfig = loadConfig(),
): Promise<Result<DiscoverResult>> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      ok: false,
      code: "blocked-url",
      message: `Invalid URL "${url}"`,
      evidence: [{ url, status: null, note: `blocked-url: Invalid URL "${url}"` }],
    };
  }
  const urlStr = parsed.href;

  const cached = cacheGetDiscover(urlStr);
  if (cached !== undefined) return { ok: true, value: cached };

  const ctx = newContext(config);
  let itemOnly: { itemUrl: string } | null = null;

  // Protocol step 1: a direct .json URL may be an index or a single item.
  if (parsed.pathname.endsWith(".json") && !ctx.tried.has(urlStr)) {
    ctx.tried.add(urlStr);
    try {
      const data = await fetchJson<unknown>(urlStr, {
        config: guardConfig(config),
        maxBytes: Math.max(config.maxIndexBytes, config.maxItemBytes),
      });
      if (Array.isArray(data)) {
        const validation = validateIndexArray(data);
        if (validation.ok) {
          const hit = makeHit(urlStr, validation.raw);
          ctx.evidence.push({
            url: urlStr,
            status: 200,
            note: `valid ${hit.shape} index (${hit.entries.length} entries)`,
          });
          const result = registryDiscoverResult(urlStr, hit, ctx.evidence);
          cachePutDiscover(urlStr, result);
          return { ok: true, value: result };
        }
        ctx.evidence.push({
          url: urlStr,
          status: 200,
          note: `invalid index: ${validation.reason}`,
        });
      } else if (
        typeof data === "object" &&
        data !== null &&
        Array.isArray((data as Record<string, unknown>).files)
      ) {
        itemOnly = { itemUrl: urlStr };
        ctx.evidence.push({
          url: urlStr,
          status: 200,
          note: "registry item (files array); probing origin for an index",
        });
      } else {
        ctx.evidence.push({
          url: urlStr,
          status: 200,
          note: "JSON is neither an index array nor an item with a files array",
        });
      }
    } catch (error) {
      const info = errorInfo(error);
      ctx.lastError = { code: info.code, message: info.message };
      ctx.evidence.push({ url: urlStr, status: info.status, note: `${info.code}: ${info.message}` });
    }
  }

  // Protocol steps 2-3: probe the standard index candidates on this origin.
  const originHit = await probeOrigin(parsed.origin, config, ctx.evidence, ctx.tried);
  if (originHit !== null) {
    const result = registryDiscoverResult(urlStr, originHit, ctx.evidence);
    cachePutDiscover(urlStr, result);
    return { ok: true, value: result };
  }

  // Item-only: the input was a verified item and no index exists on its origin.
  if (itemOnly !== null) {
    const result: DiscoverResult = {
      url: urlStr,
      base: parsed.origin,
      shape: "item-only",
      count: 1,
      itemUrl: itemOnly.itemUrl,
      evidence: [...ctx.evidence],
      fetchedAt: new Date().toISOString(),
      sourceUrl: itemOnly.itemUrl,
    };
    cachePutDiscover(urlStr, result);
    return { ok: true, value: result };
  }

  // Protocol step 5: scan the page for candidates.
  if (!parsed.pathname.endsWith(".json")) {
    let pageText: string | null = null;
    let pageFinalUrl = urlStr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const page = await fetchText(urlStr, {
          config: guardConfig(config),
          maxBytes: config.maxPageBytes,
        });
        pageText = page.text;
        pageFinalUrl = page.finalUrl;
        ctx.evidence.push({
          url: urlStr,
          status: page.status,
          note:
            page.finalUrl !== urlStr
              ? `page fetched; redirected to ${page.finalUrl}`
              : "page fetched",
        });
        break;
      } catch (error) {
        const info = errorInfo(error);
        ctx.lastError = { code: info.code, message: info.message };
        ctx.evidence.push({
          url: urlStr,
          status: info.status,
          note: `page fetch failed: ${info.code}: ${info.message}`,
        });
        if (info.code !== "timeout") break;
      }
    }

    if (pageText !== null) {
      const hrefs = extractHrefs(pageText, pageFinalUrl);

      // Same-origin .json links are index candidates in their own right.
      for (const href of hrefs) {
        const hrefUrl = new URL(href);
        if (hrefUrl.origin !== parsed.origin) continue;
        if (!hrefUrl.pathname.endsWith(".json")) continue;
        const hit = await tryIndexUrl(ctx, href);
        if (hit !== null) {
          const result = registryDiscoverResult(urlStr, hit, ctx.evidence);
          cachePutDiscover(urlStr, result);
          return { ok: true, value: result };
        }
      }

      // External origins, in order of first appearance, capped at 25 probed.
      const seenOrigins = new Set<string>();
      const externalOrigins: string[] = [];
      for (const href of hrefs) {
        const origin = new URL(href).origin;
        if (origin === parsed.origin || seenOrigins.has(origin)) continue;
        seenOrigins.add(origin);
        externalOrigins.push(origin);
      }
      const originsToProbe = externalOrigins.slice(0, MAX_EXTERNAL_ORIGINS);
      const hits: Array<ProbeHit | null> = new Array(originsToProbe.length).fill(null);
      const buckets: EvidenceEntry[][] = originsToProbe.map(() => []);
      let nextIndex = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= originsToProbe.length) return;
          hits[index] = await probeOrigin(
            originsToProbe[index] ?? "",
            config,
            buckets[index] ?? [],
            ctx.tried,
          );
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(PROBE_CONCURRENCY, originsToProbe.length) }, () => worker()),
      );
      for (const bucket of buckets) ctx.evidence.push(...bucket);

      const candidateBases: CandidateBase[] = [];
      for (const hit of hits) {
        if (hit === null) continue;
        candidateBases.push({
          base: hit.base,
          indexUrl: hit.indexUrl,
          shape: hit.shape,
          count: hit.entries.length,
        });
      }
      if (candidateBases.length > 0) {
        const result: DiscoverResult = {
          url: urlStr,
          base: parsed.origin,
          shape: "directory",
          candidateBases,
          evidence: [...ctx.evidence],
          fetchedAt: new Date().toISOString(),
          sourceUrl: pageFinalUrl,
        };
        cachePutDiscover(urlStr, result);
        return { ok: true, value: result };
      }
    }
  }

  return {
    ok: false,
    code: "not-a-registry",
    message: `No verified registry index found at ${urlStr}`,
    evidence: [...ctx.evidence],
  };
}

export async function fetchIndex(
  baseOrUrl: string,
  config: RegistryConfig = loadConfig(),
): Promise<Result<IndexResult>> {
  let parsed: URL;
  try {
    parsed = new URL(baseOrUrl);
  } catch {
    return {
      ok: false,
      code: "blocked-url",
      message: `Invalid URL "${baseOrUrl}"`,
      evidence: [{ url: baseOrUrl, status: null, note: `blocked-url: Invalid URL "${baseOrUrl}"` }],
    };
  }
  const urlStr = parsed.href;

  const ctx = newContext(config);

  // Direct index URL.
  if (parsed.pathname.endsWith(".json")) {
    const hit = await tryIndexUrl(ctx, urlStr);
    if (hit !== null) return { ok: true, value: indexResultFromHit(hit) };
  }

  // Cached discovery for this URL / origin.
  const cachedDiscover = cacheGetDiscover(urlStr);
  if (cachedDiscover !== undefined) {
    if (
      (cachedDiscover.shape === "r-index" || cachedDiscover.shape === "official-index") &&
      cachedDiscover.indexUrl !== undefined
    ) {
      const cachedIndex = cacheGetIndex(cachedDiscover.indexUrl);
      if (cachedIndex !== undefined) return { ok: true, value: cachedIndex };
      const retryCtx = newContext(config);
      const hit = await tryIndexUrl(retryCtx, cachedDiscover.indexUrl);
      if (hit !== null) return { ok: true, value: indexResultFromHit(hit) };
      return {
        ok: false,
        code: retryCtx.lastError?.code ?? "http-error",
        message: retryCtx.lastError?.message ?? `Could not fetch index at ${cachedDiscover.indexUrl}`,
        evidence: retryCtx.evidence,
      };
    }
    if (cachedDiscover.shape === "directory") {
      const candidates = (cachedDiscover.candidateBases ?? []).map((c) => c.base).join(", ");
      return {
        ok: false,
        code: "not-a-registry",
        message: `${urlStr} is a directory, not a registry; candidate bases: ${candidates}`,
        evidence: [
          ...cachedDiscover.evidence,
          { url: urlStr, status: null, note: "fetchIndex: directory has no single index" },
        ],
      };
    }
    if (cachedDiscover.shape === "item-only") {
      return {
        ok: false,
        code: "not-a-registry",
        message: `Registry at ${cachedDiscover.base} is item-only (${cachedDiscover.itemUrl ?? urlStr}); it publishes no index`,
        evidence: cachedDiscover.evidence,
      };
    }
  }

  // Direct probes on this origin.
  const hit = await probeOrigin(parsed.origin, config, ctx.evidence, ctx.tried);
  if (hit !== null) return { ok: true, value: indexResultFromHit(hit) };

  // Full discovery fallback (page scan, directory links, custom same-origin index).
  const discovered = await discover(urlStr, config);
  if (!discovered.ok) return discovered;
  const value = discovered.value;
  if (value.shape === "directory") {
    const candidates = (value.candidateBases ?? []).map((c) => c.base).join(", ");
    return {
      ok: false,
      code: "not-a-registry",
      message: `${urlStr} is a directory, not a registry; candidate bases: ${candidates}`,
      evidence: [
        ...value.evidence,
        { url: urlStr, status: null, note: "fetchIndex: directory has no single index" },
      ],
    };
  }
  if (value.shape === "item-only") {
    return {
      ok: false,
      code: "not-a-registry",
      message: `Registry at ${value.base} is item-only (${value.itemUrl ?? urlStr}); it publishes no index`,
      evidence: value.evidence,
    };
  }
  if (value.indexUrl !== undefined) {
    const cachedIndex = cacheGetIndex(value.indexUrl);
    if (cachedIndex !== undefined) return { ok: true, value: cachedIndex };
    const retryCtx = newContext(config);
    const retryHit = await tryIndexUrl(retryCtx, value.indexUrl);
    if (retryHit !== null) return { ok: true, value: indexResultFromHit(retryHit) };
    return {
      ok: false,
      code: retryCtx.lastError?.code ?? "http-error",
      message: retryCtx.lastError?.message ?? `Could not fetch index at ${value.indexUrl}`,
      evidence: retryCtx.evidence,
    };
  }
  return {
    ok: false,
    code: "not-a-registry",
    message: `No verified registry index found at ${urlStr}`,
    evidence: value.evidence,
  };
}

function scoreEntry(entry: IndexEntry, terms: string[]): number {
  let score = 0;
  const name = entry.name.toLowerCase();
  const title = entry.title.toLowerCase();
  const description = (entry.description ?? "").toLowerCase();
  for (const term of terms) {
    if (name === term) score += 100;
    else if (name.includes(term)) score += 50;
    if (title.includes(term)) score += 30;
    if (description.includes(term)) score += 15;
    if (entry.categories.some((category) => category.toLowerCase().includes(term))) score += 15;
    if (
      entry.dependencies.some((dep) => dep.toLowerCase().includes(term)) ||
      entry.registryDependencies.some((dep) => dep.toLowerCase().includes(term))
    ) {
      score += 10;
    }
  }
  return score;
}

export async function search(
  baseOrUrl: string,
  query: string,
  options: SearchOptions = {},
  config: RegistryConfig = loadConfig(),
): Promise<Result<SearchHit[]>> {
  const index = await fetchIndex(baseOrUrl, config);
  if (!index.ok) return index;
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term !== "");
  if (terms.length === 0) return { ok: true, value: [] };
  const rawLimit = options.limit ?? 10;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(0, Math.min(MAX_SEARCH_LIMIT, Math.trunc(rawLimit)))
    : 10;
  if (limit === 0) return { ok: true, value: [] };
  const hits: SearchHit[] = [];
  for (const entry of index.value.entries) {
    if (options.type !== undefined && entry.type !== options.type) continue;
    const score = scoreEntry(entry, terms);
    if (score > 0) hits.push({ entry, score });
  }
  hits.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  return { ok: true, value: hits.slice(0, limit) };
}

export function itemUrlFor(
  base: string,
  shape: RegistryShape,
  entry: Pick<IndexEntry, "name" | "relativeUrl">,
): string {
  const cleanBase = base.replace(/\/+$/, "");
  if (shape === "official-index") {
    return `${cleanBase}/registry/${entry.name}.json`;
  }
  let relative = entry.relativeUrl !== undefined ? entry.relativeUrl.replace(/^\/+/, "") : `${entry.name}.json`;
  if (relative.startsWith("r/")) relative = relative.slice(2);
  return `${cleanBase}/r/${relative}`;
}
