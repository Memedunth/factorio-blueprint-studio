# Roadmap

What works, what comes next and what is known to be broken. Measurements are in [in-game results](in-game-results.md).

## Done

- **Belt factories.** All 184 base-game items with a buildable recipe: one compact factory, a main bus or separate workshops.
- **Railway city blocks.** Seven junctions, six styles, stations, signals, trains, schedules and refuelling.
- **Malls.** 73 of 79 items that players keep in stock, with a chest limit for each. Calculated, not yet measured in
  the game.
- **Mining, power and robot factories.** Ore fields, oil wells; steam, solar, nuclear and fusion plants.
- **Space Age.** Data and machines of every planet, all six science packs, heating on Aquilo, spoilage on Gleba.
- **Space ships.** Inner planets, Aquilo and promethium runs.
- **Map.** Shows a map seed, reads the base you paste, and lets you place new blocks beside it. Puts pumpjacks on the wells and
  drills on the ore that the seed really has.
- **Speed.** Search, validators and row layout run in Rust compiled to WebAssembly.
- **Command line.** The engine as an npm package, [`factorio-blueprint-studio`](../packages/cli/README.md).

## Next

- **Join a new block to an existing base.** The map already lists what a new block lacks; connecting it to the rails or to the
  main bus is the next step.
- **Malls.** Run the prepared scenario on the in-game stand. Then the items that need a fluid or more than four materials, *Space
  Age* items, and a mall fed by robots.
- **Gleba main buses.** About 171 of 196 items build, but some of them stop in the game (see "Known defects").
- **Large factories.** Eight very large ones stay at 87 to 97 % of their rate without a warning; the cause is not known yet.
- **Balancers.** The repository has two balancer designs; the search in `tools/foundry` should find the other sizes.

Later, no order yet: a limit on the size of a blueprint and a choice of sides for inputs and outputs; quality as a goal;
popular mods; analysis of blueprints made elsewhere.

## Known defects

- Workshops of one book joined port to port can fall short: 2 processing units/s gave 1.125/s. A main bus does not have this
  problem.
- The validators do not catch every slow start: a long branch of a priority splitter can fill for hours.
- On Gleba these main buses made almost nothing at 0.1/s in the game: `processing-unit`, `advanced-circuit`, `accumulator`,
  `cannon-shell`, `flying-robot-frame`, `logistic-robot`, `construction-robot`, `poison-capsule`. The freshness check now reports
  all of them on yellow belts, all but `poison-capsule` on red ones, and five on blue ones: `accumulator`, `cannon-shell` and
  `poison-capsule` pass there. It looks at 40 minutes of game time, so a later stop, such as `fast-inserter` in its second hour,
  can pass it too.
- Promethium factories can hatch biter eggs if the output is blocked for more than about 30 minutes.
- Trains share a shortage by arrival order, not by the plan.
- Of the railway city blocks only part of the junction, style and product combinations was measured in the game.
- The mining form of the generator puts oil wells on a regular grid and drills on ideal ore. Fields on a real deposit are built
  on the map page, except on Aquilo, where wells lie in the ammonia ocean. These fields were not measured in the game.
- A field on a real patch does not know what the player has already mined, and its lifetime is an average: the drills on the
  edge run dry first, and the rate falls with them.
- Game data is from 2.1.28. Some older measurements were made on 2.1.25, whose recipes and machines are the same.

A blueprint that does not work is the most useful thing to report:
[open an issue](https://github.com/Memedunth/factorio-blueprint-studio/issues/new/choose).
