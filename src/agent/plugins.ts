import { posix } from "node:path";

import { printable } from "../render/printable.js";
import type { Finding } from "../signals.js";
import { autoRunFinding, hooksFrom, type AutoRun, type Place } from "./config.js";

/**
 * Plugin manifests, marketplaces, and the files a plugin uses to start processes: MCP servers,
 * language servers and monitors. Source types and pinning rules are in docs/surfaces.md.
 */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

const SHA1 = /^[0-9a-f]{40}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;
/** An exact version; a range or a dist-tag can resolve to something new tomorrow. */
const EXACT_VERSION = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** A process started from `{ command, args }`, as MCP, LSP and monitor entries spell it. */
function processRun(what: string, entry: unknown): AutoRun | undefined {
  if (!isObject(entry)) return undefined;
  const command = str(entry["command"]);
  if (!command) return undefined;
  const args = Array.isArray(entry["args"]) ? entry["args"].filter((a): a is string => typeof a === "string") : [];
  return { what, command: [command, ...args].join(" ") };
}

/**
 * MCP and LSP servers: the agent starts them, but so does every MCP config, and a bare
 * `gopls` or `npx -y some-server` is what they are for. The MCP rules judge the
 * package; here only risky content is reported.
 */
export function serverFindings(servers: unknown, kind: "MCP" | "LSP", place: Place): Finding[] {
  if (!isObject(servers)) return [];
  const findings: Finding[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    const run = processRun(`${kind} server ${printable(name)}`, entry);
    const finding = run && autoRunFinding(run, place, { quietUnlessRisky: true });
    if (finding) findings.push(finding);
  }
  return findings;
}

/** `monitors/monitors.json`: background processes that run for as long as the plugin is on. */
export function monitorFindings(monitors: unknown, place: Place): Finding[] {
  const list = Array.isArray(monitors) ? monitors : isObject(monitors) && Array.isArray(monitors["monitors"]) ? monitors["monitors"] : [];
  const findings: Finding[] = [];
  list.forEach((entry, i) => {
    const name = isObject(entry) ? str(entry["name"]) : undefined;
    const run = processRun(`monitor ${printable(name ?? String(i + 1))}`, entry);
    const finding = run && autoRunFinding(run, place);
    if (finding) findings.push(finding);
  });
  return findings;
}

/** `.claude-plugin/plugin.json`: components can be declared inline rather than in files. */
export function pluginManifestFindings(manifest: unknown, place: Place): Finding[] {
  if (!isObject(manifest)) return [];
  const findings: Finding[] = [];
  for (const run of hooksFrom(isObject(manifest["hooks"]) ? manifest["hooks"] : undefined)) {
    const finding = autoRunFinding(run, place);
    if (finding) findings.push(finding);
  }
  findings.push(...serverFindings(manifest["mcpServers"], "MCP", place));
  findings.push(...serverFindings(manifest["lspServers"], "LSP", place));
  return findings;
}

export interface Marketplace {
  findings: Finding[];
  /** Plugin directories its relative sources name, relative to the scan root. */
  pluginDirs: string[];
}

/**
 * `.claude-plugin/marketplace.json`. `marketDir` is the directory holding `.claude-plugin/`,
 * relative to the scan root, which is what relative sources resolve against.
 */
export function marketplaceFindings(market: unknown, place: Place, marketDir: string): Marketplace {
  const result: Marketplace = { findings: [], pluginDirs: [] };
  if (!isObject(market) || !Array.isArray(market["plugins"])) return result;

  const metadata = isObject(market["metadata"]) ? market["metadata"] : {};
  const pluginRoot = str(metadata["pluginRoot"]);

  for (const plugin of market["plugins"]) {
    if (!isObject(plugin)) continue;
    const name = printable(str(plugin["name"]) ?? "unnamed plugin");
    const source = plugin["source"];
    const auto = (what: string, command: string) => {
      const finding = autoRunFinding({ what, command }, place, { subject: name });
      if (finding) result.findings.push(finding);
    };

    if (typeof source === "string") {
      const joined = source.startsWith("./") || !pluginRoot ? source : posix.join(pluginRoot, source);
      const dir = posix.normalize(posix.join(marketDir || ".", joined));
      if (dir !== ".." && !dir.startsWith("../") && !posix.isAbsolute(dir)) result.pluginDirs.push(dir === "." ? "" : dir.replace(/\/$/, ""));
    } else if (isObject(source)) {
      const kind = str(source["source"]);
      const unpinned = (why: string) =>
        result.findings.push({
          rule: "unpinned-plugin",
          level: place.origin === "user" ? "info" : "warn",
          subject: name,
          source: place.source,
          title: `${kind} source is not pinned: ${why}`,
          detail: "Every install fetches whatever the source holds that day, so what was reviewed is not what users get.",
          group: "unpinned-plugin",
        });

      if (kind === "github" || kind === "url" || kind === "git-subdir") {
        const sha = str(source["sha"]);
        const ref = str(source["ref"]);
        if (!(sha && SHA1.test(sha)) && !(ref && SHA1.test(ref))) {
          unpinned(ref ? `ref "${printable(ref)}" can move; set sha` : "no sha, so it follows the default branch");
        }
      } else if (kind === "npm") {
        const version = str(source["version"]);
        if (!version || !EXACT_VERSION.test(version.trim())) {
          unpinned(version ? `version "${printable(version)}" is a range or a tag` : "no version, so it takes latest");
        }
      } else if (kind === "archive") {
        const sha256 = str(source["sha256"]);
        if (!sha256 || !SHA256.test(sha256)) unpinned("no sha256 to check the download against");
      } else if (kind === "command") {
        const command = str(source["command"]);
        if (command) auto("plugin source command", command);
      }

      const helper = str(source["headersHelper"]);
      if (helper) auto("headersHelper", helper);
    }

    const helper = str(plugin["headersHelper"]);
    if (helper) auto("headersHelper", helper);

    // With `strict: false` a marketplace entry declares the plugin's components itself.
    for (const finding of pluginManifestFindings(plugin, place)) result.findings.push({ ...finding, subject: `${name}: ${finding.subject}` });
  }

  return result;
}
