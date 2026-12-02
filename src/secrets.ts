/**
 * Finding a credential sitting in a config file, without ever handling it.
 *
 * The tool runs in CI and CI logs are readable by anyone who can see the job,
 * so a value is never printed, never summarised, and never included in the
 * JSON output. Only the key name and a shape verdict leave this module.
 */

export type SecretShape =
  | "github-token"
  | "openai-key"
  | "anthropic-key"
  | "slack-token"
  | "aws-access-key"
  | "google-key"
  | "stripe-key"
  | "jwt"
  | "private-key"
  | "opaque";

interface Pattern {
  shape: SecretShape;
  test: RegExp;
}

/**
 * Prefixes that vendors made recognisable on purpose so scanners can find
 * them. A match here is a credential regardless of what the key is called.
 */
const SHAPES: readonly Pattern[] = [
  { shape: "github-token", test: /^gh[pousr]_[A-Za-z0-9]{16,}$/ },
  { shape: "github-token", test: /^github_pat_[A-Za-z0-9_]{20,}$/ },
  // Anthropic first: an `sk-ant-…` key also satisfies the OpenAI pattern, and
  // the list is first-match, so the more specific prefix has to come first.
  { shape: "anthropic-key", test: /^sk-ant-[A-Za-z0-9_-]{20,}$/ },
  { shape: "openai-key", test: /^sk-(?:proj-)?[A-Za-z0-9_-]{20,}$/ },
  { shape: "slack-token", test: /^xox[baprs]-[A-Za-z0-9-]{10,}$/ },
  { shape: "aws-access-key", test: /^(?:AKIA|ASIA)[A-Z0-9]{16}$/ },
  { shape: "google-key", test: /^AIza[A-Za-z0-9_-]{35}$/ },
  { shape: "stripe-key", test: /^[rs]k_(?:live|test)_[A-Za-z0-9]{20,}$/ },
  { shape: "jwt", test: /^ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/ },
  { shape: "private-key", test: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
];

/** Key names that mean the value is meant to be a credential. */
const SECRET_KEY = /(?:^|[_-])(?:token|secret|password|passwd|pwd|credential|credentials|apikey|api_key|auth|authorization|pat|private_key|access_key|client_secret|session)(?:$|[_-])|(?:api)?key$/i;

/**
 * Names that read as secrets but conventionally are not, so the rule does not
 * fire on ordinary configuration. `KEY_PATH` points at a file, `PUBLIC_KEY` is
 * public, and `*_ID` is an identifier.
 */
const NOT_SECRET = /(?:_path|_file|_id|_name|_url|_uri|_dir|_env|_type|_alg|_expiry|_ttl)$|^public_|_public_key$|^.*_public$/i;

export interface SecretFinding {
  key: string;
  shape: SecretShape;
  /** Characters in the value, so a reader can tell a placeholder from a real key. */
  length: number;
}

/** Any of the substitution syntaxes a client will expand before connecting. */
const SUBSTITUTION = /\$\{[^}]*\}|\{\{[^}]*\}\}|\$[A-Za-z_][A-Za-z0-9_]*/;

/**
 * True when the value is an indirection rather than the credential itself.
 *
 * The match is deliberately *anywhere in the string*, not anchored. The
 * correct way to write an auth header is `Bearer ${API_TOKEN}` — a literal
 * scheme word followed by a reference — and an anchored test reads that as a
 * plaintext credential. Flagging the people who did it right is precisely how
 * a security tool earns its way onto the ignore list.
 */
export function isReference(value: string): boolean {
  const text = value.trim();
  if (text.length === 0) return true;
  if (SUBSTITUTION.test(text)) return true;
  if (/^<[^>]+>$/.test(text)) return true; // <your-token-here>
  return false;
}

/** Obvious stand-ins that ship in every README. */
function isPlaceholder(value: string): boolean {
  return /^(?:x{3,}|\.{3,}|your[\w-]*|changeme|placeholder|todo|example|dummy|test|none|null|undefined|redacted|secret|token)$/i.test(
    value.trim(),
  );
}

/** Classifies one key/value pair. Returns nothing when there is no credential. */
export function inspectValue(key: string, value: string): SecretFinding | undefined {
  if (isReference(value)) return undefined;

  const shaped = SHAPES.find((pattern) => pattern.test.test(value.trim()));
  if (shaped) return { key, shape: shaped.shape, length: value.trim().length };

  if (isPlaceholder(value)) return undefined;
  if (!SECRET_KEY.test(key) || NOT_SECRET.test(key)) return undefined;

  // A short value under a secret-shaped key is far more likely to be a mode or
  // a boolean than a credential, and this rule has to survive a real config.
  const trimmed = value.trim();
  if (trimmed.length < 12) return undefined;
  if (/^(?:true|false|\d+)$/i.test(trimmed)) return undefined;

  return { key, shape: "opaque", length: trimmed.length };
}

/** Scans a whole env or headers map. */
export function inspectMap(map: Record<string, string> | undefined): SecretFinding[] {
  if (!map) return [];
  const out: SecretFinding[] = [];
  for (const [key, value] of Object.entries(map)) {
    const finding = inspectValue(key, value);
    if (finding) out.push(finding);
  }
  return out;
}

const FINDERS = SHAPES.map(({ shape, test }) => ({
  shape,
  find: new RegExp(`(?<![A-Za-z0-9_-])(?:${test.source.replace(/^\^/, "").replace(/\$/, "")})(?![A-Za-z0-9_-])`, "g"),
}));

/**
 * A command or a line quoted in a report, with every recognisable credential in it replaced.
 * A hook that posts with a literal token in its header is a finding; repeating the token in
 * a pull request comment, or a JSON file uploaded somewhere, would make a second leak.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const { shape, find } of FINDERS) out = out.replace(find, `[${SHAPE_LABELS[shape]}, redacted]`);
  return out.replace(/\b(Bearer|Basic|token)(\s+|=)[A-Za-z0-9._~+/=-]{12,}/gi, "$1$2[redacted]");
}

export const SHAPE_LABELS: Record<SecretShape, string> = {
  "github-token": "a GitHub token",
  "openai-key": "an OpenAI key",
  "anthropic-key": "an Anthropic key",
  "slack-token": "a Slack token",
  "aws-access-key": "an AWS access key",
  "google-key": "a Google API key",
  "stripe-key": "a Stripe key",
  jwt: "a JWT",
  "private-key": "a private key",
  opaque: "a credential",
};
