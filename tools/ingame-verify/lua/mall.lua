-- A mall in the real game. NOT RUN YET: written without an installed game.
-- The ports keep both lanes of their belts full of one material. The stand notes when every chest has reached its limit,
-- and looks for foreign items in the chests.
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
  for i, port in ipairs(spec.ports) do mall.ports[i] = { belt = at(port, "transport-belt"), item = port.item } end
  for i, chest in ipairs(spec.chests) do
    mall.chests[i] = { entity = at(chest, { "container", "logistic-container" }), item = chest.item, count = chest.count, foreign = 0 }
  end
  return mall
end

local function step_mall(mall, tick)
  for _, port in ipairs(mall.ports) do
    for index = 1, 2 do
      local line = port.belt.get_transport_line(index)
      if line.can_insert_at_back() then line.insert_at_back({ name = port.item }) end
    end
  end
  if tick % CHECK_EVERY ~= 0 then return mall.full end
  mall.full = true
  for _, chest in ipairs(mall.chests) do
    local own = chest.entity.get_item_count(chest.item)
    chest.items, chest.foreign = own, math.max(chest.foreign, chest.entity.get_item_count() - own)
    if own >= chest.count then chest.fullTick = chest.fullTick or tick else mall.full = false end
  end
  return mall.full
end

local tick = 0
stand.run(job.outputFile, function()
  if not state then
    state = {}
    -- Without its technology a recipe stands still in a machine: only belts, furnaces and chests would fill up.
    game.forces.player.enable_all_recipes()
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
      report.chests[at] = { item = chest.item, items = chest.items, foreign = chest.foreign, fullTick = chest.fullTick }
    end
    result.malls[i] = report
  end
  stand.finish(job.outputFile, result)
end)
