-- Probe of a Gleba flow-through line: what the game does with spoilable fuel and biochamber input when the belt runs
-- past the machine inserters and ends in a furnace (`heating-tower`), a loop or a dead end. There is no engine blueprint here:
-- the script places every cell itself on one Gleba surface (`job.cells`, tiles of the top-left corner from the start of the
-- cell), powers inserters with `electric-energy-interface` through substations, feeds items onto the first belt by script
-- at an even pace (like the planned supply of `control.lua`) and counts every item every inserter drops.
--
-- Cell layout (x to the right, y down, from `origin`):
--   y = 0      line belt heading east from x = 0 to x = E (E = 4·machines + 2);
--   y = 1      line inserter of machine i at x = 2 + 4i (takes from the line, puts into the machine);
--   y = 2…4    biochamber i with top-left tile (1 + 4i, 2);
--   y = 5      output inserter (2 + 4i, 5), puts onto a separate belt tile (2 + 4i, 6), which the script empties and counts;
--   end        tower: an inserter past the end of the line and a furnace behind it; dead: nothing; loop: the line turns up and back
--              (y = −2) and closes at x = 0, an inserter above the upper branch takes into the furnace.
--
-- API names are checked against doc-html/runtime-api.json of Factorio 2.1.25. A separate file: `control.lua` and `standHash` are unchanged.

local stand = require("stand")
local job = require("job")

local STATUS_NAME = {}
for status, value in pairs(defines.entity_status) do STATUS_NAME[value] = status end
local DIRS = { defines.direction.north, defines.direction.east, defines.direction.south, defines.direction.west }
local BELT_ITEM_SPACING = 0.25
local BACKLOG_SECONDS = 5

local surface, force
local tick = 0
local cells = {}
local hands = {}

local function add(counts, key, amount) counts[key] = (counts[key] or 0) + amount end

local function contents(inventory)
  local out = {}
  if not inventory then return out end
  for _, item in pairs(inventory.get_contents()) do out[item.name] = (out[item.name] or 0) + item.count end
  return out
end

local function belt_contents(belts)
  local out = {}
  for _, belt in pairs(belts) do
    for line = 1, belt.get_max_transport_line_index() do
      for _, item in pairs(belt.get_transport_line(line).get_contents()) do add(out, item.name, item.count) end
    end
  end
  return out
end

local function in_window(windows, t)
  for _, w in pairs(windows or {}) do
    if t >= w.from and t < w.to then return true end
  end
  return false
end

local function place(name, x, y, direction)
  local entity = surface.create_entity { name = name, position = { x, y }, direction = direction, force = force }
  if not entity then error("NOT_PLACED: " .. name .. " at " .. x .. "," .. y) end
  return entity
end

local function inside(box, p)
  return p.x > box.left_top.x and p.x < box.right_bottom.x and p.y > box.left_top.y and p.y < box.right_bottom.y
end

