# Roadmap

What works, what comes next and what is known to be broken. Measurements are in [in-game results](in-game-results.md).

## Done

- **Belt factories.** All 184 base-game items with a buildable recipe: one compact factory, a main bus or separate workshops.
- **Railway city blocks.** Seven junctions, six styles, stations, signals, trains, schedules and refuelling.
- **Malls.** Every item that an assembler makes, in any order and with a chest limit for each, on belts or on robots. The mall makes
  its own gears, circuits and the like when asked. The 79 items that players usually keep in stock all build.
- **Balancers.** Every size from 1 to 8 belts on each side, found by `tools/foundry`, with a proof for every set of full inputs
  and open outputs. All measured in the game on yellow, red and blue belts.
- **Mining, power and robot factories.** Ore fields, oil wells; steam, solar, nuclear and fusion plants.
- **Space Age.** Data and machines of every planet, all six science packs, heating on Aquilo, spoilage on Gleba.
- **Space ships.** Inner planets, Aquilo and promethium runs.
- **Map.** Shows a map seed, reads the base you paste, and lets you place new blocks beside it. Puts pumpjacks on the wells and
  drills on the ore that the seed really has.
- **Analysis.** Reads any pasted blueprint by itself: rates, machine load, bottleneck, materials and power.
- **Upgrade in place.** Raises belts, inserters, assemblers and furnaces of a pasted blueprint and compares the rates.
  Measured in the game on 12 factories.
- **Test run.** Runs a belt factory or a pasted blueprint item by item in the browser and says when it reaches its rate and what
  starves first. A model, compared with the game.
- **Speed.** Search, validators and row layout run in Rust compiled to WebAssembly.
- **Command line.** The engine as an npm package, [`factorio-blueprint-studio`](../packages/cli/README.md): generation, analysis and the
  upgrade in place, also as a library and for AI assistants.

## Next

- **Join a new block to an existing base.** The map already lists what a new block lacks; connecting it to the rails or to the
  main bus is the next step.
- **Gleba main buses.** About 170 of 196 items build, but some of them stop in the game (see "Known defects").
- **Large factories.** Eight very large ones stay at 87 to 97 % of their rate without a warning; the cause is not known yet.
- **Balancers.** Full throughput for every set of belts is missing for 29 of
  63 sizes, most of them with 3, 5, 6 or 7 outputs; the designs 6 → 5, 7 → 5 and 8 → 5 take too much room;
  8 → 7 leaves one of eight full inputs standing; and none evens out the two lanes of a belt.

Later, no order yet: an upgrade planner as the result of an upgrade (it needs a string exported from the game first); a limit
on the size of a blueprint and a choice of sides for inputs and outputs; quality as a goal; popular mods.

## Known defects

- In the simulator some compact factories that need lubricant stop for good after one to five hours when their belts and pipes are always
  full: robot frames at 0.2/s and construction robots at 0.2 and 0.5/s on blue belts, and express splitters with *Space Age*, there also on
  a main bus. Petroleum gas fills up and the refinery waits. Nothing warns of it yet, and it was not tried in the game.
- The analysis reads flipped machines with pipes (`mirror` in the blueprint) as if they were not flipped, and counts no power of fusion
  generators. Both need a new field in `packages/ir`.
- With red and green science alone everything from oil is refused, although the player has basic oil processing. The game pipes its crude oil
  into the second input of the refinery, and the catalog does not carry that: on the stand such a factory took no oil.
- In the simulator tanks at 0.05/s and combat shotguns at 0.5/s on blue belts stay well below their rate for hours. Not tried in the game.
- Workshops of one book joined port to port can fall short: 2 processing units/s gave 1.125/s. A main bus does not have this
  problem.
- The validators do not catch every slow start: a long branch of a priority splitter can fill for hours. With exactly the planned
  input, `chemical-science-pack` 0.1/s on Vulcanus gives nothing for more than 16 hours in the simulation, and a base-game
  `electric-furnace` 0.1/s half its rate for six; the game gave that half too, for two hours and more. With full belts both are at their
  rate in the second hour.
- On Vulcanus the makers of surplus plates and sticks run as fast as they can. With exactly the planned calcite they take the
  share of the product. In the game `rail` falls to 75 %, and `production-science-pack` 0.1/s to 71 % as a compact factory and 54 % on a
  main bus. With full belts they keep the plan, but the bus needs two hours for it. A limiter on the surplus belts would help. Robot
  factories there still use the stone from lava exactly, without a way out for what is left over; the simulation cannot run them.
