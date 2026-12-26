# mcp

Standalone MCP client used by `mcp-call`, `mcp-login`, the `mcp` step, and approval polling. It has no omp dependency and never reads omp's `agent.db`.

```js
import { call, login, expired } from './mcp/index.js'
```

| Export | Contract |
|---|---|
| `async call(config, server, tool, args, timeoutMs)` | Calls one tool and returns the unwrapped JSON value. `timeoutMs` is the total deadline for env expansion, connect, handshake, and the call; when omitted, the server's `timeout` (ms) or `30000` applies. |
| `async login(config, server)` | Runs OAuth login and saves the token in `config.mcp_auth_file`. Returns `{server, authorized, expires_at, refresh, scope}` with no secrets. |
| `expired(config)` | Sync local check. Returns names of configured enabled OAuth servers whose saved login is missing, invalid, or expired and not refreshable. Never throws, never uses the network. |

Errors are `Error` objects with `.code`:

| Code | Meaning |
|---:|---|
| `78` | Settings or config problem: missing/invalid `mcp_config`, unknown/disabled server, unsupported transport, bad command/url/headers/args, malformed `mcp_auth_file`, insecure OAuth URL. |
| `69` | Remote failure: cannot start stdio server, stdio closed, HTTP/network failure, non-2xx HTTP response, invalid response JSON, OAuth callback timeout, expired/revoked or unrefreshable OAuth login. |
| `1` | Tool or JSON-RPC error returned by the server (`isError`, `error.message`). |
| `124` | `call` deadline expired (`timed out`). |

## Settings used

`config.mcp_config` is required for `call` and `login`; `config.mcp_auth_file` is required for `login` and OAuth refresh. Paths are absolute in `s.config`; `~` is also expanded. With no server `cwd`, the working directory is `<data_dir>/project` when it exists, else `data_dir` when it exists, else the current directory. Relative server `cwd` values resolve against `data_dir` (or the current directory when `data_dir` does not exist). `!command` runs in `<data_dir>/project` when it exists, else `data_dir`, else the current directory.

## `mcp_config` format

JSON. Both server maps are accepted:

```json
{ "mcpServers": { "name": { "...": "..." } } }
```

```json
{ "mcp": { "servers": { "name": { "...": "..." } } } }
```

Top-level `disabledServers: ["name"]` or `mcp.disabledServers`, and per-server `enabled: false`, disable a server. Calling or logging in to a disabled server fails with `78`.

### Shared server fields

| Field | Meaning |
|---|---|
| `type` | `stdio`/`local` (default when `command` is present) or `http`/`remote`/`sse`/`streamable-http`/`streamable_http` (default when `url` is present). Anything else fails `78`. |
| `timeout` | Milliseconds. `0`, missing, or invalid-for-use falls back to `30000`; an explicit `timeoutMs` argument wins. |
| `env` / `environment` | Environment variables for stdio servers (`env` wins). Inherits the caller's environment. Values support `${VAR}`, `${VAR:-default}`, bare `VAR` (copies a non-empty env value), and `!command` (`/bin/bash -c`, 10 s cap, trimmed output, cwd `<data_dir>/project` then `<data_dir>` then current directory). `!` failure or empty output, and `null` values, remove that key. |
| `headers` | HTTP request headers. Values use the same dynamic expansion. CR/LF/NUL is rejected. Explicit `Authorization` disables OAuth handling and requires HTTPS unless loopback. |

`${VAR}` expansion is recursive across `command`, `args`, `env`, `cwd`, `url`, `headers`, and OAuth fields. Unset variables without a default stay literal.

### stdio fields

| Field | Meaning |
|---|---|
| `command` | String (POSIX shell-like quoting, not run through a shell) or argv array. Required. |
| `args` | Array or single string appended to `command`. |
| `cwd` | Working directory; expanded, `~` allowed, relative paths resolve against `data_dir` (or the current directory when `data_dir` does not exist). Default: `<data_dir>/project` if present, else `data_dir`, else the current directory. |

Each call starts a fresh server process with stdin/stdout pipes and discards stderr. Wire format is newline-delimited JSON-RPC 2.0; non-JSON banner lines, notifications, and responses with other ids are skipped. Requests: `initialize` (`protocolVersion: "2025-06-18"`, `clientInfo: {name: "omp-automation", version: "1.0"}`), `notifications/initialized`, then `tools/call`. On finish stdin closes, then a short grace before `SIGTERM`/`SIGKILL`; on timeout the child is killed immediately. `Content-Length` framing is not supported.

