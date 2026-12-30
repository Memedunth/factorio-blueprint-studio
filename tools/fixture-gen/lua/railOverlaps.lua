-- Every ordered pair of the 24 rail shapes at every even offset up to `reach` tiles, placed for real
-- in Factorio. One hexadecimal digit per offset (rows dty, then dtx):
--   1 = both rails stand together, 2 = the rails are connected,
--   4 = both belong to one rail block, 8 = their segments overlap (the trains on them would collide).
local job = require("job")

local DIRS = { defines.rail_direction.front, defines.rail_direction.back }
local TURNS = {
  defines.rail_connection_direction.straight,
  defines.rail_connection_direction.left,
  defines.rail_connection_direction.right
}

local function connected(a, b)
  for _, dir in ipairs(DIRS) do
    for _, turn in ipairs(TURNS) do
      if a.get_connected_rail({ rail_direction = dir, rail_connection_direction = turn }) == b then return true end
    end
  end
  return false
end

local function run()
  local surface = game.create_surface("rail-overlaps")
  surface.generate_with_lab_tiles = true
  surface.request_to_generate_chunks({ 0, 0 }, 3)
  surface.force_generate_chunk_requests()
  local function place(shape, tx, ty)
    local rail = surface.create_entity({
      name = shape.name, direction = shape.direction, force = "player",
      position = { tx + shape.width / 2, ty + shape.height / 2 }
    })
    if rail and (rail.position.x ~= tx + shape.width / 2 or rail.position.y ~= ty + shape.height / 2) then
      error("moved " .. shape.name .. ":" .. shape.direction)
    end
    return rail
  end
  local pairs_out, lengths = {}, {}
  for _, shape in ipairs(job.shapes) do
    local rail = place(shape, 0, 0)
    lengths[#lengths + 1] = rail.rail_length
    rail.destroy()
  end
  for _, a in ipairs(job.shapes) do
    local row = {}
    for _, b in ipairs(job.shapes) do
      local digits = {}
      for dty = -job.reach, job.reach, 2 do
        for dtx = -job.reach, job.reach, 2 do
          local ra = place(a, 0, 0)
          if not ra then error("base rail " .. a.name) end
          local can = surface.can_place_entity({
            name = b.name, direction = b.direction, force = "player",
            position = { dtx + b.width / 2, dty + b.height / 2 },
            build_check_type = defines.build_check_type.manual
          })
          local rb = can and place(b, dtx, dty) or nil
          local value = 0
          if rb then
            value = 1
            if connected(ra, rb) then value = value + 2 end
            if ra.is_rail_in_same_rail_block_as(rb) then value = value + 4 end
            for _, other in pairs(ra.get_rail_segment_overlaps()) do
              if other == rb then value = value + 8 break end
            end
            rb.destroy()
          end
          digits[#digits + 1] = string.format("%x", value)
          ra.destroy()
        end
      end
      row[#row + 1] = table.concat(digits)
    end
    pairs_out[#pairs_out + 1] = row
  end
  return { factorioVersion = script.active_mods.base, pairs = pairs_out, lengths = lengths }
end

script.on_event(defines.events.on_tick, function()
  script.on_event(defines.events.on_tick, nil)
  local ok, result = xpcall(run, debug.traceback)
  if not ok then result = { fatal = result } end
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.finish_test(ok)
end)