--- Inserter on tile (x, y) that takes from tile `from` and puts into `target` (an entity) or onto tile `to`.
local function inserter(name, x, y, from, target, to, tag)
  for _, dir in ipairs(DIRS) do
    local entity = surface.create_entity { name = name, position = { x + 0.5, y + 0.5 }, direction = dir, force = force }
    if entity then
      local p, d = entity.pickup_position, entity.drop_position
      local picks = math.floor(p.x) == from[1] and math.floor(p.y) == from[2]
      local drops = target and inside(target.bounding_box, d) or (to and math.floor(d.x) == to[1] and math.floor(d.y) == to[2])
      if picks and drops then
        local hand = { entity = entity, tag = tag, dropped = {}, held = nil }
        hands[#hands + 1] = hand
        return hand
      end
      entity.destroy()
    end
  end
  error("NO_INSERTER_DIRECTION: " .. name .. " at " .. x .. "," .. y)
end

--- What the inserter put down: the hand was full and is now empty.
local function watch_hands()
  for _, hand in pairs(hands) do
    local stack = hand.entity.held_stack
    if stack.valid_for_read then
      -- Onto a belt an inserter puts one at a time: partial drops are counted too.
      if hand.held and hand.held.name == stack.name and stack.count < hand.held.count then
        add(hand.dropped, stack.name, hand.held.count - stack.count)
      end
      hand.held = { name = stack.name, count = stack.count }
    elseif hand.held then
      add(hand.dropped, hand.held.name, hand.held.count)
      hand.held = nil
    end
  end
end

local function power(ox, oy, width)
  place(job.names.eei, ox - 7, oy + 8)
  for x = -4, width + 8, 16 do
    place(job.names.substation, ox + x + 1, oy + 8)
    place(job.names.substation, ox + x + 1, oy - 8)
  end
end

local function make_cell(spec, ox, oy)
  local n = #spec.machines
  -- Tail of the line past the last machine's inserter: 4 tiles by default; 0 means the line ends on its tile, like a dead branch.
  local E = n > 0 and (4 * n - 2 + (spec.tail or 4)) or 2
  local cell = { spec = spec, origin = { ox, oy }, belts = {}, machines = {}, feeds = {}, windows = {}, trace = {},
    injected = {}, refused = {}, firstNoFuel = nil }
  local belt = job.names.belt
  local loop = spec.ending == "loop"
  for x = 0, E do
    local dir = defines.direction.east
    if loop and x == E then dir = defines.direction.north end
    cell.belts[#cell.belts + 1] = place(belt, ox + x + 0.5, oy + 0.5, dir)
  end
  if loop then
    cell.belts[#cell.belts + 1] = place(belt, ox + E + 0.5, oy - 0.5, defines.direction.north)
    for x = E, 1, -1 do cell.belts[#cell.belts + 1] = place(belt, ox + x + 0.5, oy - 1.5, defines.direction.west) end
    cell.belts[#cell.belts + 1] = place(belt, ox + 0.5, oy - 1.5, defines.direction.south)
    cell.belts[#cell.belts + 1] = place(belt, ox + 0.5, oy - 0.5, defines.direction.south)
  end
  -- Supply: onto tile x = 0 (in a loop x = 1, because x = 0 is a turn there).
  cell.feedBelt = cell.belts[loop and 2 or 1]
  cell.feedSpeed = prototypes.entity[belt].belt_speed
  for index, feed in ipairs(spec.feeds) do
    cell.feeds[index] = { item = feed.item, rate = feed.rate, gaps = feed.gaps, credit = { 0, 0.5 } }
  end
  for i, m in ipairs(spec.machines) do
    local tx = 1 + 4 * (i - 1)
    local machine = place(job.names.machine, ox + tx + 1.5, oy + 3.5)
    machine.set_recipe(m.recipe)
    local record = { spec = m, entity = machine, statuses = {}, credit = {}, inserted = {}, product = {}, lineIn = nil, out = nil }
    if m.fromLine then
      record.lineIn = inserter(job.names.lineInserter, ox + tx + 1, oy + 1, { ox + tx + 1, oy }, machine, nil, "line")
    end
    record.productBelt = place(belt, ox + tx + 1.5, oy + 6.5, defines.direction.east)
    for _, dir in ipairs(DIRS) do
      local entity = surface.create_entity { name = job.names.outputInserter, position = { ox + tx + 1.5, oy + 5.5 }, direction = dir, force = force }
      if entity then
        local d = entity.drop_position
        if inside(machine.bounding_box, entity.pickup_position) and math.floor(d.y) == oy + 6 then
          record.out = { entity = entity, tag = "out", dropped = {}, held = nil }
          hands[#hands + 1] = record.out
          break
        end
        entity.destroy()
      end
    end
    if m.seedFuel and m.seedFuel > 0 then machine.get_fuel_inventory().insert { name = job.fuel, count = m.seedFuel } end
    for _, input in ipairs(m.inputs or {}) do record.credit[input.item] = 0 end
    cell.machines[i] = record
  end
  if spec.ending == "tower" then
    local reach = math.floor(math.abs(prototypes.entity[spec.endInserter].inserter_pickup_position[2] or
      prototypes.entity[spec.endInserter].inserter_pickup_position.y) + 0.5)
    cell.tower = place(job.names.tower, ox + E + reach + 2.5, oy + 0.5)
    cell.endHand = inserter(spec.endInserter, ox + E + reach, oy, { ox + E, oy }, cell.tower, nil, "end")
  elseif loop then
    local mid = math.floor(E / 2)
    cell.tower = place(job.names.tower, ox + mid + 0.5, oy - 4.5)
    cell.endHand = inserter(spec.endInserter, ox + mid, oy - 3, { ox + mid, oy - 2 }, cell.tower, nil, "end")
  end
  power(ox, oy, E + 6)
  return cell
end

local function feed(cell)
  for _, f in pairs(cell.feeds) do
    local rate = f.rate / 2 / 60
    local open = not in_window(f.gaps, tick)
    for lane = 1, 2 do
      local credit = f.credit[lane]
      if open then
        local cap = 1 + rate * 60 * BACKLOG_SECONDS
        local next_credit = credit + rate
        if next_credit > cap then add(cell.refused, f.item, next_credit - cap); next_credit = cap end
        credit = next_credit
      end
      if credit >= 1 then
        local line = cell.feedBelt.get_transport_line(lane)
        local position = math.min((credit - 1) / rate, 1) * cell.feedSpeed
        for _, item in pairs(line.get_detailed_contents()) do position = math.min(position, item.position - BELT_ITEM_SPACING) end
        if position >= 0 and line.insert_at(position, { name = f.item, count = 1 }) then
          credit = credit - 1
          add(cell.injected, f.item, 1)
        end
      end
      f.credit[lane] = credit
    end
  end
end

local function supply_machines(cell)
  for _, record in pairs(cell.machines) do
    local m, machine = record.spec, record.entity
    local input = machine.get_inventory(defines.inventory.crafter_input)
    for _, i in ipairs(m.inputs or {}) do
      if not in_window(i.gaps, tick) and tick >= (i.from or 0) then
        record.credit[i.item] = math.min(record.credit[i.item] + i.rate / 60, 1 + i.rate * BACKLOG_SECONDS)
        if record.credit[i.item] >= 1 and input.get_item_count(i.item) < (i.cap or 1000) then
          local count = math.floor(record.credit[i.item])
          local inserted = input.insert { name = i.item, count = count }
          record.credit[i.item] = record.credit[i.item] - inserted
          add(record.inserted, i.item, inserted)
        end
      end
    end
    if m.scriptFuel then
      local fuel = machine.get_fuel_inventory()
      if fuel.get_item_count(job.fuel) < 1 then
        local inserted = fuel.insert { name = job.fuel, count = 1 }
        add(record.inserted, "fuel:" .. job.fuel, inserted)
      end
    end
    if not in_window(m.outputBlocked, tick) then
      for line = 1, record.productBelt.get_max_transport_line_index() do
        local transport = record.productBelt.get_transport_line(line)
        for _, item in pairs(transport.get_contents()) do add(record.product, item.name, item.count) end
        transport.clear()
      end
    end
  end
end

local function snapshot(cell)
  local machines = {}
  for i, record in ipairs(cell.machines) do
    local machine = record.entity
    machines[i] = {
      status = STATUS_NAME[machine.status] or "?",
      crafts = machine.products_finished,
      fuel = contents(machine.get_fuel_inventory()),
      input = contents(machine.get_inventory(defines.inventory.crafter_input)),
      output = contents(machine.get_inventory(defines.inventory.crafter_output)),
      trash = contents(machine.get_inventory(defines.inventory.crafter_trash)),
      product = record.product,
      lineIn = record.lineIn and record.lineIn.dropped or nil,
      out = record.out and record.out.dropped or nil,
      inserted = record.inserted,
      statuses = record.statuses,
      remainingFuelMJ = machine.burner and machine.burner.remaining_burning_fuel / 1e6 or nil,
      productBelt = belt_contents({ record.productBelt })
    }
  end
  local row = {
    tick = tick, injected = cell.injected, refused = cell.refused, belt = belt_contents(cell.belts), machines = machines
  }
  if cell.tower then
    row.tower = { temperature = cell.tower.temperature, fuel = contents(cell.tower.get_fuel_inventory()),
      burnt = contents(cell.tower.burner and cell.tower.burner.burnt_result_inventory or nil),
      taken = cell.endHand.dropped, status = STATUS_NAME[cell.tower.status] or "?" }
  end
  -- Copies of the counters: the JSON takes the state at the moment of the call, while the tables keep changing.
  return helpers.json_to_table(helpers.table_to_json(row))
end

local function sample(cell)
  for _, record in pairs(cell.machines) do
    local status = STATUS_NAME[record.entity.status] or "?"
    add(record.statuses, status, 1)
    if status == "no_fuel" and tick > (cell.spec.noFuelAfter or 36000) and not cell.firstNoFuel then cell.firstNoFuel = tick end
  end
  if cell.spec.trace and tick % cell.spec.trace == 0 then cell.trace[#cell.trace + 1] = snapshot(cell) end
  if tick % job.windowTicks == 0 then cell.windows[#cell.windows + 1] = snapshot(cell) end
end

local function finish()
  local result = { ticks = tick, surface = surface.name, planet = surface.planet and surface.planet.name or nil,
    research = { inserterStackSizeBonus = force.inserter_stack_size_bonus, bulkInserterCapacityBonus = force.bulk_inserter_capacity_bonus,
      beltStackSizeBonus = force.belt_stack_size_bonus }, cells = {} }
  for index, cell in ipairs(cells) do
    local statuses = {}
    for i, record in ipairs(cell.machines) do statuses[i] = record.statuses end
    result.cells[index] = { id = cell.spec.id, firstNoFuel = cell.firstNoFuel, statuses = statuses, windows = cell.windows,
      trace = cell.trace, final = snapshot(cell) }
  end
  stand.finish(job.outputFile, result)
end

stand.run(job.outputFile, function()
  tick = tick + 1
  if tick == 1 then
    force = game.forces.player
    force.enable_all_recipes()
    force.inserter_stack_size_bonus = job.research.inserterStackSizeBonus
    force.bulk_inserter_capacity_bonus = job.research.bulkInserterCapacityBonus
    surface = game.create_surface("probe-gleba-flow")
    game.planets[job.planet].associate_surface(surface)
    surface.generate_with_lab_tiles = true
    surface.always_day = true
    surface.peaceful_mode = true
    surface.no_enemies_mode = true
    local columns = 3
    local rows = math.ceil(#job.cells / columns)
    surface.request_to_generate_chunks({ columns * 32, rows * 16 }, math.ceil(math.max(columns * 64, rows * 32) / 64) + 2)
    surface.force_generate_chunk_requests()
    for index, spec in ipairs(job.cells) do
      local ox, oy = ((index - 1) % columns) * 64 + 16, math.floor((index - 1) / columns) * 32 + 16
      cells[index] = make_cell(spec, ox, oy)
    end
    return
  end
  watch_hands()
  for _, cell in ipairs(cells) do
    feed(cell)
    supply_machines(cell)
    if tick % job.sampleTicks == 0 then sample(cell) end
  end
  if tick >= job.ticks then finish() end
end)
