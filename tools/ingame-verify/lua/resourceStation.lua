-- A mining site or station together with a train station in the real game. Each module is first imported on its own in
-- four rotations (losses, electric network, signals), then stands on a closed track where a scheduled train carries the
-- resource between it and a second station. The stand places that station and the track piece by piece: the module stays
local job = require("job")
local stand = require("stand")

local BOOTSTRAP_FUEL = 5
-- exactly what the import gave. The station load is switched on once the first train has left and inserters have work.
local POWER_DELAY = 3600
local POWER_WINDOW = 600
local SINK = "electric-energy-interface"
local state

local function inspect(built)
  local report = built.report
  report.looseSignals, report.looseStops = 0, 0
  for _, entity in ipairs(built.entities) do
    if (entity.type == "rail-signal" or entity.type == "rail-chain-signal") and #entity.get_connected_rails() == 0 then
      report.looseSignals = report.looseSignals + 1
    elseif entity.type == "train-stop" and not entity.connected_rail then
      report.looseStops = report.looseStops + 1
    end
  end
  report.offset = { built.dx, built.dy }
  return report
end

-- Wells lie on the map where the request put them, and the blueprint must land on its `origin` right above them.
local function import(name, spec)
  return stand.import(name, spec, {
    resource = not spec.wells and spec.resource or nil, water = spec.water, position = spec.position,
    before = spec.wells and function(surface)
      for _, well in ipairs(spec.wells) do
        assert(surface.create_entity({ name = spec.resource.name, position = well.position, amount = well.amount }), "no well")
      end
    end
  })
end

