-- Builds the track of several junctions and asks for every signal place of every rail whether a player may put a signal
-- there. 1 = the game accepts the place and the signal serves a rail, 0 = it does not.
local job = require("job")

local function run()
  local result = {}
  for index, junction in ipairs(job.junctions) do
    local surface = game.create_surface("places-" .. index)
    surface.generate_with_lab_tiles = true
    surface.request_to_generate_chunks({ 0, 0 }, 3)
    surface.force_generate_chunk_requests()
    for _, rail in ipairs(junction.rails) do
      if not surface.create_entity({ name = rail[1], position = { rail[2], rail[3] }, direction = rail[4], force = "player" }) then
        error("rail " .. rail[1] .. " at " .. rail[2] .. "," .. rail[3])
      end
    end
    local answers = {}
    for _, place in ipairs(junction.places) do
      local where = { name = "rail-signal", position = { place[1] + 0.5, place[2] + 0.5 }, direction = place[3], force = "player" }
      where.build_check_type = defines.build_check_type.manual
      local accepted = surface.can_place_entity(where)
      where.build_check_type = nil
      local signal = accepted and surface.create_entity(where) or nil
      answers[#answers + 1] = signal and #signal.get_connected_rails() > 0 and 1 or 0
      if signal then signal.destroy() end
    end
    result[#result + 1] = answers
  end
  return { factorioVersion = script.active_mods.base, answers = result }
end

script.on_event(defines.events.on_tick, function()
  script.on_event(defines.events.on_tick, nil)
  local ok, result = xpcall(run, debug.traceback)
  if not ok then result = { fatal = result } end
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.finish_test(ok)
end)
