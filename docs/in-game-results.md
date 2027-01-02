# Results from the game

Generated blueprints were imported into a real headless Factorio by `npm run verify:ingame`, built, fed at the planned rate
and measured after the flows had settled. This page lists what was measured, including what failed. The method is described in
[`tools/ingame-verify`](../tools/ingame-verify/README.md).

- **Pass** means that every output reaches its planned rate within 2.5 %. Recipes with random results are judged by a
  statistical test instead.
- Most runs used Factorio 2.1.28, the current stable version, the older ones 2.1.25; recipes and machines are the same in both.
  All were made in December 2026 and on 1 January 2027.
- A pass proves that blueprint at that rate. It does not prove every other rate.
- You can repeat all of it on Linux without owning the game: `npm run verify:get-server` downloads the free headless server.

## Belt factories, base game

The 15 standard scenarios of the stand (plates, circuits, processing units, the six science packs, research and 60 science packs
per minute on a main bus) were repeated on 2.1.28 with this version of the code: all pass.

| What | Measured | Result |
|---|---|---|
| Dense single factories: circuits, plates, science packs, uneven rates and mixtures, yellow and red belts | 117 final blueprints | 117 pass |
| Other items at 1/s, single factory, up to 3,000 entities and some larger | 211 blueprints | 203 pass; the other 8 were repaired or given the starting seed the site asks for, and all but red `rocket-silo` pass now |
| Large single factories at 1/s, 3,899 to 240,877 entities | 37 blueprints | 30 pass, 7 fall short |
| Red `rocket-silo` at 1/s, a book of 22 factories | one of the 22 | 94.7 %, falls short |

Large factories that fall short, all without an error or warning on the site:

| Request, 1/s | Output |
|---|---|
| Yellow `fluid-wagon` | 86.6 %, in waves |
| Yellow `destroyer-capsule` | 94.7 % |
| Yellow `cargo-landing-pad` | 95.4 % |
| Red `efficiency-module-3`, `productivity-module-3` | 96.2 % |
| Yellow `locomotive` | 96.8 % |
| Red `speed-module-3` | 97 % |

## Workshops of *Space Age* books

Books for every reachable item of six surfaces at 0.1/s and 1/s contain 5,504 different blocks. Each block of up to 3,000
entities was run on its own.

| Surface | Books built / requested | Different blocks | Pass | Fail | Not measured |
|---|---:|---:|---:|---:|---:|
| Nauvis | 380 / 394 | 1,019 | 886 | 0 | 133 |
| Vulcanus | 382 / 390 | 952 | 863 | 0 | 89 |
| Fulgora | 362 / 364 | 960 | 821 | 0 | 139 |
| Gleba | 388 / 392 | 1,394 | 1,184 | 2 | 208 |
| Aquilo | 22 / 24 | 23 | 23 | 0 | 0 |
| Space platform | 319 / 320 | 1,156 | 927 | 0 | 229 |

Blocks that were not measured are larger than 3,000 entities. Most refused books ask for a raw material that has no recipe.
Belts between the blocks of a book were not part of this run.

The books of `jellynut-seed`, `artificial-yumako-soil` and `artificial-jellynut-soil` on Gleba, 0.1/s on yellow belts, start and run: both
soils at exactly their plan for six hours. Seeds come by chance and were within 8 %.

## *Space Age* science packs

Single factory and main bus. Five packs were measured at 0.1/s and all pass in both layouts. `space-science-pack` was measured
at 1/s, because crushing is too rare at 0.1/s: 0.948/s and 0.965/s, within the statistical bounds.

## City blocks

Dense fields with trains, 1/s unless noted.

| Request | Output / plan | Longest wait of a train | Result |
|---|---|---:|---|
| `logistic-science-pack` | 1.000 | 2.1 s | pass |
| `military-science-pack` | 1.050 | 2.5 s | pass |
| `chemical-science-pack` | 1.000 | 3.5 s | pass |
| `production-science-pack` | 1.060 | 5.3 s | pass |
| `processing-unit` | 1.110 | 6.5 s | pass |
| `electronic-circuit` | 1.249 | 2.6 s | pass |
| `iron-plate`, 400/s | 412.6 / 400 | 2.8 s | pass |
| `utility-science-pack` | 1.071 | 4.4 s | output reached, but 20 of 753 train loads were incomplete |
| `bulk-inserter` | 1.101 | 5.5 s | output reached, but 3 of 126 train loads were incomplete |

