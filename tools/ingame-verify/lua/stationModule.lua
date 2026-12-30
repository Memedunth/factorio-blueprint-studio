-- Station module stand: Factorio 2.1.25 headless, base mod only.
--
-- A 3×3 cell field: one closed block holds the module, the others stations from which trains bring raw materials and to
-- which they take the product. The script pastes cells and module as separate blueprints, as a player does, and checks
-- losses and power. Trains then run a real schedule; the script only fills supplier chests, empties receiver ones, fuels.

local job = require("job")

local MINUTE = 3600
local SAMPLE_TICKS = 30
local REFILL_TICKS = 30
local FUEL_TICKS = 1800
local CAR_PITCH = 7
-- Locomotive at a stop: center 3 tiles behind the stop's center and 2 to its left.
local STOP_BACK, STOP_SIDE = 3, 2
-- Farther than this many tiles from the axis between the two tracks there is no main track any more.
local MAIN_REACH = 6
local VECTOR = { [0] = { 0, -1 }, [4] = { 1, 0 } }
local RAIL_NAMES = { ["straight-rail"] = true, ["half-diagonal-rail"] = true, ["curved-rail-a"] = true, ["curved-rail-b"] = true }
local STATE_NAME = {}
for name, value in pairs(defines.train_state) do STATE_NAME[value] = name end

local st

local function priority(name)
  if RAIL_NAMES[name] then return 0 end
  if name == "train-stop" or name == "rail-signal" or name == "rail-chain-signal" then return 1 end
  return 2
end

