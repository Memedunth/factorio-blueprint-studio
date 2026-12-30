-- `stack-inserter` calibration and proof of 240 items/s on a `turbo-transport-belt` with stack size 4.
-- Runs in Space Age mode with all technologies researched (`belt-stack-size-bonus` = +3 → stack 4,
-- `inserter-capacity-bonus-7` → hand 16). Warm-up window `job.warmupTicks`, then measurement `job.measureTicks`.

local stand = require("stand")
local job = require("job")

local DIRS = { N = defines.direction.north, E = defines.direction.east, S = defines.direction.south, W = defines.direction.west }
local surface, force
local tick = 0
local cells = {}
local turbo_line = nil

local function make_infinity_chest(tx, ty, item_name)
  local chest = surface.create_entity { name = "infinity-chest", position = { tx + 0.5, ty + 0.5 }, force = force }
  chest.set_infinity_container_filter(1, { name = item_name, count = 1000, mode = "at-least" })
  chest.remove_unfiltered_items = true
  return chest
end

local function make_void_chest(tx, ty)
  return surface.create_entity { name = "steel-chest", position = { tx + 0.5, ty + 0.5 }, force = force }
end

local function power_area(cx, cy)
  surface.create_entity { name = "substation", position = { cx, cy }, force = force }
  surface.create_entity { name = "electric-energy-interface", position = { cx + 3, cy }, force = force }
end

local function item_count(chest, item_name)
  return chest.get_inventory(defines.inventory.chest).get_item_count(item_name)
end

-- Cell chest -> belt (over an empty belt to a void chest through a stack-inserter/loader)
local function make_chest_to_belt_cell(name, bx, by, belt_name)
  power_area(bx + 2, by - 4)
  local src = make_infinity_chest(bx, by, "iron-plate")
  local arm = surface.create_entity { name = "stack-inserter", position = { bx + 1.5, by + 0.5 }, direction = DIRS.W, force = force }
  -- A belt eastward, followed directly by another one into the sink (count everything that lands on the belt).
  local b0 = surface.create_entity { name = belt_name, position = { bx + 2.5, by + 0.5 }, direction = DIRS.E, force = force }
  local b1 = surface.create_entity { name = belt_name, position = { bx + 3.5, by + 0.5 }, direction = DIRS.E, force = force }
  local b2 = surface.create_entity { name = belt_name, position = { bx + 4.5, by + 0.5 }, direction = DIRS.E, force = force }
  local cell = { name = name, kind = "belt-drain", belts = { b0, b1, b2 }, arm = arm, src = src, total = 0, measured = 0 }
  return cell
end

-- Cell belt(stacked 4) -> chest (two stack-inserters feed one belt → one stack-inserter into a chest).
local function make_belt_to_chest_cell(name, bx, by, belt_name)
  power_area(bx + 2, by - 4)
  local s0 = make_infinity_chest(bx, by - 1, "iron-plate")
  local s1 = make_infinity_chest(bx + 1, by - 1, "iron-plate")
  surface.create_entity { name = "stack-inserter", position = { bx + 0.5, by + 0.5 }, direction = DIRS.N, force = force }
  surface.create_entity { name = "stack-inserter", position = { bx + 1.5, by + 0.5 }, direction = DIRS.N, force = force }
  local s2 = make_infinity_chest(bx, by + 3, "iron-plate")
  local s3 = make_infinity_chest(bx + 1, by + 3, "iron-plate")
  surface.create_entity { name = "stack-inserter", position = { bx + 0.5, by + 2.5 }, direction = DIRS.S, force = force }
  surface.create_entity { name = "stack-inserter", position = { bx + 1.5, by + 2.5 }, direction = DIRS.S, force = force }
  for x = bx, bx + 6 do
    surface.create_entity { name = belt_name, position = { x + 0.5, by + 1.5 }, direction = DIRS.E, force = force }
  end
  local arm = surface.create_entity { name = "stack-inserter", position = { bx + 4.5, by + 2.5 }, direction = DIRS.N, force = force }
  local dst = make_void_chest(bx + 4, by + 3)
  local sink_belt = surface.create_entity { name = belt_name, position = { bx + 7.5, by + 1.5 }, direction = DIRS.E, force = force }
  return { name = name, kind = "chest-drain", dst = dst, arm = arm, sink_belt = sink_belt, total = 0, measured = 0 }