The other junction kinds and styles were tried on 47 more fields. Two failed: production science in square 100 × 100 blocks
(trains queue on the main line) and an overpass in chunk-sized blocks (95.5 % of the plan).

## Other kinds

| Kind | Result |
|---|---|
| Malls on robots | 4 of 4 runs: every chest fills up, and again after the player empties it, see below |
| Malls on belts | 10 malls, among them two with 77 items, yellow and blue belts: every chest fills up with its own item alone, and again after the player empties it, see below |
| Balancers | all 81 designs pass on yellow, red and blue belts; one hard set of belts of 2 → 5 loses up to 2.8 %, see below |
| Mining fields and oil wells on ideal ground | 7 of 7 scenarios pass |
| Drills and pumpjacks on the real deposits of the map | 44 of 45 fields stand and give what the page says; the other lacks four wells of the map, see below |
| Upgrade in place | 24 upgrades of 12 factories: 17 give the stated rate, 7 give 6 to 9 % more |
| Steam, solar, nuclear and fusion plants | every type reaches its rated power |
| Robot factories | 6 of 6 scenarios pass |
| Space ships to the inner planets | 121 test flights without losses, none slower than 95 % of the requested speed |
| Space ships to Aquilo | 74 ships in an independent check, no losses |
| Promethium ships | 69 ships, no losses; 5 did not finish, all with level 30 of every weapon research |

## Malls

`npm run verify:malls` keeps the belts and pipes full and waits until every chest has reached its limit. Then it empties all chests and
waits again. Measured on 2027-01-02 for malls on belts:

- Every list of the site with gears, cable, circuits and sticks made in the mall, two lists with every material brought, and two malls
  with 77 items, blue belts, refinery and concrete among them: all 266 chests filled up twice, none held another item.
- The last chest was full between 31 % sooner and 9 % later than calculated. The large malls are the ones that are sooner.
- A single chest can take much longer than calculated while the belts of a large mall fill up for the first time.
- Nuclear reactors and landfill were left out of the two large malls: they only take long.

Malls on robots: the start list with an express belt, with roboports of its own, and the material chests beside it. Two malls, the
stock open to the robots or kept for the player, each without any robot research and with all of it (`--researched`).

- All chests filled up twice, the last one between 17 % sooner and 12 % later than calculated. Single chests are less exact.
- With one roboport such a mall hardly moves: its four chargers are the limit. So the generator places as many as the traffic needs
  (five for this mall without research) and says how many robots keep up (536).
- Robots take nothing out of the buffer chests where a mall keeps the stock for the player.
- Larger malls on robots and *Space Age* items were not measured.

## Balancers

| Belts | Result on yellow, red and blue belts |
|---|---|
| All inputs full | 81 of 81 designs pass; no output differs from the mean by more than 0.1 % |
| Only the first input full | 81 of 81 pass what they promise |
| Half of the inputs full, half of the outputs open, in three ways | 222 of 222 pass what they promise |
| The 96 hardest sets for the designs with full throughput for any belts, chosen by a model of single items | 95 lose less than 0.1 % on every colour. 2 → 5 with both belts in and the third and fourth out loses 2.4 % on yellow belts, nothing on red and 2.8 % on blue, which the stand counts as a failure |

## Fields on the real map

`npm run verify:map-fields` makes the map of a seed in the game and puts the string of the Map page in its place.

- Five maps, 45 fields of ore and oil: the buildings stand where the page drew them, every drill digs its own ore alone, and the
  output is the stated one. One oil field lacks four of its pumpjacks, because the game has no wells there.
- The wells are as exact as the map generator. Of 161 wells in 23 fields of 12 maps, 155 stand in their places. Six are missing in the
  game: four in one chunk at a shore, two at the edge of a chunk beside another well.
- The first run found a pole on the foot of a cliff. The map now takes the tiles of a cliff from its real shape: of 8,806 tiles on
  which a cliff leaves no room, it misses 11, before it missed 2,030.

## Factories whose product is not taken

Until engine 0.2.0 some *Space Age* factories stopped for good when the player took less than planned. The same requests in the game:

