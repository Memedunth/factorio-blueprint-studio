-- The stations for fluid wagons in the game. Every station is imported alone (losses, electric
-- networks), then a train shuttles on closed loops between a loading and an unloading station. A port gets or gives
-- fluid only while no train stands at its station, so the tanks alone have to serve the train at the full rate.
local job = require("job")
local stand = require("stand")

local OUTWARD = stand.OUTWARD
local state

local function amount(wagon)
  local fluid = wagon.get_fluid(1)
  return fluid and fluid.amount or 0
end

local function setup_loop(spec)
  local built = stand.import(spec.id, spec)
  local _, _, failure = stand.connect_feeder(built.surface, "player", built.networks, built.dx, built.dy)
  assert(not failure, failure)
  local loop = { spec = spec, report = built.report, ends = {}, noPath = 0 }
  for mode, port in pairs(spec.ports) do
    local out = OUTWARD[port.side]
    local pipe = assert(built.surface.create_entity({ name = "pipe", force = "player",
      position = { port.tx + built.dx + 0.5 + out[1], port.ty + built.dy + 0.5 + out[2] } }), "no pipe at port")
    loop.ends[mode] = { pipe = pipe, pumps = {}, visits = {}, portAmount = 0, portPeak = 0 }
  end
  for _, entity in ipairs(built.entities) do
    if entity.type == "pump" then
      local mode = #entity.pump_output_rail_targets > 0 and "load" or "unload"
      assert(mode == "load" or #entity.pump_input_rail_targets > 0, "pump without a rail")
      local pumps = loop.ends[mode].pumps
      pumps[#pumps + 1] = entity
    elseif entity.type == "train-stop" then
      loop.ends[entity.backer_name == spec.loadStation and "load" or "unload"].stop = entity
    end
  end
  -- The empty train starts where it will unload: at the loading stop the pumps would fill it before the schedule starts.
  loop.train, loop.wagons = stand.spawn_train(built.surface, "player", loop.ends.unload.stop, "fluid-wagon", spec.wagonCount, spec.pitch, "coal")
  local schedule = loop.train.get_schedule()
  schedule.add_record({ station = spec.loadStation, wait_conditions = { { type = "full", compare_type = "and" } } })
  schedule.add_record({ station = spec.unloadStation, wait_conditions = { { type = "empty", compare_type = "and" } } })
  return loop
end

local function total(loop)
  local sum = 0
  for _, wagon in ipairs(loop.wagons) do sum = sum + amount(wagon) end
  return sum
end

local function level(side)
  local fluid = side.pipe.get_fluid_segment_fluid(1)
  return (fluid and fluid.amount or 0) / side.pipe.get_fluid_segment_capacity(1)
end

-- One tick of the plan's flow through the port; counts what the station really took or gave.
local function feed(loop, mode)
  local side = loop.ends[mode]
  local per_tick = loop.spec.ratePerSecond / 60
  local moved
  if mode == "load" then
    moved = side.pipe.add_fluid_segment_fluid(1, { name = job.fluid, amount = per_tick })
  else
    local fluid = side.pipe.remove_fluid_segment_fluid(1, per_tick)
    moved = fluid and fluid.amount or 0
  end
  side.portAmount = side.portAmount + moved
  side.portPeak = math.max(side.portPeak, moved)
end

local function measure_visit(loop, mode, tick)
  local side = loop.ends[mode]
  local visit = side.visit
  local goal = mode == "load" and loop.spec.capacity or 0
  for i, wagon in ipairs(loop.wagons) do
    local now = amount(wagon)
    if not visit.first and now ~= loop.spec.capacity - goal then visit.first = tick end
    if now == goal and not visit.wagonDone[i] then visit.wagonDone[i] = tick - visit.arrived end
  end
  for i, pump in ipairs(side.pumps) do visit.pumped[i] = (visit.pumped[i] or 0) + pump.pumped_last_tick end
  visit.after = total(loop)
end

local function step_end(loop, mode, tick)
  local side = loop.ends[mode]
  if side.stop.get_stopped_train() then
    if not side.visit then
      local visit = { arrived = tick, before = total(loop), wagonDone = {}, position = {}, pumped = {}, level = level(side) }
      for i, wagon in ipairs(loop.wagons) do
        -- The track is two tiles to the side of the stop.
        visit.position[i] = math.abs(wagon.position.x - side.stop.position.x) + math.abs(wagon.position.y - side.stop.position.y) - 2
      end
      side.visit = visit
    end
    measure_visit(loop, mode, tick)
    return
  end
  if side.visit then
    -- The train leaves on the very tick its last wagon is done.
    measure_visit(loop, mode, tick)
    side.visit.left = tick
    side.visits[#side.visits + 1] = side.visit
    side.visit = nil
  end
  feed(loop, mode)
end

local function step_loop(loop, tick)
  if loop.done then return end
  if not loop.started then
    -- The tanks of the first trip are filled through the port at its rate, as later ones are.
    loop.filling = loop.filling or tick
    local side = loop.ends.load
    feed(loop, "load")
    if level(side) < 0.9999 then return end
    loop.started, loop.fillTicks = tick, tick - loop.filling
    loop.networkCapacity = side.pipe.get_fluid_segment_capacity(1)
    loop.train.manual_mode = false
  end
  if loop.train.state == defines.train_state.no_path or loop.train.state == defines.train_state.path_lost then loop.noPath = loop.noPath + 1 end
  for _, mode in ipairs({ "load", "unload" }) do step_end(loop, mode, tick) end
  if #loop.ends.unload.visits >= job.trips then loop.done = tick end
end

local function finish()
  local result = { stations = state.stations, loops = {} }
  for i, loop in ipairs(state.loops) do
    local report = loop.report
    report.startedTick, report.fillTicks, report.doneTick, report.noPathTicks = loop.started, loop.fillTicks, loop.done, loop.noPath
    report.networkCapacity = loop.networkCapacity
    for mode, side in pairs(loop.ends) do
      report[mode] = { visits = side.visits, portAmount = side.portAmount, portPeak = side.portPeak, pumps = #side.pumps }
    end
    result.loops[i] = report
  end
  stand.finish(job.outputFile, result)
end

local tick = 0
local function step()
  if not state then
    state = { stations = {}, loops = {} }
    for i, spec in ipairs(job.stations) do state.stations[i] = stand.import(spec.id, spec).report end
    for i, spec in ipairs(job.loops) do state.loops[i] = setup_loop(spec) end
    return
  end
  tick = tick + 1
  local all = true
  for _, loop in ipairs(state.loops) do
    step_loop(loop, tick)
    all = all and loop.done ~= nil
  end
  if all or tick >= job.maxTicks then finish() end
end

stand.run(job.outputFile, step)