end

-- Cell chest -> chest (direct)
local function make_direct_cell(name, bx, by)
  power_area(bx + 1, by - 4)
  make_infinity_chest(bx, by, "iron-plate")
  local arm = surface.create_entity { name = "stack-inserter", position = { bx + 1.5, by + 0.5 }, direction = DIRS.W, force = force }
  local dst = make_void_chest(bx + 2, by)
  return { name = name, kind = "chest-drain", dst = dst, arm = arm, total = 0, measured = 0 }
end

-- Busy stacked lane cell: upstream ~70% of one `turbo-transport-belt` lane is already used (84 items/s of 120),
-- a third `stack-inserter` drops onto the same far lane, with an empty chest at the end.
local function make_busy_lane_cell(name, bx, by, belt_name, upstream_count)
  power_area(bx + 3, by - 4)
  for x = bx, bx + 9 do
    surface.create_entity { name = belt_name, position = { x + 0.5, by + 1.5 }, direction = DIRS.E, force = force }
  end
  local upstream_arms = {}
  for i = 0, upstream_count - 1 do
    make_infinity_chest(bx + i, by - 1, "iron-plate")
    upstream_arms[#upstream_arms + 1] = surface.create_entity { name = "stack-inserter", position = { bx + i + 0.5, by + 0.5 }, direction = DIRS.N, force = force }
  end
  local test_x = bx + upstream_count + 1
  local src = surface.create_entity { name = "steel-chest", position = { test_x + 0.5, by - 1 + 0.5 }, force = force }
  local arm = surface.create_entity { name = "stack-inserter", position = { test_x + 0.5, by + 0.5 }, direction = DIRS.N, force = force }
  local end_belt = surface.create_entity { name = belt_name, position = { bx + 10.5, by + 1.5 }, direction = DIRS.E, force = force }
  return {
    name = name, kind = "busy-lane", src = src, arm = arm, upstream = upstream_arms,
    end_belt = end_belt, drawn = 0, measured_drawn = 0, upstream_total = 0, measured_upstream = 0
  }
end

-- Proof of 240 items/s on ONE `turbo-transport-belt` (stack 4): 4 stack-inserters each from north and south (8 total)
-- onto one lane each = a 240+ items/s attempt; measure how much actually passes through one central belt.
local function make_turbo_240_test(bx, by)
  power_area(bx + 4, by - 5)
  power_area(bx + 12, by - 5)
  local belts = {}
  for x = bx, bx + 18 do
    belts[x - bx + 1] = surface.create_entity { name = "turbo-transport-belt", position = { x + 0.5, by + 1.5 }, direction = DIRS.E, force = force }
  end
  -- 5 stack-inserters from the north (far/south lane) and 5 from the south (far/north lane)
  for i = 0, 4 do
    make_infinity_chest(bx + i, by - 1, "iron-plate")
    surface.create_entity { name = "stack-inserter", position = { bx + i + 0.5, by + 0.5 }, direction = DIRS.N, force = force }
    make_infinity_chest(bx + i, by + 3, "iron-plate")
    surface.create_entity { name = "stack-inserter", position = { bx + i + 0.5, by + 2.5 }, direction = DIRS.S, force = force }
  end
  -- 5 stack-inserters unload into void chests from the north and 5 from the south + the end belt is counted with clear().
  -- Measuring section: one belt at x = bx + 9 carries ALL 240 items/s.
  local probe_belt = belts[10]
  return { belts = belts, probe_belt = probe_belt, lane1 = 0, lane2 = 0, max_stack_seen = 0, measured_lane1 = 0, measured_lane2 = 0, cleared = 0, measured_cleared = 0 }
end

local function drain_belt_count(belt)
  local count = 0
  local max_stack = 0
  for line = 1, belt.get_max_transport_line_index() do
    local tl = belt.get_transport_line(line)
    for _, item in pairs(tl.get_contents()) do
      count = count + item.count
    end
    tl.clear()
  end
  return count, max_stack
end

local function finish()
  local sec = job.measureTicks / 60
  local results = {}
  for _, c in ipairs(cells) do
    if c.kind == "busy-lane" then
      results[c.name] = {
        itemsPerSec = c.measured_drawn / sec,
        upstreamPerSec = c.measured_upstream / sec,
        measuredItems = c.measured_drawn,
        seconds = sec
      }
    else
      results[c.name] = {
        itemsPerSec = c.measured / sec,
        measuredItems = c.measured,
        seconds = sec
      }
    end
  end
  local turbo_total = turbo_line.measured_cleared
  stand.finish(job.outputFile, {
    ticks = tick,
    warmupTicks = job.warmupTicks,
    measureTicks = job.measureTicks,
    beltStackSize = 1 + force.belt_stack_size_bonus,
    inserterStackBonus = force.inserter_stack_size_bonus,
    bulkInserterCapacityBonus = force.bulk_inserter_capacity_bonus,
    cells = results,
    turbo240 = {
      itemsPerSec = turbo_total / sec,
      measuredItems = turbo_total,
      lane1PerSec = turbo_line.measured_lane1 / sec,
      lane2PerSec = turbo_line.measured_lane2 / sec,
      seconds = sec
    }
  })
end

stand.run(job.outputFile, function()
  tick = tick + 1
  if tick == 1 then
    force = game.forces.player
    force.research_all_technologies()
    surface = game.create_surface("probe-stack")
    surface.generate_with_lab_tiles = true
    surface.always_day = true
    surface.peaceful_mode = true
    surface.request_to_generate_chunks({ 32, 32 }, 6)
    surface.force_generate_chunk_requests()

    cells[#cells + 1] = make_chest_to_belt_cell("chestToBeltRed", 0, 0, "fast-transport-belt")
    cells[#cells + 1] = make_chest_to_belt_cell("chestToBeltTurbo", 0, 12, "turbo-transport-belt")
    cells[#cells + 1] = make_belt_to_chest_cell("beltToChestRed", 20, 0, "fast-transport-belt")
    cells[#cells + 1] = make_belt_to_chest_cell("beltToChestTurbo", 20, 12, "turbo-transport-belt")
    cells[#cells + 1] = make_direct_cell("chestToChest", 40, 0)
    cells[#cells + 1] = make_busy_lane_cell("busyLaneRed3", 0, 24, "fast-transport-belt", 2)
    cells[#cells + 1] = make_busy_lane_cell("busyLaneTurbo4", 20, 24, "turbo-transport-belt", 3)
    cells[#cells + 1] = make_busy_lane_cell("busyLaneTurbo5", 40, 24, "turbo-transport-belt", 4)
    turbo_line = make_turbo_240_test(0, 40)
    return
  end

  local measuring = tick > job.warmupTicks
  for _, c in ipairs(cells) do
    if c.kind == "belt-drain" then
      local n = drain_belt_count(c.belts[3])
      c.total = c.total + n
      if measuring then c.measured = c.measured + n end
    elseif c.kind == "chest-drain" then
      local inv = c.dst.get_inventory(defines.inventory.chest)
      local n = inv.get_item_count("iron-plate")
      if n > 0 then
        inv.clear()
        c.total = c.total + n
        if measuring then c.measured = c.measured + n end
      end
      if c.sink_belt then drain_belt_count(c.sink_belt) end
    elseif c.kind == "busy-lane" then
      local inv = c.src.get_inventory(defines.inventory.chest)
      local have = inv.get_item_count("iron-plate")
      local need = 2000 - have
      if need > 0 then
        inv.insert { name = "iron-plate", count = need }
        if measuring then c.measured_drawn = c.measured_drawn + need end
      end
      local n = drain_belt_count(c.end_belt)
      if measuring then c.measured_upstream = c.measured_upstream + n end
    end
  end

  -- Measuring 240 items/s: take everything from x = bx + 9 on both lanes every tick.
  local l1 = turbo_line.probe_belt.get_transport_line(1)
  local l2 = turbo_line.probe_belt.get_transport_line(2)
  local c1 = l1.get_item_count("iron-plate")
  local c2 = l2.get_item_count("iron-plate")
  if c1 > 0 then l1.clear() end
  if c2 > 0 then l2.clear() end
  if measuring then
    turbo_line.measured_lane1 = turbo_line.measured_lane1 + c1
    turbo_line.measured_lane2 = turbo_line.measured_lane2 + c2
    turbo_line.measured_cleared = turbo_line.measured_cleared + c1 + c2
  end

  if tick >= job.warmupTicks + job.measureTicks then finish() end
end)
