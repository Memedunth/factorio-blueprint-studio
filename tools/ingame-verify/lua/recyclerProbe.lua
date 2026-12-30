-- Recycler probe on Fulgora: where a `recycler` with the `scrap-recycling` recipe puts its products, whether an
-- inserter takes them, and what happens when one of the 12 products cannot leave. No engine blueprint here: the script
-- places the recyclers itself, one cell per variant, powers them by `electric-energy-interface` through a substation and
-- tops up the input with scrap every second. It writes rows every `job.sampleTicks` ticks.
--
--   ground   — there is nothing on the output tile;
--   belt     — a belt leads from the machine; the stand removes and counts everything on it every second;
--   chest    — a chest; the stand empties and counts it every second;
--   inserters — the output tile is empty, on each side an inserter takes from the machine into a chest;
--   blocked  — a chest with no room for `iron-gear-wheel`, while the other 11 products have a slot each with 1 item.

local stand = require("stand")
local job = require("job")

local SPACING = 24
local REFUSED = "iron-gear-wheel"
local PRODUCTS = {
  "iron-gear-wheel", "solid-fuel", "concrete", "ice", "steel-plate", "battery", "stone", "advanced-circuit",
  "copper-cable", "processing-unit", "low-density-structure", "holmium-ore"
}
local DIRS = { N = defines.direction.north, E = defines.direction.east, S = defines.direction.south, W = defines.direction.west }
local STEP = { N = { 0, -1 }, E = { 1, 0 }, S = { 0, 1 }, W = { -1, 0 } }
local STATUS_NAME = {}
for status, value in pairs(defines.entity_status) do STATUS_NAME[value] = status end

local function add(counts, key, amount) counts[key] = (counts[key] or 0) + amount end

local surface, force
local cells = {}
local tick = 0

local function inside(entity, position)
  local box = entity.bounding_box
  return position.x > box.left_top.x and position.x < box.right_bottom.x and position.y > box.left_top.y and position.y < box.right_bottom.y
end

--- An inserter on a tile next to the machine that takes from the machine; the chest is where it puts.
local function inserter_from(machine, x, y, side)
  for _, dir in ipairs { DIRS.N, DIRS.E, DIRS.S, DIRS.W } do
    local inserter = surface.create_entity { name = "fast-inserter", position = { x, y }, direction = dir, force = force }
    if inserter and inside(machine, inserter.pickup_position) then
      local chest = surface.create_entity { name = "steel-chest", position = inserter.drop_position, force = force }
      return { side = side, inserter = inserter, chest = chest, taken = {} }
    end
    if inserter then inserter.destroy() end
  end
  return { side = side, error = "no inserter direction picks from the machine" }
end

local function make_cell(index, variant, dir_name)
  local cx, cy = (index % 6) * SPACING, math.floor(index / 6) * SPACING
  local cell = { variant = variant, dir = dir_name, collected = {}, rows = {}, statuses = {}, ground = {} }
  local machine = surface.create_entity { name = "recycler", position = { cx, cy }, direction = DIRS[dir_name], force = force }
  cell.machine = machine
  surface.create_entity { name = "substation", position = { cx + 6, cy + 6 }, force = force }
  surface.create_entity { name = "electric-energy-interface", position = { cx + 9, cy + 6 }, force = force }
  local drop = machine.drop_position
  cell.position = { x = machine.position.x, y = machine.position.y }
  cell.dropPosition = { x = drop.x, y = drop.y }
  cell.dropVector = { x = drop.x - machine.position.x, y = drop.y - machine.position.y }
  local tile = { math.floor(drop.x) + 0.5, math.floor(drop.y) + 0.5 }
  cell.dropTile = { x = math.floor(drop.x) - math.floor(machine.bounding_box.left_top.x + 0.01), y = math.floor(drop.y) - math.floor(machine.bounding_box.left_top.y + 0.01) }
  if variant == "belt" then
    cell.belt = surface.create_entity { name = "transport-belt", position = tile, direction = DIRS[dir_name], force = force }
  elseif variant == "chest" or variant == "blocked" then
    cell.chest = surface.create_entity { name = "steel-chest", position = tile, force = force }
    if variant == "blocked" then
      local inventory = cell.chest.get_inventory(defines.inventory.chest)
      local slot = 1
      for _, product in ipairs(PRODUCTS) do
        if product ~= REFUSED then
          inventory[slot].set_stack { name = product, count = 1 }
          slot = slot + 1
        end
      end
      for i = slot, #inventory do inventory[i].set_stack { name = "iron-plate", count = 100 } end
    end
  elseif variant == "inserters" then
    -- A 2×4 recycler rotated north: tiles x ∈ {−1, 0}, y ∈ {−2…1} from the center; the output goes to (−1, −3).
    cell.inserters = {
      inserter_from(machine, cx + 0.5, cy - 2.5, "N"), inserter_from(machine, cx - 0.5, cy + 2.5, "S"),
      inserter_from(machine, cx - 1.5, cy - 0.5, "W"), inserter_from(machine, cx + 1.5, cy - 0.5, "E")
    }
  end
  cell.dropTarget = machine.drop_target and machine.drop_target.name or nil
  return cell