-- Places a blueprint with absolute snapping into the grid cell containing `position` and revives the ghosts at once.
-- `forced`: what cannot be placed because the spot is taken is skipped (module signal on a cell signal, `replace_signals`).
local function paste(text, position, forced)
  local inv = game.create_inventory(1)
  local code = inv[1].import_stack(text)
  if code ~= 0 or not inv[1].valid_for_read then error("IMPORT_FAILED: import_stack returned " .. tostring(code)) end
  local ghosts = inv[1].build_blueprint({
    surface = st.surface, force = st.force, position = position, build_mode = forced and defines.build_mode.forced or defines.build_mode.normal,
    skip_fog_of_war = false
  })
  inv.destroy()
  local valid = {}
  for _, ghost in ipairs(ghosts) do if ghost.valid then valid[#valid + 1] = ghost end end
  ghosts = valid
  table.sort(ghosts, function(a, b)
    local pa, pb = priority(a.ghost_name), priority(b.ghost_name)
    if pa ~= pb then return pa < pb end
    return a.unit_number < b.unit_number
  end)
  local built, corner = {}, { math.huge, math.huge }
  local names = {}
  for index, ghost in ipairs(ghosts) do names[index] = { name = ghost.ghost_name, position = ghost.position } end
  for index, ghost in ipairs(ghosts) do
    -- In forced mode a ghost may go when the one before it is built.
    local entity
    if ghost.valid then _, entity = ghost.revive({ raise_revive = false }) end
    -- A ghost that went may have been built together with the one before it (the other end of an underground belt).
    if not entity and not ghost.valid then
      entity = st.surface.find_entities_filtered({ name = names[index].name, position = names[index].position, force = st.force })[1]
    end
    if not entity then
      st.unbuilt = st.unbuilt or {}
      st.unbuilt[#st.unbuilt + 1] = names[index].name .. " " .. serpent.line(names[index].position)
    end
    if entity then
      built[#built + 1] = entity
      corner = { math.min(corner[1], entity.position.x), math.min(corner[2], entity.position.y) }
    end
  end
  return built, corner
end

-- A module signal on the spot of a cell signal (a chain signal before the stop stacker) replaces it the way a player puts
-- one signal over another (fast replace). Returns the placed signals; a signal that cannot be replaced so is an error.
local function replace_signals(list)
  local placed = {}
  for _, spec in ipairs(list or {}) do
    local target = { name = spec.name, position = spec.position, direction = spec.direction, force = st.force }
    if not st.surface.can_fast_replace(target) then error("NO_FAST_REPLACE " .. spec.name .. " at " .. serpent.line(spec.position)) end
    target.fast_replace, target.spill, target.raise_built = true, false, false
    local signal = st.surface.create_entity(target)
    if not signal then error("REPLACE_FAILED " .. spec.name) end
    placed[#placed + 1] = signal
  end
  return placed
end

local function copper(pole)
  return pole.get_wire_connector(defines.wire_connector_id.pole_copper, true)
end

local function networks(entities)
  local seen, first = {}, {}
  for _, entity in ipairs(entities) do
    if entity.valid and entity.type == "electric-pole" and not seen[entity.electric_network_id] then
      seen[entity.electric_network_id] = true
      first[#first + 1] = entity
    end
  end
  return first
end

local function loose_signals(entities)
  local count = 0
  for _, entity in ipairs(entities) do
    if entity.valid and (entity.type == "rail-signal" or entity.type == "rail-chain-signal") and #entity.get_connected_rails() == 0 then count = count + 1 end
  end
  return count
end

local function inside(position, area)
  return position.x > area[1] and position.x < area[3] and position.y > area[2] and position.y < area[4]
end

-- Chests or tanks of a station in the field outside the module.
local function find_store(entities, depot)
  local store = {}
  for _, entity in ipairs(entities) do
    if (entity.type == "container" or entity.type == "storage-tank") and inside(entity.position, depot.area) then store[#store + 1] = entity end
  end
  if #store == 0 then error("NO_STORE " .. depot.station) end
  return store
end

-- Blocked output (`job.block`, ticks after the start): the receivers of the product keep what they got, so their chests fill
-- up and the trains of the product cannot unload until the block ends.
local function blocked()
  local block = job.block
  return block and st.now >= block.from and st.now < block.from + block.ticks
end

local function refill()
  local completed = false
  for _, depot in ipairs(st.depots) do
    local spec = depot.spec
    if spec.mode == "unload" and spec.item == job.product and blocked() then
      -- The receiver is full while the output is blocked: the stand fills its chests (not counted as delivered).
      for _, chest in ipairs(depot.store) do depot.filler = (depot.filler or 0) + chest.insert({ name = spec.item, count = 1000000 }) end
    elseif spec.mode == "unload" then
      local received = 0
      for _, chest in ipairs(depot.store) do
        local inventory = chest.get_inventory(defines.inventory.chest)
        received = received + inventory.get_item_count(spec.item)
        inventory.clear()
      end
      received = math.max(0, received - (depot.filler or 0))
      depot.filler = 0
      st.delivered = st.delivered + received
      -- After an empty train leaves, inserters still bring the last stack into the chests.
      if received > 0 or depot.stop.get_stopped_train() then
        depot.pending = (depot.pending or 0) + received
        depot.clear_ticks = 0
      elseif (depot.pending or 0) > 0 then
        depot.clear_ticks = depot.clear_ticks + REFILL_TICKS
        if depot.clear_ticks >= 60 then
          st.completed = st.completed + depot.pending
          st.trips = st.trips + 1
          depot.pending = 0
          completed = true
        end
      end
    elseif spec.fluid then
      local tank = depot.store[1]
      local level = tank.get_fluid_segment_fluid(1)
      local room = tank.get_fluid_segment_capacity(1) - (level and level.amount or 0)
      if room > 1 then tank.add_fluid_segment_fluid(1, { name = spec.item, amount = room }) end
    else
      for _, chest in ipairs(depot.store) do chest.insert({ name = spec.item, count = 1000000 }) end
    end
  end
  return completed
end

local function load_of(train, route)
  if route.fluid then return train.get_fluid_count(route.item) end
  return train.get_item_count(route.item)
end

local function spawn(stop, route)
  local v = VECTOR[stop.direction]
  if not v then error("STOP_DIRECTION " .. stop.backer_name) end
  local x = stop.position.x - v[1] * STOP_BACK + v[2] * STOP_SIDE
  local y = stop.position.y - v[2] * STOP_BACK - v[1] * STOP_SIDE
  local first
  for i = 0, job.wagons do
    local car = st.surface.create_entity({
      name = i == 0 and "locomotive" or route.fluid and "fluid-wagon" or "cargo-wagon",
      position = { x - v[1] * CAR_PITCH * i, y - v[2] * CAR_PITCH * i }, orientation = stop.direction / 16, force = st.force
    })
    if not car then error("TRAIN_NOT_BUILT at " .. stop.backer_name) end
    first = first or car
  end
  first.get_fuel_inventory().insert({ name = job.fuel, count = 50 })
  if #first.train.carriages ~= job.wagons + 1 then error("TRAIN_NOT_COUPLED at " .. stop.backer_name) end
  return first
end

local function setup(tick)
  game.map_settings.pollution.enabled = false
  st = { t0 = tick, now = 0, force = game.forces.player, trains = {}, depots = {}, banks = {}, stations = {}, windows = {}, delivered = 0, no_path = 0, module_stops = {}, changes = {},
    main = { ticks = 0 }, siding = { ticks = 0 }, completed = 0, trips = 0 }
  st.force.enable_all_recipes()
  st.force.inserter_stack_size_bonus = job.research.inserterStackSizeBonus
  st.force.bulk_inserter_capacity_bonus = job.research.bulkInserterCapacityBonus
  st.force.train_braking_force_bonus = 1
  st.surface = game.create_surface("station-module", { width = 2000, height = 2000 })
  st.surface.generate_with_lab_tiles = true
  st.surface.always_day = true
  local size = job.columns * job.pitch
  for cx = -2, math.floor(size / 32) + 2 do
    for cy = -2, math.floor(size / 32) + 2 do st.surface.request_to_generate_chunks({ cx * 32 + 16, cy * 32 + 16 }, 0) end
  end
  st.surface.force_generate_chunk_requests()

  local player_built = {}
  for row = 0, job.rows - 1 do
    for column = 0, job.columns - 1 do
      for _, entity in ipairs(paste(job.cell, { (column + 0.5) * job.pitch, (row + 0.5) * job.pitch })) do player_built[#player_built + 1] = entity end
    end
  end
  local module, corner = paste(job.module, job.moduleAt, job.replace ~= nil)
  for _, signal in ipairs(replace_signals(job.replace)) do module[#module + 1] = signal end
  st.field = { built = #player_built, expected = job.cellCount * job.rows * job.columns }
  st.module = { built = #module, expected = job.moduleCount, corner = corner }
  for _, entity in ipairs(module) do player_built[#player_built + 1] = entity end
  local grid = networks(player_built)
  st.module.networks = #grid
  st.module.looseSignals = loose_signals(player_built)
  local depots = paste(job.depots, { 1, 1 }, job.depotReplace ~= nil)
  for _, signal in ipairs(replace_signals(job.depotReplace)) do depots[#depots + 1] = signal end
  st.depotsBuilt = { built = #depots, expected = job.depotCount }

  -- Power and electric networks of stations outside the module are the stand's business.
  local source = st.surface.create_entity({ name = "electric-energy-interface", position = { -20, -20 }, force = st.force })
  source.electric_buffer_size = 1e9
  source.power_production = 1e9
  local feeder = st.surface.create_entity({ name = "medium-electric-pole", position = { -17.5, -19.5 }, force = st.force, auto_connect = false })
  if not copper(feeder).connect_to(copper(grid[1]), false, defines.wire_origin.script) then error("FEEDER_NOT_WIRED") end
  for _, pole in ipairs(networks(depots)) do
    if pole.electric_network_id ~= feeder.electric_network_id then copper(feeder).connect_to(copper(pole), false, defines.wire_origin.script) end
  end

  local stops = {}
  for _, list in ipairs({ module, depots }) do
    for _, entity in ipairs(list) do
      if entity.type == "train-stop" then
        if not entity.connected_rail then error("STOP_WITHOUT_RAIL " .. entity.backer_name) end
        stops[#stops + 1] = entity
        -- Train limits come from the blueprints only (2026-12-20): the stand sets none.
        if not st.stations[entity.backer_name] then
          st.stations[entity.backer_name] = { visits = 0, moved = 0, dwell = 0, longest = 0, wait = 0, shortestChange = -1 }
        end
      end
    end
  end
  for _, spec in ipairs(job.depotStations) do
    local depot = { spec = spec, store = find_store(depots, spec) }
    st.depots[#st.depots + 1] = depot
    for _, stop in ipairs(stops) do
      if stop.backer_name == spec.station and math.abs(stop.position.x - spec.stop[1]) < 0.1 and math.abs(stop.position.y - spec.stop[2]) < 0.1 then depot.stop = stop end
    end
    if not depot.stop then error("NO_STOP " .. spec.station) end
  end
  for index, bank in ipairs(job.banks) do st.banks[index] = { spec = bank, store = find_store(module, bank) } end
  st.stores, st.levels, st.visits = {}, {}, {}
  for index, spec in ipairs(job.stores or {}) do st.stores[index] = { spec = spec, store = find_store(module, spec) } end
  refill()
  for _, route in ipairs(job.routes) do st.module_stops[route.records[2].station] = true end
  for index, depot in ipairs(st.depots) do
    local route = job.routes[depot.spec.route]
    local loco = spawn(depot.stop, route)
    st.trains[index] = { loco = loco, route = route, since = 0 }
    loco.train.schedule = { current = 1, records = route.records }
    loco.train.manual_mode = false
  end
  -- Stops of the module: the stand only reads how many trains head for them at once (the cap of the blueprint).
  st.capped = {}
  for _, entity in ipairs(module) do
    if entity.type == "train-stop" then st.capped[#st.capped + 1] = entity end
  end
  st.cap_peak = 0
  st.main_samples = {}
  st.stacks = {}
  for _, item in ipairs(job.items) do st.stacks[item] = prototypes.item[item].stack_size end
  st.produced = st.force.get_item_production_statistics(st.surface)
end

local function finish(t)
  local trains = {}
  for _, rec in ipairs(st.trains) do
    local p = rec.loco.valid and rec.loco.position or { x = 0, y = 0 }
    trains[#trains + 1] = { item = rec.route.item, x = p.x, y = p.y, state = rec.loco.valid and STATE_NAME[rec.loco.train.state] or "lost" }
  end
  helpers.write_file(job.outputFile, helpers.table_to_json({
    factorioVersion = script.active_mods.base, ticks = t, field = st.field, module = st.module, depots = st.depotsBuilt, windows = st.windows,
    stations = st.stations, trains = trains, longestOnMain = st.main, longestOnSiding = st.siding, noPath = st.no_path, died = st.died,
    itemStacks = st.stacks, changes = st.changes, firstDelivery = st.first_delivery, lastDelivery = st.last_delivery,
    visits = st.visits, levels = st.levels, capPeak = st.cap_peak, unbuilt = st.unbuilt, mainSamples = st.main_samples
  }), false)
  st.done = true
  script.finish_test(true)
end

local function near_axis(value, axis)
  local offset = (value - axis + job.pitch / 2) % job.pitch - job.pitch / 2
  return math.abs(offset) <= MAIN_REACH
end

local function sample(t)
  for index, rec in ipairs(st.trains) do
    if not rec.loco.valid then st.died = true return finish(t) end
    local train = rec.loco.train
    local stop = train.state == defines.train_state.wait_station and train.station or nil
    local name = stop and stop.backer_name
    if rec.at and rec.at ~= name then
      local station = st.stations[rec.at]
      local dwell = t - rec.arrived
      local moved = math.abs(load_of(train, rec.route) - rec.load)
      station.visits, station.dwell, station.longest = station.visits + 1, station.dwell + dwell, math.max(station.longest, dwell)
      station.moved = station.moved + moved
      st.visits[#st.visits + 1] = { train = index, station = rec.at, arrived = rec.arrived, left = t, moved = moved,
        waitMain = rec.wait_main or 0, waitMainBlock = rec.wait_main_block or 0, waitSiding = rec.wait_siding or 0, waitFull = rec.wait_full or 0 }
      rec.wait_main, rec.wait_main_block, rec.wait_siding, rec.wait_full = 0, 0, 0, 0
      station.left = t
      if st.module_stops[rec.at] then st.left = t end
      rec.at = nil
    end
    if stop then
      if not rec.at then
        rec.at, rec.arrived, rec.load = name, t, load_of(train, rec.route)
        -- The train was already waiting behind when someone freed the module's siding: train change time.
        if st.module_stops[name] and rec.queued and st.left and st.left >= rec.queued then st.changes[#st.changes + 1] = t - st.left end
        rec.queued = nil
        local station = st.stations[name]
        if station.left and (station.shortestChange < 0 or t - station.left < station.shortestChange) then station.shortestChange = t - station.left end
      end
      rec.since = t
    else
      if train.state == defines.train_state.no_path then st.no_path = st.no_path + 1 end
      local p = rec.loco.position
      if rec.x ~= p.x or rec.y ~= p.y then rec.x, rec.y, rec.since = p.x, p.y, t end
      local place = (near_axis(p.x, job.axis[1]) or near_axis(p.y, job.axis[2])) and st.main or st.siding
      if train.state == defines.train_state.wait_signal and place == st.siding then rec.queued = rec.queued or t end
      if train.state == defines.train_state.wait_signal then
        -- Where the train is heading: a stop of the module (a wait that the block may cause) or a depot of the stand.
        local schedule = train.schedule
        local record = schedule and schedule.records[schedule.current]
        local heading = record and record.station
        local to_block = heading ~= nil and st.module_stops[heading] == true
        if place == st.main then
          rec.wait_main = (rec.wait_main or 0) + SAMPLE_TICKS
          if to_block then rec.wait_main_block = (rec.wait_main_block or 0) + SAMPLE_TICKS end
        else
          rec.wait_siding = (rec.wait_siding or 0) + SAMPLE_TICKS
        end
        -- Where a train waited on the main line after warmup: the train, its position, the signal it waits at and where it heads.
        if place == st.main and t >= job.warmupMinutes * MINUTE and #st.main_samples < 200 then
          local signal = train.signal
          st.main_samples[#st.main_samples + 1] = { tick = t, train = index, x = p.x, y = p.y, heading = heading, toBlock = to_block,
            signal = signal and signal.valid and { name = signal.name, x = signal.position.x, y = signal.position.y } or nil }
        end
      elseif train.state == defines.train_state.destination_full then
        rec.wait_full = (rec.wait_full or 0) + SAMPLE_TICKS
      end
      if t - rec.since > place.ticks then
        place.ticks, place.x, place.y, place.item, place.state = t - rec.since, p.x, p.y, rec.route.item, STATE_NAME[train.state]
      end
    end
  end
end

-- The largest difference between the chest contents of one module station.
local function spread()
  for _, bank in ipairs(st.banks) do
    local low, high = math.huge, 0
    for _, chest in ipairs(bank.store) do
      local count = chest.get_item_count(bank.spec.item)
      low, high = math.min(low, count), math.max(high, count)
    end
    local station = st.stations[bank.spec.station]
    station.spread = math.max(station.spread or 0, high - low)
  end
end

-- Two equal trip phases: after unloading. Count only what reached the receiver chests.
local function delivery(t)
  local buffered = 0
  for _, bank in ipairs(st.banks) do
    if bank.spec.item == job.product then
      for _, chest in ipairs(bank.store) do buffered = buffered + chest.get_item_count(job.product) end
    end
  end
  local row = { tick = t, delivered = st.completed, trips = st.trips, buffered = buffered,
    produced = st.produced.get_input_count(job.product) }
  if not st.first_delivery then
    st.first_delivery = row
  elseif t - st.first_delivery.tick >= (job.minutes - job.warmupMinutes) * MINUTE then
    st.last_delivery = row
  end
end

-- Most trains that head for or stand at the stops of the module at once, read every tick (`LuaEntity.trains_count`).
local function cap_peak()
  local total = 0
  for _, stop in ipairs(st.capped) do total = total + stop.trains_count end
  if total > st.cap_peak then st.cap_peak = total end
end

local function step(event)
  if not st then return setup(event.tick) end
  if st.done then return end
  cap_peak()
  local t = event.tick - st.t0
  st.now = t
  if t % REFILL_TICKS == 0 and refill() and t >= job.warmupMinutes * MINUTE then delivery(t) end
  if t % FUEL_TICKS == 0 then
    for _, rec in ipairs(st.trains) do if rec.loco.valid then rec.loco.get_fuel_inventory().insert({ name = job.fuel, count = 50 }) end end
  end
  if t % SAMPLE_TICKS == 0 then
    sample(t)
    spread()
  end
  if t % MINUTE == 0 and #st.stores > 0 then
    local amounts = {}
    for index, bank in ipairs(st.stores) do
      local sum = 0
      for _, store in ipairs(bank.store) do
        sum = sum + (bank.spec.fluid and store.get_fluid_count(bank.spec.item) or store.get_item_count(bank.spec.item))
      end
      amounts[index] = math.floor(sum)
    end
    st.levels[#st.levels + 1] = { tick = t, amounts = amounts }
  end
  if st.done then return end
  if t <= job.minutes * MINUTE and (t % (job.windowMinutes * MINUTE) == 0 or t == job.minutes * MINUTE) then
    st.windows[#st.windows + 1] = { produced = st.produced.get_input_count(job.product), delivered = st.delivered }
  end
  if st.last_delivery or t >= job.limitTicks then finish(t) end
end

script.on_event(defines.events.on_tick, function(event)
  if st and st.done then return end
  local ok, message = xpcall(step, debug.traceback, event)
  if not ok then
    st = st or {}
    st.done = true
    helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = "SCRIPT_ERROR", message = message }), false)
    script.finish_test(false)
  end
end)
