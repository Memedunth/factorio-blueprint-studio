-- Train balance stand: Factorio 2.1.25 headless, base mod only.
--
-- A city-block field with stations in the blocks. The stations are real: the engine's chests, inserters, tanks and pumps.
-- The stand feeds loading stations exactly the planned flow, takes all that is unloaded and runs trains on the engine's
-- schedules. It measures delivery per window, fuel, trip times and every stop on the main track.

local job = require("job")

local SECOND = 60
local MINUTE = 3600
local HALF_CAR = 3
local CAR_PITCH = 7
local SPAWN_TICKS = 60
-- This long without movement on the main track is a jam already; the run goes on to see whether it clears.
local STUCK_TICKS = 36000
local NOTE_TICKS = 900
local RAIL_NAMES = { ["straight-rail"] = true, ["half-diagonal-rail"] = true, ["curved-rail-a"] = true, ["curved-rail-b"] = true }
local STATE_NAME = {}
for name, value in pairs(defines.train_state) do STATE_NAME[value] = name end

local st

local function priority(name)
  if RAIL_NAMES[name] then return 0 end
  if name == "train-stop" or name == "rail-signal" or name == "rail-chain-signal" then return 1 end
  return 2
end

local function paste(text, position)
  local inv = game.create_inventory(1)
  local code = inv[1].import_stack(text)
  if code ~= 0 or not inv[1].valid_for_read then error("IMPORT_FAILED: import_stack returned " .. tostring(code)) end
  local ghosts = inv[1].build_blueprint({
    surface = st.surface, force = st.force, position = position, build_mode = defines.build_mode.normal, skip_fog_of_war = false
  })
  inv.destroy()
  table.sort(ghosts, function(a, b)
    local pa, pb = priority(a.ghost_name), priority(b.ghost_name)
    if pa ~= pb then return pa < pb end
    return a.unit_number < b.unit_number
  end)
  local built = 0
  for _, ghost in ipairs(ghosts) do
    local _, entity = ghost.revive({ raise_revive = false })
    if entity then built = built + 1 end
  end
  return built
end

local function area_of(site) return { { site.x1, site.y1 }, { site.x2, site.y2 } } end

