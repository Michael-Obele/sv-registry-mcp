import * as v from "valibot";
import { loadConfig, type RegistryConfig } from "./config";
import { FetchGuardError, fetchText, type FetchGuardConfig } from "./fetch-guard";
import {
  createProbeBudget,
  discover,
  fetchIndex,
  itemUrlFor,
  type ProbeBudget,
  type EvidenceEntry,
  type IndexEntry,
  type RegistryErrorCode,
  type RegistryShape,
  type Result,
} from "./registry";

// Registry item fetch (protocol sections 2 and 4, `item` action).
// Content is returned verbatim (or omitted / truncated on request); alias
// tokens present in the content are flagged, never substituted.

export interface FetchItemOptions {
  includeContent?: boolean;
  maxContentBytes?: number;
  requireFiles?: boolean;
  _budget?: ProbeBudget;
}

export interface ItemFileDetail {
  content?: string;
  type: string;
  target: string;
  truncated: boolean;
  originalBytes: number;
}

export interface TriedCandidate { url: string; status: number | null }

export const EXPECTED_REGISTRY_ITEM_SCHEMA = "https://shadcn-svelte.com/schema/registry-item.json";

export interface ItemDetail {
  shapeAssumed: RegistryShape;
  triedCandidates: TriedCandidate[];
  warnings: string[];
  name: string;
  title: string;
  type: string;
  description?: string;
  author?: string;
  dependencies: string[];
  devDependencies: string[];
  registryDependencies: string[];
  categories: string[];
  docs?: string;
  meta?: unknown;
  css?: unknown;
  cssVars?: unknown;
  files: ItemFileDetail[];
  aliasTokensPresent: string[];
  sourceUrl: string;
  fetchedAt: string;
}

export type ItemRef = string | Pick<IndexEntry, "name" | "relativeUrl">;

export const DEFAULT_MAX_CONTENT_BYTES = 200_000;

export const ALIAS_TOKENS = ["$UTILS$", "#lib/", "$lib/", "@/"] as const;

const fileSchema = v.object({
  content: v.optional(v.string()),
  type: v.optional(v.string()),
  target: v.optional(v.string()),
});

// Loose mirror of the fields protocol section 2 says the server uses.
// Unknown fields are tolerated (v.object drops them); missing `title` is
// fine (the official fixture has none and falls back to `name`). Only
// `name` and (when files are expected) the `files` array are hard
// requirements; see normalizeItem.
const registryItemSchema = v.object({
  $schema: v.optional(v.string()),
  name: v.string(),
  title: v.optional(v.string()),
  type: v.optional(v.string()),
  description: v.optional(v.string()),
  author: v.optional(v.string()),
  docs: v.optional(v.string()),
  dependencies: v.optional(v.array(v.string())),
  devDependencies: v.optional(v.array(v.string())),
  registryDependencies: v.optional(v.array(v.string())),
  categories: v.optional(v.array(v.string())),
  files: v.optional(v.array(fileSchema)),
  meta: v.optional(v.unknown()),
  css: v.optional(v.unknown()),
  cssVars: v.optional(v.unknown()),
});

const shapeCache = new Map<string, RegistryShape>();

export function clearItemCache(): void {
  shapeCache.clear();
}

export const clearItemShapeCache = clearItemCache;
export const clearFetchItemCache = clearItemCache;

export type ErrorResult = {
  ok: false;
  code: RegistryErrorCode;
  message: string;
  evidence?: EvidenceEntry[];
  triedCandidates?: TriedCandidate[];
  shapeAssumed?: RegistryShape;
};

export type ItemResult =
  | { ok: true; value: ItemDetail }
  | ErrorResult;

