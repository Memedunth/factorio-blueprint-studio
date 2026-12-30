-- Space Age space platform stand: separate from `control.lua` (its bytes are part of the `standHash`).
-- Creates a real space platform with a hub and `space-platform-foundation` tiles (no lab tiles),
-- gravity 0 and pressure 0. Instead of `steel-chest` (needs gravity >= 0.1) it uses `infinity-chest`
-- (`infinity-container`, without surface_conditions restrictions in data/space-age/base-data-updates.lua).
--
-- API names are checked against doc-html\runtime-api.json of the installed game (Factorio 2.1.25):
--   * LuaForce.unlock_space_platforms()
--   * LuaForce.create_space_platform { name, planet, starter_pack }
--   * LuaSpacePlatform.apply_starter_pack(silent)
--   * LuaSpacePlatform.paused, .surface, .hub
--   * LuaSurface.request_to_generate_chunks, .force_generate_chunk_requests, .set_tiles, .count_tiles_filtered
--   * LuaSurface.has_global_electric_network, .ignore_surface_conditions, .get_property
--   * LuaEntity.silent_revive, .disabled_by_script, .loader_container, .infinity_container_filters, .remove_unfiltered_items
--   * LuaInventory.supports_bar, .set_bar, .get_contents, .clear, .insert
--   * LuaTransportLine.insert_at, .get_detailed_contents, .get_contents

local job = require("job")

local OUTWARD = { N = { 0, -1 }, E = { 1, 0 }, S = { 0, 1 }, W = { -1, 0 } }
local OPPOSITE = { N = "S", E = "W", S = "N", W = "E" }
local DIRECTION = {
  N = defines.direction.north, E = defines.direction.east,
  S = defines.direction.south, W = defines.direction.west
}
local BELT_TYPES = { "transport-belt", "underground-belt", "splitter" }
local PIPE_TYPES = { "pipe", "pipe-to-ground" }
local BELT_ITEM_SPACING = 0.25
local PLANNED_BACKLOG_SECONDS = 5
local CHUNK_MARGIN = 32
local FOUNDATION_MARGIN = 12
local CHEST_SAMPLE_TICKS = 15
local SAMPLE_LIMIT = 20

local STATUS_NAME = {}
for name, value in pairs(defines.entity_status) do STATUS_NAME[value] = name end

local state
local damage_counts = {}
local died_counts = {}

local function add_count(counts, key, amount)
  counts[key] = (counts[key] or 0) + amount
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
  return best, best_speed
end

local function fastest_belt()
  local best, best_speed
  for name, prototype in pairs(prototypes.get_entity_filtered { { filter = "type", type = "transport-belt" } }) do
    local speed = prototype.belt_speed
    if not best or speed > best_speed or (speed == best_speed and name < best) then
      best, best_speed = name, speed
    end
  end
  return best, best_speed
end

local function property_values(surface)
  local values = {}
  for name in pairs(prototypes.surface_property) do
    values[name] = surface.get_property(name)
  end
  return values
end

local function setup_force()
  local force = game.forces.player
  force.enable_all_technologies()
  force.reset_technology_effects()
  force.enable_all_recipes()
  force.unlock_space_platforms()
  local research = job.research or {}
  force.inserter_stack_size_bonus = research.inserterStackSizeBonus or 0
  force.bulk_inserter_capacity_bonus = research.bulkInserterCapacityBonus or 3
  force.belt_stack_size_bonus = research.beltStackSizeBonus or 0
  force.mining_drill_productivity_bonus = research.miningProductivityBonus or 0
  return force
end

