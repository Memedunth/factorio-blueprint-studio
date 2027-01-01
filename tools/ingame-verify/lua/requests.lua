-- Wrapper of the request stand (`src/requests.ts`): stops a dead factory early. Counting, ports and the report stay with
-- the unchanged `control.lua`, the planet and the seed with `planet.lua` (put beside it, it loads `control.lua` itself).
--
-- Every blueprint N ("fbs-N") has its own products `watch.products[N]`. If the machines made none of them for longer
-- than `watch.silentTicks` (by the game's production statistics), there is nothing more to wait for: the wrapper cuts
-- the warm-up and measurement in the shared job table, and `control.lua` writes its usual report with machine statuses.
-- The report shows the shortened measurement (`ticks.measure` is below the requested one).

local job = require("job")
local watch = require("watch_job")

-- `control.lua` reads `measureTicks` only from the start of the measurement: the first read shows when it began.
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

-- How many windows to measure after stopping: one window (30 s) does not show which machines are starved.
local STOPPED_WINDOWS = 10
local made, last_made, stopped = {}, {}, false

script.on_nth_tick(3607, function(event)
  if stopped or event.tick == 0 then return end
  for index, products in pairs(watch.products) do
    local surface = game.get_surface("fbs-" .. index)
    if surface then
      local force = game.forces.player
      local items = force.get_item_production_statistics(surface).input_counts
      local fluids = force.get_fluid_production_statistics(surface).input_counts
      for _, name in pairs(products) do
        local key = index .. "|" .. name
        local count = (items[name] or 0) + (fluids[name] or 0)
        if count ~= (made[key] or 0) then made[key], last_made[key] = count, event.tick end
        if event.tick - (last_made[key] or 0) >= watch.silentTicks then stopped = true end
      end
    end
  end
  if not stopped then return end
  if measure_start then
    -- The measurement is already running: it must end on a window boundary that is still ahead.
    measure = math.min(measure, math.ceil((event.tick - measure_start + 2) / job.windowTicks) * job.windowTicks)
  else
    job.warmupTicks, job.maxWarmupTicks, measure = 1, 2, math.min(measure, STOPPED_WINDOWS * job.windowTicks)
  end
end)

-- `watch.taken[N]` = { [item] = items per second and port }: the player takes less than planned. The chest behind such a port
-- opens only while something is owed to it, so the belts of the factory stand full.
local sinks
if next(watch.taken or {}) then
  script.on_nth_tick(1, function(event)
    if event.tick < 2 then return end
    if not sinks then
      sinks = {}
      for index, rates in pairs(watch.taken) do
        local surface = game.get_surface("fbs-" .. index)
        for _, loader in pairs(surface.find_entities_filtered({ type = "loader" })) do
          local chest = loader.loader_type == "input" and loader.loader_container
          if chest then sinks[#sinks + 1] = { inventory = chest.get_inventory(defines.inventory.chest), rates = rates, owed = 0, last = 0 } end
        end
      end
    end
    for _, sink in ipairs(sinks) do
      local count = sink.inventory.get_item_count()
      if not sink.item and count > 0 then sink.item = sink.inventory.get_contents()[1].name end
      local rate = sink.item and sink.rates[sink.item]
      if rate then
        -- The stand empties the chest now and then: what is in it after that is new.
        sink.owed = math.min(sink.owed + rate / 60, 1) - (count >= sink.last and count - sink.last or count)
        local closed = sink.owed <= 0
        if closed ~= sink.closed then
          sink.closed = closed
          if closed then sink.inventory.set_bar(1) else sink.inventory.set_bar() end
        end
      end
      sink.last = count
    end
  end)
end
