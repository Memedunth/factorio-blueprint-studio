// node examples/check-file.mjs my-blueprint.txt
// Checks the geometry of a blueprint or book exported from the game.
import { readFile } from 'node:fs/promises';
import { checkBlueprint } from 'factorio-blueprint-studio';

const text = await readFile(process.argv[2], 'utf8');
for (const { label, entities, issues } of await checkBlueprint(text, { spaceAge: true })) {
  console.log(`${label}: ${entities} entities, ${issues.length} findings`);
  for (const { code, message, tile } of issues) console.log(`  ${code}${tile ? ` at ${tile.x},${tile.y}` : ''}: ${message}`);
}
