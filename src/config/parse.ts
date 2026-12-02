import { parseJsonc } from "./jsonc.js";
import type { ClientKind, ConfigSource, ParsedConfig, ServerEntry, Transport } from "./types.js";

/**
 * Every client spells the same thing differently, and one of them nests it.
 *
 * - Claude Code, Claude Desktop, Cursor, Windsurf: `{ "mcpServers": { … } }`
 * - VS Code: `{ "servers": { … } }`, with `"type"` where the others infer
 * - Claude Code's `~/.claude.json` *also* carries `projects[<path>].mcpServers`,
 *   which is where a per-project server actually lives. Reading only the top
 *   level finds nothing on most real machines.
 *
 * Anything that is not an object is skipped with a note rather than throwing:
 * one malformed entry must not cost the audit of the other nine.
 */
export function parseConfig(text: string, source: ConfigSource): ParsedConfig {
  const root = parseJsonc(text, source.label);
  const notes: string[] = [];
  const servers: ServerEntry[] = [];

  if (!isRecord(root)) {
    return { source, servers, notes: [`${source.label}: top level is not an object`] };
  }

  const topLevel = pickServerMap(root);
  if (topLevel) collect(topLevel.map, source, undefined, servers, notes);

  // Claude Code's per-project section.
  const projects = root["projects"];
  if (isRecord(projects)) {
    for (const [projectPath, value] of Object.entries(projects)) {
      if (!isRecord(value)) continue;
      const nested = pickServerMap(value);
      if (nested) collect(nested.map, source, projectPath, servers, notes);
    }
  }

  return { source, servers, notes };
}

function pickServerMap(root: Record<string, unknown>): { map: Record<string, unknown> } | undefined {
  for (const key of ["mcpServers", "servers"]) {
    const value = root[key];
    if (isRecord(value)) return { map: value };
  }
  return undefined;
}

function collect(
  map: Record<string, unknown>,
  source: ConfigSource,
  project: string | undefined,
  out: ServerEntry[],
  notes: string[],
): void {
  for (const [name, raw] of Object.entries(map)) {
    if (!isRecord(raw)) {
      notes.push(`${source.label}: server "${name}" is not an object, skipped`);
      continue;
    }

    const url = stringOr(raw["url"]) ?? stringOr(raw["serverUrl"]);
    const command = stringOr(raw["command"]);

    // A server is remote if it has a URL, local if it has a command. An entry
    // with neither is malformed; an entry with both is ambiguous, and the URL
    // wins because that is what the client will dial.
    if (!url && !command) {
      // An empty "url": "" is a slot a template leaves for the user to fill in: nothing can
      // start from it, so there is nothing to audit and nothing worth a note. Only an entry
      // with neither key at all is malformed.
      const placeholder = raw["url"] === "" || raw["serverUrl"] === "" || raw["command"] === "";
      if (!placeholder) notes.push(`${source.label}: server "${name}" has neither a command nor a url, skipped`);
      continue;
    }

    const entry: ServerEntry = {
      name,
      transport: resolveTransport(raw, url),
      source,
      ...(project !== undefined ? { project } : {}),
      ...(raw["disabled"] === true ? { disabled: true } : {}),
    };

    if (url) {
      entry.url = url;
      const headers = recordOfStrings(raw["headers"]);
      if (headers) entry.headers = headers;
    } else if (command) {
      entry.command = command;
      entry.args = arrayOfStrings(raw["args"]) ?? [];
    }

    const env = recordOfStrings(raw["env"]);
    if (env) entry.env = env;

    out.push(entry);
  }
}

function resolveTransport(raw: Record<string, unknown>, url: string | undefined): Transport {
  // VS Code writes `type`; some configs write `transport`. Trust the declared
  // value when it is one we know, and fall back to the shape otherwise.
  const declared = (stringOr(raw["type"]) ?? stringOr(raw["transport"]))?.toLowerCase();
  if (declared === "http" || declared === "streamable-http") return "http";
  if (declared === "sse") return "sse";
  if (declared === "stdio") return "stdio";
  return url ? "http" : "stdio";
}

/** Detects the client from the path, which is the only signal that is reliable. */
export function clientFor(absolutePath: string): ClientKind {
  const path = absolutePath.replace(/\\/g, "/");
  if (path.includes("/.cursor/")) return "cursor";
  if (path.includes("/.vscode/") || /\/User\/mcp\.json$/.test(path)) return "vscode";
  if (path.includes("/.codeium/") || path.includes("windsurf")) return "windsurf";
  if (/claude_desktop_config\.json$/.test(path)) return "claude-desktop";
  if (/\.claude\.json$/.test(path) || /\.mcp\.json$/.test(path)) return "claude-code";
  return "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function arrayOfStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function recordOfStrings(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    // Numbers and booleans appear in real configs (a PORT, a flag). Coerce
    // rather than drop, so the key is still available to the secret rules.
    if (typeof item === "string") out[key] = item;
    else if (typeof item === "number" || typeof item === "boolean") out[key] = String(item);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
