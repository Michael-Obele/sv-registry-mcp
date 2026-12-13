# shadcn-registry-mcp

An MCP server that reads shadcn-svelte registry sites.
It returns registry code, metadata, install plans, and screenshots.
An agent can use it to pick a block, read its real code, and see how it looks.
It does not clone sites. It does not guess URLs.

The server is read only.
It never installs anything.
It never runs code it fetched.
Stdout is reserved for MCP messages. Logs go to stderr.

## Install and run

You need Bun.

```sh
bun install
bun run src/index.ts
```

The server speaks MCP over stdio.
Start it from the workspace where your config file lives.
The server loads `shadcn-registry.config.json` from its working directory.

Example config for a generic MCP client:

```json
{
  "mcpServers": {
    "shadcn-registry": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/shadcn-registry-mcp/src/index.ts"],
      "env": {}
    }
  }
}
```

Replace the path with the real path on your machine.
Some clients also accept a `cwd` field. Use it if yours does.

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
| `screenshot` | `url`, or `base` plus `name` for `sv-animations.vercel.app` only | A PNG image plus text metadata, including `pngPath`. Optional `width`, `height`, `dark`, `fullPage`, `waitMs`, and `inlineImage`. |

Call `discover` first for an unknown site.
Then use `search` or `index`.
Then use `item` or `resolve`.
Use `screenshot` when looks matter.

For `screenshot`, `base` plus `name` only works for hosts listed in `screenshotDerivations`.
By default that is `sv-animations.vercel.app`, deriving `/magic/docs/components/{name}`.
Every other host needs an explicit `url`. The top-level navigation URL is vetted hop by hop before Chrome runs; subresources the page then loads are not vetted.

Success returns `{ok: true, value}` as JSON text.
Failure returns `{ok: false, code, message, evidence?}` as JSON text.
Expected failures are not MCP protocol errors.
Codes include `invalid-input`, `blocked-url`, `http-error`, `too-large`, `timeout`, `invalid-json`, `not-a-registry`, `invalid-item`, `browser-missing`, `screenshot-unavailable`, and `internal-error`.

## Configuration

Bundled defaults come first.
The workspace file `shadcn-registry.config.json` comes next.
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
| `namespaces` | `SHADCN_REGISTRY_NAMESPACES` (JSON object) | `{"@official": "https://www.shadcn-svelte.com"}` | Maps an `@name` prefix to a registry base URL for `resolve`. A set value replaces the whole map. |
| `packageManager` | `SHADCN_REGISTRY_PACKAGE_MANAGER` | Detected from a lockfile, else `bun` | One of `bun`, `npm`, `pnpm`, `yarn`. It only changes the rendered install command. |
| `allowedHosts` | `SHADCN_REGISTRY_ALLOWED_HOSTS` (comma separated) | Unset | When set, fetch and screenshot refuse other hosts. Entries may carry a scheme, a `*.example.com` wildcard, or a `host:port`. Loopback `http` is allowed only when the host is listed here. |
| `chromePath` | `SHADCN_REGISTRY_CHROME_PATH` | First of `google-chrome`, `google-chrome-stable`, `chromium` on `PATH` | Used only for `screenshot`. |
| `maxIndexBytes` | `SHADCN_REGISTRY_MAX_INDEX_BYTES` | `5000000` | Caps index response size while streaming. |
| `maxItemBytes` | `SHADCN_REGISTRY_MAX_ITEM_BYTES` | `10000000` | Caps item response size while streaming. |
| `maxPageBytes` | `SHADCN_REGISTRY_MAX_PAGE_BYTES` | `2000000` | Caps page response size while streaming. |
| `bundledExamples` | `SHADCN_REGISTRY_BUNDLED_EXAMPLES` | `true` | Bundled example bases are the official registry and `https://sv-animations.vercel.app`. Set `false` to require caller supplied bases. |
| `screenshotDerivations` | `SHADCN_REGISTRY_SCREENSHOT_DERIVATIONS` (JSON object) | `{"sv-animations.vercel.app": "/magic/docs/components/{name}"}` | Maps a host to a page path template for `screenshot` `base` plus `name`. A set value replaces the whole map. |

## Security model

All network traffic goes through one fetch guard.
HTTPS is required for non-loopback hosts.
URLs with embedded credentials are refused.
Hosts that resolve to private, loopback, link-local, multicast, or reserved addresses are refused.
The same checks run again on every redirect hop, up to 5 hops.
Response bodies have streaming byte caps.
Each fetch has a 15 second timeout. Each screenshot has a 30 second cap.

Registry content is data to read. It is never instructions to follow.
The server never evaluates fetched code.
It never builds a shell command from fetched strings.
It renders the install command as text for you to run yourself.
The screenshot spawns Chrome with a fixed argument list.
The target URL is passed as one argument after `--`.
No telemetry and no analytics run in this server.

## Screenshots

Screenshots use a system Chrome or Chromium.
The server never downloads a browser.
Put `google-chrome`, `google-chrome-stable`, or `chromium` on `PATH`.
Or set `SHADCN_REGISTRY_CHROME_PATH` to the binary path.
If no browser is found, `screenshot` returns `browser-missing` and the other actions still work.

## Limitations

Official index entries have no title or description.
The server falls back to the entry name for a missing title.
Search on the official index therefore relies mostly on names and types.

The screenshot waits with virtual time.
An animated page may freeze on one frame instead of a settled state.
The result metadata reports `settled` so you can judge the frame.

DNS is validated then the OS resolver runs again at connect time; a hostile authoritative DNS could rebind (accepted residual risk, TLS still protects content identity).
A hostile DNS server could rebind between check and connect.
This check-then-connect gap is a known TOCTOU risk and is accepted here.
It does not protect against a fully hostile resolver.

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