- Machines with spare speed can empty one of two supply belts and starve a small consumer behind them, although the other belt
  has enough. Three of 1,400 simulated factories did, and two of them fall short in the game too: `cluster-grenade` 0.3/s on Vulcanus
  (91 %) and `flamethrower-turret` 0.1/s on a yellow main bus (95 %). `storage-tank` 1/s keeps its plan there. The steady-state rule does
  not see it, because it does not pass a missing fluid on to those who need it. Serving the small consumer first would change most
  blueprints.
- `rocket-part` 0.01/s on a red main bus on Nauvis with *Space Age* stops for good after about five hours in the simulation with full
  belts, and was still working after the four hours of a run in the game: once the rocket fuel is full, light oil has no way out, the refinery stops, and the gas for plastic is missing. Engine 0.1.0
  does the same; the compact factory keeps its rate. The plan has no cracking of light oil that could drain it.
- `ice-platform` 1/s on Aquilo gives no blueprint in any useful time: a run was stopped after 16 minutes. At 0.5/s it takes about a
  minute. The composer heats every candidate again, which is half of its time at 0.5/s; why it does not end at 1/s is not known.
- On Gleba these main buses made almost nothing at 0.1/s in the game: `processing-unit`, `advanced-circuit`, `accumulator`,
  `cannon-shell`, `flying-robot-frame`, `logistic-robot`, `construction-robot`, `poison-capsule`. The freshness check now reports
  all of them on yellow belts, all but `poison-capsule` on red ones, and five on blue ones: `accumulator`, `cannon-shell` and
  `poison-capsule` pass there. It looks at 40 minutes of game time, so a later stop, such as `fast-inserter` in its second hour,
  can pass it too.
- Promethium factories can hatch biter eggs if the output is blocked for more than about 30 minutes.
- Trains share a shortage by arrival order, not by the plan.
- Of the railway city blocks only part of the junction, style and product combinations was measured in the game.
- The analysis of a pasted blueprint is a model of steady flows. It was compared with the plans of generated factories, not
  with the game or with designs of players. Kovarex enrichment and sorting with recyclers on Fulgora mostly agree with the
  plans, but the page still marks them as rough: a mixed belt that jams is not seen, and a recycler with several items is
  taken to share its time evenly between them. Some generated factories still read as standing still, although they are not:
  on Gleba those that sell what their own nutrient loop uses (nutrients, bioflux, jelly, yumako mash), because a belt end is
  not taken for an exit of an item that is used here; Kovarex together with oil in some factories for nuclear fuel and
  atomic bombs, where the flows swing; and single ones whose products wait for each other (for recyclers on Fulgora, for
  foundries on Vulcanus, for railgun ammo on a platform). Circuits and quality are ignored; the page says so. Where the
  flows never level out, the page calls its numbers approximate. A factory whose goods are all carried by robots and a space platform get
  no rates at all, and a mall is counted as if all its chests were emptied at once; the page says that too.
- The upgrade in place uses the same model. It leaves an underground belt as it is when a newly raised end would stand
  between its ends, because nobody has measured what the game does then. Modules are not added to the new slots of a better
  assembler. Parts that do the same job are raised together (machines of one recipe, one connected belt line), even where a
  few of them would do. Where two ingredients are short at once, the model can show a
  loss or a gain of a few percent that is not real.
- The names of generated blueprints in the game are in English and made from internal names, so a few differ from what the game
  calls the item ("Stone wall" is "Wall" there). They have no icons. They are part of the bytes of a blueprint, so other
  ones need a new engine version.
- A robot factory that one network cannot carry is halved until it works, so it comes in 2, 4, 8 or more equal parts, even where three
  larger ones would do.
- City blocks for far more than one field holds take one to six minutes, because several smaller fields are tried one after another.
  They always end: every search there counts its steps.
- The largest solar plants of the form take one to two minutes: on Fulgora and Aquilo they have more than a million buildings.
- A request for thousands of satellites a second ends with "Production targets cannot be balanced": the planner compares with a fixed
  tolerance, which rounding passes at such rates. It names no rate that works.
- The test run does not see power, robots, trains, drills, heat or pipe throughput, and refuses blueprints with items that spoil or with recyclers (so nearly all of Fulgora). Other kinds of factories have no test run: the products of a mall stay in
  its chests, and mining, power, robots, city blocks and ships run on what it does not model.
- The mining form of the generator puts oil wells on a regular grid and drills on ideal ore. Fields on a real deposit are built
  on the map page, except on Aquilo, where wells lie in the ammonia ocean.
- A field on a real patch does not know what the player has already mined, and its lifetime is an average: the drills on the
  edge run dry first, and the rate falls with them.
- Game data is from 2.1.28. Some older measurements were made on 2.1.25, whose recipes and machines are the same.

A blueprint that does not work is the most useful thing to report:
[open an issue](https://github.com/Memedunth/factorio-blueprint-studio/issues/new/choose).
