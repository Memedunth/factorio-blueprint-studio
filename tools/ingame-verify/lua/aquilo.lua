-- All four blueprints on the same planet, spaced apart. Only the boundary
-- belts/pipes receive material. No heat is supplied by the harness.
-- A case with `recipes` (recipe -> net amount of the product per craft) counts every machine that makes the product.
-- `seeds` of a case (machine, recipe, item, count, inventory) go once into every such machine, as the description asks the player.
-- An `internal` case keeps its product (parts of a rocket silo): `delivered` is then what its machines made; ready rockets are launched.
-- A `capped` case takes the product at the planned rate, as a real consumer would; other outputs drain freely.
local stand = require("stand")
local job = require("job")
local tick, blocks = 0, {}
-- `job.probe`: per crafting machine, its crafts and the share of seconds in each status; every ten minutes, frozen entities and the output.
local status_name = {}
for name, value in pairs(defines.entity_status) do status_name[value] = name end
local result = { planet="aquilo", warmup=job.warmup, measure=job.measure, passed=true, blocks={} }

-- `products_finished` of a rocket silo counts finished rockets.
local function finished(e)
  if e.type ~= "rocket-silo" then return e.products_finished end
  return e.products_finished*e.prototype.rocket_parts_required + e.rocket_parts
end

