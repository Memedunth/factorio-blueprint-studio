-- Shared part of the in-game test stands: how to place a blueprint the way a player does and connect it
-- to power. The stand puts this file beside every scenario's `control.lua` (`src/factorio.ts`), so it is loaded with
-- `require("stand")`. Only what is common to all; what to measure is up to the scenario.

local stand = {}

stand.OUTWARD = { N = { 0, -1 }, E = { 1, 0 }, S = { 0, 1 }, W = { -1, 0 } }
stand.OPPOSITE = { N = "S", E = "W", S = "N", W = "E" }
stand.DIRECTION = {
  N = defines.direction.north, E = defines.direction.east,
  S = defines.direction.south, W = defines.direction.west
}
-- Step to the neighbouring tile by the blueprint entity's direction (defines.direction 2.0: 0, 4, 8, 12).
stand.DIRECTION_STEP = {
  [defines.direction.north] = { 0, -1 }, [defines.direction.east] = { 1, 0 },
  [defines.direction.south] = { 0, 1 }, [defines.direction.west] = { -1, 0 }
}
-- The pole with electric-energy-interface stands farther than the wire reach of any pole in the game.
local FEEDER_DISTANCE = 48
local CHUNK_MARGIN = 96
-- How many water tiles to lay behind a pump in its direction (the game requires two).
local SHORE_DEPTH = 3
local RAIL_TYPES = { ["straight-rail"] = true, ["half-diagonal-rail"] = true, ["curved-rail-a"] = true, ["curved-rail-b"] = true, ["rail-ramp"] = true, ["elevated-straight-rail"] = true }

function stand.fastest_loader()
  local best, best_speed
  for name, prototype in pairs(prototypes.get_entity_filtered { { filter = "type", type = "loader" } }) do
    local speed = prototype.belt_speed
    -- At equal speed take the smaller name, so the choice does not depend on iteration order.
    if not best or speed > best_speed or (speed == best_speed and name < best) then
      best, best_speed = name, speed
    end
  end
  return best, best_speed
end

--- Build position and chunk bounds for a blueprint: with absolute snapping the game places
--- the blueprint not centered around (0, 0) but in [rel + min, rel + max] on the snap grid.
function stand.placement_bounds(spec, stack)
  local build_pos = { 0, 0 }
  local min_x, max_x = -spec.width / 2, spec.width / 2
  local min_y, max_y = -spec.height / 2, spec.height / 2
  if stack.blueprint_snap_to_grid and stack.blueprint_absolute_snapping then
    local rel = stack.blueprint_position_relative_to_grid or { x = 0, y = 0 }
    build_pos = { rel.x, rel.y }
    local bp_entities = stack.get_blueprint_entities()
    if bp_entities and #bp_entities > 0 then
      local bmin_x, bmax_x, bmin_y, bmax_y = math.huge, -math.huge, math.huge, -math.huge
      for _, e in pairs(bp_entities) do
        local p = e.position
        if p.x < bmin_x then bmin_x = p.x end
        if p.x > bmax_x then bmax_x = p.x end
        if p.y < bmin_y then bmin_y = p.y end
        if p.y > bmax_y then bmax_y = p.y end
      end
      min_x, max_x = rel.x + bmin_x, rel.x + bmax_x
      min_y, max_y = rel.y + bmin_y, rel.y + bmax_y
    else
      min_x, max_x = rel.x + spec.minTx, rel.x + spec.minTx + spec.width
      min_y, max_y = rel.y + spec.minTy, rel.y + spec.minTy + spec.height
    end
  end
  local center = { (min_x + max_x) / 2, (min_y + max_y) / 2 }
  local reach = math.max(max_x - min_x, max_y - min_y) / 2 + CHUNK_MARGIN
  return build_pos, center, math.ceil(reach / 32) + 1
end

