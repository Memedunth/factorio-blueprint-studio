-- Import one book, including the schedules. Only the external stores and power are supplied by the stand.
-- Probe 15.0 (`multiConsumer.ts`): with `job.log` the field may have several product sinks (`job.sinks`), every train state,
-- visit and wait is logged, the run ends at `job.finish` and a stall writes a full dump instead of an error. Without it
-- nothing changes for the older stands.
local job = require("job")
local stand = require("stand")
local st
local SAMPLE = 30
-- Farther than this from the axis between the two tracks of a cell border there is no main line (as in stationModule.lua).
local MAIN_REACH = 6
-- A train this close to one that waits on the main line may hold the junction ahead of it, in tiles.
local NEAR = 50

local function near_axis(value, axis, pitch)
  pitch = pitch or job.pitch
  local offset = (value - axis + pitch / 2) % pitch - pitch / 2
  return math.abs(offset) <= MAIN_REACH
end

local STATE = {}
for name, value in pairs(defines.train_state) do STATE[value] = name end

local function heading_of(train)
  local schedule = train.schedule
  local record = schedule and schedule.records[schedule.current]
  return record and record.station, schedule and schedule.current
end

-- The wagon only: a train count would have to leave out the fuel of the locomotive.
local function cargo_of(rec)
  local wagon = rec.wagon
  if wagon.name == "fluid-wagon" then return rec.loco.train.get_fluid_count() end
  return wagon.get_inventory(defines.inventory.cargo_wagon).get_item_count()
end

local function fuel_of(rec) return rec.loco.get_fuel_inventory().get_item_count(job.fuel) end

local function tenth(value) return math.floor(value * 10 + 0.5) / 10 end

-- All turns of a block with four stops, as `TURN_TICKS` in multiConsumerVerdict.ts.
local TURN = 300

