/**
 * Damerau-Levenshtein (optimal string alignment): insertions, deletions,
 * substitutions and **transpositions**. The transposition is the point —
 * `@modlecontextprotocol` is one swap away from the real scope and two plain
 * edits away, so plain Levenshtein rates the most likely typo as less similar
 * than it is.
 */
export function editDistance(a: string, b: string, ceiling = Number.POSITIVE_INFINITY): number {
  if (a === b) return 0;
  // A length gap alone already exceeds the ceiling; no need to fill the table.
  if (Math.abs(a.length - b.length) > ceiling) return ceiling + 1;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const width = b.length + 1;
  let twoAgo = new Array<number>(width);
  let previous = new Array<number>(width);
  let current = new Array<number>(width);

  for (let column = 0; column < width; column += 1) previous[column] = column;

  for (let row = 1; row <= a.length; row += 1) {
    current[0] = row;
    let best = current[0] as number;

    for (let column = 1; column < width; column += 1) {
      const cost = a[row - 1] === b[column - 1] ? 0 : 1;
      let value = Math.min(
        (current[column - 1] as number) + 1,
        (previous[column] as number) + 1,
        (previous[column - 1] as number) + cost,
      );

      if (row > 1 && column > 1 && a[row - 1] === b[column - 2] && a[row - 2] === b[column - 1]) {
        value = Math.min(value, (twoAgo[column - 2] as number) + 1);
      }

      current[column] = value;
      if (value < best) best = value;
    }

    // Every later row can only grow, so a row whose minimum already exceeds
    // the ceiling settles the answer.
    if (best > ceiling) return ceiling + 1;

    const spare = twoAgo;
    twoAgo = previous;
    previous = current;
    current = spare;
  }

  return previous[b.length] as number;
}

/**
 * How close two names are, as a verdict rather than a number.
 *
 * The length gate is what keeps this quiet. One edit between two four-letter
 * names is coincidence — `time` and `tide` are unrelated packages. One edit
 * between two twenty-character names is not. Requiring the names to be long
 * before an edit counts is the difference between a rule that fires on a real
 * config and one that fires on every config.
 */
export function isNearMiss(candidate: string, known: string): { distance: number } | undefined {
  const a = candidate.toLowerCase();
  const b = known.toLowerCase();
  if (a === b) return undefined;

  const shortest = Math.min(a.length, b.length);
  const allowed = shortest >= 16 ? 2 : shortest >= 8 ? 1 : 0;
  if (allowed === 0) return undefined;

  const distance = editDistance(a, b, allowed);
  return distance <= allowed ? { distance } : undefined;
}
