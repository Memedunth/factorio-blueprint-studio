-- A mall in the real game. The ports keep both lanes of their belts full of one material and their pipes full of one fluid.
-- The stand notes when every chest has reached its limit, and looks for foreign items in the chests. Then it empties them all:
-- a mall that stood still has to fill them again. A mall on robots gets its robots, and provider chests beside it that never run out.
local job = require("job")
local stand = require("stand")

local CHECK_EVERY = 10
local state

local function setup(spec)
  local built = stand.import(spec.id, spec)
  local _, _, failure = stand.connect_feeder(built.surface, "player", built.networks, built.dx, built.dy)
  assert(not failure, failure)
  local function at(tile, types)
    local found = built.surface.find_entities_filtered({ type = types, position = { tile.tx + built.dx + 0.5, tile.ty + built.dy + 0.5 } })
    return assert(found[1], "nothing at " .. tile.tx .. "," .. tile.ty)
  end
  local mall = { report = built.report, ports = {}, chests = {} }
  for i, port in ipairs(spec.ports) do
    mall.ports[i] = { belt = at(port, port.fluid and { "pipe", "pipe-to-ground" } or "transport-belt"), item = port.item, fluid = port.fluid }
  end
  for i, chest in ipairs(spec.chests) do
    mall.chests[i] = { entity = at(chest, { "container", "logistic-container" }), item = chest.item, count = chest.count, foreign = 0, items = 0, drained = 0 }
  end
  mall.providers = {}
  for i, source in ipairs(spec.providers or {}) do
    local position = { source.tx + built.dx + 0.5, source.ty + built.dy + 0.5 }
    local chest = built.surface.create_entity({ name = "passive-provider-chest", force = "player", position = position })
    mall.providers[i] = { entity = assert(chest, "no room for the provider of " .. source.item), item = source.item }
  end
  if spec.robots then
    local roboports = built.surface.find_entities_filtered({ type = "roboport" })
    assert(#roboports > 0, "the mall has no roboport")
    for _, roboport in ipairs(roboports) do
      roboport.get_inventory(defines.inventory.roboport_robot).insert({ name = "logistic-robot", count = math.ceil(spec.robots / #roboports) })
    end
  end
  return mall
end

local function step_mall(mall, tick)
  for _, port in ipairs(mall.ports) do
    if port.fluid then port.belt.insert_fluid({ name = port.item, amount = 1000 }) end
    for index = 1, port.fluid and 0 or 2 do
      local line = port.belt.get_transport_line(index)
      if line.can_insert_at_back() then line.insert_at_back({ name = port.item }) end
    end
  end
  if tick % CHECK_EVERY ~= 0 then return mall.full end
  for _, source in ipairs(mall.providers) do source.entity.insert({ name = source.item, count = 1000000 }) end
  mall.full = true
  for _, chest in ipairs(mall.chests) do
    local own = chest.entity.get_item_count(chest.item)
    -- Nobody but the player may take from the stock.
    chest.drained = math.max(chest.drained, chest.items - own)
    chest.items, chest.foreign = own, math.max(chest.foreign, chest.entity.get_item_count() - own)
    if own >= chest.count then
      if mall.emptied then chest.againTick = chest.againTick or tick - mall.emptied else chest.fullTick = chest.fullTick or tick end
    else mall.full = false end
  end
  if mall.full and not mall.emptied then
    mall.emptied, mall.full = tick, false
    for _, chest in ipairs(mall.chests) do chest.entity.get_inventory(defines.inventory.chest).clear(); chest.items = 0 end
  end
  return mall.full
end

local tick = 0
stand.run(job.outputFile, function()
  if not state then
    state = {}
    -- Without its technology a recipe stands still in a machine: only belts, furnaces and chests would fill up.
    game.forces.player.enable_all_recipes()
    game.forces.player.worker_robots_speed_modifier = job.robotSpeedBonus
    game.forces.player.worker_robots_storage_bonus = job.robotStorageBonus
    for i, spec in ipairs(job.malls) do state[i] = setup(spec) end
    return
  end
  tick = tick + 1
  local all = true
  for _, mall in ipairs(state) do all = step_mall(mall, tick) and all end
  if not all and tick < job.maxTicks then return end
  local result = { malls = {} }
  for i, mall in ipairs(state) do
    local report = mall.report
    report.chests = {}
    for at, chest in ipairs(mall.chests) do
      report.chests[at] = { item = chest.item, items = chest.items, foreign = chest.foreign, drained = chest.drained, fullTick = chest.fullTick, againTick = chest.againTick }
    end
    result.malls[i] = report
  end
  stand.finish(job.outputFile, result)
end)
