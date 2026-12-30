-- Space Age mode of the stand: a wrapper around the `control.lua` scenario, which the stand puts next to it under the name
-- `stand_control.lua`. `control.lua` itself is not changed: its bytes are part of the `standHash()` of the row library.
--
-- What the wrapper does:
--   1. every blueprint surface ("fbs-N") that `control.lua` creates becomes, at the moment of creation (the game calls
--      `on_surface_created` immediately, inside `game.create_surface`), the surface of the job planet: `LuaPlanet.associate_surface`.
--      A planet has at most one surface, so the Space Age stand places one blueprint per run; if there are more blueprints,
--      the other surfaces get only the planet's properties (`set_property`) and the report shows it;
--   2. neutralises the environment without touching production physics: peaceful mode and no-enemies mode on the surface, no
--      enemy expansion or evolution. `control.lua` itself sets the lab tile and eternal day, the stand mod `neutral-mod`
--      removes Fulgora lightning at the data stage;
--   3. writes `planet.json`: surface properties the game sees, entity damage and deaths, enemies and
--      the number of player force entities on every surface per window.
--
-- API names are checked against doc-html/runtime-api.json of Factorio 2.1.25.

local planet_job = require("planet_job")

local WINDOW_TICKS = 1800
local info = { planet = planet_job.planet, surfaces = {}, damage = {}, died = {}, samples = {} }

local function write()
  helpers.write_file(planet_job.outputFile, helpers.table_to_json(info), false)
end

local function add(counts, key, amount)
  counts[key] = (counts[key] or 0) + amount
end

local function property_values(surface)
  local values = {}
  for name in pairs(prototypes.surface_property) do values[name] = surface.get_property(name) end
  return values
end

script.on_init(function()
  game.map_settings.enemy_expansion.enabled = false
  game.map_settings.enemy_evolution.enabled = false
end)

