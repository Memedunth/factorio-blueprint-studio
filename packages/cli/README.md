# factorio-blueprint-studio

Turns a production goal, such as "30 iron plates per second", into a Factorio blueprint string: a command and a library for
Node.js 22 or newer. It is the engine of the [Factorio Blueprint Studio site](https://memedunth.github.io/factorio-blueprint-studio/),
for Factorio 2.1 and *Space Age*.

**Beta.** The interface can change before 1.0.

## Command

Run it with `npx factorio-blueprint-studio`, or install it with `npm install --global factorio-blueprint-studio`:

```bash
factorio-blueprint-studio "30 iron-plate/s" --ascii
factorio-blueprint-studio "45 automation-science-pack/min" "45 logistic-science-pack/min" --belt red
factorio-blueprint-studio "0.1 metallurgic-science-pack/s" --surface vulcanus
factorio-blueprint-studio items circuit
factorio-blueprint-studio check - < my-blueprint.txt
```

The string goes to stdout and the summary to stderr, so `> blueprint.txt` saves only the string. `--json` prints the whole result.
The exit code is 0 when it worked, 1 when the request cannot be built or `check` found errors, and 2 for wrong usage. `--help` lists
the options.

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
| `checkBlueprint(string, { spaceAge })` | Checks the geometry of any blueprint or book: overlaps, power, belts, pipes, wires |
| `decodeBlueprint(string)` | The JSON inside a string |
| `listItems({ spaceAge })` | Names that can be requested |
| `parseTarget(text)` | `"30 iron-plate/s"` as a target |

| Field of the request | Values |
|---|---|
| `targets` | `[{ item, ratePerSecond }]`, internal names of the game |
| `layout` | `single` (one compact factory, default), `bus`, `workshops` (a book of blocks you connect) |
| `belt` | `yellow` (default), `red`, `blue`; `turbo` with *Space Age* |
| `machines` | Machines to prefer, for example `['electric-furnace']` |
| `spaceAge`, `surface` | *Space Age* data and the planet, `nauvis` by default |

[`examples/`](https://github.com/Memedunth/factorio-blueprint-studio/tree/main/packages/cli/examples) has three short programs.

## What to expect

- The same request gives the same string on the same version.
- Read `warnings`: a request too large for one factory becomes a book of several, and a warning says so.
- The site tries more: it also searches for a smaller layout, so its blueprint can be smaller for the same request.
- Modules, beacons, research levels, trains, ships and robots are only on the site for now.
- `checkBlueprint` cannot tell whether a factory reaches its rate: a string does not hold the planned rates.
- What was measured in the real game, failures included, is in
  [the results](https://github.com/Memedunth/factorio-blueprint-studio/blob/main/docs/in-game-results.md).

Generation is synchronous work on the calling thread. Most requests take well under a second, large ones many seconds: use a worker
thread in a server.

## Licence

MIT. Factorio and its game data belong to Wube Software: see `NOTICE.md`. This project is not affiliated with or endorsed by Wube
Software.
