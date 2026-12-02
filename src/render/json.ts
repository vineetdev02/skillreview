import type { Report } from "../report.js";

/**
 * Stable machine output. `schema` is bumped when a consumer would have to
 * change, never for an addition — the same contract the other packages give.
 *
 * A secret's *value* never appears here. The JSON is the output most likely to
 * be uploaded somewhere, which makes it the one place a leak would matter most.
 */
export function renderJson(report: Report): string {
  return `${JSON.stringify(
    {
      schema: 1,
      tool: "skillreview",
      version: report.version,
      summary: {
        servers: report.summary.servers,
        stdio: report.summary.stdio,
        remote: report.summary.remote,
        npm: report.summary.npm,
        unresolved: report.summary.unresolved,
        findings: report.summary.counts,
      },
      agent: {
        ...report.agent.surfaces,
        files: report.agent.files,
      },
      sources: report.sources.map((source) => ({
        path: source.label,
        client: source.client,
        servers: source.servers,
      })),
      servers: report.audits.map((audit) => ({
        name: audit.entry.name,
        source: audit.entry.source.label,
        transport: audit.entry.transport,
        ...(audit.entry.disabled ? { disabled: true } : {}),
        resolved: describe(audit.resolution),
      })),
      findings: report.findings.map((finding) => ({
        rule: finding.rule,
        level: finding.level,
        subject: finding.subject,
        source: finding.source,
        ...(finding.line ? { line: finding.line } : {}),
        title: finding.title,
        ...(finding.detail ? { detail: finding.detail } : {}),
        ...(finding.evidence ? { evidence: finding.evidence } : {}),
      })),
      notes: report.notes,
    },
    null,
    2,
  )}\n`;
}

function describe(resolution: Report["audits"][number]["resolution"]): Record<string, unknown> {
  switch (resolution.kind) {
    case "npm":
      return {
        kind: "npm",
        name: resolution.spec.name,
        ...(resolution.spec.version ? { version: resolution.spec.version } : {}),
        pinning: resolution.spec.pinning,
        runner: resolution.runner,
      };
    case "local":
      return { kind: "local", path: resolution.path, runner: resolution.runner };
    case "python":
      return { kind: "python", name: resolution.name, runner: resolution.runner };
    case "container":
      return { kind: "container", image: resolution.image };
    case "binary":
      return { kind: "binary", command: resolution.command };
    case "none":
      return { kind: "none", reason: resolution.reason };
  }
}
