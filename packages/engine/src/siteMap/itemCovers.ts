/** Steps of the search after which it gives up; the answer is then honestly called ambiguous. */
const SEARCH_LIMIT = 200_000;

/**
 * All cheapest sets of literals that meet every condition ("at least one of these inputs carries this item") when an input
 * carries two items at most, one per lane. `undefined`: the search was not finished, or there is no such set.
 */
export function cheapestCovers(
  clauses: ReadonlyArray<readonly string[]>, ownerOf: (literal: string) => string, limit = SEARCH_LIMIT
): string[][] | undefined {
  const unique = [...new Map(clauses.map((clause) => [[...clause].sort().join('|'), [...clause].sort()])).values()].sort((a, b) => a.length - b.length);
  let best = Infinity;
  let found = new Map<string, string[]>();
  let steps = 0;
  const visit = (chosen: string[], banned: ReadonlySet<string>): boolean => {
    if (++steps > limit) return false;
    const load = new Map<string, number>();
    for (const literal of chosen) load.set(ownerOf(literal), (load.get(ownerOf(literal)) ?? 0) + 1);
    let tightest: string[] | undefined;
    for (const clause of unique) {
      if (clause.some((literal) => chosen.includes(literal))) continue;
      const open = clause.filter((literal) => !banned.has(literal) && (load.get(ownerOf(literal)) ?? 0) < 2);
      if (!tightest || open.length < tightest.length) tightest = open;
      if (!open.length) return true;
    }
    if (!tightest) {
      if (chosen.length < best) found = new Map();
      best = Math.min(best, chosen.length);
      if (chosen.length === best) found.set([...chosen].sort().join('|'), [...chosen].sort());
      return true;
    }
    if (chosen.length + 1 > best) return true;
    const out = new Set(banned);
    for (const literal of tightest) {
      if (!visit([...chosen, literal], out)) return false;
      out.add(literal);
    }
    return true;
  };
  return visit([], new Set()) && found.size ? [...found.values()] : undefined;
}

/** Splits the conditions into independent groups: otherwise the symmetric answers of distant rows multiply. */
export function coverGroups(clauses: ReadonlyArray<readonly string[]>, ownerOf: (literal: string) => string): string[][][] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const clause of clauses) for (const literal of clause) parent.set(find(ownerOf(literal)), find(ownerOf(clause[0]!)));
  const groups = new Map<string, string[][]>();
  for (const clause of clauses) {
    const root = find(ownerOf(clause[0]!));
    const group = groups.get(root);
    if (group) group.push([...clause]);
    else groups.set(root, [[...clause]]);
  }
  return [...groups.values()];
}
