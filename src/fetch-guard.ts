import { lookup } from "node:dns/promises";

export type FetchGuardErrorCode =
  | "blocked-url"
  | "http-error"
  | "too-large"
  | "timeout"
  | "invalid-json";

export interface FetchGuardErrorOptions {
  status?: number;
  redirectChain?: string[];
}

export class FetchGuardError extends Error {
  readonly code: FetchGuardErrorCode;
  readonly status?: number;
  readonly redirectChain?: string[];

  constructor(code: FetchGuardErrorCode, message: string, options: FetchGuardErrorOptions = {}) {
    super(message);
    this.name = "FetchGuardError";
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.redirectChain !== undefined) this.redirectChain = options.redirectChain;
  }
}

export type ResolveHostResult = string | string[] | Array<{ address: string }>;
export type ResolveHostFn = (
  hostname: string,
) => Promise<ResolveHostResult> | ResolveHostResult;

export interface FetchGuardConfig {
  allowedHosts?: string[];
  maxIndexBytes?: number;
  maxItemBytes?: number;
  maxPageBytes?: number;
}

export interface FetchTextOptions {
  maxBytes?: number;
  timeoutMs?: number;
  config?: FetchGuardConfig;
  resolveHost?: ResolveHostFn;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface FetchTextResult {
  text: string;
  finalUrl: string;
  status: number;
  contentType: string;
  redirectChain: string[];
}

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2_000_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function blocked(message: string, chain?: string[]): FetchGuardError {
  return new FetchGuardError(
    "blocked-url",
    message,
    chain !== undefined ? { redirectChain: [...chain] } : {},
  );
}

function timeoutError(detail: string, chain?: string[]): FetchGuardError {
  return new FetchGuardError("timeout", `Fetch timed out: ${detail}`, {
    redirectChain: chain !== undefined ? [...chain] : undefined,
  });
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseIpv6(ip: string): Uint8Array | null {
  let input = ip.trim().toLowerCase();
  if (input.startsWith("[") && input.endsWith("]")) input = input.slice(1, -1);
  const zoneIndex = input.indexOf("%");
  if (zoneIndex !== -1) input = input.slice(0, zoneIndex);
  if (!input.includes(":")) return null;
  if (input.includes(".")) {
    const lastColon = input.lastIndexOf(":");
    const ipv4 = parseIpv4(input.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const high = ((ipv4[0] ?? 0) << 8) | (ipv4[1] ?? 0);
    const low = ((ipv4[2] ?? 0) << 8) | (ipv4[3] ?? 0);
    input = `${input.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const parseGroups = (section: string): number[] | null => {
    if (section === "") return [];
    const groups: number[] = [];
    for (const part of section.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };
  const halves = input.split("::");
  if (halves.length > 2) return null;
  let groups: number[];
  if (halves.length === 2) {
    const left = parseGroups(halves[0] ?? "");
    const right = parseGroups(halves[1] ?? "");
    if (left === null || right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  } else {
    const only = parseGroups(input);
    if (only === null || only.length !== 8) return null;
    groups = only;
  }
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  groups.forEach((group, index) => {
    bytes[index * 2] = (group >> 8) & 0xff;
    bytes[index * 2 + 1] = group & 0xff;
  });
  return bytes;
}

function isBlockedIpv4(octets: number[]): boolean {
  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;
  const c = octets[2] ?? 0;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const cleaned = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const ipv4 = parseIpv4(cleaned);
  if (ipv4 !== null) return isBlockedIpv4(ipv4);
  const bytes = parseIpv6(cleaned);
  if (bytes === null) return true;
  const allZeroExceptLast = Array.from(bytes.slice(0, 15)).every((byte) => byte === 0);
  if (allZeroExceptLast && bytes[15] === 0) return true;
  if (allZeroExceptLast && bytes[15] === 1) return true;
  const mapped =
    Array.from(bytes.slice(0, 10)).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  if (mapped) {
    return isBlockedIpv4([bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0]);
  }
  const nat64Prefix = [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0];
  if (nat64Prefix.every((byte, index) => bytes[index] === byte)) {
    return isBlockedIpv4([bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0]);
  }
  const firstByte = bytes[0] ?? 0;
  const secondByte = bytes[1] ?? 0;
  if (firstByte === 0xff) return true;
  if ((firstByte & 0xfe) === 0xfc) return true;
  if (firstByte === 0xfe && (secondByte & 0xc0) === 0x80) return true;
  if (firstByte === 0xfe && (secondByte & 0xc0) === 0xc0) return true;
  // 6to4 embeds an IPv4 in bytes 2-5; Teredo in bytes 4-7. Block whole prefixes.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true;
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return true;
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return true;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x02) {
    return true;
  }
  if (
    bytes[0] === 0x01 &&
    Array.from(bytes.slice(1, 8)).every((byte) => byte === 0)
  ) {
    return true;
  }
  return false;
}

function isIpLiteral(hostname: string): boolean {
  return parseIpv4(hostname) !== null || hostname.includes(":");
}

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== null) return ipv4[0] === 127;
  const bytes = parseIpv6(hostname);
  if (bytes !== null) {
    return (
      Array.from(bytes.slice(0, 15)).every((byte) => byte === 0) && bytes[15] === 1
    );
  }
  return false;
}

function stripTrailingDot(value: string): string {
  return value.endsWith(".") ? value.slice(0, -1) : value;
}

function hostnameOf(url: URL): string {
  let hostname = url.hostname.toLowerCase();
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  }
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
  return hostname;
}

interface AllowedEntry {
  host: string;
  port?: number;
  wildcard: boolean;
}

function parseAllowedEntry(raw: string): AllowedEntry | null {
  let value = raw.trim().toLowerCase();
  if (value === "") return null;
  if (value.includes("://")) {
    try {
      const url = new URL(value);
      // Scheme-form entries carrying a path, query, hash, or credentials
      // fail closed: they never match (previously the path was stripped).
      if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
        return null;
      }
      let host = hostnameOf(url);
      let wildcard = false;
      if (host.startsWith("*.")) { wildcard = true; host = host.slice(2); }
      if (host === "") return null;
      return {
        host,
        port: url.port === "" ? undefined : Number(url.port),
        wildcard,
      };
    } catch {
      return null;
    }
  }
  // Bare entries carrying a path, query or fragment fail closed: they
  // never match (previously the path was silently stripped).
  if (/[/?#]/.test(value)) return null;
  let wildcard = false;
  if (value.startsWith("*.")) {
    wildcard = true;
    value = value.slice(2);
  }
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return null;
    const host = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest === "") return { host, wildcard: false };
    if (!rest.startsWith(":")) return null;
    const port = Number(rest.slice(1));
    if (rest.length < 2 || !Number.isInteger(port)) return null;
    return { host, port, wildcard: false };
  }
  const colonCount = value.split(":").length - 1;
  if (colonCount === 1) {
    const separator = value.indexOf(":");
    const host = stripTrailingDot(value.slice(0, separator));
    const port = Number(value.slice(separator + 1));
    if (host === "" || !Number.isInteger(port)) return null;
    return { host, port, wildcard };
  }
  return { host: stripTrailingDot(value), wildcard };
}

function allowedHostMatches(
  hostname: string,
  url: URL,
  allowedHosts: string[],
): boolean {
  const effectivePort =
    url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  return allowedHosts.some((raw) => {
    const entry = parseAllowedEntry(raw);
    if (entry === null) return false;
    let hostMatches: boolean;
    if (entry.wildcard) {
      // Single-label wildcard: *.example.com matches foo.example.com only,
      // not example.com itself and not a.b.example.com.
      const suffix = `.${entry.host}`;
      const label = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : "";
      hostMatches = label !== "" && !label.includes(".");
    } else {
      hostMatches = entry.host === hostname;
    }
    return hostMatches && (entry.port === undefined || entry.port === effectivePort);
  });
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true });
  return records.map((record) => record.address);
}

function normalizeResolved(result: ResolveHostResult): string[] {
  if (typeof result === "string") return result === "" ? [] : [result];
  const ips: string[] = [];
  for (const entry of result) {
    if (typeof entry === "string") {
      if (entry !== "") ips.push(entry);
    } else if (entry !== null && typeof entry === "object" && "address" in entry) {
      const address = (entry as { address: unknown }).address;
      if (typeof address === "string" && address !== "") ips.push(address);
    }
  }
  return ips;
}

async function resolveHostIps(
  hostname: string,
  resolveHost: ResolveHostFn | undefined,
  signal: AbortSignal,
  chain: string[],
): Promise<string[]> {
  const resolver = resolveHost ?? defaultResolveHost;
  let pending: Promise<ResolveHostResult>;
  try {
    pending = Promise.resolve(resolver(hostname));
  } catch (error) {
    throw blocked(`Could not resolve host "${hostname}": ${errorMessage(error)}`, chain);
  }
  void pending.catch(() => undefined);
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(timeoutError(`resolving host "${hostname}"`, chain));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(timeoutError(`resolving host "${hostname}"`, chain)),
      { once: true },
    );
  });
  let result: ResolveHostResult;
  try {
    result = await Promise.race([pending, aborted]);
  } catch (error) {
    if (error instanceof FetchGuardError) throw error;
    throw blocked(`Could not resolve host "${hostname}": ${errorMessage(error)}`, chain);
  }
  return normalizeResolved(result);
}

interface ValidatedHop { url: URL; ips: string[] }

async function validateHopDetailed(
  raw: string,
  options: {
    config?: FetchGuardConfig;
    resolveHost?: ResolveHostFn;
    signal: AbortSignal;
    chain: string[];
  },
): Promise<ValidatedHop> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw blocked(`Invalid URL "${raw}"`, options.chain);
  }
  const hostname = hostnameOf(url);
  if (url.username !== "" || url.password !== "") {
    throw blocked(
      `Refusing URL for host "${hostname}": URLs with embedded credentials are not allowed`,
      options.chain,
    );
  }
  if (hostname === "") {
    throw blocked(`Refusing URL "${raw}": missing hostname`, options.chain);
  }
  const allowedHosts = options.config?.allowedHosts;
  const allowlistSet = allowedHosts !== undefined && allowedHosts.length > 0;
  const allowlisted =
    allowlistSet && allowedHostMatches(hostname, url, allowedHosts);
  const loopbackAllowed = isLoopbackHostname(hostname) && allowlisted;

  if (url.protocol === "https:") {
    // permitted scheme, subject to allowlist and IP checks below
  } else if (url.protocol === "http:" && loopbackAllowed) {
    // permitted loopback exception
  } else {
    throw blocked(
      `Refusing ${url.protocol} URL for host "${hostname}": only https is permitted (http only for allowlisted loopback hosts)`,
      options.chain,
    );
  }
  if (allowlistSet && !allowlisted) {
    throw blocked(`Refusing URL for host "${hostname}": host is not in allowedHosts`, options.chain);
  }
  if (loopbackAllowed) {
    // Pinning callers (guard proxy) need a concrete IP even for loopback:
    // literals pin to themselves; names (localhost) return no IP here and
    // the caller maps them to 127.0.0.1.
    return { url, ips: isIpLiteral(hostname) ? [hostname] : [] };
  }

  if (isIpLiteral(hostname)) {
    if (isBlockedIp(hostname)) {
      throw blocked(
        `Refusing URL for host "${hostname}": IP is in a private, loopback, link-local, multicast or reserved range`,
        options.chain,
      );
    }
    return { url, ips: [hostname] };
  }

  const ips = await resolveHostIps(
    hostname,
    options.resolveHost,
    options.signal,
    options.chain,
  );
  if (ips.length === 0) {
    throw blocked(`Could not resolve host "${hostname}"`, options.chain);
  }
  for (const ip of ips) {
    if (isBlockedIp(ip)) {
      throw blocked(
        `Refusing URL for host "${hostname}": host resolves to blocked IP ${ip}`,
        options.chain,
      );
    }
  }
  return { url, ips };
}

async function validateHop(
  raw: string,
  options: {
    config?: FetchGuardConfig;
    resolveHost?: ResolveHostFn;
    signal: AbortSignal;
    chain: string[];
  },
): Promise<URL> {
  const detailed = await validateHopDetailed(raw, options);
  return detailed.url;
}

export async function assertUrlAllowed(
  input: string | URL,
  config?: FetchGuardConfig,
  resolveHost?: ResolveHostFn,
): Promise<URL> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    return await validateHop(input instanceof URL ? input.href : input, {
      config,
      resolveHost,
      signal: controller.signal,
      chain: [],
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface ValidateRequestUrlOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

// Validate one outgoing request URL (used by the screenshot lane's CDP
// Fetch interception, and available to tests). data:/blob:/about: URLs are
// inert (no egress) and allowed; everything else goes through the same
// checks as the fetch lane: parse, no embedded credentials, https-only
// (http only for allowlisted loopback), allowedHosts, DNS + IP ranges.
export async function validateRequestUrl(
  rawUrl: string,
  config?: FetchGuardConfig,
  resolveHost?: ResolveHostFn,
  options: ValidateRequestUrlOptions = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw blocked(`Invalid URL "${rawUrl}"`, []);
  }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "about:") {
    return parsed;
  }
  const controller = new AbortController();
  const external = options.signal;
  const onAbort = () => controller.abort();
  if (external !== undefined) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    return await validateHop(rawUrl, { config, resolveHost, signal: controller.signal, chain: [] });
  } finally {
    clearTimeout(timer);
    if (external !== undefined) external.removeEventListener("abort", onAbort);
  }
}

export interface ValidateRequestUrlDetailed {
  url: URL;
  ips: string[];
}

// Detailed variant of validateRequestUrl: also returns the validated IPs
// (empty only for loopback names and inert data:/blob:/about: URLs), so
// the guard proxy can pin its TCP connect to a vetted IP with no
// re-resolution at connect time.
export async function validateRequestUrlDetailed(
  rawUrl: string,
  config?: FetchGuardConfig,
  resolveHost?: ResolveHostFn,
  options: ValidateRequestUrlOptions = {},
): Promise<ValidateRequestUrlDetailed> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw blocked(`Invalid URL "${rawUrl}"`, []);
  }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "about:") {
    return { url: parsed, ips: [] };
  }
  const controller = new AbortController();
  const external = options.signal;
  const onAbort = () => controller.abort();
  if (external !== undefined) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    return await validateHopDetailed(rawUrl, { config, resolveHost, signal: controller.signal, chain: [] });
  } finally {
    clearTimeout(timer);
    if (external !== undefined) external.removeEventListener("abort", onAbort);
  }
}

export interface ResolveFinalUrlOptions {
  resolveHost?: ResolveHostFn;
  timeoutMs?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ResolveFinalUrlResult {
  finalUrl: string;
  redirectChain: string[];
  validatedIps: string[];
}

// Chrome DNS pin: first validated IPv4 for a non-literal, non-loopback host.
export function hostResolverRuleArg(hostname: string, ips: string[]): string | undefined {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "" || isIpLiteral(host) || isLoopbackHostname(host)) return undefined;
  const ip = ips.find((candidate) => parseIpv4(candidate) !== null);
  if (ip === undefined) return undefined;
  return `--host-resolver-rules=MAP ${host} ${ip}`;
}

export async function resolveFinalUrl(
  input: string | URL,
  config?: FetchGuardConfig,
  options: ResolveFinalUrlOptions = {},
): Promise<ResolveFinalUrlResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const chain: string[] = [];
  let current = input instanceof URL ? input.href : input;
  let redirects = 0;
  const doFetch = async (url: URL, method: string): Promise<Response> => {
    try {
      return await fetch(url, { method, headers: options.headers, redirect: "manual", signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) throw timeoutError(`after ${timeoutMs}ms resolving ${chain.join(" -> ")}`, chain);
      throw new FetchGuardError("http-error", `Fetch failed for ${url.href}: ${errorMessage(error)}`, { redirectChain: [...chain] });
    }
  };
  try {
    for (;;) {
      const { url, ips } = await validateHopDetailed(current, { config, resolveHost: options.resolveHost, signal: controller.signal, chain });
      chain.push(url.href);
      let response = await doFetch(url, "HEAD");
      if (response.status === 405 || response.status === 501) {
        await cancelBody(response);
        response = await doFetch(url, "GET");
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        await cancelBody(response);
        if (location === null || location === "") {
          throw new FetchGuardError("http-error", `HTTP ${response.status} redirect without Location for ${url.href}`, { status: response.status, redirectChain: [...chain] });
        }
        let next = location;
        try { next = new URL(location, url).href; } catch { /* validateHop reports it next hop */ }
        if (redirects >= MAX_REDIRECTS) {
          throw blocked(`Too many redirects (max ${MAX_REDIRECTS}): ${[...chain, next].join(" -> ")}`, chain);
        }
        redirects += 1;
        current = next;
        continue;
      }
      await cancelBody(response);
      return { finalUrl: url.href, redirectChain: [...chain], validatedIps: [...ips] };
    }
  } finally {
    clearTimeout(timer);
    if (externalSignal !== undefined) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // cancellation is best effort
  }
}

export async function fetchText(
  input: string | URL,
  options: FetchTextOptions = {},
): Promise<FetchTextResult> {
  const maxBytes = options.maxBytes ?? options.config?.maxPageBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`maxBytes must be a non-negative integer, got ${String(maxBytes)}`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive number, got ${String(timeoutMs)}`);
  }

  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const chain: string[] = [];
  let current = input instanceof URL ? input.href : input;
  let redirects = 0;

  try {
    for (;;) {
      const url = await validateHop(current, {
        config: options.config,
        resolveHost: options.resolveHost,
        signal: controller.signal,
        chain,
      });
      chain.push(url.href);

      let response: Response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: options.headers,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw timeoutError(
            `after ${timeoutMs}ms fetching ${chain.join(" -> ")}`,
            chain,
          );
        }
        throw new FetchGuardError(
          "http-error",
          `Fetch failed for ${url.href}: ${errorMessage(error)}`,
          { redirectChain: [...chain] },
        );
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        await cancelBody(response);
        if (location === null || location === "") {
          throw new FetchGuardError(
            "http-error",
            `HTTP ${response.status} redirect without Location for ${url.href}`,
            { status: response.status, redirectChain: [...chain] },
          );
        }
        let next = location;
        try {
          next = new URL(location, url).href;
        } catch {
          // validateHop will report the invalid URL on the next hop
        }
        if (redirects >= MAX_REDIRECTS) {
          throw blocked(
            `Too many redirects (max ${MAX_REDIRECTS}): ${[...chain, next].join(" -> ")}`,
            chain,
          );
        }
        redirects += 1;
        current = next;
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        await cancelBody(response);
        throw new FetchGuardError(
          "http-error",
          `HTTP ${response.status} for ${url.href}`,
          { status: response.status, redirectChain: [...chain] },
        );
      }

      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        await cancelBody(response);
        throw new FetchGuardError(
          "too-large",
          `Response for ${url.href} exceeds ${maxBytes} bytes (content-length ${declaredLength})`,
          { redirectChain: [...chain] },
        );
      }

      let text = "";
      if (response.body !== null) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined) {
              total += value.byteLength;
              if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new FetchGuardError(
                  "too-large",
                  `Response for ${url.href} exceeds ${maxBytes} bytes`,
                  { redirectChain: [...chain] },
                );
              }
              chunks.push(value);
            }
          }
        } catch (error) {
          if (error instanceof FetchGuardError) throw error;
          if (controller.signal.aborted) {
            throw timeoutError(
              `after ${timeoutMs}ms fetching ${chain.join(" -> ")}`,
              chain,
            );
          }
          throw new FetchGuardError(
            "http-error",
            `Failed reading response body for ${url.href}: ${errorMessage(error)}`,
            { redirectChain: [...chain] },
          );
        } finally {
          reader.releaseLock();
        }
        for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
        text += decoder.decode();
      }

      return {
        text,
        finalUrl: url.href,
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        redirectChain: [...chain],
      };
    }
  } finally {
    clearTimeout(timer);
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function fetchJson<T = unknown>(
  input: string | URL,
  options: FetchTextOptions = {},
): Promise<T> {
  const result = await fetchText(input, options);
  try {
    return JSON.parse(result.text) as T;
  } catch (error) {
    throw new FetchGuardError(
      "invalid-json",
      `Invalid JSON from ${result.finalUrl}: ${errorMessage(error)}`,
      { status: result.status, redirectChain: [...result.redirectChain] },
    );
  }
}