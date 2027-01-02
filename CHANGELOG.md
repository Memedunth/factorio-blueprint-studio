# Changelog

What changes for people who use the site or the npm package. The site always runs the newest commit of `main` that passed its
checks; the npm package changes with a release.

Blueprints are tied to the **engine version**: within one version the same request gives the same blueprint, byte for byte. An
entry says so when it changes.

## Unreleased

Engine version 0.3.0. Since 0.2.0, which the site had until then, malls are laid out anew, and these change too: nuclear and heating tower plants
with steam engines, and *Space Age* factories at a limited research level. In detail since 0.1.0: every blueprint and book has a new name, a new description or both, see "Changed", so no string is the same as with 0.1.0.
Besides those, the buildings are other ones only in the blueprints that the two entries about Vulcanus and rocket fuel under "Fixed" name; in all others
they stand as before. A link made with 0.1.0 opens as before and says that the version differs. In the npm package a request with `machines`
can give another blueprint too, see "Changed".

### Added

- **Mall**, a new kind of factory: one machine for every item you want in stock, each with its own chest and a limit in stacks.
  - Any item an assembler makes, of the base game or *Space Age*: by search, by group or from a list for your stage of the game. The
    order is yours, and what stands first gets its materials first.
  - You bring each material once, on one belt or in one pipe. Gears, cable, circuits and other materials are made in the mall if you
    want, with as many machines as you say. Blue belts, concrete, refineries and the third assembler work too.
  - On belts or on robots, with roboports in the mall or in your own network. The page says how many robots keep up.
  - Measured in the game on belts: in ten malls all chests fill up, and again after they are emptied; the last one between 31 %
    sooner and 9 % later than calculated. Four runs of malls on robots: between 17 % sooner and 12 % later.
- **Balancers**, a new kind: choose belts in, belts out and the belt colour. Each design says what it guarantees: equal outputs,
  inputs emptied evenly, full throughput for any belts or the worst case in percent. All of them are our own
  designs. Measured in the game on yellow, red and blue belts: all 81 keep their promises, except that 2 to 5 loses up to 3 % with one
  set of belts.
- **Analysis**, a new page: paste any blueprint and see what it makes, how fast, and what limits it. Calculated from the drawing, with
  the doubts named.
- **Upgrade in place**, on the Analysis page: raise belts, inserters, assemblers and furnaces of a pasted blueprint and
  compare the rate before and after. It finds the smallest upgrade for a rate or the largest useful one within your research
  level, says what limits next, lists the parts, and refuses what would break the blueprint. Of 24 upgrades built in the game 17
  gave the stated rate and 7 gave 6 to 9 % more.
- **Open in Analysis**, a button in the details of every result with machines whose rates the Analysis can work out (not robots, ships and
  balancers): the blueprint on screen opens there without copying, a book at the same page. The page knows from the generator what ore a mine stands
  on and what the belts bring.
- The form keeps its last state over a reload, and one click sets the research level up to red, green or blue science.
- **Test run**, a new tab beside the reports and on the Analysis page: press the button, and the factory runs item by item in the browser,
  without the game. See when the first product comes out, when the factory reaches its rate, whether it keeps its plan, and if not,
  which machine starves first and why; a click shows it on the drawing. Choose between inputs at the planned rate and full belts.
  It is a model, and the page says what it leaves out.
- **Map**: click an oil field of your seed and get pumpjacks on its real wells, with pipes and poles, exactly in place. The
  wells that cannot be used are listed with the reason.
- **Map**: click an ore patch and get drills that follow its real shape, with the belts, drills, modules and poles of the mining
  form. The block shows its rate, the ore in reach of the drills and how long it lasts. Drills that would put another ore on
  the belt, or stand on water, cliffs or buildings, are left out and counted.
- **Map**: undo and redo, zoom with two fingers, and the whole view from the keyboard. The drawing of a blueprint has the same zoom
  and keys, and a tap shows a building.
