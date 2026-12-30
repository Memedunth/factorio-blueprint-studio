-- Fusion plant stand on a lab surface with Nauvis properties.
-- Separate from `control.lua` (its bytes are part of the `standHash` of the row library).
-- The stand places the blueprint, pours coolant once into every reactor and puts a fuel cell into each, gives
-- the network a temporary source for start-up (`bootstrapMW` for `bootstrapTicks`), feeds fuel into the ports and loads
-- the network with exactly the plan (`electric-energy-interface`, `secondary_input`). Measures over the window: load energy,
-- generator output, the plant's own consumption, `neighbour_bonus` of every reactor, burned fuel (cells
-- from statistics plus the change of `remaining_burning_fuel`), coolant in the loop (cold + plasma + hot).
-- API names are checked against doc-html/runtime-api.json of Factorio 2.1.25.

local job = require("job")

local OUTWARD = { left = { -1, 0 }, right = { 1, 0 }, top = { 0, -1 }, bottom = { 0, 1 } }
local INWARD_DIR = {
  left = defines.direction.east, right = defines.direction.west,
  top = defines.direction.south, bottom = defines.direction.north
}
local CHUNK_MARGIN = 64
local SINK_NAME = "electric-energy-interface"

local state

local function fastest_loader()
  local best, best_speed
  for name, prototype in pairs(prototypes.get_entity_filtered { { filter = "type", type = "loader" } }) do
    local speed = prototype.belt_speed
    if not best or speed > best_speed or (speed == best_speed and name < best) then
      best, best_speed = name, speed
    end
  end
  return best
end

--- Loop fluids in entities and pipe segments: every segment is counted once.
local function loop_fluids()
  local totals = { [job.coolant] = 0, [job.hotCoolant] = 0, plasma = 0 }
  local segments = {}
  for _, entity in pairs(state.entities) do
    if entity.valid then
      if entity.type == "pipe" then
        if entity.has_fluid_segment(1) then
          local id = entity.get_fluid_segment_id(1)
          if id and not segments[id] then
            segments[id] = true
            local fluid = entity.get_fluid_segment_fluid(1)
            if fluid then totals[fluid.name] = (totals[fluid.name] or 0) + fluid.amount end
          end
        end
      elseif entity.name == job.reactor or entity.name == job.generator or entity.name == job.cooler then
        for name, amount in pairs(entity.get_fluid_contents()) do
          local key = (name == job.coolant or name == job.hotCoolant) and name or "plasma"
          totals[key] = (totals[key] or 0) + amount
        end
      end
    end
  end
  totals.total = totals[job.coolant] + totals[job.hotCoolant] + totals.plasma
  return totals
end

local function network_counts()
  local stats = state.feeder.electric_network_statistics
  local inputs, outputs = {}, {}
  for name, value in pairs(stats.input_counts) do inputs[name] = value end
  for name, value in pairs(stats.output_counts) do outputs[name] = value end
  return { inputs = inputs, outputs = outputs }
end

local function fuel_state()
  local remaining = 0
  for _, reactor in pairs(state.reactors) do
    if reactor.valid and reactor.burner then remaining = remaining + reactor.burner.remaining_burning_fuel end
  end
  local stats = state.force.get_item_production_statistics(state.surface)
  return { consumed = stats.get_output_count(job.fuel), remaining = remaining }
end

