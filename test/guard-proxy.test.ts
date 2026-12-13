import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect as netConnect, type Socket } from "node:net";
import { startGuardProxy, type GuardProxyHandle } from "../src/guard-proxy";

// Unit tests for the egress guard proxy with raw socket clients:
// CONNECT tunnelling to a plain TCP echo target (allowed vs blocked),
// absolute-form HTTP forwarding, content-length bodies, and the
// WebSocket-upgrade origin-form resend.

interface EchoServer { port: number; stop: (closeActiveConnections?: boolean) => void }
let echoServer: EchoServer;
let echoPort = 0;
let echoConnections = 0;

let httpServer: ReturnType<typeof Bun.serve>;
let httpPort = 0;
let httpHits = 0;
let lastHttpBody = "";

let proxy: GuardProxyHandle;
let proxyBlocked: Array<{ url: string; reason: string; kind: string }> = [];

let blockingProxy: GuardProxyHandle;
let blockingBlocked: Array<{ url: string; reason: string; kind: string }> = [];

function rawClient(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function readUntil(socket: Socket, predicate: (text: string) => boolean, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for proxy data; got: " + buffer));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (predicate(buffer)) {
        cleanup();
        resolve(buffer);
      }
    };
    const onClose = () => {
      if (buffer !== "") {
        cleanup();
        resolve(buffer);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
    };
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.on("error", onError);
  });
}

beforeAll(async () => {
  echoServer = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        echoConnections += 1;
      },
      data(socket, data) {
        socket.write(data);
      },
      close() {},
      error() {},
    },
  });
  echoPort = echoServer.port ?? 0;

  httpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      httpHits += 1;
      if (request.method === "POST") {
        lastHttpBody = await request.text();
        return new Response("posted:" + lastHttpBody, { headers: { "content-type": "text/plain" } });
      }
      return new Response("hello-http", { headers: { "content-type": "text/plain" } });
    },
  });
  httpPort = httpServer.port ?? 0;

  proxy = await startGuardProxy({
    allowedHosts: ["127.0.0.1:" + String(echoPort), "127.0.0.1:" + String(httpPort)],
    onBlocked: (attempt) => proxyBlocked.push(attempt),
  });
  blockingProxy = await startGuardProxy({
    allowedHosts: ["127.0.0.1:1"],
    onBlocked: (attempt) => blockingBlocked.push(attempt),
  });
});

afterAll(async () => {
  await proxy.stop();
  await blockingProxy.stop();
  httpServer.stop(true);
  echoServer.stop(true);
});

describe("guard proxy CONNECT", () => {
  test("allowed CONNECT tunnels bytes both ways to a validated IP", async () => {
    const before = echoConnections;
    const socket = await rawClient(proxy.port);
    socket.write(
      "CONNECT 127.0.0.1:" + String(echoPort) + " HTTP/1.1\r\nHost: 127.0.0.1:" + String(echoPort) + "\r\n\r\n",
    );
    const head = await readUntil(socket, (text) => text.includes("\r\n\r\n"));
    expect(head).toContain("200");
    expect(echoConnections).toBeGreaterThan(before);
    socket.write("ping-data");
    const echoed = await readUntil(socket, (text) => text.includes("ping-data"));
    expect(echoed).toContain("ping-data");
    socket.destroy();
  });

  test("blocked CONNECT (disallowed host:port) gets 403 and target is never contacted", async () => {
    blockingBlocked = [];
    const before = echoConnections;
    const socket = await rawClient(blockingProxy.port);
    socket.write(
      "CONNECT 127.0.0.1:" + String(echoPort) + " HTTP/1.1\r\nHost: 127.0.0.1:" + String(echoPort) + "\r\n\r\n",
    );
    const head = await readUntil(socket, (text) => text.includes("\r\n\r\n"));
    expect(head).toContain("403");
    expect(echoConnections).toBe(before);
    expect(blockingBlocked.some((a) => a.url === "CONNECT 127.0.0.1:" + String(echoPort) && a.kind === "proxy")).toBe(true);
    socket.destroy();
  });

  test("blocked CONNECT to a private IP with no allowlist gets 403", async () => {
    const openProxy = await startGuardProxy({ onBlocked: (attempt) => blockingBlocked.push(attempt) });
    try {
      const socket = await rawClient(openProxy.port);
      socket.write("CONNECT 192.168.0.1:443 HTTP/1.1\r\nHost: 192.168.0.1:443\r\n\r\n");
      const head = await readUntil(socket, (text) => text.includes("\r\n\r\n"));
      expect(head).toContain("403");
      socket.destroy();
    } finally {
      await openProxy.stop();
    }
  });
});