- Shortcuts: Ctrl+Enter generates, Ctrl+C copies the blueprint when no text is selected.
- The list of materials as a CSV file, and the blueprint string as a text file beside the copy button.
- A label on blueprints that were measured in the game, and a link that reports one that does not work there.
- A page that crashes says so and offers ways out instead of staying empty.
- **Command line and library**: modules, beacons, research, supplied items and the other options of the site's form, and an MCP
  server (`factorio-blueprint-studio mcp`) for AI assistants.
- **Command line and library**: the analysis of the new page for any blueprint or book, as the command `analyse`, the function
  `analyseBlueprint` and the MCP tool `analyse_blueprint`.
- **Command line and library**: the upgrade in place for any blueprint or a page of a book, as the command `upgrade`, the function
  `upgradeBlueprint` and the MCP tool `upgrade_blueprint`.
- Pages in English and Ukrainian that search engines can read, with a sitemap.

### Fixed

- **Space Age at a limited research level**: factories no longer use machines you have not researched, such as the electromagnetic or the
  cryogenic plant.
- **Main bus** in the base game: factories for express splitters and rocket silos stopped after some hours, because the refinery filled up.
  They now get the plan that compact factories already had.
- Raw fish as a target on Nauvis no longer fails the whole request.
- **Nuclear and heating tower plants with steam engines** have enough reactors and heat exchangers for their power.
- **Materials** with *Space Age* data: belts and circuits cost ore again, not lava and scrap, and no list fails as a whole. Rails, signals,
  trains and hazard concrete are counted.
- **Analysis** and reports: mining drills with modules or beacons, and beacons of higher quality, show their real power.
- **Map**: the position fields take negative numbers and can be cleared, an answer about an input keeps its rate, and the last change is
  saved when you open another map at once.
- **Links**: a damaged link to a mall, a mine or any other kind says so instead of opening an empty form, and its message stays with that kind.
- The language you chose stays after a reload on every page.
- Going back from *Space Age* to the base game leaves no turbo belts, fuels or recipes behind that the base game does not have.
- A number that the form corrected itself no longer blocks "Generate".
- **PNG export** with lane loads works for blueprints with *Space Age* buildings.
- Refusals say what to do: a robot factory on Fulgora names what to bring, a mining area that is too small names the smallest one, warnings about
  research name the building, and the power plant form offers only parts that can work.
- **Command line**: `check` takes blueprints with radars, gates, walls and other buildings it knows only by size, checks the other pages of a
  book when one cannot be checked, and refuses blueprints saved before 2.0 with the reason.
- Names of blueprints with icons and colours of the game (`[item=iron-plate]`, `[color=red]`) are shown as words, on the site in its
  language and in the reports of the command line with internal names. JSON output keeps the name as it is.
- **Map**: a balancer from the generator is called a balancer, not “Iron plate”, the item its belts were checked with.
- **Analysis**: a field of uranium drills no longer “makes” a million units of acid a second: the pipe just stands full.
- **Analysis**: saved pictures and lists of materials are named after the blueprint.
- **Vulcanus**: factories that use both the stone and the metal from lava could stop for good, because stone that nobody needed yet had no way
  out. Now it leaves on a belt of its own, and the site says so: take it away, for example into lava. Surplus that comes from the same
  lava, such as copper plates or iron sticks, has to be taken away too, or the factory still stops for good; the site now says this as
  well, also on Aquilo about surplus ammonia. Rails and production science have such a surplus that they did not have before. Every blueprint
  there that needs both stone and molten metal can change: rails, rail supports and ramps, steel and electric furnaces, concrete, military
  and production science, boilers, gates, burner mining drills, oil refineries, artillery turrets, foundries, heating towers, cargo landing
  pads, rocket silos, nuclear reactors and research. Found with the test run and confirmed in the game: military science and steel
  furnaces of 0.1.0 stop for good there, those of 0.2.0 go on.
