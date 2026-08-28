import type { ClientKind } from "./config/types.js";
import type { AuditSummary, Finding, ServerAudit } from "./signals.js";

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
  /** Caveats: unreadable files, skipped entries, where discovery looked. */
  notes: string[];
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
