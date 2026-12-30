-- A piece of a road of a city block: track on concrete with a large pole and a lamp beside it, exported by the game, and where the
-- game puts a blueprint that snaps to the grid of the chunks.
local job = require("job")

local CHUNK = 32

local function names(ghosts)
  local list = {}
  for _, ghost in ipairs(ghosts) do list[#list + 1] = { type = ghost.type, name = ghost.ghost_name, x = ghost.position.x, y = ghost.position.y } end
  return list
end

local function run()
  local surface = game.create_surface("paved")
  surface.generate_with_lab_tiles = true
  surface.request_to_generate_chunks({ 0, 0 }, 4)
  surface.force_generate_chunk_requests()
  local tiles = {}
  for x = 0, 11 do for y = 0, 9 do tiles[#tiles + 1] = { name = "concrete", position = { x, y } } end end
  surface.set_tiles(tiles, true)
  local function place(name, x, y, direction)
    return assert(surface.create_entity({ name = name, position = { x, y }, direction = direction, force = "player" }), name)
  end
  for x = 1, 11, 2 do
    place("straight-rail", x, 1, defines.direction.east)
    place("straight-rail", x, 9, defines.direction.east)
  end
  place("big-electric-pole", 5, 5, defines.direction.north)
  local lamp = place("small-lamp", 3.5, 3.5, defines.direction.north)
  local inventory = game.create_inventory(2)
  local stack = inventory[1]
  stack.set_stack({ name = "blueprint" })
  stack.create_blueprint({ surface = surface, force = "player", area = { { 0, 0 }, { 12, 10 } }, always_include_tiles = true })
  stack.label = "fbs-stage18-paved-track"
  stack.blueprint_snap_to_grid = { CHUNK, CHUNK }
  stack.blueprint_absolute_snapping = true
  stack.blueprint_position_relative_to_grid = { 6, 20 }
  local result = {
    factorioVersion = script.active_mods.base, exportString = stack.export_stack(), entities = stack.get_blueprint_entities(), tiles = stack.get_blueprint_tiles(),
    snap = stack.blueprint_snap_to_grid, relative = stack.blueprint_position_relative_to_grid, lampNetwork = lamp.electric_network_id ~= nil, builds = {}
  }
  -- The corner of the blueprint lands at the offset from the grid, wherever the player points.
  for _, position in ipairs({ { 40, 40 }, { 71, 45 }, { -30, 100 } }) do
    local empty = game.create_surface("empty" .. #result.builds)
    empty.generate_with_lab_tiles = true
    empty.request_to_generate_chunks(position, 3)
    empty.force_generate_chunk_requests()
    local ghosts = stack.build_blueprint({ surface = empty, force = "player", position = position })
    local revived = 0
    local list = names(ghosts)
    for _, ghost in ipairs(empty.find_entities_filtered({ type = "tile-ghost" })) do if ghost.silent_revive() then revived = revived + 1 end end
    result.builds[#result.builds + 1] = { position = position, ghosts = list, tileGhosts = revived, concrete = empty.count_tiles_filtered({ name = "concrete" }) }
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
