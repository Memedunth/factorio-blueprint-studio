-- Space Age planet environment probe for the stand. For each job planet, an own surface of lab
-- tile linked to the planet (`LuaPlanet.associate_surface`; Nauvis already has a surface, so it gets only its
-- properties). The script records which properties the game sees, whether stand entities and Space Age machines can be placed, whether the game
-- rejects recipes with surface conditions, how many enemies appeared, and counts damage to a belt grid over `ticks` ticks.
-- The `neutral` mode turns on the same peaceful mode as `planet.lua`; the `neutral-mod` mod (lightning) is enabled by TypeScript.

local stand = require("stand")
local job = require("job")

local RADIUS_CHUNKS = 3
local GRID_STEP = 4
local GRID_HALF = 60

local result = { planets = {} }
local damage, died = {}, {}

local function add(counts, key, amount) counts[key] = (counts[key] or 0) + amount end
local STATUS_NAME = {}
for status, value in pairs(defines.entity_status) do STATUS_NAME[value] = status end

-- Entities the stand places itself (sources, sinks, power) and Space Age machines: whether they can be placed on the surface.
local PLACEABLE = {
  "steel-chest", "infinity-chest", "infinity-pipe", "electric-energy-interface", "medium-electric-pole", "loader",
  "turbo-loader", "transport-belt", "turbo-transport-belt", "pipe", "foundry", "electromagnetic-plant", "cryogenic-plant",
  "crusher", "recycler", "biochamber", "assembling-machine-3", "chemical-plant", "stone-furnace", "lightning-rod"
}
-- Recipes with surface conditions (`surface_conditions` of the dump): machine and recipe the game should accept only on its planet.
local RECIPES = {
  { machine = "foundry", recipe = "metallurgic-science-pack" },
  { machine = "electromagnetic-plant", recipe = "electromagnetic-science-pack" },
  { machine = "biochamber", recipe = "agricultural-science-pack" },
  { machine = "assembling-machine-3", recipe = "cryogenic-science-pack" },
  { machine = "cryogenic-plant", recipe = "cryogenic-science-pack" },
  { machine = "foundry", recipe = "casting-iron" },
  { machine = "foundry", recipe = "molten-iron-from-lava" }
}

