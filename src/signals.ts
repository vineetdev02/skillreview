import { findTyposquat, isDistinctiveName, isKnownServer, KNOWN_SERVERS, scopeOf, unscoped } from "./known.js";
import { resolveServer, type Resolution } from "./resolve.js";
import { inspectMap, SHAPE_LABELS } from "./secrets.js";
import type { ServerEntry } from "./config/types.js";

export type Level = "high" | "warn" | "info";

export interface Finding {
  /** Stable identifier, and what `--ignore` matches on. */
  rule: string;
  level: Level;
  /** The server key this is about. */
  server: string;
  /** Config file it was declared in. */
  source: string;
  title: string;
  detail?: string;
  /**
   * Findings sharing a group collapse into one counted line once there are
   * more than a few. Carried over from `lockreview`, where a registry
   * migration turned into four hundred identical rows.
   */
  group?: string;
}

export interface AuditSummary {
  servers: number;
  stdio: number;
  remote: number;
  /** Servers resolved to an npm package. */
  npm: number;
  /** Servers this version cannot audit, by reason. */
  unresolved: number;
  counts: Record<Level, number>;
}

export interface ServerAudit {
  entry: ServerEntry;
  resolution: Resolution;
  findings: Finding[];
}

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|host\.docker\.internal)$/i;

/** Header names that mean the request carries a credential. */
const AUTH_HEADER = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|cookie)$/i;

export function auditServer(entry: ServerEntry): ServerAudit {
  const resolution = resolveServer(entry);
  const findings: Finding[] = [];
  const at = { server: entry.name, source: entry.source.label };

  if (entry.transport === "stdio") {
    auditStdio(entry, resolution, findings, at);
  } else {
    auditRemote(entry, findings, at);
  }

  // Environment is declared for both transports.
  for (const secret of inspectMap(entry.env)) {
    findings.push({
      ...at,
      rule: "plaintext-secret",
      level: "high",
      title: `${SHAPE_LABELS[secret.shape]} is written into the config`,
      detail: `env.${secret.key} holds a ${secret.length}-character literal. Set it in the environment and write \${${secret.key}} here instead.`,
      group: "plaintext-secret",
    });
  }

  // A disabled server still executes nothing, so its findings are informational
  // rather than gating. Downgrading beats hiding: it is one edit from live.
  if (entry.disabled) {
    for (const finding of findings) finding.level = "info";
  }

  return { entry, resolution, findings };
}

function auditStdio(
  entry: ServerEntry,
  resolution: Resolution,
  findings: Finding[],
  at: { server: string; source: string },
): void {
  if (resolution.kind !== "npm") {
    if (resolution.kind === "container") {
      findings.push({
        ...at,
        rule: "unresolved",
        level: "info",
        title: `runs a container image, which this version does not audit`,
        detail: resolution.image,
        group: "unresolved",
      });
    } else if (resolution.kind === "python" || resolution.kind === "binary") {
      findings.push({
        ...at,
        rule: "unresolved",
        level: "info",
        title:
          resolution.kind === "python"
            ? `runs a Python package, which this version does not audit`
            : `runs "${resolution.command}", which is not an npm package`,
        group: "unresolved",
      });
    }
    // "local" is deliberately silent: a server pointing at a path inside the
    // project is the normal way to run your own, and flagging it would fire on
    // most real configs.
    return;
  }

  const { spec, runner } = resolution;

  if (spec.pinning === "absent" || spec.pinning === "tag") {
    const written = spec.pinning === "absent" ? "no version" : `@${spec.version}`;
    findings.push({
      ...at,
      rule: "unpinned",
      level: "high",
      title: `${spec.name} is unpinned (${written})`,
      detail: `${runner} resolves this at agent start, so the code that runs is whatever was published most recently. Pin it: ${spec.name}@<version>.`,
      group: "unpinned",
    });
  } else if (spec.pinning === "range") {
    findings.push({
      ...at,
      rule: "floating-range",
      level: "warn",
      title: `${spec.name}@${spec.version} is a range, not a version`,
      detail: `A new release inside the range starts running without the config changing.`,
      group: "floating-range",
    });
  }

  auditName(spec.name, findings, at);
}