--- Puts resource under drills before building: without it the game places not even a drill ghost. Where the game
--- centers the blueprint is read from a trial build of the other entities. Ore (1×1) covers each drill's whole mining
--- area, a fluid deposit lies exactly under its pumpjack.
--- Returns the infinite deposits: the stand keeps their amount constant, as blueprints ignore depletion.
function stand.place_resources(placed, stack, surface, build)
  local wells = {}
  local resource = prototypes.entity[placed.name]
  local plan_x, plan_y, world_x, world_y = math.huge, math.huge, math.huge, math.huge
  local drills = {}
  for _, entity in pairs(stack.get_blueprint_entities()) do
    if prototypes.entity[entity.name].type == "mining-drill" then
      drills[#drills + 1] = entity
    else
      plan_x, plan_y = math.min(plan_x, entity.position.x), math.min(plan_y, entity.position.y)
    end
  end
  for _, ghost in pairs(build()) do
    world_x, world_y = math.min(world_x, ghost.position.x), math.min(world_y, ghost.position.y)
    ghost.destroy()
  end
  for _, drill in pairs(drills) do
    local center = { x = drill.position.x + world_x - plan_x, y = drill.position.y + world_y - plan_y }
    if resource.infinite_resource then
      wells[#wells + 1] = surface.create_entity { name = resource.name, position = center, amount = placed.amount }
    else
      local radius = prototypes.entity[drill.name].get_mining_drill_radius()
      for x = math.floor(center.x - radius), math.ceil(center.x + radius) - 1 do
        for y = math.floor(center.y - radius), math.ceil(center.y + radius) - 1 do
          local position = { x + 0.5, y + 0.5 }
          if surface.count_entities_filtered { type = "resource", position = position } == 0 then
            surface.create_entity { name = resource.name, position = position, amount = placed.amount }
          end
        end
      end
    end
  end
  return wells
end

--- Lays water behind every offshore pump before building: without water the game does not place it. The pump faces the
--- water (reference `tests/fixtures/energy`: a pump with direction west takes water from the west). The blueprint offset
--- comes from a trial build of the other entities, as for ore.
function stand.place_water(stack, surface, build)
  local plan_x, plan_y, world_x, world_y = math.huge, math.huge, math.huge, math.huge
  local pumps = {}
  for _, entity in pairs(stack.get_blueprint_entities()) do
    if prototypes.entity[entity.name].type == "offshore-pump" then
      pumps[#pumps + 1] = entity
    else
      plan_x, plan_y = math.min(plan_x, entity.position.x), math.min(plan_y, entity.position.y)
    end
  end
  if #pumps == 0 then return end
  for _, ghost in pairs(build()) do
    if prototypes.entity[ghost.ghost_name].type ~= "offshore-pump" then
      world_x, world_y = math.min(world_x, ghost.position.x), math.min(world_y, ghost.position.y)
    end
    ghost.destroy()
  end
  local tiles = {}
  for _, pump in pairs(pumps) do
    local step = stand.DIRECTION_STEP[pump.direction or defines.direction.north]
    local cx, cy = pump.position.x + world_x - plan_x, pump.position.y + world_y - plan_y
    for depth = 1, SHORE_DEPTH do
      for across = -1, 1 do
        tiles[#tiles + 1] = {
          name = "water",
          position = { math.floor(cx + step[1] * depth - step[2] * across), math.floor(cy + step[2] * depth + step[1] * across) }
        }
      end
    end
  end
  surface.set_tiles(tiles, true)
end

--- Revive order: signals and train stops need rails, the rest does not care.
local function revive_order(name)
  local type = prototypes.entity[name].type
  -- A bridge rests on ramps on both sides, so they go first.
  if type == "rail-ramp" then return -1 end
  if RAIL_TYPES[type] then return 0 end
  if type == "train-stop" or type == "rail-signal" or type == "rail-chain-signal" then return 1 end
  return 2
end

--- Places a blueprint and revives the ghosts at once. `options`: `surface`, `force`, `position`, `mode` (default normal),
--- `resource` ({ name, amount } under drills), `water` (behind pumps), `on_proxy` — what to do with a module request.
--- Returns built entities, ghost count, list of failures { name, x, y } and infinite deposits.
function stand.build(stack, options)
  local mode = options.mode or defines.build_mode.normal
  local function ghosts_of(build_mode)
    return stack.build_blueprint {
      surface = options.surface, force = options.force, position = options.position,
      build_mode = build_mode, skip_fog_of_war = false
    }
  end
  -- Trial build: in normal mode the game places nothing if even one entity (a pump without water) cannot be placed.
  local function trial() return ghosts_of(defines.build_mode.forced) end
  if options.water then stand.place_water(stack, options.surface, trial) end
  local wells = options.resource and stand.place_resources(options.resource, stack, options.surface, trial) or {}
  local ghosts, tiles, queue, entities, failed = 0, 0, {}, {}, {}
  for index, ghost in ipairs(ghosts_of(mode)) do
    if ghost.type == "tile-ghost" then
      -- Flooring comes first and is not counted as entities (`tests/fixtures/paved-track.json`).
      local name, position = ghost.ghost_name, ghost.position
      if ghost.silent_revive { raise_revive = false } then tiles = tiles + 1 else failed[#failed + 1] = { name = name, x = position.x, y = position.y } end
    else
      ghosts = ghosts + 1
      queue[ghosts] = { ghost = ghost, index = index, order = revive_order(ghost.ghost_name) }
    end
  end
  table.sort(queue, function(a, b)
    if a.order ~= b.order then return a.order < b.order end
    return a.index < b.index
  end)
  for _, item in ipairs(queue) do
    local ghost = item.ghost
    if ghost.valid then
      local name, position = ghost.ghost_name, ghost.position
      local _, entity, proxy = ghost.silent_revive { raise_revive = false }
      if entity then
        entities[#entities + 1] = entity
        if proxy and options.on_proxy then options.on_proxy(proxy, entity) end
      elseif name == "elevated-straight-rail" and (item.tries or 0) < 8 then
        -- A bridge grows from the ramps to the middle: an unsupported rail waits for its neighbour, as with robots.
        item.tries = (item.tries or 0) + 1
        queue[#queue + 1] = item
      else
        failed[#failed + 1] = { name = name, x = position.x, y = position.y }
      end
    end
  end
  return entities, ghosts, failed, wells, tiles
end

--- Offset between blueprint tiles (tx, ty) and the world: the game chooses how to center the blueprint.
--- If all entities came alive, compare the minima of their centers with those in the blueprint — independent of
--- `bounding_box` (e.g. `offshore-pump` has a `collision_box` 1.2 tiles wide that sticks out of 1×1).
function stand.world_offset(spec, stack, entities)
  local bp_entities = stack.get_blueprint_entities()
  if bp_entities and #bp_entities == #entities and #entities > 0 then
    local plan_x, plan_y, world_x, world_y = math.huge, math.huge, math.huge, math.huge
    for _, entity in pairs(bp_entities) do
      plan_x, plan_y = math.min(plan_x, entity.position.x), math.min(plan_y, entity.position.y)
    end
    for _, entity in pairs(entities) do
      world_x, world_y = math.min(world_x, entity.position.x), math.min(world_y, entity.position.y)
    end
    return math.floor(world_x - plan_x + 0.5), math.floor(world_y - plan_y + 0.5)
  end
  local min_x, min_y = math.huge, math.huge
  for _, entity in pairs(entities) do
    if entity.type ~= "offshore-pump" then
      local corner = entity.bounding_box.left_top
      min_x = math.min(min_x, math.floor(corner.x))
      min_y = math.min(min_y, math.floor(corner.y))
    end
  end
  if min_x == math.huge then
    for _, entity in pairs(entities) do
      local corner = entity.bounding_box.left_top
      min_x = math.min(min_x, math.floor(corner.x))
      min_y = math.min(min_y, math.floor(corner.y))
    end
  end
  return min_x - (spec.minTx or 0), min_y - (spec.minTy or 0)
end

--- Electric networks among the built entities: from each, the pole with the fewest copper wires (< 5), to stay within
--- the limit of 5 wires in Factorio 2.0.
function stand.networks(entities)
  local networks, wires, count = {}, {}, 0
  for _, entity in pairs(entities) do
    local id = entity.type == "electric-pole" and entity.electric_network_id
    if id then
      local degree = entity.get_wire_connector(defines.wire_connector_id.pole_copper, true).connection_count
      if not networks[id] then count = count + 1 end
      if not networks[id] or degree < wires[id] then networks[id], wires[id] = entity, degree end
    end
  end
  return networks, count
end

--- Places an electric-energy-interface with a pole off to the side and connects it to every network in `networks`.
--- Returns the source, the pole and an error code.
function stand.connect_feeder(surface, force, networks, origin_x, origin_y)
  local x, y = origin_x - FEEDER_DISTANCE, origin_y
  local source = surface.create_entity { name = "electric-energy-interface", position = { x + 1, y + 1 }, force = force }
  local feeder = surface.create_entity {
    name = "medium-electric-pole", position = { x + 2.5, y + 0.5 }, force = force, auto_connect = false
  }
  if not (source and feeder) then return nil, nil, "POWER_FEEDER_NOT_PLACED" end
  local connector, failure = feeder.get_wire_connector(defines.wire_connector_id.pole_copper, true), nil
  for _, pole in pairs(networks) do
    local target = pole.get_wire_connector(defines.wire_connector_id.pole_copper, true)
    if not connector.connect_to(target, false, defines.wire_origin.script) then failure = "POWER_FEEDER_NOT_WIRED" end
  end
  return source, feeder, failure
end

--- A new surface of lab tiles for a blueprint.
function stand.create_surface(name, center, radius)
  local surface = game.create_surface(name)
  surface.generate_with_lab_tiles = true
  surface.always_day = true
  surface.request_to_generate_chunks(center, radius)
  surface.force_generate_chunk_requests()
  return surface
end

--- The whole path of one blueprint: string -> own surface -> built. `options` as in `stand.build`; without `position`
--- `placement_bounds` picks the place, and `before(surface)` prepares the map before building.
function stand.import(name, spec, options)
  options = options or {}
  local inventory = game.create_inventory(1)
  local stack = inventory[1]
  local code = stack.import_stack(spec.exportString)
  if code ~= 0 or not stack.valid_for_read then
    inventory.destroy()
    error("IMPORT_FAILED: " .. name .. ": import_stack returned " .. tostring(code))
  end
  local position, center, radius = stand.placement_bounds(spec, stack)
  options.surface, options.position = stand.create_surface(name, center, radius), options.position or position
  if options.before then options.before(options.surface) end
  options.force = options.force or game.forces.player
  local planned = stack.get_blueprint_entity_count()
  local entities, ghosts, failed, wells = stand.build(stack, options)
  local off_x, off_y = stand.world_offset(spec, stack, entities)
  inventory.destroy()
  local networks, count = stand.networks(entities)
  return { surface = options.surface, entities = entities, wells = wells, dx = off_x, dy = off_y, networks = networks, failed = failed,
    report = { id = name, expected = spec.expectedCount, planned = planned, ghosts = ghosts, placed = #entities, networks = count } }
end

--- Puts a train at a stop: a locomotive and `count` wagons, already fuelled. The track is left of the stop, the
--- locomotive's center three tiles before the stop's center, each next one `pitch` farther.
function stand.spawn_train(surface, force, stop, wagon_name, count, pitch, fuel)
  local angle = stop.direction / 16
  local fx, fy = math.floor(math.sin(angle * 2 * math.pi) + 0.5), -math.floor(math.cos(angle * 2 * math.pi) + 0.5)
  local tx, ty = stop.position.x + 2 * fy, stop.position.y - 2 * fx
  local function stock(name, back)
    return assert(surface.create_entity({ name = name, force = force, orientation = angle,
      position = { tx - back * fx, ty - back * fy } }), "no " .. name)
  end
  local loco = stock("locomotive", 3)
  local wagons = {}
  for i = 1, count do wagons[i] = stock(wagon_name, 3 + i * pitch) end
  assert(#loco.train.carriages == count + 1, "the train did not couple")
  loco.get_fuel_inventory().insert({ name = fuel, count = 150 })
  return loco.train, wagons
end

--- Runs the scenario every tick; any Lua error becomes the `fatal` field of the result file.
function stand.run(output_file, step)
  script.on_event(defines.events.on_tick, function(event)
    local ok, message = xpcall(step, debug.traceback, event)
    if ok then return end
    script.on_event(defines.events.on_tick, nil)
    helpers.write_file(output_file, helpers.table_to_json({ fatal = message }), false)
    script.finish_test(false)
  end)
end

--- Writes the result and ends the test.
function stand.finish(output_file, result)
  result.factorioVersion = script.active_mods.base
  helpers.write_file(output_file, helpers.table_to_json(result), false)
  script.on_event(defines.events.on_tick, nil)
  script.finish_test(true)
end

return stand