local function setup(s, force, spec, y)
  local inv = game.create_inventory(1)
  local stack = inv[1]
  assert(stack.import_stack(spec.exportString) == 0, "import")
  local entities, _, failed = stand.build(stack, {surface=s, force=force, position={0,y}})
  assert(#failed == 0 and #entities == spec.expectedCount, "incomplete import: " .. #entities .. "/" .. spec.expectedCount)
  local dx, dy = stand.world_offset(spec, stack, entities)
  inv.destroy()
  local networks, count = stand.networks(entities)
  assert(count == 1, "disconnected poles")
  local _, _, problem = stand.connect_feeder(s, force, networks, dx, dy)
  assert(not problem, problem)
  local r = {product=spec.product, layoutMode=spec.layoutMode, plan=spec.rate, entities=#entities, frozen=0, fuelFed=0, towers=0, machines=0}
  local b = {report=r, spec=spec, dx=dx, dy=dy, all=entities, watch={}, machines={}, ports={}, received=0}
  for _, e in ipairs(entities) do
    if e.is_freezable then b.watch[#b.watch+1] = e end
    if spec.recipes and e.type == "furnace" then
      -- A furnace reports its recipe only while it smelts. The case names its product by furnace.
      if spec.recipes.furnace then b.machines[#b.machines+1] = {entity=e, amount=spec.recipes.furnace} end
    elseif spec.recipes and (e.type == "assembling-machine" or e.type == "rocket-silo") then
      local recipe = e.get_recipe()
      local amount = recipe and spec.recipes[recipe.name]
      if amount then b.machines[#b.machines+1] = {entity=e, amount=amount} end
    elseif e.type == "assembling-machine" then
      local recipe = e.get_recipe()
      if spec.multiRecipe then
        if recipe and recipe.name == spec.product then b.machines[#b.machines+1] = {entity=e, amount=1} end
      else
        assert(recipe and recipe.name == spec.product)
        b.machines[#b.machines+1] = {entity=e, amount=1}
      end
    elseif e.name == "heating-tower" then
      -- Manual ignition only, as much as the description asks for. The inserter and belt must sustain combustion.
      local primer = spec.primer or 10
      assert(e.get_fuel_inventory().insert{name="rocket-fuel",count=primer} == primer)
      r.towers = r.towers+1
    end
  end
  for _, seed in ipairs(spec.seeds or {}) do
    local found = 0
    for _, e in ipairs(entities) do
      local recipe = e.name == seed.machine and e.get_recipe()
      if recipe and recipe.name == seed.recipe then
        local inventory = seed.inventory == "fuel" and e.get_fuel_inventory() or e.get_inventory(defines.inventory.crafter_input)
        found = found + inventory.insert{name=seed.item, count=seed.count}
      end
    end
    assert(found > 0, "nothing seeded: " .. seed.machine .. " " .. seed.item)
    r.seeded = r.seeded or {}
    r.seeded[seed.machine .. "|" .. seed.recipe .. "|" .. seed.item] = found
  end
  r.machines, r.watched = #b.machines, #b.watch
  assert(r.machines == spec.machines and r.towers == spec.towers and r.watched >= spec.consumers)
  if job.probe then
    r.probe, r.frozenBy, r.deliveredBy = {}, {}, {}
    for _, e in ipairs(entities) do
      if e.type == "assembling-machine" or e.type == "furnace" or e.type == "rocket-silo" or e.name == "heating-tower" then
        r.probe[#r.probe+1] = {name=e.name, x=math.floor(e.position.x-dx), y=math.floor(e.position.y-dy), status={}}
        b.probe = b.probe or {}
        b.probe[#b.probe+1] = e
      end
    end
  end
  for _, p in ipairs(spec.ports) do
    local pos = {dx+p.tx+0.5,dy+p.ty+0.5}
    local e = assert(s.find_entities_filtered{position=pos, type=p.kind=="item" and {"transport-belt","underground-belt"} or "pipe"}[1],
      "missing port " .. p.resourceId .. " " .. pos[1] .. "," .. pos[2])
    local port = {spec=p,entity=e,credit=0,lane=1}
    if p.kind == "item" then
      port.lines = {e.get_transport_line(1),e.get_transport_line(2)}
    end
    b.ports[#b.ports+1] = port
  end
  blocks[#blocks+1] = b
  result.blocks[#result.blocks+1] = r
end

local function start()
  local s = game.create_surface("aquilo-hour")
  game.planets.aquilo.associate_surface(s)
  assert(s.planet.prototype.entities_require_heating)
  s.generate_with_lab_tiles = true
  s.always_day = true
  local force = game.forces.player
  force.enable_all_recipes()
  local y = 0
  for _, spec in ipairs(job.cases) do
    s.request_to_generate_chunks({0,y}, math.ceil(math.max(spec.width,spec.height)/64)+3)
    s.force_generate_chunk_requests()
    setup(s, force, spec, y)
    y = y+spec.height+96
  end
end

local function transfer(b)
  for _, port in ipairs(b.ports) do
    local p, e = port.spec, port.entity
    if p.kind == "fluid" then
      -- Frozen pipes have no segment. Re-read capacity as the header thaws.
      if tick%30 == 0 and not e.frozen then
        local capacity = e.get_fluid_segment_capacity(1)
        if p.direction == "in" then
          e.add_fluid_segment_fluid(1, {name=p.resourceId, amount=capacity})
        else
          local fluid = e.get_fluid_segment_fluid(1)
          local excess = fluid and fluid.amount - capacity * 0.5 or 0
          local target = b.spec.recipes and p.resourceId == b.spec.product
          if target then
            port.credit = math.min(p.ratePerSecond*5, port.credit+p.ratePerSecond*0.5)
            if b.spec.capped then excess = math.min(excess, port.credit) end
          end
          if excess > 0 then
            e.remove_fluid_segment_fluid(1, excess)
            if target then port.credit, b.received = port.credit-excess, b.received+excess end
          end
        end
      end
    elseif p.direction == "in" then
      port.credit = math.min(2,port.credit+p.ratePerSecond/60)
      if port.credit >= 1 and port.lines[port.lane].insert_at_back{name=p.resourceId,count=1} then
        if p.resourceId == "rocket-fuel" and tick > job.warmup then b.report.fuelFed = b.report.fuelFed+1 end
        port.credit, port.lane = port.credit-1, 3-port.lane
      end
    else
      local target = b.spec.capped and p.resourceId == b.spec.product
      if target then port.credit = math.min(math.max(8, p.ratePerSecond*5), port.credit+p.ratePerSecond/60) end
      for _, line in ipairs(port.lines) do
        local count = target and math.floor(port.credit) or 100
        local removed = count > 0 and line.remove_item{name=p.resourceId,count=count} or 0
        if target then port.credit = port.credit-removed end
        if not (b.spec.multiRecipe or b.spec.recipes) or p.resourceId == b.spec.product then
          b.received = b.received+removed
        end
      end
    end
  end
end

local function probe(b)
  for i, e in ipairs(b.probe) do
    local p = b.report.probe[i]
    local crafting = e.type ~= "reactor"
    if tick == job.warmup then
      p.from = crafting and finished(e) or 0
    elseif tick > job.warmup then
      local status = status_name[e.status] or "none"
      p.status[status] = (p.status[status] or 0)+1
      if tick == job.warmup+job.measure and crafting then
        local recipe = e.get_recipe()
        p.recipe, p.rate, p.from = recipe and recipe.name, (finished(e)-p.from)*60/job.measure, nil
      elseif tick == job.warmup+job.measure then
        p.temperature, p.from = e.temperature, nil
      end
    end
  end
  if tick%36000 == 0 then
    local frozen = {}
    for _, e in ipairs(b.watch) do
      if e.frozen and #frozen < 40 then frozen[#frozen+1] = math.floor(e.position.x-b.dx) .. "," .. math.floor(e.position.y-b.dy) end
    end
    b.report.frozenBy[tostring(tick/3600)] = table.concat(frozen, " ")
    b.report.deliveredBy[tostring(tick/3600)] = b.received
  end
end

local function crafts(b)
  local made = 0
  for _, m in ipairs(b.machines) do made = made+finished(m.entity)*m.amount end
  return made
end

stand.run(job.outputFile, function()
  tick = tick+1
  if tick == 1 then start() end
  for _, b in ipairs(blocks) do
    transfer(b)
    if b.spec.internal and tick%60 == 0 then
      for _, m in ipairs(b.machines) do
        if m.entity.type == "rocket-silo" and m.entity.rocket_silo_status == defines.rocket_silo_status.rocket_ready then m.entity.launch_rocket() end
      end
    end
    if job.probe and tick%60 == 0 then probe(b) end
    local r = b.report
    if tick == job.warmup then
      b.base, b.received = crafts(b), 0
    elseif tick > job.warmup then
      for _, e in ipairs(b.watch) do
        if e.frozen then
          r.frozen = r.frozen+1
          r.first = r.first or {name=e.name, tick=tick, position=e.position}
        end
      end
    end
    if tick == job.warmup + job.measure then
      r.made = (crafts(b)-b.base)*60/job.measure
      r.delivered = b.spec.internal and r.made or b.received*60/job.measure
      -- Intermediates count in `made` of a case with `recipes`, so only the port decides there.
      r.passed = r.frozen == 0 and r.fuelFed > 0 and math.abs(r.delivered/r.plan-1) <= job.tolerance
        and (b.spec.recipes ~= nil or math.abs(r.made/r.plan-1) <= job.tolerance)
      result.passed = result.passed and r.passed
    end
  end
  if tick == job.warmup + job.measure then stand.finish(job.outputFile, result) end
end)