- **Rocket fuel and nuclear fuel** with *Space Age*: a compact factory, and a main bus on Aquilo, stood still for good when less was taken
  than planned, because the refinery filled up with petroleum gas. Solid fuel from light oil now leaves enough light oil for the
  rocket fuel, as it already did in the base game. Rocket parts that make their own rocket fuel get the same condition. Found with
  the test run and confirmed in the game.
- **Map**: buildings no longer stand on the foot of a cliff. The map took only the line of a cliff for taken ground; now it takes the
  tiles that the game does. Of 8,806 such tiles in the game it misses 11, before it missed 2,030.
- **Map**: a block sent from the generator gets its place before the picture of the whole screen is ready: about twice as soon.
- **Map**: the acid a field of uranium drills needs is counted for every drill, not only for those at a pipe.
- **Map**: a pasted blueprint with an entity named like a word of JavaScript (`constructor`) is read and drawn like any other with
  parts of mods, and a direction that is not a number is called damaged instead of ending in an internal message.
- **Map**: a block sent from the generator is not lost when the page is left at once or when a new player enters their own seed, and a
  block with an offshore pump no longer lands on other buildings.
- **Map**: a link to a workshop, a mine or a power plant opens its own request also after an improved blueprint, not that blueprint.
- An improvement that ends while you are at another kind of factory leaves that factory's address alone, and a look at another kind no
  longer replaces a saved blueprint by the example.
- The keyboard focus stays on "Generate" and goes from "Assemble into one factory" to the button that takes its place.
- **Robot factories** end at any rate. One for 500 electronic circuits/s was still calculating after four minutes, also for anybody who
  opened a link to it. Now it takes a second or two, with the same blueprints as before for every request that used to end. Beyond what one
  network carries you get a part and the number of factories to build, and far beyond that the largest rate that works.
- **Mining and power**: the largest fields and steam plants of the form take seconds, not minutes, and solar plants half the time. A
  uranium field whose acid pipe would be too long, and a solar plant too large for the weak sun of Aquilo, name the largest size that
  works. Next to nothing of an ore gives one drill, not an internal message.
- **City blocks**: large networks are found faster, still with the same result.
- A request for millions of machines that the browser cannot hold says so and asks for a lower rate, in your language.
- A very short string that unpacks to gigabytes is refused instead of taking the page or the server down.
- **Command line**: `check` no longer ends with a stack trace for a recipe or quality of a mod, for fields of a wrong shape or for a
  string nested too deep, and it does not run out of memory on two entities far apart.

### Changed

- **Names in the blueprint library** of the game say what a blueprint makes: "Electronic circuit 5/s", "Automation science pack 1/s and 2 more on
  a main bus", "Iron ore mining 15/s", and each page of a book what it makes or which train it is. They were words of the engine,
  such as "Single factory". The description begins with what to bring and what you get, surplus to take away included. The
  names are in English and the same on the site, in the command line and for AI assistants; the site shows its own, in your language.
  The descriptions of mines, power plants, malls and robot factories have no internal names any more: "30 × electric mining drill".
- The file with a blueprint string is named after the product, and a block sent to the map after what it makes. In the list of a pasted
  book every page has its own name only, without that of the book in front.
- The choice between the base game and *Space Age* is made once: a kind of factory where you have not chosen yet begins with your last
  choice, also on the next visit. Links, built factories and what you have filled in stay as they are.
- The Analysis page says how much electricity a power plant gives, not that nothing comes out.
- The site is published only after all checks of a commit have passed. The checks now compare every Rust core that the site uses
  with its TypeScript reference.
- **Map**: a pasted base is read more exactly. Refineries, splitters with priorities, recyclers, crushers, Kovarex enrichment, sorting
  of scrap on Fulgora and most Gleba factories now read close to their plan; many of them read several times too low or as
  standing still. A drill over iron or copper no longer digs at the speed of scrap.
- The main bus style says that it gives separate workshops first and leads to "Assemble into one factory". Mines, power plants and
  robot factories say under the drawing what to bring and what comes out. Notes that hold for every result are no warnings any more.
- **Command line**: an option that the command does not use is refused, as the MCP server always did.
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
