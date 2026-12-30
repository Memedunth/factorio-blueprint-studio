-- Flight stand: real space platforms fly real routes, asteroids appear
-- at the game's normal rate. Two kinds of cases:
--   * ship — a ship from a blueprint string: built as a player would, takes its schedule from the blueprint, nothing is
--     added later. The exception is hub requests: on a planet that may supply them, the stand delivers them by rocket.
--   * hull — an empty rectangle to check formulas and choose turrets: the case gives the ammunition and speed.
-- The job and the result are described in src/shipStand.ts.

local job = require("job")
local FOUNDATION = "space-platform-foundation"
local STARTER = "space-platform-starter-pack"
local NOT_ASTEROID = { { filter = "type", type = "asteroid", invert = true } }
local SAMPLE = 10
local ROCKET_LIFT = 1e6
--- Fraction of the departure thresholds a ship starts with on a full start.
local FULL_START = 1.02
local runs, by_surface, seen_forces = {}, {}, {}
local open_cases = 0

local function prototype_name(value) return type(value) == "string" and value or value.name end

-- ---------------------------------------------------------------- shared

--- Turret research: the case field and the start of the technology name. Levels follow the game's numbering.
local RESEARCH = {
  { "projectileDamageLevel", "physical-projectile-damage-" }, { "shootingSpeedLevel", "weapon-shooting-speed-" },
  { "rocketDamageLevel", "stronger-explosives-" }, { "railgunDamageLevel", "railgun-damage-" }, { "railgunSpeedLevel", "railgun-shooting-speed-" }
}