--- Creates a space platform, places the starter pack (hub at (0, 0)) and lays a solid rectangle
--- of `space-platform-foundation` tiles covering both the hub and the blueprint build area (no holes and no lab-tiles).
local function setup_platform(force, platform_name, bp_width, bp_height)
  local platform = force.create_space_platform {
    name = platform_name,
    planet = "nauvis",
    starter_pack = "space-platform-starter-pack"
  }
  if not platform then error("PLATFORM_CREATE_FAILED") end
  local hub = platform.apply_starter_pack(true)
  platform.paused = true
  local surface = platform.surface
  if not surface then error("PLATFORM_SURFACE_MISSING") end

  local build_x = 0
  local build_y = math.ceil(bp_height / 2) + 28
  local half_w = math.ceil(bp_width / 2) + FOUNDATION_MARGIN
  local half_h = math.ceil(bp_height / 2) + FOUNDATION_MARGIN
  local min_x = math.min(-12, build_x - half_w)
  local max_x = math.max(12, build_x + half_w)
  local min_y = math.min(-12, build_y - half_h)
  local max_y = math.max(12, build_y + half_h)

  local center = { (min_x + max_x) / 2, (min_y + max_y) / 2 }
  local radius = math.ceil((math.max(max_x - min_x, max_y - min_y) / 2 + CHUNK_MARGIN) / 32) + 1
  surface.request_to_generate_chunks(center, radius)
  surface.force_generate_chunk_requests()

  local tiles = {}
  local idx = 1
  for x = min_x, max_x do
    for y = min_y, max_y do
      tiles[idx] = { name = "space-platform-foundation", position = { x, y } }
      idx = idx + 1
    end
  end
  surface.set_tiles(tiles, true)

  local foundation_count = surface.count_tiles_filtered { name = "space-platform-foundation" }
  local lab_count = surface.count_tiles_filtered { name = { "lab-dark-1", "lab-dark-2" } }
  local hub_entity = hub or platform.hub

  local meta = {
    platformName = platform.name,
    platformState = platform.state,
    platformPaused = platform.paused,
    hubName = hub_entity and hub_entity.name or nil,
    hubPosition = hub_entity and { x = hub_entity.position.x, y = hub_entity.position.y } or nil,
    surfaceName = surface.name,
    foundationTiles = foundation_count,
    labTiles = lab_count,
    hasGlobalElectricNetwork = surface.has_global_electric_network,
    ignoreSurfaceConditions = surface.ignore_surface_conditions,
    properties = property_values(surface),
    buildPos = { x = build_x, y = build_y },
    foundationBounds = { minX = min_x, maxX = max_x, minY = min_y, maxY = max_y }
  }
  return platform, surface, hub_entity, meta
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

local function recipe_of(entity)
  if entity.type == "lab" then return "research" end
  local recipe = entity.get_recipe()
  if not recipe and entity.type == "furnace" then
    recipe = entity.previous_recipe and entity.previous_recipe.name
  end
  if not recipe then return nil end
  return prototype_name(recipe.name or recipe)
end

local function world_offset(min_tx, min_ty, stack, entities)
  local bp_entities = stack.get_blueprint_entities()
  if bp_entities and #bp_entities == #entities and #entities > 0 then
    local plan_x, plan_y, world_x, world_y = math.huge, math.huge, math.huge, math.huge
    for _, entity in pairs(bp_entities) do
      plan_x, plan_y = math.min(plan_x, entity.position.x), math.min(plan_y, entity.position.y)
    end
    for _, entity in pairs(entities) do
      world_x, world_y = math.min(world_x, entity.position.x), math.min(world_y, entity.position.y)
    end
    return math.floor(world_x - plan_x + 0.5), math.floor(world_y - plan_y + 0.5)
  end
  local min_x, min_y = math.huge, math.huge
  for _, entity in pairs(entities) do
    local corner = entity.bounding_box.left_top
    min_x = math.min(min_x, math.floor(corner.x))
    min_y = math.min(min_y, math.floor(corner.y))
  end
  return min_x - min_tx, min_y - min_ty
end

