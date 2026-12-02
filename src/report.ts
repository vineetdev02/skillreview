import type { SurfaceCounts } from "./agent/scan.js";
import type { ClientKind } from "./config/types.js";
import type { AuditSummary, Finding, ServerAudit } from "./signals.js";
import type { TreeCounts } from "./tree/walk.js";

export interface SourceSummary {
  label: string;
  client: ClientKind;
  servers: number;
}

export interface Report {
  version: string;
  sources: SourceSummary[];
  audits: ServerAudit[];
  findings: Finding[];
  summary: AuditSummary;
  /** The agent layer: skills, plugins, settings, hooks, prompts and instruction files. */
  agent: AgentSummary;
  /** Caveats: unreadable files, skipped entries, where discovery looked. */
  notes: string[];
}

export interface AgentSummary {
  surfaces: SurfaceCounts;
  files: TreeCounts;
}

export function agentIsEmpty(agent: AgentSummary): boolean {
  return agent.files.walked === 0;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What the agent layer held, then what happened to its files, as two plain lines. */
export function agentLines(agent: AgentSummary): [string, string] | undefined {
  if (agentIsEmpty(agent)) return undefined;
  const { surfaces: s, files: f } = agent;
  const held = [
    s.skills > 0 ? count(s.skills, "skill") : "",
    s.plugins > 0 ? count(s.plugins, "plugin") : "",
    s.configs > 0 ? count(s.configs, "settings or hook file") : "",
    s.prompts > 0 ? count(s.prompts, "agent or command file") : "",
    s.instructions > 0 ? count(s.instructions, "instruction file") : "",
  ].filter(Boolean);
  const files = [
    `${f.read} read`,
    f.assets > 0 ? count(f.assets, "image or font", "images or fonts") : "",
    f.links > 0 ? count(f.links, "link") : "",
    f.uninspected > 0 ? `${f.uninspected} not inspected` : "",
  ].filter(Boolean);
  return [held.join(" · "), `${count(f.walked, "file")} reviewed: ${files.join(", ")}`];
}

/** `path:line`, or the path alone. */
export function where(finding: Finding): string {
  return finding.line ? `${finding.source}:${finding.line}` : finding.source;
}

export interface RenderOptions {
  /** List every finding instead of collapsing repeats. */
  all: boolean;
}

/** Rows shown per group before the report starts counting instead of listing. */
export const GROUP_LIMIT = 3;

export const CLIENT_LABELS: Record<ClientKind, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  cursor: "Cursor",
  vscode: "VS Code",
  windsurf: "Windsurf",
  unknown: "config",
};

/**
 * Collapses findings that share a `group` once there are more than a few of
 * them, so a config with forty unpinned servers is a headline and three
 * examples rather than forty rows nobody reads.
 */
export function collapse(
  findings: Finding[],
  options: RenderOptions,
): { shown: Finding[]; hidden: Map<string, number> } {
  if (options.all) return { shown: findings, hidden: new Map() };

  const seen = new Map<string, number>();
  const hidden = new Map<string, number>();
  const shown: Finding[] = [];

  for (const finding of findings) {
    if (!finding.group) {
      shown.push(finding);
      continue;
    }
    const count = (seen.get(finding.group) ?? 0) + 1;
    seen.set(finding.group, count);
    if (count <= GROUP_LIMIT) shown.push(finding);
    else hidden.set(finding.group, (hidden.get(finding.group) ?? 0) + 1);
  }

  return { shown, hidden };
}
