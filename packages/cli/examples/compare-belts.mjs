// node examples/compare-belts.mjs electronic-circuit 10
// How large is the same factory with each belt?
import { BlueprintError, generateBlueprint } from 'factorio-blueprint-studio';

const [item = 'electronic-circuit', rate = '10'] = process.argv.slice(2);
const rows = [];
for (const belt of ['yellow', 'red', 'blue']) {
  try {
    const { parts } = await generateBlueprint({ targets: [{ item, ratePerSecond: Number(rate) }], belt });
    rows.push({
      belt,
      tiles: parts.reduce((sum, { width, height }) => sum + width * height, 0),
      entities: parts.reduce((sum, { entities }) => sum + entities, 0)
    });
  } catch (error) {
    if (!(error instanceof BlueprintError)) throw error;
    rows.push({ belt, problem: error.message });
  }
}
console.table(rows);