local function setup()
  local force = game.forces.player
  force.enable_all_technologies()
  force.enable_all_recipes()
  local surface = game.create_surface("fbs-fusion", {
    width = 512, height = 512, default_enable_all_autoplace_controls = false, property_expression_names = {}
  })
  surface.generate_with_lab_tiles = true
  surface.always_day = true
  surface.freeze_daytime = true
  surface.peaceful_mode = true
  surface.no_enemies_mode = true
  surface.request_to_generate_chunks({ 0, 0 }, math.ceil((math.max(job.width, job.height) / 2 + CHUNK_MARGIN) / 32) + 1)
  surface.force_generate_chunk_requests()

  local inv = game.create_inventory(1)
  local stack = inv[1]
  local import_result = stack.import_stack(job.exportString)
  if import_result == 1 or not stack.valid_for_read then
    inv.destroy()
    state = { fatal = "IMPORT_FAILED" }
    return
  end
  local ghosts = stack.build_blueprint { surface = surface, force = force, position = { 0, 0 }, build_mode = defines.build_mode.forced }
  local entities, problems = {}, {}
  local min_x, min_y = math.huge, math.huge
  for _, ghost in pairs(ghosts) do
    local _, revived = ghost.revive { raise_revive = false }
    if revived then
      entities[#entities + 1] = revived
      local lt = revived.bounding_box.left_top
      min_x = math.min(min_x, math.floor(lt.x + 0.01))
      min_y = math.min(min_y, math.floor(lt.y + 0.01))
    else
      problems[#problems + 1] = "failed revive: " .. (ghost.valid and ghost.ghost_name or "?")
    end
  end
  inv.destroy()
  if #entities ~= job.expectedEntities then
    problems[#problems + 1] = "entities " .. #entities .. " of " .. job.expectedEntities
  end
  local off_x, off_y = min_x - job.minTx, min_y - job.minTy

  local reactors, generators, coolers, poles = {}, {}, {}, {}
  for _, e in pairs(entities) do
    if e.name == job.reactor then reactors[#reactors + 1] = e end
    if e.name == job.generator then generators[#generators + 1] = e end
    if e.name == job.cooler then
      coolers[#coolers + 1] = e
      local recipe = e.get_recipe()
      if not recipe or recipe.name ~= job.coolingRecipe then
        problems[#problems + 1] = "cooler without " .. job.coolingRecipe .. ": " .. (recipe and recipe.name or "none")
      end
    end
    if e.type == "electric-pole" then poles[#poles + 1] = e end
  end
  if #reactors ~= job.plan.reactors then problems[#problems + 1] = "reactors " .. #reactors .. " of " .. job.plan.reactors end
  if #generators ~= job.plan.generators then problems[#problems + 1] = "generators " .. #generators .. " of " .. job.plan.generators end

  -- Coolant and the first fuel cell into every reactor.
  local poured = 0
  for _, reactor in pairs(reactors) do
    poured = poured + reactor.insert_fluid { name = job.coolant, amount = job.coolantPerReactor }
    local fuel = reactor.get_fuel_inventory()
    if not (fuel and fuel.insert { name = job.fuel, count = 1 } > 0) then problems[#problems + 1] = "fuel rejected" end
  end

  -- Fuel ports: a loader and an infinity chest with fuel.
  local loader_name = fastest_loader()
  for _, port in ipairs(job.ports) do
    local d = OUTWARD[port.side]
    local lx = off_x + port.tx + 0.5 + d[1] * 1.5
    local ly = off_y + port.ty + 0.5 + d[2] * 1.5
    local cx = off_x + port.tx + 0.5 + d[1] * 3
    local cy = off_y + port.ty + 0.5 + d[2] * 3
    local loader = surface.create_entity { name = loader_name, position = { lx, ly }, direction = INWARD_DIR[port.side], force = force, type = "output" }
    local chest = surface.create_entity { name = "infinity-chest", position = { cx, cy }, force = force }
    if chest then
      chest.set_infinity_container_filter(1, { name = port.resource, count = 50, mode = "at-least" })
      chest.remove_unfiltered_items = true
    end
    if not loader or not chest then problems[#problems + 1] = "missing loader/chest for " .. port.id end
  end

  -- Load and temporary source on a separate pole connected to every network of the blueprint.
  local x, y = off_x - 6, off_y + 2
  local feeder = surface.create_entity { name = "medium-electric-pole", position = { x + 2.5, y + 0.5 }, force = force, auto_connect = false }
  local sink = surface.create_entity { name = SINK_NAME, position = { x + 1, y + 1 }, force = force }
  local source = surface.create_entity { name = SINK_NAME, position = { x + 1, y + 3 }, force = force }
  if not (feeder and sink and source) then
    state = { fatal = "FEEDER_NOT_PLACED" }
    return
  end
  sink.electric_interface_mode = defines.electric_interface_mode.secondary_input
  sink.power_production = 0
  sink.power_usage = 0
  sink.electric_buffer_size = job.plannedMW * 1000000 / 60 * 2
  sink.energy = 0
  local start = job.bootstrapMW * 1000000 / 60
  source.power_production = start
  source.power_usage = 0
  source.electric_buffer_size = start * 2
  source.energy = start * 2
  local networks = {}
  local connector = feeder.get_wire_connector(defines.wire_connector_id.pole_copper, true)
  for _, pole in pairs(poles) do
    local id = pole.electric_network_id
    if id and not networks[id] then
      networks[id] = true
      if not connector.connect_to(pole.get_wire_connector(defines.wire_connector_id.pole_copper, true), false, defines.wire_origin.script) then
        problems[#problems + 1] = "feeder not wired"
      end
    end
  end
  local network_count = 0
  for _ in pairs(networks) do network_count = network_count + 1 end

  state = {
    tick = 0, surface = surface, force = force, entities = entities, reactors = reactors, generators = generators,
    coolers = coolers, feeder = feeder, sink = sink, source = source, problems = problems, poured = poured,
    networkCount = network_count, samples = {}
  }
end

local function unpowered()
  local count = 0
  for _, e in pairs(state.entities) do
    if e.valid and e.type ~= "electric-pole" and e.prototype.electric_energy_source_prototype and not e.is_connected_to_electric_network() then
      count = count + 1
    end
  end
  return count
end

local function finish()
  local seconds = job.measureTicks / 60
  local counts = network_counts()
  local base = state.baseline
  local function delta(kind, name) return ((counts[kind][name] or 0) - (base.network[kind][name] or 0)) / 1000000 / seconds end
  local delivered = delta("inputs", SINK_NAME)
  local generated = delta("outputs", job.generator)
  local self_mw, consumers = 0, {}
  for name in pairs(counts.inputs) do
    if name ~= SINK_NAME then
      local value = delta("inputs", name)
      consumers[name] = value
      self_mw = self_mw + value
    end
  end
  local other_sources = {}
  for name in pairs(counts.outputs) do
    if name ~= job.generator then other_sources[name] = delta("outputs", name) end
  end
  local fuel = fuel_state()
  local burned_mj = (fuel.consumed - base.fuel.consumed) * job.fuelMJ + (base.fuel.remaining - fuel.remaining) / 1000000
  local fuel_rate = burned_mj / job.fuelMJ / seconds
  local fluids = loop_fluids()
  local min_total, max_total = math.huge, -math.huge
  for _, sample in ipairs(state.samples) do
    min_total = math.min(min_total, sample.total)
    max_total = math.max(max_total, sample.total)
  end
  local bonus, dry, statuses = {}, 0, {}
  -- `neighbour_bonus` only for the `reactor` type; for fusion, the neighbour connections with a target marked `first`
  -- (several connections to one neighbour give the bonus once).
  for _, reactor in ipairs(state.reactors) do
    local linked = 0
    for _, connection in pairs(reactor.neighbour_connectable_connections or {}) do
      if connection.target and connection.target_real ~= false and connection.first then linked = linked + 1 end
    end
    bonus[#bonus + 1] = linked
  end
  local temperatures = {}
  for _, generator in ipairs(state.generators) do
    local plasma = generator.get_fluid(1)
    if plasma then temperatures[#temperatures + 1] = plasma.temperature end
    local neighbours = generator.get_fluid_box_neighbours(1)
    if not neighbours or #neighbours == 0 then dry = dry + 1 end
    local status = generator.status
    statuses[tostring(status)] = (statuses[tostring(status)] or 0) + 1
  end
  local deviation = (delivered - job.plannedMW) / job.plannedMW * 100
  local drift = base.fluids.total > 0 and (fluids.total - base.fluids.total) / base.fluids.total * 100 or 0
  local passed = #state.problems == 0 and math.abs(deviation) <= job.tolerancePct and state.unpowered == 0
    and math.abs(drift) <= 5 and dry == 0
  local out = {
    plannedMW = job.plannedMW, deliveredMW = delivered, deviationPct = deviation, generatedMW = generated, selfMW = self_mw,
    consumers = consumers, otherSources = other_sources, plan = job.plan,
    neighbourBonus = bonus, generatorsWithoutPlasmaNeighbour = dry, generatorStatus = statuses,
    generatorPlasmaTemperatures = temperatures,
    fuelPerSecond = fuel_rate, fuelBurnedMJ = burned_mj,
    coolant = { start = base.fluids.total, ["end"] = fluids.total, min = min_total, max = max_total, driftPct = drift },
    fluidsStart = base.fluids, fluidsEnd = fluids, poured = state.poured,
    networkCount = state.networkCount, unpowered = state.unpowered, importProblems = state.problems,
    entityCount = #state.entities, warmupTicks = job.warmupTicks, measureTicks = job.measureTicks, passed = passed
  }
  helpers.write_file(job.outputFile, helpers.table_to_json(out), false)
  script.finish_test(true)
end

local function step()
  if not state then
    setup()
    if state and state.fatal then
      helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = state.fatal }), false)
      script.finish_test(false)
    end
    return
  end
  state.tick = state.tick + 1
  if state.tick == job.bootstrapTicks then
    state.source.power_production = 0
    state.source.energy = 0
    state.source.destroy()
    state.sink.power_usage = job.plannedMW * 1000000 / 60
  end
  if state.tick == job.warmupTicks then
    state.unpowered = unpowered()
    state.baseline = { network = network_counts(), fuel = fuel_state(), fluids = loop_fluids() }
  end
  if state.baseline and state.tick % job.sampleTicks == 0 then
    state.samples[#state.samples + 1] = loop_fluids()
  end
  if state.tick == job.warmupTicks + job.measureTicks then finish() end
end

script.on_event(defines.events.on_tick, function()
  local ok, message = xpcall(step, debug.traceback)
  if not ok then
    script.on_event(defines.events.on_tick, nil)
    helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = message }), false)
    script.finish_test(false)
  end
end)