local function connect_power(surface, force, entities, meta)
  local eei = surface.create_entity { name = "electric-energy-interface", position = { -8, -8 }, force = force }
  local errors = {}
  if not eei then
    errors[#errors + 1] = "POWER_EEI_NOT_PLACED"
    return nil, errors
  end
  if not surface.has_global_electric_network then
    local networks, wire_counts = {}, {}
    for _, entity in pairs(entities) do
      if entity.type == "electric-pole" then
        local id = entity.electric_network_id
        if id then
          local copper = entity.get_wire_connector(defines.wire_connector_id.pole_copper, true)
          local degree = copper and copper.connection_count or 0
          if not networks[id] or degree < wire_counts[id] then
            networks[id] = entity
            wire_counts[id] = degree
          end
        end
      end
    end
    local feeder = surface.create_entity { name = "medium-electric-pole", position = { -8, -6.5 }, force = force, auto_connect = false }
    if not feeder then
      errors[#errors + 1] = "POWER_FEEDER_NOT_PLACED"
    else
      local connector = feeder.get_wire_connector(defines.wire_connector_id.pole_copper, true)
      for _, pole in pairs(networks) do
        local target = pole.get_wire_connector(defines.wire_connector_id.pole_copper, true)
        if not connector.connect_to(target, false, defines.wire_origin.script) then
          errors[#errors + 1] = "POWER_FEEDER_NOT_WIRED"
        end
      end
    end
  end
  meta.eeiPlaced = true
  return eei, errors
end

local function belt_contents_totals(entities)
  local totals = {}
  for _, entity in pairs(entities) do
    if entity.valid then
      local kind = entity.type
      if kind == "transport-belt" or kind == "underground-belt" or kind == "splitter" then
        for line_idx = 1, entity.get_max_transport_line_index() do
          for _, item in pairs(entity.get_transport_line(line_idx).get_contents()) do
            add_count(totals, item.name, item.count)
          end
        end
      end
    end
  end
  return totals
end

local function flow_totals(surface)
  local force = game.forces.player
  local totals = {}
  for kind, statistics in pairs {
    item = force.get_item_production_statistics(surface),
    fluid = force.get_fluid_production_statistics(surface)
  } do
    local prod, cons = {}, {}
    for name, count in pairs(statistics.input_counts) do prod[name] = count end
    for name, count in pairs(statistics.output_counts) do cons[name] = count end
    totals[kind] = { produced = prod, consumed = cons }
  end
  return totals
end

local function flow_deltas(now, before)
  local deltas = {}
  for kind, totals in pairs(now) do
    local names = {}
    for side, counts in pairs(totals) do
      for name, count in pairs(counts) do
        local prev = (before and before[kind] and before[kind][side] and before[kind][side][name]) or 0
        local delta = count - prev
        if delta ~= 0 then
          names[name] = names[name] or { produced = 0, consumed = 0 }
          names[name][side] = delta
        end
      end
    end
    deltas[kind] = names
  end
  return deltas
end

local function machine_groups(machines, seconds)
  local groups, order = {}, {}
  for _, record in ipairs(machines) do
    local entity = record.entity
    if entity.valid then
      local recipe = recipe_of(entity)
      local key = entity.name .. "|" .. (recipe or "")
      local group = groups[key]
      if not group then
        group = {
          machine = entity.name, recipe = recipe, count = 0,
          productsFinished = 0, crafts = 0, capacityCrafts = 0,
          craftingSpeed = 0, productivityBonus = 0, statuses = {}
        }
        groups[key] = group
        order[#order + 1] = key
      end
      local status = STATUS_NAME[entity.status] or "unknown"
      local speed = entity.crafting_speed
      local finished_delta = entity.products_finished - record.baseline
      local crafts = finished_delta / (1 + entity.productivity_bonus)
      local energy = recipe and prototypes.recipe[recipe] and prototypes.recipe[recipe].energy
      local capacity = energy and energy > 0 and speed * seconds / energy or 0
      group.count = group.count + 1
      group.productsFinished = group.productsFinished + finished_delta
      group.crafts = group.crafts + crafts
      group.capacityCrafts = group.capacityCrafts + capacity
      group.craftingSpeed = group.craftingSpeed + speed
      group.productivityBonus = group.productivityBonus + entity.productivity_bonus
      add_count(group.statuses, status, 1)
    end
  end
  table.sort(order)
  local list = {}
  for _, key in ipairs(order) do
    local g = groups[key]
    g.craftingSpeed = g.craftingSpeed / g.count
    g.productivityBonus = g.productivityBonus / g.count
    list[#list + 1] = g
  end
  return list
end

local function setup_probe()
  local force = setup_force()
  local probe_count = #(job.probes or {})
  local total_w = math.max(64, probe_count * 16 + 32)
  local _, surface, _, meta = setup_platform(force, "fbs-platform-probe", total_w, 48)
  local base_y = meta.buildPos.y
  local results = {}
  local inv = game.create_inventory(1)
  local stack = inv[1]

  for idx, probe in ipairs(job.probes or {}) do
    local pos_x = (idx - (probe_count + 1) / 2) * 16
    local import_result = stack.import_stack(probe.exportString)
    local row = {
      id = probe.id,
      expectBuilt = probe.expectBuilt,
      importResult = import_result,
      ghostCount = 0,
      revivedCount = 0,
      entities = {},
      failed = {}
    }
    if import_result == 0 and stack.valid_for_read then
      local ghosts = stack.build_blueprint {
        surface = surface, force = force, position = { pos_x, base_y },
        build_mode = defines.build_mode.forced, skip_fog_of_war = false
      }
      row.ghostCount = #ghosts
      for _, ghost in pairs(ghosts) do
        if ghost.valid then
          local gname, gpos = ghost.ghost_name, ghost.position
          local _, entity, proxy = ghost.silent_revive { raise_revive = false }
          if entity then
            row.revivedCount = row.revivedCount + 1
            local r = (entity.type == "assembling-machine" or entity.type == "furnace") and recipe_of(entity) or nil
            row.entities[#row.entities + 1] = { name = entity.name, type = entity.type, recipe = r }
            if proxy and proxy.valid then fulfil_insert_plan(proxy, entity) end
          else
            row.failed[#row.failed + 1] = { name = gname, x = gpos.x, y = gpos.y }
          end
        end
      end
    end
    results[#results + 1] = row
  end
  inv.destroy()

  -- Check of the stand substitutes at gravity 0: infinity-chest + turbo-loader + turbo-transport-belt + EEI.
  local hx, hy = -16, base_y - 20
  local loader_name = fastest_loader()
  local belt_name = fastest_belt()
  local eei = surface.create_entity { name = "electric-energy-interface", position = { -8, -8 }, force = force }
  local steel_chest = surface.create_entity { name = "steel-chest", position = { hx + 10.5, hy + 0.5 }, force = force }
  local inf_chest = surface.create_entity { name = "infinity-chest", position = { hx + 0.5, hy + 0.5 }, force = force }
  local loader = surface.create_entity {
    name = loader_name, position = { hx + 2.0, hy + 0.5 }, direction = defines.direction.east,
    force = force, type = "output"
  }
  local belt = surface.create_entity {
    name = belt_name, position = { hx + 3.5, hy + 0.5 }, direction = defines.direction.east, force = force
  }
  local inf_inv = inf_chest and inf_chest.get_inventory(defines.inventory.chest) or nil
  local steel_surface_ok = nil
  if steel_chest then steel_chest.destroy(); steel_surface_ok = true else steel_surface_ok = false end

  local harness = {
    eeiPlaced = eei ~= nil,
    steelChestCreateEntity = steel_surface_ok,
    infinityChestPlaced = inf_chest ~= nil,
    infinityChestType = inf_chest and inf_chest.type or nil,
    infinityChestHasInventory = inf_inv ~= nil,
    infinityChestSupportsBar = inf_inv and inf_inv.supports_bar() or false,
    loaderName = loader_name,
    loaderPlaced = loader ~= nil,
    beltName = belt_name,
    beltPlaced = belt ~= nil
  }

  -- Try to put a metallic-asteroid-chunk on a belt (stack_size = 1).
  if belt then
    local line = belt.get_transport_line(1)
    harness.chunkInsertedOnBelt = line.insert_at(0.5, { name = "metallic-asteroid-chunk", count = 1 }, 1)
  end

  state = {
    mode = "probe", tick = 0, surface = surface, meta = meta,
    probeResults = results, harness = harness, loader = loader, infChest = inf_chest, belt = belt
  }
end

local function finish_probe()
  if state.loader and state.loader.valid then
    local container = state.loader.loader_container
    state.harness.loaderAttachedToInfinityChest = (container ~= nil and state.infChest ~= nil and container.unit_number == state.infChest.unit_number)
    state.harness.loaderDisabledByScriptWritable = true
    state.loader.disabled_by_script = true
    state.harness.loaderDisabledState = state.loader.disabled_by_script
    state.loader.disabled_by_script = false
  end
  helpers.write_file(job.outputFile, helpers.table_to_json({
    mode = "probe",
    factorioVersion = script.active_mods.base,
    mods = script.active_mods,
    platform = state.meta,
    harness = state.harness,
    probes = state.probeResults,
    damage = damage_counts,
    died = died_counts
  }), false)
  script.on_event(defines.events.on_tick, nil)
  script.finish_test(true)
end

local function setup_measure()
  local force = setup_force()
  local _, surface, _, meta = setup_platform(force, "fbs-platform-" .. (job.id or "measure"), job.width, job.height)
  local loader_name, loader_speed = fastest_loader()
  local belt_name, belt_speed = fastest_belt()

  local inv = game.create_inventory(1)
  local stack = inv[1]
  local import_result = stack.import_stack(job.exportString)
  if import_result == 1 or not stack.valid_for_read then
    inv.destroy()
    state = { fatal = "IMPORT_FAILED", meta = meta }
    return
  end

  local build_pos = { meta.buildPos.x, meta.buildPos.y }
  local ghosts = stack.build_blueprint {
    surface = surface, force = force, position = build_pos,
    build_mode = defines.build_mode.forced, skip_fog_of_war = false
  }
  local entities, failed, module_missing = {}, {}, 0
  for _, ghost in pairs(ghosts) do
    if ghost.valid then
      local gname, gpos = ghost.ghost_name, ghost.position
      local _, entity, proxy = ghost.silent_revive { raise_revive = false }
      if entity then
        entities[#entities + 1] = entity
        if proxy and proxy.valid then module_missing = module_missing + fulfil_insert_plan(proxy, entity) end
      else
        if #failed < SAMPLE_LIMIT then failed[#failed + 1] = { name = gname, x = gpos.x, y = gpos.y } end
      end
    end
  end
  local off_x, off_y = world_offset(job.minTx, job.minTy, stack, entities)
  inv.destroy()

  local forbidden_set = {}
  for _, name in ipairs(job.forbiddenEntities or {}) do forbidden_set[name] = true end
  local forbidden_found = {}
  local actual_recipes = {}
  local machines = {}
  for _, entity in ipairs(entities) do
    if forbidden_set[entity.name] then
      add_count(forbidden_found, entity.name, 1)
    end
    local kind = entity.type
    if kind == "assembling-machine" or kind == "furnace" then
      machines[#machines + 1] = { entity = entity, baseline = 0 }
      local r = recipe_of(entity)
      add_count(actual_recipes, entity.name .. "|" .. (r or ""), 1)
    end
  end

  local recipe_problems = {}
  for key, expected in pairs(job.expectedRecipes or {}) do
    local got = actual_recipes[key] or 0
    if got ~= expected then
      recipe_problems[#recipe_problems + 1] = key .. ": " .. got .. " of " .. expected .. " machines have the recipe"
    end
  end

  local _, power_errors = connect_power(surface, force, entities, meta)

  local unpowered = {}
  for _, entity in ipairs(entities) do
    if entity.valid and entity.prototype.electric_energy_source_prototype and entity.type ~= "electric-pole"
      and not entity.is_connected_to_electric_network() then
      unpowered[#unpowered + 1] = {
        name = entity.name,
        tx = math.floor(entity.bounding_box.left_top.x) - off_x,
        ty = math.floor(entity.bounding_box.left_top.y) - off_y
      }
    end
  end

  local seeded = {}
  if job.seeds and #job.seeds > 0 then
    for _, s in ipairs(job.seeds) do
      for _, entity in ipairs(entities) do
        if entity.valid and entity.name == s.machine then
          local r = recipe_of(entity)
          if not s.recipe or r == s.recipe then
            local target_inv = s.inventory == "fuel" and entity.get_fuel_inventory()
              or entity.get_inventory(defines.inventory.crafter_input)
            local inserted = target_inv and target_inv.insert { name = s.item, count = s.count } or 0
            add_count(seeded, s.machine .. "|" .. s.item .. "|" .. s.inventory, inserted)
          end
        end
      end
    end
  end

  local ports = {}
  local planned_feeders, fluid_ports, chest_ports = {}, {}, {}
  for _, port in ipairs(job.ports or {}) do
    local wx = port.tx + off_x
    local wy = port.ty + off_y
    local out = OUTWARD[port.side]
    local entry = {
      port = port,
      total = 0, baseTotal = 0,
      foreign = {}, baseForeign = {},
      windowCounts = {}, windowForeign = {},
      windows = {}, recoveryWindows = {}
    }
    if port.kind == "item" then
      local belt = surface.find_entities_filtered { position = { wx + 0.5, wy + 0.5 }, type = BELT_TYPES }[1]
      if not belt then
        entry.error = "PORT_BELT_MISSING"
      elseif port.entity and belt.name ~= port.entity then
        entry.error = "PORT_ENTITY_MISMATCH:" .. belt.name
      else
        entry.belt = belt
        local feeds = port.direction == "in"
        if feeds and port.plannedSupply then
          local feeder = surface.create_entity {
            name = belt_name, force = force, direction = DIRECTION[OPPOSITE[port.side]],
            position = { wx + 0.5 + out[1], wy + 0.5 + out[2] }
          }
          if not feeder then
            entry.error = "PORT_FEEDER_NOT_PLACED"
          else
            local item_proto = prototypes.item[port.resource]
            local max_stack = item_proto and item_proto.stack_size or 1
            entry.feeder = feeder
            entry.feederSpeed = belt_speed
            entry.stackSize = math.max(1, math.min(port.stackSize or 1, max_stack))
            entry.credit = { 0, 0.5 }
            planned_feeders[#planned_feeders + 1] = entry
          end
        else
          local flow = feeds and OPPOSITE[port.side] or port.side
          local chest = surface.create_entity {
            name = "infinity-chest", force = force,
            position = { wx + 0.5 + 3 * out[1], wy + 0.5 + 3 * out[2] }
          }
          local loader = surface.create_entity {
            name = loader_name, force = force, direction = DIRECTION[flow],
            type = feeds and "output" or "input",
            position = { wx + 0.5 + 1.5 * out[1], wy + 0.5 + 1.5 * out[2] }
          }
          if not (chest and loader) then
            entry.error = "PORT_HARNESS_NOT_PLACED"
          else
            chest.remove_unfiltered_items = false
            chest.infinity_container_filters = {}
            entry.chest = chest
            entry.loader = loader
            entry.inventory = chest.get_inventory(defines.inventory.chest)
            if feeds then
              entry.inventory.insert { name = port.resource, count = 1000000 }
            end
            chest_ports[#chest_ports + 1] = entry
          end
        end
      end
    else
      local pipe = surface.find_entities_filtered { position = { wx + 0.5, wy + 0.5 }, type = PIPE_TYPES }[1]
      if not pipe then
        entry.error = "PORT_PIPE_MISSING"
      elseif not pipe.has_fluid_segment(1) then
        entry.error = "PORT_PIPE_WITHOUT_SEGMENT"
      else
        entry.pipe = pipe
        entry.capacity = pipe.get_fluid_segment_capacity(1)
        entry.fluidCredit = 0
        fluid_ports[#fluid_ports + 1] = entry
      end
    end
    ports[#ports + 1] = entry
  end

  state = {
    mode = "measure", tick = 0, platform = platform, surface = surface, force = force, meta = meta,
    importResult = import_result, ghostCount = #ghosts, revivedCount = #entities,
    failed = failed, moduleSlotsMissing = module_missing,
    entities = entities, machines = machines, ports = ports,
    plannedFeeders = planned_feeders, fluidPorts = fluid_ports, chestPorts = chest_ports,
    actualRecipes = actual_recipes, recipeProblems = recipe_problems,
    forbiddenFound = forbidden_found, unpowered = unpowered, powerErrors = power_errors,
    seeded = seeded, harnessErrors = {},
    loaderInfo = { name = loader_name, itemsPerSecond = loader_speed * 480 },
    beltInfo = { name = belt_name, itemsPerSecond = belt_speed * 480 },
    blocked = false, phase = "warmup",
    before = nil, blockedSnap = nil, after = nil
  }
end

local function check_harness()
  for _, entry in ipairs(state.ports) do
    local loader = entry.loader
    if loader and loader.valid and not entry.error then
      local container = loader.loader_container
      local neighbours = loader.belt_neighbours
      local on_belt = false
      for _, n in pairs(entry.port.direction == "in" and neighbours.outputs or neighbours.inputs) do
        if n.unit_number == entry.belt.unit_number then on_belt = true end
      end
      if not (container and container.unit_number == entry.chest.unit_number) then
        entry.error = "PORT_LOADER_NOT_ATTACHED"
      elseif not on_belt then
        entry.error = "PORT_LOADER_NOT_ON_BELT"
      end
    end
    local feeder = entry.feeder
    if feeder and feeder.valid and not entry.error then
      local on_belt = false
      for _, n in pairs(feeder.belt_neighbours.outputs) do
        if n.unit_number == entry.belt.unit_number then on_belt = true end
      end
      if not on_belt then entry.error = "PORT_FEEDER_NOT_ON_BELT" end
    end
    if entry.error then
      state.harnessErrors[#state.harnessErrors + 1] = entry.port.id .. ": " .. entry.error
    end
  end
end

local function feed_planned()
  local feeders = state.plannedFeeders
  for i = 1, #feeders do
    local entry = feeders[i]
    local feeder = entry.feeder
    if feeder.valid then
      local stack_size = entry.stackSize
      local rate = entry.port.ratePerSecond / 2 / 60
      for lane = 1, 2 do
        local credit = math.min(entry.credit[lane] + rate, stack_size + rate * 60 * PLANNED_BACKLOG_SECONDS)
        if credit >= stack_size then
          local line = feeder.get_transport_line(lane)
          local position = math.min((credit - stack_size) / rate, 1) * entry.feederSpeed
          for _, item in pairs(line.get_detailed_contents()) do
            position = math.min(position, item.position - BELT_ITEM_SPACING)
          end
          if position >= 0 and line.insert_at(position, { name = entry.port.resource, count = stack_size }, stack_size) then
            credit = credit - stack_size
            entry.total = entry.total + stack_size
            add_count(entry.windowCounts, entry.port.resource, stack_size)
          end
        end
        entry.credit[lane] = credit
      end
    end
  end
end

local function pump_fluids()
  local fluid_ports = state.fluidPorts
  for i = 1, #fluid_ports do
    local entry = fluid_ports[i]
    local pipe = entry.pipe
    if pipe.valid then
      if entry.port.direction == "in" then
        local rate = entry.port.ratePerSecond
        local added
        if entry.port.plannedSupply then
          local credit = math.min(entry.fluidCredit + rate / 60, rate * PLANNED_BACKLOG_SECONDS)
          added = pipe.add_fluid_segment_fluid(1, { name = entry.port.resource, amount = credit })
          entry.fluidCredit = credit - added
        else
          added = pipe.add_fluid_segment_fluid(1, { name = entry.port.resource, amount = entry.capacity })
        end
        if added > 0 then
          entry.total = entry.total + added
          add_count(entry.windowCounts, entry.port.resource, added)
        end
      elseif not state.blocked then
        local fluid = pipe.get_fluid_segment_fluid(1)
        local excess = fluid and fluid.amount - entry.capacity * 0.5 or 0
        if excess > 0 then
          local removed = pipe.remove_fluid_segment_fluid(1, excess)
          if removed then
            entry.total = entry.total + removed.amount
            add_count(entry.windowCounts, removed.name, removed.amount)
          end
        end
      end
    end
  end
end

local function sample_chests()
  local chest_ports = state.chestPorts
  for i = 1, #chest_ports do
    local entry = chest_ports[i]
    local inv = entry.inventory
    if inv.valid then
      if entry.port.direction == "in" then
        local taken = inv.insert { name = entry.port.resource, count = 1000000 }
        if taken > 0 then
          entry.total = entry.total + taken
          add_count(entry.windowCounts, entry.port.resource, taken)
        end
      elseif not state.blocked then
        local contents = inv.get_contents()
        for _, item in pairs(contents) do
          if item.name == entry.port.resource then
            entry.total = entry.total + item.count
          else
            add_count(entry.foreign, item.name, item.count)
          end
          add_count(entry.windowCounts, item.name, item.count)
        end
        if #contents > 0 then inv.clear() end
      end
    end
  end
end

local function set_outputs_blocked(blocked)
  state.blocked = blocked
  for _, entry in ipairs(state.ports) do
    if entry.port.direction == "out" then
      if entry.loader and entry.loader.valid then
        entry.loader.disabled_by_script = blocked
      end
      if entry.inventory and entry.inventory.valid and entry.inventory.supports_bar() then
        if blocked then entry.inventory.set_bar(1) else entry.inventory.set_bar() end
      end
    end
  end
end

local function copy_table(t)
  local out = {}
  for k, v in pairs(t) do out[k] = v end
  return out
end

local function mark_baseline()
  for _, record in ipairs(state.machines) do
    if record.entity.valid then record.baseline = record.entity.products_finished end
  end
  state.flowBaseline = flow_totals(state.surface)
  for _, entry in ipairs(state.ports) do
    entry.baseTotal = entry.total
    entry.baseForeign = copy_table(entry.foreign)
    entry.windowCounts = {}
    entry.windows = {}
  end
end

local function close_window(target_field)
  for _, entry in ipairs(state.ports) do
    local list = entry[target_field]
    list[#list + 1] = entry.windowCounts
    entry.windowCounts = {}
  end
end

local function enemy_count(surface)
  if not (surface and surface.valid) then return 0 end
  return surface.count_entities_filtered { force = "enemy" }
end

local function take_snapshot(seconds)
  local outputs, inputs = {}, {}
  for _, entry in ipairs(state.ports) do
    local amount = entry.total - entry.baseTotal
    local foreign_delta = {}
    for name, count in pairs(entry.foreign) do
      local d = count - (entry.baseForeign[name] or 0)
      if d > 0 then foreign_delta[name] = d end
    end
    local row = {
      id = entry.port.id,
      resource = entry.port.resource,
      kind = entry.port.kind,
      planned = entry.port.ratePerSecond,
      count = amount,
      rate = amount / seconds,
      foreign = foreign_delta,
      error = entry.error
    }
    if entry.port.direction == "out" then outputs[#outputs + 1] = row else inputs[#inputs + 1] = row end
  end
  return {
    seconds = seconds,
    outputs = outputs,
    inputs = inputs,
    machines = machine_groups(state.machines, seconds),
    flows = flow_deltas(flow_totals(state.surface), state.flowBaseline),
    belts = belt_contents_totals(state.entities),
    enemies = enemy_count(state.surface)
  }
end

local function finish_measure()
  local recovery = {}
  for _, entry in ipairs(state.ports) do
    if entry.port.direction == "out" then
      recovery[#recovery + 1] = {
        id = entry.port.id,
        resource = entry.port.resource,
        planned = entry.port.ratePerSecond,
        windows = entry.recoveryWindows
      }
    end
  end
  helpers.write_file(job.outputFile, helpers.table_to_json({
    mode = "measure",
    id = job.id,
    factorioVersion = script.active_mods.base,
    mods = script.active_mods,
    platform = state.meta,
    importResult = state.importResult,
    ghostCount = state.ghostCount,
    revivedCount = state.revivedCount,
    expectedEntities = job.expectedEntities,
    failed = state.failed,
    moduleSlotsMissing = state.moduleSlotsMissing,
    actualRecipes = state.actualRecipes,
    recipeProblems = state.recipeProblems,
    forbiddenFound = state.forbiddenFound,
    unpowered = state.unpowered,
    powerErrors = state.powerErrors,
    harnessErrors = state.harnessErrors,
    seeded = state.seeded,
    loader = state.loaderInfo,
    feederBelt = state.beltInfo,
    warmupTicks = job.warmupTicks,
    measureTicks = job.measureTicks,
    blockTicks = job.blockTicks,
    recoverTicks = job.recoverTicks,
    windowTicks = job.windowTicks,
    before = state.before,
    blocked = state.blockedSnap,
    recovery = job.blockTicks and recovery or nil,
    after = state.after,
    enemies = enemy_count(state.surface),
    damage = damage_counts,
    died = died_counts
  }), false)
  script.on_event(defines.events.on_tick, nil)
  script.finish_test(true)
end

script.on_event(defines.events.on_entity_damaged, function(event)
  local entity = event.entity
  if not (state and state.surface and entity.valid and entity.surface.index == state.surface.index) then return end
  local key = (event.damage_type and event.damage_type.name or "?") .. "|" .. entity.name
  add_count(damage_counts, key, 1)
end)

script.on_event(defines.events.on_entity_died, function(event)
  local entity = event.entity
  if not (state and state.surface and entity.valid and entity.surface.index == state.surface.index) then return end
  add_count(died_counts, entity.name, 1)
end)

local function step()
  if not state then
    if job.mode == "probe" then setup_probe() else setup_measure() end
    if state and state.fatal then
      helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = state.fatal, platform = state.meta }), false)
      script.on_event(defines.events.on_tick, nil)
      script.finish_test(false)
    end
    return
  end

  state.tick = state.tick + 1
  local tick = state.tick

  if state.mode == "probe" then
    if tick >= 2 then finish_probe() end
    return
  end

  if tick == 1 then check_harness() end
  if #state.plannedFeeders > 0 then feed_planned() end
  if #state.fluidPorts > 0 then pump_fluids() end
  if #state.chestPorts > 0 and tick % CHEST_SAMPLE_TICKS == 0 then sample_chests() end
  if tick % job.windowTicks == 0 and state.platform and state.platform.valid then
    state.platform.destroy_asteroid_chunks()
  end

  local warmup = job.warmupTicks
  local measure_end = warmup + job.measureTicks
  if tick == warmup then
    state.phase = "measure-before"
    mark_baseline()
    return
  end
  if tick == measure_end then
    state.before = take_snapshot(job.measureTicks / 60)
    if not job.blockTicks then
      finish_measure()
      return
    end
    state.phase = "blocked"
    set_outputs_blocked(true)
    mark_baseline()
    return
  end
  if not job.blockTicks then return end

  local reopen_tick = measure_end + job.blockTicks
  local recover_end = reopen_tick + job.recoverTicks
  local after_end = recover_end + job.measureTicks

  if tick == reopen_tick then
    state.blockedSnap = take_snapshot(job.blockTicks / 60)
    set_outputs_blocked(false)
    state.phase = "recover"
    mark_baseline()
    return
  end
  if state.phase == "recover" and (tick - reopen_tick) % job.windowTicks == 0 then
    close_window("recoveryWindows")
  end
  if tick == recover_end then
    state.phase = "measure-after"
    mark_baseline()
    return
  end
  if tick == after_end then
    state.after = take_snapshot(job.measureTicks / 60)
    finish_measure()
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
