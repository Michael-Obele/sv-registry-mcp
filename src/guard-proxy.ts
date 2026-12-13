import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { connect as netConnect, type Socket as NetSocket } from "node:net";
import {
  validateRequestUrlDetailed,
  type ResolveHostFn,
} from "./fetch-guard";

// Egress guard proxy: the TCP backstop behind Chrome's --proxy-server.
// CDP Fetch interception honours page requests but does not see some
// lanes (WebSocket handshakes, service-worker fetches), so every TCP
// connection Chrome opens is routed through this loopback proxy and
// vetted with the same rules as validateRequestUrl (allowlist incl.
// port rules, IP-range blocks incl. 6to4/Teredo, loopback only if
// allowlisted). Allowed targets are connected at a validated IP
// (pinning, no re-resolution), so a DNS rebind between vetting and
// connect cannot redirect a vetted hostname to a blocked address.
// TLS inside an allowed CONNECT tunnel is opaque by design; UDP is
// not proxied here (Chrome constrains it with a flag, see screenshot).

export interface ProxyBlockedAttempt {
  url: string;
  reason: string;
  kind: "proxy";
}

export interface GuardProxyOptions {
  allowedHosts?: string[];
  resolveHost?: ResolveHostFn;
  signal?: AbortSignal;
  onBlocked?: (attempt: ProxyBlockedAttempt) => void;
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
}

export interface GuardProxyHandle {
  port: number;
  hostname: string;
  url: string;
  stop: () => Promise<void>;
}

const MAX_HEADER_BYTES = 64 * 1024;
const DEFAULT_IDLE_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
]);

type Phase =
  | "headers"
  | "vetting"
  | "tunnel"
  | "http-body"
  | "http-response"
  | "done";

interface ChunkedDecoder {
  buf: Buffer;
  state: "size" | "data" | "trailer" | "done";
  remaining: number;
}

interface ConnState {
  client: Bun.Socket<ConnState> | null;
  phase: Phase;
  chunks: Buffer[];
  upstream: NetSocket | null;
  httpReq: ClientRequest | null;
  httpRes: IncomingMessage | null;
  headerBuf: Buffer;
  bodyMode: "none" | "content-length" | "chunked";
  bodyRemaining: number;
  chunked: ChunkedDecoder | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ParsedHead {
  method: string;
  target: string;
  version: string;
  headers: Array<{ name: string; value: string; raw: string }>;
}

function parseHead(head: string): ParsedHead | null {
  const lines = head.split("\r\n");
  const requestLine = lines[0] ?? "";
  const parts = requestLine.split(/\s+/);
  if (parts.length < 2) return null;
  const method = parts[0] ?? "";
  const target = parts[1] ?? "";
  const version = parts[2] ?? "HTTP/1.1";
  const headers: ParsedHead["headers"] = [];
  for (const line of lines.slice(1)) {
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    headers.push({
      name: line.slice(0, colon).trim().toLowerCase(),
      value: line.slice(colon + 1).trim(),
      raw: line,
    });
  }
  return { method, target, version, headers };
}

function headerValue(head: ParsedHead, name: string): string {
  const values = head.headers.filter((h) => h.name === name).map((h) => h.value);
  return values.join(",");
}

function isUpgradeRequest(head: ParsedHead): boolean {
  const connection = headerValue(head, "connection").toLowerCase();
  const tokens = connection.split(",").map((t) => t.trim());
  return tokens.includes("upgrade") && headerValue(head, "upgrade") !== "";
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number; record: string } | null {
  let host = "";
  let port = defaultPort;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end === -1) return null;
    host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    if (rest.startsWith(":")) {
      const parsed = Number(rest.slice(1));
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) return null;
      port = parsed;
    } else if (rest !== "") {
      return null;
    }
  } else {
    const colonCount = authority.split(":").length - 1;
    if (colonCount === 1) {
      const separator = authority.indexOf(":");
      host = authority.slice(0, separator);
      const parsed = Number(authority.slice(separator + 1));
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) return null;
      port = parsed;
    } else if (colonCount === 0) {
      host = authority;
    } else {
      // Bare IPv6 without brackets: whole authority is the host.
      host = authority;
    }
  }
  if (host === "") return null;
  const recordHost = host.includes(":") ? "[" + host + "]" : host;
  return { host, port, record: recordHost + ":" + String(port) };
}

