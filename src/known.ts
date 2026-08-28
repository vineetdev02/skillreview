import { isNearMiss } from "./distance.js";

/**
 * Well-known MCP server packages, used only as the reference set for the
 * typosquat rule. It does not need to be exhaustive and is deliberately not a
 * whitelist: a package being absent from this list is never a finding, because
 * most real servers are private or niche and flagging them would make the tool
 * useless on the configs that matter.
 *
 * Checked against the registry and the official servers repository on
 * 2026-08-28.
 */
export const KNOWN_SERVERS: readonly string[] = [
  // Reference servers, @modelcontextprotocol scope.
  "@modelcontextprotocol/server-filesystem",
  "@modelcontextprotocol/server-github",
  "@modelcontextprotocol/server-gitlab",
  "@modelcontextprotocol/server-git",
  "@modelcontextprotocol/server-memory",
  "@modelcontextprotocol/server-fetch",
  "@modelcontextprotocol/server-time",
  "@modelcontextprotocol/server-everything",
  "@modelcontextprotocol/server-sequential-thinking",
  "@modelcontextprotocol/server-postgres",
  "@modelcontextprotocol/server-sqlite",
  "@modelcontextprotocol/server-slack",
  "@modelcontextprotocol/server-puppeteer",
  "@modelcontextprotocol/server-brave-search",
  "@modelcontextprotocol/server-google-maps",
  "@modelcontextprotocol/server-redis",
  "@modelcontextprotocol/server-sentry",
  "@modelcontextprotocol/inspector",
  "@modelcontextprotocol/sdk",

  // Widely used vendor servers.
  "@playwright/mcp",
  "@upstash/context7-mcp",
  "@notionhq/notion-mcp-server",
  "@sentry/mcp-server",
  "@browserbasehq/mcp",
  "@21st-dev/magic",
  "@supabase/mcp-server-supabase",
  "@cloudflare/mcp-server-cloudflare",
  "@stripe/mcp",
  "@heroku/mcp-server",
  "firecrawl-mcp",
  "tavily-mcp",
  "exa-mcp-server",
  "figma-developer-mcp",
  "mcp-remote",
  "chrome-devtools-mcp",
] as const;

/** The scopes those servers live under, for the "right name, wrong scope" rule. */
export const KNOWN_SCOPES: readonly string[] = [
  "@modelcontextprotocol",
  "@playwright",
  "@upstash",
  "@notionhq",
  "@sentry",
  "@supabase",
  "@cloudflare",
  "@stripe",
] as const;

/**
 * Unscoped names that describe what a package is rather than which one it is.
 *
 * `@sentry/mcp-server`, `@acme/mcp-server` and `@yourcompany/mcp-server` are
 * three unrelated packages that happen to share a noun. Treating a shared noun
 * as impersonation fires on every vendor who named their package the obvious
 * thing, which is most of them.
 */
const GENERIC_NAMES = new Set([
  "mcp",
  "mcp-server",
  "mcp-client",
  "server",
  "client",
  "core",
  "cli",
  "sdk",
  "tools",
  "magic",
  "inspector",
]);

/** True when a bare name identifies one specific package rather than a category. */
export function isDistinctiveName(bare: string): boolean {
  const name = bare.toLowerCase();
  return !GENERIC_NAMES.has(name) && name.length >= 8;
}

const lookup = new Set(KNOWN_SERVERS.map((name) => name.toLowerCase()));

export function isKnownServer(name: string): boolean {
  return lookup.has(name.toLowerCase());
}

/** `@scope/name` -> `name`; an unscoped name is returned unchanged. */
export function unscoped(name: string): string {
  const slash = name.indexOf("/");
  return name.startsWith("@") && slash !== -1 ? name.slice(slash + 1) : name;
}

export function scopeOf(name: string): string | undefined {
  const slash = name.indexOf("/");
  return name.startsWith("@") && slash !== -1 ? name.slice(0, slash) : undefined;
}

/**
 * Whether a package name looks like a typo of a well-known one, and where the
 * typo is.
 *
 * The comparison is split at the scope on purpose. Measuring the whole string
 * lets a long shared scope pay for a difference in the package name:
 * `@modelcontextprotocol/server-github` and `@modelcontextprotocol/server-gitlab`
 * are 35 characters long and two edits apart, so a whole-string rule calls two
 * genuine, officially published servers typosquats of each other. Comparing
 * only the part that actually differs — the scope when the names match, the
 * name when the scopes match — measures the thing an attacker changed.
 */
export function findTyposquat(
  candidate: string,
): { known: string; distance: number; where: "scope" | "name" } | undefined {
  const scope = scopeOf(candidate)?.toLowerCase();
  const name = unscoped(candidate).toLowerCase();

  for (const known of KNOWN_SERVERS) {
    const knownScope = scopeOf(known)?.toLowerCase();
    const knownName = unscoped(known).toLowerCase();

    if (scope === knownScope) {
      if (name === knownName) continue;
      const near = isNearMiss(name, knownName);
      if (near) return { known, distance: near.distance, where: "name" };
      continue;
    }

    // Different scopes: only a matching package name makes the scope worth
    // measuring. Two packages differing in both halves are simply unrelated.
    if (name === knownName && scope && knownScope) {
      const near = isNearMiss(scope, knownScope);
      if (near) return { known, distance: near.distance, where: "scope" };
    }
  }

  return undefined;
}
