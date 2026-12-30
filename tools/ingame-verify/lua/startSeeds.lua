-- Seed of catalyst loops for the whole-factory stand: a blueprint carries no items, so the stand, like a player, puts
-- into every machine of the recipe exactly what the description asks (`start_seeds.lua`, written by src/startSeeds.ts),
-- once on the first tick. `control.lua` itself is unchanged: its bytes are part of the row library's `standHash()`.

local seeds = require("start_seeds")

script.on_nth_tick(1, function(event)
  if not game.get_surface("fbs-1") then return end
  script.on_nth_tick(1, nil)
  local put = {}
  for _, seed in ipairs(seeds) do
    local surface = game.get_surface(seed.surface)
    local machines, inserted = 0, 0
    for _, entity in pairs(surface and surface.find_entities_filtered { name = seed.machine, force = "player" } or {}) do
      local recipe = entity.get_recipe()
      if recipe and recipe.name == seed.recipe then
        local inventory = seed.inventory == "fuel" and entity.get_fuel_inventory() or entity.get_inventory(defines.inventory.crafter_input)
        machines = machines + 1
        inserted = inserted + inventory.insert { name = seed.item, count = seed.count }
      end
    end
    put[#put + 1] = { surface = seed.surface, recipe = seed.recipe, item = seed.item, machines = machines, inserted = inserted }
    if machines == 0 or inserted ~= machines * seed.count then
      error("SEED_REJECTED " .. serpent.line(put[#put]))
    end
  end
  helpers.write_file("start-seeds.json", helpers.table_to_json({ tick = event.tick, seeds = put }), false)
end)

require("stand_control")
