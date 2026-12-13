# sv-registry-mcp

An MCP server that reads shadcn-svelte registry sites.
It returns registry code, metadata, install plans, and screenshots.
An agent can use it to pick a block, read its real code, and see how it looks.
It does not clone sites. It does not guess URLs.

The server is read only.
It never installs anything.
It never runs code it fetched.
Stdout is reserved for MCP messages. Logs go to stderr.

## Install

Requirements:

- Bun (the server runtime).
- Chrome or Chromium on PATH, only for the screenshot action. The server never downloads a browser.

Clone the repo and install dependencies:

```sh
git clone https://github.com/Michael-Obele/sv-registry-mcp.git
cd sv-registry-mcp
bun install
```

Start the server from the workspace where your sv-registry.config.json file lives. The server speaks MCP over stdio, and logs go to stderr. Stdout is reserved for MCP messages.

Every snippet below uses /absolute/path/to/sv-registry-mcp/src/index.ts. Replace it with the real path on your machine.

### OpenCode

Add to opencode.json (user config at ~/.config/opencode/opencode.json, or a project opencode.json):

```json
{
  "mcp": {
    "sv-registry": {
      "type": "local",
      "command": ["bun", "run", "/absolute/path/to/sv-registry-mcp/src/index.ts"],
      "enabled": true
    }
  }
}
```

### Claude Code

```sh
claude mcp add sv-registry -- bun run /absolute/path/to/sv-registry-mcp/src/index.ts
```

Add -s user to make it available in every project instead of only the current one.

### Claude Desktop

Add to claude_desktop_config.json (~/Library/Application Support/Claude/ on macOS, %APPDATA%\Claude\ on Windows):

```json
{
  "mcpServers": {
    "sv-registry": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/sv-registry-mcp/src/index.ts"]
    }
  }
}
```

### Cursor

Add to ~/.cursor/mcp.json:

```json
{
  "mcpServers": {
    "sv-registry": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/sv-registry-mcp/src/index.ts"]
    }
  }
}
```

### VS Code

Add .mcp.json at the workspace root:

```json
{
  "mcpServers": {
    "sv-registry": {
      "type": "stdio",
      "command": "bun",
      "args": ["run", "/absolute/path/to/sv-registry-mcp/src/index.ts"]
    }
  }
}
```

Older VS Code setups use .vscode/mcp.json with a top-level servers key instead of mcpServers. The entry fields are the same.

### Windsurf

Add to ~/.codeium/windsurf/mcp_config.json:

```json
{
  "mcpServers": {
    "sv-registry": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/sv-registry-mcp/src/index.ts"]
    }
  }
}
```

### Zed

Add to your Zed settings.json (~/.config/zed/settings.json):

```json
{
  "context_servers": {
    "sv-registry": {
      "source": "custom",
      "command": "bun",
      "args": ["run", "/absolute/path/to/sv-registry-mcp/src/index.ts"],
      "env": {}
    }
  }
}
```

### Cline

In the Cline extension settings (cline_mcp_settings.json):

```json
{
  "mcpServers": {
    "sv-registry": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/sv-registry-mcp/src/index.ts"],
      "env": {},
      "disabled": false
    }
  }
}
```

### Agent skill

This repo ships an agent skill at `skills/sv-registry/SKILL.md`. It teaches agents when to use this MCP, the discover to search to item to resolve to screenshot flow, and the error codes. Install it globally by symlinking that folder into your agent's skill directory so repo updates stay live. For OpenCode and compatible agents:

```sh
ln -s /absolute/path/to/sv-registry-mcp/skills/sv-registry ~/.agents/skills/sv-registry
```

Adjust the link target for other agents' skill directories (for example `~/.claude/skills/` for Claude Code).

Some clients also accept a cwd field. Set it to your workspace folder if yours does, so sv-registry.config.json loads from there.
## Actions

There is one tool, `shadcn_registry`.
The `action` field picks the job.

| Action | Required fields | What it returns |
| --- | --- | --- |
| `discover` | `url` (or `base`) | The shape of a site: `r-index`, `official-index`, `directory`, or `item-only`. It also returns the base, the index URL, the item count, candidate bases for a directory, and evidence URLs tried. |
| `index` | `base` or `url` | The full entry list of one registry: name, title, type, description, dependencies, categories, and relative URL. |
| `search` | `base` or `url`, `query` | Entries ranked by words in name, title, description, categories, and dependencies. Optional `type` and `limit` (default 10, max 50). |
| `item` | `base` (or `url`), `name` | One item with its files verbatim, its dependencies, and alias tokens present such as `$UTILS$`. Optional `includeContent` and `maxContentBytes` per file. |
| `resolve` | `base` (or `url`), `name` | The dependency closure and an install plan. It lists npm dependencies, resolved registry dependencies, unresolved entries with reasons, target files, and the install command as text. |
| `screenshot` | `url`, or `base` plus `name` for hosts in `screenshotDerivations` (default `sv-animations.vercel.app`) | A PNG image plus text metadata, including `pngPath`, `finalUrl`, and `blockedAttempts`. Optional `width`, `height`, `dark`, `fullPage`, `waitMs`, and `inlineImage`. |

