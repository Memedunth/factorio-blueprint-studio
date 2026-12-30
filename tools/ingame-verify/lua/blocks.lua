-- Wrapper of the block stand (`src/blocks.ts`): many different blocks in one game, each on its own "fbs-N" surface. Counting and
-- ports stay with the unchanged `control.lua`, surface and seed with `planet.lua`.
--
-- Each block has products `watch.blocks[N]` = { { name, rate, slack } }: plan per second and constant counting error, items.
-- Every 30 s the wrapper records how much of each product the machines of the surface made (`blocks.json`), and once from `watch.minTicks`
-- every block holds the plan in the second half of the run and in its last quarter, it shortens the measurement: `control.lua` writes the usual
-- report. A block that does not hold the plan drives the run to the limit.

local job = require("job")
local watch = require("watch_job")
local WINDOW = 1800

local measure, measure_start = job.measureTicks, nil
job.measureTicks = nil
setmetatable(job, {
  __index = function(_, key)
    if key ~= "measureTicks" then return nil end
    measure_start = measure_start or game.tick
    return measure
  end
})

require("planet")

local made, stopped = {}, false
for index in pairs(watch.blocks) do made[index] = {} end

local function holds(series, products, from, to)
  for k, product in pairs(products) do
    local want = product.rate * (to - from) * WINDOW / 60
    if series[to][k] - (from > 0 and series[from][k] or 0) < want * (1 - watch.tolerance) - product.slack then return false end
  end
  return true
end

--- `FBS_PROBE=1`: what is in every machine (input, output, fuel, trash), its status and craft progress: a line per 5 game min.
local stock = {}
local function sample(tick)
  for index in pairs(watch.blocks) do
    local surface = game.get_surface("fbs-" .. index)
    for _, machine in pairs(surface and surface.find_entities_filtered{ type = { "assembling-machine", "furnace" } } or {}) do
      local held = {}
      for slot = 1, machine.get_max_inventory_index() do
        local inventory = machine.get_inventory(slot)
        for _, item in pairs(inventory and inventory.get_contents() or {}) do held[slot .. ":" .. item.name] = item.count end
      end
      stock[#stock + 1] = { minute = tick / 3600, block = index, x = machine.position.x, y = machine.position.y, status = machine.status,
        progress = machine.crafting_progress, finished = machine.products_finished, held = held, fluids = machine.get_fluid_contents() }
    end
  end
end

script.on_nth_tick(900, function(event)
  if watch.beltStackBonus then
    -- The engine took the stack-inserter throughput from a measurement with full inserter research.
    game.forces.player.belt_stack_size_bonus = watch.beltStackBonus
    game.forces.player.bulk_inserter_capacity_bonus = 11
  end
  if event.tick == 0 or event.tick % WINDOW ~= 0 then return end
  if watch.probe and event.tick % (10 * WINDOW) == 0 then sample(event.tick) end
  local n, all = event.tick / WINDOW, true
  for index, products in pairs(watch.blocks) do
    local surface, row = game.get_surface("fbs-" .. index), {}
    local force = game.forces.player
    local items = surface and force.get_item_production_statistics(surface).input_counts or {}
    local fluids = surface and force.get_fluid_production_statistics(surface).input_counts or {}
    for k, product in pairs(products) do row[k] = (items[product.name] or 0) + (fluids[product.name] or 0) end
    made[index][n] = row
    if all and not (holds(made[index], products, math.floor(n / 2), n) and holds(made[index], products, math.floor(n * 3 / 4), n)) then all = false end
  end
  local last = event.tick >= job.warmupTicks + measure - 2 * WINDOW
  if last or event.tick % (20 * WINDOW) == 0 or (all and event.tick >= watch.minTicks) then
    helpers.write_file(watch.outputFile, helpers.table_to_json({ made = made, stock = watch.probe and stock or nil }), false)
  end
  if stopped or not all or event.tick < watch.minTicks or not measure_start then return end
  stopped = true
  measure = math.min(measure, math.ceil((event.tick - measure_start + 2) / WINDOW) * WINDOW)
end)