describe("guard proxy absolute-form HTTP", () => {
  test("allowed absolute-form GET is forwarded to the validated IP with Host preserved", async () => {
    const before = httpHits;
    const socket = await rawClient(proxy.port);
    socket.write(
      "GET http://127.0.0.1:" + String(httpPort) + "/hello HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + String(httpPort) + "\r\nConnection: close\r\n\r\n",
    );
    const text = await readUntil(socket, (t) => t.includes("hello-http"));
    expect(text).toContain("200");
    expect(text).toContain("hello-http");
    expect(httpHits).toBeGreaterThan(before);
    socket.destroy();
  });

  test("blocked absolute-form GET gets 403, records a proxy attempt, and target sees zero hits", async () => {
    blockingBlocked = [];
    const before = httpHits;
    const socket = await rawClient(blockingProxy.port);
    socket.write(
      "GET http://127.0.0.1:" + String(httpPort) + "/hello HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + String(httpPort) + "\r\nConnection: close\r\n\r\n",
    );
    const head = await readUntil(socket, (text) => text.includes("\r\n\r\n"));
    expect(head).toContain("403");
    expect(httpHits).toBe(before);
    expect(
      blockingBlocked.some(
        (a) => a.kind === "proxy" && a.url === "http://127.0.0.1:" + String(httpPort) + "/hello",
      ),
    ).toBe(true);
    socket.destroy();
  });

  test("absolute-form POST with a content-length body is piped (split across writes", async () => {
    lastHttpBody = "";
    const socket = await rawClient(proxy.port);
    const body = "split-body-payload";
    socket.write(
      "POST http://127.0.0.1:" + String(httpPort) + "/echo HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + String(httpPort) + "\r\n" +
        "Content-Type: text/plain\r\n" +
        "Content-Length: " + String(body.length) + "\r\nConnection: close\r\n\r\n" +
        body.slice(0, 5),
    );
    await Bun.sleep(50);
    socket.write(body.slice(5));
    const text = await readUntil(socket, (t) => t.includes("posted:" + body));
    expect(text).toContain("posted:" + body);
    expect(lastHttpBody).toBe(body);
    socket.destroy();
  });
});

describe("guard proxy WebSocket upgrade", () => {
  test("allowed upgrade is re-sent in origin-form and then tunnels both ways", async () => {
    let capturedRequest = "";
    let targetConnections = 0;
    const target = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() {
          targetConnections += 1;
        },
        data(socket, data) {
          const text = Buffer.from(data as Uint8Array).toString("utf8");
          if (capturedRequest === "") {
            capturedRequest = text;
            socket.write(
              "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test-accept\r\n\r\n",
            );
          } else {
            socket.write(data);
          }
        },
        close() {},
        error() {},
      },
    });
    const targetPort = target.port ?? 0;
    const upgradeProxy = await startGuardProxy({
      allowedHosts: ["127.0.0.1:" + String(targetPort)],
    });
    try {
      const socket = await rawClient(upgradeProxy.port);
      socket.write(
        "GET ws://127.0.0.1:" + String(targetPort) + "/ws?x=1 HTTP/1.1\r\n" +
          "Host: 127.0.0.1:" + String(targetPort) + "\r\n" +
          "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      const head = await readUntil(socket, (text) => text.includes("101"));
      expect(head).toContain("101");
      expect(targetConnections).toBe(1);
      // Origin-form on the wire to the target, never the absolute ws:// URI.
      expect(capturedRequest.startsWith("GET /ws?x=1 HTTP/1.1")).toBe(true);
      expect(capturedRequest).not.toContain("ws://");
      socket.write("after-upgrade-bytes");
      const echoed = await readUntil(socket, (text) => text.includes("after-upgrade-bytes"));
      expect(echoed).toContain("after-upgrade-bytes");
      socket.destroy();
    } finally {
      await upgradeProxy.stop();
      target.stop(true);
    }
  });

  test("blocked upgrade gets 403 and the target is never contacted", async () => {
    blockingBlocked = [];
    const before = echoConnections;
    const socket = await rawClient(blockingProxy.port);
    socket.write(
      "GET ws://127.0.0.1:" + String(echoPort) + "/ws HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + String(echoPort) + "\r\n" +
        "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
    );
    const head = await readUntil(socket, (text) => text.includes("\r\n\r\n"));
    expect(head).toContain("403");
    expect(echoConnections).toBe(before);
    expect(blockingBlocked.some((a) => a.url.startsWith("ws://127.0.0.1:"))).toBe(true);
    socket.destroy();
  });
});