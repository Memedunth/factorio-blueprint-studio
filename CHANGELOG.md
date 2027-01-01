# Changelog

What changes for people who use the site or the npm package. The site always runs the newest commit of `main` that passed its
checks; the npm package changes with a release.

Blueprints are tied to the **engine version**: within one version the same request gives the same blueprint, byte for byte. An
entry says so when it changes.

## Unreleased

Engine version 0.1.0: the same blueprints as before.

### Added

- Pages in English and Ukrainian that search engines can read, with a sitemap.
- Map: click an oil field of your seed and get pumpjacks on its real wells, with pipes and poles, exactly in place. The wells
  that cannot be used are listed with the reason.
- Map: click an ore patch and get drills that follow its real shape, with the belts, drills, modules and poles of the mining
  form. The block shows its rate, the ore in reach of the drills and how long it lasts. Drills that would put another ore on
  the belt, or stand on water, cliffs or buildings, are left out and counted.

### Fixed

- Map: the acid a field of uranium drills needs is counted for every drill, not only for those at a pipe.

### Changed

- The site is published only after all checks of a commit have passed. The checks now compare every Rust core that the site uses
  with its TypeScript reference.
- The tests lock 15 complete blueprints to the engine version: if one of them changes, the version has to change too.

## 0.1.0 (2026-12-30)

The first public version: the site and the npm package
[`factorio-blueprint-studio`](https://www.npmjs.com/package/factorio-blueprint-studio), for Factorio 2.1 and *Space Age*.

- **Belt factories** for all 184 base-game items with a buildable recipe: one compact factory, a main bus or a book of workshops.
- ***Space Age*** data and machines of every planet, all six science packs, heating on Aquilo and a freshness check on Gleba.
- **Railway city blocks** with stations, signals, trains, schedules and refuelling.
- **Mining fields, power plants, robot factories and space ships.**
- **Map**: shows a map seed, reads a pasted base and places new blocks beside it.
- **Command line and library** for Node.js 22 or newer.

What was measured in the game, failures included, is in the [in-game results](docs/in-game-results.md).
