-- Pastes the strings of the page "Map" where a player would point, and records where every ghost lands.
local job = require("job")

local function run()
  local result = { version = script.active_mods.base, cases = {} }
  local inventory = game.create_inventory(1)
  for index, case in ipairs(job.cases) do
    inventory[1].clear()
    local imported = inventory[1].import_stack(case.text)
    local stack = inventory[1]
    local record = { id = case.id, imported = imported, snap = stack.blueprint_snap_to_grid, relative = stack.blueprint_position_relative_to_grid, pastes = {} }
    for at, point in ipairs(case.points) do
      local surface = game.create_surface("paste-" .. index .. "-" .. at)
      surface.generate_with_lab_tiles = true
      for _, middle in ipairs(case.middles) do surface.request_to_generate_chunks(middle, 5) end
      surface.request_to_generate_chunks(point, 1)
      surface.force_generate_chunk_requests()
      local ghosts = stack.build_blueprint({ surface = surface, force = "player", position = point, build_mode = defines.build_mode.forced })
      local list = {}
      for _, ghost in ipairs(ghosts) do
        if ghost.valid then
          list[#list + 1] = { ghost.type == "entity-ghost" and ghost.ghost_name or ghost.name, ghost.position.x, ghost.position.y, ghost.direction }
        end
      end
      record.pastes[at] = { point = point, ghosts = list }
      game.delete_surface(surface)
    end
    result.cases[index] = record
  end
  inventory.destroy()
  return result
end

script.on_event(defines.events.on_tick, function()
  script.on_event(defines.events.on_tick, nil)
  local ok, result = xpcall(run, debug.traceback)
  if not ok then result = { fatal = result } end
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.finish_test(ok)
end)
