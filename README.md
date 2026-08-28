# mcpreview

Review your MCP config before an agent runs it.

```bash
npx mcpreview
```

An entry in an `.mcp.json` looks like this:

```json
{ "command": "npx", "args": ["-y", "some-mcp-server"] }
```

That is **unpinned code execution at agent start**. Every time the agent boots it fetches
whatever was published most recently, under a name nobody checked the spelling of, and runs it
with your environment. Nobody reviews these — for the same reason nobody reviews a lockfile: the
file is boring, it is usually fine, and there is no tool that makes looking at it worthwhile.

`mcpreview` is that tool. It reads the configs you already have and prints the handful of entries
worth a second look.

```
mcpreview  4 servers · 3 npm · 1 remote

  .mcp.json  Claude Code · 4 servers

  Worth fixing
    ✗ cleartext  mcp.example.com is contacted over plain http
      Everything the agent sends this server, including its credentials, crosses
      the network in the clear.
      .mcp.json · insecure-transport
    ✗ leaky  a GitHub token is written into the config
      env.GITHUB_TOKEN holds a 24-character literal. Set it in the environment
      and write ${GITHUB_TOKEN} here instead.
      .mcp.json · plaintext-secret
    ✗ squatted  @modelcotnextprotocol/server-github carries the name of
      @modelcontextprotocol/server-github under a scope one character from the real one
      .mcp.json · typosquat
    ✗ unpinned  @acme/some-mcp-server is unpinned (no version)
      npx resolves this at agent start, so the code that runs is whatever was
      published most recently. Pin it: @acme/some-mcp-server@<version>.
      .mcp.json · unpinned

  Worth a look
    ! cleartext  mcp.example.com is configured with no credential
      No Authorization or API-key header is set, so either the endpoint is open
      or the agent will fail to connect.
      .mcp.json · remote-no-auth

  4 worth fixing · 1 worth a look
```

## It sends nothing anywhere

This reads `~/.claude.json`, which is a private file. So, precisely:

- **No network calls.** Not to a registry, not to an advisory database, not anywhere. The whole
  audit is local, which is also why it finishes instantly.
- **No telemetry**, no analytics, no crash reporting.
- **A credential's value is never printed**, never logged, and never written to the JSON output.
  Findings name the *key* — `env.GITHUB_TOKEN` — and say how many characters the value was.

Zero runtime dependencies. 24 kB to download.

## What it looks at

It finds the configs your machine actually has, rather than assuming one path:

| client | where |
| --- | --- |
| Claude Code | `.mcp.json`, `~/.claude.json` (including per-project servers) |
| Claude Desktop | `claude_desktop_config.json` |
| Cursor | `.cursor/mcp.json`, `~/.cursor/mcp.json` |
| VS Code | `.vscode/mcp.json`, the user `mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |

Comments and trailing commas are fine — VS Code documents `mcp.json` as commented JSON.

Use `--project` for only the configs in the current repo, or `--config <path>` for one file.

## What it reports

| rule | level | what it means |
| --- | --- | --- |
| `unpinned` | high | `@latest`, or no version — a different build can run tomorrow |
| `typosquat` | high | one or two characters from a well-known server, in the name or the scope |
| `name-collision` | high | the exact name of a known server, published under a different scope |
| `plaintext-secret` | high | a credential written into the config instead of referenced |
| `secret-in-url` | high | a token in the userinfo or the query string, where proxies log it |
| `insecure-transport` | high | a remote server contacted over plain `http` |
| `floating-range` | warn | `^1.0.0` — a new release inside the range starts running on its own |
| `remote-no-auth` | warn | a public endpoint with no credential configured |
| `unresolved` | info | a container or Python server, named but not audited |

## What it deliberately stays quiet about

A tool that cries wolf gets muted, and a muted tool is an uninstalled tool. So:

- **A local server is normal.** `node ./scripts/mcp.js` is how you run your own. Never flagged.
- **`Bearer ${API_TOKEN}` is the correct answer**, not a finding. Any `${VAR}`, `$VAR` or
  `{{VAR}}` anywhere in a value means the secret lives elsewhere.
- **`localhost` needs neither TLS nor a credential.** Plain `http` to `127.0.0.1` is fine.
- **A private package is normal.** Not being on the well-known list is never a finding — most
  real servers are internal.
- **`@acme/mcp-server` is not impersonating `@sentry/mcp-server`.** A shared generic noun is not
  a collision; only a distinctive name is.
- **Two real servers are not typosquats of each other.** `server-github` and `server-gitlab` are
  two edits apart as whole strings, so the comparison is split at the scope and measures only the
  half that differs.

## In CI

```yaml
- run: npx mcpreview --project --check
```

Exit codes: `0` clean · `1` findings with `--check` · `2` bad usage · `3` could not run.

`--check` fails on `high` by default. `--fail-on warn` tightens it, `--ignore unpinned` drops a
rule, and `--markdown` writes a pull request comment:

```yaml
- run: npx mcpreview --project --markdown >> "$GITHUB_STEP_SUMMARY"
```

The comment carries an HTML marker, so `gh pr comment --edit-last` replaces its own previous
comment rather than stacking one per push.

## Options

```
--config <path>   Audit one file instead of searching
--project         Only the configs in this project, not the per-user ones
--markdown        GitHub-flavoured markdown, for a pull request comment
--json            Machine-readable output (schema: 1)
--all             List every finding instead of collapsing repeats
--check           Exit 1 when a finding is at or above --fail-on
--fail-on <level> high, warn or info                        (default: high)
--ignore <rules>  Rules --check should not fail on, comma-separated
--no-color        Disable colour
--help, --version
```

## Not in 0.1

Everything that needs the network. Install scripts on the resolved package, publisher and
maintainer movement, how recently the package was first published, and OSV advisories all need a
registry lookup, and they are coming behind an explicit `--online` flag — so the promise above
stays true unless you ask for otherwise.

## Licence

MIT
