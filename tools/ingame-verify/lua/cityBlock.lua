-- City block skeleton stand: Factorio 2.1.25 headless, base mod only.
--
-- The script places one cell blueprint into every field cell separately, as a player does, and checks the result:
-- losses, signals, duplicates, rail connectivity and the electric network. Then it adds access tracks with stations to the closed blocks
-- and releases a fixed number of trains: after a stop a train goes to a random free station of another block.

local job = require("job")

local MINUTE = 3600
local SAMPLE_TICKS = 30
local STUCK_TICKS = 7200
local DWELL_TICKS = 300
local HALF_CAR = 3
local CAR_PITCH = 7
local FOREVER = 2000000000
local LCG_MODULUS = 2147483647
local VECTOR = { [0] = { 0, -1 }, [4] = { 1, 0 }, [8] = { 0, 1 }, [12] = { -1, 0 } }
local RAIL_NAMES = { ["straight-rail"] = true, ["half-diagonal-rail"] = true, ["curved-rail-a"] = true, ["curved-rail-b"] = true }
local STATE_NAME = {}
for name, value in pairs(defines.train_state) do STATE_NAME[value] = name end

local st

local function priority(name)
  if RAIL_NAMES[name] then return 0 end
  if name == "train-stop" or name == "rail-signal" or name == "rail-chain-signal" then return 1 end
  return 2
end

