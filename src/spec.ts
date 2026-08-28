/**
 * How a package reference in an `.mcp.json` will actually resolve.
 *
 * `exact`    1.2.3            — the same bytes every time
 * `range`    ^1.0.0, 1.x, *   — floats within a range on every install
 * `tag`      latest, next     — floats to wherever the tag points today
 * `absent`   no version       — identical to `latest`, and the common case
 * `other`    a git URL, a tarball, a file path — not a registry version
 */
export type Pinning = "exact" | "range" | "tag" | "absent" | "other";

export interface PackageSpec {
  /** Package name, scope included. */
  name: string;
  /** The version part as written, if there was one. */
  version?: string;
  pinning: Pinning;
}

/**
 * Splits `@scope/name@1.2.3` into its two halves.
 *
 * The separator is the *last* `@` that is not at position 0 and comes after
 * the scope's slash — splitting at the first one turns `@modelcontextprotocol`
 * into the package name and `/server-filesystem@1.2.3` into the version. This
 * is the same rule `lockreview`'s yarn parser uses for descriptors.
 */
export function parseSpec(raw: string): PackageSpec | undefined {
  const text = raw.trim();
  if (text.length === 0) return undefined;

  // A URL, a git ref or a path is a package source, not a registry name.
  if (/^(https?|git|git\+|file|github|npm):/i.test(text) || text.startsWith(".") || text.startsWith("/")) {
    return { name: text, pinning: "other" };
  }

  const searchFrom = text.startsWith("@") ? text.indexOf("/") + 1 : 0;
  if (text.startsWith("@") && searchFrom === 0) return undefined; // "@" with no scope

  const at = text.indexOf("@", searchFrom);
  if (at === -1) {
    return isValidName(text) ? { name: text, pinning: "absent" } : undefined;
  }

  const name = text.slice(0, at);
  const version = text.slice(at + 1);
  if (!isValidName(name)) return undefined;
  if (version.length === 0) return { name, pinning: "absent" };

  return { name, version, pinning: classify(version) };
}

function classify(version: string): Pinning {
  if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return "exact";
  // Anything with a scheme or a slash is a source, not a version.
  if (/[:/]/.test(version)) return "other";
  // A dist-tag is a bare word: `latest`, `next`, `beta`, `canary`.
  if (/^[A-Za-z][\w-]*$/.test(version)) return "tag";
  return "range";
}

/** npm's own rules, minus the length limit that no real name hits. */
function isValidName(name: string): boolean {
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    if (slash < 2 || slash === name.length - 1) return false;
    return isPlainName(name.slice(1, slash)) && isPlainName(name.slice(slash + 1));
  }
  return isPlainName(name);
}

function isPlainName(part: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(part);
}

/** True when this reference will install different bytes on a different day. */
export function floats(pinning: Pinning): boolean {
  return pinning === "range" || pinning === "tag" || pinning === "absent";
}
