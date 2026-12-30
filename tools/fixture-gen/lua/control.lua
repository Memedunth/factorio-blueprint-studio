-- Generator of Factorio 2.0 reference blueprints (tools/fixture-gen).
--
-- The script runs headless (--test-scenario) with an isolated data folder and on the first tick:
--   1. creates a separate surface with lab tiles for each set (water and resources where needed);
--   2. places entities with LuaSurface.create_entity, configures chests, a train stop and a train schedule;
--   3. makes a blueprint the game's regular way (LuaItemCommon.create_blueprint) and exports the string (export_stack);
--   4. writes to script-output a JSON with the game's truth about each entity: name, type, position, direction,
--      orientation, size in tiles with direction (LuaEntity.tile_width/tile_height) and collision box.
-- Lua API names are checked against doc-html/runtime-api.json of the 2.1.25 game.

local job = require("job")

local result = { factorioVersion = script.active_mods.base, sets = {}, errors = {} }

local function err(set, message)
  result.errors[#result.errors + 1] = set .. ": " .. message
end

local function new_surface(name)
  local surface = game.create_surface(name)
  surface.generate_with_lab_tiles = true
  surface.always_day = true
  surface.request_to_generate_chunks({ 0, 0 }, 6)
  surface.force_generate_chunk_requests()
  return surface
end

--- Entity center from the top-left tile: the size is taken from the game prototype and swapped for E/W.
local function center(name, tx, ty, direction)
  local proto = prototypes.entity[name]
  local w, h = proto.tile_width, proto.tile_height
  if direction == defines.direction.east or direction == defines.direction.west then w, h = h, w end
  return { x = tx + w / 2, y = ty + h / 2 }
end

local function place(set, surface, spec)
  local args = {
    name = spec.name, position = spec.position, direction = spec.direction, force = "player",
    orientation = spec.orientation, type = spec.type, quality = spec.quality, raise_built = false, create_build_effect_smoke = false
  }
  local entity = surface.create_entity(args)
  if not entity then
    err(set, "create_entity failed: " .. spec.name .. " at " .. serpent.line(spec.position)
      .. " dir " .. tostring(spec.direction))
  end
  return entity
end

local function at(set, surface, name, tx, ty, direction, extra)
  local spec = extra or {}
  spec.name, spec.direction = name, direction or defines.direction.north
  spec.position = center(name, tx, ty, spec.direction)
  return place(set, surface, spec)
end

--- The first position from the list where the game allows placing the entity (signals and stop are tied to rails).
local function first_placeable(surface, name, candidates, direction)
  for _, position in ipairs(candidates) do
    if surface.can_place_entity({ name = name, position = position, direction = direction, force = "player" }) then
      return position
    end
  end
  return nil
end

local function water(surface, x1, y1, x2, y2)
  local tiles = {}
  for x = x1, x2 do
    for y = y1, y2 do tiles[#tiles + 1] = { name = "water", position = { x, y } } end
  end
  surface.set_tiles(tiles, true)
end

local function ore(surface, name, x1, y1, x2, y2, amount)
  for x = x1, x2 do
    for y = y1, y2 do
      surface.create_entity({ name = name, position = { x + 0.5, y + 0.5 }, amount = amount })
    end
  end
end

local function bbox(entity)
  local box = entity.bounding_box
  return { { box.left_top.x, box.left_top.y }, { box.right_bottom.x, box.right_bottom.y } }
end

local function describe(entity)
  local entry = {
    name = entity.name, type = entity.type, position = { x = entity.position.x, y = entity.position.y },
    direction = entity.direction, tileWidth = entity.tile_width, tileHeight = entity.tile_height,
    prototypeTileWidth = entity.prototype.tile_width, prototypeTileHeight = entity.prototype.tile_height,
    boundingBox = bbox(entity)
  }
  if entity.type == "locomotive" or entity.type == "cargo-wagon" or entity.type == "fluid-wagon" then
    entry.orientation = entity.orientation
  end
  return entry
end

local function blueprint_set(id, surface, area, options)
  local inventory = game.create_inventory(1)
  local stack = inventory[1]
  stack.set_stack({ name = "blueprint" })
  stack.create_blueprint({
    surface = surface, force = "player", area = area, include_entities = true, include_modules = true,
    include_station_names = true, include_trains = options.trains or false, include_fuel = true,
    always_include_tiles = options.tiles or false
  })
  stack.label = options.label or ("fbs-stage12-" .. id)
  local entities = {}
  for _, entity in pairs(surface.find_entities_filtered({ area = area, force = "player" })) do
    local record = describe(entity)
    if id == "signals" and (entity.type == "rail-signal" or entity.type == "rail-chain-signal") then
      local rails = entity.get_connected_rails()
      if #rails ~= 1 then
        err(id, "expected one attached rail at " .. serpent.line(entity.position))
      else
        record.connectedRail = { x = rails[1].position.x, y = rails[1].position.y }
      end
    end
    entities[#entities + 1] = record
  end
  result.sets[id] = {
    exportString = stack.export_stack(),
    blueprintEntities = stack.get_blueprint_entities() or {},
    entities = entities
  }
  inventory.destroy()
end

local function set_requests(set, entity, groups)
  local sections = entity.get_logistic_sections()
  if not sections then
    err(set, "no logistic sections on " .. entity.name)
    return
  end
  for _, group in ipairs(groups) do
    local section = sections.add_section(group.name)
    if not section then
      err(set, "add_section failed on " .. entity.name)
    else
      for index, request in ipairs(group.items) do
        section.set_slot(index, { value = { name = request[1], quality = "normal" }, min = request[2] })
      end
    end
  end
end

-- 1. Robot logistics.
local function robots()
  local set = "robots"
  local surface = new_surface("fbs-" .. set)
  local requester = at(set, surface, "requester-chest", 0, 0)
  if requester then
    set_requests(set, requester, {
      { items = { { "iron-plate", 100 }, { "copper-plate", 50 } } },
      { name = "fbs-group", items = { { "electronic-circuit", 200 } } }
    })
    requester.request_from_buffers = true
  end
  local provider = at(set, surface, "passive-provider-chest", 2, 0)
  -- Only the first slot is open, as in the intermediate chests of a robot factory.
  if provider then provider.get_inventory(defines.inventory.chest).set_bar(2) end
  at(set, surface, "active-provider-chest", 4, 0)
  local buffer = at(set, surface, "buffer-chest", 6, 0)
  if buffer then set_requests(set, buffer, { { items = { { "repair-pack", 10 } } } }) end
  local storage = at(set, surface, "storage-chest", 8, 0)
  if storage then storage.storage_filter = { name = "iron-plate", quality = "normal" } end
  at(set, surface, "roboport", 0, 3)
  blueprint_set(set, surface, { { -2, -2 }, { 12, 9 } }, {})
end

-- 2. Railway: separate rails of all kinds in 16 directions and a section with a train, a stop and signals.
local rail_types = { "straight-rail", "half-diagonal-rail", "curved-rail-a", "curved-rail-b" }

local function rails()
  local set = "rails"
  local surface = new_surface("fbs-" .. set)
  result.railPlacement = {}
  for row, name in ipairs(rail_types) do
    for direction = 0, 15 do
      local position = { x = direction * 16, y = row * 20 }
      local entity = surface.create_entity({ name = name, position = position, direction = direction, force = "player" })
      result.railPlacement[#result.railPlacement + 1] = {
        name = name, direction = direction, requested = position, placed = entity ~= nil,
        position = entity and { x = entity.position.x, y = entity.position.y } or nil,
        actualDirection = entity and entity.direction or nil
      }
    end
  end
  blueprint_set(set, surface, { { -10, 5 }, { 260, 95 } }, {})
end

local function train()
  local set = "train"
  local surface = new_surface("fbs-" .. set)
  local track = {}
  for i = -12, 12 do
    local rail = surface.create_entity({ name = "straight-rail", position = { x = i * 2, y = 0 }, direction = defines.direction.east, force = "player" })
    if rail then track[#track + 1] = rail else err(set, "track rail failed at " .. (i * 2)) end
  end
  local railY = track[1] and track[1].position.y or 0
  local candidates = {}
  for _, dy in ipairs({ 2, 3, 1, 4, -2, -3 }) do
    for _, dx in ipairs({ 0, 1, -1 }) do candidates[#candidates + 1] = { x = 14 + dx, y = railY + dy } end
  end
  local stop_position = first_placeable(surface, "train-stop", candidates, defines.direction.east)
  local stop = stop_position and place(set, surface, { name = "train-stop", position = stop_position, direction = defines.direction.east })
  if stop then stop.backer_name = "FBS Stop" else err(set, "no place for train-stop") end

  local function signal(name, x)
    local list = {}
    for _, dy in ipairs({ 1.5, 2.5, -1.5, -2.5, 0.5, -0.5 }) do
      for _, dx in ipairs({ 0.5, -0.5, 1.5, -1.5 }) do list[#list + 1] = { x = x + dx, y = railY + dy } end
    end
    local position = first_placeable(surface, name, list, defines.direction.east)
    if position then
      place(set, surface, { name = name, position = position, direction = defines.direction.east })
    else
      err(set, "no place for " .. name)
    end
  end
  signal("rail-signal", -18)
  signal("rail-chain-signal", 18)

  local locomotive = place(set, surface, { name = "locomotive", position = { x = 6, y = railY }, orientation = 0.25 })
  place(set, surface, { name = "cargo-wagon", position = { x = -1, y = railY }, orientation = 0.25 })
  place(set, surface, { name = "fluid-wagon", position = { x = -8, y = railY }, orientation = 0.25 })
  if locomotive then
    locomotive.get_fuel_inventory().insert({ name = "coal", count = 10 })
    local schedule = locomotive.train.get_schedule()
    schedule.add_record({
      station = "FBS Stop",
      wait_conditions = { { type = "time", ticks = 300 }, { type = "inactivity", ticks = 120, compare_type = "or" } }
    })
    schedule.add_record({ station = "FBS Stop", wait_conditions = { { type = "full" } } })
    result.trainCarriages = #locomotive.train.carriages
  end
  blueprint_set(set, surface, { { -30, -8 }, { 30, 8 } }, { trains = true })
end

-- LuaRailEnd gives the signal places, and the game itself confirms the attachment.
local arrival

local function signals()
  local set = "signals"
  local surface = new_surface("fbs-" .. set)
  for row, name in ipairs(rail_types) do
    for direction = 0, 14, 2 do
      local rail = place(set, surface, { name = name, position = { direction * 10, row * 20 }, direction = direction })
      if rail and rail.direction ~= direction then
        rail.destroy() -- the game normalised this direction to one already captured
      elseif rail then
        -- On a short isolated straight the signals at the second end get detached.
        local ends = { defines.rail_direction.front }
        if name == "curved-rail-a" or name == "curved-rail-b" then ends[2] = defines.rail_direction.back end
        for _, side in ipairs(ends) do
          local edge = rail.get_rail_end(side)
          local function attach(kind, location)
            local signal = place(set, surface, { name = kind, position = location.position, direction = location.direction })
            if signal then
              local attached = signal.get_connected_rails()
              if #attached ~= 1 or attached[1] ~= rail or signal.direction ~= location.direction then
                err(set, kind .. " failed to connect at " .. serpent.line(location))
              end
            end
          end
          attach("rail-signal", edge.in_signal_location)
          attach("rail-chain-signal", edge.out_signal_location)
        end
      end
    end
  end
  blueprint_set(set, surface, { { -10, 5 }, { 155, 95 } }, { label = "fbs-stage10-signals" })

  -- Independent track. The start position is arbitrary, we measure only after the automatic stop.
  local east = defines.direction.east
  for i = -16, 16 do
    place(set, surface, { name = "straight-rail", position = { i * 2 + 1, -21 }, direction = east })
  end
  local entry = place(set, surface, { name = "rail-signal", position = { -0.5, -19.5 }, direction = defines.direction.west })
  if not entry or #entry.get_connected_rails() == 0 then err(set, "entry signal not connected") end
  local stop = place(set, surface, { name = "train-stop", position = { 15, -19 }, direction = east })
  local loco = place(set, surface, { name = "locomotive", position = { -10, -21 }, orientation = 0.25 })
  local wagon = place(set, surface, { name = "cargo-wagon", position = { -17, -21 }, orientation = 0.25 })
  if not (stop and loco and wagon) then return end
  stop.backer_name = "FBS Probe"
  loco.get_fuel_inventory().insert({ name = "coal", count = 10 })
  loco.train.get_schedule().add_record({ station = stop.backer_name, wait_conditions = { { type = "full" } } })
  loco.train.manual_mode = false
  arrival = { stop = stop, entry = entry, locomotive = loco, cargoWagon = wagon, deadline = game.tick + 3000 }
end

local function arrived()
  if not arrival then return true end
  local train = arrival.stop.get_stopped_train()
  if train and train == arrival.locomotive.train and train == arrival.cargoWagon.train and train.speed == 0 then
    local function point(entity) return { x = entity.position.x, y = entity.position.y } end
    result.stoppedTrain = {
      stop = point(arrival.stop), locomotive = point(arrival.locomotive), cargoWagon = point(arrival.cargoWagon),
      entrySignal = { position = point(arrival.entry), direction = arrival.entry.direction }
    }
    return true
  end
  if game.tick < arrival.deadline then return false end
  err("signals", "train did not stop, state " .. arrival.locomotive.train.state)
  return true
end

-- 3. Mining.
local function mining()
  local set = "mining"
  local surface = new_surface("fbs-" .. set)
  local directions = { defines.direction.north, defines.direction.east, defines.direction.south, defines.direction.west }
  for i, direction in ipairs(directions) do
    local tx = (i - 1) * 8
    ore(surface, "iron-ore", tx - 1, -1, tx + 3, 3, 5000)
    at(set, surface, "electric-mining-drill", tx, 0, direction)
  end
  ore(surface, "coal", 0, 10, 1, 11, 5000)
  at(set, surface, "burner-mining-drill", 0, 10, defines.direction.north)
  ore(surface, "iron-ore", 4, 10, 5, 11, 5000)
  at(set, surface, "burner-mining-drill", 4, 10, defines.direction.east)
  for i, direction in ipairs(directions) do
    local tx = (i - 1) * 6
    surface.create_entity({ name = "crude-oil", position = { tx + 1.5, 21.5 }, amount = 300000 })
    at(set, surface, "pumpjack", tx, 20, direction)
  end
  blueprint_set(set, surface, { { -4, -4 }, { 32, 26 } }, {})
end

-- 4. Power.
local function energy()
  local set = "energy"
  local surface = new_surface("fbs-" .. set)
  -- Steam: pump on water (water west of it) -> boiler -> steam engine.
  water(surface, -8, 6, 2, 16)
  at(set, surface, "offshore-pump", 3, 11, defines.direction.west)
  at(set, surface, "boiler", 4, 10, defines.direction.north)
  at(set, surface, "steam-engine", 4, 5, defines.direction.north)
  -- Solar: panel, accumulator and pole.
  at(set, surface, "solar-panel", 12, 0)
  at(set, surface, "accumulator", 15, 0)
  at(set, surface, "medium-electric-pole", 17, 0)
  -- Nuclear: reactor -> heat pipes -> heat exchanger -> turbine.
  at(set, surface, "nuclear-reactor", 30, 0)
  for x = 35, 38 do at(set, surface, "heat-pipe", x, 2) end
  at(set, surface, "heat-exchanger", 37, 0, defines.direction.north)
  at(set, surface, "steam-turbine", 37, -5, defines.direction.north)
  blueprint_set(set, surface, { { -10, -8 }, { 42, 18 } }, {})
end

-- 5. Fluid reserve of a row workshop: a condition on the chemical plant and red wires pipe -> pole -> chemical plant.
-- Ten pipes: this shows whether a pipe sends its own share or the contents of the whole network.
local circuit_pipes = 10
local circuit_levels = { 15, 45 }
local circuit_wait_ticks = 10
local circuit_check

local function circuit()
  local set = "circuit"
  local surface = new_surface("fbs-" .. set)
  local pipe
  for x = 0, circuit_pipes - 1 do
    local placed = at(set, surface, "pipe", x, 0)
    if x == 4 then pipe = placed end
  end
  local pole = at(set, surface, "medium-electric-pole", 4, 4)
  local plant = at(set, surface, "chemical-plant", 7, 6)
  if not (pipe and pole and plant) then return end
  plant.set_recipe("heavy-oil-cracking")
  local red = defines.wire_connector_id.circuit_red
  for _, ends in ipairs({ { pipe, pole }, { pole, plant } }) do
    if not ends[1].get_wire_connector(red, true).connect_to(ends[2].get_wire_connector(red, true)) then
      err(set, "red wire failed: " .. ends[1].name .. " -> " .. ends[2].name)
    end
  end
  local behavior = plant.get_or_create_control_behavior()
  behavior.circuit_enable_disable = true
  behavior.circuit_condition = { first_signal = { type = "fluid", name = "lubricant" }, constant = 20, comparator = ">" }
  blueprint_set(set, surface, { { -1, -1 }, { 12, 11 } }, { label = "fbs-a4-2-3b-circuit" })
  result.circuitLevels = {}
  circuit_check = { pipe = pipe, pole = pole, behavior = behavior, index = 0 }
end

--- Level by level: fill the network, give the wires a few ticks, read the signal on the pole. `true` means all was read.
local function circuit_step()
  local check = circuit_check
  if check.readAt and game.tick < check.readAt then return false end
  if check.readAt then
    result.circuitLevels[check.index] = {
      pipe = check.pipe.get_fluid(1).amount, segment = check.pipe.get_fluid_segment_fluid(1).amount,
      signal = check.pole.get_signal({ type = "fluid", name = "lubricant" }, defines.wire_connector_id.circuit_red),
      plantDisabled = check.behavior.disabled
    }
  end
  check.index = check.index + 1
  local level = circuit_levels[check.index]
  if not level then return true end
  check.pipe.set_fluid_segment_fluid(1, { name = "lubricant", amount = level * circuit_pipes })
  check.readAt = game.tick + circuit_wait_ticks
  return false
end

-- 6. Full Factorio 2.1.25 rail geometry (sizes, ends, extensions, collisions, crossings, rotations/mirrors).
local rail_geometry_specs = {
  { name = "straight-rail", dirs = { 0, 2, 4, 6 } },
  { name = "half-diagonal-rail", dirs = { 0, 2, 4, 6 } },
  { name = "curved-rail-a", dirs = { 0, 2, 4, 6, 8, 10, 12, 14 } },
  { name = "curved-rail-b", dirs = { 0, 2, 4, 6, 8, 10, 12, 14 } }
}

local function clear_surface_entities(surface)
  for _, entity in pairs(surface.find_entities()) do
    if entity.valid then entity.destroy() end
  end
end

local function is_even_int(v)
  return math.floor(v) == v and (v % 2) == 0
end

local function copy_location(loc, ox, oy)
  return {
    position = { x = loc.position.x - ox, y = loc.position.y - oy },
    direction = loc.direction,
    railLayer = loc.rail_layer
  }
end

local function same_point(a, b)
  return math.abs(a.x - b.x) < 1e-6 and math.abs(a.y - b.y) < 1e-6
end

local function same_loc(a, b)
  return a.direction == b.direction and same_point(a.position, b.position)
end

local function rail_geometry()
  local set = "rail-geometry"
  local surface = new_surface("fbs-" .. set)
  local probe_surface = new_surface("fbs-rail-probe")
  local player = game.players[1] or game.get_player(1)

  -- First determine the exact tile_width / tile_height of each of the 24 valid shapes on a probe surface at (tx=0, ty=0).
  local base_sizes = {}
  local base_ends = {}
  for _, spec in ipairs(rail_geometry_specs) do
    base_sizes[spec.name] = {}
    base_ends[spec.name] = {}
    for _, direction in ipairs(spec.dirs) do
      clear_surface_entities(probe_surface)
      -- Initial placement near (0, 0) to get tile_width / tile_height, then we place exactly from tx=0, ty=0.
      local tmp = probe_surface.create_entity({ name = spec.name, position = { x = 1, y = 1 }, direction = direction, force = "player" })
      if not tmp then
        err(set, "initial probe failed for " .. spec.name .. " dir " .. direction)
      else
        local w, h = tmp.tile_width, tmp.tile_height
        if tmp.direction ~= direction then
          err(set, "direction normalized unexpectedly for " .. spec.name .. " dir " .. direction .. " -> " .. tmp.direction)
        end
        tmp.destroy()
        local rail = probe_surface.create_entity({ name = spec.name, position = { x = w / 2, y = h / 2 }, direction = direction, force = "player" })
        if not rail then
          err(set, "origin probe failed for " .. spec.name .. " dir " .. direction)
        else
          local tx = rail.position.x - rail.tile_width / 2
          local ty = rail.position.y - rail.tile_height / 2
          if tx ~= 0 or ty ~= 0 then
            err(set, "origin tx/ty mismatch for " .. spec.name .. " dir " .. direction .. ": " .. tx .. "," .. ty)
          end
          base_sizes[spec.name][direction] = { w = rail.tile_width, h = rail.tile_height }
          local fe = rail.get_rail_end(defines.rail_direction.front)
          local be = rail.get_rail_end(defines.rail_direction.back)
          base_ends[spec.name][direction] = {
            front = copy_location(fe.location, 0, 0),
            back = copy_location(be.location, 0, 0)
          }
        end
      end
    end
  end

  local function place_rail_at_tx(target_surface, name, direction, tx, ty)
    local sz = base_sizes[name][direction]
    if not sz then
      err(set, "unknown rail shape " .. name .. " dir " .. tostring(direction))
      return nil
    end
    local pos = { x = tx + sz.w / 2, y = ty + sz.h / 2 }
    local rail = target_surface.create_entity({ name = name, position = pos, direction = direction, force = "player" })
    if not rail then return nil end
    local actual_tx = rail.position.x - rail.tile_width / 2
    local actual_ty = rail.position.y - rail.tile_height / 2
    if actual_tx ~= tx or actual_ty ~= ty then
      err(set, "rail snapped away from (" .. tx .. "," .. ty .. ") to (" .. actual_tx .. "," .. actual_ty .. ") for " .. name .. " dir " .. direction)
    end
    return rail
  end

  local function find_matching_transform(t_front, t_back)
    local matches = {}
    for _, spec in ipairs(rail_geometry_specs) do
      for _, cand_dir in ipairs(spec.dirs) do
        local ends = base_ends[spec.name][cand_dir]
        local sz = base_sizes[spec.name][cand_dir]
        local candidates = {
          { a = ends.front, b = ends.back },
          { a = ends.back, b = ends.front }
        }
        for _, pair in ipairs(candidates) do
          if pair.a.direction == t_front.direction and pair.b.direction == t_back.direction then
            local dtx = t_front.position.x - pair.a.position.x
            local dty = t_front.position.y - pair.a.position.y
            if math.abs((pair.b.position.x + dtx) - t_back.position.x) < 1e-6
              and math.abs((pair.b.position.y + dty) - t_back.position.y) < 1e-6 then
              matches[#matches + 1] = {
                name = spec.name,
                direction = cand_dir,
                dtx = dtx,
                dty = dty,
                tileWidth = sz.w,
                tileHeight = sz.h
              }
            end
          end
        end
      end
    end
    return matches
  end

  local function verify_blueprint_transform(name, direction, w, h, mode)
    clear_surface_entities(probe_surface)
    local rail = place_rail_at_tx(probe_surface, name, direction, 0, 0)
    if not rail then return nil end
    -- Two wooden chests symmetrically set the frame [0..w] x [0..h] without colliding with the rail.
    local c1 = probe_surface.create_entity({ name = "wooden-chest", position = { x = -9.5, y = -9.5 }, force = "player" })
    local c2 = probe_surface.create_entity({ name = "wooden-chest", position = { x = 9.5 + w, y = 9.5 + h }, force = "player" })
    if not (c1 and c2) then return nil end

    local inv = game.create_inventory(1)
    local stack = inv[1]
    stack.set_stack({ name = "blueprint" })
    stack.create_blueprint({
      surface = probe_surface,
      force = "player",
      area = { { -12, -12 }, { 12 + w, 12 + h } },
      include_entities = true
    })
    clear_surface_entities(probe_surface)

    local built_ok = false
    if mode == "rot90" then
      local ghosts = stack.build_blueprint({
        surface = probe_surface,
        force = "player",
        position = { x = h / 2, y = w / 2 },
        direction = defines.direction.east,
        build_mode = defines.build_mode.superforced
      })
      built_ok = ghosts and #ghosts > 0
    elseif player and (mode == "flipX" or mode == "flipY") then
      local old_surface = player.surface
      player.teleport({ 0, 0 }, probe_surface)
      player.cursor_stack.set_stack(stack)
      player.build_from_cursor({
        position = { x = w / 2, y = h / 2 },
        flip_horizontal = (mode == "flipX"),
        flip_vertical = (mode == "flipY"),
        build_mode = defines.build_mode.superforced
      })
      player.cursor_stack.clear()
      player.teleport({ 0, 0 }, old_surface)
      built_ok = true
    end
    inv.destroy()
    if not built_ok then return nil end

    local ghosts = probe_surface.find_entities_filtered({ type = "entity-ghost" })
    local g_rail, g_chests = nil, {}
    for _, g in ipairs(ghosts) do
      if g.ghost_name == "wooden-chest" then
        g_chests[#g_chests + 1] = g
      else
        g_rail = g
      end
    end
    if not g_rail or #g_chests ~= 2 then return nil end
    -- Align by the transformed frame of the chests: [0..newW] x [0..newH].
    local new_w = (mode == "rot90") and h or w
    local new_h = (mode == "rot90") and w or h
    local min_cx = math.min(g_chests[1].position.x, g_chests[2].position.x)
    local min_cy = math.min(g_chests[1].position.y, g_chests[2].position.y)
    local frame_ox = min_cx - (-9.5)
    local frame_oy = min_cy - (-9.5)
    local g_sz = base_sizes[g_rail.ghost_name][g_rail.direction]
    if not g_sz then return nil end
    local g_tx = (g_rail.position.x - frame_ox) - g_sz.w / 2
    local g_ty = (g_rail.position.y - frame_oy) - g_sz.h / 2
    local max_cx = math.max(g_chests[1].position.x, g_chests[2].position.x) - frame_ox
    local max_cy = math.max(g_chests[1].position.y, g_chests[2].position.y) - frame_oy
    if math.abs(max_cx - (9.5 + new_w)) > 1e-6 or math.abs(max_cy - (9.5 + new_h)) > 1e-6 then
      err(set, "blueprint frame mismatch in " .. mode .. " for " .. name .. " dir " .. direction)
    end
    return {
      name = g_rail.ghost_name,
      direction = g_rail.direction,
      dtx = g_tx,
      dty = g_ty
    }
  end

  local shapes = {}
  local conn_names = { "straight", "left", "right" }
  local end_names = { "front", "back" }

  for row, spec in ipairs(rail_geometry_specs) do
    for col, direction in ipairs(spec.dirs) do
      local canon_tx = (col - 1) * 32
      local canon_ty = (row - 1) * 32
      local canon_rail = place_rail_at_tx(surface, spec.name, direction, canon_tx, canon_ty)
      if not canon_rail then
        err(set, "canonical placement failed for " .. spec.name .. " dir " .. direction)
      else
        local w, h = canon_rail.tile_width, canon_rail.tile_height
        local cbox = canon_rail.bounding_box
        local rel_bbox = {
          { cbox.left_top.x - canon_tx, cbox.left_top.y - canon_ty },
          { cbox.right_bottom.x - canon_tx, cbox.right_bottom.y - canon_ty }
        }

        -- Probes (b), (c), (e) run on a clean probe surface with the rail at (tx=0, ty=0).
        clear_surface_entities(probe_surface)
        local rail = place_rail_at_tx(probe_surface, spec.name, direction, 0, 0)

        -- (b) Rail ends and extensions.
        local ends_out = {}
        for _, side_name in ipairs(end_names) do
          local side = defines.rail_direction[side_name]
          local rail_end = rail.get_rail_end(side)
          local raw_exts = rail_end.get_rail_extensions("rail")
          local exts_out = {}
          for _, ext in ipairs(raw_exts) do
            local ext_entity = probe_surface.create_entity({
              name = ext.name,
              position = ext.position,
              direction = ext.direction,
              force = "player"
            })
            if not ext_entity then
              err(set, "extension create_entity failed from " .. spec.name .. " dir " .. direction .. " " .. side_name)
            else
              local ew, eh = ext_entity.tile_width, ext_entity.tile_height
              local etx = ext_entity.position.x - ew / 2
              local ety = ext_entity.position.y - eh / 2
              if not (is_even_int(etx) and is_even_int(ety)) then
                err(set, "extension not on 2x2 grid: " .. ext.name .. " at " .. etx .. "," .. ety)
              end
              local matched_conn = nil
              local matched_target_side = nil
              for _, cname in ipairs(conn_names) do
                local cdir = defines.rail_connection_direction[cname]
                local cr, ts = rail.get_connected_rail({ rail_direction = side, rail_connection_direction = cdir })
                if cr == ext_entity then
                  matched_conn = cname
                  matched_target_side = (ts == defines.rail_direction.front) and "front" or "back"
                  local copy = rail.get_rail_end(side)
                  if not copy.move_forward(cdir) or copy.rail ~= ext_entity then
                    err(set, "move_forward mismatch for " .. spec.name .. " dir " .. direction .. " " .. side_name .. " " .. cname)
                  end
                  break
                end
              end
              if not matched_conn then
                err(set, "extension did not connect to source rail: " .. spec.name .. " dir " .. direction .. " -> " .. ext.name .. " dir " .. ext.direction)
              end
              exts_out[#exts_out + 1] = {
                name = ext.name,
                direction = ext.direction,
                tileWidth = ew,
                tileHeight = eh,
                position = { x = ext.position.x, y = ext.position.y },
                dtx = etx,
                dty = ety,
                connectionDirection = matched_conn,
                targetRailEnd = matched_target_side,
                goal = copy_location(ext.goal, 0, 0)
              }
              ext_entity.destroy()
            end
          end
          ends_out[side_name] = {
            location = copy_location(rail_end.location, 0, 0),
            inSignalLocation = copy_location(rail_end.in_signal_location, 0, 0),
            outSignalLocation = copy_location(rail_end.out_signal_location, 0, 0),
            alternativeInSignalLocation = rail_end.alternative_in_signal_location and copy_location(rail_end.alternative_in_signal_location, 0, 0) or nil,
            alternativeOutSignalLocation = rail_end.alternative_out_signal_location and copy_location(rail_end.alternative_out_signal_location, 0, 0) or nil,
            extensions = exts_out
          }
        end

        -- (c) Collision mask of buildings (steel-chest) and signal attachment/collisions.
        local blocked_tiles = {}
        local scan_min_x, scan_max_x = -4, w + 3
        local scan_min_y, scan_max_y = -4, h + 3
        for dy = scan_min_y, scan_max_y do
          for dx = scan_min_x, scan_max_x do
            local ok = probe_surface.can_place_entity({
              name = "steel-chest",
              position = { x = dx + 0.5, y = dy + 0.5 },
              force = "player",
              build_check_type = defines.build_check_type.manual
            })
            if not ok then
              if dx == scan_min_x or dx == scan_max_x or dy == scan_min_y or dy == scan_max_y then
                err(set, "blocked tile hit scan boundary at (" .. dx .. "," .. dy .. ") for " .. spec.name .. " dir " .. direction)
              end
              blocked_tiles[#blocked_tiles + 1] = { dx = dx, dy = dy }
            end
          end
        end

        -- Signal check: attachment in slots and collision/attachment check by tiles.
        local attached_slots = {}
        for _, side_name in ipairs(end_names) do
          local end_info = ends_out[side_name]
          local slots = {
            { slot = "in", kind = "rail-signal", loc = end_info.inSignalLocation },
            { slot = "out", kind = "rail-chain-signal", loc = end_info.outSignalLocation }
          }
          if end_info.alternativeInSignalLocation then
            slots[#slots + 1] = { slot = "alt_in", kind = "rail-signal", loc = end_info.alternativeInSignalLocation }
          end
          if end_info.alternativeOutSignalLocation then
            slots[#slots + 1] = { slot = "alt_out", kind = "rail-chain-signal", loc = end_info.alternativeOutSignalLocation }
          end
          for _, s in ipairs(slots) do
            local sig = probe_surface.create_entity({
              name = s.kind,
              position = s.loc.position,
              direction = s.loc.direction,
              force = "player"
            })
            if not sig then
              err(set, "signal slot failed for " .. spec.name .. " dir " .. direction .. " " .. side_name .. " " .. s.slot)
            else
              local conn = sig.get_connected_rails()
              attached_slots[#attached_slots + 1] = {
                railEnd = side_name,
                slot = s.slot,
                kind = s.kind,
                dx = math.floor(sig.position.x),
                dy = math.floor(sig.position.y),
                direction = sig.direction,
                connectedCount = #conn
              }
              sig.destroy()
            end
          end
        end

        local blocked_signal_tiles = {}
        local attachable_tiles = {}
        for dy = -3, h + 2 do
          for dx = -3, w + 2 do
            local any_placeable = false
            local attaching_dirs = {}
            for sdir = 0, 15 do
              local pos = { x = dx + 0.5, y = dy + 0.5 }
              if probe_surface.can_place_entity({ name = "rail-signal", position = pos, direction = sdir, force = "player", build_check_type = defines.build_check_type.manual }) then
                any_placeable = true
                local sig = probe_surface.create_entity({ name = "rail-signal", position = pos, direction = sdir, force = "player" })
                if sig then
                  local conn = sig.get_connected_rails()
                  if #conn > 0 then
                    attaching_dirs[#attaching_dirs + 1] = sdir
                  end
                  sig.destroy()
                end
              end
            end
            if not any_placeable then
              blocked_signal_tiles[#blocked_signal_tiles + 1] = { dx = dx, dy = dy }
            elseif #attaching_dirs > 0 then
              attachable_tiles[#attachable_tiles + 1] = {
                dx = dx,
                dy = dy,
                blockedAllDirections = false,
                attachingDirections = attaching_dirs
              }
            end
          end
        end

        -- (e) 90° clockwise rotation and X/Y mirroring relative to the frame [0..w] x [0..h].
        local fe_loc = ends_out.front.location
        local be_loc = ends_out.back.location
        local function rot90_loc(loc)
          return {
            position = { x = h - loc.position.y, y = loc.position.x },
            direction = (loc.direction + 4) % 16
          }
        end
        local function mirror_x_loc(loc)
          return {
            position = { x = w - loc.position.x, y = loc.position.y },
            direction = (16 - loc.direction) % 16
          }
        end
        local function mirror_y_loc(loc)
          return {
            position = { x = loc.position.x, y = h - loc.position.y },
            direction = (8 - loc.direction + 16) % 16
          }
        end

        local function resolve_transform(label, loc_fn, bp_mode)
          local tf = loc_fn(fe_loc)
          local tb = loc_fn(be_loc)
          local matches = find_matching_transform(tf, tb)
          if #matches ~= 1 then
            err(set, label .. " matched " .. #matches .. " rails for " .. spec.name .. " dir " .. direction)
            return nil
          end
          local m = matches[1]
          if not (is_even_int(m.dtx) and is_even_int(m.dty)) then
            err(set, label .. " non-even delta (" .. m.dtx .. "," .. m.dty .. ") for " .. spec.name .. " dir " .. direction)
          end
          -- Verified by real creation in Factorio on a probe surface.
          clear_surface_entities(probe_surface)
          local test_rail = place_rail_at_tx(probe_surface, m.name, m.direction, 16 + m.dtx, 16 + m.dty)
          if not test_rail then
            err(set, label .. " create_entity failed for " .. m.name .. " dir " .. m.direction)
          else
            local rf = copy_location(test_rail.get_rail_end(defines.rail_direction.front).location, 16, 16)
            local rb = copy_location(test_rail.get_rail_end(defines.rail_direction.back).location, 16, 16)
            if not ((same_loc(rf, tf) and same_loc(rb, tb)) or (same_loc(rf, tb) and same_loc(rb, tf))) then
              err(set, label .. " verified rail ends mismatch for " .. spec.name .. " dir " .. direction)
            end
          end
          local bp = verify_blueprint_transform(spec.name, direction, w, h, bp_mode)
          if bp then
            m.blueprintName = bp.name
            m.blueprintDirection = bp.direction
            m.blueprintDtx = bp.dtx
            m.blueprintDty = bp.dty
            m.blueprintMatches = (bp.name == m.name and bp.direction == m.direction and bp.dtx == m.dtx and bp.dty == m.dty)
            if not m.blueprintMatches then
              err(set, label .. " blueprint mismatch for " .. spec.name .. " dir " .. direction .. ": got " .. serpent.line(bp) .. " expected " .. serpent.line(m))
            end
          end
          return m
        end

        local rot90 = resolve_transform("rot90", rot90_loc, "rot90")
        local mirX = resolve_transform("mirrorX", mirror_x_loc, "flipX")
        local mirY = resolve_transform("mirrorY", mirror_y_loc, "flipY")

        -- (d-extra) Full matrix of forbidden rail-on-rail overlaps relative to this shape.
        clear_surface_entities(probe_surface)
        place_rail_at_tx(probe_surface, spec.name, direction, 0, 0)
        local conflicts = {}
        for _, ospec in ipairs(rail_geometry_specs) do
          for _, odir in ipairs(ospec.dirs) do
            local osz = base_sizes[ospec.name][odir]
            for odty = -6, 6, 2 do
              for odtx = -6, 6, 2 do
                local ok = probe_surface.can_place_entity({
                  name = ospec.name,
                  position = { x = odtx + osz.w / 2, y = odty + osz.h / 2 },
                  direction = odir,
                  force = "player",
                  build_check_type = defines.build_check_type.manual
                })
                if not ok then
                  conflicts[#conflicts + 1] = { name = ospec.name, direction = odir, dtx = odtx, dty = odty }
                end
              end
            end
          end
        end

        shapes[#shapes + 1] = {
          name = spec.name,
          direction = direction,
          tileWidth = w,
          tileHeight = h,
          prototypeTileWidth = canon_rail.prototype.tile_width,
          prototypeTileHeight = canon_rail.prototype.tile_height,
          tx = canon_tx,
          ty = canon_ty,
          position = { x = canon_rail.position.x, y = canon_rail.position.y },
          relativeBoundingBox = rel_bbox,
          ends = ends_out,
          blockedBuildingTiles = blocked_tiles,
          signalProbe = {
            attachedSlots = attached_slots,
            blockedSignalTiles = blocked_signal_tiles,
            attachableTiles = attachable_tiles
          },
          conflictingOverlaps = conflicts,
          transforms = {
            rotated90CW = rot90,
            mirroredX = mirX,
            mirroredY = mirY
          }
        }
      end
    end
  end

  -- Index of shapes by (name, direction) for quick extension lookup.
  local shape_map = {}
  for _, s in ipairs(shapes) do
    shape_map[s.name .. ":" .. s.direction] = s
  end

  -- (d) Rail-on-rail overlap legality probes.
  local overlap_probes = {}
  local function probe_overlap(id, category, base_spec, other_spec, note)
    clear_surface_entities(probe_surface)
    local b = place_rail_at_tx(probe_surface, base_spec.name, base_spec.direction, base_spec.tx, base_spec.ty)
    local sz = base_sizes[other_spec.name][other_spec.direction]
    local can = false
    local can_blueprint = false
    if b and sz then
      local pos = { x = other_spec.tx + sz.w / 2, y = other_spec.ty + sz.h / 2 }
      can = probe_surface.can_place_entity({
        name = other_spec.name,
        position = pos,
        direction = other_spec.direction,
        force = "player",
        build_check_type = defines.build_check_type.manual
      })
      -- Checked with build_blueprint(normal), because that is how the game builds a blueprint over existing rails.
      local inv = game.create_inventory(1)
      local stack = inv[1]
      stack.set_stack({ name = "blueprint" })
      stack.set_blueprint_entities({
        { entity_number = 1, name = other_spec.name, position = { x = 0, y = 0 }, direction = other_spec.direction }
      })
      local ghosts = stack.build_blueprint({
        surface = probe_surface,
        force = "player",
        position = pos,
        build_mode = defines.build_mode.normal
      })
      can_blueprint = ghosts ~= nil and #ghosts > 0
      for _, g in ipairs(ghosts or {}) do
        if g.valid then g.destroy() end
      end
      inv.destroy()
    end
    overlap_probes[#overlap_probes + 1] = {
      id = id,
      category = category,
      base = base_spec,
      other = other_spec,
      canPlace = can,
      canBuildBlueprint = can_blueprint,
      note = note
    }
  end

  probe_overlap("identical-straight-0", "identical",
    { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
    { name = "straight-rail", direction = 0, tx = 0, ty = 0 })

  probe_overlap("perpendicular-straight-0-on-4-same", "perpendicular-crossing",
    { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
    { name = "straight-rail", direction = 4, tx = 0, ty = 0 })

  probe_overlap("perpendicular-straight-0-on-4-adj", "perpendicular-crossing",
    { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
    { name = "straight-rail", direction = 4, tx = 2, ty = 0 })

  for _, d in ipairs({ { 0, 0 }, { 2, 0 }, { 0, 2 }, { 2, 2 }, { -2, 0 }, { 0, -2 }, { -2, -2 } }) do
    probe_overlap("diagonal-crossing-2-on-6-dx" .. d[1] .. "-dy" .. d[2], "diagonal-crossing",
      { name = "straight-rail", direction = 2, tx = 0, ty = 0 },
      { name = "straight-rail", direction = 6, tx = d[1], ty = d[2] })
  end

  for _, d in ipairs({ { 0, 0 }, { -2, 0 }, { 0, -2 }, { -2, -2 } }) do
    probe_overlap("straight-0-on-diag-2-dx" .. d[1] .. "-dy" .. d[2], "straight-diagonal-crossing",
      { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
      { name = "straight-rail", direction = 2, tx = d[1], ty = d[2] })
  end

  for _, d in ipairs({ { 0, 0 }, { 2, 0 }, { 0, 2 }, { -2, 0 } }) do
    probe_overlap("straight-0-on-halfdiag-0-dx" .. d[1] .. "-dy" .. d[2], "straight-diagonal-crossing",
      { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
      { name = "half-diagonal-rail", direction = 0, tx = d[1], ty = d[2] })
  end

  probe_overlap("parallel-straight-0-offset-2", "parallel-adjacent",
    { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
    { name = "straight-rail", direction = 0, tx = 2, ty = 0 })

  probe_overlap("parallel-straight-0-offset-4", "parallel-adjacent",
    { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
    { name = "straight-rail", direction = 0, tx = 4, ty = 0 })

  probe_overlap("parallel-straight-4-offset-2", "parallel-adjacent",
    { name = "straight-rail", direction = 4, tx = 0, ty = 0 },
    { name = "straight-rail", direction = 4, tx = 0, ty = 2 })

  probe_overlap("parallel-straight-4-offset-4", "parallel-adjacent",
    { name = "straight-rail", direction = 4, tx = 0, ty = 0 },
    { name = "straight-rail", direction = 4, tx = 0, ty = 4 })

  for _, d in ipairs({ { 2, 0 }, { 0, 2 }, { 2, 2 }, { 2, -2 }, { 4, 0 }, { 4, -4 } }) do
    probe_overlap("parallel-diag-2-dx" .. d[1] .. "-dy" .. d[2], "parallel-adjacent",
      { name = "straight-rail", direction = 2, tx = 0, ty = 0 },
      { name = "straight-rail", direction = 2, tx = d[1], ty = d[2] })
  end

  for _, d in ipairs({ { 2, 0 }, { 0, 2 }, { 2, 2 }, { 4, 0 } }) do
    probe_overlap("parallel-halfdiag-0-dx" .. d[1] .. "-dy" .. d[2], "parallel-adjacent",
      { name = "half-diagonal-rail", direction = 0, tx = 0, ty = 0 },
      { name = "half-diagonal-rail", direction = 0, tx = d[1], ty = d[2] })
  end

  -- Branching: two curves or a straight and a curve from one end.
  do
    local s0 = shape_map["straight-rail:0"]
    local ext_by_conn = {}
    for _, e in ipairs(s0.ends.front.extensions) do ext_by_conn[e.connectionDirection] = e end
    if ext_by_conn.straight and ext_by_conn.left then
      probe_overlap("branch-straight0-front-straight-and-left", "branching",
        { name = ext_by_conn.straight.name, direction = ext_by_conn.straight.direction, tx = ext_by_conn.straight.dtx, ty = ext_by_conn.straight.dty },
        { name = ext_by_conn.left.name, direction = ext_by_conn.left.direction, tx = ext_by_conn.left.dtx, ty = ext_by_conn.left.dty },
        "Both extensions from straight-rail:0 front end")
    end
    if ext_by_conn.left and ext_by_conn.right then
      probe_overlap("branch-straight0-front-left-and-right", "branching",
        { name = ext_by_conn.left.name, direction = ext_by_conn.left.direction, tx = ext_by_conn.left.dtx, ty = ext_by_conn.left.dty },
        { name = ext_by_conn.right.name, direction = ext_by_conn.right.direction, tx = ext_by_conn.right.dtx, ty = ext_by_conn.right.dty },
        "Left and right curved-rail-a from straight-rail:0 front end")
    end
  end

  do
    local hd0 = shape_map["half-diagonal-rail:0"]
    local ext_by_conn = {}
    for _, e in ipairs(hd0.ends.front.extensions) do ext_by_conn[e.connectionDirection] = e end
    if ext_by_conn.straight and ext_by_conn.left then
      probe_overlap("branch-halfdiag0-front-straight-and-left", "branching",
        { name = ext_by_conn.straight.name, direction = ext_by_conn.straight.direction, tx = ext_by_conn.straight.dtx, ty = ext_by_conn.straight.dty },
        { name = ext_by_conn.left.name, direction = ext_by_conn.left.direction, tx = ext_by_conn.left.dtx, ty = ext_by_conn.left.dty },
        "Straight and left extensions from half-diagonal-rail:0 front end")
    end
  end

  probe_overlap("conflict-curved-a-0-on-0-same", "conflicting-curves",
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 })

  probe_overlap("conflict-curved-a-0-on-0-shift-2x", "conflicting-curves",
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-a", direction = 0, tx = 2, ty = 0 })

  probe_overlap("conflict-curved-a-0-on-0-shift-2y", "conflicting-curves",
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 2 })

  probe_overlap("conflict-curved-a-0-on-8-same", "conflicting-curves",
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-a", direction = 8, tx = 0, ty = 0 })

  probe_overlap("conflict-straight-0-on-curved-a-0-same", "conflicting-curves",
    { name = "straight-rail", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 })

  probe_overlap("conflict-curved-a-0-on-2-same", "conflicting-curves",
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-a", direction = 2, tx = 0, ty = 0 })

  probe_overlap("conflict-curved-a-0-on-4-same", "conflicting-curves",
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-a", direction = 4, tx = 0, ty = 0 })

  probe_overlap("conflict-curved-b-0-on-2-same", "conflicting-curves",
    { name = "curved-rail-b", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-b", direction = 2, tx = 0, ty = 0 })

  probe_overlap("conflict-curved-b-0-on-4-same", "conflicting-curves",
    { name = "curved-rail-b", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-b", direction = 4, tx = 0, ty = 0 })

  probe_overlap("conflict-curved-a-0-on-curved-b-0-same", "conflicting-curves",
    { name = "curved-rail-a", direction = 0, tx = 0, ty = 0 },
    { name = "curved-rail-b", direction = 0, tx = 0, ty = 0 })

  -- (f) Check of movement chains and connections: 45° turn, 90° turn and the minimal S-bend.
  local function find_ext(name, direction, side_name, conn_dir, preferred_name)
    local s = shape_map[name .. ":" .. direction]
    if not s then return nil end
    for _, e in ipairs(s.ends[side_name].extensions) do
      if e.connectionDirection == conn_dir and (not preferred_name or e.name == preferred_name) then
        return e
      end
    end
    for _, e in ipairs(s.ends[side_name].extensions) do
      if e.connectionDirection == conn_dir then return e end
    end
    return nil
  end

  local function opposite_end(side_name)
    return side_name == "front" and "back" or "front"
  end

  local function run_sanity_curve(id, start_name, start_dir, start_end, steps)
    clear_surface_entities(probe_surface)
    local segs = {}
    local entities = {}
    local step_conns = {}
    local cur_name, cur_dir, cur_tx, cur_ty, cur_exit_end = start_name, start_dir, 0, 0, start_end

    local e0 = place_rail_at_tx(probe_surface, cur_name, cur_dir, cur_tx, cur_ty)
    segs[1] = {
      name = cur_name,
      direction = cur_dir,
      tx = cur_tx,
      ty = cur_ty,
      position = e0 and { x = e0.position.x, y = e0.position.y } or { x = 0, y = 0 }
    }
    entities[1] = e0

    for _, step in ipairs(steps) do
      local ext = find_ext(cur_name, cur_dir, cur_exit_end, step.conn, step.prefer)
      if not ext then
        err(set, "sanity curve " .. id .. " missing ext " .. step.conn .. " from " .. cur_name .. ":" .. cur_dir .. " " .. cur_exit_end)
        break
      end
      cur_tx = cur_tx + ext.dtx
      cur_ty = cur_ty + ext.dty
      cur_name = ext.name
      cur_dir = ext.direction
      cur_exit_end = opposite_end(ext.targetRailEnd)
      local ent = place_rail_at_tx(probe_surface, cur_name, cur_dir, cur_tx, cur_ty)
      segs[#segs + 1] = {
        name = cur_name,
        direction = cur_dir,
        tx = cur_tx,
        ty = cur_ty,
        position = ent and { x = ent.position.x, y = ent.position.y } or { x = 0, y = 0 }
      }
      entities[#entities + 1] = ent
      step_conns[#step_conns + 1] = step.conn
    end

    local all_created = #entities == (#steps + 1)
    for _, ent in ipairs(entities) do
      if not ent then all_created = false end
    end

    local forward_ok = all_created
    local backward_ok = all_created
    if all_created then
      local cursor = entities[1].get_rail_end(defines.rail_direction[start_end])
      for i = 1, #step_conns do
        local moved = cursor.move_forward(defines.rail_connection_direction[step_conns[i]])
        if not moved or cursor.rail ~= entities[i + 1] then
          forward_ok = false
          err(set, "sanity curve " .. id .. " forward failed at step " .. i)
          break
        end
      end
      if forward_ok then
        -- Check the reverse pass: turn the pointer back and go the other way.
        cursor.flip_direction()
        for i = #entities, 2, -1 do
          local moved = false
          for _, cname in ipairs(conn_names) do
            local probe_copy = cursor.make_copy()
            if probe_copy.move_forward(defines.rail_connection_direction[cname]) and probe_copy.rail == entities[i - 1] then
              cursor = probe_copy
              moved = true
              break
            end
          end
          if not moved then
            backward_ok = false
            err(set, "sanity curve " .. id .. " backward failed at segment " .. i)
            break
          end
        end
      end
    end

    return {
      id = id,
      segments = segs,
      allCreated = all_created,
      forwardConnected = forward_ok,
      backwardConnected = backward_ok
    }
  end

  local sanity_curves = {}
  -- 45° turn: straight(0) -> left(curved-rail-a:0) -> straight(half-diagonal-rail:0).
  sanity_curves[#sanity_curves + 1] = run_sanity_curve("turn-45", "straight-rail", 0, "front", {
    { conn = "left", prefer = "curved-rail-a" },
    { conn = "straight", prefer = "half-diagonal-rail" }
  })
  -- 90° turn: straight(0) -> curved-rail-a:0 -> curved-rail-b:0 -> curved-rail-b:6 -> curved-rail-a:6 -> straight-rail:4.
  sanity_curves[#sanity_curves + 1] = run_sanity_curve("turn-90", "straight-rail", 0, "front", {
    { conn = "left", prefer = "curved-rail-a" },
    { conn = "left", prefer = "curved-rail-b" },
    { conn = "left", prefer = "curved-rail-b" },
    { conn = "left", prefer = "curved-rail-a" },
    { conn = "straight", prefer = "straight-rail" }
  })
  -- Minimal S-bend: straight(0) -> right(curved-rail-a:2) -> left(curved-rail-a:10) -> straight(straight-rail:0 shifted +2 in X).
  sanity_curves[#sanity_curves + 1] = run_sanity_curve("s-bend", "straight-rail", 0, "front", {
    { conn = "right", prefer = "curved-rail-a" },
    { conn = "left", prefer = "curved-rail-a" },
    { conn = "straight", prefer = "straight-rail" }
  })

  probe_surface.clear(true)
  blueprint_set(set, surface, { { -16, -16 }, { 256, 128 } }, { label = "fbs-stage10-rail-geometry" })
  result.railGeometry = {
    shapes = shapes,
    overlapProbes = overlap_probes,
    sanityCurves = sanity_curves,
    playerFlipAvailable = player ~= nil
  }
end

-- Train limit of a stop in a blueprint. Three stops on one track: without a limit, with a manual limit of 2
-- and with a limit from a network signal (`set_trains_limit`, `read_trains_count`), wired red to a constant combinator.
local function train_limit()
  local set = "train-limit"
  local surface = new_surface("fbs-" .. set)
  local railY
  for i = -20, 20 do
    local rail = surface.create_entity({ name = "straight-rail", position = { x = i * 2, y = 0 }, direction = defines.direction.east, force = "player" })
    if rail then railY = rail.position.y else err(set, "track rail failed at " .. (i * 2)) end
  end
  local stops = {}
  for index, x in ipairs({ -24, 0, 24 }) do
    local candidates = {}
    for _, dy in ipairs({ 2, 3, 1, 4, -2, -3 }) do
      for _, dx in ipairs({ 0, 1, -1 }) do candidates[#candidates + 1] = { x = x + dx, y = railY + dy } end
    end
    local position = first_placeable(surface, "train-stop", candidates, defines.direction.east)
    local stop = position and place(set, surface, { name = "train-stop", position = position, direction = defines.direction.east })
    if stop then
      stop.backer_name = "FBS Limit " .. index
      stops[index] = stop
    else
      err(set, "no place for train-stop " .. index)
    end
  end
  if stops[2] then stops[2].trains_limit = 2 end
  if stops[3] then
    local behavior = stops[3].get_or_create_control_behavior()
    behavior.set_trains_limit = true
    behavior.trains_limit_signal = { type = "virtual", name = "signal-L" }
    behavior.read_trains_count = true
    behavior.trains_count_signal = { type = "virtual", name = "signal-C" }
    local combinator = place(set, surface, { name = "constant-combinator", position = { x = stops[3].position.x, y = stops[3].position.y + 3 }, direction = defines.direction.north })
    if combinator then
      local section = combinator.get_or_create_control_behavior().add_section()
      section.set_slot(1, { value = { type = "virtual", name = "signal-L", quality = "normal" }, min = 3 })
      local from = combinator.get_wire_connector(defines.wire_connector_id.circuit_red, true)
      if not from.connect_to(stops[3].get_wire_connector(defines.wire_connector_id.circuit_red, true), false) then err(set, "red wire failed") end
    end
  end
  blueprint_set(set, surface, { { -44, -8 }, { 44, 8 } }, {})
end

-- Shared limit of a city block, as `packages/engine/src/railway/blockCap.ts` builds it. Two stops on
-- one track, a pole at each, an arithmetic and a decider combinator; next to the first one a clock. Red network: stops
-- (train count on `signal-C`), decider inputs, the clock and the poles between them; green network of a stop: the stop,
-- the arithmetic input (`signal-C + 1 → signal-L`) and the decider output (copy of `signal-L`, the limit); a green wire
-- from the arithmetic output to the decider input. The clock counts `signal-K` from 0 to 131 and starts again.
local function block_cap()
  local set = "block-cap"
  local surface = new_surface("fbs-" .. set)
  local railY
  for i = -20, 20 do
    local rail = surface.create_entity({ name = "straight-rail", position = { x = i * 2, y = 0 }, direction = defines.direction.east, force = "player" })
    if rail then railY = rail.position.y else err(set, "track rail failed at " .. (i * 2)) end
  end
  local red, green = defines.wire_connector_id.circuit_red, defines.wire_connector_id.circuit_green
  local combinator_red_out = defines.wire_connector_id.combinator_output_red
  local combinator_green_out = defines.wire_connector_id.combinator_output_green
  local function wire(a, ca, b, cb)
    if not (a and b) then return end
    if not a.get_wire_connector(ca, true).connect_to(b.get_wire_connector(cb, true), false) then err(set, "wire failed " .. a.name .. " " .. b.name) end
  end
  local function decider(position, conditions, outputs)
    local entity = place(set, surface, { name = "decider-combinator", position = position, direction = defines.direction.east })
    if entity then entity.get_or_create_control_behavior().parameters = { conditions = conditions, outputs = outputs } end
    return entity
  end
  local combinator_green_in = defines.wire_connector_id.combinator_input_green
  local K, C, L = { type = "virtual", name = "signal-K" }, { type = "virtual", name = "signal-C" }, { type = "virtual", name = "signal-L" }
  local poles, deciders, stops = {}, {}, {}
  for index, x in ipairs({ -12, 12 }) do
    local candidates = {}
    for _, dy in ipairs({ 2, 3, 1, 4 }) do
      for _, dx in ipairs({ 0, 1, -1 }) do candidates[#candidates + 1] = { x = x + dx, y = railY + dy } end
    end
    local position = first_placeable(surface, "train-stop", candidates, defines.direction.east)
    local stop = position and place(set, surface, { name = "train-stop", position = position, direction = defines.direction.east })
    if stop then
      stop.backer_name = "FBS Cap " .. index
      local behavior = stop.get_or_create_control_behavior()
      behavior.set_trains_limit = true
      behavior.trains_limit_signal = L
      behavior.read_trains_count = true
      behavior.trains_count_signal = C
      stops[index] = stop
      poles[index] = place(set, surface, { name = "medium-electric-pole", position = { x = stop.position.x - 1.5, y = stop.position.y - 0.5 } })
      -- Two turns per stop: one for a stop without a train (`signal-L < 2`), then one for any stop; `or` between them.
      local empty, any = (index - 1) * 33, (2 + index - 1) * 33
      deciders[index] = decider({ x = stop.position.x - 3.5, y = stop.position.y - 0.5 }, {
        { first_signal = K, constant = empty, comparator = "≥" },
        { first_signal = K, constant = empty + 30, comparator = "<", compare_type = "and" },
        { first_signal = C, constant = 2, comparator = "<", compare_type = "and" },
        { first_signal = L, constant = 2, comparator = "<", compare_type = "and" },
        { first_signal = K, constant = any, comparator = "≥", compare_type = "or" },
        { first_signal = K, constant = any + 30, comparator = "<", compare_type = "and" },
        { first_signal = C, constant = 2, comparator = "<", compare_type = "and" }
      }, { { signal = L } })
      local counter = place(set, surface, { name = "arithmetic-combinator", position = { x = stop.position.x - 3.5, y = stop.position.y - 1.5 }, direction = defines.direction.east })
      if counter then
        counter.get_or_create_control_behavior().parameters = { first_signal = C, second_constant = 1, operation = "+", output_signal = L }
      end
      wire(stop, red, poles[index], red)
      wire(deciders[index], red, poles[index], red)
      wire(counter, combinator_green_in, stop, green)
      wire(counter, combinator_green_out, deciders[index], combinator_green_in)
      wire(deciders[index], combinator_green_out, stop, green)
    else
      err(set, "no place for train-stop " .. index)
    end
  end
  local clock = stops[1] and decider({ x = stops[1].position.x - 3.5, y = stops[1].position.y + 0.5 },
    { { first_signal = K, constant = 131, comparator = "<" } },
    { { signal = K }, { signal = K, copy_count_from_input = false, constant = 1 } })
  wire(clock, red, deciders[1], red)
  wire(clock, combinator_red_out, clock, red)
  -- Poles between the stops (24 tiles): one every 8.
  local relay = poles[1]
  if relay and poles[2] then
    for _, x in ipairs({ -5.5, 2.5 }) do
      local pole = place(set, surface, { name = "medium-electric-pole", position = { x = x, y = poles[1].position.y } })
      wire(relay, red, pole, red)
      relay = pole
    end
    wire(relay, red, poles[2], red)
  end
  blueprint_set(set, surface, { { -44, -8 }, { 44, 8 } }, { label = "fbs-stage10-block-cap" })
end

local function quality_set()
  local set = "quality"
  local surface = new_surface("fbs-" .. set)
  -- Create entities with real Factorio 2.1.25 quality fields.
  local asm = at(set, surface, "assembling-machine-3", 0, 0, defines.direction.north, { quality = "epic" })
  if asm then
    asm.set_recipe("iron-gear-wheel", "rare")
    local mod_inv = asm.get_module_inventory()
    mod_inv[1].set_stack({ name = "productivity-module-3", count = 1, quality = "uncommon" })
    mod_inv[2].set_stack({ name = "speed-module-3", count = 1, quality = "legendary" })
  end
  local bcn = at(set, surface, "beacon", 6, 0, defines.direction.north, { quality = "legendary" })
  if bcn then
    local mod_inv = bcn.get_module_inventory()
    mod_inv[1].set_stack({ name = "speed-module-3", count = 1, quality = "epic" })
  end
  local med_pole = at(set, surface, "medium-electric-pole", 12, 0, defines.direction.north, { quality = "rare" })
  local sub_pole = at(set, surface, "substation", 16, 0, defines.direction.north, { quality = "legendary" })
  local spl = at(set, surface, "express-splitter", 0, 6, defines.direction.east, { quality = "uncommon" })
  if spl then
    spl.splitter_output_priority = "left"
    spl.splitter_filter = { name = "iron-plate", quality = "rare", comparator = "=" }
  end
  local arm = at(set, surface, "stack-inserter", 4, 6, defines.direction.east, { quality = "rare" })
  local bio = at(set, surface, "biolab", 8, 6, defines.direction.north, { quality = "uncommon" })

  -- Probe live game values for entities and modules across all 5 qualities.
  local qualities = { "normal", "uncommon", "rare", "epic", "legendary" }
  local probe_surface = new_surface("fbs-quality-probe")
  local module_effects = {}
  local probe_modules = { "speed-module-3", "productivity-module-3", "efficiency-module-3", "quality-module-3" }
  for _, mod_name in ipairs(probe_modules) do
    module_effects[mod_name] = {}
    for _, q in ipairs(qualities) do
      local machine = probe_surface.create_entity({
        name = "assembling-machine-3", position = { 0, 0 }, force = "player", quality = "normal"
      })
      local inv = machine.get_module_inventory()
      inv[1].set_stack({ name = mod_name, count = 1, quality = q })
      local eff = machine.effects
      local speed_val = eff.speed or 0
      local prod_val = eff.productivity or 0
      local cons_val = eff.consumption or 0
      local poll_val = eff.pollution or 0
      local qual_val = eff.quality or 0
      module_effects[mod_name][q] = {
        speed = speed_val,
        productivity = prod_val,
        consumption = cons_val,
        pollution = poll_val,
        quality = qual_val
      }
      machine.destroy()
    end
  end

  local entity_probes = {}
  for _, q in ipairs(qualities) do
    local p_asm = prototypes.entity["assembling-machine-3"]
    local p_med = prototypes.entity["medium-electric-pole"]
    local p_sub = prototypes.entity["substation"]
    local p_bcn = prototypes.entity["beacon"]
    local p_bio = prototypes.entity["biolab"]
    local p_arm = prototypes.entity["stack-inserter"]
    local m_asm = probe_surface.create_entity({ name = "assembling-machine-3", position = { 10, 0 }, force = "player", quality = q })
    local m_bcn = probe_surface.create_entity({ name = "beacon", position = { 16, 0 }, force = "player", quality = q })
    local m_bio = probe_surface.create_entity({ name = "biolab", position = { 24, 0 }, force = "player", quality = q })
    local m_arm = probe_surface.create_entity({ name = "stack-inserter", position = { 30, 0 }, force = "player", quality = q })
    entity_probes[q] = {
      assemblerCraftingSpeed = p_asm.get_crafting_speed(q),
      assemblerEntitySpeed = m_asm.crafting_speed,
      mediumPoleSupply = p_med.get_supply_area_distance(q),
      mediumPoleWire = p_med.get_max_wire_distance(q),
      substationSupply = p_sub.get_supply_area_distance(q),
      substationWire = p_sub.get_max_wire_distance(q),
      beaconDistributionEffectivity = p_bcn.distribution_effectivity + prototypes.quality[q].level * p_bcn.distribution_effectivity_bonus_per_quality_level,
      beaconEnergyUsagePerTick = p_bcn.get_max_energy_usage(q),
      beaconSupplyArea = p_bcn.get_supply_area_distance(q),
      beaconPrototypeDistribution = m_bcn.prototype.distribution_effectivity,
      biolabSpeed = p_bio.get_researching_speed(q),
      biolabDrainPercent = p_bio.science_pack_drain_rate_percent,
      stackInserterRotationSpeed = p_arm.get_inserter_rotation_speed(q),
      stackInserterExtensionSpeed = p_arm.get_inserter_extension_speed(q)
    }
    m_asm.destroy()
    m_bcn.destroy()
    m_bio.destroy()
    m_arm.destroy()
  end

  local blueprint_entities = {}
  local inv = game.create_inventory(1)
  local st = inv[1]
  st.set_stack({ name = "blueprint" })
  st.create_blueprint({ surface = surface, force = "player", area = { { -4, -4 }, { 22, 14 } }, include_entities = true, include_modules = true })
  local bp_entities = st.get_blueprint_entities()
  inv.destroy()

  blueprint_set(set, surface, { { -4, -4 }, { 22, 14 } }, { label = "fbs-stage13-quality" })
  result.qualityProbes = {
    moduleEffects = module_effects,
    entityProbes = entity_probes,
    blueprintEntities = bp_entities,
    placed = {
      assembler = asm and asm.quality.name or nil,
      beacon = bcn and bcn.quality.name or nil,
      mediumPole = med_pole and med_pole.quality.name or nil,
      substation = sub_pole and sub_pole.quality.name or nil,
      splitter = spl and spl.quality.name or nil,
      stackInserter = arm and arm.quality.name or nil,
      biolab = bio and bio.quality.name or nil
    }
  }
end

local function inserter_filter()
  local set = "inserter-filter"
  local surface = new_surface("fbs-" .. set)
  local arm = at(set, surface, "bulk-inserter", 0, 0)
  if arm then
    arm.set_filter(1, "iron-ore")
    arm.use_filters = true
  end
  blueprint_set(set, surface, { { -1, -1 }, { 2, 2 } }, { label = "fbs-stage13-inserter-filter" })
end

-- Space platform: hub with a request, tiles, thruster, two collectors, turret, belt and schedule.
local function platform_set()
  local set = "platform"
  local force = game.forces.player
  force.unlock_space_platforms()
  local platform = force.create_space_platform({ name = "fbs-platform", planet = "nauvis", starter_pack = "space-platform-starter-pack" })
  platform.apply_starter_pack(true)
  local surface = platform.surface
  surface.request_to_generate_chunks({ 0, 0 }, 3)
  surface.force_generate_chunk_requests()
  -- Foundation of 12 × 25 tiles around the hub; the rest of the starting set is removed.
  local x1, y1, x2, y2 = -6, -12, 5, 12
  local tiles, drop = {}, {}
  for x = x1, x2 do
    for y = y1, y2 do tiles[#tiles + 1] = { name = "space-platform-foundation", position = { x, y } } end
  end
  surface.set_tiles(tiles, true)
  for _, tile in pairs(surface.find_tiles_filtered({ name = "space-platform-foundation" })) do
    local p = tile.position
    if p.x < x1 or p.x > x2 or p.y < y1 or p.y > y2 then drop[#drop + 1] = { name = "empty-space", position = p } end
  end
  surface.set_tiles(drop, true)
  at(set, surface, "thruster", -2, 8)
  at(set, surface, "asteroid-collector", -6, -13)
  at(set, surface, "asteroid-collector", 4, -7, defines.direction.east)
  at(set, surface, "gun-turret", 2, -12)
  at(set, surface, "cargo-bay", -4, 4)
  at(set, surface, "transport-belt", 1, 5, defines.direction.west)
  local hub = platform.hub
  local section = hub.get_logistic_sections().add_section()
  section.active = true
  section.set_slot(1, { value = { name = "firearm-magazine", quality = "normal" }, min = 400, import_from = "nauvis" })
  local function waits()
    return {
      { type = "all_requests_satisfied", compare_type = "and" },
      { type = "time", compare_type = "and", ticks = 1800 },
      { type = "item_count", compare_type = "and",
        condition = { first_signal = { type = "item", name = "firearm-magazine" }, comparator = ">", constant = 400 } }
    }
  end
  platform.schedule = { current = 1, records = {
    { station = "nauvis", wait_conditions = waits() },
    { station = "vulcanus", wait_conditions = { { type = "inactivity", compare_type = "and", ticks = 300 } } }
  } }
  blueprint_set(set, surface, { { x1 - 1, y1 - 1 }, { x2 + 2, y2 + 1 } }, { label = "fbs-stage14-platform", trains = true, tiles = true })
  local probe = { weight = platform.weight, sizes = {}, worldTiles = {} }
  for _, tile in pairs(surface.find_tiles_filtered({ name = "space-platform-foundation" })) do
    probe.worldTiles[#probe.worldTiles + 1] = { tile.position.x, tile.position.y }
  end
  for name, proto in pairs(prototypes.entity) do
    if proto.type:find("turret") or proto.type == "wall" then probe.sizes[name] = { proto.tile_width, proto.tile_height } end
  end
  local collector = prototypes.entity["asteroid-collector"]
  probe.collectorKW = {
    passive = collector.passive_energy_usage * 60 / 1000, arm = collector.arm_energy_usage * 60 / 1000,
    max = collector.get_max_energy_usage() * 60 / 1000
  }
  result.platformProbe = probe
end

-- Heavy ship armament: collector filter, turret target lists, railguns of two directions.
local function heavy_set()
  local set = "heavy"
  local force = game.forces.player
  force.unlock_space_platforms()
  local platform = force.create_space_platform({ name = "fbs-heavy", planet = "nauvis", starter_pack = "space-platform-starter-pack" })
  platform.apply_starter_pack(true)
  local surface = platform.surface
  surface.request_to_generate_chunks({ 0, 0 }, 3)
  surface.force_generate_chunk_requests()
  local tiles = {}
  for x = -12, 11 do
    for y = -12, 11 do tiles[#tiles + 1] = { name = "space-platform-foundation", position = { x, y } } end
  end
  surface.set_tiles(tiles, true)
  local chunks = at(set, surface, "asteroid-collector", -11, -13)
  chunks.set_filter(1, "promethium-asteroid-chunk")
  chunks.set_filter(2, "metallic-asteroid-chunk")
  at(set, surface, "asteroid-collector", 10, -4, defines.direction.east)
  local function aim(entity, targets, only)
    for i, name in ipairs(targets) do entity.set_priority_target(i, name) end
    if only then entity.ignore_unprioritised_targets = true end
  end
  aim(at(set, surface, "gun-turret", -6, -12), { "medium-metallic-asteroid", "small-metallic-asteroid" }, false)
  aim(at(set, surface, "gun-turret", -4, -12), {}, true)
  at(set, surface, "gun-turret", -2, -12)
  aim(at(set, surface, "rocket-turret", 0, -12), { "big-metallic-asteroid", "big-carbonic-asteroid", "big-oxide-asteroid" }, true)
  aim(at(set, surface, "railgun-turret", 3, -12), { "huge-promethium-asteroid" }, true)
  at(set, surface, "railgun-turret", 7, 0, defines.direction.east)
  blueprint_set(set, surface, { { -13, -14 }, { 14, 12 } }, { label = "fbs-stage14-heavy" })
end

local builders = { heavy = heavy_set, platform = platform_set, robots = robots, rails = rails, train = train, mining = mining, energy = energy, circuit = circuit, signals = signals, ["rail-geometry"] = rail_geometry, ["train-limit"] = train_limit, ["block-cap"] = block_cap, quality = quality_set, ["inserter-filter"] = inserter_filter }

local function finish()
  script.on_event(defines.events.on_tick, nil)
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.finish_test(#result.errors == 0)
end

local started = false

local function run()
  if not started then
    started = true
    game.forces.player.research_all_technologies()
    for _, id in ipairs(job.sets) do
      local ok, message = xpcall(builders[id], debug.traceback)
      if not ok then result.errors[#result.errors + 1] = message end
    end
  end
  if arrived() and (not circuit_check or circuit_step()) then finish() end
end

script.on_event(defines.events.on_tick, function()
  local ok, message = xpcall(run, debug.traceback)
  if not ok then
    script.on_event(defines.events.on_tick, nil)
    helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = message }), false)
    script.finish_test(false)
  end
end)
