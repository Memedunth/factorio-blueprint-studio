-- Fields of the Map page on the real map of their seed: the game makes the ground, the blueprint of the page goes to its place,
-- and the stand counts what comes out. Trees, rocks and enemies are cleared first, as a player does.
local job = require("job")
local stand = require("stand")

local fields = {}

local function setup(case, index)
  local settings = game.planets.nauvis.prototype.map_gen_settings
  settings.seed = case.surfaceSeed
  -- Every field has a map of its own: two patches can touch, and the page would not draw one field over another.
  local surface = game.create_surface("fbs-" .. index, settings)
  surface.always_day = true
  surface.peaceful_mode = true
  local middle = { (case.area[1] + case.area[3]) / 2, (case.area[2] + case.area[4]) / 2 }
  surface.request_to_generate_chunks(middle, math.ceil(math.max(case.area[3] - case.area[1], case.area[4] - case.area[2]) / 64) + 3)
  surface.force_generate_chunk_requests()
  local wide = { { case.area[1] - 60, case.area[2] - 60 }, { case.area[3] + 60, case.area[4] + 60 } }
  for _, entity in ipairs(surface.find_entities_filtered({ area = wide, type = { "tree", "simple-entity" } })) do entity.destroy() end
  for _, entity in ipairs(surface.find_entities_filtered({ area = wide, force = "enemy" })) do entity.destroy() end

  local inventory = game.create_inventory(1)
  local stack = inventory[1]
  assert(stack.import_stack(case.text) == 0, case.id .. ": the string was not read")
  local entities, ghosts, failed = stand.build(stack, { surface = surface, force = game.forces.player, position = middle, mode = defines.build_mode.forced,
    on_proxy = function(proxy, entity)
      for _, plan in ipairs(proxy.insert_plan) do
        for _, place in ipairs(plan.items.in_inventory or {}) do
          entity.get_inventory(place.inventory)[place.stack + 1].set_stack({ name = plan.id.name.name or plan.id.name, count = place.count or 1 })
        end
      end
      proxy.destroy()
    end })
  local planned = stack.get_blueprint_entity_count()
  inventory.destroy()

  local networks, count = stand.networks(entities)
  local _, _, failure = stand.connect_feeder(surface, game.forces.player, networks, math.floor(case.area[1]), math.floor(case.area[2]))
  local field = { case = case, surface = surface, drills = {}, ends = {}, taken = {}, pipe = nil,
    report = { id = case.id, planned = planned, ghosts = ghosts, placed = #entities, failed = failed, networks = count, feeder = failure, places = {} } }
  for index, entity in ipairs(entities) do
    field.report.places[index] = { entity.name, entity.position.x, entity.position.y }
    if entity.type == "mining-drill" then
      field.drills[#field.drills + 1] = entity
    elseif entity.type == "transport-belt" or (entity.type == "underground-belt" and entity.belt_to_ground_type == "output") then
      if #entity.belt_neighbours.outputs == 0 then field.ends[#field.ends + 1] = entity end
    elseif entity.type == "pipe" or entity.type == "pipe-to-ground" then
      field.pipe = field.pipe or entity
    end
  end
  return field
end

local function step_field(field, counting)
  for _, belt in ipairs(field.ends) do
    for index = 1, 2 do
      local line = belt.get_transport_line(index)
      if counting then
        for _, item in ipairs(line.get_contents()) do field.taken[item.name] = (field.taken[item.name] or 0) + item.count end
      end
      line.clear()
    end
  end
  if field.case.fluid then
    local amount = field.pipe.extract_fluid({ name = field.case.resource, amount = 1e6 })
    if counting then field.taken[field.case.resource] = (field.taken[field.case.resource] or 0) + amount end
  end
  for _, input in ipairs(field.case.inputs) do
    local pipe = input.entity or field.surface.find_entities_filtered({ position = { input.x + 0.5, input.y + 0.5 }, type = { "pipe", "pipe-to-ground" } })[1]
    input.entity = assert(pipe, field.case.id .. ": no pipe at the input")
    pipe.insert_fluid({ name = input.fluid, amount = 1000 })
  end
end

local status_names = {}
for name, value in pairs(defines.entity_status) do status_names[value] = name end

local tick = 0
stand.run(job.outputFile, function()
  if tick == 0 then
    for index, case in ipairs(job.cases) do fields[index] = setup(case, index) end
  end
  tick = tick + 1
  local counting = tick > job.warmupTicks
  for _, field in ipairs(fields) do
    step_field(field, counting)
  end
  if tick < job.warmupTicks + job.measureTicks then return end
  local result = { cases = {} }
  for index, field in ipairs(fields) do
    local report = field.report
    report.taken = field.taken
    report.drills, report.status, report.targets = #field.drills, {}, {}
    for _, drill in ipairs(field.drills) do
      local status = status_names[drill.status] or tostring(drill.status)
      report.status[status] = (report.status[status] or 0) + 1
      local target = drill.mining_target
      local name = target and target.name or "none"
      report.targets[name] = (report.targets[name] or 0) + 1
    end
    report.ends = #field.ends
    result.cases[index] = report
  end
  stand.finish(job.outputFile, result)
end)