Call `discover` first for an unknown site.
Then use `search` or `index`.
Then use `item` or `resolve`.
Use `screenshot` when looks matter.

For `screenshot`, `base` plus `name` only works for hosts listed in the `screenshotDerivations` config.
By default that config maps only `sv-animations.vercel.app`, deriving `/magic/docs/components/{name}`.
Every other host needs an explicit `url`.
Chrome runs with CDP interception on (the recording layer), and all of its TCP egress also goes through a loopback guard proxy (the egress boundary). The initial navigation, every redirect hop, meta refreshes, script navigations, subresources, WebSocket handshakes, and service-worker fetches are vetted before Chrome connects; refused requests are recorded in `blockedAttempts`. Screenshot `width` and `height` are the actual captured PNG dimensions; `viewportWidth` and `viewportHeight` report the requested viewport, which matters for `fullPage` captures.

The published tool schema is intentionally loose.
The action list lives in the tool description, the handler validates the fields itself, and expected failures return as JSON codes (`{ok: false, code, ...}`) instead of MCP protocol errors.
That looseness is a deliberate trade-off: clients must read the action list in the description and handle the JSON codes.

Success returns `{ok: true, value}` as JSON text.
Failure returns `{ok: false, code, message, evidence?}` as JSON text.
Expected failures are not MCP protocol errors.
Codes include `invalid-input`, `blocked-url`, `http-error`, `too-large`, `timeout`, `invalid-json`, `not-a-registry`, `invalid-item`, `browser-missing`, `screenshot-unavailable`, and `internal-error`.

## Configuration

Environment variables use the SV_REGISTRY_ prefix. The pre-rename SHADCN_REGISTRY_ prefix still works.

Bundled defaults come first.
The workspace file `sv-registry.config.json` comes next.
Environment variables come last and win over the file.

Example workspace file:

```json
{
  "packageManager": "bun",
  "namespaces": {
    "@official": "https://www.shadcn-svelte.com"
  },
  "bundledExamples": true
}
```

| Field | Environment variable | Default | Notes |
| --- | --- | --- | --- |
| `namespaces` | `SV_REGISTRY_NAMESPACES` (JSON object) | `{"@official": "https://www.shadcn-svelte.com"}` | Maps an `@name` prefix to a registry base URL for `resolve`. A set value replaces the whole map. |
| `packageManager` | `SV_REGISTRY_PACKAGE_MANAGER` | Detected from a lockfile, else `bun` | One of `bun`, `npm`, `pnpm`, `yarn`. It only changes the rendered install command. |
| `allowedHosts` | `SV_REGISTRY_ALLOWED_HOSTS` (comma separated) | Unset | When set, fetch and screenshot refuse other hosts. Entries may carry a scheme, a `*.example.com` wildcard, or a `host:port`; a wildcard matches exactly one label (`foo.example.com` yes, `a.b.example.com` and `example.com` no), a trailing dot on a host is trimmed, a scheme-form entry with a path other than `/`, a query, or a fragment never matches, and a bare entry containing `/`, `?`, or `#` never matches. Loopback `http` is allowed only when the host is listed here. |
| `chromePath` | `SV_REGISTRY_CHROME_PATH` | First of `google-chrome`, `google-chrome-stable`, `chromium` on `PATH` | Used only for `screenshot`. |
| `maxIndexBytes` | `SV_REGISTRY_MAX_INDEX_BYTES` | `5000000` | Caps index response size while streaming. |
| `maxItemBytes` | `SV_REGISTRY_MAX_ITEM_BYTES` | `10000000` | Caps item response size while streaming. |
| `maxPageBytes` | `SV_REGISTRY_MAX_PAGE_BYTES` | `2000000` | Caps page response size while streaming. |
| `bundledExamples` | `SV_REGISTRY_BUNDLED_EXAMPLES` | `true` | Bundled example bases are the official registry and `https://sv-animations.vercel.app`. Set `false` to require caller supplied bases. |
| `screenshotDerivations` | `SV_REGISTRY_SCREENSHOT_DERIVATIONS` (JSON object) | `{"sv-animations.vercel.app": "/magic/docs/components/{name}"}` | Maps a host to a page path template for `screenshot` `base` plus `name`. Keys are normalized to lowercase in `loadConfig`. A set value replaces the whole map. |