end

local function feed(cell)
  local input = cell.machine.get_inventory(defines.inventory.crafter_input)
  local have = input.get_item_count("scrap")
  if have < 40 then input.insert { name = "scrap", count = 50 - have } end
end

local function drain(cell)
  if cell.belt then
    for line = 1, cell.belt.get_max_transport_line_index() do
      local transport = cell.belt.get_transport_line(line)
      for _, item in pairs(transport.get_contents()) do add(cell.collected, item.name, item.count); add(cell.collected, "lane" .. line, item.count) end
      transport.clear()
    end
  elseif cell.chest and cell.variant == "chest" then
    local inventory = cell.chest.get_inventory(defines.inventory.chest)
    for _, item in pairs(inventory.get_contents()) do add(cell.collected, item.name, item.count) end
    inventory.clear()
  end
  for _, side in pairs(cell.inserters or {}) do
    if side.chest then
      local inventory = side.chest.get_inventory(defines.inventory.chest)
      for _, item in pairs(inventory.get_contents()) do add(side.taken, item.name, item.count) end
      inventory.clear()
    end
  end
end

local function contents(inventory)
  local out = {}
  for _, item in pairs(inventory.get_contents()) do out[item.name] = (out[item.name] or 0) + item.count end
  return out
end

local function sample(cell)
  local machine = cell.machine
  local status = STATUS_NAME[machine.status] or "?"
  add(cell.statuses, status, 1)
  if status ~= "working" and not cell.firstStop then cell.firstStop = { tick = tick, status = status, crafts = machine.products_finished } end
  for _, item in pairs(surface.find_entities_filtered { type = "item-entity", position = cell.dropPosition, radius = 3 }) do
    local key = item.stack.name .. "@" .. item.position.x .. "," .. item.position.y
    if not cell.ground[key] then cell.ground[key] = tick end
  end
  if tick % 1800 == 0 then
    cell.rows[#cell.rows + 1] = { tick = tick, crafts = machine.products_finished, status = status,
      output = contents(machine.get_inventory(defines.inventory.crafter_output)) }
  end
end

local function finish()
  local result = { cells = {}, ticks = tick, surface = surface.name, planet = surface.planet and surface.planet.name or nil }
  for index, cell in ipairs(cells) do
    local sides = {}
    for _, side in pairs(cell.inserters or {}) do
      sides[#sides + 1] = { side = side.side, error = side.error, taken = side.taken,
        pickup = side.inserter and { x = side.inserter.pickup_position.x, y = side.inserter.pickup_position.y } or nil }
    end
    local machine = cell.machine
    result.cells[index] = {
      variant = cell.variant, dir = cell.dir, position = cell.position, dropPosition = cell.dropPosition, dropVector = cell.dropVector,
      dropTile = cell.dropTile, dropTarget = cell.dropTarget, crafts = machine.products_finished, statuses = cell.statuses,
      firstStop = cell.firstStop, collected = cell.collected, inserters = sides, ground = cell.ground, rows = cell.rows,
      output = contents(machine.get_inventory(defines.inventory.crafter_output)),
      chest = cell.chest and contents(cell.chest.get_inventory(defines.inventory.chest)) or nil,
      recipe = machine.previous_recipe and (type(machine.previous_recipe.name) == "string" and machine.previous_recipe.name
        or machine.previous_recipe.name.name) or nil
    }
  end
  stand.finish(job.outputFile, result)
end

stand.run(job.outputFile, function()
  tick = tick + 1
  if tick == 1 then
    force = game.forces.player
    force.enable_all_recipes()
    surface = game.create_surface("probe-recycler")
    local planet = game.planets.fulgora
    planet.associate_surface(surface)
    surface.generate_with_lab_tiles = true
    surface.always_day = true
    surface.peaceful_mode = true
    surface.request_to_generate_chunks({ 64, 32 }, 5)
    surface.force_generate_chunk_requests()
    local index = 0
    for _, variant in ipairs { "ground", "belt", "chest" } do
      for _, dir_name in ipairs { "N", "E", "S", "W" } do
        cells[#cells + 1] = make_cell(index, variant, dir_name)
        index = index + 1
      end
    end
    cells[#cells + 1] = make_cell(index, "inserters", "N")
    cells[#cells + 1] = make_cell(index + 1, "blocked", "N")
    return
  end
  for _, cell in ipairs(cells) do
    if tick % job.sampleTicks == 0 then
      feed(cell)
      drain(cell)
      sample(cell)
    end
  end
  if tick >= job.ticks then finish() end
end)