export async function startGuardProxy(options: GuardProxyOptions = {}): Promise<GuardProxyHandle> {
  const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const connections = new Set<ConnState>();
  let stopped = false;

  const recordBlocked = (url: string, reason: string) => {
    try {
      options.onBlocked?.({ url, reason, kind: "proxy" });
    } catch {
      // recorder must never break the proxy
    }
  };

  const armIdle = (state: ConnState) => {
    if (state.idleTimer !== null) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => destroyConn(state), idleMs);
    if (typeof state.idleTimer.unref === "function") state.idleTimer.unref();
  };

  const destroyConn = (state: ConnState) => {
    if (state.closed) return;
    state.closed = true;
    state.phase = "done";
    if (state.idleTimer !== null) clearTimeout(state.idleTimer);
    state.idleTimer = null;
    try {
      state.upstream?.destroy();
    } catch { /* already gone */ }
    try {
      state.httpRes?.destroy();
    } catch { /* already gone */ }
    try {
      state.httpReq?.destroy();
    } catch { /* already gone */ }
    state.upstream = null;
    state.httpReq = null;
    state.httpRes = null;
    connections.delete(state);
    try {
      state.client?.terminate();
    } catch { /* already gone */ }
  };

  const clientWrite = (state: ConnState, data: string | Buffer): boolean => {
    const client = state.client;
    if (client === null || state.closed) return false;
    try {
      const written = client.write(data);
      const total = typeof data === "string" ? Buffer.byteLength(data) : data.length;
      return written >= total;
    } catch {
      return false;
    }
  };

  const sendSimple = (state: ConnState, statusLine: string) => {
    state.phase = "done";
    try {
      state.client?.end(statusLine + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    } catch {
      destroyConn(state);
    }
  };

  const blocked = (state: ConnState, url: string, reason: string) => {
    if (options.signal?.aborted) {
      sendSimple(state, "HTTP/1.1 502 Bad Gateway");
      return;
    }
    recordBlocked(url, reason);
    sendSimple(state, "HTTP/1.1 403 Forbidden");
  };

  const vet = async (vetUrl: string): Promise<{ url: URL; ips: string[] }> => {
    const detailed = await validateRequestUrlDetailed(
      vetUrl,
      { allowedHosts: options.allowedHosts },
      options.resolveHost,
      { signal: options.signal },
    );
    let ips = detailed.ips;
    if (ips.length === 0) {
      const host = detailed.url.hostname;
      const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
      if (bare.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(bare)) {
        ips = [bare];
      } else if (bare === "localhost" || bare.endsWith(".localhost")) {
        ips = ["127.0.0.1"];
      } else {
        throw new Error("no validated IP for host \"" + bare + "\"");
      }
    }
    return { url: detailed.url, ips };
  };

  const connectPinned = (ips: string[], port: number): Promise<NetSocket> =>
    new Promise<NetSocket>((resolve, reject) => {
      if (ips.length === 0) {
        reject(new Error("no validated IP to connect to"));
        return;
      }
      // Race all validated IPs (still pinned: every candidate was vetted)
      // so a blackholed first address (e.g. an unreachable IPv6) cannot
      // stall the connect until a long per-IP timeout, serially.
      let settled = false;
      let failures = 0;
      let lastError: unknown = null;
      const sockets = new Set<NetSocket>();
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        for (const socket of sockets) socket.destroy();
        reject(new Error("connect timed out to " + ips.join(",") + ":" + String(port)));
      }, connectTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      const finish = () => {
        settled = true;
        clearTimeout(timer);
      };
      for (const ip of ips) {
        const socket = netConnect({ host: ip, port });
        sockets.add(socket);
        socket.once("connect", () => {
          if (settled) {
            socket.destroy();
            return;
          }
          finish();
          for (const other of sockets) {
            if (other !== socket) other.destroy();
          }
          socket.setTimeout(0);
          resolve(socket);
        });
        socket.once("error", (error) => {
          sockets.delete(socket);
          if (settled) return;
          failures += 1;
          lastError = error;
          if (failures >= ips.length) {
            finish();
            reject(lastError instanceof Error ? lastError : new Error("could not connect to any validated IP"));
          }
        });
      }
    });

  const pipeTunnel = (state: ConnState, upstream: NetSocket, initial: Buffer[]) => {
    state.phase = "tunnel";
    state.upstream = upstream;
    upstream.setTimeout(idleMs, () => destroyConn(state));
    upstream.on("data", (chunk: Buffer) => {
      armIdle(state);
      if (!clientWrite(state, chunk)) upstream.pause();
    });
    upstream.on("end", () => {
      try {
        state.client?.end();
      } catch { /* already gone */ }
    });
    upstream.on("error", () => destroyConn(state));
    upstream.on("close", () => {
      if (state.phase === "tunnel") {
        try {
          state.client?.end();
        } catch { /* already gone */ }
      }
    });
    for (const chunk of initial) {
      if (state.closed) return;
      armIdle(state);
      if (!upstream.write(chunk)) {
        state.client?.pause();
        upstream.once("drain", () => state.client?.resume());
        break;
      }
    }
    armIdle(state);
  };

  const feedBody = (state: ConnState, data: Buffer): void => {
    const req = state.httpReq;
    if (req === null) return;
    armIdle(state);
    if (state.bodyMode === "none") {
      req.end();
      state.phase = "http-response";
      return;
    }
    if (state.bodyMode === "content-length") {
      const slice = data.subarray(0, Math.min(data.length, state.bodyRemaining));
      state.bodyRemaining -= slice.length;
      if (slice.length > 0 && !req.write(slice)) state.client?.pause();
      if (state.bodyRemaining <= 0) {
        req.end();
        state.phase = "http-response";
      }
      return;
    }
    // chunked: incremental decode
    const decoder = state.chunked;
    if (decoder === null) return;
    decoder.buf = Buffer.concat([decoder.buf, data]);
    for (;;) {
      if (decoder.state === "done") {
        decoder.buf = Buffer.alloc(0);
        req.end();
        state.phase = "http-response";
        return;
      }
      if (decoder.state === "size") {
        const lineEnd = decoder.buf.indexOf("\r\n");
        if (lineEnd === -1) return;
        const sizeText = decoder.buf.subarray(0, lineEnd).toString("ascii").split(";")[0] ?? "";
        const size = Number.parseInt(sizeText.trim(), 16);
        decoder.buf = decoder.buf.subarray(lineEnd + 2);
        if (!Number.isFinite(size) || size < 0) {
          decoder.state = "done";
          continue;
        }
        if (size === 0) decoder.state = "trailer";
        else {
          decoder.state = "data";
          decoder.remaining = size;
        }
        continue;
      }
      if (decoder.state === "data") {
        const take = Math.min(decoder.buf.length, decoder.remaining);
        if (take > 0) {
          const piece = decoder.buf.subarray(0, take);
          decoder.buf = decoder.buf.subarray(take);
          decoder.remaining -= take;
          if (!req.write(piece)) state.client?.pause();
        }
        if (decoder.remaining > 0) return;
        // need the trailing CRLF after the chunk data
        if (decoder.buf.length < 2) return;
        decoder.buf = decoder.buf.subarray(2);
        decoder.state = "size";
        continue;
      }
      // trailer: consume lines until an empty line
      const lineEnd = decoder.buf.indexOf("\r\n");
      if (lineEnd === -1) return;
      if (lineEnd === 0) {
        decoder.state = "done";
        continue;
      }
      decoder.buf = decoder.buf.subarray(lineEnd + 2);
    }
  };

  const forwardHttp = (
    state: ConnState,
    head: ParsedHead,
    url: URL,
    ips: string[],
    initial: Buffer[],
  ) => {
    const port = url.port === "" ? 80 : Number(url.port);
    const headers: Record<string, string | string[]> = {};
    for (const header of head.headers) {
      if (HOP_BY_HOP.has(header.name)) continue;
      if (header.name === "host") continue;
      if (header.name === "content-length" && headerValue(head, "transfer-encoding").toLowerCase().includes("chunked")) {
        continue;
      }
      const existing = headers[header.name];
      if (existing === undefined) headers[header.name] = header.value;
      else if (Array.isArray(existing)) existing.push(header.value);
      else headers[header.name] = [existing, header.value];
    }
    headers["host"] = url.host;
    headers["connection"] = "close";

    const req = httpRequest(
      {
        host: ips[0] ?? "",
        port,
        method: head.method,
        path: url.pathname + url.search,
        headers,
        setHost: false,
      },
      (res: IncomingMessage) => {
        state.httpRes = res;
        state.phase = "http-response";
        const statusMessage = res.statusMessage ?? "";
        let responseHead = "HTTP/1.1 " + String(res.statusCode ?? 502) + " " + statusMessage + "\r\n";
        const raw = res.rawHeaders;
        for (let i = 0; i + 1 < raw.length; i += 2) {
          responseHead += (raw[i] ?? "") + ": " + (raw[i + 1] ?? "") + "\r\n";
        }
        responseHead += "\r\n";
        if (!clientWrite(state, responseHead)) res.pause();
        res.on("data", (chunk: Buffer) => {
          armIdle(state);
          if (!clientWrite(state, chunk)) res.pause();
        });
        res.on("end", () => {
          state.phase = "done";
          try {
            state.client?.end();
          } catch { /* already gone */ }
          connections.delete(state);
        });
        res.on("error", () => destroyConn(state));
      },
    );
    state.httpReq = req;
    req.on("drain", () => state.client?.resume());
    req.on("error", () => {
      if (state.phase !== "done") sendSimple(state, "HTTP/1.1 502 Bad Gateway");
    });

    const transferEncoding = headerValue(head, "transfer-encoding").toLowerCase();
    const contentLength = Number(headerValue(head, "content-length"));
    if (transferEncoding.includes("chunked")) {
      state.bodyMode = "chunked";
      state.chunked = { buf: Buffer.alloc(0), state: "size", remaining: 0 };
    } else if (Number.isFinite(contentLength) && contentLength > 0) {
      state.bodyMode = "content-length";
      state.bodyRemaining = contentLength;
    } else {
      state.bodyMode = "none";
    }
    state.phase = "http-body";
    if (state.bodyMode === "none") {
      req.end();
      state.phase = "http-response";
    } else {
      for (const chunk of initial) {
        if (state.phase !== "http-body") break;
        feedBody(state, chunk);
      }
    }
    armIdle(state);
  };

  const handleHead = async (state: ConnState, head: ParsedHead, leftover: Buffer) => {
    state.phase = "vetting";
    const queuedAtStart = state.chunks.splice(0, state.chunks.length);
    const withQueued = [leftover, ...queuedAtStart].filter((c) => c.length > 0);

    if (head.method.toUpperCase() === "CONNECT") {
      const authority = parseAuthority(head.target, 443);
      if (authority === null) {
        sendSimple(state, "HTTP/1.1 400 Bad Request");
        return;
      }
      let vetted: { url: URL; ips: string[] };
      try {
        vetted = await vet("https://" + head.target + "/");
      } catch (error) {
        if (!state.closed) blocked(state, "CONNECT " + authority.record, errorMessage(error));
        return;
      }
      if (state.closed || stopped) return;
      let upstream: NetSocket;
      try {
        upstream = await connectPinned(vetted.ips, authority.port);
      } catch {
        if (!state.closed) sendSimple(state, "HTTP/1.1 502 Bad Gateway");
        return;
      }
      if (state.closed || stopped) {
        upstream.destroy();
        return;
      }
      const queuedMid = state.chunks.splice(0, state.chunks.length);
      state.phase = "tunnel";
      state.upstream = upstream;
      clientWrite(state, "HTTP/1.1 200 Connection Established\r\n\r\n");
      pipeTunnel(state, upstream, [...withQueued, ...queuedMid].filter((c) => c.length > 0));
      return;
    }

    // Absolute-form or origin-form request.
    let absolute: URL;
    let originalHref: string;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(head.target)) {
      try {
        absolute = new URL(head.target);
      } catch {
        sendSimple(state, "HTTP/1.1 400 Bad Request");
        return;
      }
      originalHref = absolute.href;
    } else {
      const hostHeader = headerValue(head, "host");
      if (hostHeader === "" || head.target === "*") {
        sendSimple(state, "HTTP/1.1 400 Bad Request");
        return;
      }
      try {
        absolute = new URL("http://" + hostHeader + head.target);
      } catch {
        sendSimple(state, "HTTP/1.1 400 Bad Request");
        return;
      }
      originalHref = absolute.href;
    }

    const scheme = absolute.protocol.toLowerCase();
    let mappedScheme: string;
    if (scheme === "ws:") mappedScheme = "http:";
    else if (scheme === "wss:") mappedScheme = "https:";
    else if (scheme === "http:" || scheme === "https:") mappedScheme = scheme;
    else {
      blocked(state, originalHref, "Refusing " + scheme + " URL: only http/https proxy targets are permitted");
      return;
    }
    const vetUrl = new URL(absolute.href);
    vetUrl.protocol = mappedScheme;

    let vetted: { url: URL; ips: string[] };
    try {
      vetted = await vet(vetUrl.href);
    } catch (error) {
      if (!state.closed) blocked(state, originalHref, errorMessage(error));
      return;
    }
    if (state.closed || stopped) return;
    const queuedMid = state.chunks.splice(0, state.chunks.length);
    const initial = [...withQueued, ...queuedMid].filter((c) => c.length > 0);

    if (isUpgradeRequest(head)) {
      const defaultPort = absolute.protocol === "wss:" || absolute.protocol === "https:" ? 443 : 80;
      const port = absolute.port === "" ? defaultPort : Number(absolute.port);
      let upstream: NetSocket;
      try {
        upstream = await connectPinned(vetted.ips, port);
      } catch {
        if (!state.closed) sendSimple(state, "HTTP/1.1 502 Bad Gateway");
        return;
      }
      if (state.closed || stopped) {
        upstream.destroy();
        return;
      }
      let resent = head.method + " " + absolute.pathname + absolute.search + " " + head.version + "\r\n";
      let sawHost = false;
      for (const header of head.headers) {
        if (header.name === "proxy-connection" || header.name === "proxy-authorization") continue;
        if (header.name === "host") sawHost = true;
        resent += header.raw + "\r\n";
      }
      if (!sawHost) resent += "Host: " + absolute.host + "\r\n";
      resent += "\r\n";
      const headBuf = Buffer.from(resent, "utf8");
      // The 200/101 response itself arrives over the tunnel from upstream.
      pipeTunnel(state, upstream, [headBuf, ...initial].filter((c) => c.length > 0));
      return;
    }

    if (mappedScheme !== "http:") {
      // https absolute-form normally arrives as CONNECT; plaintext
      // forwarding to a TLS port would be wrong, so fail closed.
      blocked(state, originalHref, "Refusing https absolute-form request: https targets use CONNECT");
      return;
    }

    forwardHttp(state, head, absolute, vetted.ips, initial);
  };

  const server = Bun.listen<ConnState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        const state: ConnState = {
          client: socket,
          phase: "headers",
          chunks: [],
          upstream: null,
          httpReq: null,
          httpRes: null,
          headerBuf: Buffer.alloc(0),
          bodyMode: "none",
          bodyRemaining: 0,
          chunked: null,
          idleTimer: null,
          closed: false,
        };
        socket.data = state;
        connections.add(state);
        armIdle(state);
      },
      data(socket, data) {
        const state = socket.data as ConnState;
        if (state === undefined || state === null || state.closed) return;
        armIdle(state);
        const chunk = Buffer.from(data as Uint8Array);
        if (state.phase === "headers") {
          state.headerBuf = Buffer.concat([state.headerBuf, chunk]);
          const headerEnd = state.headerBuf.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (state.headerBuf.length > MAX_HEADER_BYTES) {
              sendSimple(state, "HTTP/1.1 431 Request Header Fields Too Large");
            }
            return;
          }
          if (headerEnd + 4 > MAX_HEADER_BYTES) {
            sendSimple(state, "HTTP/1.1 431 Request Header Fields Too Large");
            return;
          }
          const headText = state.headerBuf.subarray(0, headerEnd).toString("latin1");
          const leftover = Buffer.from(state.headerBuf.subarray(headerEnd + 4));
          state.headerBuf = Buffer.alloc(0);
          const parsed = parseHead(headText);
          if (parsed === null) {
            sendSimple(state, "HTTP/1.1 400 Bad Request");
            return;
          }
          state.phase = "vetting";
          void handleHead(state, parsed, leftover).catch(() => destroyConn(state));
          return;
        }
        if (state.phase === "vetting") {
          state.chunks.push(chunk);
          return;
        }
        if (state.phase === "tunnel") {
          if (state.upstream !== null && !state.upstream.destroyed) {
            if (!state.upstream.write(chunk)) socket.pause();
          }
          return;
        }
        if (state.phase === "http-body") {
          feedBody(state, chunk);
          return;
        }
        // http-response / done: per-request close semantics, discard.
      },
      drain(socket) {
        const state = socket.data as ConnState;
        if (state === undefined || state === null) return;
        state.upstream?.resume();
        state.httpRes?.resume();
      },
      close(socket) {
        const state = socket.data as ConnState;
        if (state === undefined || state === null) return;
        // Client half-close during headers/vetting tears the conn down;
        // in tunnel mode the Bun close handler fires when the client
        // socket is fully closed, so destroy the upstream side too.
        const wasClosed = state.closed;
        if (!wasClosed) {
          state.closed = true;
          if (state.idleTimer !== null) clearTimeout(state.idleTimer);
          try {
            state.upstream?.destroy();
          } catch { /* already gone */ }
          try {
            state.httpReq?.destroy();
          } catch { /* already gone */ }
          connections.delete(state);
        }
      },
      error(socket) {
        const state = socket.data as ConnState;
        if (state === undefined || state === null) return;
        destroyConn(state);
      },
      timeout(socket) {
        const state = socket.data as ConnState;
        if (state !== undefined && state !== null) destroyConn(state);
      },
    },
  });

  // Bun socket idle timeout backstop (the manual timer above is primary).
  const port = server.port;
  return {
    port,
    hostname: "127.0.0.1",
    url: "http://127.0.0.1:" + String(port),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      for (const state of [...connections]) destroyConn(state);
      try {
        server.stop(true);
      } catch {
        try {
          server.stop();
        } catch { /* already stopped */ }
      }
    },
  };
}