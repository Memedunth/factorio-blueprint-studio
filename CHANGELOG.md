# Changelog

What changes for people who use the site or the npm package. The site always runs the newest commit of `main` that passed its
checks; the npm package changes with a release.

Blueprints are tied to the **engine version**: within one version the same request gives the same blueprint, byte for byte. An
entry says so when it changes.

## Unreleased

Engine version 0.1.0: the same blueprints as before.

### Added

- Pages in English and Ukrainian that search engines can read, with a sitemap.

### Changed

- The site is published only after all checks of a commit have passed. The checks now compare every Rust core that the site uses
  with its TypeScript reference.
- Changed blueprints without a new engine version fail the tests, so a link or a saved result cannot silently mean something else.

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