-- Trains that keep others from heading for a stop: they head for it (without a place they only want to) or stand at it. A stop
-- under the circuit of its block shares the cap with the other stops of the block.
local function holders(station, except)
  local index = st.workshop_stop[station]
  local block = index and job.blocks[index]
  local found = {}
  for i, rec in ipairs(st.trains) do
    if i ~= except then
      local train = rec.loco.train
      local to, at = heading_of(train), train.station and train.station.backer_name
      local function here(name) return name ~= nil and (name == station or (block and block.circuit and st.workshop_stop[name] == index)) end
      if (here(to) and train.state ~= defines.train_state.destination_full) or here(at) then
        found[#found + 1] = { train = i, state = STATE[train.state], at = at, heading = to }
      end
    end
  end
  return found
end

-- Goods in the chests of a stop: with them and room in the wagon the arms of a loading stop have work.
local function store_of(station)
  local index, site = st.workshop_stop[station], st.terminals[station]
  local chests = index and st.blocks[index].chests or (site and not site.fluid and site.mode ~= "fuel" and site.chests)
  if not chests then return nil end
  local item, total = index and st.stop_item[station] or site.item, 0
  if prototypes.fluid[item] then return nil end
  for _, chest in ipairs(chests) do total = total + chest.get_item_count(item) end
  return total
end

-- A stop that opens only for a full load (`job.room`) and has no room for it now.
local function no_room(station)
  local plan, index = job.room and job.room[station], st.workshop_stop[station]
  if not plan then return false end
  if not plan.fluid then return store_of(station) > plan.most end
  for _, tank in ipairs(st.blocks[index].tanks) do
    local fluid = tank.get_fluid_segment_fluid(1)
    if fluid and fluid.name == st.stop_item[station] then return fluid.amount / tank.get_fluid_segment_capacity(1) * plan.buffer > plan.most + 4 end
  end
  return false
end

local function close_wait(rec, tick)
  local wait = rec.wait
  if not wait then return end
  rec.wait = nil
  wait.ticks = tick - wait.start
  if wait.cargo then wait.cargoEnd, wait.storeEnd = cargo_of(rec), wait.at and store_of(wait.at) end
end

-- The first other train on the path ahead of this one: what a train at a signal waits for.
local function ahead(index)
  local path = st.trains[index].loco.train.path
  if not path then return nil end
  for i = path.current, path.size do
    local rail = path.rails[i]
    for j, other in ipairs(st.trains) do
      local train = other.loco.train
      for _, rail_end in ipairs(j ~= index and { train.front_end, train.back_end } or {}) do
        if rail and rail_end.rail and rail.is_rail_in_same_rail_block_as(rail_end.rail) then return j end
      end
    end
  end
end

local function open_wait(index, rec, tick)
  local train = rec.loco.train
  local at, to = train.station and train.station.backer_name, heading_of(train)
  local p, back = rec.loco.position, train.back_end.rail.position
  local place = "siding"
  -- In the turn of a junction the locomotive can be far from both lines while the end of the train is still on one.
  if at then place = (st.terminals[at] and st.terminals[at].mode == "fuel") and "depot" or "stop"
  elseif near_axis(p.x, st.axis[1]) or near_axis(p.y, st.axis[2], job.rowPitch) or near_axis(back.x, st.axis[1]) or near_axis(back.y, st.axis[2], job.rowPitch) then place = "main" end
  local wait = { train = index, start = tick, state = STATE[train.state], place = place, x = tenth(p.x), y = tenth(p.y),
    tail = { x = tenth(back.x), y = tenth(back.y) }, tailOnly = place == "main" and not (near_axis(p.x, st.axis[1]) or near_axis(p.y, st.axis[2], job.rowPitch)) or nil, at = at,
    heading = to, toBlock = to ~= nil and st.workshop_stop[to] ~= nil }
  local signal = train.signal
  if signal and signal.valid then wait.signal = { name = signal.name, x = signal.position.x, y = signal.position.y } end
  -- Nobody on the path: the block ahead is only reserved for another train.
  local other = not at and ahead(index)
  if other then
    local q = st.trains[other].loco
    wait.by = { train = other, state = STATE[q.train.state], heading = heading_of(q.train), x = tenth(q.position.x), y = tenth(q.position.y) }
  end
  -- The main line: every train that could cross or merge here, also one that is not on the path of this train.
  if place == "main" and train.state == defines.train_state.wait_signal then
    wait.near = {}
    for j, rec2 in ipairs(st.trains) do
      local q, other_train = rec2.loco.position, rec2.loco.train
      if j ~= index and math.abs(q.x - p.x) < NEAR and math.abs(q.y - p.y) < NEAR then
        wait.near[#wait.near + 1] = { train = j, state = STATE[other_train.state], heading = heading_of(other_train), x = tenth(q.x), y = tenth(q.y), speed = tenth(other_train.speed * 60) }
      end
    end
  end
  if train.state == defines.train_state.destination_full then
    local stop = to and st.stops[to]
    if stop then wait.limit, wait.count, wait.holders = stop.trains_limit, stop.trains_count, holders(to, index) end
    wait.cargo, wait.store = { { tick, cargo_of(rec) } }, at and store_of(at)
  end
  rec.wait = wait
  st.waits[#st.waits + 1] = wait
end

-- What a standing train holds. The game ends `inactivity` when neither goods nor fuel have changed for that long; the sample
-- remembers the last change. Which condition let the train go is decided from it in `visitEnd` (cityBlockNetworkStand.ts).
local function contents_of(rec) return cargo_of(rec) + fuel_of(rec) end

local function sample_contents(rec, t)
  local now = contents_of(rec)
  if now ~= rec.contents then rec.contents, rec.changed = now, t end
end

-- A row per state change: tick, train, old and new state, x, y, stop, next stop, cargo, fuel. A visit lasts from the arrival
-- until the train moves: between `released` (conditions met) and `left` it stands without a free destination.
local function on_state(event)
  local index = st and st.train_index[event.train.id]
  if not index then return end
  local t, train, rec = event.tick - st.t0, event.train, st.trains[index]
  local state, p = train.state, rec.loco.position
  local at, cargo, fuel = train.station and train.station.backer_name, cargo_of(rec), fuel_of(rec)
  local to, record = heading_of(train)
  st.events[#st.events + 1] = { t, index, STATE[event.old_state], STATE[state], tenth(p.x), tenth(p.y), at or "", to or "", cargo, fuel }
  close_wait(rec, t)
  local visit = rec.visit
  if visit and not visit.released and state ~= defines.train_state.wait_station then
    sample_contents(rec, t)
    visit.released, visit.cargoReleased, visit.still = t, cargo, t - rec.changed
  end
  if visit and state ~= defines.train_state.wait_station and state ~= defines.train_state.destination_full and state ~= defines.train_state.no_path then
    visit.left, visit.cargoOut, visit.fuelOut = t, cargo, fuel
    rec.visit = nil
  end
  if state == defines.train_state.wait_station and at and not rec.visit then
    rec.visit = { train = index, station = at, record = record, arrived = t, cargoIn = cargo, fuelIn = fuel }
    st.visits[#st.visits + 1] = rec.visit
    rec.contents, rec.changed = contents_of(rec), t
  end
  if state == defines.train_state.wait_signal or state == defines.train_state.destination_full then open_wait(index, rec, t) end
end

-- Handlers of other events than the tick have no net of `stand.run`: report the error the same way.
local function guarded(step)
  return function(event)
    local ok, message = xpcall(step, debug.traceback, event)
    if ok then return end
    script.on_event(defines.events.on_tick, nil)
    helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = message }), false)
    script.finish_test(false)
  end
end

-- Everything that tells why the field stands: trains, stops and the circular wait if there is one.
local function dump(t, reason)
  local trains, stops, waits_for = {}, {}, {}
  for i, rec in ipairs(st.trains) do
    local train, p = rec.loco.train, rec.loco.position
    local to, record = heading_of(train)
    local signal, blockers = train.signal, {}
    if train.state == defines.train_state.destination_full and to then
      for _, holder in ipairs(holders(to, i)) do blockers[#blockers + 1] = holder.train end
    elseif not train.station then blockers[1] = ahead(i) end
    waits_for[i] = blockers
    trains[i] = { train = i, state = STATE[train.state], at = train.station and train.station.backer_name, heading = to, record = record,
      cargo = cargo_of(rec), fuel = fuel_of(rec), x = tenth(p.x), y = tenth(p.y), sinceArrival = t - rec.last, waitsFor = blockers,
      signal = signal and signal.valid and { name = signal.name, x = signal.position.x, y = signal.position.y } or nil }
  end
  for name, stop in pairs(st.stops) do
    local standing, scheduled = stop.get_stopped_train(), {}
    for _, train in ipairs(stop.get_train_stop_trains()) do scheduled[#scheduled + 1] = st.train_index[train.id] end
    stops[#stops + 1] = { station = name, limit = stop.trains_limit, count = stop.trains_count,
      standing = standing and st.train_index[standing.id], scheduled = scheduled }
  end
  local cycle
  local function follow(i, trail, seen)
    if cycle then return end
    if seen[i] then
      cycle = {}
      for k = seen[i], #trail do cycle[#cycle + 1] = trail[k] end
      return
    end
    trail[#trail + 1], seen[i] = i, #trail + 1
    for _, j in ipairs(waits_for[i]) do follow(j, trail, seen) end
    trail[#trail], seen[i] = nil, nil
  end
  for i = 1, #st.trains do follow(i, {}, {}) end
  return { tick = t, reason = reason, trains = trains, stops = stops, cycle = cycle }
end

-- Once a minute: the chests of every block by item (each stop of a block has an item of its own), what its machines made, and
-- the chests of the terminals.
local function minute(t)
  local row = { tick = t, blocks = {}, terminals = {} }
  for index, block in ipairs(st.blocks) do
    local stock, made, empty = {}, {}, {}
    for i, chest in ipairs(block.chests) do
      for _, item in ipairs(chest.get_inventory(defines.inventory.chest).get_contents()) do
        stock[item.name], block.holds[i] = (stock[item.name] or 0) + item.count, item.name
      end
      -- An empty chest leaves a gap on the belt of its stop although the others are full.
      if block.holds[i] and chest.get_item_count() == 0 then empty[block.holds[i]] = (empty[block.holds[i]] or 0) + 1 end
    end
    for _, machine in ipairs(block.machines) do
      local recipe = machine.entity.get_recipe()
      machine.products = machine.products or (recipe and recipe.products)
      for _, product in ipairs(machine.products or {}) do
        made[product.name] = (made[product.name] or 0) + machine.entity.products_finished * (product.amount or 0)
      end
    end
    -- Tanks joined by pipes are one segment: count each once.
    local seen = {}
    for _, tank in ipairs(block.tanks) do
      local id, fluid = tank.get_fluid_segment_id(1), tank.get_fluid_segment_fluid(1)
      if fluid and not (id and seen[id]) then stock[fluid.name] = (stock[fluid.name] or 0) + math.floor(fluid.amount) end
      if id then seen[id] = true end
    end
    row.blocks[index] = { stock = stock, made = made, empty = empty }
  end
  for name, site in pairs(st.terminals) do
    if not site.fluid then
      local total = 0
      for _, chest in ipairs(site.chests) do total = total + chest.get_item_count(site.item) end
      row.terminals[name] = total
    end
  end
  st.minutes[#st.minutes + 1] = row
  if t % 18000 == 0 then
    local parts = {}
    for _, sink in ipairs(st.sinks) do parts[#parts + 1] = sink.item .. " " .. sink.delivered .. " in " .. sink.trips end
    helpers.write_file("fbs-ingame-verify/progress.log", t / 3600 .. " min: " .. table.concat(parts, ", ") .. "; waits " .. #st.waits .. "\n", true)
  end
end

local function finish_log(t, stall)
  for _, rec in ipairs(st.trains) do
    if rec.wait then rec.wait.open = true end
    close_wait(rec, t)
  end
  local refuels, lowest_fuel, sinks, holds = {}, {}, {}, {}
  for i, rec in ipairs(st.trains) do refuels[i], lowest_fuel[i] = rec.refuels, rec.lowest_fuel or fuel_of(rec) end
  for i, sink in ipairs(st.sinks) do
    sinks[i] = { station = sink.name, item = sink.item, delivered = sink.delivered, trips = sink.trips, deliveries = sink.deliveries }
  end
  for i, hold in ipairs(st.holds) do
    holds[i] = { station = hold.station, item = hold.item, chests = #hold.chests, capacity = hold.capacity, lowest = hold.lowest or 0 }
  end
  return stand.finish(job.outputFile, { holds = holds, built = st.built, tick = t, warmup = job.warmup, finish = job.finish, stall = stall, refuels = refuels, lowestFuel = lowest_fuel,
    sinks = sinks, events = st.events, visits = st.visits, waits = st.waits, minutes = st.minutes, capPeaks = st.cap_peaks,
    mainWait = st.main_wait, mainWaitBlock = st.main_wait_block })
end

local function check_schedule(train, plan)
  local schedule = train.schedule
  assert(schedule and #schedule.records == #plan.records, "missing schedule at " .. plan.station)
  for index, expected in ipairs(plan.records) do
    local got = schedule.records[index]
    assert(got.station == expected.station and st.stops[got.station], "bad destination " .. expected.station)
    local conditions = got.wait_conditions or {}
    assert(#conditions == #(expected.wait_conditions or {}), "wrong number of conditions at " .. expected.station)
    for i, wait in ipairs(expected.wait_conditions or {}) do
      local actual = conditions[i]
      assert(actual.type == wait.type and (not wait.ticks or actual.ticks == wait.ticks)
        and (i == 1 or actual.compare_type == wait.compare_type), "wrong wait at " .. expected.station)
    end
  end
end

local function place_train(page, plan)
  assert(page.valid_for_read and page.get_blueprint_entity_count() == plan.expected, "bad train page " .. plan.page)
  local stop = assert(st.stops[plan.station], "no deployment stop " .. plan.station)
  -- A route between two workshops starts at a workshop stop: its page is turned north (`buildCityBlockNetwork`).
  -- Stops along the lower or the right side of a block turn it west or south.
  local offset = ({ [defines.direction.north] = { -2, 7 }, [defines.direction.east] = { -7, -2 }, [defines.direction.south] = { 2, -7 }, [defines.direction.west] = { 7, 2 } })[stop.direction]
  -- The centre of a 1-1 train is 6.5 tiles behind the stop on the parallel rail two tiles north.
  -- Match the two-tile rail grid without adding any rails to the field.
  local pos = stop.position
  local ghosts = page.build_blueprint({
    surface = st.surface, force = st.force, position = { pos.x + offset[1], pos.y + offset[2] }, build_mode = defines.build_mode.normal
  })
  local loco, wagon
  for _, ghost in ipairs(ghosts) do
    local name = ghost.ghost_name
    assert(name == "locomotive" or name == "cargo-wagon" or name == "fluid-wagon", "unexpected extra " .. name .. " at " .. plan.station)
    local _, vehicle = ghost.silent_revive({ raise_revive = false })
    assert(vehicle, "failed to revive " .. name .. " at " .. plan.station)
    if name == "locomotive" then loco = vehicle else wagon = vehicle end
  end
  assert(loco and wagon and loco.train == wagon.train and #loco.train.carriages == 2, "train not coupled at " .. plan.station .. ", ghosts " .. #ghosts)
  check_schedule(loco.train, plan)
  loco.get_fuel_inventory().insert({ name = job.fuel, count = 10 })
  st.trains[#st.trains + 1] = { loco = loco, wagon = wagon, visits = 0, last = 0, page = plan.page, refuels = 0 }
  st.train_index[loco.train.id] = #st.trains
  loco.train.manual_mode = false
end

-- The chests of one unloading stop: every stop of a block has an item of its own, and the arms that balance its chests compare
-- that item. Other chests of the same rows belong to it too, also where an arm has no condition. The capacity tells whether
-- these are all of them.
local function hold_chests(plan)
  local block, found, queue = st.blocks[plan.block], {}, {}
  local function add(chest)
    if not found[chest.unit_number] then
      found[chest.unit_number] = true
      queue[#queue + 1] = chest
    end
  end
  for _, arm in ipairs(block.arms) do
    local behavior = arm.get_control_behavior()
    local condition = behavior and behavior.circuit_enable_disable and behavior.circuit_condition
    if condition and condition.first_signal and condition.first_signal.name == plan.item then
      for _, at in ipairs({ arm.pickup_position, arm.drop_position }) do
        for _, chest in ipairs(block.chests) do
          if math.abs(chest.position.x - at.x) < 0.5 and math.abs(chest.position.y - at.y) < 0.5 then add(chest) end
        end
      end
    end
  end
  local i = 1
  while queue[i] do
    local p = queue[i].position
    for _, chest in ipairs(block.chests) do
      if math.abs(chest.position.x - p.x) + math.abs(chest.position.y - p.y) < 1.5 then add(chest) end
    end
    i = i + 1
  end
  local capacity = 0
  for _, chest in ipairs(queue) do capacity = capacity + #chest.get_inventory(defines.inventory.chest) * prototypes.item[plan.item].stack_size end
  assert(capacity == plan.capacity, "chests of " .. plan.station .. " hold " .. capacity .. " instead of " .. plan.capacity .. ", found " .. #queue)
  return queue
end

local function setup(tick)
  game.map_settings.pollution.enabled = false
  local force = game.forces.player
  force.enable_all_recipes()
  force.train_braking_force_bonus = job.brakingBonus
  force.inserter_stack_size_bonus = job.research.inserterStackSizeBonus
  force.bulk_inserter_capacity_bonus = job.research.bulkInserterCapacityBonus
  local inv = game.create_inventory(1)
  assert(inv[1].import_stack(job.bookString) == 0 and inv[1].is_blueprint_book, "book import failed")
  local pages = inv[1].get_inventory(defines.inventory.item_main)
  local field = pages[1]
  local position, centre, radius = stand.placement_bounds(job, field)
  local surface = stand.create_surface("city-block-network", centre, radius)
  local entities, ghosts, failed, _, tiles = stand.build(field, { surface = surface, force = force, position = position })
  assert(tiles == job.tiles, "floor built " .. tiles .. "/" .. job.tiles)
  assert(#entities == job.expected and ghosts == job.expected and #failed == 0,
    "field built " .. #entities .. "/" .. job.expected .. ", ghosts " .. ghosts .. ", failed " .. helpers.table_to_json(failed))
  local dx, dy = stand.world_offset(job, field, entities)
  local networks, count = stand.networks(entities)
  assert(count == 1, "electric networks " .. count)
  local source, _, failure = stand.connect_feeder(surface, force, networks, dx, dy)
  assert(not failure, failure)
  source.electric_buffer_size, source.power_production = 1e9, 1e9
  st = { force = force, surface = surface, t0 = tick, built = #entities, stops = {}, trains = {}, terminals = {},
    produced = force.get_item_production_statistics(surface), sinks = {},
    train_index = {}, events = {}, visits = {}, waits = {}, minutes = {}, blocks = {}, stop_item = {},
    axis = job.axis and { job.axis[1] + dx, job.axis[2] + dy }, main_wait = 0, main_longest = 0, visit_log = {},
    holds = {}, workshops = {}, workshop_stop = {}, cap_peaks = {}, full_wait = {}, main_samples = {}, main_wait_block = 0, room_held = {} }
  -- Train limits come from the book only (2026-12-20): the stand sets none and reads how many trains head for each workshop.
  for index, names in ipairs(job.workshops or {}) do
    st.workshops[index], st.cap_peaks[index] = {}, 0
    for _, name in ipairs(names) do st.workshop_stop[name] = index end
  end
  for _, entity in ipairs(entities) do
    if entity.type == "train-stop" then
      assert(entity.connected_rail and not st.stops[entity.backer_name], "disconnected or duplicate stop " .. entity.backer_name)
      st.stops[entity.backer_name] = entity
      local workshop = st.workshop_stop[entity.backer_name]
      if workshop then table.insert(st.workshops[workshop], entity) end
    elseif entity.type == "rail-signal" or entity.type == "rail-chain-signal" then
      assert(#entity.get_connected_rails() > 0, "signal without rail")
    end
  end
  st.fuel_stores = {}
  for _, site in ipairs(job.external) do
    local a = site.area
    if site.mode == "fuel" and st.terminals[site.station] then
      -- The fuel chest beside the locomotive at a stop for goods.
      local chests = surface.find_entities_filtered({ area = { { dx + a[1], dy + a[2] }, { dx + a[3], dy + a[4] } }, type = "container" })
      assert(#chests > 0, "no fuel chest at " .. site.station)
      st.fuel_stores[#st.fuel_stores + 1] = { chests = chests, item = site.itemId }
      st.terminals[site.station].fuelled = true
      -- It can stand within the bounds of the bank of its stop: goods that burn, such as wood, must not get into it.
      local own, bank = {}, {}
      for _, chest in ipairs(chests) do own[chest.unit_number] = true end
      for _, chest in ipairs(st.terminals[site.station].chests) do if not own[chest.unit_number] then bank[#bank + 1] = chest end end
      assert(#bank > 0, "no store of its own at " .. site.station)
      st.terminals[site.station].chests = bank
      goto continue
    end
    -- A fluid terminal keeps its fluid in storage tanks, the others in chests.
    local fluid = prototypes.fluid[site.itemId] ~= nil
    local chests = surface.find_entities_filtered({ area = { { dx + a[1], dy + a[2] }, { dx + a[3], dy + a[4] } }, type = fluid and "storage-tank" or "container" })
    assert(#chests > 0 and st.stops[site.station], "no external store at " .. site.station)
    local terminal = { chests = chests, stop = st.stops[site.station], mode = site.mode, item = site.itemId, fluid = fluid, moved = 0, visits = 0, interval = 0 }
    st.terminals[site.station] = terminal
    if site.mode == "unload" then
      -- The older stands have one sink, of the product; `job.sinks` names every sink with its item and planned rate.
      local plan
      for _, sink in ipairs(job.sinks or { { station = site.station, item = job.product } }) do if sink.station == site.station then plan = sink end end
      assert(plan and site.itemId == plan.item and (job.sinks or #st.sinks == 0 and not fluid), "expected one product sink")
      terminal.name, terminal.rate, terminal.hold, terminal.filler = site.station, plan.rate, plan.hold, 0
      terminal.delivered, terminal.trips, terminal.pending, terminal.clear, terminal.deliveries = 0, 0, 0, 0, {}
      st.sinks[#st.sinks + 1] = terminal
    end
    ::continue::
  end
  assert(#st.sinks == (job.sinks and #job.sinks or 1), "missing sink")
  for index, block in ipairs(job.blocks or {}) do
    local a, chests, tanks, machines, arms = block.area, {}, {}, {}, {}
    for _, entity in ipairs(entities) do
      local p = entity.position
      if p.x > a[1] + dx and p.x < a[3] + dx and p.y > a[2] + dy and p.y < a[4] + dy
        and (not block.own or block.own[string.format("%.1f,%.1f", p.x - dx, p.y - dy)]) then
        if entity.type == "container" then chests[#chests + 1] = entity
        elseif entity.type == "storage-tank" then tanks[#tanks + 1] = entity
        elseif entity.type == "inserter" then arms[#arms + 1] = entity
        elseif entity.type == "assembling-machine" or entity.type == "furnace" then machines[#machines + 1] = { entity = entity } end
      end
    end
    assert(#chests + #tanks > 0 and #machines > 0, "empty workshop " .. block.id)
    st.blocks[index] = { chests = chests, tanks = tanks, arms = arms, machines = machines, holds = {} }
    for _, own in ipairs(block.items) do st.stop_item[own.station] = own.item end
    -- What the description of the book asks the player to put in by hand before the start, into the machines of that recipe:
    -- without a name it is the one that takes the item and gives it back.
    for _, seed in ipairs(block.seeds or {}) do
      local put = 0
      for _, machine in ipairs(machines) do
        local entity = machine.entity
        local recipe = entity.name == seed.machine and entity.get_recipe()
        local takes, gives = false, false
        for _, part in ipairs(recipe and recipe.ingredients or {}) do takes = takes or part.name == seed.item end
        for _, part in ipairs(recipe and recipe.products or {}) do gives = gives or part.name == seed.item end
        if recipe and (recipe.name == seed.recipe or not seed.recipe and takes and gives) then
          put = put + entity.get_inventory(defines.inventory.crafter_input).insert({ name = seed.item, count = seed.count })
        end
      end
      assert(put > 0, "nothing seeded in " .. block.id .. ": " .. seed.item)
    end
  end
  for i, plan in ipairs(job.holds or {}) do
    st.holds[i] = { station = plan.station, item = plan.item, from = plan.from, to = plan.to, capacity = plan.capacity, chests = hold_chests(plan) }
  end
  for _, plan in ipairs(job.trains) do place_train(pages[plan.page + 1], plan) end
  inv.destroy()
end

-- What a sink holds and what it can be filled with: chests with an item, or the one fluid segment of the tanks.
local function sink_take(sink)
  if sink.fluid then
    local level = sink.chests[1].get_fluid_segment_fluid(1)
    local removed = level and level.amount > 0 and sink.chests[1].remove_fluid_segment_fluid(1, level.amount)
    return removed and removed.amount or 0
  end
  local moved = 0
  for _, chest in ipairs(sink.chests) do moved = moved + chest.remove_item({ name = sink.item, count = 10000 }) end
  return moved
end

local function sink_fill(sink)
  if sink.fluid then
    local tank = sink.chests[1]
    local level = tank.get_fluid_segment_fluid(1)
    local room = tank.get_fluid_segment_capacity(1) - (level and level.amount or 0)
    return room > 1 and tank.add_fluid_segment_fluid(1, { name = sink.item, amount = room }) or 0
  end
  local moved = 0
  for _, chest in ipairs(sink.chests) do moved = moved + chest.insert({ name = sink.item, count = 10000 }) end
  return moved
end

-- The hostile mode: the chests of a workshop stop stay full whatever the workshop takes from them. The bar keeps the arms of
-- the train out also between two samples; the arms of the workshop take goods from behind it as before.
local function keep_full(t)
  for _, hold in ipairs(st.holds) do
    local active = t >= hold.from and t < hold.to
    if active then
      local total = 0
      for _, chest in ipairs(hold.chests) do
        local inventory = chest.get_inventory(defines.inventory.chest)
        total = total + inventory.get_item_count(hold.item)
        inventory.set_bar()
        inventory.insert({ name = hold.item, count = 100000 })
        inventory.set_bar(1)
      end
      if hold.active and (not hold.lowest or total < hold.lowest) then hold.lowest = total end
    elseif hold.active then
      for _, chest in ipairs(hold.chests) do chest.get_inventory(defines.inventory.chest).set_bar() end
    end
    hold.active = active
  end
end

-- Take the goods of one sink and wait until a train has gone and the last inserter swing has reached the receiving chests.
local function drain(sink, t)
  local hold = sink.hold
  if hold and t >= hold.from and t < hold.to then
    -- Nobody takes the goods and the chests stay full; what the stand puts in is not a delivery.
    sink.filler = sink.filler + sink_fill(sink)
    return false
  end
  local moved = sink_take(sink) - sink.filler
  sink.filler = 0
  sink.pending = sink.pending + moved
  -- The last drops of a fluid keep running out of the pipes for long.
  if moved > (sink.fluid and 1 or 0) or sink.stop.get_stopped_train() then
    sink.clear = 0
  elseif sink.pending > 0 then
    sink.clear = sink.clear + SAMPLE
    if sink.clear >= 60 then
      sink.delivered, sink.trips = sink.delivered + sink.pending, sink.trips + 1
      if job.log then sink.deliveries[#sink.deliveries + 1] = { t, sink.pending } end
      sink.pending, sink.moved = 0, sink.delivered
      return true
    end
  end
  return false
end

local function exchange(t)
  for _, store in ipairs(st.fuel_stores) do
    for _, chest in ipairs(store.chests) do chest.insert({ name = store.item, count = 200 }) end
  end
  for _, input in pairs(st.terminals) do
    if input.mode ~= "unload" and input.fluid then
      -- The tanks of a station share one fluid segment, as in stationModule.lua.
      local tank = input.chests[1]
      local level = tank.get_fluid_segment_fluid(1)
      local room = tank.get_fluid_segment_capacity(1) - (level and level.amount or 0)
      if room > 1 then
        tank.add_fluid_segment_fluid(1, { name = input.item, amount = room })
        input.moved = input.moved + room
      end
    elseif input.mode ~= "unload" then
      for _, chest in ipairs(input.chests) do
        input.moved = input.moved + chest.insert({ name = input.item, count = 10000 })
      end
    end
  end
  local completed = false
  for _, sink in ipairs(st.sinks) do completed = drain(sink, t) or completed end
  return completed
end

-- Most trains that head for or stand at the stops of each workshop at once, every tick (`LuaEntity.trains_count`).
local function cap_peaks()
  for index, stops in ipairs(st.workshops) do
    local total = 0
    for _, stop in ipairs(stops) do total = total + stop.trains_count end
    if total > st.cap_peaks[index] then st.cap_peaks[index] = total end
  end
end

-- Waiting for room is no stall, however long it takes. Whoever holds the block when there is room is the cause of the rest. A
-- train that waits so at a stop of a workshop (its supplier) also holds up those that head for that workshop or want to leave it.
local function wait_for_room(index, rec, t)
  local at = rec.loco.train.station
  if at then rec.stood = at.backer_name end
  local wait = rec.wait
  -- Nobody in the block when the wait began: another stop had its turn first (blockCap.ts), so whoever got the place is the cause.
  if wait and wait.holders and #wait.holders == 0 and t - wait.start <= TURN then wait.holders = holders(wait.heading, index) end
  if not (wait and job.room) then return end
  local function held(station)
    local block = station and st.workshop_stop[station]
    return block and st.room_held[block] and t - st.room_held[block] <= 2 * SAMPLE
  end
  if wait.state == "destination_full" and job.room[wait.heading] then
    if no_room(wait.heading) then rec.last, wait.noRoom = t, t
    elseif wait.noRoom and not wait.opened then wait.opened, wait.holders = t, holders(wait.heading, index) end
  end
  if wait.noRoom ~= t then
    if not (held(wait.heading) or (wait.place == "siding" and held(rec.stood))) then return end
    rec.last, wait.behindRoom = t, t
  end
  if wait.at and st.workshop_stop[wait.at] then st.room_held[st.workshop_stop[wait.at]] = t end
end

local function watch(t)
  for index, rec in ipairs(st.trains) do
    local train = rec.loco.train
    if job.log then
      if train.state == defines.train_state.no_path or train.manual_mode then return "no path, train " .. index end
      local samples = rec.wait and rec.wait.cargo
      if samples then
        local cargo = cargo_of(rec)
        if cargo ~= samples[#samples][2] then samples[#samples + 1] = { t, cargo } end
      end
      if rec.visit and not rec.visit.released then sample_contents(rec, t) end
      wait_for_room(index, rec, t)
    end
    assert(train.state ~= defines.train_state.no_path and not train.manual_mode, "unroutable train on page " .. rec.page)
    local name = train.station and train.station.backer_name
    local site = st.terminals[name]
    -- Every stop of every train: arrival, departure and the waits before signals since the previous stop.
    if rec.at and rec.at ~= name then
      st.visit_log[#st.visit_log + 1] = { train = index, station = rec.at, arrived = rec.arrived, left = t,
        waitMain = rec.wait_main or 0, waitSiding = rec.wait_other or 0 }
      rec.wait_main, rec.wait_other = 0, 0
    end
    -- A train that keeps its stop because the next one is full: where and how long, after warmup.
    if train.state == defines.train_state.destination_full and t >= job.warmup then
      local here = name or "?"
      st.full_wait[here] = (st.full_wait[here] or 0) + SAMPLE
    end
    if not name and st.axis and train.state == defines.train_state.wait_signal then
      local q = rec.loco.position
      if near_axis(q.x, st.axis[1]) or near_axis(q.y, st.axis[2], job.rowPitch) then rec.wait_main = (rec.wait_main or 0) + SAMPLE
      else rec.wait_other = (rec.wait_other or 0) + SAMPLE end
    end
    if name and rec.at ~= name then
      rec.arrived = t
      rec.visits, rec.last = rec.visits + 1, t
      if site then
        site.visits = site.visits + 1
        if site.last then site.interval = site.interval + t - site.last end
        site.last = t
      end
      rec.filled = false
    end
    local fuel = rec.loco.get_fuel_inventory().get_item_count(job.fuel)
    if site and (site.mode == "fuel" or site.fuelled) and not rec.filled and rec.stock and fuel > rec.stock then
      rec.filled, rec.refuels = true, rec.refuels + 1
    end
    rec.stock = fuel
    if t >= job.warmup and fuel < (rec.lowest_fuel or math.huge) then rec.lowest_fuel = fuel end
    rec.at = name
    -- Waiting at a signal within MAIN_REACH tiles of a line between two cells: on the main line. Counted after warmup.
    local p = rec.loco.position
    if job.axis and train.state == defines.train_state.wait_signal and (near_axis(p.x, st.axis[1]) or near_axis(p.y, st.axis[2], job.rowPitch)) then
      if t >= job.warmup then
        st.main_wait = st.main_wait + SAMPLE
        -- Where the train heads: a workshop stop (a wait that a block may cause) or a terminal or fuel depot.
        local schedule = train.schedule
        local record = schedule and schedule.records[schedule.current]
        local heading = record and record.station
        local to_block = heading ~= nil and st.workshop_stop[heading] ~= nil
        if to_block then st.main_wait_block = st.main_wait_block + SAMPLE end
        if #st.main_samples < 200 then
          local signal = train.signal
          st.main_samples[#st.main_samples + 1] = { tick = t, train = index, x = p.x, y = p.y, heading = heading, toBlock = to_block,
            signal = signal and signal.valid and { name = signal.name, x = signal.position.x, y = signal.position.y } or nil }
        end
        rec.main_run = (rec.main_run or 0) + SAMPLE
        st.main_longest = math.max(st.main_longest, rec.main_run)
      end
    else
      rec.main_run = 0
    end
    if job.log and t - rec.last > job.boundary then return "no station arrival for " .. job.boundary / 3600 .. " min, train " .. index end
    assert(t - rec.last <= job.boundary, "no station arrival for 10 min, page " .. rec.page .. " at " .. tostring(name))
  end
end

if job.log then script.on_event(defines.events.on_train_changed_state, guarded(on_state)) end

stand.run(job.outputFile, function(event)
  if not st then return setup(event.tick) end
  cap_peaks()
  local t = event.tick - st.t0
  if t % SAMPLE ~= 0 then return end
  local stalled = watch(t)
  if job.log then
    exchange(t)
    keep_full(t)
    if t % 3600 == 0 then minute(t) end
    if stalled then
      local ok, stall = pcall(dump, t, stalled)
      return finish_log(t, ok and stall or { tick = t, reason = stalled, dumpError = stall })
    end
    if t >= job.finish then return finish_log(t) end
    return
  end
  if exchange(t) and t >= job.warmup then
    local sink = st.sinks[1]
    local row = { tick = t, trips = sink.trips, delivered = sink.delivered, produced = st.produced.get_input_count(job.product) }
    if not st.first then
      st.first = row
      for _, site in pairs(st.terminals) do
        site.start, site.visits, site.interval, site.last = site.moved, 0, 0, nil
      end
    elseif t >= st.first.tick + job.duration then
      local visits, refuels, terminals = {}, {}, {}
      for i, rec in ipairs(st.trains) do
        visits[i], refuels[i] = rec.visits, rec.refuels
      end
      for name, site in pairs(st.terminals) do
        terminals[name] = { moved = site.moved - site.start, visits = site.visits, interval = site.interval }
      end
      return stand.finish(job.outputFile, { built = st.built, first = st.first, last = row, visits = visits,
        refuels = refuels, terminals = terminals, mainWait = st.main_wait, mainLongest = st.main_longest, visitLog = st.visit_log,
        capPeaks = st.cap_peaks, fullWait = st.full_wait, mainSamples = st.main_samples, mainWaitBlock = st.main_wait_block })
    end
  end
  local deadline = st.first and st.first.tick + job.duration or job.warmup
  assert(t < deadline + job.boundary, "missing complete delivery at " .. t .. ", delivered " .. st.sinks[1].delivered)
end)
