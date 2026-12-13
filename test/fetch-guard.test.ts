import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  FetchGuardError,
  assertUrlAllowed,
  fetchJson,
  fetchText,
  hostResolverRuleArg,
  isBlockedIp,
  resolveFinalUrl,
  validateRequestUrl,
  type FetchGuardErrorCode,
} from "../src/fetch-guard";

let server: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let port = 0;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/text") return new Response("hello");
      if (pathname === "/json") return Response.json({ ok: true });
      if (pathname === "/redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "/text" },
        });
      }
      if (pathname === "/redirect-metadata") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      if (pathname === "/loop") {
        return new Response(null, {
          status: 302,
          headers: { location: "/loop" },
        });
      }
      if (pathname === "/big") return new Response("x".repeat(10_000));
      if (pathname === "/not-found") return new Response("nope", { status: 404 });
      if (pathname === "/slow") {
        await Bun.sleep(300);
        return new Response("slow");
      }
      return new Response("missing", { status: 404 });
    },
  });
  port = server.port ?? 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  server.stop(true);
});

function loopbackConfig() {
  return { allowedHosts: [`127.0.0.1:${port}`] };
}

async function expectGuardError(
  promise: Promise<unknown>,
  code: FetchGuardErrorCode,
): Promise<FetchGuardError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FetchGuardError);
    const guardError = error as FetchGuardError;
    expect(guardError.code).toBe(code);
    return guardError;
  }
  throw new Error(`expected FetchGuardError with code "${code}" but the promise resolved`);
}

const publicResolver = async () => ["93.184.216.34"];
const noDnsResolver = async (): Promise<string[]> => {
  throw new Error("DNS must not be called for this URL");
};

describe("fetch-guard allowed loopback server", () => {
  test("fetches text from the local server", async () => {
    const result = await fetchText(`${baseUrl}/text`, {
      maxBytes: 1000,
      config: loopbackConfig(),
    });
    expect(result.text).toBe("hello");
    expect(result.status).toBe(200);
    expect(result.finalUrl).toBe(`${baseUrl}/text`);
  });

  test("fetches and parses JSON", async () => {
    const data = await fetchJson<{ ok: boolean }>(`${baseUrl}/json`, {
      maxBytes: 1000,
      config: loopbackConfig(),
    });
    expect(data).toEqual({ ok: true });
  });

  test("invalid JSON throws invalid-json", async () => {
    await expectGuardError(
      fetchJson(`${baseUrl}/text`, { maxBytes: 1000, config: loopbackConfig() }),
      "invalid-json",
    );
  });

  test("follows a local redirect and records the chain", async () => {
    const result = await fetchText(`${baseUrl}/redirect`, {
      maxBytes: 1000,
      config: loopbackConfig(),
    });
    expect(result.text).toBe("hello");
    expect(result.finalUrl).toBe(`${baseUrl}/text`);
    expect(result.redirectChain).toEqual([
      `${baseUrl}/redirect`,
      `${baseUrl}/text`,
    ]);
  });

  test("loopback allowedHosts without a port also matches", async () => {
    const result = await fetchText(`${baseUrl}/text`, {
      maxBytes: 1000,
      config: { allowedHosts: ["127.0.0.1"] },
    });
    expect(result.text).toBe("hello");
  });

  test("non-2xx throws http-error with status", async () => {
    const error = await expectGuardError(
      fetchText(`${baseUrl}/not-found`, {
        maxBytes: 1000,
        config: loopbackConfig(),
      }),
      "http-error",
    );
    expect(error.status).toBe(404);
    expect(error.message).toContain("404");
  });

  test("over-cap body throws too-large", async () => {
    await expectGuardError(
      fetchText(`${baseUrl}/big`, { maxBytes: 100, config: loopbackConfig() }),
      "too-large",
    );
  });

  test("slow response throws timeout", async () => {
    await expectGuardError(
      fetchText(`${baseUrl}/slow`, {
        maxBytes: 1000,
        timeoutMs: 30,
        config: loopbackConfig(),
      }),
      "timeout",
    );
  });

  test("redirect to the metadata IP is blocked", async () => {
    await expectGuardError(
      fetchText(`${baseUrl}/redirect-metadata`, {
        maxBytes: 1000,
        config: loopbackConfig(),
      }),
      "blocked-url",
    );
  });

  test("redirect loop exceeds the hop limit", async () => {
    await expectGuardError(
      fetchText(`${baseUrl}/loop`, {
        maxBytes: 1000,
        config: loopbackConfig(),
      }),
      "blocked-url",
    );
  });
});

