import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as v from "valibot";

export type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

export interface RegistryConfig {
  namespaces: Record<string, string>;
  packageManager: PackageManager;
  allowedHosts?: string[];
  chromePath?: string;
  maxIndexBytes: number;
  maxItemBytes: number;
  maxPageBytes: number;
  bundledExamples: boolean;
  screenshotDerivations: Record<string, string>;
}

export const DEFAULT_SCREENSHOT_DERIVATIONS: Record<string, string> = {
  "sv-animations.vercel.app": "/magic/docs/components/{name}",
};

export function bundledExampleBase(name: string, config: Pick<RegistryConfig, "bundledExamples">): string | undefined {
  if (!config.bundledExamples) return undefined;
  return BUNDLED_EXAMPLES.find((entry) => entry.name === name)?.base;
}

export function mergePerRequestOverrides(
  config: RegistryConfig,
  overrides: { packageManager?: PackageManager; namespaces?: Record<string, string> },
): RegistryConfig {
  return {
    ...config,
    namespaces: { ...config.namespaces, ...(overrides.namespaces ?? {}) },
    packageManager: overrides.packageManager ?? config.packageManager,
    allowedHosts: config.allowedHosts !== undefined ? [...config.allowedHosts] : undefined,
    screenshotDerivations: { ...config.screenshotDerivations },
  };
}

export function screenshotDerivationTemplate(config: Pick<RegistryConfig, "screenshotDerivations">, hostname: string): string | undefined {
  return config.screenshotDerivations[hostname.toLowerCase()];
}

function normalizeDerivationKeys(
  derivations: Record<string, string>,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [host, template] of Object.entries(derivations)) {
    normalized[host.trim().toLowerCase()] = template;
  }
  return normalized;
}

export function applyScreenshotDerivation(template: string, name: string): string {
  return template.split("{name}").join(encodeURIComponent(name));
}

export type Config = RegistryConfig;

export interface LoadConfigOptions {
  cwd?: string;
  overrides?: Partial<RegistryConfig>;
  env?: Record<string, string | undefined>;
}

export const BUNDLED_EXAMPLES = [
  { name: "official", base: "https://www.shadcn-svelte.com" },
  { name: "sv-animations", base: "https://sv-animations.vercel.app" },
] as const;

export type BundledExample = (typeof BUNDLED_EXAMPLES)[number];

export function bundledExampleBases(
  config: Pick<RegistryConfig, "bundledExamples">,
): readonly BundledExample[] {
  return config.bundledExamples ? BUNDLED_EXAMPLES : [];
}

const derivationsSchema = v.record(
  v.string(),
  v.pipe(v.string(), v.minLength(1), v.check((value) => value.includes("{name}"), "must contain {name}")),
);

const DEFAULT_NAMESPACES: Record<string, string> = {
  "@official": "https://www.shadcn-svelte.com",
};

const packageManagerSchema = v.picklist(["bun", "npm", "pnpm", "yarn"]);
const namespacesSchema = v.record(
  v.string(),
  v.pipe(
    v.string(),
    v.check((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }, "must be an http(s) URL"),
  ),
);
const positiveIntSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const nonEmptyStringSchema = v.pipe(v.string(), v.minLength(1));

const partialConfigSchema = v.object({
  namespaces: v.optional(namespacesSchema),
  packageManager: v.optional(packageManagerSchema),
  allowedHosts: v.optional(v.array(nonEmptyStringSchema)),
  chromePath: v.optional(nonEmptyStringSchema),
  maxIndexBytes: v.optional(positiveIntSchema),
  maxItemBytes: v.optional(positiveIntSchema),
  maxPageBytes: v.optional(positiveIntSchema),
  bundledExamples: v.optional(v.boolean()),
  screenshotDerivations: v.optional(derivationsSchema),
});