function auditName(name: string, findings: Finding[], at: { server: string; source: string }): void {
  if (isKnownServer(name)) return;

  const squat = findTyposquat(name);
  if (squat) {
    const edits = squat.distance === 1 ? "one character" : `${squat.distance} characters`;
    findings.push({
      ...at,
      rule: "typosquat",
      level: "high",
      title:
        squat.where === "scope"
          ? `${name} carries the name of ${squat.known} under a scope ${edits} from the real one`
          : `${name} is ${edits} from ${squat.known}`,
      detail: `Check the spelling against the package you meant to install.`,
      group: "typosquat",
    });
    return;
  }

  // The exact name of a well-known server, published somewhere else entirely.
  // Not a typo — a different scope, or no scope at all.
  const bare = unscoped(name);
  const scope = scopeOf(name);
  const impostor = isDistinctiveName(bare)
    ? KNOWN_SERVERS.find(
        (known) => unscoped(known).toLowerCase() === bare.toLowerCase() && scopeOf(known) !== scope,
      )
    : undefined;
  if (impostor) {
    findings.push({
      ...at,
      rule: "name-collision",
      level: "high",
      title: `${name} carries the name of ${impostor}`,
      detail: scope
        ? `Same package name, different scope. Confirm this scope is who you think it is.`
        : `The official package is scoped; this one is not.`,
      group: "name-collision",
    });
  }
}

function auditRemote(entry: ServerEntry, findings: Finding[], at: { server: string; source: string }): void {
  const raw = entry.url;
  if (!raw) return;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    findings.push({ ...at, rule: "bad-url", level: "warn", title: `url is not a valid URL` });
    return;
  }

  const local = LOCAL_HOST.test(url.hostname);

  // Credentials in the URL itself, which end up in shell history and logs.
  if (url.username || url.password) {
    findings.push({
      ...at,
      rule: "secret-in-url",
      level: "high",
      title: `the server URL contains credentials`,
      detail: `Userinfo in a URL is logged wherever the URL is. Move it to a header.`,
      group: "secret-in-url",
    });
  }
  for (const key of url.searchParams.keys()) {
    if (/token|key|secret|password|auth|sig|signature/i.test(key)) {
      findings.push({
        ...at,
        rule: "secret-in-url",
        level: "high",
        title: `the server URL carries "${key}" as a query parameter`,
        detail: `Query strings are logged by proxies and servers. Move it to a header.`,
        group: "secret-in-url",
      });
      break;
    }
  }

  if (url.protocol === "http:" && !local) {
    findings.push({
      ...at,
      rule: "insecure-transport",
      level: "high",
      title: `${url.host} is contacted over plain http`,
      detail: `Everything the agent sends this server, including its credentials, crosses the network in the clear.`,
      group: "insecure-transport",
    });
  }

  const headers = entry.headers ?? {};
  const authorised =
    Object.keys(headers).some((key) => AUTH_HEADER.test(key)) ||
    url.username.length > 0 ||
    [...url.searchParams.keys()].some((key) => /token|key|auth/i.test(key));

  // A server on this machine needs no credential; one on the internet does.
  // "Unauthenticated access" is the top entry in the 2026 MCP Security Top 10.
  if (!authorised && !local) {
    findings.push({
      ...at,
      rule: "remote-no-auth",
      level: "warn",
      title: `${url.host} is configured with no credential`,
      detail: `No Authorization or API-key header is set, so either the endpoint is open or the agent will fail to connect.`,
      group: "remote-no-auth",
    });
  }

  for (const secret of inspectMap(entry.headers)) {
    findings.push({
      ...at,
      rule: "plaintext-secret",
      level: "high",
      title: `${SHAPE_LABELS[secret.shape]} is written into the config`,
      detail: `headers.${secret.key} holds a ${secret.length}-character literal. Move it to an environment variable and reference it, e.g. "Bearer \${TOKEN}".`,
      group: "plaintext-secret",
    });
  }
}

export function summarise(audits: ServerAudit[]): AuditSummary {
  const counts: Record<Level, number> = { high: 0, warn: 0, info: 0 };
  let stdio = 0;
  let remote = 0;
  let npm = 0;
  let unresolved = 0;

  for (const audit of audits) {
    if (audit.entry.transport === "stdio") stdio += 1;
    else remote += 1;
    if (audit.resolution.kind === "npm") npm += 1;
    if (audit.resolution.kind === "container" || audit.resolution.kind === "python" || audit.resolution.kind === "binary") {
      unresolved += 1;
    }
    for (const finding of audit.findings) counts[finding.level] += 1;
  }

  return { servers: audits.length, stdio, remote, npm, unresolved, counts };
}

export const LEVEL_ORDER: Record<Level, number> = { high: 0, warn: 1, info: 2 };

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || a.server.localeCompare(b.server) || a.rule.localeCompare(b.rule),
  );
}