-- Places a blueprint with absolute snapping into the grid cell that point `position` belongs to, and revives the ghosts right away.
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
  local built = {}
  for _, ghost in ipairs(ghosts) do
    local _, entity = ghost.revive({ raise_revive = false })
    if entity then built[#built + 1] = entity end
  end
  return built, #ghosts
end

local function rail_components(rails)
  local seen, count = {}, 0
  for _, first in ipairs(rails) do
    if not seen[first.unit_number] then
      count = count + 1
      local stack = { first }
      seen[first.unit_number] = true
      while #stack > 0 do
        local rail = table.remove(stack)
        for _, side in pairs({ defines.rail_direction.front, defines.rail_direction.back }) do
          for _, turn in pairs({
            defines.rail_connection_direction.left, defines.rail_connection_direction.straight, defines.rail_connection_direction.right
          }) do
            local other = rail.get_connected_rail({ rail_direction = side, rail_connection_direction = turn })
            if other and not seen[other.unit_number] then
              seen[other.unit_number] = true
              stack[#stack + 1] = other
            end
          end
        end
      end
    end
  end
  return count
end

local function inspect(entities)
  local report = { built = #entities, attachedSignals = 0, unattachedSignals = 0, duplicates = 0, poles = 0, networks = 0, maxWires = 0 }
  local places, networks, rails = {}, {}, {}
  for _, entity in ipairs(entities) do
    local key = table.concat({ entity.name, entity.position.x, entity.position.y, entity.direction }, ":")
    if places[key] then report.duplicates = report.duplicates + 1 end
    places[key] = true
    if entity.type == "rail-signal" or entity.type == "rail-chain-signal" then
      local field = #entity.get_connected_rails() > 0 and "attachedSignals" or "unattachedSignals"
      report[field] = report[field] + 1
    elseif entity.type == "electric-pole" then
      report.poles = report.poles + 1
      if not networks[entity.electric_network_id] then
        networks[entity.electric_network_id] = true
        report.networks = report.networks + 1
      end
      report.maxWires = math.max(report.maxWires, entity.get_wire_connector(defines.wire_connector_id.pole_copper, true).real_connection_count)
    elseif RAIL_NAMES[entity.name] then
      rails[#rails + 1] = entity
    end
  end
  report.railComponents = rail_components(rails)
  return report
end

local function random(limit)
  st.seed = (st.seed * 16807) % LCG_MODULUS
  return st.seed % limit + 1
end

-- A random station that no train is heading to and none stands at.
local function dispatch(rec, t)
  local free = {}
  for _, station in ipairs(st.stations) do
    if not station.train then free[#free + 1] = station end
  end
  if #free == 0 then return end
  local goal = free[random(#free)]
  if rec.station then rec.station.train = nil end
  goal.train, rec.station, rec.arrived, rec.since = rec, goal, nil, t
  rec.train.schedule = {
    current = 1,
    records = { { station = goal.name, wait_conditions = { { type = "time", compare_type = "and", ticks = FOREVER } } } }
  }
  rec.train.manual_mode = false
end

local function spawn(place)
  local v = VECTOR[place.dir16]
  local cars, total = {}, job.train.front + job.train.wagons + job.train.rear
  for i = 1, total do
    local front, rear = i <= job.train.front, i > job.train.front + job.train.wagons
    local back = HALF_CAR + CAR_PITCH * (i - 1)
    cars[i] = st.surface.create_entity({
      name = (front or rear) and "locomotive" or "cargo-wagon", position = { place.x - v[1] * back, place.y - v[2] * back },
      orientation = rear and (place.dir16 / 16 + 0.5) % 1 or place.dir16 / 16, force = st.force
    })
    if not cars[i] then error("TRAIN_NOT_BUILT at " .. place.x .. "," .. place.y) end
    if front or rear then cars[i].get_fuel_inventory().insert({ name = job.fuel, count = 50 }) end
  end
  if #cars[1].train.carriages ~= total then error("TRAIN_NOT_COUPLED at " .. place.x .. "," .. place.y) end
  return cars[1].train
end

local function setup(tick)
  game.map_settings.pollution.enabled = false
  st = { t0 = tick, surface = nil, force = game.forces.player, seed = job.seed, trains = {}, stations = {}, trips = 0, longest = 0, no_path = 0, died = 0 }
  st.force.train_braking_force_bonus = 1
  st.surface = game.create_surface("city-block", { width = 2000, height = 2000 })
  st.surface.generate_with_lab_tiles = true
  local width, height = job.columns * job.pitch, job.rows * job.pitch
  for cx = -2, math.floor(width / 32) + 2 do
    for cy = -2, math.floor(height / 32) + 2 do st.surface.request_to_generate_chunks({ cx * 32 + 16, cy * 32 + 16 }, 0) end
  end
  st.surface.force_generate_chunk_requests()
  local all, ghosts = {}, 0
  for row = 0, job.rows - 1 do
    for column = 0, job.columns - 1 do
      local built, count = paste(job.cell, { (column + 0.5) * job.pitch, (row + 0.5) * job.pitch })
      ghosts = ghosts + count
      for _, entity in ipairs(built) do all[#all + 1] = entity end
    end
  end
  st.field = inspect(all)
  st.field.expected, st.field.ghosts = job.cellCount * job.rows * job.columns, ghosts
  local _, again = paste(job.cell, { 0.5 * job.pitch, 0.5 * job.pitch })
  st.field.pastedAgain = again
  -- The cells really stand on the grid: the top-left corner of the first one is at zero.
  local corner = { math.huge, math.huge }
  for _, entity in ipairs(all) do corner = { math.min(corner[1], entity.position.x), math.min(corner[2], entity.position.y) } end
  st.field.corner = corner
  if not job.sidings then return end
  local built = paste(job.sidings, { 1, 1 })
  st.sidings = inspect(built)
  st.sidings.expected = job.sidingCount
  for _, entity in ipairs(built) do
    if entity.type == "train-stop" then
      if not entity.connected_rail then error("STOP_WITHOUT_RAIL " .. entity.backer_name) end
      st.stations[#st.stations + 1] = { name = entity.backer_name, visits = 0 }
    end
  end
  table.sort(st.stations, function(a, b) return a.name < b.name end)
  for index, place in ipairs(job.starts) do
    local rec = { id = index, train = spawn(place), since = 0 }
    st.trains[index] = rec
    dispatch(rec, 0)
  end
end

local function finish(t)
  local visits = {}
  for _, station in ipairs(st.stations) do visits[#visits + 1] = { name = station.name, visits = station.visits } end
  helpers.write_file(job.outputFile, helpers.table_to_json({
    factorioVersion = script.active_mods.base, ticks = t, field = st.field, sidings = st.sidings, trains = #st.trains, trips = st.trips,
    visits = visits, longestStopTicks = st.longest, noPath = st.no_path, died = st.died, deadlock = st.deadlock
  }), false)
  st.done = true
  script.finish_test(true)
end

local function sample(t)
  for _, rec in ipairs(st.trains) do
    local train = rec.train
    if not train.valid then st.died = st.died + 1 return finish(t) end
    if train.state == defines.train_state.wait_station and train.station then
      if not rec.arrived then
        rec.arrived = t
        st.trips, rec.station.visits = st.trips + 1, rec.station.visits + 1
      end
      rec.since = t
      if t - rec.arrived >= DWELL_TICKS then dispatch(rec, t) end
    else
      if train.state == defines.train_state.no_path then st.no_path = st.no_path + 1 end
      local p = train.front_stock.position
      if rec.x ~= p.x or rec.y ~= p.y then rec.x, rec.y, rec.since = p.x, p.y, t end
      st.longest = math.max(st.longest, t - rec.since)
      if t - rec.since >= STUCK_TICKS and not st.deadlock then
        st.deadlock = { tick = t, trains = {} }
        for _, other in ipairs(st.trains) do
          local q = other.train.front_stock.position
          st.deadlock.trains[#st.deadlock.trains + 1] = { x = q.x, y = q.y, state = STATE_NAME[other.train.state], to = other.station.name, stopped = t - other.since }
        end
      end
    end
  end
end

local function step(event)
  if not st then return setup(event.tick) end
  if st.done then return end
  local t = event.tick - st.t0
  if #st.trains > 0 and t % SAMPLE_TICKS == 0 then sample(t) end
  if not st.done and (#st.trains == 0 or st.deadlock or t >= job.minutes * MINUTE) then finish(t) end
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