| Request | What the player does | Engine 0.1.0 | Engine 0.2.0 |
|---|---|---|---|
| `military-science-pack` 0.1/s on Vulcanus, compact | takes nothing for an hour, then everything | stops for good | back at its plan |
| | takes half | stops for good | gives the half |
| `steel-furnace` 0.1/s on Vulcanus, main bus | takes nothing for an hour, then everything | stops for good | back at its plan |
| | takes half | stops for good after 2 h 20 min | gives the half |
| `rocket-fuel` 0.3/s on Nauvis, compact, yellow | takes half | stops for good | gives the half |

With everything taken, and exactly the planned input: `steel-furnace`, `concrete` and `military-science-pack` on Vulcanus, `rocket-fuel`
on Nauvis and Aquilo, and `nuclear-fuel` on Nauvis reach their plan. Two of them start slowly: `military-science-pack` 0.1/s on a main
bus gives nothing for more than two hours, and `nuclear-fuel` 0.02/s nearly nothing for more than three, because its Kovarex loop fills
its own stock first.

## Known not to work

- On Gleba these main buses make almost nothing at 0.1/s: `processing-unit`, `advanced-circuit`, `accumulator`,
  `cannon-shell`, `flying-robot-frame`, `logistic-robot`, `construction-robot`, `poison-capsule`. `fast-inserter` stops in its
  second hour.
- Yellow `research` at 1/s as one compact factory gives 0.745/s when it gets exactly the planned input, and the full rate when
  its input belts are full.
- Workshops of a book joined port to port: 2 `processing-unit`/s gave 1.125/s.
- On Vulcanus with exactly the planned input, because surplus plates and sticks take a part of the calcite: `rail` 0.5/s gives 75 % in
  both layouts, and `production-science-pack` 0.1/s works in waves: 71 % as a compact factory, 54 % on a main bus. With
  full belts `rail`, `chemical-science-pack` and the compact `production-science-pack` reach their plan, the bus after two hours.
- With exactly the planned input `cluster-grenade` 0.3/s on Vulcanus gives 91 %, `flamethrower-turret` 0.1/s on a yellow main bus 95 %, and
  a compact yellow `electric-furnace` 0.1/s half its rate for more than two hours.

## What the offline simulation says about them

The [factory simulation](architecture.md#factory-simulation) reproduces some of these failures without the game. What follows are
**hypotheses of a model**, not causes confirmed in Factorio. The blueprints were generated again, so they may differ from the measured
ones.

- **Yellow `fluid-wagon` 1/s** ([#24](https://github.com/Memedunth/factorio-blueprint-studio/issues/24)): 84 % in waves, the game gave 86.6 % in waves. The west pipe machines starve: their
  port (164, 5) gets 2.2 of 4.0 iron plates/s. They are the last branch of a belt that carries 13.8 plates/s, evenly on both
  lanes. Its first splitter (154, 36) sends a priority branch to a row of steel furnaces, and that branch ends by side-loading both of
  its lanes onto one lane of the row. Only the right lane moves there and the left one stands full, so the splitter takes 4.1 plates/s
  from the right lane and nothing from the left. The next splitter (159, 36) takes the rest of the right lane, and the pipes are left
  with part of the left one. To check in the game: does the left lane of the belt at (155, 37) stand still? If it does, a lane balancer
  before such a side-load, or taking the small branches off before the large ones, should help.
- **Yellow `research` 1/s with planned input**: 75.0 % after about four hours, the game gave 74.5 %. Rails starve, and with them
  `production-science-pack`. In each of the three copies a belt of 5.0 stone/s feeds a row of brick furnaces through a priority splitter,
  and the rails get the rest. A second brick row has its own belt. Once the brick belts are full, the first row makes more than its
  share of the bricks: it takes 3.75 stone/s instead of 3.33, and 1.25 instead of 1.67 is left for the rails, three quarters. With full
  input belts nothing runs short. A rate limiter on that branch, or no second consumer behind a row with spare furnaces, should help.
- **Red `efficiency-module-3` 1/s**: 96.1 % after four hours, the game gave 96.2 %. Processing units wait for circuits, and circuits for copper cable.
- **Yellow `locomotive` 1/s**: 96.7 %, the game gave 96.8 %. Engine units wait for pipes.
- Not run: yellow `destroyer-capsule` and `cargo-landing-pad`, red `productivity-module-3`, `speed-module-3` and `rocket-silo`.