local function setup(tick)
  game.map_settings.pollution.enabled = false
  st = { t0 = tick, force = game.forces.player, trains = {}, sites = {}, pending = {}, stops = {}, trips = {}, windows = {}, visits = {}, notes = {},
    longest_main = 0, longest_full = 0, main_stops = 0, full_stops = 0, full_ticks = 0, main_ticks = 0, no_path = 0, dry = 0 }
  st.force.train_braking_force_bonus = job.brakingBonus
  st.force.inserter_stack_size_bonus = job.research.inserterStackSizeBonus
  st.force.bulk_inserter_capacity_bonus = job.research.bulkInserterCapacityBonus
  st.surface = game.create_surface("balance", { width = 2000, height = 2000 })
  st.surface.generate_with_lab_tiles = true
  local width, height = job.columns * job.pitch, job.rows * job.pitch
  for cx = -2, math.floor(width / 32) + 2 do
    for cy = -2, math.floor(height / 32) + 2 do st.surface.request_to_generate_chunks({ cx * 32 + 16, cy * 32 + 16 }, 0) end
  end
  st.surface.force_generate_chunk_requests()
  st.built = 0
  for row = 0, job.rows - 1 do
    for column = 0, job.columns - 1 do
      st.built = st.built + paste(job.cell, { (column + 0.5) * job.pitch, (row + 0.5) * job.pitch })
    end
  end
  st.built = st.built + paste(job.sidings, { 1, 1 })
  for index, site in ipairs(job.sites) do
    local rec = { site = site, rest = {}, refused = 0, delivered = 0, occupied = 0 }
    rec.chests = st.surface.find_entities_filtered({ area = area_of(site), type = "container" })
    rec.tanks = st.surface.find_entities_filtered({ area = area_of(site), type = "storage-tank" })
    rec.stop = st.surface.find_entities_filtered({ area = area_of(site), type = "train-stop" })[1]
    if not rec.stop or rec.stop.backer_name ~= site.station then error("STOP_MISSING " .. site.station) end
    if site.limit then rec.stop.trains_limit = site.limit end
    local power = st.surface.create_entity({ name = "electric-energy-interface", position = { site.powerX, site.powerY }, force = st.force })
    if not power then error("NO_POWER_PLACE " .. site.station) end
    power.electric_buffer_size = 1e9
    power.power_production = 1e7
    st.sites[index], st.stops[site.station] = rec, rec
  end
  for _, train in ipairs(job.trains) do st.pending[#st.pending + 1] = train end
end

-- Exactly the planned flow into chests or tanks; fractions of items carry over to the next second.
local function supply(rec, seconds, t)
  local site = rec.site
  if site.pausedFrom and t >= site.pausedFrom * MINUTE and t < site.pausedTo * MINUTE then return end
  if site.mode == "fuel" then
    for _, chest in ipairs(rec.chests) do
      local missing = 1000 - chest.get_item_count(site.resource)
      if missing > 0 then chest.insert({ name = site.resource, count = missing }) end
    end
  elseif site.mode == "load" then
    if site.kind == "fluid" then
      local rest = site.rate * seconds
      for _, tank in ipairs(rec.tanks) do
        if rest > 0 then rest = rest - tank.insert_fluid({ name = site.resource, amount = rest }) end
      end
      rec.refused = rec.refused + rest
    else
      -- Every chest gets an equal share: an imbalance between wagons would delay a full train.
      for index, chest in ipairs(rec.chests) do
        local due = (rec.rest[index] or 0) + site.rate * seconds / #rec.chests
        local count = math.floor(due + 1e-9)
        rec.rest[index] = due - count
        if count > 0 then rec.refused = rec.refused + count - chest.insert({ name = site.resource, count = count }) end
      end
    end
  elseif site.kind == "fluid" then
    for _, tank in ipairs(rec.tanks) do rec.delivered = rec.delivered + tank.extract_fluid({ name = site.resource, amount = 1e9 }) end
  else
    for _, chest in ipairs(rec.chests) do
      local count = chest.get_item_count(site.resource)
      if count > 0 then rec.delivered = rec.delivered + chest.remove_item({ name = site.resource, count = count }) end
    end
  end
end

local function spawn(plan, t)
  local length = CAR_PITCH * (plan.front + plan.wagons + plan.rear)
  local area = { { plan.x - 3, plan.y - 1 }, { plan.x + 3, plan.y + length + 1 } }
  if st.surface.count_entities_filtered({ area = area, type = { "locomotive", "cargo-wagon", "fluid-wagon" } }) > 0 then return false end
  local cars = {}
  for i = 1, plan.front + plan.wagons + plan.rear do
    local rear = i > plan.front + plan.wagons
    local engine = i <= plan.front or rear
    cars[i] = st.surface.create_entity({
      name = engine and "locomotive" or plan.wagon, position = { plan.x, plan.y + HALF_CAR + 0.5 + CAR_PITCH * (i - 1) },
      orientation = rear and 0.5 or 0, force = st.force
    })
    if not cars[i] then error("TRAIN_NOT_BUILT " .. plan.flow) end
    if engine then cars[i].get_fuel_inventory().insert({ name = job.fuel, count = job.startFuel }) end
  end
  local train = cars[1].train
  if #train.carriages ~= #cars then error("TRAIN_NOT_COUPLED " .. plan.flow) end
  train.schedule = { current = 1, records = plan.records }
  train.manual_mode = false
  st.trains[#st.trains + 1] = { train = train, cars = cars, plan = plan, since = t, left = t, waited = 0, min = math.huge }
  return true
end

local function fuel_of(car)
  local energy = car.burner.remaining_burning_fuel
  for _, item in ipairs(car.get_fuel_inventory().get_contents()) do energy = energy + item.count * prototypes.item[item.name].fuel_value end
  return energy / 1000000
end

local function inside(site, position)
  return position.x >= site.queueX1 and position.x <= site.queueX2 and position.y >= site.queueY1 and position.y <= site.queueY2
end

-- The wagon stands on the double track or in a junction, not on a siding.
-- A siding runs 4 tiles off the main track and its turn reaches into the junction square closer to the axes;
-- a wagon within the station's queue stands on the siding.
local function on_main(position)
  for _, site in ipairs(st.sites) do
    if inside(site.site, position) then return false end
  end
  local x = (position.x - job.axisX + job.pitch / 2) % job.pitch - job.pitch / 2
  local y = (position.y - job.axisY + job.pitch / 2) % job.pitch - job.pitch / 2
  x, y = math.abs(x), math.abs(y)
  -- The siding's corner reaches into the junction square, but the junction's own turns lie closer to the axes.
  return x < 5 or y < 5 or (x < 16 and y < 16 and math.min(x, y) < 9)
end


-- A train whose tail is already on the destination siding takes a place there.
local function is_full(rec)
  local count = 0
  for _, other in ipairs(st.trains) do
    if inside(rec.site, other.cars[#other.cars].position) then count = count + 1 end
  end
  return count >= rec.site.places
end

local function close_stop(rec, t)
  if not rec.main_since then return end
  local ticks = t - rec.main_since
  st.main_stops, st.main_ticks = st.main_stops + 1, st.main_ticks + ticks
  st.longest_main = math.max(st.longest_main, ticks)
  if rec.main_full then
    st.full_stops, st.full_ticks = st.full_stops + 1, st.full_ticks + ticks
    st.longest_full = math.max(st.longest_full, ticks)
  end
  rec.main_since, rec.main_full, rec.noted = nil, nil, nil
end

local function watch(rec, t)
  local train = rec.train
  local station = train.state == defines.train_state.wait_station and train.station
  if station then
    local name = station.backer_name
    if rec.at ~= name then
      if rec.from then
        local key = rec.from .. ">" .. name
        local trip = st.trips[key] or { from = rec.from, to = name, count = 0, ticks = 0, waited = 0, clean = 0, clean_ticks = 0 }
        st.trips[key] = trip
        local ticks = t - rec.left
        trip.count, trip.ticks, trip.waited = trip.count + 1, trip.ticks + ticks, trip.waited + rec.waited
        if not rec.slowed then trip.clean, trip.clean_ticks = trip.clean + 1, trip.clean_ticks + ticks end
      end
      rec.at, rec.arrived, rec.waited = name, t, 0
    end
  elseif rec.at then
    local visit = st.visits[rec.at] or { station = rec.at, count = 0, ticks = 0, longest = 0 }
    st.visits[rec.at] = visit
    visit.count, visit.ticks, visit.longest = visit.count + 1, visit.ticks + t - rec.arrived, math.max(visit.longest, t - rec.arrived)
    rec.from, rec.at, rec.left, rec.waited, rec.slowed = rec.at, nil, t, 0, false
  end
  -- Braking before a signal also delays the trip, even if the train did not stop.
  if train.state == defines.train_state.arrive_signal or train.state == defines.train_state.wait_signal then rec.slowed = true end
  if train.state == defines.train_state.no_path then st.no_path = st.no_path + 1 end
  if station or math.abs(train.speed) > 0.0001 then
    close_stop(rec, t)
    rec.since = t
    return
  end
  rec.waited = rec.waited + job.sampleTicks
  local main = false
  for _, car in ipairs(rec.cars) do main = main or on_main(car.position) end
  if not main then return close_stop(rec, t) end
  rec.main_since = rec.main_since or rec.since
  local goal = train.path_end_stop or (train.schedule and { backer_name = train.schedule.records[train.schedule.current].station })
  local target = goal and st.stops[goal.backer_name]
  if target and is_full(target) then rec.main_full = true end
  -- Where all trains are during a long stop: without this its cause is not visible.
  if t - rec.main_since >= NOTE_TICKS and not rec.noted and #st.notes < 5 then
    rec.noted = true
    local others = {}
    for index, other in ipairs(st.trains) do
      local p = other.cars[1].position
      others[index] = { x = p.x, y = p.y, state = STATE_NAME[other.train.state], to = other.train.schedule.records[other.train.schedule.current].station, here = other == rec }
    end
    st.notes[#st.notes + 1] = { tick = t, trains = others }
  end
  if t - rec.since > STUCK_TICKS and not st.deadlock then
    local p = rec.cars[1].position
    st.deadlock = { tick = t, x = p.x, y = p.y, state = STATE_NAME[train.state] }
  end
end

local function finish(t)
  local trips, visits, sites, fuel = {}, {}, {}, {}
  for _, trip in pairs(st.trips) do trips[#trips + 1] = trip end
  for _, visit in pairs(st.visits) do visits[#visits + 1] = visit end
  for index, rec in ipairs(st.sites) do
    sites[index] = { station = rec.site.station, delivered = rec.delivered, refused = rec.refused, occupied = rec.occupied / math.max(1, st.samples or 1) }
  end
  for index, rec in ipairs(st.trains) do fuel[index] = rec.min end
  helpers.write_file(job.outputFile, helpers.table_to_json({
    factorioVersion = script.active_mods.base, ticks = t, built = st.built, trains = #st.trains, lastSpawnTick = st.last_spawn, windows = st.windows,
    trips = trips, visits = visits, sites = sites, minFuelMJ = fuel, dryTicks = st.dry, noPath = st.no_path, deadlock = st.deadlock, notes = st.notes,
    mainStops = { count = st.main_stops, ticks = st.main_ticks, longest = st.longest_main },
    fullStops = { count = st.full_stops, ticks = st.full_ticks, longest = st.longest_full }
  }), false)
  st.done = true
  script.finish_test(true)
end

local function step(event)
  if not st then return setup(event.tick) end
  local t = event.tick - st.t0
  if t % SECOND == 0 then
    for _, rec in ipairs(st.sites) do supply(rec, 1, t) end
    for _, rec in ipairs(st.trains) do
      for _, car in ipairs(rec.cars) do
        if car.burner then
          local energy = fuel_of(car)
          rec.min = math.min(rec.min, energy)
          if energy <= 0 then st.dry = st.dry + SECOND end
        end
      end
    end
  end
  if t % SPAWN_TICKS == 0 and #st.pending > 0 then
    for index, plan in ipairs(st.pending) do
      if t >= plan.at and spawn(plan, t) then
        table.remove(st.pending, index)
        st.last_spawn = t
        break
      end
    end
  end
  if t % job.sampleTicks == 0 then
    st.samples = (st.samples or 0) + 1
    for _, rec in ipairs(st.sites) do if rec.stop.get_stopped_train() then rec.occupied = rec.occupied + 1 end end
    for _, rec in ipairs(st.trains) do watch(rec, t) end
  end
  if t % (10 * MINUTE) == 0 then
    local row = {}
    for index, rec in ipairs(st.sites) do row[index] = rec.delivered end
    st.windows[#st.windows + 1] = { tick = t, delivered = row }
  end
  if t >= job.minutes * MINUTE then
    for _, rec in ipairs(st.trains) do close_stop(rec, t) end
    finish(t)
  end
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