--- A separate force for each set of research levels: all cases fly together in one game.
local function force_for(case)
  local name, levels = "ship", {}
  for i, entry in ipairs(RESEARCH) do
    levels[i] = case[entry[1]] or 0
    name = name .. "-" .. levels[i]
  end
  if seen_forces[name] then return game.forces[name] end
  seen_forces[name] = true
  local force = game.create_force(name)
  force.enable_all_technologies()
  force.enable_all_recipes()
  force.unlock_space_platforms()
  for location in pairs(prototypes.space_location) do force.unlock_space_location(location) end
  for i, entry in ipairs(RESEARCH) do
    local prefix, level = entry[2], levels[i]
    for tech_name, tech in pairs(force.technologies) do
      if tech_name:sub(1, #prefix) == prefix then
        local step = tonumber(tech_name:sub(#prefix + 1))
        if step and step <= level then
          if tech.prototype.max_level > 1e6 then tech.level = level + 1 else tech.researched = true end
        end
      end
    end
  end
  return force
end

local function new_platform(case, planet, reach)
  local force = force_for(case)
  local platform = force.create_space_platform { name = case.id, planet = planet, starter_pack = STARTER }
  platform.apply_starter_pack(true)
  platform.paused = true
  local surface = platform.surface
  surface.request_to_generate_chunks({ 0, 0 }, math.ceil(reach / 32) + 1)
  surface.force_generate_chunk_requests()
  return platform, surface, force
end

local function foundation_count(surface) return surface.count_tiles_filtered { name = FOUNDATION } end

local function tile_damage(platform)
  local sum = 0
  for _, tile in pairs(platform.damaged_tiles) do sum = sum + tile.damage end
  return sum
end

local function asteroid_size(name) return name:match("^(%a+)%-") end

--- New asteroids since the last measurement, by size. Chunks are counted too.
local function count_new_asteroids(run, into)
  local current = {}
  for _, asteroid in pairs(run.surface.find_entities_filtered { type = "asteroid" }) do
    local id = script.register_on_object_destroyed(asteroid)
    current[id] = true
    if not run.asteroids[id] then
      local size = asteroid_size(asteroid.name)
      into[size] = (into[size] or 0) + 1
    end
  end
  run.asteroids = current
end

local function close_run(run)
  run.done = true
  open_cases = open_cases - 1
  run.out.endTick = game.tick
  run.asteroids = nil
  by_surface[run.surfaceIndex] = nil
  -- The game removes a platform whose hub died by itself.
  if not run.platform.valid then return end
  run.out.weightKg = run.platform.weight
  run.platform.destroy(0)
end

-- ---------------------------------------------------------------- hull

local function interpolate(points, distance)
  if distance <= points[1].distance then return points[1].probability end
  for i = 2, #points do
    local a, b = points[i - 1], points[i]
    if distance <= b.distance then
      return a.probability + (b.probability - a.probability) * (distance - a.distance) / (b.distance - a.distance)
    end
  end
  return points[#points].probability
end

--- Expected spawns per tick on a route: asteroids and chunks separately.
local function expected_spawns(run)
  local rates = { asteroid = 0, chunk = 0 }
  local distance = run.platform.distance or 0
  local connection = run.connection
  for _, definition in pairs(connection.asteroid_spawn_definitions) do
    local kind = definition.type == "asteroid-chunk" and "chunk" or "asteroid"
    rates[kind] = rates[kind] + interpolate(definition.spawn_points, distance)
  end
  for location, share in pairs { [connection.from.name] = 1 - distance, [connection.to.name] = distance } do
    for _, definition in pairs(prototypes.space_location[location].asteroid_spawn_definitions or {}) do
      local kind = definition.type == "asteroid-chunk" and "chunk" or "asteroid"
      rates[kind] = rates[kind] + definition.probability * share
    end
  end
  local w, h, v = run.case.w + 96, run.case.h + 120, run.platform.speed
  local area = (w + h + w * v * 10) / 1024
  return rates.asteroid * area, rates.chunk * area
end

local function hull_tiles(case)
  local x0, y0 = -math.floor(case.w / 2), -math.floor(case.h / 2)
  return x0, y0
end

local function lay_hull(run)
  local x0, y0 = hull_tiles(run.case)
  local tiles = {}
  for x = x0, x0 + run.case.w - 1 do
    for y = y0, y0 + run.case.h - 1 do tiles[#tiles + 1] = { name = FOUNDATION, position = { x, y } } end
  end
  run.surface.set_tiles(tiles, true)
end

local function start_hull(case)
  local connection = prototypes.space_connection[case.connection]
  local platform, surface, force = new_platform(case, connection.from.name, math.max(case.w, case.h) / 2 + 96)
  local run = { kind = "hull", case = case, platform = platform, surface = surface, force = force, connection = connection,
    asteroids = {}, turrets = {}, thrusters = {},
    out = { id = case.id, spawned = {}, expected = 0, chunks = 0, expectedChunks = 0, hits = 0, tileDamage = 0, entityDamage = 0, magazines = 0,
      km = 0, speedSum = 0, speedTicks = 0, firstHalf = { sum = 0, ticks = 0 }, secondHalf = { sum = 0, ticks = 0 } } }
  lay_hull(run)
  local x0, y0 = hull_tiles(case)
  for _, at in pairs(case.turrets or {}) do
    local turret = surface.create_entity { name = "gun-turret", position = { x0 + at[1] + 1, y0 + at[2] + 1 }, force = force }
    if not turret then error(case.id .. ": turret does not fit") end
    run.turrets[#run.turrets + 1] = turret
  end
  for k = 1, case.thrusters or 0 do
    run.thrusters[k] = surface.create_entity { name = "thruster", position = { x0 + 2 + (k - 1) * 5, y0 + case.h - 2.5 }, force = force }
      or error(case.id .. ": thruster does not fit")
  end
  if case.orbit then
    platform.space_location = connection.to.name
  else
    platform.schedule = { current = 1, records = { { station = connection.to.name }, { station = connection.from.name } } }
    platform.space_connection = connection.name
    platform.distance = 0.01
    platform.paused = false
  end
  return run
end

local function hull_tick(run, tick)
  local case, platform, out = run.case, run.platform, run.out
  local measuring = tick > (case.warmupTicks or 0)
  for _, thruster in pairs(run.thrusters) do
    thruster.set_fluid(1, { name = "thruster-fuel", amount = 1000 * case.fill })
    thruster.set_fluid(2, { name = "thruster-oxidizer", amount = 1000 * case.fill })
  end
  if not case.orbit then
    if case.speed then platform.speed = case.speed / 60 end
    local distance = platform.distance
    if not distance then error(case.id .. ": left the route at tick " .. tick) end
    if case.distances then
      -- The route halves have different speeds: stay in the first one, then in the second.
      platform.distance = case.distances[tick * 2 > case.ticks and 2 or 1]
    elseif distance > 0.985 then
      platform.distance = 0.01
    end
    if measuring then
      out.km = out.km + platform.speed
      out.speedSum, out.speedTicks = out.speedSum + platform.speed * 60, out.speedTicks + 1
      if case.distances and (tick * 2 <= case.ticks and tick * 5 > case.ticks or tick * 10 > case.ticks * 7) then
        local half = tick * 2 > case.ticks and out.secondHalf or out.firstHalf
        half.sum, half.ticks = half.sum + platform.speed * 60, half.ticks + 1
      end
    end
  end
  if case.countSpawns then
    if measuring then
      local asteroids, chunks = expected_spawns(run)
      out.expected, out.expectedChunks = out.expected + asteroids, out.expectedChunks + chunks
    end
    for _, asteroid in pairs(run.surface.find_entities_filtered { type = "asteroid" }) do
      if measuring then
        local size = asteroid_size(asteroid.name)
        out.spawned[size] = (out.spawned[size] or 0) + 1
      end
      asteroid.destroy()
    end
    local chunks = platform.find_asteroid_chunks_filtered {}
    if #chunks > 0 then
      if measuring then out.chunks = out.chunks + #chunks end
      platform.destroy_asteroid_chunks {}
    end
  elseif tick % SAMPLE == 0 then
    count_new_asteroids(run, out.spawned)
    local lost = tile_damage(platform)
    local missing = tick % 60 == 0 and foundation_count(run.surface) < case.w * case.h
    if lost > 0 or missing or run.hit then
      out.hits = out.hits + 1
      out.firstHitTick = out.firstHitTick or tick
      out.tileDamage = out.tileDamage + lost
      run.hit = nil
      for _, tile in pairs(platform.damaged_tiles) do platform.repair_tile(tile.position, tile.damage) end
      if missing then lay_hull(run) end
      for _, turret in pairs(run.turrets) do if turret.valid then turret.health = turret.max_health end end
      if case.stopAfterHits and out.hits >= case.stopAfterHits then return close_run(run) end
    end
    if tick % 60 == 0 then
      for index, turret in pairs(run.turrets) do
        if not turret.valid then return close_run(run) end
        local inventory = turret.get_inventory(defines.inventory.turret_ammo)
        local missing_ammo = 10 - inventory.get_item_count("firearm-magazine")
        if missing_ammo >= 5 then
          inventory.insert { name = "firearm-magazine", count = missing_ammo }
          if run.loaded and run.loaded[index] then out.magazines = out.magazines + missing_ammo end
          run.loaded = run.loaded or {}
          run.loaded[index] = true
        end
      end
    end
  end
  if tick >= case.ticks then close_run(run) end
end

-- ---------------------------------------------------------------- ship: building

local function fulfil_insert_plan(proxy, entity)
  local missing = 0
  for _, plan in pairs(proxy.insert_plan) do
    local name = prototype_name(plan.id.name)
    local quality = plan.id.quality and prototype_name(plan.id.quality) or nil
    for _, position in pairs(plan.items.in_inventory or {}) do
      local inventory = entity.get_inventory(position.inventory)
      local slot = inventory and position.stack < #inventory and inventory[position.stack + 1] or nil
      if not (slot and slot.set_stack { name = name, quality = quality, count = position.count or 1 }) then missing = missing + 1 end
    end
  end
  proxy.destroy()
  return missing
end

local function min_corner(list, position_of)
  local x, y = math.huge, math.huge
  for _, value in pairs(list) do
    local position = position_of(value)
    x, y = math.min(x, position.x), math.min(y, position.y)
  end
  return x, y
end

--- Largest blueprint size, tiles.
local function blueprint_span(stack)
  local min_x, min_y, max_x, max_y = math.huge, math.huge, -math.huge, -math.huge
  for _, list in pairs { stack.get_blueprint_entities() or {}, stack.get_blueprint_tiles() or {} } do
    for _, value in pairs(list) do
      min_x, min_y = math.min(min_x, value.position.x), math.min(min_y, value.position.y)
      max_x, max_y = math.max(max_x, value.position.x), math.max(max_y, value.position.y)
    end
  end
  return math.max(max_x - min_x, max_y - min_y) + 1
end

--- Where to build so that the blueprint's hub matches the platform's hub: the game centers the blueprint itself, so the
--- offset is read from a trial build off to the side.
local function aligned_position(stack, surface, force, hub, trial)
  local planned, hub_plan = {}, nil
  for _, entity in pairs(stack.get_blueprint_entities() or {}) do
    if entity.name == hub.name then hub_plan = entity.position else planned[#planned + 1] = entity end
  end
  if not hub_plan then error("BLUEPRINT_WITHOUT_HUB") end
  stack.build_blueprint { surface = surface, force = force, position = trial, build_mode = defines.build_mode.forced }
  local ghosts = {}
  for _, ghost in pairs(surface.find_entities_filtered { type = "entity-ghost" }) do
    if ghost.ghost_name ~= hub.name then ghosts[#ghosts + 1] = ghost end
  end
  if #ghosts ~= #planned then error("TRIAL_BUILD: " .. #ghosts .. " ghosts of " .. #planned) end
  local gx, gy = min_corner(ghosts, function(ghost) return ghost.position end)
  local px, py = min_corner(planned, function(entity) return entity.position end)
  for _, ghost in pairs(surface.find_entities_filtered { type = { "entity-ghost", "tile-ghost" } }) do ghost.destroy() end
  return { trial[1] + hub.position.x - (hub_plan.x + gx - px), trial[2] + hub.position.y - (hub_plan.y + gy - py) }, #planned
end

local function revive_all(surface, type_name, on_built)
  local left = math.huge
  while true do
    local ghosts = surface.find_entities_filtered { type = type_name }
    if #ghosts == 0 or #ghosts == left then return ghosts end
    left = #ghosts
    for _, ghost in pairs(ghosts) do
      if ghost.valid then
        local _, entity, proxy = ghost.silent_revive { raise_revive = false }
        if on_built and entity then on_built(entity, proxy) end
      end
    end
  end
end

--- Turret ammunition from the case list: the first whose category fits it.
local function ammo_of(run, turret)
  for _, category in pairs(turret.prototype.attack_parameters.ammo_categories or {}) do
    for _, name in ipairs(run.case.ammo) do
      if prototypes.item[name].ammo_category.name == category then return name end
    end
  end
end

local function fill_full_start(run)
  for _, turret in pairs(run.turrets) do
    local name = ammo_of(run, turret)
    if name then turret.insert { name = name, count = 10 } end
  end
  for _, thruster in pairs(run.thrusters) do
    thruster.set_fluid(1, { name = "thruster-fuel", amount = 1000 })
    thruster.set_fluid(2, { name = "thruster-oxidizer", amount = 1000 })
  end
  -- Full stock: every "at least N items" threshold of the schedule is met with a little margin. A quarter above the
  -- threshold, the ammunition of a heavy ship would take the slots it leaves for imports and chunks.
  -- Far station conditions say when to turn back, not what to carry.
  for _, record in pairs(run.platform.schedule and run.platform.schedule.records or {}) do
    for _, wait in pairs(record.station ~= run.case.farStation and record.wait_conditions or {}) do
      local signal = wait.type == "item_count" and wait.condition and wait.condition.first_signal
      if signal and prototypes.item[signal.name] and wait.condition.constant and (wait.condition.comparator or "<"):find("[>≥]") then
        local missing = math.ceil(wait.condition.constant * FULL_START) - run.hub.get_item_count(signal.name)
        if missing > 0 and run.hub.insert { name = signal.name, count = missing } < missing then
          run.out.problems[#run.out.problems + 1] = "hub has no room for the full start of " .. signal.name
        end
      end
    end
  end
end

--- Technologies without which the player could not have the blueprint's buildings. Only the stack inserter matters: it
local function research_unlocks(force, entities)
  local used = {}
  for _, entity in pairs(entities) do used[entity.name] = true end
  for _, tech in pairs(force.technologies) do
    for _, effect in pairs(tech.prototype.effects) do
      if effect.type == "unlock-recipe" and used[effect.recipe] then tech.researched = true break end
    end
  end
end

local function start_ship(case)
  local inventory = game.create_inventory(1)
  local stack = inventory[1]
  local code = stack.import_stack(case.blueprintString)
  if code ~= 0 or not stack.valid_for_read or not stack.is_blueprint then error("IMPORT_FAILED " .. tostring(code)) end
  stack.blueprint_snap_to_grid = nil
  local span = blueprint_span(stack)
  local platform, surface, force = new_platform(case, case.route[1], span * 2 + 96)
  local hub = platform.hub
  research_unlocks(force, stack.get_blueprint_entities() or {})
  local out = { id = case.id, seed = job.seed, problems = {}, legs = {}, stops = {}, died = {}, statuses = {}, spawned = {},
    entityDamage = 0, tileDamage = 0, damageByName = {}, hits = {}, minHubFreeSlots = math.huge, minSatisfaction = 1, satisfactionSum = 0, satisfactionSamples = 0 }
  local run = { kind = "ship", case = case, platform = platform, surface = surface, force = force, hub = hub, out = out,
    asteroids = {}, turrets = {}, thrusters = {}, machines = {}, accumulators = {}, reactors = {}, watched = {}, tileDamageNow = 0, legsDone = 0 }
  local position, planned = aligned_position(stack, surface, force, hub, { 0, math.ceil(span / 2) + 16 })
  stack.build_blueprint { surface = surface, force = force, position = position, build_mode = defines.build_mode.forced }
  local starter_tiles = foundation_count(surface)
  local lost_tiles = revive_all(surface, "tile-ghost")
  local built, missing_plans = 0, 0
  local lost = revive_all(surface, "entity-ghost", function(entity, proxy)
    built = built + 1
    if proxy and proxy.valid then missing_plans = missing_plans + fulfil_insert_plan(proxy, entity) end
  end)
  for _, proxy in pairs(surface.find_entities_filtered { type = "item-request-proxy" }) do
    if proxy.proxy_target then missing_plans = missing_plans + fulfil_insert_plan(proxy, proxy.proxy_target) end
  end
  out.build = { planned = planned, built = built, tiles = foundation_count(surface), starterTiles = starter_tiles,
    plannedTiles = #(stack.get_blueprint_tiles() or {}), lostTiles = #lost_tiles, missingPlans = missing_plans }
  if #lost > 0 then
    local names = {}
    for _, ghost in pairs(lost) do names[#names + 1] = ghost.ghost_name .. "@" .. ghost.position.x .. "," .. ghost.position.y end
    out.problems[#out.problems + 1] = "not built: " .. table.concat(names, " ", 1, math.min(#names, 12))
  end
  -- The game silently removes a ghost that collides with a built entity: compare counts by name.
  local short = {}
  for _, entity in pairs(stack.get_blueprint_entities() or {}) do short[entity.name] = (short[entity.name] or 0) + 1 end
  for name, count in pairs(short) do
    local placed = surface.count_entities_filtered { name = name }
    if placed < count then out.problems[#out.problems + 1] = "built " .. placed .. " of " .. count .. " " .. name end
  end
  inventory.destroy()

  for _, entity in pairs(surface.find_entities_filtered { force = force }) do
    local list = ({ ["ammo-turret"] = run.turrets, thruster = run.thrusters, accumulator = run.accumulators, reactor = run.reactors })[entity.type]
    if list then list[#list + 1] = entity end
    if entity.type == "assembling-machine" or entity.type == "furnace" then run.machines[#run.machines + 1] = entity end
    if entity.status then run.watched[#run.watched + 1] = entity end
  end
  if case.cargoFill and case.cargoFill > 0 then
    hub.insert { name = case.cargoItem, count = case.cargoFill * prototypes.item[case.cargoItem].stack_size }
  end
  for name, count in pairs(case.startItems or {}) do
    if hub.insert { name = name, count = count } < count then out.problems[#out.problems + 1] = "hub has no room for start item " .. name end
  end
  -- The game always builds hub request groups switched off: the player switches them on, as the site advises.
  local sections = hub.get_logistic_sections()
  for _, section in pairs(sections and sections.sections or {}) do
    if section.is_manual and section.filters_count > 0 and not section.active then
      section.active = true
      out.sectionsSwitchedOn = (out.sectionsSwitchedOn or 0) + 1
    end
  end
  if case.start == "full" then fill_full_start(run) end

  local schedule = platform.schedule
  if not schedule or #schedule.records == 0 then
    out.problems[#out.problems + 1] = "the blueprint gave the platform no schedule"
  else
    out.schedule = {}
    for i, record in pairs(schedule.records) do out.schedule[i] = { station = record.station, waits = #(record.wait_conditions or {}) } end
  end
  run.tilesNow = out.build.tiles
  out.tilesAtStart = out.build.tiles
  run.stop = { planet = case.route[1], startTick = 1, blocked = {} }
  platform.paused = false
  return run
end

-- ---------------------------------------------------------------- ship: measurements

local COMPARE = {
  ["<"] = function(a, b) return a < b end, [">"] = function(a, b) return a > b end, ["="] = function(a, b) return a == b end,
  ["≤"] = function(a, b) return a <= b end, ["≥"] = function(a, b) return a >= b end, ["≠"] = function(a, b) return a ~= b end
}

local function hub_magazines(run)
  return run.hub.get_inventory(defines.inventory.hub_main).get_item_count(run.case.magazine)
end

--- How much of each item the case watches is in the hub: ammunition, promethium chunks, imports.
local function hub_stock(run)
  local inventory, stock = run.hub.get_inventory(defines.inventory.hub_main), {}
  for _, name in ipairs(run.case.tracked) do stock[name] = inventory.get_item_count(name) end
  return stock
end

--- Made and used since the start of the flight: the same items by platform statistics.
local function flow_totals(run)
  local flow = run.force.get_item_production_statistics(run.surface)
  local made, spent = {}, {}
  for _, name in ipairs(run.case.tracked) do made[name], spent[name] = flow.get_input_count(name), flow.get_output_count(name) end
  return made, spent
end

local function lower(into, values)
  for name, value in pairs(values) do into[name] = math.min(into[name] or math.huge, value) end
end

local function hottest_reactor(run)
  local hottest
  for _, reactor in pairs(run.reactors) do
    if reactor.valid then hottest = math.max(hottest or 0, reactor.temperature) end
  end
  return hottest
end

local function hub_contents(run)
  local contents = {}
  for _, item in pairs(run.hub.get_inventory(defines.inventory.hub_main).get_contents()) do contents[item.name] = (contents[item.name] or 0) + item.count end
  return contents
end

--- Unmet conditions of the current stop. Conditions the case cannot evaluate are named with a question mark.
local function blocked_conditions(run, tick)
  local schedule = run.platform.schedule
  local record = schedule and schedule.records[schedule.current]
  local blocked = {}
  for _, wait in pairs(record and record.wait_conditions or {}) do
    if wait.type == "time" then
      if tick - run.stop.startTick < (wait.ticks or 0) then blocked[#blocked + 1] = "time " .. wait.ticks end
    elseif wait.type == "item_count" and wait.condition and wait.condition.first_signal then
      local condition = wait.condition
      local other = condition.second_signal and run.hub.get_item_count(condition.second_signal.name) or condition.constant or 0
      local compare = COMPARE[condition.comparator or "<"]
      if compare and not compare(run.hub.get_item_count(condition.first_signal.name), other) then
        blocked[#blocked + 1] = condition.first_signal.name .. " " .. condition.comparator .. " " .. other
      end
    else
      blocked[#blocked + 1] = wait.type .. " ?"
    end
  end
  return blocked
end

local function thruster_fluids(run)
  local fuel, oxidizer = math.huge, math.huge
  for _, thruster in pairs(run.thrusters) do
    if thruster.valid then
      fuel = math.min(fuel, (thruster.get_fluid(1) or { amount = 0 }).amount)
      oxidizer = math.min(oxidizer, (thruster.get_fluid(2) or { amount = 0 }).amount)
    end
  end
  return fuel, oxidizer
end

--- Least ammunition in one turret: over all of them and by turret name.
local function turret_ammo(run)
  local least, by_name = math.huge, {}
  for _, turret in pairs(run.turrets) do
    if turret.valid then
      local count = turret.get_inventory(defines.inventory.turret_ammo).get_item_count()
      least = math.min(least, count)
      by_name[turret.name] = math.min(by_name[turret.name] or math.huge, count)
    end
  end
  return least, by_name
end

local function finite(value) return value ~= math.huge and value or nil end

-- ---------------------------------------------------------------- ship: rockets from the planet

--- Hub requests this planet can fill: item, how much is missing, smallest and full rocket.
local function open_requests(run, planet)
  local requests = {}
  local sections = run.hub.get_logistic_sections()
  for _, section in pairs(sections and sections.sections or {}) do
    -- The stand skips a group the game manages itself (construction materials, repair packs): the ship never asked for it.
    for _, filter in pairs(section.is_manual and section.active and section.filters or {}) do
      local name = filter.value and filter.value.name
      local from = filter.import_from and prototype_name(filter.import_from)
      local item = name and prototypes.item[name]
      if item and (from == nil or from == planet) and (filter.min or 0) > 0 then
        local load = math.max(1, math.floor(ROCKET_LIFT / item.weight))
        local missing = math.ceil(filter.min * section.multiplier) - run.hub.get_item_count(name)
        requests[#requests + 1] = { name = name, missing = missing, load = load, least = math.max(1, filter.minimum_delivery_count or load) }
      end
    end
  end
  return requests
end

--- One rocket each time `rocketTicks` has passed. It flies only when its minimum payload is missing; without a separate
--- setting in the request that is a full rocket.
local function deliver(run, tick)
  local stop = run.stop
  if tick - (stop.rocketTick or stop.startTick) < run.case.rocketTicks then return end
  for _, request in ipairs(open_requests(run, stop.planet)) do
    if request.missing >= request.least then
      local landed = run.hub.insert { name = request.name, count = math.min(request.missing, request.load) }
      if landed == 0 then
        stop.rejected = stop.rejected or {}
        stop.rejected[request.name] = request.missing
      else
        stop.rocketTick, stop.rockets = tick, (stop.rockets or 0) + 1
        stop.delivered = stop.delivered or {}
        stop.delivered[request.name] = (stop.delivered[request.name] or 0) + landed
        return
      end
    end
  end
end

--- Down to how many items a schedule condition unloads: `= 0`, `< n`, `≤ n`.
local UNLOAD_TO = {
  ["="] = function(count) return count == 0 and 0 or nil end, ["<"] = function(count) return math.max(0, count - 1) end, ["≤"] = function(count) return count end
}

--- Cargo the schedule expects to get rid of is taken by the planet's cargo landing pad.
local function unload(run)
  local stop = run.stop
  local schedule = run.platform.schedule
  local record = schedule and schedule.records[schedule.current]
  if not record or record.station ~= stop.planet then return end
  for _, wait in pairs(record.wait_conditions or {}) do
    local condition = wait.type == "item_count" and wait.condition
    local to = condition and not condition.second_signal and UNLOAD_TO[condition.comparator or "<"]
    local left = to and to(condition.constant or 0)
    if left then
      local name = condition.first_signal.name
      local count = run.hub.get_item_count(name) - left
      if count > 0 then
        stop.unloaded = stop.unloaded or {}
        stop.unloaded[name] = (stop.unloaded[name] or 0) + run.hub.remove_item { name = name, count = count }
      end
    end
  end
end

--- What the planet did not deliver because less than the smallest rocket was missing.
local function note_unserved(run)
  for _, request in ipairs(open_requests(run, run.stop.planet)) do
    if request.missing > 0 then
      run.stop.unserved = run.stop.unserved or {}
      run.stop.unserved[request.name] = request.missing
    end
  end
end

-- ---------------------------------------------------------------- ship: trips

local function current_record(run) return run.platform.get_schedule().current end

local function open_leg(run, tick, from)
  local fuel, oxidizer = thruster_fluids(run)
  local least, by_turret = turret_ammo(run)
  local made, spent = flow_totals(run)
  local stock = hub_stock(run)
  local lowest = {}
  lower(lowest, stock)
  run.leg = { from = from, startTick = tick, magazinesAtDeparture = hub_magazines(run), fuelAtDeparture = finite(fuel), oxidizerAtDeparture = finite(oxidizer),
    minFuel = fuel, minOxidizer = oxidizer, minTurretAmmo = least, turretAmmo = by_turret, speeds = {}, halves = {}, connections = {}, spawned = {},
    stockAtDeparture = stock, lowestStock = lowest, minReactor = hottest_reactor(run) }
  run.legFlow = { made = made, spent = spent }
  run.record = run.case.farStation and current_record(run)
end

local function begin_leg(run, tick)
  run.stop.ticks = tick - run.stop.startTick
  run.stop.magazines = hub_magazines(run)
  note_unserved(run)
  run.out.stops[#run.out.stops + 1] = run.stop
  open_leg(run, tick, run.stop.planet)
  run.stop, run.connection = nil, nil
end

local function close_leg(run, tick, to)
  local leg = run.leg
  leg.to, leg.ticks = to, tick - leg.startTick
  leg.made, leg.spent = {}, {}
  if run.hub.valid then
    leg.magazinesAtArrival = hub_magazines(run)
    leg.stockAtArrival = hub_stock(run)
    local made, spent = flow_totals(run)
    for _, name in ipairs(run.case.tracked) do
      leg.made[name], leg.spent[name] = made[name] - run.legFlow.made[name], spent[name] - run.legFlow.spent[name]
    end
  end
  leg.minFuel, leg.minOxidizer, leg.minTurretAmmo = finite(leg.minFuel), finite(leg.minOxidizer), finite(leg.minTurretAmmo)
  run.out.legs[#run.out.legs + 1] = leg
  run.leg = nil
end

--- Where the ship is: fraction of the connection, direction and, beyond the system edge, the greatest distance from it.
local function track_position(run)
  local platform, leg, case = run.platform, run.leg, run.case
  local connection, share = platform.space_connection, platform.distance
  if not connection or not share then
    leg.halves[#leg.halves + 1] = 0
    return
  end
  if leg.connections[#leg.connections] ~= connection.name then leg.connections[#leg.connections + 1] = connection.name end
  if run.connection ~= connection.name then run.connection, run.share = connection.name, nil end
  -- On a new connection the ship always starts from the end.
  local rising
  if run.share then rising = share > run.share else rising = share < 0.5 end
  run.share = share
  -- There are no planets past Aquilo: the game subtracts 10 km/s all the way there and adds it back (measured, 2.1.28).
  local outward = connection.to.type ~= "planet"
  leg.halves[#leg.halves + 1] = (outward and not rising or not outward and rising == (share >= 0.5)) and 1 or -1
  if case.farStation and (connection.to.name == case.farStation or connection.from.name == case.farStation) then
    local past = (connection.to.name == case.farStation and share or 1 - share) * connection.length
    leg.farKm = math.max(leg.farKm or 0, past)
  end
end

--- Turned back in flight: the schedule moved on and the ship never reached the station.
local function turned_back(run)
  return run.case.farStation and run.record and current_record(run) ~= run.record
end

--- Ammunition and stocks at the moment of the first loss.
local function note_loss(run, tick)
  if run.out.atLoss then return end
  local _, by_turret = turret_ammo(run)
  run.out.atLoss = { tick = tick, stock = hub_stock(run), turretAmmo = by_turret }
end

local function finish_ship(run, tick, reason)
  local out = run.out
  if run.leg then close_leg(run, tick, nil) end
  if run.stop then
    run.stop.ticks = tick - run.stop.startTick
    if run.hub.valid then note_unserved(run) end
    out.stops[#out.stops + 1] = run.stop
  end
  out.finished = reason == nil
  out.reason = reason
  out.minHubFreeSlots = finite(out.minHubFreeSlots)
  if run.hub.valid then out.hub = hub_contents(run) end
  local snapshot, recipes = {}, {}
  for _, entity in pairs(run.watched) do
    if entity.valid then
      local key = entity.name
      if entity.type == "assembling-machine" then
        local recipe = entity.get_recipe()
        key = key .. ":" .. (recipe and recipe.name or "-")
      end
      snapshot[key] = snapshot[key] or {}
      local status = run.statusNames[entity.status] or "none"
      snapshot[key][status] = (snapshot[key][status] or 0) + 1
    end
  end
  for _, machine in pairs(run.machines) do
    if machine.valid then
      local recipe = machine.type == "assembling-machine" and machine.get_recipe() or machine.previous_recipe
      local name = recipe and prototype_name(recipe.name) or machine.name
      recipes[name] = (recipes[name] or 0) + machine.products_finished
    end
  end
  out.lastStatuses, out.crafts = snapshot, recipes
  if run.surface.valid then
    local flow = run.force.get_item_production_statistics(run.surface)
    out.produced, out.consumed = flow.input_counts, flow.output_counts
    out.tilesAtEnd = foundation_count(run.surface)
  end
  close_run(run)
end

local function sample_statuses(run)
  for _, entity in pairs(run.watched) do
    if entity.valid then
      local status = run.statusNames[entity.status] or "none"
      local counts = run.out.statuses[entity.name] or {}
      run.out.statuses[entity.name] = counts
      counts[status] = (counts[status] or 0) + 1
    end
  end
end

local function sample_power(run)
  local least, sum, count = 1, 0, 0
  for _, machine in pairs(run.machines) do
    if machine.valid and machine.electric_buffer_size and machine.electric_buffer_size > 0 then
      local share = machine.energy / machine.electric_buffer_size
      least, sum, count = math.min(least, share), sum + share, count + 1
    end
  end
  if count > 0 then
    local out = run.out
    out.minSatisfaction = math.min(out.minSatisfaction, sum / count)
    out.satisfactionSum, out.satisfactionSamples = out.satisfactionSum + sum / count, out.satisfactionSamples + 1
  end
  local charge, capacity = 0, 0
  for _, accumulator in pairs(run.accumulators) do
    if accumulator.valid then charge, capacity = charge + accumulator.energy, capacity + accumulator.electric_buffer_size end
  end
  if capacity > 0 then run.out.minAccumulator = math.min(run.out.minAccumulator or 1, charge / capacity) end
end

local function ship_tick(run, tick)
  local platform, out, case = run.platform, run.out, run.case
  if not run.hub.valid then return finish_ship(run, tick, "the hub was destroyed") end
  local location = platform.space_location
  if run.stop and not location then begin_leg(run, tick)
  elseif run.leg and not location and turned_back(run) then
    close_leg(run, tick, case.farStation)
    run.legsDone = run.legsDone + 1
    open_leg(run, tick, case.farStation)
  elseif run.leg and location then
    close_leg(run, tick, location.name)
    run.legsDone = run.legsDone + 1
    run.stop = { planet = location.name, startTick = tick, blocked = {} }
    if run.legsDone >= case.roundTrips * #case.route then return finish_ship(run, tick) end
  end
  if tick % SAMPLE ~= 0 then return end

  if case.calm then
    for _, asteroid in pairs(run.surface.find_entities_filtered { type = "asteroid" }) do asteroid.destroy() end
    for _, thruster in pairs(run.thrusters) do
      thruster.set_fluid(1, { name = "thruster-fuel", amount = 1000 })
      thruster.set_fluid(2, { name = "thruster-oxidizer", amount = 1000 })
    end
  end
  count_new_asteroids(run, run.leg and run.leg.spawned or out.spawned)
  local damage = tile_damage(platform)
  if damage > run.tileDamageNow then out.tileDamage = out.tileDamage + damage - run.tileDamageNow end
  run.tileDamageNow = damage
  local tiles = foundation_count(run.surface)
  if tiles < run.tilesNow then
    out.tilesLost = (out.tilesLost or 0) + run.tilesNow - tiles
    out.firstTileLost = out.firstTileLost or { tick = tick, leg = run.legsDone + 1, distance = platform.distance, planet = location and location.name }
  end
  run.tilesNow = tiles
  if out.tilesLost or #out.died > 0 then note_loss(run, tick) end

  if run.leg then
    if tick % 60 == 0 then
      local leg = run.leg
      leg.speeds[#leg.speeds + 1] = math.floor(platform.speed * 6000 + 0.5) / 100
      local fuel, oxidizer = thruster_fluids(run)
      leg.minFuel, leg.minOxidizer = math.min(leg.minFuel, fuel), math.min(leg.minOxidizer, oxidizer)
      local least, by_turret = turret_ammo(run)
      leg.minTurretAmmo = math.min(leg.minTurretAmmo, least)
      lower(leg.turretAmmo, by_turret)
      lower(leg.lowestStock, hub_stock(run))
      if leg.minReactor then leg.minReactor = math.min(leg.minReactor, hottest_reactor(run) or 0) end
      track_position(run)
    end
  elseif tick % 60 == 0 then
    unload(run)
    deliver(run, tick)
    for _, name in pairs(blocked_conditions(run, tick)) do run.stop.blocked[name] = (run.stop.blocked[name] or 0) + 1 end
  end
  if tick % 60 == 0 then
    out.minHubFreeSlots = math.min(out.minHubFreeSlots, run.hub.get_inventory(defines.inventory.hub_main).count_empty_stacks())
    sample_power(run)
  end
  if tick % 300 == 0 then sample_statuses(run) end

  if #out.problems > 0 and not case.keepGoing then return finish_ship(run, tick, "bad blueprint") end
  if (out.tilesLost or #out.died > 0) and not case.keepGoing then
    run.lostTick = run.lostTick or tick
    if tick - run.lostTick >= 600 then return finish_ship(run, tick, "the hull was damaged") end
  end
  if run.stop and tick - run.stop.startTick > case.departLimitTicks then return finish_ship(run, tick, "no departure from " .. run.stop.planet) end
  if run.leg and tick - run.leg.startTick > case.legLimitTicks[run.legsDone % #case.route + 1] then return finish_ship(run, tick, "the leg takes too long") end
  if tick >= job.maxTicks then return finish_ship(run, tick, "out of ticks") end
end

-- ---------------------------------------------------------------- loop

local function write_result(result)
  result.gameVersion = script.active_mods.base
  result.asteroidRate = game.map_settings.asteroids.spawning_rate
  helpers.write_file(job.outputFile, helpers.table_to_json(result))
  script.finish_test(true)
end

local function guarded(action)
  local ok, message = xpcall(action, debug.traceback)
  if not ok then
    script.on_event(defines.events.on_tick, nil)
    write_result { fatal = message, cases = {} }
  end
end

script.on_init(function()
  guarded(function()
    -- Scripts and the game share the random generator: a shift gives different asteroid spawns for the same ships.
    local drawn = 0
    for _ = 1, job.seed or 0 do drawn = drawn + math.random() end
    for _, case in ipairs(job.cases) do
      local run
      if case.blueprintString then
        -- A bad blueprint must not stop the other ships.
        local ok, value = pcall(start_ship, case)
        run = ok and value or { done = true, out = { id = case.id, problems = { tostring(value) }, finished = false, reason = "bad blueprint", legs = {}, stops = {}, died = {} } }
      else
        run = start_hull(case)
      end
      runs[#runs + 1] = run
      if not run.done then
        open_cases = open_cases + 1
        run.surfaceIndex = run.surface.index
        by_surface[run.surfaceIndex] = run
        run.statusNames = {}
        for name, value in pairs(defines.entity_status) do run.statusNames[value] = name end
      end
    end
  end)
end)

script.on_event(defines.events.on_entity_damaged, function(event)
  local run = by_surface[event.entity.surface_index]
  if not run then return end
  run.hit = true
  run.out.entityDamage = run.out.entityDamage + event.final_damage_amount
  if run.out.damageByName then
    local name = event.entity.name
    run.out.damageByName[name] = (run.out.damageByName[name] or 0) + event.final_damage_amount
    if #run.out.hits < 50 then
      local hub, position = run.hub.valid and run.hub.position or { x = 0, y = 0 }, event.entity.position
      run.out.hits[#run.out.hits + 1] = { name = name, x = position.x - hub.x, y = position.y - hub.y, tick = event.tick,
        cause = event.cause and event.cause.name, planet = run.platform.space_location and run.platform.space_location.name, distance = run.platform.distance }
    end
  end
end, NOT_ASTEROID)

script.on_event(defines.events.on_entity_died, function(event)
  local entity = event.entity
  local run = by_surface[entity.surface_index]
  if not run or not run.out.died or #run.out.died >= 50 then return end
  run.out.died[#run.out.died + 1] = { name = entity.name, x = entity.position.x, y = entity.position.y, tick = event.tick,
    cause = event.cause and event.cause.name, leg = run.legsDone + 1, distance = run.platform.distance,
    planet = run.platform.space_location and run.platform.space_location.name }
end, NOT_ASTEROID)

script.on_event(defines.events.on_tick, function(event)
  guarded(function()
    for _, run in ipairs(runs) do
      if not run.done then
        if run.kind == "ship" then ship_tick(run, event.tick) else hull_tick(run, event.tick) end
      end
    end
    if open_cases == 0 then
      script.on_event(defines.events.on_tick, nil)
      local out = {}
      for i, run in ipairs(runs) do out[i] = run.out end
      write_result { cases = out }
    end
  end)
end)
