-- Ramps and straight elevated rails, placed for real in Factorio: their ends, what they connect to, which rails, buildings
-- and signals stand beside or below them, and how long a bridge between two ramps holds without a support.
local job = require("job")

local DIRS = { front = defines.rail_direction.front, back = defines.rail_direction.back }
local TURNS = {
  straight = defines.rail_connection_direction.straight,
  left = defines.rail_connection_direction.left,
  right = defines.rail_connection_direction.right
}
local MANUAL = defines.build_check_type.manual

local function connected(a, b)
  for _, dir in pairs(DIRS) do
    for _, turn in pairs(TURNS) do
      if a.get_connected_rail({ rail_direction = dir, rail_connection_direction = turn }) == b then return true end
    end
  end
  return false
end

local function layer(value) return value == defines.rail_layer.elevated and "elevated" or "ground" end
local function location(value)
  return value and { x = value.position.x, y = value.position.y, direction = value.direction, layer = layer(value.rail_layer) } or nil
end

local function run()
  local surface = game.create_surface("elevated")
  surface.generate_with_lab_tiles = true
  surface.request_to_generate_chunks({ 0, 0 }, 4)
  surface.force_generate_chunk_requests()
  local function clear() for _, entity in pairs(surface.find_entities()) do entity.destroy() end end
  local function where(shape, tx, ty)
    return { name = shape.name, direction = shape.direction, force = "player", position = { tx + shape.width / 2, ty + shape.height / 2 } }
  end
  local function place(shape, tx, ty)
    local rail = surface.create_entity(where(shape, tx, ty))
    if rail and (rail.position.x ~= tx + shape.width / 2 or rail.position.y ~= ty + shape.height / 2) then
      error("moved " .. shape.name .. ":" .. shape.direction .. " to " .. rail.position.x .. "," .. rail.position.y)
    end
    return rail
  end
  local function can(what) what.build_check_type = MANUAL return surface.can_place_entity(what) end

  local shapes = {}
  for _, shape in ipairs(job.own) do
    local rail = surface.create_entity({ name = shape.name, direction = shape.direction, force = "player", position = { 1, 1 } })
    shape.width, shape.height = rail.tile_width, rail.tile_height
    rail.destroy()
    rail = place(shape, 0, 0)
    local ends = {}
    for name, dir in pairs(DIRS) do
      local rail_end = rail.get_rail_end(dir)
      local ext = {}
      for _, item in ipairs(rail_end.get_rail_extensions("rail")) do
        ext[#ext + 1] = { name = item.name, x = item.position.x, y = item.position.y, direction = item.direction, goal = location(item.goal) }
      end
      ends[name] = {
        location = location(rail_end.location), extensions = ext,
        inSignal = location(rail_end.in_signal_location), outSignal = location(rail_end.out_signal_location),
        altInSignal = location(rail_end.alternative_in_signal_location), altOutSignal = location(rail_end.alternative_out_signal_location)
      }
    end
    local blocked, signals = {}, {}
    for ty = -4, 20 do for tx = -4, 20 do
      for _, name in ipairs(job.buildings) do
        if not can({ name = name, position = { tx + 0.5, ty + 0.5 }, force = "player" }) then
          blocked[name] = blocked[name] or {}
          table.insert(blocked[name], { tx, ty })
        end
      end
    end end
    shapes[#shapes + 1] = {
      name = shape.name, direction = shape.direction, width = shape.width, height = shape.height, length = rail.rail_length, ends = ends, blocked = blocked
    }
    rail.destroy()
  end

  local pairs_out = {}
  for _, a in ipairs(job.own) do
    local row = {}
    local others = {}
    for _, other in ipairs(job.ground) do others[#others + 1] = other end
    for _, other in ipairs(job.own) do others[#others + 1] = other end
    for _, b in ipairs(others) do
      local digits = {}
      for dty = -job.reach, job.reach, 2 do for dtx = -job.reach, job.reach, 2 do
        local ra = place(a, 0, 0)
        local rb = can(where(b, dtx, dty)) and place(b, dtx, dty) or nil
        local value = 0
        if rb then
          value = 1
          if connected(ra, rb) then value = value + 2 end
          if ra.is_rail_in_same_rail_block_as(rb) then value = value + 4 end
          for _, other in pairs(ra.get_rail_segment_overlaps()) do if other == rb then value = value + 8 break end end
          rb.destroy()
        end
        digits[#digits + 1] = string.format("%x", value)
        ra.destroy()
      end end
      row[b.name .. ":" .. b.direction] = table.concat(digits)
    end
    pairs_out[a.name .. ":" .. a.direction] = row
  end
  clear()

  -- A bridge to the east: ground track, ramp up, `count` elevated rails, ramp down, ground track; as a player builds it.
  local bridges = {}
  for count = 0, 16 do
    local answers = {}
    for _, rising in ipairs({ 4, 12 }) do
      clear()
      local function ok(name, direction, x) return can({ name = name, direction = direction, force = "player", position = { x, 1 } }) and surface.create_entity({ name = name, direction = direction, force = "player", position = { x, 1 } }) ~= nil end
      local all = ok("rail-ramp", rising, 8) and ok("rail-ramp", 16 - rising, 24 + 2 * count)
      local built = 0
      for index = 1, count do
        -- From both sides, the middle last.
        local at = index % 2 == 1 and (index + 1) / 2 or count - index / 2 + 1
        if ok("elevated-straight-rail", 4, 15 + 2 * at) then built = built + 1 end
      end
      answers[tostring(rising)] = { ramps = all, built = built }
      if count == 6 and built == count then
        local inventory = game.create_inventory(1)
        inventory.insert("blueprint")
        inventory[1].create_blueprint({ surface = surface, force = "player", area = { { -10, -10 }, { 60, 10 } } })
        answers[tostring(rising)].blueprint = inventory[1].export_stack()
        answers[tostring(rising)].entities = inventory[1].get_blueprint_entities()
        inventory.destroy()
      end
    end
    bridges[#bridges + 1] = { count = count, answers = answers }
  end
  clear()
  return { factorioVersion = script.active_mods.base, shapes = shapes, pairs = pairs_out, bridges = bridges }
end

script.on_event(defines.events.on_tick, function()
  script.on_event(defines.events.on_tick, nil)
  local ok, result = xpcall(run, debug.traceback)
  if not ok then result = { fatal = result } end
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.finish_test(ok)
end)
