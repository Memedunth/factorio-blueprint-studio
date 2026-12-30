# How Gleba works

Background for the Gleba layouts of the engine. Numbers are verified against the files of the
installed game (Factorio 2.1.28, `data/space-age/prototypes/recipe.lua`, `item.lua`, `entity/entities.lua`,
`data/core/prototypes/utility-constants.lua`) unless stated otherwise. Player advice is individual opinion; only the
in-game test stand confirms it.

## 1. Game numbers

| Item | Lasts | Spoils into |
|---|---|---|
| `iron-bacteria`, `copper-bacteria` | 1 min | ore |
| `yumako-mash` | 3 min | `spoilage` |
| `jelly` | 4 min | `spoilage` |
| `nutrients` | 5 min | `spoilage` |
| `yumako`, `jellynut` | 1 h | `spoilage` |
| `bioflux` | 2 h | `spoilage` |

| Recipe | Time | Input → output (without the biochamber bonus) |
|---|---|---|
| `yumako-processing` | 1 s | 1 `yumako` → 2 `yumako-mash` + 2 % seed |
| `jellynut-processing` | 1 s | 1 `jellynut` → 4 `jelly` + 2 % seed |
| `bioflux` | 6 s | 15 `yumako-mash` + 12 `jelly` → 4 |
| `nutrients-from-spoilage` | 2 s | 10 `spoilage` → 1, already half spoiled |
| `nutrients-from-yumako-mash` | 4 s | 4 `yumako-mash` → 6 |
| `nutrients-from-bioflux` | 2 s | 5 `bioflux` → 40 |
| `iron-bacteria` / `copper-bacteria` | 1 s | 6 `jelly` / 3 `yumako-mash` → 10 % bacteria + `spoilage` |
| bacteria cultivation | 4 s | 1 bacteria + 1 `bioflux` → 4 bacteria |
| `bioplastic` | 2 s | 1 `bioflux` + 4 `yumako-mash` → 3 |
| `biosulfur` | 2 s | 5 `spoilage` + 1 `bioflux` → 2 |
| `biolubricant` | 3 s | 60 `jelly` → 20 |
| `rocket-fuel-from-jelly` | 10 s | 30 `jelly` + 2 `bioflux` + 30 water → 1 |
| `carbon-fiber` | 5 s | 10 `yumako-mash` + 1 `carbon` → 1 |

- **Biochamber:** speed 2, built-in productivity +50 %, 500 kW. `nutrients` gives 2 MJ, that is 0.25 per second.
- **Product freshness** is the average freshness of the spoilable ingredients. Only returned catalysts are always fresh:
  bacteria from cultivation, `pentapod-egg`, fish (`reset_freshness_on_craft`). `nutrients` from bioflux are **not** fresh
  if the bioflux is old.
