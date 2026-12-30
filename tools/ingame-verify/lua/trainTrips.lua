-- Trip time stand: Factorio 2.1.25 headless, base mod only.
--
-- Each measurement has its own straight track with two stops. A train at the first leaves for the second, and the stand
-- records arrival tick, path, energy burned and, if asked, speed every tick. Nothing to wait for, so this is pure travel.

local job = require("job")

local HALF_CAR = 3
local CAR_PITCH = 7
local LANE = 6
local st

local function setup()
  st = { runs = {}, left = #job.runs }
  local force = game.forces.player
  force.train_braking_force_bonus = job.brakingBonus
  local length = job.longest + 140
  st.surface = game.create_surface("trips", { width = length * 2 + 200, height = #job.runs * LANE + 200 })
  st.surface.generate_with_lab_tiles = true
  for cx = -1, math.ceil(length / 32) do
    for cy = -1, math.ceil(#job.runs * LANE / 32) + 1 do st.surface.request_to_generate_chunks({ cx * 32 + 16, cy * 32 + 16 }, 0) end
  end
  st.surface.force_generate_chunk_requests()
  for index, run in ipairs(job.runs) do
    local y = index * LANE + 1
    for x = 1, run.distance + 81, 2 do
      st.surface.create_entity({ name = "straight-rail", position = { x, y }, direction = 4, force = force })
    end
    -- The nose of a stopped train is level with the center of the stop.
    local stops = {}
    for i, x in ipairs({ 61, 61 + run.distance }) do
      stops[i] = st.surface.create_entity({ name = "train-stop", position = { x, y + 2 }, direction = 4, force = force })
      stops[i].backer_name = index .. ":" .. i
    end
    local cars = {}
    for i = 1, run.front + run.wagons + run.rear do
      local rear = i > run.front + run.wagons
      local engine = i <= run.front or rear
      cars[i] = st.surface.create_entity({
        name = engine and "locomotive" or run.wagon, position = { 61 - HALF_CAR - CAR_PITCH * (i - 1), y }, orientation = rear and 0.75 or 0.25, force = force
      })
      if engine then cars[i].get_fuel_inventory().insert({ name = run.fuel, count = run.fuelCount }) end
    end
    local train = cars[1].train
    if #train.carriages ~= #cars then error("TRAIN_NOT_COUPLED " .. index) end
    train.schedule = { current = 1, records = { { station = index .. ":2", wait_conditions = { { type = "time", ticks = 100000 } } } } }
    local energy = 0
    for _, car in ipairs(cars) do
      if car.burner then energy = energy + car.burner.remaining_burning_fuel + run.fuelCount * prototypes.item[run.fuel].fuel_value end
    end
    st.runs[index] = { train = train, cars = cars, run = run, energy = energy, trace = {}, x = cars[1].position.x, entry = y }
  end
end

local function energy_of(rec)
  local energy = 0
  for _, car in ipairs(rec.cars) do
    if car.burner then
      energy = energy + car.burner.remaining_burning_fuel
      for _, item in ipairs(car.get_fuel_inventory().get_contents()) do energy = energy + item.count * prototypes.item[item.name].fuel_value end
    end
  end
  return energy
end

local function step(event)
  if not st then setup() return end
  if not st.t0 then
    st.t0 = event.tick
    for _, rec in ipairs(st.runs) do rec.train.manual_mode = false end
    return
  end
  local t = event.tick - st.t0
  for _, rec in ipairs(st.runs) do
    if not rec.ticks then
      if rec.run.trace then rec.trace[#rec.trace + 1] = rec.train.speed end
      if rec.train.state == defines.train_state.wait_station then
        rec.ticks, rec.travelled, rec.burned = t, rec.cars[1].position.x - rec.x, rec.energy - energy_of(rec)
        st.left = st.left - 1
      end
    end
  end
  if st.left == 0 or t > job.maxTicks then
    local runs = {}
    for index, rec in ipairs(st.runs) do
      runs[index] = { ticks = rec.ticks, travelled = rec.travelled, burnedMJ = rec.burned and rec.burned / 1000000, trace = rec.trace }
    end
    helpers.write_file(job.outputFile, helpers.table_to_json({ factorioVersion = script.active_mods.base, runs = runs }), false)
    st.done = true
    script.finish_test(true)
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
