// node examples/generate.mjs
import { BlueprintError, generateBlueprint } from 'factorio-blueprint-studio';

try {
  const { blueprint, parts, machines, inputs } = await generateBlueprint({
    targets: [{ item: 'electronic-circuit', ratePerSecond: 5 }],
    belt: 'red'
  });
  console.table(machines);
  console.table(inputs);
  console.log(parts[0].ascii);
  console.log(blueprint);
} catch (error) {
  if (!(error instanceof BlueprintError)) throw error;
  console.error(error.message, error.issues);
}