describe("fetch-guard blocked URLs", () => {
  test("blocks the cloud metadata IP over http", async () => {
    await expectGuardError(
      fetchText("http://169.254.169.254/latest/meta-data/", {
        maxBytes: 1000,
        config: loopbackConfig(),
        resolveHost: noDnsResolver,
      }),
      "blocked-url",
    );
  });

  test("blocks the cloud metadata IP over https without DNS", async () => {
    await expectGuardError(
      fetchText("https://169.254.169.254/latest/meta-data/", {
        maxBytes: 1000,
        resolveHost: noDnsResolver,
      }),
      "blocked-url",
    );
  });

  test("blocks URLs with embedded credentials", async () => {
    await expectGuardError(
      fetchText("https://user:pass@example.com/", {
        maxBytes: 1000,
        resolveHost: noDnsResolver,
      }),
      "blocked-url",
    );
  });

  test("blocks plain http to a non-loopback host", async () => {
    await expectGuardError(
      fetchText("http://example.com/", {
        maxBytes: 1000,
        resolveHost: publicResolver,
      }),
      "blocked-url",
    );
  });

  test("blocks a public hostname resolving to a private IP", async () => {
    await expectGuardError(
      fetchText("https://example.com/", {
        maxBytes: 1000,
        resolveHost: async () => ["10.0.0.5"],
      }),
      "blocked-url",
    );
  });

  test("blocks when any resolved IP is private", async () => {
    await expectGuardError(
      fetchText("https://example.com/", {
        maxBytes: 1000,
        resolveHost: async () => ["93.184.216.34", "192.168.1.1"],
      }),
      "blocked-url",
    );
  });

  test("blocks literal private IPs without DNS", async () => {
    await expectGuardError(
      fetchText("https://192.168.1.1/", {
        maxBytes: 1000,
        resolveHost: noDnsResolver,
      }),
      "blocked-url",
    );
  });

  test("blocks loopback http when the host is not allowlisted", async () => {
    await expectGuardError(
      fetchText(`${baseUrl}/text`, { maxBytes: 1000 }),
      "blocked-url",
    );
  });

  test("blocks hosts outside allowedHosts when the allowlist is set", async () => {
    await expectGuardError(
      fetchText("https://example.com/", {
        maxBytes: 1000,
        config: { allowedHosts: ["other.example"] },
        resolveHost: noDnsResolver,
      }),
      "blocked-url",
    );
  });

  test("blocks IPv6 documentation-range literals without DNS", async () => {
    await expectGuardError(
      fetchText("https://[2001:db8::1]/", {
        maxBytes: 1000,
        resolveHost: noDnsResolver,
      }),
      "blocked-url",
    );
  });

  test("blocks object-shaped resolver results with a private IP", async () => {
    await expectGuardError(
      fetchText("https://example.com/", {
        maxBytes: 1000,
        resolveHost: async () => [{ address: "172.16.0.9" }],
      }),
      "blocked-url",
    );
  });

  test("blocks loopback hosts whose port is not allowlisted", async () => {
    await expectGuardError(
      fetchText(`${baseUrl}/text`, {
        maxBytes: 1000,
        config: { allowedHosts: ["127.0.0.1:1"] },
      }),
      "blocked-url",
    );
  });
});

describe("6to4 and Teredo embedded IPv4", () => {
  test("blocks 2002::/16 embedding 127.0.0.1", async () => {
    await expectGuardError(assertUrlAllowed("https://[2002:7f00:1::1]/", undefined, noDnsResolver), "blocked-url");
  });

  test("blocks Teredo embedding 127.0.0.1", async () => {
    await expectGuardError(assertUrlAllowed("https://[2001::7f00:1]/", undefined, noDnsResolver), "blocked-url");
  });
});

