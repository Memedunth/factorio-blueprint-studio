# Testing a layout compiler against the real game

Factorio Blueprint Studio turns "30 iron plates per second" into a factory you can paste into Factorio. The blueprints come from a
deterministic program of solvers, templates and path search: the same request always gives the same bytes.

That raises an obvious question: how do you know that any of it works? This page is about the answer, which is mostly one idea: do
not let the generator mark its own homework.

## A compiler with an unusual target

The program is built like a compiler. A linear program picks recipes and machine counts. The result is split into blocks, blocks
get layouts on a tile grid, belts and pipes are routed with A*, and a codec writes the string the game imports. Each stage talks to
the next through a plain data type, so each can be tested alone. [The architecture page](architecture.md) has the details.

A normal compiler can run its output. Here the output is a factory, and "running" it means that belts fill, inserters compete for
items and machines wait for each other for minutes or hours of game time.

## First judge: a model

Every candidate layout goes through validators before anyone sees it. The simple ones look for overlaps, machines without power and
belts that end nowhere. The harder ones calculate how much each lane of each belt carries, through splitters and side loading, and
whether the whole factory reaches its plan in a steady state.

They are fast enough to run on every candidate, and they have one weakness: they are a model of the game written by the same authors
as the generator. If both misunderstand a splitter in the same way, everything is green and the factory stands still.

## Second judge: the game

So there is a second judge, a test stand that starts a real headless Factorio. It imports the generated string as a player would,
builds it, puts a loader and a chest at every port, and counts what comes out. The blueprint passes if every output is within 2.5 % of
the plan.

For the request in the first sentence the plan is 48 steel furnaces and 30 plates per second. The game measured 30.000.

Building this was easy compared with deciding when to believe it. Some lessons:

**A steady flow can be a false one.** Output can look constant while a long belt is still filling. The stand compares two
ten-minute segments: output may change by 1 %, input by 5 %. It also checks the mass balance, because full input belts look steady
too.

**A sum hides a starved copy.** Four copies of a workshop can meet the total while one of them gets too little and its
neighbours make up for it. A stricter mode judges every output port alone.

**Short measurements lie at low rates.** The output of a healthy port swings by a constant number of items, up to 19 per window. At
0.5 items per second, ten minutes gave anything from −3.4 to +3.2 %. The strict mode therefore measures until 1,800 items
are due, not for a fixed time.

**Unlimited input proves little.** With chests that never run out, a layout may live on material it was never promised. One mode
feeds exactly the planned amount. A compact research factory that gives its full 1 per second with full belts gives 0.745 this way.

**Recovery is a separate question.** Another mode blocks the outputs and opens them again. One factory looked fine 10 and 30
minutes after that and failed at 60: it had started to oscillate.

**Taking less is a test too.** Some factories on Vulcanus and one for rocket fuel met their plan for hours and stopped for good when the
player took only half of it: a by-product had no way out any more. A model of single items found them, and the game agreed to the
letter. The stand can now close the outputs for a while or take a part.

**Anybody can be this judge.** The headless server of Factorio is free, and the stand runs on it.

## Same idea, applied to the code

The slow parts, route search and the validators among them, exist twice: in TypeScript and in Rust compiled to WebAssembly. The
TypeScript version is the reference. Recorded cases replay the same inputs through both and compare the answers, and a blueprint has
the same bytes whichever one ran. If a Rust core crashes in the browser, the site repeats the request in TypeScript.

Hashes of 15 complete blueprints are kept in the tests. When one changes, somebody has to say why.

## What the game said no to

The point of an independent judge is that it disagrees. Some of what it found is still open:

- Of 37 very large single factories, 7 fall short. The worst reaches 86.6 % of its rate, and no validator warns about it.
- On the planet Gleba, where items spoil, eight main buses made almost nothing and showed no error. A check that simulates 40
  minutes of the factory now reports seven of them on red belts. `poison-capsule` still passes it.
- Blocks of one book joined port to port gave 1.125 processing units per second instead of 2.

The dense single factories do better: 117 of 117 reached their rate. A pass proves one blueprint at one rate and nothing about its
neighbours. [All results](in-game-results.md), good and bad, are on one page.

The stand needs a copy of the game, so it does not run in CI. It is run by hand when layouts change, and that is a real gap.

## Try it

The engine works without the site:

```bash
npx factorio-blueprint-studio "30 iron-plate/s" --layout workshops --ascii
```

With the repository and Factorio installed, `npm run verify:ingame -- --scenario iron-plate-30` builds the same request in the game and measures it.
[The stand's own page](../tools/ingame-verify/README.md) describes every mode.

The most useful thing you can send is a request that breaks it:
[open an issue](https://github.com/Memedunth/factorio-blueprint-studio/issues/new/choose).

*Factorio belongs to Wube Software. This project is not affiliated with or endorsed by them.*
