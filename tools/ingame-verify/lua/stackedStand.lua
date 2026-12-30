-- Stand for blocks with stacks and `stack-inserter` on a real Space Age planet surface.
-- Separate from `control.lua` (the bytes of `control.lua` are part of the row library's `standHash`).
-- Feeds inputs in stacks (`line.insert_at(pos, { name, count = stackSize })`) at the planned rate,
-- takes the output through `turbo-loader` + `steel-chest` and measures steady output over `measureTicks`.

local job = require("job")

local OUTWARD = { left = { -1, 0 }, right = { 1, 0 }, top = { 0, -1 }, bottom = { 0, 1 } }
local INWARD_DIR = {
  left = defines.direction.east, right = defines.direction.west,
  top = defines.direction.south, bottom = defines.direction.north
}
local OUTWARD_DIR = {
  left = defines.direction.west, right = defines.direction.east,
  top = defines.direction.north, bottom = defines.direction.south
}
local BELT_ITEM_SPACING = 0.25
local PLANNED_BACKLOG_SECONDS = 5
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

local function setup()
  local force = game.forces.player
  force.enable_all_technologies()
  force.reset_technology_effects()
  force.enable_all_recipes()
  force.inserter_stack_size_bonus = 0
  force.bulk_inserter_capacity_bonus = 11
  force.belt_stack_size_bonus = 3

  local surface = game.create_surface("fbs-stacked", {
    width = 256, height = 256, default_enable_all_autoplace_controls = false,
    property_expression_names = {}
  })
  local surface_mode = "default"
  local planet = job.planet and game.planets[job.planet]
  if planet then
    if planet.surface == nil then
      planet.associate_surface(surface)
      surface_mode = "associated"
    else
      for name, value in pairs(planet.prototype.surface_properties) do surface.set_property(name, value) end
      surface_mode = "properties-copied"
    end
  end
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

  -- Check machine recipes.
  local actual_recipes = {}
  local poles = {}
  for _, e in pairs(entities) do
    if e.type == "electric-pole" then poles[#poles + 1] = e end
    if e.type == "assembling-machine" then
      local r = e.get_recipe()
      local key = e.name .. "|" .. (r and r.name or "")
      add_count(actual_recipes, key, 1)
    end
  end
  for key, expected in pairs(job.expectedRecipes or {}) do
    local got = actual_recipes[key] or 0
    if got ~= expected then
      import_problems[#import_problems + 1] = key .. ": " .. got .. " of " .. expected .. " machines"
    end
  end

  -- Power.
  local feeder_pole = surface.create_entity { name = "big-electric-pole", position = { off_x - 8, off_y + 2 }, force = force }
  surface.create_entity {
    name = "electric-energy-interface", position = { off_x - 10, off_y + 2 }, force = force
  }
  if poles[1] and feeder_pole then
    feeder_pole.get_wire_connector(defines.wire_connector_id.pole_copper, true)
      .connect_to(poles[1].get_wire_connector(defines.wire_connector_id.pole_copper, true), false)
  end

  local loader_name = fastest_loader()
  local feeders, sinks = {}, {}
  for _, port in ipairs(job.ports) do
    local d = OUTWARD[port.side]
    local px = off_x + port.tx + d[1] + 0.5
    local py = off_y + port.ty + d[2] + 0.5
    if port.direction == "in" then
      if port.kind == "item" then
        local belt = surface.create_entity { name = "turbo-transport-belt", position = { px, py }, direction = INWARD_DIR[port.side], force = force }
        if not belt then
          import_problems[#import_problems + 1] = "missing feeder belt for " .. port.id
        else
          feeders[#feeders + 1] = {
            port = port, belt = belt, speed = belt.prototype.belt_speed,
            stackSize = port.stackSize or 1, credit = { 0, 0 }, fed = 0, baseFed = 0
          }
        end
      else
        local pipe = surface.create_entity { name = "pipe", position = { px, py }, force = force }
        if pipe then
          feeders[#feeders + 1] = { port = port, pipe = pipe, capacity = pipe.get_fluid_segment_capacity(1), fed = 0, baseFed = 0 }
        end
      end
    else
      if port.kind == "item" then
        local lx = off_x + port.tx + 0.5 + d[1] * 1.5
        local ly = off_y + port.ty + 0.5 + d[2] * 1.5
        local cx = off_x + port.tx + 0.5 + d[1] * 3
        local cy = off_y + port.ty + 0.5 + d[2] * 3
        local loader = surface.create_entity {
          name = loader_name, position = { lx, ly }, direction = OUTWARD_DIR[port.side], force = force, type = "input"
        }
        local chest = surface.create_entity { name = "steel-chest", position = { cx, cy }, force = force }
        if not loader or not chest then
          import_problems[#import_problems + 1] = "missing sink loader/chest for " .. port.id
        else
          sinks[#sinks + 1] = { port = port, inv = chest.get_inventory(defines.inventory.chest), got = 0, baseGot = 0 }
        end
      else
        local pipe = surface.create_entity { name = "pipe", position = { px, py }, force = force }
        if pipe then
          sinks[#sinks + 1] = { port = port, pipe = pipe, capacity = pipe.get_fluid_segment_capacity(1), got = 0, baseGot = 0 }
        end
      end
    end
  end

  local unpowered = 0
  for _, e in pairs(entities) do
    if e.valid and e.prototype.electric_energy_source_prototype and not e.is_connected_to_electric_network() then
      unpowered = unpowered + 1
    end
  end

  state = {
    tick = 0, surface = surface, surfaceMode = surface_mode, force = force,
    entities = entities, feeders = feeders, sinks = sinks,
    importProblems = import_problems, unpowered = unpowered, measured = false
  }
end

local function step_io()
  for _, f in ipairs(state.feeders) do
    if f.belt and f.belt.valid then
      local stack_size = f.stackSize
      local rate = f.port.ratePerSecond / 2 / 60
      for lane = 1, 2 do
        local credit = math.min(f.credit[lane] + rate, stack_size + rate * 60 * PLANNED_BACKLOG_SECONDS)
        if credit >= stack_size then
          local line = f.belt.get_transport_line(lane)
          local position = math.min((credit - stack_size) / rate, 1) * f.speed
          for _, item in pairs(line.get_detailed_contents()) do
            position = math.min(position, item.position - BELT_ITEM_SPACING)
          end
          if position >= 0 and line.insert_at(position, { name = f.port.resource, count = stack_size }, stack_size) then
            credit = credit - stack_size
            f.fed = f.fed + stack_size
          end
        end
        f.credit[lane] = credit
      end
    elseif f.pipe and f.pipe.valid then
      local added = f.pipe.add_fluid_segment_fluid(1, { name = f.port.resource, amount = f.capacity })
      if added > 0 then f.fed = f.fed + added end
    end
  end
  for _, s in ipairs(state.sinks) do
    if s.inv and s.inv.valid then
      local count = s.inv.get_item_count(s.port.resource)
      if count > 0 then
        s.got = s.got + count
        s.inv.clear()
      end
    elseif s.pipe and s.pipe.valid then
      local fluid = s.pipe.get_fluid_segment_fluid(1)
      local excess = fluid and fluid.amount - s.capacity * 0.5 or 0
      if excess > 0 then
        local removed = s.pipe.remove_fluid_segment_fluid(1, excess)
        if removed then s.got = s.got + removed.amount end
      end
    end
  end
end

local function finish()
  local seconds = job.measureTicks / 60
  local by_out = {}
  local planned_by_out = {}
  for _, s in ipairs(state.sinks) do
    local res = s.port.resource
    by_out[res] = (by_out[res] or 0) + (s.got - s.baseGot) / seconds
    planned_by_out[res] = (planned_by_out[res] or 0) + s.port.ratePerSecond
  end
  local outputs = {}
  local all_ok = #state.importProblems == 0 and state.unpowered == 0
  for res, planned in pairs(planned_by_out) do
    local actual = by_out[res] or 0
    local err_pct = planned > 0 and ((actual - planned) / planned * 100) or 0
    if math.abs(err_pct) > job.tolerancePct then all_ok = false end
    outputs[#outputs + 1] = { resource = res, planned = planned, actual = actual, errorPct = err_pct }
  end
  local by_in = {}
  local planned_by_in = {}
  for _, f in ipairs(state.feeders) do
    local res = f.port.resource
    by_in[res] = (by_in[res] or 0) + (f.fed - f.baseFed) / seconds
    planned_by_in[res] = (planned_by_in[res] or 0) + f.port.ratePerSecond
  end
  local inputs = {}
  for res, planned in pairs(planned_by_in) do
    inputs[#inputs + 1] = { resource = res, planned = planned, fed = by_in[res] or 0 }
  end
  helpers.write_file(job.outputFile, helpers.table_to_json({
    id = job.id,
    planet = job.planet,
    surfaceMode = state.surfaceMode,
    entityCount = #state.entities,
    expectedEntities = job.expectedEntities,
    warmupTicks = job.warmupTicks,
    measureTicks = job.measureTicks,
    inputs = inputs,
    outputs = outputs,
    importProblems = state.importProblems,
    unpowered = state.unpowered,
    passed = all_ok
  }), false)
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
  step_io()
  if not state.measured and state.tick == job.warmupTicks then
    state.measured = true
    for _, f in ipairs(state.feeders) do f.baseFed = f.fed end
    for _, s in ipairs(state.sinks) do s.baseGot = s.got end
    return
  end
  if state.tick == job.warmupTicks + job.measureTicks then
    finish()
  end
end

script.on_event(defines.events.on_tick, function()
  local ok, message = xpcall(step, debug.traceback)
  if not ok then
    script.on_event(defines.events.on_tick, nil)
    helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = message }), false)
    script.finish_test(false)
  end
end)
