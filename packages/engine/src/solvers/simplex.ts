export const flowTolerance = 1e-9;

/** Minimize successive objectives over Ax = b, x >= 0, b >= 0. */
export function solveLinearProgram(matrix: number[][], demand: number[], costs: number[][]): number[] {
  const rows = demand.length;
  const columns = costs[0]!.length;
  const rhs = columns + rows;
  const basis = demand.map((_, row) => columns + row);
  const tableau = matrix.map((coefficients, row) => [
    ...coefficients, ...basis.map((_, i) => Number(i === row)), demand[row]!
  ]);
  // An artificial variable per row provides an initial feasible basis. Its total
  // has absolute priority over all economic objectives.
  const objectives = [
    [...Array<number>(columns).fill(0), ...Array<number>(rows).fill(1), 0],
    ...costs.map((cost) => [...cost, ...Array<number>(rows + 1).fill(0)])
  ];
  const subtract = (row: number[], pivot: number[], factor: number) => {
    for (let j = 0; j <= rhs; j++) row[j] = row[j]! - pivot[j]! * factor;
  };
  for (const row of tableau) subtract(objectives[0]!, row, 1);

  const visited = new Set<string>();
  while (true) {
    // Bland's rule uses the earliest eligible variable, including for ratio ties.
    let entering = 0;
    for (; entering < rhs; entering++) {
      if (basis.includes(entering)) continue;
      const reducedCost = objectives.find((row) => Math.abs(row[entering]!) >= flowTolerance);
      if (reducedCost && reducedCost[entering]! < 0) break;
    }
    if (entering === rhs) break;
    const basisKey = [...basis].sort((a, b) => a - b).join(',');
    if (visited.has(basisKey)) throw new Error('Production optimization stalled because of numerical instability');
    visited.add(basisKey);

    let leaving = -1;
    let bestRatio = Infinity;
    for (const [i, row] of tableau.entries()) {
      if (row[entering]! < flowTolerance) continue;
      const ratio = Math.max(0, row[rhs]!) / row[entering]!;
      if (ratio < bestRatio - flowTolerance
        || (Math.abs(ratio - bestRatio) < flowTolerance && basis[i]! < basis[leaving]!)) {
        leaving = i;
        bestRatio = ratio;
      }
    }
    if (leaving < 0) throw new Error('Production optimization is unbounded');
    const pivot = tableau[leaving]!;
    const divisor = pivot[entering]!;
    for (let j = 0; j <= rhs; j++) pivot[j] = pivot[j]! / divisor;
    for (const row of [...tableau, ...objectives]) {
      if (row !== pivot) subtract(row, pivot, row[entering]!);
    }
    basis[leaving] = entering;
  }

  if (Math.abs(objectives[0]![rhs]!) >= flowTolerance) throw new Error('Production targets cannot be balanced');
  const solution = Array<number>(columns).fill(0);
  for (const [i, column] of basis.entries()) {
    if (column < columns) solution[column] = Math.max(0, tableau[i]![rhs]!);
  }
  return solution;
}
