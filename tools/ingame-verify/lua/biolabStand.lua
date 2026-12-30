-- Stand checking the 12-pack `biolab` on Nauvis.
-- Separate from `control.lua` (the bytes of `control.lua` are part of the `standHash` of the row library).
-- Checks: blueprint import, power, research pace and 50 % consumption of each of the 12 science packs.

local job = require("job")

local OUTWARD = { left = { -1, 0 }, right = { 1, 0 }, top = { 0, -1 }, bottom = { 0, 1 } }
local INWARD_DIR = {
  left = defines.direction.east, right = defines.direction.west,
  top = defines.direction.south, bottom = defines.direction.north
}
local RESEARCH_CYCLE_SECONDS = 60
local CHUNK_MARGIN = 64

local state

local function add_count(counts, name, amount)
  counts[name] = (counts[name] or 0) + amount
end

local function prototype_name(id)
  return type(id) == "string" and id or id.name
end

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

local function fulfil_insert_plan(proxy, entity)
  local missing = 0
  for _, plan in pairs(proxy.insert_plan) do
    local name = prototype_name(plan.id.name)
    local quality = plan.id.quality and prototype_name(plan.id.quality) or nil
    for _, position in pairs(plan.items.in_inventory or {}) do
      local inventory = entity.get_inventory(position.inventory)
      local slot = inventory and position.stack < #inventory and inventory[position.stack + 1] or nil
      if not (slot and slot.set_stack { name = name, quality = quality, count = position.count or 1 }) then
        missing = missing + 1
      end
    end
  end
  proxy.destroy()
  return missing
end

local function has_exact_science_packs(tech, required, required_count)
  local ingredients = tech.research_unit_ingredients
  if #ingredients ~= required_count then return false end
  for _, ing in pairs(ingredients) do
    if not required[ing.name] or ing.amount ~= 1 then return false end
  end
  return true
end

