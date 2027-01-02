# factorio-blueprint-studio

Turns a production goal, such as "30 iron plates per second", into a Factorio blueprint string: a command, a library and
an [MCP server](#mcp-server) for Node.js 22 or newer. It also tells what any blueprint makes and what holds it back, and puts better
parts in the same places. It is the engine of the [Factorio Blueprint Studio site](https://memedunth.github.io/factorio-blueprint-studio/),
for Factorio 2.1 and *Space Age*.

**Beta.** The interface can change before 1.0.

This page describes the next release. Version 0.1.0 on npm has only the goal itself, `check`, `decode` and `items`, with `--layout`,
`--belt`, `--machine`, `--space-age` and `--surface`; `analyse`, `upgrade`, `describe`, `recipes`, `mcp` and the other options come with
the next version.

## Command

Run it with `npx factorio-blueprint-studio`, or install it with `npm install --global factorio-blueprint-studio`:

```bash
factorio-blueprint-studio "30 iron-plate/s" --ascii
factorio-blueprint-studio "45 automation-science-pack/min" "45 logistic-science-pack/min" --belt red
factorio-blueprint-studio "0.1 metallurgic-science-pack/s" --surface vulcanus
factorio-blueprint-studio "5 electronic-circuit/s" --belt red --modules beaconed-t3
factorio-blueprint-studio "0.5 logistic-science-pack/s" --science automation-science-pack,logistic-science-pack --supply inserter
factorio-blueprint-studio items circuit
factorio-blueprint-studio recipes uranium
factorio-blueprint-studio analyse - < my-blueprint.txt
factorio-blueprint-studio upgrade - < my-blueprint.txt > better.txt
factorio-blueprint-studio check - < my-blueprint.txt
factorio-blueprint-studio describe - < my-blueprint.txt
```

The string goes to stdout and the summary to stderr, so `> blueprint.txt` saves only the string. `--json` prints the whole result,
also of `analyse`, `upgrade`, `check`, `describe`, `items` and `recipes`; `decode` always prints JSON.
The exit code is 0 when it worked; 1 when the request cannot be built, the string or a name in it cannot be used, the output file
exists already, `check` found errors or `upgrade` cannot reach the rate; and 2 for wrong usage. An option that the command does not
use is wrong usage. `--help` lists the options.

### Analyse a blueprint

`analyse` (or `analyze`) is the *Analysis* page of the site: products and needs per second, the load of the machines, what holds
the blueprint back, electricity, and what the calculation is unsure about.

```bash
factorio-blueprint-studio analyse - --page 2 < my-book.txt
factorio-blueprint-studio analyse - --input belt:12=iron-plate@15 --input belt:40=iron-plate,copper-plate < my-blueprint.txt
```

- It answers for every blueprint of a book, or for the one that `--page` names.
- A blueprint does not always say what a belt or a chest brings. The answer marks such inputs as a guess or as unclear; `--input`
  corrects them by the id in the answer: one item, or two for the right and the left lane of a belt, and items per second after `@`.
  Identical chests share a line with all their ids: each needs its own `--input`, with its own rate.
- Buildings of mods are named and not counted in. Blueprints from before version 2.0 have to be exported again by the game.
  In a book they are left out, like planners and empty pages, and not counted in the page numbers.
- It always reads with the *Space Age* data, which hold the base game too, so it needs no `--space-age`.

### Upgrade a blueprint in place

`upgrade` replaces belts, inserters, assemblers and furnaces by better ones on the same tiles, as the *Analysis* page of the site does,
and compares the rates before and after. Only names of buildings change: wires, modules, settings and the rest of a book stay.

```bash
factorio-blueprint-studio upgrade - < my-blueprint.txt > better.txt
factorio-blueprint-studio upgrade - --rate 7.5 --science automation-science-pack,logistic-science-pack < my-blueprint.txt
factorio-blueprint-studio upgrade - --raise belts=fast-transport-belt --raise inserters=bulk-inserter < my-blueprint.txt
factorio-blueprint-studio upgrade - --page 2 --output better-book.txt < my-book.txt
```

- Without `--rate` and `--raise` it looks for the largest useful upgrade and raises only what holds the product back. `--rate` looks for
  the smallest upgrade that brings the product to that many items per second; `--raise` raises whole groups. It counts one product, the
  main one or the one in `--product`. If the blueprint makes several, another one can lose: compare the lines under "What leaves the
  blueprint".
- The report on stderr says what gave the gain, what limits next, which parts to put in, and what has to stay because a better part
  would break the blueprint. `--output` writes the string to a new file; an existing file is never overwritten.
- Of a book `--page` is needed, and the whole book comes back with that page changed.
- It uses only what `--science` unlocks. Parts of *Space Age* are used when the blueprint has some already, or with `--space-age`.
- No belt from outside brings more than it can now; `--raise-feeds` counts them as raised too. `--input` works as in `analyse`.
- When the rate is out of reach, the string is the best there is, the report says so, and the exit code is 1.
- It is the same calculation as `analyse`, not a run of the game.

## Library

```bash
npm install factorio-blueprint-studio
```

```js
import { generateBlueprint } from 'factorio-blueprint-studio';

const { blueprint, parts, machines, inputs, warnings } = await generateBlueprint({
  targets: [{ item: 'electronic-circuit', ratePerSecond: 5 }],
  belt: 'red'
});
```

| Function | What it does |
|---|---|
| `generateBlueprint(request)` | Builds and checks a factory. Throws `BlueprintError` with `issues` when there is no valid layout |
| `analyseBlueprint(string, { page, inputs })` | What any blueprint or book makes, needs and lacks, its bottleneck and the doubts |
| `upgradeBlueprint(string, options)` | The blueprint with better parts in the same places, and what it gives |
| `checkBlueprint(string, { spaceAge })` | Checks the geometry of any blueprint or book: overlaps, power, belts, pipes, wires. Names in a warning what the game data does not hold, such as radars, cars and buildings of mods |
| `summarizeBlueprint(string)` | Counts entities, recipes, modules and floor tiles of any blueprint or book, mods included |
| `decodeBlueprint(string)` | The JSON inside a string |
| `listItems({ spaceAge })` | Names that can be requested |
| `listRecipes({ spaceAge })` | Recipes with amounts, time and machines |
| `parseTarget(text)` | `"30 iron-plate/s"` as a target |

`inputs` corrects what an input carries, by its `id` in the answer:

```js
import { analyseBlueprint } from 'factorio-blueprint-studio';

const [analysis] = await analyseBlueprint(text, { inputs: { 'belt:12': { items: ['iron-plate'], ratePerSecond: 15 } } });
console.log(analysis.products, analysis.bottlenecks.map(({ message }) => message));
```

`upgradeBlueprint` answers with the new string in `blueprint`, one sentence in `message`, `limitMessage` and `warnings` for people, and the
rates, steps, parts and refusals as data:

```js
import { upgradeBlueprint } from 'factorio-blueprint-studio';

const { blueprint, message, warnings, refusals } = await upgradeBlueprint(text, { ratePerSecond: 7.5 });
```

| Option of `upgradeBlueprint` | Values |
|---|---|
| `ratePerSecond` | The smallest upgrade that reaches this rate. Without it and `levels`: the largest useful upgrade |
| `levels` | Whole groups up to a building: `{ belts: 'fast-transport-belt', inserters: 'bulk-inserter' }`; also `assemblers` and `furnaces` |
| `product` | The product to count by; the main one without the field |
| `raiseFeeds` | `true`: the belts that lead to the blueprint are raised too |
| `sciencePacks`, `spaceAge` | What may be used; without `spaceAge` its parts only where the blueprint has some |
| `page`, `inputs` | As for `analyseBlueprint`; a book needs `page` |

| Field of the request | Values |
|---|---|
| `targets` | `[{ item, ratePerSecond }]`, internal names of the game |
| `layout` | `single` (one compact factory, default), `bus`, `workshops` (a book of blocks you connect) |
| `belt` | `yellow` (default), `red`, `blue`; `turbo` with *Space Age* |
| `machines` | Machines to prefer, for example `['electric-furnace']` |
| `modulePreset` | `none` (default), `prod-only` (productivity modules), `beaconed-t3` (tier 3 modules and beacons) |
| `beaconDensity` | Beacons around each machine with `beaconed-t3`: `auto` (default), `1`, `4`, `8` |
| `optimizationProfile` | `compact` (default), `cheap`, `ups` |
| `sciencePacks` | Science packs you already make: only what they unlock is used. Without the field everything is researched |
| `suppliedItems` | Solid items that arrive ready-made |
| `enabledRecipes`, `disabledRecipes` | Recipes to consider besides the usual ones, and recipes never to use |
| `snapToGrid` | `true` gives the blueprint a grid, so that copies fit together |
| `spaceAge`, `surface` | *Space Age* data and the planet, `nauvis` by default |
| `technologyLevels` | *Space Age*: levels of technologies that raise recipe productivity, `{ 'steel-plate-productivity': 3 }` |
| `beltStackSize` | *Space Age*: height of item stacks on belts, `1` to `4`; without the field the engine decides |

The fields have the names and defaults of the site's form, and a test compares both. An unknown name is a `BlueprintError` that lists
the known or similar ones.

[`examples/`](https://github.com/Memedunth/factorio-blueprint-studio/tree/main/packages/cli/examples) has three short programs.

## MCP server

`factorio-blueprint-studio mcp` gives the generator to an AI assistant over the
[Model Context Protocol](https://modelcontextprotocol.io) on stdin and stdout.

Any client of the protocol can start it. Most of them take this in their configuration file; restart the client afterwards:

```json
{
  "mcpServers": {
    "factorio": {
      "command": "npx",
      "args": ["-y", "factorio-blueprint-studio", "mcp"]
    }
  }
}
```

Then ask, for example: *"Make a blueprint for 90 red science per minute with red belts and save it to /home/me/red.txt."*

| Tool | What it does |
|---|---|
| `generate_blueprint` | Builds a factory from the fields of the request above. Answers with a summary, then the string |
| `analyse_blueprint` | Tells what a blueprint or book makes, what it needs and what holds it back |
| `upgrade_blueprint` | Replaces parts of a blueprint by better ones in the same places. Answers with a summary, then the string |
| `check_blueprint` | Checks the geometry of a blueprint or book |
| `describe_blueprint` | Counts what is in a blueprint or book |
| `find_items` | Finds internal names and recipes |

- A blueprint string longer than 20,000 characters is left out of the answer unless the assistant raises `maxStringLength`. With
  `outputPath` the string goes to a new file instead; an existing file is never overwritten.
- The server reads and writes only the files named in a call, and opens no network connection.
- Tools run one after another, each for at most 5 minutes. A cancelled request stops at once.

## What to expect

- The same request gives the same string on the same version.
- Read `warnings`: a request too large for one factory becomes a book of several, and a warning says so.
- The site tries more: it also searches for a smaller layout, so its blueprint can be smaller for the same request.
- Mining, power, trains, ships and robots are only on the site for now.
- `checkBlueprint` cannot tell whether a factory reaches its rate: a string does not hold the planned rates.
  `analyseBlueprint` and `upgradeBlueprint` calculate rates from the drawing with steady flows; they do not run the game.
- What was measured in the real game, failures included, is in
  [the results](https://github.com/Memedunth/factorio-blueprint-studio/blob/main/docs/in-game-results.md).

Generation is synchronous work on the calling thread. Most requests take well under a second, large ones many seconds: use a worker
thread in a server.

## Licence

MIT. Factorio and its game data belong to Wube Software: see `NOTICE.md`. This project is not affiliated with or endorsed by Wube
Software.