### HTTP / SSE fields

| Field | Meaning |
|---|---|
| `url` | Streamable HTTP endpoint. http/https; OAuth and Authorization headers require HTTPS unless the host is `localhost` or an IPv4/IPv6 loopback address. Redirects are refused. |
| `headers` | Optional request headers. |
| `oauth` | Optional OAuth configuration, see below. |

The client POSTs JSON-RPC with `Content-Type: application/json` and `Accept: application/json, text/event-stream`, carries `Mcp-Session-Id` returned by the server, sends `MCP-Protocol-Version` after `initialize`, and parses either a JSON response or a `text/event-stream` response (matching `id`, else the last message). `notifications/initialized` accepts an empty `2xx` response. Legacy GET SSE endpoints and redirects are not supported.

## Result mapping

For a `tools/call` result:

1. `structuredContent` (not `null`) is used directly, even when `content` is also present.
2. Otherwise `content` items with `type: "text"` are joined with `"\n"`.
3. Otherwise the raw result object is returned.
4. `isError: true` throws `1`: the joined text (`Denied by policy`), stringified structured content, or stringified raw result.

A string result is then JSON-parsed when possible, including JSON after a leading line (for example `warning line\n{"ok":true}` → `{ok:true}`); otherwise it is returned trimmed. This matches the existing step output behavior.

## OAuth login and refresh

`login(config, server)` supports Authorization Code with PKCE (`S256`) over a loopback callback server. It prints the authorization URL to stderr; it opens a browser only when `oauth.open_browser`/`openBrowser` is `true`, or when unset and both stdout and stderr are TTYs. Set `open_browser: false` for headless use.

Accepted `oauth` fields (also read from a server's `auth` object or top-level server fields):

| Field | Meaning |
|---|---|
| `authorization_url` / `authorizationUrl` | Overrides discovery. |
| `token_url` / `tokenUrl` | Overrides discovery. |
| `registration_url` / `registrationUrl` / `registration_endpoint` | Overrides discovery for dynamic client registration. |
| `client_id` / `clientId`, `client_secret` / `clientSecret` | Static client credentials. Without `client_id`, dynamic registration (RFC 7591) is attempted. |
| `scope` / `scopes` | String or array; joined with spaces. |
| `resource` | OAuth resource indicator; defaults to the discovered resource or server `url`. |
| `redirect_uri` / `redirectUri` | Optional fixed IPv4 loopback http callback URL. Non-IPv4 loopback hosts are rejected with `78` because the callback server binds the IPv4 loopback address. Otherwise an `http` URL on the IPv4 loopback address with a random port and path `/callback`. |
| `callback_port` / `callbackPort` | Optional fixed loopback port. |
| `open_browser` / `openBrowser` | Boolean; see above. |
| `timeout_ms` / `timeoutMs` | Callback wait, default `300000`; timeout fails `69`. |

When endpoints or a client id are missing, metadata discovery tries `/.well-known/oauth-protected-resource` (path-specific then origin), `/.well-known/oauth-authorization-server`, and OpenID configuration variants. Client registration and token requests are form/JSON over HTTPS or loopback only. A token endpoint response must include `access_token`; `expires_in` defaults to 3600 seconds; `refresh_token` and `refresh_expires_in` are stored when returned.

### Token file

`mcp_auth_file` is written atomically with mode `0600` and a private (`0700`) directory when created. Concurrent refresh/login uses a sibling `.lock` file. It never touches omp storage. Format:

```json
{
  "format": 1,
  "servers": {
    "server-name": {
      "url": "https://example.test/mcp",
      "token_url": "https://example.test/token",
      "client_id": "...",
      "client_secret": "...",
      "resource": "https://example.test/mcp",
      "scope": "tools",
      "access_token": "...",
      "refresh_token": "...",
      "expires_at": 1790000000000,
      "refresh_expires_at": 1790000000000
    }
  }
}
```

Timestamps are integer milliseconds. The legacy aliases `access`, `refresh`, `expires`, `tokenUrl`, `clientId`, `clientSecret`, and `refreshExpiresAt` are read if present; a flat `{serverName: entry}` map is also read. Writes always use the canonical shape.

On HTTP calls without an explicit `Authorization` header: a valid access token is attached as `Bearer`; an access token expiring within 30 seconds or expired is refreshed first when a refresh token is usable; a `401` triggers one forced refresh and retry. Refresh rotates and saves the returned refresh token when provided. Refresh failure marks the call failed with `69` and tells the user to run `mcp-login <server>`. Tokens are never written to results or error messages.