- **Fuel freshness** does not affect energy, but spoiled fuel disappears from the slot. Fuel also spoils in an idle machine.
- A **stack** takes the average freshness of everything put into it; the whole stack spoils at once.
- **Stock in a machine:** an inserter adds ingredients for 1 craft plus the crafts done in 1.166 s, for at least 2.
- An **inserter** has a `spoil_priority` setting: `none`, `fresh-first`, `spoiled-first`. Our export does not write it.
- A **full output** also stops the removal of spoiled inputs ([wiki](https://wiki.factorio.com/Spoilage_mechanics)).

## 2. How players build

1. **Fruit, bioflux and `spoilage` travel on long belts.** Mash, jelly and fuel are made next to the consumer
   ([forum](https://forums.factorio.com/viewtopic.php?p=667149), [Steam](https://steamcommunity.com/app/427520/discussions/0/4634862623030003437)).
2. **Mash goes straight from machine to machine**, without a belt, including into `bioplastic`
   ([forum](https://forums.factorio.com/viewtopic.php?p=667149), [forum](https://forums.factorio.com/viewtopic.php?t=133119)).
3. **The fuel source grows with the factory:** first from `spoilage`, then from mash, from bioflux once the factory is large
   ([gamers.wiki](https://gamers.wiki/en/games/factorio/guides/factorio-gleba-bacteria-renewable-iron-and-copper-ore-loops)).
4. **A short fuel loop next to each group of machines**, without reserves ([beltprints](https://beltprints.com/guides/gleba-nutrients/)).
5. **A belt never stands still:** its end leads into a furnace or `heating-tower`, or it is a loop
   ([Steam](https://steamcommunity.com/app/427520/discussions/0/4634862623030003437), [forum](https://forums.factorio.com/viewtopic.php?p=699492)).
6. **Players' bacteria die too** when the output clogs. So they keep a restart from jelly or mash (the 10 % recipe) that
   turns on by itself when there are no bacteria ([Steam](https://steamcommunity.com/app/427520/discussions/0/596263353496697439),
   [blueprint](https://factorio-blueprints.com/blueprint/gleba-iron-orebacteria-production)).
7. **Freshness** depends most on how long fruit sits on the belt and how fast mash and jelly are processed
   ([forum](https://forums.factorio.com/viewtopic.php?p=680098)).
8. **Spoilage is removed** from every machine, at the end of every belt and where the item enters it; a belt must not stand
   full, and a machine with a full output stops being cleaned ([forum](https://forums.factorio.com/viewtopic.php?t=120022),
   [Steam](https://steamcommunity.com/app/427520/discussions/0/4634862878162192936/)).

## 3. What the program does with this

| Practice | Current state |
|---|---|
| Fuel freshness from raw material onwards | partial: the fuel rate accounts only for time in machines. If the raw material already ages on a short branch, the plan gets the rules for old fuel (`ingredientAgesOnBranch`, limit of 28 tiles): `rocket-fuel` holds the plan at 0.1–1/s, `lubricant` at 0.1 and 1/s. A finished blueprint is checked by `freshnessIssues`: a model lives through 40 min of game time with belts, queues and fuel slots, confirms a found problem with a 2 h run and names the machine where the factory will stop |
| Fuel from mash at low rates | the planner always chooses bioflux. A trial with mash at 0.1/s (2.5 h of game time): `lubricant` 0 → plan; `carbon-fiber` 60–75 %; `copper-plate` and `rocket-fuel` die after 45–100 min; `sulfur` and `plastic-bar` make no `bioflux` at all. So it is not a general cure |
| Mash straight into the consumer | no: mash and jelly travel on the main bus |
| Spoilage removal from machines and rows | yes: a filtered inserter or a splitter in every row. In a row with only a fluid output (`biolubricant`) a separate inserter takes spoilage into a furnace, but only from the machine next to it: in a longer row the other machines have none. The backup fuel producer puts only `nutrients` on the line and returns its spoilage to the spoilage belt (only in plans with old fuel) |
| Belt end into a furnace | yes, in biochamber rows |
| Output belt never stands, surplus is destroyed | exists as a separate function: `withSurplusRecycler` puts a priority splitter and a recycler at the output of a single factory. `runAtLivingRate` uses it, but the website does not call it yet: of 7 raised targets measured in the game, 3 died although the model called them alive |
| Self-restart of bacteria with the 10 % recipe | no: only a manual seed as described in the blueprint |
| Inserter `spoil_priority` | not exported |

## 4. Why not to trust guides blindly

- [factorioguides.com](https://factorioguides.com/space-age/gleba-survival-guide/) contradicts the game files: a 30 min
  lifetime for mash and bioflux, 50 % seeds, other recipes.
- Not found: ready designs for `biosulfur`, `biolubricant` and `carbon-fiber`; belt lengths and buffer sizes in numbers.

## 5. How to measure

- Judge a factory by a record of at least 2 hours of game time: some factories held the plan for 45 min and then died.
- The stand counts a fluid output only after the pipes are half full. At 0.1/s that takes longer than the measurement:
  `lubricant` showed 0 although the machine made 12 crafts in an hour, exactly the plan. Look at the machine's crafts, not
  only at the port.
- A `FAIL` caused only by seeds ("delivered 28 with 25 produced, tolerance ±2") does not mean the factory misses the plan.
  Seeds come out in bursts of up to 4, and the tolerance does not account for what sits in the machines. This happened with
  science at 1/s in several measurements.