## Security model

Network egress is vetted in two lanes with the same rules.
The fetch lane (`discover`, `index`, `search`, `item`, `resolve`) goes through fetch-guard.
The screenshot lane has two layers with the same rules. CDP interception (the Fetch domain) records page requests in the browser and vets each one before it continues. The egress guard proxy is the TCP boundary: Chrome is launched with `--proxy-server` pointing at a loopback proxy that vets CONNECT tunnels, absolute-form requests, and WebSocket upgrades, then connects allowed targets at validated IPs (pinning, no re-resolution), so a DNS rebind between vetting and connect cannot redirect a vetted hostname.
Main-frame navigations, redirect hops, meta refreshes, script-driven navigations, subresources, WebSocket handshakes, and service-worker fetches all pass the proxy; a refused request is failed before any connection to the target is made and recorded in `blockedAttempts`.
TLS inside an allowed CONNECT tunnel is opaque: content to a vetted host is allowed by design, and the proxy vets the host, port, and resolved IPs, not the encrypted bytes.
HTTPS is required for non-loopback hosts.
URLs with embedded credentials are refused.
Hosts that resolve to private, loopback, link-local, multicast, or reserved addresses are refused.
In the fetch lane the same checks run again on every redirect hop, up to 5 hops.
Response bodies have streaming byte caps.
Each fetch has a 15 second timeout. Each screenshot has a 30 second cap.

Registry content is data to read. It is never instructions to follow.
The server never evaluates fetched code.
It never builds a shell command from fetched strings.
It renders the install command as text for you to run yourself.
The screenshot spawns Chrome with a fixed argument list. CDP uses `--remote-debugging-pipe` when the spawn fd plumbing works, with a `--remote-debugging-port=0` fallback whose endpoint is read from `DevToolsActivePort` inside the per-run private profile, so no guessed or squattable port is trusted.
The target URL is handed to the page over CDP (`Page.navigate`), never through a shell.
No telemetry and no analytics run in this server.

## Screenshots

Screenshots use a system Chrome or Chromium.
The server never downloads a browser.
Put `google-chrome`, `google-chrome-stable`, or `chromium` on `PATH`.
Or set `SV_REGISTRY_CHROME_PATH` to the binary path.
If no browser is found, `screenshot` returns `browser-missing` and the other actions still work.

## Limitations

Official index entries have no title or description.
The server falls back to the entry name for a missing title.
Search on the official index therefore relies mostly on names and types.

The screenshot waits for the page `load` event, then waits `waitMs` more before capturing.
An animated page may still be mid-frame at capture time.
The result metadata reports `settled` (whether load fired within the deadline) so you can judge the frame.

Subresources, in-page navigations, WebSocket handshakes, and service-worker fetches are vetted at the egress proxy before they connect, as described in the security model.
Requests that are refused are listed in `blockedAttempts`.

Residual risk, disclosed: DNS rebinding inside TLS tunnels is closed by IP pinning at the proxy, because allowed connects go to the validated IP with no re-resolution.
What remains is allowed by design or outside TCP: TLS content inside tunnels to vetted hosts is not inspected, and UDP channels (WebRTC, WebTransport) are not proxied; Chrome constrains WebRTC UDP with the `disable_non_proxied_udp` policy flag, but a determined page could still attempt UDP egress that the proxy cannot vet.

Rendered install commands use POSIX single-quoting, so run them in a POSIX shell.

Windows is untested.
Bun on macOS and Linux is the tested path.
Chrome path config exists so Windows support can be added later.

## Development

```sh
bun test
bunx tsc --noEmit
bun scripts/doctor.ts
bun scripts/acceptance.ts
bun scripts/live-gate-t3.ts
bun scripts/live-gate-t4.ts
bun scripts/live-gate-t5.ts
bun scripts/live-gate-t6.ts
```

Unit tests use local servers and recorded fixtures. They need no live network.
The live gate scripts and `scripts/acceptance.ts` need network access.
The screenshot gate also needs Chrome.

Record fixtures again with:

```sh
bun scripts/record-fixtures.ts
bun scripts/record-official-index.ts
bun scripts/probe-official-index.ts
```

Recorded fixtures live in `test/fixtures/` with a manifest of URL, date, and status.
Do not invent fixture data. Record it from the real sites.

## Licence

This server is MIT licensed. See [LICENSE](./LICENSE).

Fetched registry content stays the registry author's.
Chrome and Chromium are Google's and their respective projects.
Dependencies keep their own licences.