describe("allowedHosts entry forms", () => {
  test("strips scheme and matches wildcard subdomains", async () => {
    const url = await assertUrlAllowed("https://sub.example.com/", { allowedHosts: ["https://*.example.com"] }, publicResolver);
    expect(url.hostname).toBe("sub.example.com");
  });

  test("wildcard does not match the apex", async () => {
    await expectGuardError(assertUrlAllowed("https://example.com/", { allowedHosts: ["*.example.com"] }, publicResolver), "blocked-url");
  });

  test("wildcard with port matches only that port", async () => {
    const url = await assertUrlAllowed("https://a.example.com:8443/", { allowedHosts: ["*.example.com:8443"] }, publicResolver);
    expect(url.port).toBe("8443");
    await expectGuardError(assertUrlAllowed("https://a.example.com/", { allowedHosts: ["*.example.com:8443"] }, publicResolver), "blocked-url");
  });

  test("bare host:port matches", async () => {
    const url = await assertUrlAllowed("https://example.com:8443/x", { allowedHosts: ["example.com:8443"] }, publicResolver);
    expect(url.href).toBe("https://example.com:8443/x");
  });

  test("wildcard is single-label: a.b.example.com does not match *.example.com", async () => {
    await expectGuardError(assertUrlAllowed("https://a.b.example.com/", { allowedHosts: ["*.example.com"] }, publicResolver), "blocked-url");
  });

  test("bare entries with a path or query fail closed (no match)", async () => {
    await expectGuardError(
      fetchText(`${baseUrl}/text`, { maxBytes: 1000, config: { allowedHosts: [`127.0.0.1:${port}/evil`] } }),
      "blocked-url",
    );
    await expectGuardError(
      fetchText(`${baseUrl}/text`, { maxBytes: 1000, config: { allowedHosts: [`127.0.0.1:${port}?x=1`] } }),
      "blocked-url",
    );
    await expectGuardError(
      assertUrlAllowed("https://example.com/", { allowedHosts: ["example.com/path"] }, publicResolver),
      "blocked-url",
    );
  });

  test("bare host entries trim a trailing dot", async () => {
    const url = await assertUrlAllowed("https://foo.example.com/", { allowedHosts: ["foo.example.com."] }, publicResolver);
    expect(url.hostname).toBe("foo.example.com");
    const wildcardUrl = await assertUrlAllowed("https://bar.example.com/", { allowedHosts: ["*.example.com."] }, publicResolver);
    expect(wildcardUrl.hostname).toBe("bar.example.com");
  });  test("scheme-form entries with a path, query, or hash fail closed (no match)", async () => {
    await expectGuardError(assertUrlAllowed("https://example.com/", { allowedHosts: ["https://example.com/path"] }, publicResolver), "blocked-url");
    await expectGuardError(assertUrlAllowed("https://example.com/", { allowedHosts: ["https://example.com/?x=1"] }, publicResolver), "blocked-url");
    await expectGuardError(assertUrlAllowed("https://example.com/", { allowedHosts: ["https://example.com/#frag"] }, publicResolver), "blocked-url");
    await expectGuardError(assertUrlAllowed("https://foo.example.com/", { allowedHosts: ["https://*.example.com/p"] }, publicResolver), "blocked-url");
  });

  test("scheme-form entries trim a trailing dot", async () => {
    const url = await assertUrlAllowed("https://example.com/", { allowedHosts: ["https://example.com./"] }, publicResolver);
    expect(url.hostname).toBe("example.com");
  });

  test("unknown entry forms fail closed", async () => {
    await expectGuardError(assertUrlAllowed("https://example.com/", { allowedHosts: ["not a host!!"] }, publicResolver), "blocked-url");
    await expectGuardError(assertUrlAllowed("https://example.com/", { allowedHosts: ["[::1"] }, publicResolver), "blocked-url");
  });
});

describe("resolveFinalUrl", () => {
  test("walks a same-host redirect and records the chain", async () => {
    const result = await resolveFinalUrl(`${baseUrl}/redirect`, loopbackConfig());
    expect(result.finalUrl).toBe(`${baseUrl}/text`);
    expect(result.redirectChain).toEqual([`${baseUrl}/redirect`, `${baseUrl}/text`]);
  });

  test("blocks a redirect to the metadata IP with chain evidence", async () => {
    const error = await expectGuardError(resolveFinalUrl(`${baseUrl}/redirect-metadata`, loopbackConfig()), "blocked-url");
    expect(error.redirectChain).toContain(`${baseUrl}/redirect-metadata`);
  });
});

describe("hostResolverRuleArg", () => {
  test("pins first validated IPv4 for a public hostname", () => {
    expect(hostResolverRuleArg("example.com", ["93.184.216.34"])).toBe("--host-resolver-rules=MAP example.com 93.184.216.34");
  });

  test("skips pin for loopback, literals, and IPv6-only results", () => {
    expect(hostResolverRuleArg("127.0.0.1", ["127.0.0.1"])).toBeUndefined();
    expect(hostResolverRuleArg("[2001:4860:4860::8888]", ["2001:4860:4860::8888"])).toBeUndefined();
    expect(hostResolverRuleArg("example.com", ["2606:4700:4700::1111"])).toBeUndefined();
  });
});
describe("validateRequestUrl", () => {
  test("allows inert data: URLs", async () => {
    const url = await validateRequestUrl("data:text/plain,hello", { allowedHosts: ["other.example"] });
    expect(url.protocol).toBe("data:");
  });

  test("blocks the metadata IP literal", async () => {
    await expectGuardError(
      validateRequestUrl("http://169.254.169.254/latest/", undefined, noDnsResolver),
      "blocked-url",
    );
  });

  test("allows allowlisted loopback http and blocks other loopback ports", async () => {
    const url = await validateRequestUrl(`${baseUrl}/text`, loopbackConfig());
    expect(url.href).toBe(`${baseUrl}/text`);
    await expectGuardError(
      validateRequestUrl(`${baseUrl}/text`, { allowedHosts: ["127.0.0.1:1"] }),
      "blocked-url",
    );
  });
});

describe("isBlockedIp", () => {
  test("blocks 6to4 and Teredo transition ranges and allows public IPs", () => {
    expect(isBlockedIp("2002:7f00:1::1")).toBe(true);
    expect(isBlockedIp("2001::7f00:1")).toBe(true);
    expect(isBlockedIp("93.184.216.34")).toBe(false);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
  });
});