local function place_rig(loop)
  local built, rig = loop.built, {}
  for _, entity in ipairs(loop.spec.rig) do
    local placed = built.surface.create_entity({
      name = entity.name, force = "player", direction = entity.direction, position = { entity.x + built.dx, entity.y + built.dy }
    })
    assert(placed, "rig: no " .. entity.name .. " at " .. entity.x .. "," .. entity.y)
    if entity.station then placed.backer_name = entity.station end
    rig[#rig + 1] = placed
  end
  return rig
end

local function setup_loop(spec)
  local built = import(spec.id, spec)
  local loop = { spec = spec, built = built, report = inspect(built), visits = {}, noPath = 0, chests = {} }
  loop.force = game.forces.player
  loop.wells, loop.wellAmounts = spec.wells and built.surface.find_entities_filtered({ type = "resource" }) or {}, {}
  for i, well in ipairs(loop.wells) do loop.wellAmounts[i] = well.amount end
  for _, entity in ipairs(built.entities) do
    if entity.type == "train-stop" then loop.stop = entity end
    if spec.power and entity.type == "boiler" then entity.get_fuel_inventory().insert({ name = spec.item, count = BOOTSTRAP_FUEL }) end
  end
  for _, entity in ipairs(place_rig(loop)) do
    if entity.type == "train-stop" then loop.far = entity end
    if entity.type == "container" then loop.chests[#loop.chests + 1] = entity end
    if entity.type == "storage-tank" then loop.tank = loop.tank or entity end
    if entity.type == "electric-pole" then loop.farPole = entity end
  end
  local source, pole, failure = stand.connect_feeder(built.surface, "player", built.networks, built.dx, built.dy)
  assert(not failure, failure)
  if spec.power then
    -- The station powers both the stand load and its own inserters; the second stop has a separate source.
    source.electric_interface_mode = defines.electric_interface_mode.secondary_input
    source.power_production, source.power_usage, source.electric_buffer_size = 0, 0, 0
    loop.sink, loop.sinkPole, loop.windows = source, pole, {}
    assert(loop.farPole.electric_network_id ~= pole.electric_network_id, "the far station feeds the plant")
  end
  local _, _, far_failure = stand.connect_feeder(built.surface, "player", { loop.farPole }, built.dx, built.dy + 20)
  assert(not far_failure, far_failure)
  loop.train, loop.wagons = stand.spawn_train(built.surface, "player", loop.far, spec.wagon, spec.wagonCount, spec.pitch, "coal")
  local load, unload = loop.stop.backer_name, loop.far.backer_name
  if spec.mode == "unload" then load, unload = unload, load end
  local schedule = loop.train.get_schedule()
  schedule.add_record({ station = load, wait_conditions = { { type = "full", compare_type = "and" } } })
  schedule.add_record({ station = unload, wait_conditions = { { type = "empty", compare_type = "and" } } })
  loop.train.manual_mode = spec.noTrain or false
  return loop
end

local function cargo(loop)
  local sum = 0
  for _, wagon in ipairs(loop.wagons) do
    if loop.spec.isFluid then
      local fluid = wagon.get_fluid(1)
      sum = sum + (fluid and fluid.name == loop.spec.item and fluid.amount or 0)
    else
      sum = sum + wagon.get_inventory(defines.inventory.cargo_wagon).get_item_count(loop.spec.item)
    end
  end
  return sum
end

-- The second station takes and gives any amount.
local function serve_far(loop, tick)
  if loop.spec.isFluid then
    loop.tank.remove_fluid_segment_fluid(1, 1000000)
  elseif tick % 60 == 1 then
    for _, chest in ipairs(loop.chests) do
      local inventory = chest.get_inventory(defines.inventory.chest)
      if loop.spec.mode == "load" then inventory.clear() else inventory.insert({ name = loop.spec.item, count = 100000 }) end
    end
  end
end

-- How much the site gave (drills, pumps on water) and the station burned since the start, by game statistics.
local function totals(loop)
  local surface, item = loop.built.surface, loop.spec.item
  local statistics = loop.spec.isFluid and loop.force.get_fluid_production_statistics(surface) or loop.force.get_item_production_statistics(surface)
  -- Power plants only: how much water the boilers drank.
  local water = loop.spec.power and loop.force.get_fluid_production_statistics(surface).get_output_count("water") or nil
  return { made = statistics.get_input_count(item), used = statistics.get_output_count(item), water = water }
end

local function energy(loop)
  return (loop.sinkPole.electric_network_statistics.input_counts[SINK] or 0) / 1000000
end

local function step_power(loop, tick)
  local started = loop.spec.noTrain and 0 or loop.visits[1] and loop.visits[1].left
  if not loop.powerFrom then
    if not started or tick < started + POWER_DELAY then return end
    local usage = loop.spec.power.plannedMW * 1000000 / 60
    loop.sink.power_usage, loop.sink.electric_buffer_size = usage, 2 * usage
    -- The load buffer is filled once; after that every joule is consumed.
    loop.powerFrom = tick + 60
  elseif tick >= loop.powerFrom and (tick - loop.powerFrom) % POWER_WINDOW == 0 then
    local now = energy(loop)
    if loop.energy then loop.windows[#loop.windows + 1] = (now - loop.energy) * 60 / POWER_WINDOW end
    loop.energy = now
  end
end

local function step_loop(loop, tick)
  if loop.done then return end
  -- The plan ignores depletion, so the deposits' amount is constant, as on the mining stand.
  if tick % 60 == 0 then
    for i, well in ipairs(loop.wells) do well.amount = loop.wellAmounts[i] end
  end
  serve_far(loop, tick)
  if loop.train.state == defines.train_state.no_path or loop.train.state == defines.train_state.path_lost then loop.noPath = loop.noPath + 1 end
  if loop.stop.get_stopped_train() then
    if not loop.visit then loop.visit = { arrived = tick, before = cargo(loop) } end
  elseif loop.visit then
    local visit = loop.visit
    visit.left, visit.after, visit.totals = tick, cargo(loop), totals(loop)
    loop.visits[#loop.visits + 1], loop.visit = visit, nil
  end
  if loop.spec.power then step_power(loop, tick) end
  if loop.spec.ticks and tick >= loop.spec.ticks or not loop.spec.ticks and #loop.visits > loop.spec.trips then
    loop.done, loop.totals = tick, totals(loop)
  end
end

local tick = 0
stand.run(job.outputFile, function()
  if not state then
    game.forces.player.bulk_inserter_capacity_bonus = job.bulkBonus
    state = { imports = {}, loops = {} }
    for i, spec in ipairs(job.imports) do state.imports[i] = inspect(import(spec.id, spec)) end
    for i, spec in ipairs(job.loops) do state.loops[i] = setup_loop(spec) end
    return
  end
  tick = tick + 1
  local all = true
  for _, loop in ipairs(state.loops) do
    step_loop(loop, tick)
    all = all and loop.done ~= nil
  end
  if not all and tick < job.maxTicks then return end
  local result = { imports = state.imports, loops = {} }
  for i, loop in ipairs(state.loops) do
    local report = loop.report
    report.visits, report.noPathTicks, report.doneTick, report.totals = loop.visits, loop.noPath, loop.done, loop.totals or totals(loop)
    report.windowsMW, report.powerFrom = loop.windows, loop.powerFrom
    result.loops[i] = report
  end
  stand.finish(job.outputFile, result)
end)
