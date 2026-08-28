/** Which client wrote the file. Only used for the report header. */
export type ClientKind = "claude-code" | "claude-desktop" | "cursor" | "vscode" | "windsurf" | "unknown";

export type Transport = "stdio" | "http" | "sse";

/** One server entry, normalised across every client's spelling. */
export interface ServerEntry {
  /** The key it was declared under. */
  name: string;
  transport: Transport;

  /* ---- stdio ---- */
  command?: string;
  args?: string[];
  /** Environment declared in the config. Values are kept for classification and never printed. */
  env?: Record<string, string>;

  /* ---- remote ---- */
  url?: string;
  headers?: Record<string, string>;

  /** Where this came from, for the finding's location. */
  source: ConfigSource;
  /** Claude Code stores per-project servers; this is the project path. */
  project?: string;
  /** True when the entry declared `disabled: true` — reported, but never gated on. */
  disabled?: boolean;
}

export interface ConfigSource {
  /** Absolute path of the file. */
  path: string;
  /** Path shown in the report, relative to cwd when it is inside it. */
  label: string;
  client: ClientKind;
}

export interface ParsedConfig {
  source: ConfigSource;
  servers: ServerEntry[];
  /** Non-fatal problems: a server entry that made no sense, an unreadable section. */
  notes: string[];
}
