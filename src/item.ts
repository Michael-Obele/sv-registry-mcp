import * as v from "valibot";
import { loadConfig, type RegistryConfig } from "./config";
import { FetchGuardError, fetchJson, type FetchGuardConfig } from "./fetch-guard";
import {
  discover,
  fetchIndex,
  itemUrlFor,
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
}

export interface ItemFileDetail {
  content?: string;
  type: string;
  target: string;
  truncated: boolean;
  originalBytes: number;
}

export interface ItemDetail {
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

type ErrorResult = {
  ok: false;
  code: RegistryErrorCode;
  message: string;
  evidence?: EvidenceEntry[];
};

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

function errorResult(error: unknown, url: string): ErrorResult {
  if (error instanceof FetchGuardError) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      evidence: [
        { url, status: error.status ?? null, note: `${error.code}: ${error.message}` },
      ],
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    code: "http-error",
    message,
    evidence: [{ url, status: null, note: `http-error: ${message}` }],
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

function normalizeItem(
  raw: unknown,
  sourceUrl: string,
  options: NormalizedOptions,
): Result<ItemDetail> {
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
      // Wrong-typed optional fields are tolerated loosely below: they are
      // normalized to absent / empty instead of failing the whole item.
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

  if (failing.size > 0) {
    const fields = [...failing].join(", ");
    return {
      ok: false,
      code: "invalid-item",
      message: `Invalid registry item from ${sourceUrl}: failing fields: ${fields}`,
      evidence: [
        { url: sourceUrl, status: 200, note: `invalid-item: failing fields: ${fields}` },
      ],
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

  const detail: ItemDetail = {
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
): Promise<Result<ItemDetail>> {
  let data: unknown;
  try {
    data = await fetchJson<unknown>(itemUrl, {
      config: guardConfig(config),
      maxBytes: config.maxItemBytes,
    });
  } catch (error) {
    return errorResult(error, itemUrl);
  }
  return normalizeItem(data, itemUrl, options);
}

export async function fetchItemFromUrl(
  url: string,
  config: RegistryConfig = loadConfig(),
  options: FetchItemOptions = {},
): Promise<Result<ItemDetail>> {
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (!isHttpUrl(trimmed)) {
    return {
      ok: false,
      code: "blocked-url",
      message: `Invalid item URL "${url}"`,
      evidence: [{ url, status: null, note: `blocked-url: Invalid item URL "${url}"` }],
    };
  }
  return fetchAndValidate(new URL(trimmed).href, config, normalizeOptions(options));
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
): Promise<Result<ItemDetail>> {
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
    };
  }
  void baseUrl;

  const cacheKey = shapeCacheKey(base);
  const primaryFromShape = (shape: RegistryShape): string =>
    itemUrlFor(base, shape, entryLike);
  const alternateFor = (shape: RegistryShape): string =>
    shape === "official-index"
      ? itemUrlFor(base, "r-index", entryLike)
      : itemUrlFor(base, "official-index", entryLike);

  let candidates: string[];

  const cachedShape = shapeCache.get(cacheKey);
  if (cachedShape !== undefined) {
    candidates = dedupe([primaryFromShape(cachedShape), alternateFor(cachedShape)]);
  } else {
    candidates = [];
    const index = await fetchIndex(base, config);
    if (index.ok) {
      shapeCache.set(cacheKey, index.value.shape);
      const found = index.value.entries.find((entry) => entry.name === entryLike.name);
      const entryForUrl =
        typeof nameOrEntry === "object" && nameOrEntry !== null ? entryLike : (found ?? entryLike);
      candidates = dedupe([
        itemUrlFor(base, index.value.shape, entryForUrl),
        alternateFor(index.value.shape),
      ]);
    } else {
      const discovered = await discover(base, config);
      if (
        discovered.ok &&
        (discovered.value.shape === "r-index" || discovered.value.shape === "official-index")
      ) {
        shapeCache.set(cacheKey, discovered.value.shape);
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
          itemUrlFor(base, "official-index", entryLike),
        ]);
      } else {
        // No verified index (official shape with no index, item-only, or an
        // unknown base): probe both known item URL patterns, r-shape first.
        candidates = dedupe([
          itemUrlFor(base, "r-index", entryLike),
          itemUrlFor(base, "official-index", entryLike),
        ]);
      }
    }
  }

  let firstFailure: Result<ItemDetail> | null = null;
  for (const candidate of candidates) {
    const result = await fetchAndValidate(candidate, config, normalized);
    if (result.ok) {
      // Remember which pattern actually served the item for next time.
      const cacheShape: RegistryShape = candidate.includes("/registry/")
        ? "official-index"
        : "r-index";
      shapeCache.set(cacheKey, cacheShape);
      return result;
    }
    if (firstFailure === null) firstFailure = result;
  }

  return (
    firstFailure ?? {
      ok: false,
      code: "http-error",
      message: `Could not fetch item "${entryLike.name}" from ${base}`,
    }
  );
}
