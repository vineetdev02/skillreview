import { findTyposquat, isDistinctiveName, isKnownServer, KNOWN_SERVERS, scopeOf, unscoped } from "./known.js";
import { resolveServer, type Resolution } from "./resolve.js";
import { inspectMap, SHAPE_LABELS } from "./secrets.js";
import type { ServerEntry } from "./config/types.js";

export type Level = "high" | "warn" | "info";

export interface Finding {
  /** Stable identifier, and what `--ignore` matches on. */
  rule: string;
  level: Level;
  /**
   * What this is about, shown in bold: an MCP server key, a skill or plugin name, a hook event.
   */
  subject: string;
  /** File it was found in, as shown in the report. */
  source: string;
  /** 1-based line in `source`, when the finding has one. */
  line?: number;
  title: string;
  detail?: string;
  /**
   * The other person's text the finding is about: a command, a line, a decoded payload.
   * Kept apart from our own wording so each renderer can quote it safely: a code span in
   * markdown, a line of its own in a terminal. Secrets in it are already redacted.
   */
  evidence?: string;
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
  const at = { subject: entry.name, source: entry.source.label };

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
  at: { subject: string; source: string },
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
    // warn, not high: on 2026-12-02 Anthropic's, Microsoft's and GitHub's own plugins and
    // configs all shipped `npx -y` servers unpinned or at @latest. A rule that fails the build
    // on every official plugin is a rule people switch off, typosquat checks with it.
    findings.push({
      ...at,
      rule: "unpinned",
      level: "warn",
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

function auditName(name: string, findings: Finding[], at: { subject: string; source: string }): void {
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

function auditRemote(entry: ServerEntry, findings: Finding[], at: { subject: string; source: string }): void {
  const raw = entry.url;
  if (!raw) return;

  // Claude Code expands ${VAR} and ${VAR:-default} in a URL. A default is what the URL is
  // when the variable is unset, so that is what gets checked.
  const expanded = raw.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}/g, "$1");
  let url: URL;
  try {
    url = new URL(expanded);
  } catch {
    if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(expanded)) {
      findings.push({
        ...at,
        rule: "unresolved",
        level: "info",
        title: `the url is built from environment variables, so it was not checked`,
        group: "unresolved",
      });
    } else {
      findings.push({ ...at, rule: "bad-url", level: "warn", title: `url is not a valid URL` });
    }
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

  // A server on this machine needs no credential; one on the internet does. But a remote
  // server with no header is how OAuth looks in a config file: the client discovers it at
  // connect time, and Linear, Notion, Sentry and Atlassian all work that way. The 2026-12-02
  // corpus had 152 of these in one vendor repository, so it is info, and says what it knows.
  if (!authorised && !local) {
    findings.push({
      ...at,
      rule: "remote-no-auth",
      level: "info",
      title: `${url.host} is configured with no credential`,
      detail: `No Authorization or API-key header is set. The client will sign in with OAuth when it connects, or the endpoint is open; the file cannot say which.`,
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
    (a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || a.subject.localeCompare(b.subject) || a.rule.localeCompare(b.rule) || a.source.localeCompare(b.source) || (a.line ?? 0) - (b.line ?? 0),
  );
}