script.on_event(defines.events.on_surface_created, function(event)
  local surface = game.get_surface(event.surface_index)
  if not (surface and surface.name:sub(1, 4) == "fbs-") then return end
  local record = { name = surface.name, mode = "default" }
  local planet = planet_job.planet and game.planets[planet_job.planet]
  -- A space platform is not a planet: the lab surface gets only its properties (`properties`, block stand).
  if planet_job.properties then
    for name, value in pairs(planet_job.properties) do surface.set_property(name, value) end
    record.mode = "properties-copied"
  elseif planet_job.planet and not planet then
    error("PLANET_UNKNOWN: " .. planet_job.planet)
  end
  if planet then
    if planet.surface == nil then
      planet.associate_surface(surface)
      record.mode = "associated"
    else
      for name, value in pairs(planet.prototype.surface_properties) do surface.set_property(name, value) end
      record.mode = "properties-copied"
    end
  end
  -- Stacks on belts (request `beltStackSize`): `control.lua` does not enable the research for them, and a `stack-inserter` would put one at a time.
  if planet_job.belt_stack_size then game.forces.player.belt_stack_size_bonus = planet_job.belt_stack_size - 1 end
  record.beltStackSize = 1 + game.forces.player.belt_stack_size_bonus
  surface.peaceful_mode = true
  surface.no_enemies_mode = true
  record.planet = surface.planet and surface.planet.name or nil
  record.properties = property_values(surface)
  record.ignoreSurfaceConditions = surface.ignore_surface_conditions
  record.pollutant = surface.pollutant_type and surface.pollutant_type.name or nil
  record.entitiesRequireHeating = planet and planet.prototype.entities_require_heating or false
  info.surfaces[#info.surfaces + 1] = record
  write()
end)

script.on_event(defines.events.on_entity_damaged, function(event)
  local entity = event.entity
  local key = (event.damage_type and event.damage_type.name or "?") .. "|" .. (entity.valid and entity.name or "?")
    .. "|" .. (event.source and event.source.valid and event.source.name or event.cause and event.cause.valid and event.cause.name or "-")
  add(info.damage, key, 1)
end)

script.on_event(defines.events.on_entity_died, function(event)
  add(info.died, event.entity.name .. "|" .. event.entity.surface.name, 1)
  write()
end)

-- Player force entities and enemies on every blueprint surface: what the game removed after building shows in the window difference.
script.on_nth_tick(WINDOW_TICKS, function(event)
  local row = { tick = event.tick, surfaces = {} }
  for _, record in pairs(info.surfaces) do
    local surface = game.get_surface(record.name)
    if surface then
      row.surfaces[record.name] = {
        player = surface.count_entities_filtered { force = "player" },
        enemy = surface.count_entities_filtered { force = "enemy" }
      }
      if planet_job.count_buffers then
        local buffered = 0
        for _, chest in pairs(surface.find_entities_filtered { force = "player", type = "container" }) do
          buffered = buffered + chest.get_inventory(defines.inventory.chest).get_item_count()
        end
        row.surfaces[record.name].buffered = buffered
      end
    end
  end
  info.samples[#info.samples + 1] = row
  write()
end)

-- Seed of catalyst loops: a blueprint carries no items, so the stand puts into every machine of the recipe what the block
-- description says (`seeds`: machine, recipe, item, amount, `input` or `fuel` inventory), once, as soon as the machines
-- appear. What was put is written to `planet.json` (`seeded`).
-- Machines of a seed line; `surface` restricts it to one surface when blueprints with different descriptions stand in the game (request and block batches).
local function seeded_machines(surface, s)
  if s.surface and s.surface ~= surface.name then return {} end
  return surface.find_entities_filtered { name = s.machine, force = "player" }
end

local function seed()
  local found = false
  info.seeded = {}
  for _, record in pairs(info.surfaces) do
    local surface = game.get_surface(record.name)
    if surface then
      for _, s in pairs(planet_job.seeds) do
        for _, entity in pairs(seeded_machines(surface, s)) do
          found = true
          local recipe = entity.get_recipe()
          if not s.wait and (not s.recipe or (recipe and recipe.name == s.recipe)) then
            local inventory = s.inventory == "fuel" and entity.get_fuel_inventory()
              or entity.get_inventory(defines.inventory.crafter_input)
            local inserted = inventory and inventory.insert { name = s.item, count = s.count } or 0
            add(info.seeded, s.machine .. "|" .. s.item .. "|" .. s.inventory, inserted)
          end
        end
      end
    end
  end
  return found
end

if planet_job.seeds and #planet_job.seeds > 0 then
  script.on_nth_tick(2, function()
    if seed() then
      script.on_nth_tick(2, nil)
      write()
    end
  end)
end

-- A seed the description asks to put when the machine already holds the other ingredients for two crafts (`wait`). The description asks to repeat it
-- if the loop stops in the first half hour, so until `late_until` (half an hour) a machine without the item gets it again, at most once a
-- minute; after that the stand adds nothing. The amount and last tick are in `seeded_late`.
local waiting = {}
for _, s in pairs(planet_job.seeds or {}) do
  if s.wait then waiting[#waiting + 1] = s end
end
if #waiting > 0 then
  info.seeded_late = { items = {} }
  local done = {}
  script.on_nth_tick(61, function(event)
    for _, record in pairs(info.surfaces) do
      local surface = game.get_surface(record.name)
      for index, s in pairs(surface and waiting or {}) do
        for _, entity in pairs(seeded_machines(surface, s)) do
          local recipe, key = entity.get_recipe(), index .. "|" .. entity.unit_number
          local due = not done[key] or (event.tick <= planet_job.late_until and event.tick - done[key] >= 3600)
          if due and recipe and recipe.name == s.recipe then
            local inventory = entity.get_inventory(defines.inventory.crafter_input)
            local ready = not entity.is_crafting() and inventory.get_item_count(s.item) == 0
              and entity.get_output_inventory().get_item_count(s.item) == 0
            for _, ingredient in pairs(recipe.ingredients) do
              if ingredient.type == "item" and ingredient.name ~= s.item and inventory.get_item_count(ingredient.name) < 2 * ingredient.amount then ready = false end
            end
            if ready then
              done[key] = event.tick
              add(info.seeded_late.items, s.machine .. "|" .. s.recipe .. "|" .. s.item, inventory.insert { name = s.item, count = s.count })
              info.seeded_late.last_tick = event.tick
            end
          end
        end
      end
    end
  end)
end

-- Repeated seed (`reseed_until`, only for large Gleba loops, per the blueprint description): until this tick once a minute
-- a machine that ran out of what was put gets it again, as a player would. After that the stand adds nothing.
-- The amount and last tick are written to `planet.json` (`reseeded`).
if planet_job.reseed_until then
  info.reseeded = { items = {} }
  script.on_nth_tick(3601, function(event)
    if event.tick == 0 or event.tick > planet_job.reseed_until then return end
    for _, record in pairs(info.surfaces) do
      local surface = game.get_surface(record.name)
      for _, s in pairs(surface and planet_job.seeds or {}) do
        for _, entity in pairs(seeded_machines(surface, s)) do
          local recipe = entity.get_recipe()
          local inventory = not s.wait and recipe and recipe.name == s.recipe and (s.inventory == "fuel" and entity.get_fuel_inventory()
            or entity.get_inventory(defines.inventory.crafter_input))
          if inventory and inventory.get_item_count(s.item) == 0 then
            local inserted = inventory.insert { name = s.item, count = s.count }
            if inserted > 0 then
              add(info.reseeded.items, s.machine .. "|" .. s.recipe .. "|" .. s.item, inserted)
              info.reseeded.last_tick = event.tick
            end
          end
        end
      end
    end
    write()
  end)
end

-- Start-up record (`trace_until`, only for investigations): until this tick, every 10 s the state of every fuel burning machine:
-- crafts, status, fuel, inputs and outputs, spoilage of fuel and inputs in percent. Written to `planet.json` (`trace`).
if planet_job.trace_until then
  info.trace = {}
  script.on_nth_tick(601, function(event)
    if event.tick > planet_job.trace_until then return end
    local row = { t = math.floor(event.tick / 60), m = {} }
    for _, record in pairs(info.surfaces) do
      local surface = game.get_surface(record.name)
      for _, entity in pairs(surface and surface.find_entities_filtered { type = "assembling-machine", force = "player" } or {}) do
        local fuel, recipe = entity.get_fuel_inventory(), entity.get_recipe()
        if fuel and recipe then
          local list = function(inventory)
            local text = {}
            for _, item in pairs(inventory and inventory.get_contents() or {}) do text[#text + 1] = item.name .. ":" .. item.count end
            return table.concat(text, ",")
          end
          local spoiled = function(inventory)
            local text = {}
            for i = 1, inventory and #inventory or 0 do
              local stack = inventory[i]
              if stack.valid_for_read and stack.spoil_percent > 0 then text[#text + 1] = stack.name .. "@" .. math.floor(100 * stack.spoil_percent + 0.5) end
            end
            return table.concat(text, ",")
          end
          local status = "?"
          for name, value in pairs(defines.entity_status) do if value == entity.status then status = name end end
          row.m[#row.m + 1] = { recipe.name, math.floor(entity.position.x), math.floor(entity.position.y), entity.products_finished, status,
            list(fuel), list(entity.get_inventory(defines.inventory.crafter_input)), list(entity.get_output_inventory()),
            spoiled(fuel), spoiled(entity.get_inventory(defines.inventory.crafter_input)) }
        end
      end
    end
    -- Every minute: where on the belts the machine fuel and what it is made from lie, and the average spoilage in percent (`trace_items`).
    if #info.trace % 6 == 0 and planet_job.trace_items then
      row.belts = {}
      for _, record in pairs(info.surfaces) do
        local surface = game.get_surface(record.name)
        for _, belt in pairs(surface and surface.find_entities_filtered { type = { "transport-belt", "underground-belt", "splitter" }, force = "player" } or {}) do
          local age = {}
          for line = 1, belt.get_max_transport_line_index() do
            for _, item in pairs(belt.get_transport_line(line).get_detailed_contents()) do
              age[item.stack.name] = (age[item.stack.name] or 0) + item.stack.spoil_percent * item.stack.count
            end
          end
          for _, name in pairs(planet_job.trace_items) do
            local count = belt.get_item_count(name)
            if count > 0 then
              row.belts[#row.belts + 1] = { name, math.floor(belt.position.x), math.floor(belt.position.y), count, math.floor(100 * (age[name] or 0) / count + 0.5) }
            end
          end
        end
      end
    end
    info.trace[#info.trace + 1] = row
    -- The whole file is rewritten, so a long record is saved every ten minutes of game time, not on every row.
    if #info.trace % 60 == 0 then write() end
  end)
end

require("stand_control")
