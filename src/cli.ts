#!/usr/bin/env node
import { createRequire } from "node:module";

import { getBool, hasFlag, parseArgs, UsageError } from "./args.js";
import { AUDIT_FLAGS, auditCommand, EXIT, SkillreviewError } from "./commands/audit.js";
import { ConfigParseError } from "./config/jsonc.js";
import { c, setColorEnabled } from "./render/ansi.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

const GLOBAL_FLAGS = { help: "boolean", version: "boolean" } as const;

const HELP = `${c.bold("skillreview")} — review your MCP config before an agent runs it

${c.bold("Usage")}
  skillreview [folder | file | github:owner/repo[@ref]] [options]

  With no arguments, skillreview finds the MCP configs this machine actually has
  — .mcp.json, Claude Code, Claude Desktop, Cursor, VS Code and Windsurf — and
  reports the entries worth a second look.

  It reads files and nothing else. No telemetry, no network calls unless you
  name a github: repository, which is cloned shallow with hooks, submodules and
  LFS off, read, and deleted. A credential's value is never printed, logged or
  written to the JSON output.

${c.bold("Options")}
  --config <path>   Audit one file instead of searching
  --project         Only the configs in this project, not the per-user ones
  --markdown        GitHub-flavoured markdown, for a pull request comment
  --json            Machine-readable output
  --all             List every finding instead of collapsing repeats
  --check           Exit 1 when a finding is at or above --fail-on
  --fail-on <level> high, warn or info                        (default: high)
  --ignore <rules>  Rules --check should not fail on, comma-separated
  --no-color        Disable colour
  --help, --version

${c.bold("Examples")}
  skillreview                              ${c.dim("# what is configured on this machine?")}
  skillreview --project                    ${c.dim("# only what this repo ships")}
  skillreview github:owner/repo            ${c.dim("# review a skill repo before installing it")}
  skillreview --config .mcp.json
  skillreview --markdown >> "$GITHUB_STEP_SUMMARY"
  skillreview --check --project            ${c.dim("# gate a pull request")}
  skillreview --check --ignore uninspected ${c.dim("# gate, minus one rule")}

${c.bold("Exit codes")}
  0 clean   1 findings (--check)   2 bad usage   3 could not run
`;

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { ...GLOBAL_FLAGS, ...AUDIT_FLAGS });

  if (hasFlag(args, "color")) setColorEnabled(getBool(args, "color"));

  if (args.flags.get("version") === true) {
    process.stdout.write(`${version}\n`);
    return EXIT.ok;
  }
  if (args.flags.get("help") === true) {
    process.stdout.write(HELP);
    return EXIT.ok;
  }

  return auditCommand(args, version);
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${c.red("error")} ${error.message}\n`);
      process.exitCode = EXIT.usage;
      return;
    }
    if (error instanceof SkillreviewError || error instanceof ConfigParseError) {
      process.stderr.write(`${c.red("error")} ${error.message}\n`);
      process.exitCode = EXIT.failed;
      return;
    }
    process.stderr.write(`${c.red("error")} ${(error as Error).message}\n`);
    process.exitCode = EXIT.failed;
  });
