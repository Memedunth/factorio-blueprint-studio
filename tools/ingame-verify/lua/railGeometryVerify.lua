-- Headless Factorio 2.1.25 verification script for rail geometry, curves,
-- transforms, free corners, and a closed drivable loop with rotated load/unload stations.

local job = require("job")
local stand = require("stand")

local OUTWARD, OPPOSITE, DIRECTION = stand.OUTWARD, stand.OPPOSITE, stand.DIRECTION

local state

local function import_blueprint(index, bp, force, errors)
  local imported, built = pcall(stand.import, "verify-" .. index, bp, { force = force })
  if not imported then
    errors[#errors + 1] = bp.id .. ": " .. tostring(built)
    return { id = bp.id, importOk = false, expectedCount = bp.expectedCount, ghostCount = 0, revivedCount = 0, failedCount = bp.expectedCount }
  end
  local surface, entities, failed, off_x, off_y = built.surface, built.entities, built.failed, built.dx, built.dy
  local ghost_count = built.report.ghosts

  local attached_signals = 0
  local unattached_signals = 0
  for _, entity in ipairs(entities) do
    if entity.valid and (entity.type == "rail-signal" or entity.type == "rail-chain-signal") then
      local connected = entity.get_connected_rails()
      if #connected > 0 then
        attached_signals = attached_signals + 1
      else
        unattached_signals = unattached_signals + 1
        errors[#errors + 1] = bp.id .. ": unattached signal at " .. entity.position.x .. "," .. entity.position.y
      end
    end
  end

  if ghost_count ~= bp.expectedCount then
    errors[#errors + 1] = bp.id .. ": ghostCount " .. ghost_count .. " ~= expected " .. bp.expectedCount
  end
  if #entities ~= bp.expectedCount or #failed > 0 then
    errors[#errors + 1] = bp.id .. ": revivedCount " .. #entities .. " ~= expected " .. bp.expectedCount .. " (failed=" .. #failed .. ")"
  end

  local report = {
    id = bp.id,
    importOk = true,
    expectedCount = bp.expectedCount,
    ghostCount = ghost_count,
    revivedCount = #entities,
    failedCount = #failed,
    attachedSignals = attached_signals,
    unattachedSignals = unattached_signals,
    offset = { x = off_x, y = off_y }
  }

  return report, surface, entities, off_x, off_y
end

local function check_free_corners(bp, surface, force, off_x, off_y, errors)
  local blocked_rejected = 0
  for _, tile in ipairs(bp.blockedTiles or {}) do
    local ok = surface.can_place_entity({
      name = "steel-chest",
      position = { tile.tx + off_x + 0.5, tile.ty + off_y + 0.5 },
      force = force,
      build_check_type = defines.build_check_type.manual
    })
    if ok then
      errors[#errors + 1] = "free-corners: blocked tile (" .. tile.tx .. "," .. tile.ty .. ") unexpectedly allowed steel-chest"
    else
      blocked_rejected = blocked_rejected + 1
    end
  end

  local extra_free_placed = 0
  for _, tile in ipairs(bp.extraFreeTiles or {}) do
    local chest = surface.create_entity({
      name = "steel-chest",
      position = { tile.tx + off_x + 0.5, tile.ty + off_y + 0.5 },
      force = force
    })
    if chest then
      extra_free_placed = extra_free_placed + 1
    else
      errors[#errors + 1] = "free-corners: free tile (" .. tile.tx .. "," .. tile.ty .. ") rejected steel-chest"
    end
  end

  return {
    blockedTotal = #(bp.blockedTiles or {}),
    blockedRejected = blocked_rejected,
    extraFreeTotal = #(bp.extraFreeTiles or {}),
    extraFreePlaced = extra_free_placed
  }
end

local function setup_loop_train(loop_cfg, surface, entities, off_x, off_y, errors)
  local force = game.forces.player
  local networks, network_count = stand.networks(entities)
  local _, _, failure = stand.connect_feeder(surface, force, networks, off_x, off_y)
  if failure then errors[#errors + 1] = failure end
  local loader_name = stand.fastest_loader()
  if not loader_name then
    errors[#errors + 1] = "loop: no loader prototype found"
    return nil
  end

  local load_feeders = {}
  for _, port in ipairs(loop_cfg.loadPorts) do
    local wx, wy = port.tx + off_x, port.ty + off_y
    local out = OUTWARD[port.side]
    local flow = OPPOSITE[port.side]
    local chest = surface.create_entity({
      name = "steel-chest",
      force = force,
      position = { wx + 0.5 + 3 * out[1], wy + 0.5 + 3 * out[2] }
    })
    local loader = surface.create_entity({
      name = loader_name,
      force = force,
      direction = DIRECTION[flow],
      type = "output",
      position = { wx + 0.5 + 1.5 * out[1], wy + 0.5 + 1.5 * out[2] }
    })
    if not (chest and loader) then
      errors[#errors + 1] = "loop: failed to place load feeder at (" .. wx .. "," .. wy .. ")"
    else
      local inserted = chest.get_inventory(defines.inventory.chest).insert({
        name = loop_cfg.item,
        count = loop_cfg.platesPerLane
      })
      if inserted ~= loop_cfg.platesPerLane then
        errors[#errors + 1] = "loop: inserted " .. inserted .. " instead of " .. loop_cfg.platesPerLane
      end
      load_feeders[#load_feeders + 1] = chest
    end
  end

  local unload_collectors = {}
  for _, port in ipairs(loop_cfg.unloadPorts) do
    local wx, wy = port.tx + off_x, port.ty + off_y
    local out = OUTWARD[port.side]
    local chest = surface.create_entity({
      name = "steel-chest",
      force = force,
      position = { wx + 0.5 + 3 * out[1], wy + 0.5 + 3 * out[2] }
    })
    local loader = surface.create_entity({
      name = loader_name,
      force = force,
      direction = DIRECTION[port.side],
      type = "input",
      position = { wx + 0.5 + 1.5 * out[1], wy + 0.5 + 1.5 * out[2] }
    })
    if not (chest and loader) then
      errors[#errors + 1] = "loop: failed to place unload collector at (" .. wx .. "," .. wy .. ")"
    else
      unload_collectors[#unload_collectors + 1] = chest
    end
  end

  local loco = surface.create_entity({
    name = "locomotive",
    position = { loop_cfg.locoCenter.x + off_x, loop_cfg.locoCenter.y + off_y },
    orientation = loop_cfg.trainOrientation,
    force = force
  })
  local wagon = surface.create_entity({
    name = "cargo-wagon",
    position = { loop_cfg.wagonCenter.x + off_x, loop_cfg.wagonCenter.y + off_y },
    orientation = loop_cfg.trainOrientation,
    force = force
  })
  if not (loco and wagon) then
    errors[#errors + 1] = "loop: failed to place locomotive or cargo-wagon"
    return nil
  end
  if loco.train ~= wagon.train or #loco.train.carriages ~= 2 then
    errors[#errors + 1] = "loop: locomotive and cargo-wagon did not couple into a 1-1 train"
    return nil
  end

  loco.get_fuel_inventory().insert({ name = "coal", count = 20 })
  local schedule = loco.train.get_schedule()
  schedule.add_record({
    station = loop_cfg.loadStation,
    wait_conditions = {
      { type = "time", ticks = 240, compare_type = "and" },
      { type = "inactivity", ticks = 120, compare_type = "and" }
    }
  })
  schedule.add_record({
    station = loop_cfg.unloadStation,
    wait_conditions = {
      { type = "time", ticks = 120, compare_type = "and" },
      { type = "empty", compare_type = "and" }
    }
  })
  loco.train.manual_mode = false

  local load_stop, unload_stop
  for _, entity in ipairs(entities) do
    if entity.valid and entity.type == "train-stop" then
      if entity.backer_name == loop_cfg.loadStation then load_stop = entity end
      if entity.backer_name == loop_cfg.unloadStation then unload_stop = entity end
    end
  end
  if not (load_stop and unload_stop) then
    errors[#errors + 1] = "loop: missing load or unload train-stop entity"
    return nil
  end

  return {
    networkCount = network_count,
    loco = loco,
    wagon = wagon,
    train = loco.train,
    loadStop = load_stop,
    unloadStop = unload_stop,
    loadFeeders = load_feeders,
    unloadCollectors = unload_collectors,
    expectedTotalPlates = loop_cfg.expectedTotalPlates,
    item = loop_cfg.item,
    maxTicks = loop_cfg.maxTicks,
    loadStopVisited = false,
    unloadStopVisited = false,
    loadStopTick = nil,
    unloadStopTick = nil,
    maxWagonCargo = 0,
    noPathTicks = 0,
    finalUnloaded = 0
  }
end

local function setup()
  local force = game.forces.player
  force.enable_all_recipes()
  force.inserter_stack_size_bonus = 0
  force.bulk_inserter_capacity_bonus = 3

  state = {
    tick = 0,
    errors = {},
    blueprints = {},
    freeCorners = nil,
    loop = nil
  }

  for index, bp in ipairs(job.blueprints) do
    local report, surface, entities, off_x, off_y = import_blueprint(index, bp, force, state.errors)
    state.blueprints[#state.blueprints + 1] = report
    if surface and entities then
      if bp.id == "free-corners" then
        state.freeCorners = check_free_corners(bp, surface, force, off_x, off_y, state.errors)
      elseif bp.isClosedLoop then
        state.loop = setup_loop_train(job.loop, surface, entities, off_x, off_y, state.errors)
      end
    end
  end
end

local function finish()
  local loop_report = nil
  if state.loop then
    local l = state.loop
    local wagon_remaining = l.wagon.valid and l.wagon.get_inventory(defines.inventory.cargo_wagon).get_item_count(l.item) or -1
    loop_report = {
      networkCount = l.networkCount,
      loadStopVisited = l.loadStopVisited,
      unloadStopVisited = l.unloadStopVisited,
      loadStopTick = l.loadStopTick,
      unloadStopTick = l.unloadStopTick,
      maxWagonCargo = l.maxWagonCargo,
      finalWagonCargo = wagon_remaining,
      unloadedPlates = l.finalUnloaded,
      expectedTotalPlates = l.expectedTotalPlates,
      noPathTicks = l.noPathTicks,
      ticksElapsed = state.tick
    }
    if not l.loadStopVisited then state.errors[#state.errors + 1] = "loop: train never stopped at load station" end
    if not l.unloadStopVisited then state.errors[#state.errors + 1] = "loop: train never stopped at unload station" end
    if l.maxWagonCargo < l.expectedTotalPlates then
      state.errors[#state.errors + 1] = "loop: maxWagonCargo " .. l.maxWagonCargo .. " < expected " .. l.expectedTotalPlates
    end
    if l.finalUnloaded < l.expectedTotalPlates then
      state.errors[#state.errors + 1] = "loop: unloadedPlates " .. l.finalUnloaded .. " < expected " .. l.expectedTotalPlates
    end
    if l.noPathTicks > 10 then
      state.errors[#state.errors + 1] = "loop: train reported no_path/path_lost for " .. l.noPathTicks .. " ticks"
    end
  else
    state.errors[#state.errors + 1] = "loop: not initialized"
  end

  local output = {
    factorioVersion = script.active_mods.base,
    blueprints = state.blueprints,
    freeCorners = state.freeCorners,
    loop = loop_report,
    errors = state.errors
  }
  helpers.write_file(job.outputFile, helpers.table_to_json(output), false)
  script.finish_test(#state.errors == 0)
end

local function step()
  if not state then
    setup()
    if not state.loop then
      finish()
    end
    return
  end

  state.tick = state.tick + 1
  local l = state.loop

  if l.train.valid then
    if l.train.state == defines.train_state.no_path or l.train.state == defines.train_state.path_lost then
      l.noPathTicks = l.noPathTicks + 1
    end
  end

  local stopped_at_load = l.loadStop.get_stopped_train()
  if stopped_at_load and stopped_at_load == l.train and l.train.speed == 0 then
    if not l.loadStopVisited then
      l.loadStopVisited = true
      l.loadStopTick = state.tick
    end
  end

  local stopped_at_unload = l.unloadStop.get_stopped_train()
  if stopped_at_unload and stopped_at_unload == l.train and l.train.speed == 0 then
    if not l.unloadStopVisited then
      l.unloadStopVisited = true
      l.unloadStopTick = state.tick
    end
  end

  local wagon_inv = l.wagon.get_inventory(defines.inventory.cargo_wagon)
  local current_cargo = wagon_inv.get_item_count(l.item)
  if current_cargo > l.maxWagonCargo then
    l.maxWagonCargo = current_cargo
  end

  local unloaded = 0
  for _, chest in ipairs(l.unloadCollectors) do
    if chest.valid then
      unloaded = unloaded + chest.get_inventory(defines.inventory.chest).get_item_count(l.item)
    end
  end
  l.finalUnloaded = unloaded

  if l.loadStopVisited
    and l.unloadStopVisited
    and l.maxWagonCargo >= l.expectedTotalPlates
    and unloaded >= l.expectedTotalPlates
    and current_cargo == 0 then
    finish()
    return
  end

  if state.tick >= l.maxTicks then
    finish()
  end
end

script.on_event(defines.events.on_tick, function()
  local ok, message = xpcall(step, debug.traceback)
  if not ok then
    script.on_event(defines.events.on_tick, nil)
    helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = "SCRIPT_ERROR", message = message }), false)
    script.finish_test(false)
  end
end)