function guardConfig(config: RegistryConfig): FetchGuardConfig {
  return {
    allowedHosts: config.allowedHosts,
    maxIndexBytes: config.maxIndexBytes,
    maxItemBytes: config.maxItemBytes,
    maxPageBytes: config.maxPageBytes,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function errorResult(error: unknown, url: string, shapeAssumed?: RegistryShape): ErrorResult {
  const triedCandidates: TriedCandidate[] = [{ url, status: null }];
  if (error instanceof FetchGuardError) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      evidence: [
        { url, status: error.status ?? null, note: `${error.code}: ${error.message}` },
      ],
      triedCandidates: [{ url, status: error.status ?? null }],
      ...(shapeAssumed !== undefined ? { shapeAssumed } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    code: "http-error",
    message,
    evidence: [{ url, status: null, note: `http-error: ${message}` }],
    triedCandidates,
    ...(shapeAssumed !== undefined ? { shapeAssumed } : {}),
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function shapeCacheKey(base: string): string {
  try {
    const url = new URL(base);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return base.replace(/\/+$/, "");
  }
}

function truncateToBytes(text: string, maxBytes: number, encoder: TextEncoder): string {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let decoded = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  while (decoded.length > 0 && encoder.encode(decoded).byteLength > maxBytes) {
    decoded = decoded.slice(0, -1);
  }
  return decoded;
}

interface NormalizedOptions {
  includeContent: boolean;
  maxContentBytes: number;
  requireFiles: boolean;
}

function normalizeOptions(options: FetchItemOptions): NormalizedOptions {
  const rawMax = options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
  return {
    includeContent: options.includeContent ?? true,
    maxContentBytes: Number.isFinite(rawMax)
      ? Math.max(0, Math.trunc(rawMax))
      : DEFAULT_MAX_CONTENT_BYTES,
    requireFiles: options.requireFiles ?? true,
  };
}

function inferShapeFromUrl(url: string): RegistryShape {
  try {
    const pathname = new URL(url).pathname;
    if (pathname.includes("/registry/")) return "official-index";
    if (pathname.includes("/r/")) return "r-index";
  } catch { /* fall through */ }
  return "item-only";
}

function normalizeItem(
  raw: unknown,
  sourceUrl: string,
  options: NormalizedOptions,
  shapeAssumed: RegistryShape = "item-only",
): ItemResult {
  const failing = new Set<string>();

  if (!isRecord(raw)) {
    failing.add("name");
    if (options.requireFiles) failing.add("files");
    return {
      ok: false,
      code: "invalid-item",
      message:
        "Invalid registry item from " +
        sourceUrl +
        ": failing fields: " +
        [...failing].join(", ") +
        " (expected an item object)",
      evidence: [
        {
          url: sourceUrl,
          status: 200,
          note: "invalid-item: response is not an object",
        },
      ],
      triedCandidates: [{ url: sourceUrl, status: 200 }],
      shapeAssumed,
    };
  }

  const record = raw;
  const parsed = v.safeParse(registryItemSchema, record);
  if (!parsed.success) {
    for (const issue of parsed.issues) {
      const first = issue.path?.[0];
      if (first !== undefined && (first.key === "name" || first.key === "files")) {
        failing.add(String(first.key));
      }
      // Wrong-typed consumed fields are caught by the explicit checks below.
    }
  }

  const nameValid = typeof record.name === "string" && record.name.trim() !== "";
  if (!nameValid) failing.add("name");
  const rawFilesValue = record.files;
  const filesValid = Array.isArray(rawFilesValue);
  if (options.requireFiles && !filesValid) failing.add("files");
  if (filesValid && rawFilesValue.some((entry: unknown) => !isRecord(entry))) {
    failing.add("files");
  }
  // Wrong-typed consumed fields fail naming the field (never silently dropped).
  for (const field of ["dependencies", "devDependencies", "registryDependencies"] as const) {
    const value = record[field];
    if (value !== undefined && !(Array.isArray(value) && value.every((e: unknown) => typeof e === "string"))) {
      failing.add(field);
    }
  }
  if (record.title !== undefined && typeof record.title !== "string") failing.add("title");
  if (record.type !== undefined && typeof record.type !== "string") failing.add("type");
  if (record.description !== undefined && typeof record.description !== "string") failing.add("description");
  if (record.author !== undefined && typeof record.author !== "string") failing.add("author");
  if (record.docs !== undefined && typeof record.docs !== "string") failing.add("docs");
  const isStringArray = (value: unknown): boolean =>
    Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
  if (record.categories !== undefined && !isStringArray(record.categories)) failing.add("categories");
  const metaForCheck = isRecord(record.meta) ? record.meta : undefined;
  if (metaForCheck?.categories !== undefined && !isStringArray(metaForCheck.categories)) failing.add("categories");
  if (filesValid) {
    for (const entry of rawFilesValue as unknown[]) {
      if (!isRecord(entry)) continue;
      if (entry.content !== undefined && typeof entry.content !== "string") failing.add("files");
      if (entry.type !== undefined && typeof entry.type !== "string") failing.add("file.type");
      if (entry.target !== undefined && typeof entry.target !== "string") failing.add("file.target");
    }
  }

  if (failing.size > 0) {
    const fields = [...failing].join(", ");
    return {
      ok: false,
      code: "invalid-item",
      message: `Invalid registry item from ${sourceUrl}: failing fields: ${fields}`,
      evidence: [
        { url: sourceUrl, status: 200, note: `invalid-item: failing fields: ${fields}` },
      ],
      triedCandidates: [{ url: sourceUrl, status: 200 }],
      shapeAssumed,
    };
  }

  const name = record.name as string;
  const titleValue = optionalString(record.title);
  const title = titleValue !== undefined && titleValue !== "" ? titleValue : name;
  const type = optionalString(record.type) ?? "";

  const metaRecord = isRecord(record.meta) ? record.meta : undefined;
  const metaCategories = metaRecord !== undefined ? toStringArray(metaRecord.categories) : [];
  const categories =
    metaCategories.length > 0 ? metaCategories : toStringArray(record.categories);

  const encoder = new TextEncoder();
  const rawFiles: Record<string, unknown>[] = filesValid
    ? (record.files as unknown[]).filter(isRecord)
    : [];

  const aliasFound = new Set<string>();
  for (const rawFile of rawFiles) {
    const content = optionalString(rawFile.content);
    if (content === undefined) continue;
    for (const token of ALIAS_TOKENS) {
      if (content.includes(token)) aliasFound.add(token);
    }
  }
  const aliasTokensPresent = ALIAS_TOKENS.filter((token) => aliasFound.has(token));

  const files: ItemFileDetail[] = rawFiles.map((rawFile) => {
    const content = optionalString(rawFile.content);
    const originalBytes = content !== undefined ? encoder.encode(content).byteLength : 0;
    const truncated = content !== undefined && originalBytes > options.maxContentBytes;
    const file: ItemFileDetail = {
      type: optionalString(rawFile.type) ?? "",
      target: optionalString(rawFile.target) ?? "",
      truncated,
      originalBytes,
    };
    if (options.includeContent && content !== undefined) {
      file.content = truncated
        ? truncateToBytes(content, options.maxContentBytes, encoder)
        : content;
    }
    return file;
  });

  const warnings: string[] = [];
  if (record.$schema !== undefined && record.$schema !== EXPECTED_REGISTRY_ITEM_SCHEMA) {
    warnings.push(`schema-mismatch:${String(record.$schema)}`);
  }

  const detail: ItemDetail = {
    shapeAssumed,
    triedCandidates: [{ url: sourceUrl, status: 200 }],
    warnings,
    name,
    title,
    type,
    dependencies: toStringArray(record.dependencies),
    devDependencies: toStringArray(record.devDependencies),
    registryDependencies: toStringArray(record.registryDependencies),
    categories,
    files,
    aliasTokensPresent,
    sourceUrl,
    fetchedAt: new Date().toISOString(),
  };

  const description = optionalString(record.description);
  if (description !== undefined) detail.description = description;
  const author = optionalString(record.author);
  if (author !== undefined) detail.author = author;
  const docs = optionalString(record.docs);
  if (docs !== undefined) detail.docs = docs;
  if (record.meta !== undefined) detail.meta = record.meta;
  if (record.css !== undefined) detail.css = record.css;
  if (record.cssVars !== undefined) detail.cssVars = record.cssVars;

  return { ok: true, value: detail };
}

async function fetchAndValidate(
  itemUrl: string,
  config: RegistryConfig,
  options: NormalizedOptions,
  shapeAssumed: RegistryShape = "item-only",
): Promise<ItemResult> {
  let fetched: Awaited<ReturnType<typeof fetchText>>;
  try {
    fetched = await fetchText(itemUrl, {
      config: guardConfig(config),
      maxBytes: config.maxItemBytes,
    });
  } catch (error) {
    return errorResult(error, itemUrl, shapeAssumed);
  }
  let data: unknown;
  try {
    data = JSON.parse(fetched.text) as unknown;
  } catch (error) {
    const message = `Invalid JSON from ${fetched.finalUrl}: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, code: "invalid-json", message, evidence: [{ url: itemUrl, status: fetched.status, note: `invalid-json: ${message}` }], triedCandidates: [{ url: itemUrl, status: fetched.status }], shapeAssumed };
  }
  const result = normalizeItem(data, fetched.finalUrl, options, shapeAssumed);
  if (result.ok) {
    result.value.triedCandidates = [{ url: itemUrl, status: fetched.status }];
  }
  return result;
}

export async function fetchItemFromUrl(
  url: string,
  config: RegistryConfig = loadConfig(),
  options: FetchItemOptions = {},
): Promise<ItemResult> {
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (!isHttpUrl(trimmed)) {
    return {
      ok: false,
      code: "blocked-url",
      message: `Invalid item URL "${url}"`,
      evidence: [{ url, status: null, note: `blocked-url: Invalid item URL "${url}"` }],
      triedCandidates: [{ url, status: null }],
      shapeAssumed: inferShapeFromUrl(trimmed),
    };
  }
  const href = new URL(trimmed).href;
  const result = await fetchAndValidate(href, config, normalizeOptions(options), inferShapeFromUrl(href));
  if (result.ok && result.value.triedCandidates.length === 0) {
    result.value.triedCandidates = [{ url: href, status: 200 }];
  }
  return result;
}

function dedupe(urls: string[]): string[] {
  return [...new Set(urls)];
}

function splitBaseAndOptions(
  config: RegistryConfig,
  options: FetchItemOptions,
): { config: RegistryConfig; options: FetchItemOptions } {
  // Runtime tolerance for callers that pass options as the third argument.
  const maybe = config as unknown as Record<string, unknown>;
  const looksLikeOptions =
    config.namespaces === undefined &&
    ("includeContent" in maybe || "maxContentBytes" in maybe || "requireFiles" in maybe);
  if (looksLikeOptions) {
    return { config: loadConfig(), options: config as unknown as FetchItemOptions };
  }
  return { config, options };
}

export async function fetchItem(
  base: string,
  nameOrEntry: ItemRef,
  config: RegistryConfig = loadConfig(),
  options: FetchItemOptions = {},
): Promise<ItemResult> {
  const resolved = splitBaseAndOptions(config, options);
  config = resolved.config;
  options = resolved.options;
  const normalized = normalizeOptions(options);

  // Direct item URL: `base` is ignored and the URL is fetched as-is (used
  // for cross-registry URL dependencies).
  if (typeof nameOrEntry === "string" && isHttpUrl(nameOrEntry.trim())) {
    return fetchItemFromUrl(nameOrEntry.trim(), config, options);
  }
  // Tolerate a direct item URL passed as the base with no separate name.
  if (
    (nameOrEntry === undefined || nameOrEntry === "") &&
    typeof base === "string" &&
    isHttpUrl(base) &&
    new URL(base).pathname.endsWith(".json")
  ) {
    return fetchItemFromUrl(base, config, options);
  }

  let entryLike: Pick<IndexEntry, "name" | "relativeUrl">;
  if (typeof nameOrEntry === "string") {
    const name = nameOrEntry.trim().replace(/\.json$/i, "");
    if (name === "") {
      return {
        ok: false,
        code: "invalid-item",
        message: "Invalid registry item request: failing fields: name",
        evidence: [{ url: base, status: null, note: "invalid-item: empty name" }],
        triedCandidates: [],
        shapeAssumed: inferShapeFromUrl(base),
      };
    }
    entryLike = { name };
  } else if (
    nameOrEntry !== null &&
    typeof nameOrEntry === "object" &&
    typeof nameOrEntry.name === "string" &&
    nameOrEntry.name.trim() !== ""
  ) {
    entryLike = {
      name: nameOrEntry.name.replace(/\.json$/i, ""),
      relativeUrl: nameOrEntry.relativeUrl,
    };
  } else {
    return {
      ok: false,
      code: "invalid-item",
      message: "Invalid registry item request: failing fields: name",
      evidence: [{ url: base, status: null, note: "invalid-item: missing name" }],
      triedCandidates: [],
      shapeAssumed: inferShapeFromUrl(base),
    };
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
  } catch {
    return {
      ok: false,
      code: "blocked-url",
      message: `Invalid URL "${base}"`,
      evidence: [{ url: base, status: null, note: `blocked-url: Invalid URL "${base}"` }],
      triedCandidates: [],
      shapeAssumed: inferShapeFromUrl(base),
    };
  }
  void baseUrl;

  const budget = options._budget ?? createProbeBudget();
  const cacheKey = shapeCacheKey(base);
  let effectiveBase = base;
  const primaryFromShape = (shape: RegistryShape): string =>
    itemUrlFor(effectiveBase, shape, entryLike);
  const alternateFor = (shape: RegistryShape): string =>
    shape === "official-index"
      ? itemUrlFor(effectiveBase, "r-index", entryLike)
      : itemUrlFor(effectiveBase, "official-index", entryLike);

  let candidates: string[];

  const cachedShape = shapeCache.get(cacheKey);
  if (cachedShape !== undefined) {
    candidates = dedupe([primaryFromShape(cachedShape), alternateFor(cachedShape)]);
  } else {
    candidates = [];
    const index = await fetchIndex(base, config, { _budget: budget });
    if (index.ok) {
      shapeCache.set(cacheKey, index.value.shape);
      effectiveBase = index.value.base;
      const found = index.value.entries.find((entry) => entry.name === entryLike.name);
      const entryForUrl =
        typeof nameOrEntry === "object" && nameOrEntry !== null ? entryLike : (found ?? entryLike);
      candidates = dedupe([
        itemUrlFor(effectiveBase, index.value.shape, entryForUrl),
        alternateFor(index.value.shape),
      ]);
    } else {
      const discovered = await discover(base, config, { _budget: budget });
      if (
        discovered.ok &&
        (discovered.value.shape === "r-index" || discovered.value.shape === "official-index")
      ) {
        shapeCache.set(cacheKey, discovered.value.shape);
        effectiveBase = discovered.value.base;
        candidates = dedupe([
          primaryFromShape(discovered.value.shape),
          alternateFor(discovered.value.shape),
        ]);
      } else if (discovered.ok && discovered.value.shape === "item-only") {
        shapeCache.set(cacheKey, "item-only");
        const wanted = `${entryLike.name}.json`;
        const direct =
          discovered.value.itemUrl !== undefined &&
          discovered.value.itemUrl.endsWith(wanted)
            ? [discovered.value.itemUrl]
            : [];
        candidates = dedupe([
          ...direct,
          primaryFromShape("item-only"),
          itemUrlFor(effectiveBase, "official-index", entryLike),
        ]);
      } else {
        // No verified index (official shape with no index, item-only, or an
        // unknown base): probe both known item URL patterns, r-shape first.
        candidates = dedupe([
          itemUrlFor(base, "r-index", entryLike),
          itemUrlFor(effectiveBase, "official-index", entryLike),
        ]);
      }
    }
  }

  let firstFailure: ItemResult | null = null;
  const triedCandidates: TriedCandidate[] = [];
  for (const candidate of candidates) {
    const assumed = inferShapeFromUrl(candidate);
    const result = await fetchAndValidate(candidate, config, normalized, assumed);
    if (result.ok) {
      triedCandidates.push({ url: candidate, status: 200 });
      result.value.triedCandidates = [...triedCandidates];
      result.value.shapeAssumed = assumed;
      const cacheShape: RegistryShape = candidate.includes("/registry/")
        ? "official-index"
        : "r-index";
      shapeCache.set(cacheKey, cacheShape);
      return result;
    }
    triedCandidates.push({ url: candidate, status: result.evidence?.[0]?.status ?? null });
    if (firstFailure === null) firstFailure = result;
  }

  if (firstFailure !== null && !firstFailure.ok) {
    firstFailure.triedCandidates = [...triedCandidates];
    if (firstFailure.shapeAssumed === undefined) {
      firstFailure.shapeAssumed = inferShapeFromUrl(candidates[0] ?? base);
    }
    return firstFailure;
  }
  return {
    ok: false,
    code: "http-error",
    message: `Could not fetch item "${entryLike.name}" from ${base}`,
    triedCandidates: [...triedCandidates],
    shapeAssumed: inferShapeFromUrl(candidates[0] ?? base),
  };
}
