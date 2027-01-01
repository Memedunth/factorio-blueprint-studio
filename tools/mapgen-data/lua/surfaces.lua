-- Real game surfaces to check `@fbs/mapgen`: tiles, ore with amounts, cliffs and the tiles they block, of an area by seed.
-- Job: `cases` = { { id, planet, seed, area = {x0, y0, x1, y1} } }; `seed` is already the surface's own seed.
local job = require("job")
local stand = require("stand")

local function record(case)
  local settings = game.planets[case.planet].prototype.map_gen_settings
  settings.seed = case.seed
  local surface = game.create_surface("fbs-" .. case.id, settings)
  local x0, y0, x1, y1 = table.unpack(case.area)
  surface.request_to_generate_chunks({ (x0 + x1) / 2, (y0 + y1) / 2 }, math.ceil(math.max(x1 - x0, y1 - y0) / 64) + 2)
  surface.force_generate_chunk_requests()
  local names, index, rows = {}, {}, {}
  for y = y0, y1 - 1 do
    local row, last, count = {}, nil, 0
    for x = x0, x1 - 1 do
      local name = surface.get_tile(x, y).name
      if not index[name] then
        names[#names + 1] = name
        index[name] = #names - 1
      end
      if index[name] == last then
        count = count + 1
      else
        if last then row[#row + 1], row[#row + 2] = last, count end
        last, count = index[name], 1
      end
    end
    row[#row + 1], row[#row + 2] = last, count
    rows[#rows + 1] = row
  end
  local resources, cliffs = {}, {}
  local area = { { x0, y0 }, { x1, y1 } }
  for _, e in ipairs(surface.find_entities_filtered { area = area, type = "resource" }) do
    resources[#resources + 1] = { e.name, math.floor(e.position.x), math.floor(e.position.y), e.amount }
  end
  for _, e in ipairs(surface.find_entities_filtered { area = area, type = "cliff" }) do
    cliffs[#cliffs + 1] = { e.cliff_orientation, e.position.x, e.position.y }
  end
  -- Where no belt can stand on dry ground: with the trees, rocks and enemies gone only the cliffs are left in the way.
  local around = { { x0 - 8, y0 - 8 }, { x1 + 8, y1 + 8 } }
  for _, e in ipairs(surface.find_entities_filtered { area = around, type = { "tree", "simple-entity", "unit-spawner", "turret", "unit" } }) do e.destroy() end
  local blocked = {}
  for y = y0, y1 - 1 do
    for x = x0, x1 - 1 do
      if not surface.get_tile(x, y).collides_with("player")
        and not surface.can_place_entity { name = "transport-belt", position = { x + 0.5, y + 0.5 }, force = "player" } then
        blocked[#blocked + 1] = (y - y0) * (x1 - x0) + x - x0
      end
    end
  end
  return { id = case.id, planet = case.planet, seed = case.seed, area = case.area, tileNames = names, tiles = rows, resources = resources, cliffs = cliffs, blocked = blocked }
end

stand.run(job.outputFile, function()
  local result = { version = helpers.game_version, cases = {} }
  for i, case in ipairs(job.cases) do result.cases[i] = record(case) end
  stand.finish(job.outputFile, result)
end)
