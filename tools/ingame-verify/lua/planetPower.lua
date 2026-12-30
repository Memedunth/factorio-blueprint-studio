-- Power plant stand on a real planet surface: solar, lightning, steam from acid, heating
-- towers. Separate from `control.lua` (its bytes are part of the `standHash` of the row library).
-- The surface is a lab tile attached to a planet (`LuaPlanet.associate_surface`): the planet's day, sun, pressure and lightning
-- are real. The stand places the blueprint, keeps input ports full, takes everything from outputs, charges the accumulators
-- once and puts in ignition fuel, gives the network a temporary source for start-up, then loads the network with exactly the plan.
-- With `job.resource` this is a mining stand: a patch lies under every drill (the stand keeps the amount of infinite ones constant),
-- the stand powers the network, and the mined amount is measured by production statistics (`job.outputs`: resource -> plan per second).
-- Measures over the window: load energy, generation by type, sag ticks, lowest and final accumulator charge,
-- usage on ports, destroyed and frozen entities.
local job = require("job")
local stand = require("stand")

local SINK = "electric-energy-interface"
local tick, unit = 0, nil
local report = { id = job.id, planet = job.planet, plannedMW = job.plannedMW, problems = {}, damaged = {}, died = {}, days = {} }

local function problem(text) report.problems[#report.problems + 1] = text end
local function add(counts, key, amount) counts[key] = (counts[key] or 0) + amount end

script.on_event(defines.events.on_entity_damaged, function(event) add(report.damaged, event.entity.name, 1) end)
script.on_event(defines.events.on_entity_died, function(event) add(report.died, event.entity.name, 1) end)

--- Puts the surface fluid behind every offshore pump. The offset comes from a trial build of the other entities (like `stand.place_water`, but
--- the tile is the one the planet gives, not always water).
local function place_shore(stack, surface, force, position)
  local plan_x, plan_y, world_x, world_y = math.huge, math.huge, math.huge, math.huge
  local pumps = {}
  for _, e in pairs(stack.get_blueprint_entities()) do
    if prototypes.entity[e.name].type == "offshore-pump" then pumps[#pumps + 1] = e
    else plan_x, plan_y = math.min(plan_x, e.position.x), math.min(plan_y, e.position.y) end
  end
  if #pumps == 0 then return end
  for _, ghost in pairs(stack.build_blueprint { surface = surface, force = force, position = position, build_mode = defines.build_mode.forced }) do
    if prototypes.entity[ghost.ghost_name].type ~= "offshore-pump" then
      world_x, world_y = math.min(world_x, ghost.position.x), math.min(world_y, ghost.position.y)
    end
    ghost.destroy()
  end
  local tiles = {}
  for _, pump in pairs(pumps) do
    local step = stand.DIRECTION_STEP[pump.direction or defines.direction.north]
    local cx, cy = pump.position.x + world_x - plan_x, pump.position.y + world_y - plan_y
    for depth = 1, 3 do for across = -1, 1 do
      tiles[#tiles + 1] = { name = job.shoreTile,
        position = { math.floor(cx + step[1] * depth - step[2] * across), math.floor(cy + step[2] * depth + step[1] * across) } }
    end end
  end
  surface.set_tiles(tiles, true)
end

local function setup_port(surface, force, port, dx, dy)
  local out = stand.OUTWARD[port.side]
  local x, y = dx + port.tx + 0.5, dy + port.ty + 0.5
  if port.kind == "fluid" then
    local pipe = surface.create_entity { name = "infinity-pipe", position = { x + out[1], y + out[2] }, force = force }
    if not pipe then return problem("no infinity pipe at " .. port.id) end
    pipe.destructible = false
    if port.direction == "in" then
      pipe.set_infinity_pipe_filter { name = port.resource, percentage = 1, mode = "at-least" }
    else
      pipe.set_infinity_pipe_filter { name = port.resource, percentage = 0, mode = "at-most" }
    end
    return
  end
  local direction = stand.DIRECTION[port.direction == "in" and stand.OPPOSITE[port.side] or port.side]
  local loader = surface.create_entity {
    name = stand.fastest_loader(), position = { x + out[1] * 1.5, y + out[2] * 1.5 }, direction = direction, force = force,
    type = port.direction == "in" and "output" or "input"
  }
  local chest = surface.create_entity { name = "infinity-chest", position = { x + out[1] * 3, y + out[2] * 3 }, force = force }
  if not (loader and chest) then return problem("no loader or chest at " .. port.id) end
  loader.destructible, chest.destructible = false, false
  if port.direction == "in" then chest.set_infinity_container_filter(1, { name = port.resource, count = 200, mode = "at-least" }) end
  chest.remove_unfiltered_items = true
end

local function setup()
  local force = game.forces.player
  force.enable_all_technologies()
  force.enable_all_recipes()
  local inventory = game.create_inventory(1)
  local stack = inventory[1]
  assert(stack.import_stack(job.exportString) == 0 and stack.valid_for_read, "IMPORT_FAILED")
  local surface = game.create_surface("fbs-power")
  surface.generate_with_lab_tiles = true
  local planet = assert(game.planets[job.planet], "PLANET_UNKNOWN")
  if planet.surface == nil then
    planet.associate_surface(surface)
    report.surfaceMode = "associated"
  else
    for name, value in pairs(planet.prototype.surface_properties) do surface.set_property(name, value) end
    report.surfaceMode = "properties-copied"
  end
  surface.peaceful_mode, surface.no_enemies_mode = true, true
  local position, center, radius = stand.placement_bounds(job, stack)
  surface.request_to_generate_chunks(center, radius)
  surface.force_generate_chunk_requests()
  report.surface = {
    ticksPerDay = surface.ticks_per_day, dusk = surface.dusk, evening = surface.evening, morning = surface.morning, dawn = surface.dawn,
    solar = surface.get_property("solar-power"), solarMultiplier = surface.solar_power_multiplier, pressure = surface.get_property("pressure")
  }
  if job.shoreTile then place_shore(stack, surface, force, position) end
  local entities, ghosts, failed, wells = stand.build(stack, { surface = surface, force = force, position = position, resource = job.resource })
  report.placed, report.expected = #entities, job.expectedCount
  if #entities ~= job.expectedCount then problem("entities " .. #entities .. " of " .. job.expectedCount .. ", ghosts " .. ghosts) end
  for _, f in ipairs(failed) do if #report.problems < 10 then problem("not built: " .. f.name .. " at " .. f.x .. "," .. f.y) end end
  local dx, dy = stand.world_offset(job, stack, entities)
  inventory.destroy()

  local networks, count = stand.networks(entities)
  report.networks = count
  if count ~= 1 then problem("networks " .. count) end
  local sink, feeder, failure = stand.connect_feeder(surface, force, networks, dx, dy)
  if failure then problem(failure) end
  sink.destructible, feeder.destructible = false, false
  sink.electric_interface_mode = defines.electric_interface_mode.secondary_input
  sink.power_production, sink.power_usage = 0, 0
  local usage = job.plannedMW * 1000000 / 60
  if job.resource then
    sink.electric_interface_mode = defines.electric_interface_mode.tertiary_output
    sink.power_production, sink.electric_buffer_size = 1e9, 1e10
    sink.energy = 1e10
  end
  if not job.resource then
    sink.electric_buffer_size = usage * 2
    sink.energy = 0
  end
  local accumulators, burners, unpowered = {}, {}, 0
  for _, e in pairs(entities) do
    if e.type == "accumulator" then
      accumulators[#accumulators + 1] = e
      e.energy = e.electric_buffer_size * (job.charge or 1)
    end
    if job.bootstrapFuel and e.name == job.bootstrapEntity then
      burners[#burners + 1] = e
      if e.get_fuel_inventory().insert { name = job.bootstrapFuel, count = job.bootstrapCount } == 0 then problem("fuel refused by " .. e.name) end
    end
    if e.type ~= "electric-pole" and e.prototype.electric_energy_source_prototype and not e.is_connected_to_electric_network() then unpowered = unpowered + 1 end
  end
  -- Closed loop of a fusion plant: the player pours coolant once, the belt supplies fuel.
  if job.pour then
    for _, e in pairs(entities) do if e.name == job.pour.entity then e.insert_fluid { name = job.pour.fluid, amount = job.pour.amount } end end
  end
  report.unpowered, report.accumulators, report.ignited = unpowered, #accumulators, #burners
  if unpowered > 0 then problem("unpowered " .. unpowered) end
  for _, port in ipairs(job.ports) do setup_port(surface, force, port, dx, dy) end
  unit = { surface = surface, force = force, entities = entities, accumulators = accumulators, sink = sink, feeder = feeder, usage = usage, brownout = 0, minimum = 1, wells = wells }
  if job.bootstrapMW then
    -- Temporary source: inserters and buffers need power until the plant has warmed up.
    local source = surface.create_entity { name = SINK, position = { feeder.position.x - 1.5, feeder.position.y + 2.5 }, force = force }
    source.destructible = false
    source.power_usage, source.power_production = 0, job.bootstrapMW * 1000000 / 60
    source.electric_buffer_size = job.bootstrapMW * 1000000 / 30
    source.energy = source.electric_buffer_size
    unit.source = source
  end
end

local function charge()
  local total = 0
  for _, e in pairs(unit.accumulators) do if e.valid then total = total + e.energy end end
  return total / 1000000
end

local function counts()
  local stats = unit.feeder.electric_network_statistics
  local result = { inputs = {}, outputs = {}, items = {}, fluids = {} }
  for name, value in pairs(stats.input_counts) do result.inputs[name] = value / 1000000 end
  for name, value in pairs(stats.output_counts) do result.outputs[name] = value / 1000000 end
  for _, port in ipairs(job.ports) do
    local kind = port.kind == "fluid" and "fluids" or "items"
    local flow = port.kind == "fluid" and unit.force.get_fluid_production_statistics(unit.surface) or unit.force.get_item_production_statistics(unit.surface)
    result[kind][port.resource] = { used = flow.get_output_count(port.resource), made = flow.get_input_count(port.resource) }
  end
  return result
end

local function delta(now, before, seconds)
  local rates = {}
  for name, value in pairs(now) do rates[name] = (value - (before[name] or 0)) / seconds end
  return rates
end

local function finish()
  local seconds = job.measureTicks / 60
  local now, base = counts(), unit.baseline
  report.consumersMW = delta(now.inputs, base.inputs, seconds)
  report.sourcesMW = delta(now.outputs, base.outputs, seconds)
  report.deliveredMW = report.consumersMW[SINK] or 0
  report.ports = {}
  for _, kind in ipairs({ "items", "fluids" }) do
    for name, flow in pairs(now[kind]) do
      report.ports[name] = { usedPerSecond = (flow.used - base[kind][name].used) / seconds, madePerSecond = (flow.made - base[kind][name].made) / seconds }
    end
  end
  report.brownoutTicks, report.minSatisfaction = unit.brownout, unit.minimum
  report.charge = { startMJ = unit.startCharge, minMJ = unit.minCharge, endMJ = charge(), capacityMJ = 0 }
  for _, e in pairs(unit.accumulators) do if e.valid then report.charge.capacityMJ = report.charge.capacityMJ + e.electric_buffer_size / 1000000 end end
  local lost, frozen, statuses = 0, 0, {}
  local names = {}
  for name, value in pairs(defines.entity_status) do names[value] = name end
  for _, e in pairs(unit.entities) do
    if not e.valid then lost = lost + 1
    else
      if e.is_freezable and e.frozen then frozen = frozen + 1 end
      if e.type == "generator" or e.type == "boiler" or e.type == "reactor" or e.type == "assembling-machine" then
        add(statuses, e.name .. "|" .. (names[e.status] or "?"), 1)
      end
    end
  end
  report.lostEntities, report.frozen, report.statuses = lost, frozen, statuses
  if job.resource then
    report.deviationPct = 0
    for name, planned in pairs(job.outputs) do
      local made = report.ports[name] and report.ports[name].madePerSecond or 0
      local deviation = (made - planned) / planned * 100
      if math.abs(deviation) > math.abs(report.deviationPct) then report.deviationPct = deviation end
    end
  else
    report.deviationPct = (report.deliveredMW - job.plannedMW) / job.plannedMW * 100
  end
  report.passed = #report.problems == 0 and lost == 0 and frozen == 0 and unit.brownout == 0 and math.abs(report.deviationPct) <= job.tolerancePct
  report.measureTicks, report.warmupTicks = job.measureTicks, job.warmupTicks
  stand.finish(job.outputFile, report)
end

stand.run(job.outputFile, function()
  tick = tick + 1
  if tick == 1 then return setup() end
  if tick % 600 == 0 then for _, well in pairs(unit.wells or {}) do if well.valid then well.amount = job.resource.amount end end end
  if tick == (job.loadTick or 2) and not job.resource then
    if unit.source then unit.source.destroy() end
    unit.sink.power_usage = unit.usage
    unit.sink.energy = unit.usage * 2
  end
  if tick == job.warmupTicks then
    unit.baseline, unit.startCharge = counts(), charge()
    unit.minCharge = unit.startCharge
  end
  if tick <= job.warmupTicks then return end
  if job.resource then
    if tick == job.warmupTicks + job.measureTicks then finish() end
    return
  end
  local satisfaction = unit.sink.energy / unit.usage
  if satisfaction < 0.999 then unit.brownout = unit.brownout + 1 end
  unit.minimum = math.min(unit.minimum, satisfaction)
  if tick % 20 == 0 and #unit.accumulators > 0 then unit.minCharge = math.min(unit.minCharge, charge()) end
  if tick == job.warmupTicks + job.measureTicks then finish() end
end)
