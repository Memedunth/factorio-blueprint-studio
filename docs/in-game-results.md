# Results from the game

Generated blueprints were imported into a real headless Factorio by `npm run verify:ingame`, built, fed at the planned rate
and measured after the flows had settled. This page lists what was measured, including what failed. The method is described in
[`tools/ingame-verify`](../tools/ingame-verify/README.md).

- **Pass** means that every output reaches its planned rate within 2.5 %. Recipes with random results are judged by a
  statistical test instead.
- Most runs used Factorio 2.1.28, the current stable version, the older ones 2.1.25; recipes and machines are the same in both.
  All were made in December 2026.
- A pass proves that blueprint at that rate. It does not prove every other rate.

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
| Malls | not measured yet |
| Balancers | not measured yet; `balancers-yellow-full` and `balancers-yellow-single` are ready |
| Mining fields and oil wells on ideal ground | 7 of 7 scenarios pass |
| Drills and pumpjacks on the real deposits of the map | not measured yet |
| Steam, solar, nuclear and fusion plants | every type reaches its rated power |
| Robot factories | 6 of 6 scenarios pass |
| Space ships to the inner planets | 121 test flights without losses, none slower than 95 % of the requested speed |
| Space ships to Aquilo | 74 ships in an independent check, no losses |
| Promethium ships | 69 ships, no losses; 5 did not finish, all with level 30 of every weapon research |

## Known not to work

- On Gleba these main buses make almost nothing at 0.1/s: `processing-unit`, `advanced-circuit`, `accumulator`,
  `cannon-shell`, `flying-robot-frame`, `logistic-robot`, `construction-robot`, `poison-capsule`. `fast-inserter` stops in its
  second hour.
- Yellow `research` at 1/s as one compact factory gives 0.745/s when it gets exactly the planned input, and the full rate when
  its input belts are full.
- Workshops of a book joined port to port: 2 `processing-unit`/s gave 1.125/s.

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