const fullConfigSchema = v.object({
  namespaces: namespacesSchema,
  packageManager: packageManagerSchema,
  allowedHosts: v.optional(v.array(nonEmptyStringSchema)),
  chromePath: v.optional(nonEmptyStringSchema),
  maxIndexBytes: positiveIntSchema,
  maxItemBytes: positiveIntSchema,
  maxPageBytes: positiveIntSchema,
  bundledExamples: v.boolean(),
  screenshotDerivations: derivationsSchema,
});

function invalidConfigError(error: unknown, source: string): Error {
  if (v.isValiError(error)) {
    const issue = error.issues[0];
    const path = issue?.path?.map((entry) => String(entry.key)).join(".");
    const field = path ? `field "${path}"` : "config";
    return new Error(
      `Invalid config (${source}): ${field}: ${issue?.message ?? error.message}`,
    );
  }
  return error instanceof Error
    ? error
    : new Error(`Invalid config (${source}): ${String(error)}`);
}

function parsePartial(data: unknown, source: string): Partial<RegistryConfig> {
  try {
    return v.parse(partialConfigSchema, data) as Partial<RegistryConfig>;
  } catch (error) {
    throw invalidConfigError(error, source);
  }
}

function parseFull(data: unknown, source: string): RegistryConfig {
  try {
    return v.parse(fullConfigSchema, data) as RegistryConfig;
  } catch (error) {
    throw invalidConfigError(error, source);
  }
}

function detectPackageManager(cwd: string): PackageManager {
  if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) {
    return "bun";
  }
  if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(cwd, "yarn.lock"))) return "yarn";
  if (existsSync(join(cwd, "package-lock.json"))) return "npm";
  return "bun";
}

function parseBooleanEnv(raw: string, envName: string, field: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  throw new Error(
    `Invalid config: field "${field}" (env ${envName}): expected a boolean, got "${raw}"`,
  );
}

function parsePositiveIntEnv(raw: string, envName: string, field: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `Invalid config: field "${field}" (env ${envName}): expected a positive integer, got "${raw}"`,
    );
  }
  return value;
}

function parseEnvLayer(
  env: Record<string, string | undefined>,
): Partial<RegistryConfig> {
  const layer: Record<string, unknown> = {};
  // SV_REGISTRY_* is canonical; SHADCN_REGISTRY_* still works (pre-rename name).
  const get = (name: string) => env[name.replace("SHADCN_", "SV_")] ?? env[name];

  const packageManager = get("SHADCN_REGISTRY_PACKAGE_MANAGER");
  if (packageManager !== undefined) layer.packageManager = packageManager;

  const bundledExamples = get("SHADCN_REGISTRY_BUNDLED_EXAMPLES");
  if (bundledExamples !== undefined) {
    layer.bundledExamples = parseBooleanEnv(
      bundledExamples,
      "SHADCN_REGISTRY_BUNDLED_EXAMPLES",
      "bundledExamples",
    );
  }

  const allowedHosts = get("SHADCN_REGISTRY_ALLOWED_HOSTS");
  if (allowedHosts !== undefined) {
    layer.allowedHosts =
      allowedHosts.trim() === ""
        ? []
        : allowedHosts
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
  }

  const chromePath = get("SHADCN_REGISTRY_CHROME_PATH");
  if (chromePath !== undefined) layer.chromePath = chromePath;

  const maxIndexBytes = get("SHADCN_REGISTRY_MAX_INDEX_BYTES");
  if (maxIndexBytes !== undefined) {
    layer.maxIndexBytes = parsePositiveIntEnv(
      maxIndexBytes,
      "SHADCN_REGISTRY_MAX_INDEX_BYTES",
      "maxIndexBytes",
    );
  }

  const maxItemBytes = get("SHADCN_REGISTRY_MAX_ITEM_BYTES");
  if (maxItemBytes !== undefined) {
    layer.maxItemBytes = parsePositiveIntEnv(
      maxItemBytes,
      "SHADCN_REGISTRY_MAX_ITEM_BYTES",
      "maxItemBytes",
    );
  }

  const maxPageBytes = get("SHADCN_REGISTRY_MAX_PAGE_BYTES");
  if (maxPageBytes !== undefined) {
    layer.maxPageBytes = parsePositiveIntEnv(
      maxPageBytes,
      "SHADCN_REGISTRY_MAX_PAGE_BYTES",
      "maxPageBytes",
    );
  }

  const derivations = get("SHADCN_REGISTRY_SCREENSHOT_DERIVATIONS");
  if (derivations !== undefined) {
    try {
      layer.screenshotDerivations = JSON.parse(derivations) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid config: field "screenshotDerivations" (env SHADCN_REGISTRY_SCREENSHOT_DERIVATIONS): expected a JSON object: ${detail}`);
    }
  }

  const namespaces = get("SHADCN_REGISTRY_NAMESPACES");
  if (namespaces !== undefined) {
    try {
      layer.namespaces = JSON.parse(namespaces) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Invalid config: field "namespaces" (env SHADCN_REGISTRY_NAMESPACES): expected a JSON object: ${detail}`,
      );
    }
  }

  return parsePartial(layer, "environment SHADCN_REGISTRY_*");
}