local function probe_surface(name, index)
  local surface = game.create_surface("probe-" .. name)
  local record = { planet = name, mode = "properties-copied" }
  local planet = game.planets[name]
  if planet.surface == nil then
    planet.associate_surface(surface)
    record.mode = "associated"
  else
    for property, value in pairs(planet.prototype.surface_properties) do surface.set_property(property, value) end
  end
  surface.generate_with_lab_tiles = true
  surface.always_day = not job.dayNight
  if job.neutral then
    surface.peaceful_mode = true
    surface.no_enemies_mode = true
  end
  surface.request_to_generate_chunks({ 0, 0 }, RADIUS_CHUNKS)
  surface.force_generate_chunk_requests()
  record.surfacePlanet = surface.planet and surface.planet.name or nil
  record.properties = {}
  for property in pairs(prototypes.surface_property) do record.properties[property] = surface.get_property(property) end
  record.ignoreSurfaceConditions = surface.ignore_surface_conditions
  record.pollutant = surface.pollutant_type and surface.pollutant_type.name or nil
  record.entitiesRequireHeating = planet.prototype.entities_require_heating
  record.enemiesAfterGeneration = surface.count_entities_filtered { force = "enemy" }
  local tiles = {}
  for _, tile in pairs(surface.find_tiles_filtered { area = { { -8, -8 }, { 8, 8 } } }) do add(tiles, tile.name, 1) end
  record.tiles = tiles

  local force = game.forces.player
  record.placeable = {}
  local x = -GRID_HALF - 40
  for _, entity in ipairs(PLACEABLE) do
    local placed = prototypes.entity[entity] and surface.create_entity { name = entity, position = { x, -GRID_HALF - 20 }, force = force }
    record.placeable[entity] = placed and true or false
    if placed then placed.destroy() end
    x = x + 8
  end
  record.recipes = {}
  for i, item in ipairs(RECIPES) do
    local machine = surface.create_entity { name = item.machine, position = { -GRID_HALF - 40 + 8 * i, -GRID_HALF - 32 }, force = force }
    local ok, message = false, "machine not placed"
    if machine then
      ok, message = pcall(machine.set_recipe, item.recipe)
      local recipe = ok and machine.get_recipe()
      ok = ok and recipe ~= nil
      machine.destroy()
    end
    record.recipes[item.machine .. "|" .. item.recipe] = ok and "accepted" or ("refused: " .. tostring(message))
  end

  -- The same path as in the stand (blueprint -> ghosts -> silent_revive): crusher (gravity 0) and an assembler with the lightning rod
  -- recipe (magnetic field 99), into which the stand puts ingredients: whether the game places them and whether the assembler works.
  local inventory = game.create_inventory(1)
  local stack = inventory[1]
  stack.set_stack("blueprint")
  stack.set_blueprint_entities {
    { entity_number = 1, name = "crusher", position = { 0, 1.5 } },
    { entity_number = 2, name = "assembling-machine-3", position = { 6.5, 1.5 }, recipe = "lightning-rod" }
  }
  local built = {}
  for _, ghost in pairs(stack.build_blueprint { surface = surface, force = force, position = { 0, 80 }, build_mode = defines.build_mode.forced }) do
    local ghost_name = ghost.ghost_name
    local _, entity = ghost.silent_revive { raise_revive = false }
    built[ghost_name] = entity and (entity.type == "assembling-machine" and (entity.get_recipe() and entity.get_recipe().name or "no-recipe") or "built") or "refused"
    if entity and entity.name == "assembling-machine-3" then record.rodMachine = entity end
  end
  inventory.destroy()
  record.blueprintBuild = built
  if record.rodMachine then
    local pole = surface.create_entity { name = "medium-electric-pole", position = { 66.5, 66.5 }, force = force }
    local eei = surface.create_entity { name = "electric-energy-interface", position = { 67, 68 }, force = force }
    local machine = record.rodMachine
    pole.teleport { machine.position.x + 2.5, machine.position.y + 0.5 }
    eei.teleport { machine.position.x + 4, machine.position.y + 1 }
    local input = machine.get_inventory(defines.inventory.crafter_input)
    for _, item in pairs { "copper-cable", "steel-plate", "stone-brick" } do input.insert { name = item, count = 50 } end
  end

  -- Lava under the pump (only where it is among the game tiles): whether the pump takes lava, as in player blueprints.
  if name == "vulcanus" then
    local lava = {}
    for dx = -2, 2 do for dy = 1, 4 do lava[#lava + 1] = { name = "lava", position = { 100 + dx, dy } } end end
    surface.set_tiles(lava, true)
    record.lavaPump = surface.create_entity { name = "offshore-pump", position = { 100.5, 0.5 }, direction = defines.direction.south, force = force }
      and true or false
    record.lavaPumpEntity = surface.find_entities_filtered { name = "offshore-pump", position = { 100.5, 0.5 } }[1]
  end

  -- A belt grid without lightning rods: Fulgora lightning strikes it.
  local belts = 0
  for bx = -GRID_HALF, GRID_HALF, GRID_STEP do
    for by = -GRID_HALF, GRID_HALF, GRID_STEP do
      if surface.create_entity { name = "transport-belt", position = { bx + 0.5, by + 0.5 }, force = force } then belts = belts + 1 end
    end
  end
  record.belts = belts
  result.planets[index] = record
  return surface
end

local surfaces = {}
local tick = 0

script.on_event(defines.events.on_entity_damaged, function(event)
  local entity = event.entity
  add(damage, entity.surface.name .. "|" .. (event.damage_type and event.damage_type.name or "?") .. "|"
    .. (event.source and event.source.valid and event.source.name or "-"), 1)
end)

script.on_event(defines.events.on_entity_died, function(event)
  add(died, event.entity.surface.name .. "|" .. event.entity.name, 1)
end)

stand.run(job.outputFile, function()
  tick = tick + 1
  if tick == 1 then
    for index, name in ipairs(job.planets) do surfaces[index] = probe_surface(name, index) end
    return
  end
  if tick < job.ticks then return end
  for index, surface in pairs(surfaces) do
    local record = result.planets[index]
    record.beltsLeft = surface.count_entities_filtered { name = "transport-belt" }
    record.enemiesAtEnd = surface.count_entities_filtered { force = "enemy" }
    local machine = record.rodMachine
    if machine then
      record.rodMachine = nil
      record.rodCrafts = machine.valid and machine.products_finished or nil
      record.rodStatus = machine.valid and STATUS_NAME[machine.status] or nil
    end
    local pump = record.lavaPumpEntity
    if pump then
      record.lavaPumpEntity = nil
      local fluid = pump.valid and pump.get_fluid(1)
      record.lavaPumpFluid = fluid and { name = fluid.name, amount = fluid.amount } or "none"
      record.lavaPumpStatus = pump.valid and STATUS_NAME[pump.status] or nil
    end
  end
  result.damage, result.died, result.ticks = damage, died, tick
  stand.finish(job.outputFile, result)
end)