local function choose_research_technology(force, packs)
  local required = {}
  for _, pack in ipairs(packs) do required[pack] = true end
  local names = {}
  for name in pairs(force.technologies) do names[#names + 1] = name end
  table.sort(names)
  local preferred = force.technologies["research-productivity"]
  if preferred and has_exact_science_packs(preferred, required, #packs) then return preferred end
  local best, best_work = nil, -1
  for _, name in ipairs(names) do
    local tech = force.technologies[name]
    if has_exact_science_packs(tech, required, #packs) then
      local work = tech.research_unit_count * tech.research_unit_energy
      if work > best_work then
        best, best_work = tech, work
      end
    end
  end
  return best
end

local function unlock_prerequisites(tech, visited)
  for _, pre in pairs(tech.prerequisites) do
    if not visited[pre.name] then
      visited[pre.name] = true
      unlock_prerequisites(pre, visited)
      pre.researched = true
    end
  end
end

local function current_research_units()
  local res = state.research
  if not res then return 0 end
  local force = game.forces.player
  local active = force.current_research and force.current_research.name == res.tech.name and force.research_progress or 0
  return res.completedUnits + active * res.unitCount
end

local function maintain_research()
  local res = state.research
  if not res then return end
  local force = game.forces.player
  if force.current_research and force.current_research.name == res.tech.name then
    if force.research_progress >= 0.5 then
      res.completedUnits = res.completedUnits + force.research_progress * res.unitCount
      force.research_progress = 0
    end
  else
    res.tech.researched = false
    force.add_research(res.tech)
  end
end

local function setup()
  local force = game.forces.player
  local surface = game.create_surface("fbs-biolab", {
    width = 256, height = 256, default_enable_all_autoplace_controls = false,
    property_expression_names = {}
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
  local import_problems = {}
  if import_result == 1 or not stack.valid_for_read then
    inv.destroy()
    state = { fatal = "IMPORT_FAILED" }
    return
  end

  local ghosts = stack.build_blueprint { surface = surface, force = force, position = { 0, 0 }, build_mode = defines.build_mode.forced }
  local entities = {}
  local min_x, min_y = math.huge, math.huge
  for _, ghost in pairs(ghosts) do
    local _, revived, proxy = ghost.revive { raise_revive = false }
    if revived then
      entities[#entities + 1] = revived
      local lt = revived.bounding_box.left_top
      min_x = math.min(min_x, math.floor(lt.x))
      min_y = math.min(min_y, math.floor(lt.y))
      if proxy and proxy.valid then
        local missing = fulfil_insert_plan(proxy, revived)
        if missing > 0 then import_problems[#import_problems + 1] = "missing modules: " .. missing end
      end
    else
      import_problems[#import_problems + 1] = "failed revive: " .. (ghost.valid and ghost.ghost_name or "?")
    end
  end
  inv.destroy()

  local off_x = min_x - job.minTx
  local off_y = min_y - job.minTy

  -- Power the electric network through an own pole + electric-energy-interface.
  local poles, labs = {}, {}
  for _, e in pairs(entities) do
    if e.type == "electric-pole" then poles[#poles + 1] = e end
    if e.type == "lab" then labs[#labs + 1] = e end
  end
  local feeder_pole = surface.create_entity { name = "big-electric-pole", position = { off_x - 8, off_y + 2 }, force = force }
  surface.create_entity {
    name = "electric-energy-interface", position = { off_x - 10, off_y + 2 }, force = force
  }
  if poles[1] and feeder_pole then
    feeder_pole.get_wire_connector(defines.wire_connector_id.pole_copper, true)
      .connect_to(poles[1].get_wire_connector(defines.wire_connector_id.pole_copper, true), false)
  end

  local loader_name = fastest_loader()
  local loader_errors = {}
  for _, port in ipairs(job.ports) do
    local d = OUTWARD[port.side]
    local lx = off_x + port.tx + 0.5 + d[1] * 1.5
    local ly = off_y + port.ty + 0.5 + d[2] * 1.5
    local cx = off_x + port.tx + 0.5 + d[1] * 3
    local cy = off_y + port.ty + 0.5 + d[2] * 3
    local loader = surface.create_entity {
      name = loader_name, position = { lx, ly }, direction = INWARD_DIR[port.side], force = force, type = "output"
    }
    local chest = surface.create_entity { name = "infinity-chest", position = { cx, cy }, force = force }
    if chest then
      chest.set_infinity_container_filter(1, { name = port.resource, count = 50, mode = "at-least" })
      chest.remove_unfiltered_items = true
    end
    if not loader or not chest then
      loader_errors[#loader_errors + 1] = "missing loader/chest for " .. port.id
    end
  end

  -- Choice of the 12-pack technology and speed setup.
  local tech = choose_research_technology(force, job.sciencePacks)
  if not tech then
    state = { fatal = "RESEARCH_TECH_NOT_FOUND" }
    return
  end
  force.enable_all_technologies()
  unlock_prerequisites(tech, {})
  tech.researched = false
  force.reset_technology_effects()
  force.enable_all_recipes()
  force.inserter_stack_size_bonus = 0
  force.bulk_inserter_capacity_bonus = 3
  local energy_sec = tech.research_unit_energy / 60
  force.laboratory_speed_modifier = energy_sec / RESEARCH_CYCLE_SECONDS - 1
  force.laboratory_productivity_bonus = 0
  if not force.add_research(tech) then
    state = { fatal = "RESEARCH_NOT_STARTED" }
    return
  end

  -- Refresh the connection with one more time step (not critical: unpowered is checked after warm-up).
  local unpowered = 0
  for _, e in pairs(entities) do
    if e.valid and e.prototype.electric_energy_source_prototype and not e.is_connected_to_electric_network() then
      unpowered = unpowered + 1
    end
  end

  state = {
    tick = 0,
    surface = surface,
    force = force,
    entities = entities,
    labs = labs,
    research = { tech = tech, unitCount = tech.research_unit_count, energySec = energy_sec, completedUnits = 0 },
    importProblems = import_problems,
    loaderErrors = loader_errors,
    unpowered = unpowered,
    baselineUnits = 0,
    baselineConsumed = {},
    measured = false
  }
end

local function consumed_counts()
  local stats = state.force.get_item_production_statistics(state.surface)
  local out = { __spoilage = stats.get_input_count("spoilage") }
  for _, pack in ipairs(job.sciencePacks) do
    out[pack] = stats.get_output_count(pack)
  end
  return out
end

local function finish()
  local seconds = job.measureTicks / 60
  local units = current_research_units() - state.baselineUnits
  local research_actual = units / seconds
  local consumed_now = consumed_counts()
  local packs = {}
  local all_ok = true
  local expected_rate = #state.labs * 2 / RESEARCH_CYCLE_SECONDS
  for _, pack in ipairs(job.sciencePacks) do
    local used = consumed_now[pack] - (state.baselineConsumed[pack] or 0)
    local actual_rate = used / seconds
    local planned_rate = expected_rate * 0.5
    local ratio = research_actual > 0 and (actual_rate / research_actual) or 0
    local err_pct = (actual_rate - planned_rate) / planned_rate * 100
    local proto = prototypes.item[pack]
    local is_spoilable = proto ~= nil and (proto.get_spoil_ticks() or 0) > 0
    if not is_spoilable then
      if math.abs(err_pct) > job.tolerancePct then all_ok = false end
      if math.abs(ratio - 0.5) > 0.0125 then all_ok = false end
    end
    packs[#packs + 1] = {
      pack = pack, planned = planned_rate, consumed = actual_rate,
      ratioToResearch = ratio, errorPct = err_pct, spoilable = is_spoilable
    }
  end
  local spoilage_produced = ((consumed_now.__spoilage or 0) - (state.baselineConsumed.__spoilage or 0)) / seconds
  local research_err_pct = (research_actual - expected_rate) / expected_rate * 100
  if math.abs(research_err_pct) > job.tolerancePct then all_ok = false end
  if #state.importProblems > 0 or #state.loaderErrors > 0 or state.unpowered > 0 then all_ok = false end

  local out = {
    tech = state.research.tech.name,
    labCount = #state.labs,
    plannedLabs = job.expectedLabs,
    entityCount = #state.entities,
    expectedEntities = job.expectedEntities,
    warmupTicks = job.warmupTicks,
    measureTicks = job.measureTicks,
    requestedResearchRate = job.plannedResearchRate,
    researchPlanned = expected_rate,
    researchActual = research_actual,
    researchErrorPct = research_err_pct,
    spoilageProduced = spoilage_produced,
    packs = packs,
    importProblems = state.importProblems,
    loaderErrors = state.loaderErrors,
    unpowered = state.unpowered,
    passed = all_ok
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
  if state.tick % 60 == 0 then maintain_research() end
  if not state.measured and state.tick == job.warmupTicks then
    state.measured = true
    state.baselineUnits = current_research_units()
    state.baselineConsumed = consumed_counts()
    return
  end
  if state.tick == job.warmupTicks + job.measureTicks then
    finish()
  end
end

script.on_event(defines.events.on_research_finished, function(event)
  if not (state and state.research) then return end
  local res = state.research
  if event.research.name == res.tech.name then
    res.completedUnits = res.completedUnits + res.unitCount
    event.research.researched = false
    event.research.force.add_research(event.research)
  end
end)

script.on_event(defines.events.on_tick, function()
  local ok, message = xpcall(step, debug.traceback)
  if not ok then
    script.on_event(defines.events.on_tick, nil)
    helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = message }), false)
    script.finish_test(false)
  end
end)