function readWorkspaceConfig(cwd: string): Partial<RegistryConfig> {
  const path = join(cwd, "sv-registry.config.json");
  if (!existsSync(path)) return {};
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid config (sv-registry.config.json): could not read workspace config file: ${detail}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid config (sv-registry.config.json): workspace config file is not valid JSON: ${detail}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "Invalid config (sv-registry.config.json): expected a JSON object",
    );
  }
  return parsePartial(parsed, "sv-registry.config.json");
}

function applyLayer(target: RegistryConfig, layer: Partial<RegistryConfig>): void {
  if (layer.namespaces !== undefined) target.namespaces = { ...layer.namespaces };
  if (layer.packageManager !== undefined) target.packageManager = layer.packageManager;
  if (layer.allowedHosts !== undefined) target.allowedHosts = [...layer.allowedHosts];
  if (layer.chromePath !== undefined) target.chromePath = layer.chromePath;
  if (layer.maxIndexBytes !== undefined) target.maxIndexBytes = layer.maxIndexBytes;
  if (layer.maxItemBytes !== undefined) target.maxItemBytes = layer.maxItemBytes;
  if (layer.maxPageBytes !== undefined) target.maxPageBytes = layer.maxPageBytes;
  if (layer.bundledExamples !== undefined) target.bundledExamples = layer.bundledExamples;
  if (layer.screenshotDerivations !== undefined) target.screenshotDerivations = { ...layer.screenshotDerivations };
}

export function loadConfig(options: LoadConfigOptions = {}): RegistryConfig {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const fileLayer = readWorkspaceConfig(cwd);
  const envLayer = parseEnvLayer(env);
  const overrideLayer = options.overrides
    ? parsePartial(options.overrides, "overrides")
    : {};

  const merged: RegistryConfig = {
    namespaces: { ...DEFAULT_NAMESPACES },
    packageManager: detectPackageManager(cwd),
    maxIndexBytes: 5_000_000,
    maxItemBytes: 10_000_000,
    maxPageBytes: 2_000_000,
    bundledExamples: true,
    screenshotDerivations: { ...DEFAULT_SCREENSHOT_DERIVATIONS },
  };
  applyLayer(merged, fileLayer);
  applyLayer(merged, envLayer);
  applyLayer(merged, overrideLayer);

  const parsed = parseFull(merged, "merged config");
  return {
    ...parsed,
    namespaces: { ...parsed.namespaces },
    allowedHosts:
      parsed.allowedHosts !== undefined ? [...parsed.allowedHosts] : undefined,
    screenshotDerivations: normalizeDerivationKeys(parsed.screenshotDerivations),
  };
}