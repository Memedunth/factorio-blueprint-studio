-- Which rails near a signal keep it from working: every signal place of every rail shape against every other
-- rail shape at every even offset up to `reach` tiles. One hexadecimal digit per offset (rows dty, then dtx):
--   1 = the other rail stands there, 2 = the game lets a player place the signal,
--   4 = the signal serves the first rail, 8 = the signal serves the second rail.
local job = require("job")

local function run()
  local surface = game.create_surface("rail-signal-clearance")
  surface.generate_with_lab_tiles = true
  surface.request_to_generate_chunks({ 0, 0 }, 3)
  surface.force_generate_chunk_requests()
  local function place(shape, tx, ty)
    return surface.create_entity({
      name = shape.name, direction = shape.direction, force = "player",
      position = { tx + shape.width / 2, ty + shape.height / 2 }
    })
  end
  local rows = {}
  for _, slot in ipairs(job.slots) do
    local base = place(job.shapes[slot.shape], 0, 0)
    local position = { slot.tx + 0.5, slot.ty + 0.5 }
    local row = {}
    for _, b in ipairs(job.shapes) do
      local digits = {}
      for dty = -job.reach, job.reach, 2 do
        for dtx = -job.reach, job.reach, 2 do
          local value = 0
          local other = surface.can_place_entity({
            name = b.name, direction = b.direction, force = "player",
            position = { dtx + b.width / 2, dty + b.height / 2 }
          }) and place(b, dtx, dty) or nil
          if other then
            value = 1
            if surface.can_place_entity({
              name = "rail-signal", direction = slot.direction, force = "player", position = position,
              build_check_type = defines.build_check_type.manual
            }) then value = value + 2 end
            local signal = surface.create_entity({
              name = "rail-signal", direction = slot.direction, force = "player", position = position
            })
            if signal then
              for _, rail in pairs(signal.get_connected_rails()) do
                if rail == base then value = value + 4 elseif rail == other then value = value + 8 end
              end
              signal.destroy()
            end
            other.destroy()
          end
          digits[#digits + 1] = string.format("%x", value)
        end
      end
      row[#row + 1] = table.concat(digits)
    end
    rows[#rows + 1] = row
    base.destroy()
  end
  return { factorioVersion = script.active_mods.base, rows = rows }
end

script.on_event(defines.events.on_tick, function()
  script.on_event(defines.events.on_tick, nil)
  local ok, result = xpcall(run, debug.traceback)
  if not ok then result = { fatal = result } end
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.finish_test(ok)
end)
