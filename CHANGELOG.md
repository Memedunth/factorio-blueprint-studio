# Changelog

What changes for people who use the site or the npm package. The site always runs the newest commit of `main` that passed its
checks; the npm package changes with a release.

Blueprints are tied to the **engine version**: within one version the same request gives the same blueprint, byte for byte. An
entry says so when it changes.

## Unreleased

Engine version 0.1.0: the same blueprints as before.

### Added

- **Mall**, a new kind of factory: one machine per building item around a belt of raw materials, each with its own chest and a
  limit in stacks. Calculated, not measured in the game yet.
- **Analysis**, a new page: paste any blueprint and see what it makes, how fast, and what limits it. Calculated from the drawing, with
  the doubts named.
- **Upgrade in place**, on the Analysis page: raise belts, inserters, assemblers and furnaces of a pasted blueprint and
  compare the rate before and after. It finds the smallest upgrade for a rate or the largest useful one within your research
  level, says what limits next, lists the parts, and refuses what would break the blueprint. Calculated, not measured in the
  game.
- The rates of a pasted blueprint level out in far more cases. Before, refineries beside machines that were too fast for their
  plates could read at a fraction of their real rate.
- The form keeps its last state over a reload, and one click sets the research level up to red, green or blue science.
- **Map**: undo and redo, zoom with two fingers, and the whole view from the keyboard. The drawing of a blueprint has the same zoom
  and keys, and a tap shows a building.
- Shortcuts: Ctrl+Enter generates, Ctrl+C copies the blueprint when no text is selected.
- The list of materials as a CSV file.
- A label on blueprints that were measured in the game, and a link that reports one that does not work there.
- A page that crashes says so and offers ways out instead of staying empty.
- **Command line and library**: modules, beacons, research, supplied items and the other options of the site's form, and an MCP
  server (`factorio-blueprint-studio mcp`) for AI assistants.
- **Command line and library**: the analysis of the new page for any blueprint or book, as the command `analyse`, the function
  `analyseBlueprint` and the MCP tool `analyse_blueprint`.
- **Command line and library**: the upgrade in place for any blueprint or a page of a book, as the command `upgrade`, the function
  `upgradeBlueprint` and the MCP tool `upgrade_blueprint`.
- Pages in English and Ukrainian that search engines can read, with a sitemap.

### Changed

- The site is published only after all checks of a commit have passed. The checks now compare every Rust core that the site uses
  with its TypeScript reference.
- **Map**: a pasted base is read more exactly. Refineries, splitters with priorities, recyclers, crushers and Kovarex loops count
  right, and a drill over iron or copper no longer digs at the speed of scrap.
- A pasted blueprint with an entity named like a word of JavaScript (`constructor`) is read and drawn like any other with parts of mods,
  and a direction that is not a number is called unreadable instead of ending in an internal message.
- Command line: `check` no longer ends with a stack trace for a recipe or quality of a mod, and `check` and `describe` no longer do
  for fields of a wrong shape.
- Library: `decodeBlueprint` throws a `BlueprintError` for a damaged string, and a request with `machines` takes machines in the
  order of the site's form, so it can give another blueprint than 0.1.0.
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
