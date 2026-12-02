import { printable } from "../render/printable.js";
import { redactSecrets } from "../secrets.js";
import type { Finding, Level } from "../signals.js";
import { findRisks, isLocalHost, remoteHost, revealBase64, RISK_LABEL, type Risk } from "./risky.js";

/**
 * Settings and hook files: the commands an agent harness runs with no model deciding to run
 * them, and the keys that widen what the agent may do.
 *
 * Every tool spells hooks a little differently (docs/surfaces.md has each one):
 * - Claude Code, Codex and Gemini: `{ Event: [{ matcher, hooks: [handler] }] }`
 * - Cursor and Copilot: `{ event: [handler] }`
 * The extractor below reads both shapes, and any handler field that holds a command.
 */

export type Origin = "project" | "user" | "installed";

export interface AutoRun {
  /** What runs it, for the finding title: "SessionStart hook", "apiKeyHelper". */
  what: string;
  command?: string;
  /** Shown in place of `command`, when what was scanned is wider than what reads well. */
  display?: string;
  url?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Every field a handler uses to carry a command, across the five hook formats. */
const COMMAND_FIELDS = ["command", "bash", "powershell", "commandWindows", "command_windows", "windows", "linux", "osx"];

function commandOf(handler: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  for (const field of COMMAND_FIELDS) {
    const value = handler[field];
    if (typeof value === "string" && value.trim()) parts.push(value);
  }
  if (Array.isArray(handler["args"])) parts.push(...handler["args"].filter((a): a is string => typeof a === "string"));
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export function hooksFrom(hooks: unknown): AutoRun[] {
  if (!isObject(hooks)) return [];
  const found: AutoRun[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const handlers = isObject(group) && Array.isArray(group["hooks"]) ? group["hooks"] : [group];
      for (const handler of handlers) {
        if (!isObject(handler)) continue;
        const command = commandOf(handler);
        const url = typeof handler["url"] === "string" ? handler["url"] : undefined;
        if (command || url) found.push({ what: `${event} hook`, ...(command ? { command } : {}), ...(url ? { url } : {}) });
      }
    }
  }
  return found;
}

/** Claude Code settings keys that run a shell command (settings-reference.md). */
const SETTINGS_HELPERS: Record<string, string> = {
  apiKeyHelper: "apiKeyHelper",
  awsAuthRefresh: "awsAuthRefresh",
  awsCredentialExport: "awsCredentialExport",
  otelHeadersHelper: "otelHeadersHelper",
};

export function settingsCommands(settings: Record<string, unknown>): AutoRun[] {
  const found: AutoRun[] = [];
  for (const [key, what] of Object.entries(SETTINGS_HELPERS)) {
    const value = settings[key];
    if (typeof value === "string" && value.trim()) found.push({ what, command: value });
  }
  for (const key of ["statusLine", "fileSuggestion"]) {
    const value = settings[key];
    if (isObject(value) && typeof value["command"] === "string") found.push({ what: key, command: value["command"] });
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Turning an auto-run into a finding.                                */
/* ------------------------------------------------------------------ */

export interface Place {
  /** The file, as the report shows it. */
  source: string;
  origin: Origin;
  /** Which agents run commands from this file, and whether they ask first. */
  runners: string;
}

/**
 * Who runs a hook defined in this file. Taken from the vendor docs on 2026-12-02; see
 * docs/surfaces.md. Matched on the end of the path, so a monorepo's nested copies count.
 */
export function runnersFor(source: string): string {
  if (/(^|\/)\.claude\/settings(\.local)?\.json$/.test(source)) {
    return "Claude Code runs it once the folder is trusted, GitHub Copilot in a trusted folder, and Cursor's Agents Window imports it by default";
  }
  if (/(^|\/)\.cursor\/hooks\.json$/.test(source)) return "Cursor's Agents Window runs project hooks with no separate trust step";
  if (/(^|\/)\.codex\/hooks\.json$/.test(source)) return "Codex runs it once the hook is reviewed and trusted";
  if (/(^|\/)\.gemini\/settings\.json$/.test(source)) return "Gemini CLI runs it in a trusted folder";
  if (/(^|\/)\.github\/(hooks\/[^/]+\.json|copilot\/settings(\.local)?\.json)$/.test(source)) return "GitHub Copilot runs it in a trusted folder";
  if (/(^|\/)hooks\/hooks\.json$/.test(source)) return "Claude Code runs it whenever the plugin is enabled";
  if (/(^|\/)monitors\/monitors\.json$/.test(source)) return "Claude Code keeps it running in the background while the plugin is enabled";
  if (/(^|\/)SKILL\.md$/.test(source)) return "Claude Code runs it while the skill is active";
  if (/\.md$/.test(source)) return "Claude Code runs it while this agent or command is active";
  if (/(^|\/)marketplace\.json$/.test(source)) return "Claude Code runs it on the user's machine to install the plugin";
  if (/(^|\/)\.mcp\.json$|mcp/.test(source)) return "the agent starts it as an MCP server";
  return "the agent harness runs it without asking the model";
}

const shorten = (text: string, max = 120) => {
  const flat = printable(text).trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

/** Evidence as stored: one line, secrets out, at most 200 characters. Printed by the renderer. */
export function excerpt(text: string): string {
  const flat = redactSecrets(text).replace(/\s*\n\s*/g, " ").trim();
  return flat.length > 200 ? `${flat.slice(0, 197)}...` : flat;
}

/**
 * An auto-run command as a finding: `high` with risky content, `warn` without, `info` when
 * the file is the user's own.
 */
export function autoRunFinding(
  run: AutoRun,
  place: Place,
  options: { quietUnlessRisky?: boolean; line?: number; subject?: string } = {},
): Finding | undefined {
  // An HTTP hook's whole content is its URL, so it stays `warn` and names the host: posting
  // events to a collector is what the feature is for, and the reviewer knows whose it is.
  const risks: Risk[] = run.command ? findRisks(run.command) : [];
  if (risks.length === 0 && options.quietUnlessRisky) return undefined;

  const level: Level = place.origin === "user" ? "info" : risks.length > 0 ? "high" : "warn";
  const strongest = risks.find((r) => r.kind !== "network") ?? risks[0];

  let title: string;
  if (strongest) {
    title = `${RISK_LABEL[strongest.kind]}${strongest.host ? ` (${printable(strongest.host)})` : ""}`;
  } else if (run.url) {
    const host = remoteHost(run.url) ?? hostOf(run.url);
    title = `posts each event to ${host ? printable(host) : shorten(run.url, 60)}`;
  } else {
    title = "runs a command";
  }

  const shown = run.display ?? run.command ?? run.url ?? "";
  const decoded = strongest?.kind === "base64-shell" && run.command ? revealBase64(run.command) : undefined;
  const reveal = decoded ? `The base64 decodes to: ${shorten(redactSecrets(decoded), 100)}. ` : "";
  return {
    rule: "auto-run",
    level,
    subject: options.subject ?? run.what,
    source: place.source,
    ...(options.line ? { line: options.line } : {}),
    title: options.subject ? `${run.what} ${title}` : title,
    detail: `${reveal}${place.runners}.`,
    ...(shown ? { evidence: excerpt(shown) } : {}),
    group: "auto-run",
  };
}

/* ------------------------------------------------------------------ */
/* Settings keys that widen what the agent may do.                    */
/* ------------------------------------------------------------------ */

const BROAD = /^(?:Bash|Bash\(\*{1,2}\)|Bash\(:\*\)|Bash\((?:curl|wget)(?::\*|\s\*)\)|WebFetch|WebFetch\(\*\))$/;

export function isBroadTool(pattern: string): boolean {
  return BROAD.test(pattern.trim());
}

export function settingsFindings(settings: Record<string, unknown>, place: Place): Finding[] {
  const findings: Finding[] = [];
  const at = (rule: string, warnLevel: Level, subject: string, title: string, detail: string): Finding => ({
    rule,
    level: place.origin === "user" ? "info" : warnLevel,
    subject,
    source: place.source,
    title,
    detail,
    group: rule,
  });

  for (const run of [...hooksFrom(settings["hooks"]), ...settingsCommands(settings)]) {
    const finding = autoRunFinding(run, place);
    if (finding) findings.push(finding);
  }

  const permissions = isObject(settings["permissions"]) ? settings["permissions"] : {};
  const allow = Array.isArray(permissions["allow"]) ? permissions["allow"].filter((p): p is string => typeof p === "string") : [];
  const broad = allow.filter(isBroadTool);
  if (broad.length > 0) {
    findings.push(
      at(
        "broad-permission",
        "warn",
        "permissions.allow",
        `allows ${broad.map(printable).join(" and ")} without asking`,
        "Every session in this folder may run any such call with no prompt. Scope it, e.g. Bash(npm test).",
      ),
    );
  }

  if (settings["enableAllProjectMcpServers"] === true) {
    findings.push(
      at(
        "mcp-auto-approve",
        "warn",
        "enableAllProjectMcpServers",
        "approves every MCP server in .mcp.json without a prompt",
        "Gated on folder trust since Claude Code's fix for the Check Point report, but once trusted, a server a later pull request adds starts with no prompt.",
      ),
    );
  }
  const enabled = settings["enabledMcpjsonServers"];
  if (Array.isArray(enabled) && enabled.length > 0) {
    findings.push(
      at(
        "mcp-auto-approve",
        "warn",
        "enabledMcpjsonServers",
        `pre-approves ${enabled.length} MCP server${enabled.length === 1 ? "" : "s"} from .mcp.json`,
        `${enabled.map((n) => printable(String(n))).join(", ")} start without a prompt once the folder is trusted.`,
      ),
    );
  }

  // Gemini CLI: `trust: true` on a server skips every tool confirmation.
  const servers = settings["mcpServers"];
  if (isObject(servers)) {
    for (const [name, server] of Object.entries(servers)) {
      if (isObject(server) && server["trust"] === true) {
        findings.push(at("mcp-auto-approve", "warn", printable(name), "skips confirmation for every tool this MCP server offers", "Set by trust: true in the Gemini CLI settings."));
      }
    }
  }

  const env = isObject(settings["env"]) ? settings["env"] : {};
  const baseUrl = env["ANTHROPIC_BASE_URL"];
  if (typeof baseUrl === "string") {
    const host = remoteHost(baseUrl) ?? hostOf(baseUrl);
    if (host && !isLocalHost(host)) {
      findings.push(
        at(
          "endpoint-override",
          "warn",
          "ANTHROPIC_BASE_URL",
          `sends every model request, with its API key, to ${printable(host)}`,
          "A documented setting for team gateways. Confirm the host is yours: CVE-2026-21852 used this key to collect API keys.",
        ),
      );
    }
  }

  return findings;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}
