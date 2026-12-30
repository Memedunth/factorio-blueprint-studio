-- Field pasted whole on one surface and block by block on another (`src/fieldBlocks.ts`): the same entities in the same places
-- and one electric network, also between the blocks.
local job = require("job")

local function surface_of(name)
  local surface = game.create_surface(name, { width = 2000, height = 2000 })
  surface.generate_with_lab_tiles = true
  surface.request_to_generate_chunks({ 0, 0 }, 20)
  surface.force_generate_chunk_requests()
  return surface
end

local function paste(surface, text, position)
  local inventory = game.create_inventory(1)
  local stack = inventory[1]
  assert(stack.import_stack(text) == 0, "import failed")
  local expected = stack.get_blueprint_entity_count()
  local ghosts = stack.build_blueprint({ surface = surface, force = "player", position = position, build_mode = defines.build_mode.forced })
  local failed, left, top = 0, math.huge, math.huge
  -- Rails first: signals and stops stand beside them.
  for _, rails in ipairs({ true, false }) do
    for _, ghost in pairs(ghosts) do
      if ghost.valid and (ghost.ghost_type:find("rail", 1, true) ~= nil and ghost.ghost_type:find("signal", 1, true) == nil) == rails then
        local box = ghost.bounding_box.left_top
        left, top = math.min(left, box.x), math.min(top, box.y)
        local _, entity = ghost.revive({ raise_revive = false })
        if not entity then failed = failed + 1 end
      end
    end
  end
  inventory.destroy()
  return { expected = expected, ghosts = #ghosts, failed = failed, left = math.floor(left), top = math.floor(top) }
end

local function describe(surface)
  local entities, networks, wires, poles = {}, {}, 0, 0
  for _, entity in pairs(surface.find_entities_filtered({ force = "player" })) do
    entities[#entities + 1] = string.format("%s:%.1f,%.1f:%d", entity.name, entity.position.x, entity.position.y, entity.direction)
    if entity.type == "electric-pole" then
      poles = poles + 1
      networks[entity.electric_network_id] = (networks[entity.electric_network_id] or 0) + 1
      wires = wires + #entity.get_wire_connector(defines.wire_connector_id.pole_copper, true).connections
    end
  end
  table.sort(entities)
  local sizes = {}
  for _, size in pairs(networks) do sizes[#sizes + 1] = size end
  table.sort(sizes, function(a, b) return a > b end)
  return { entities = entities, networks = sizes, copper = wires / 2, poles = poles }
end

script.on_nth_tick(10, function(event)
  if event.tick == 0 then return end
  script.on_nth_tick(10, nil)
  local result = {}
  for i, case in ipairs(job.cases) do
    local whole, parts = surface_of("whole-" .. i), surface_of("parts-" .. i)
    local out = { name = case.name, whole = paste(whole, case.field, case.fieldAt), parts = {} }
    for j, block in ipairs(case.blocks) do out.parts[j] = paste(parts, block.text, block.at) end
    out.wholeState, out.partsState = describe(whole), describe(parts)
    result[i] = out
  end
  helpers.write_file(job.outputFile, helpers.table_to_json(result))
  script.finish_test()
end)
