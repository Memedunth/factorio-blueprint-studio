-- Rail module traffic stand: Factorio 2.1.25 headless, base mod only.
--
-- The script places a module blueprint on the lab floor, extends a straight arm from every port (inbound with a queue
-- of trains, outbound with two stops), creates and removes trains and measures the flow. One run is one module.
-- Trains are walked once every SAMPLE_TICKS ticks; exact stop moments come from on_train_changed_state.

local job = require("job")

local SAMPLE_TICKS = 30
local SPAWN_CHECK_TICKS = 5
local MINUTE = 3600
local STUCK_TICKS = 7200
-- A standstill of one train at an allowed waiting place after which this is a deadlock, not a queue.
local WAITING_STUCK_TICKS = 18000
-- How long after stops return to keep watching standstills and trains without a path.
local STOP_AFTERMATH_TICKS = 7200
local CHECKPOINT_TICKS = 100 * MINUTE
-- Distance from the center of an end wagon to the end of the train, and wagon pitch (connection_distance + joint_distance).
local HALF_CAR = 3
-- Distance from the spawn block boundary to the nose of a new train: the tail of the previous one will not couple to it or get in the way.
local SPAWN_GAP = 8
local CAR_PITCH = 7
-- A train in an arm at a lower speed (tiles per tick) is considered to stand in a queue.
local QUEUE_SPEED = 0.25
-- A standstill at an endless stop: the script removes the train.
local FOREVER = 2000000000
local LCG_MODULUS = 2147483647
local MAX_WINDOWS = 1500
local MAX_LISTED_TRAINS = 100
local SHARED_STOP = "FBS Exit"

local VECTOR = { [0] = { 0, -1 }, [4] = { 1, 0 }, [8] = { 0, 1 }, [12] = { -1, 0 } }
local RAIL_NAMES = {
  ["straight-rail"] = true,
  ["half-diagonal-rail"] = true,
  ["curved-rail-a"] = true,
  ["curved-rail-b"] = true,
  ["rail-ramp"] = true,
  ["elevated-straight-rail"] = true
}
local PATHLESS = {
  [defines.train_state.no_path] = true,
  [defines.train_state.destination_full] = true,
  [defines.train_state.no_schedule] = true
}
local STATE_NAME = {}
for name, value in pairs(defines.train_state) do STATE_NAME[value] = name end

local st

local function even_ceil(value) return 2 * math.ceil(value / 2) end

local function warn(message)
  if #st.warnings < 50 then st.warnings[#st.warnings + 1] = message end
end

-- ---------------------------------------------------------------------------------------------------------------------
-- Blueprint import (verified code of railGeometryVerify.lua)

local function placement_bounds(bp, stack)
  local build_pos = { 0, 0 }
  local min_x, max_x = -bp.width / 2, bp.width / 2
  local min_y, max_y = -bp.height / 2, bp.height / 2
  if stack.blueprint_snap_to_grid and stack.blueprint_absolute_snapping then
    local rel = stack.blueprint_position_relative_to_grid or { x = 0, y = 0 }
    build_pos = { rel.x, rel.y }
    local bp_entities = stack.get_blueprint_entities()
    if bp_entities and #bp_entities > 0 then
      local bmin_x, bmax_x, bmin_y, bmax_y = math.huge, -math.huge, math.huge, -math.huge
      for _, e in pairs(bp_entities) do
        local p = e.position
        if p.x < bmin_x then bmin_x = p.x end
        if p.x > bmax_x then bmax_x = p.x end
        if p.y < bmin_y then bmin_y = p.y end
        if p.y > bmax_y then bmax_y = p.y end
      end
      min_x, max_x = rel.x + bmin_x, rel.x + bmax_x
      min_y, max_y = rel.y + bmin_y, rel.y + bmax_y
    else
      min_x, max_x = rel.x, rel.x + bp.width
      min_y, max_y = rel.y, rel.y + bp.height
    end
  end
  return build_pos, min_x, min_y, max_x, max_y
end

local function world_offset(stack, entities)
  local bp_entities = stack.get_blueprint_entities()
  if not bp_entities or #bp_entities == 0 or #entities == 0 then return 0, 0 end
  local plan_x, plan_y, world_x, world_y = math.huge, math.huge, math.huge, math.huge
  for _, e in pairs(bp_entities) do
    plan_x = math.min(plan_x, e.position.x)
    plan_y = math.min(plan_y, e.position.y)
  end
  for _, e in pairs(entities) do
    world_x = math.min(world_x, e.position.x)
    world_y = math.min(world_y, e.position.y)
  end
  return math.floor(world_x - plan_x + 0.5), math.floor(world_y - plan_y + 0.5)
end

local function ghost_priority(name)
  -- A bridge rests on ramps on both sides, so they go first.
  if name == "rail-ramp" then return -1 end
  if RAIL_NAMES[name] then return 0 end
  if name == "train-stop" or name == "rail-signal" or name == "rail-chain-signal" then return 1 end
  return 2
end

-- Generates only the chunks of a rectangle (in world tiles) with a margin of one chunk.
local function generate_area(surface, x1, y1, x2, y2)
  for cx = math.floor(math.min(x1, x2) / 32) - 1, math.floor(math.max(x1, x2) / 32) + 1 do
    for cy = math.floor(math.min(y1, y2) / 32) - 1, math.floor(math.max(y1, y2) / 32) + 1 do
      if not surface.is_chunk_generated({ cx, cy }) then
        surface.request_to_generate_chunks({ cx * 32 + 16, cy * 32 + 16 }, 0)
      end
    end
  end
  surface.force_generate_chunk_requests()
end

local function import_module(surface, force)
  local inv = game.create_inventory(1)
  local stack = inv[1]
  local code = stack.import_stack(job.exportString)
  if code ~= 0 or not stack.valid_for_read then error("IMPORT_FAILED: import_stack returned " .. tostring(code)) end
  local build_pos, x1, y1, x2, y2 = placement_bounds(job, stack)
  generate_area(surface, x1, y1, x2, y2)

  local ghosts = stack.build_blueprint({
    surface = surface,
    force = force,
    position = build_pos,
    build_mode = defines.build_mode.normal,
    skip_fog_of_war = false
  })
  table.sort(ghosts, function(a, b)
    local pa, pb = ghost_priority(a.ghost_name), ghost_priority(b.ghost_name)
    if pa ~= pb then return pa < pb end
    return a.unit_number < b.unit_number
  end)
  local entities, tries = {}, {}
  for _, ghost in ipairs(ghosts) do
    if ghost.valid then
      local name, pos, number = ghost.ghost_name, ghost.position, ghost.unit_number
      local _, entity = ghost.revive({ raise_revive = false })
      if entity then
        entities[#entities + 1] = entity
      elseif name == "elevated-straight-rail" and (tries[number] or 0) < 8 then
        -- A bridge grows from the ramps to the middle: a rail without support waits for its neighbour, as with drones.
        tries[number] = (tries[number] or 0) + 1
        ghosts[#ghosts + 1] = ghost
      else
        warn("not built: " .. name .. " at " .. pos.x .. "," .. pos.y)
      end
    end
  end
  local ox, oy = world_offset(stack, entities)
  inv.destroy()

  local attached, unattached = 0, 0
  for _, entity in ipairs(entities) do
    if entity.type == "rail-signal" or entity.type == "rail-chain-signal" then
      if #entity.get_connected_rails() > 0 then attached = attached + 1 else unattached = unattached + 1 end
    end
  end
  st.import = {
    expected = job.expectedCount,
    built = #entities,
    failed = job.expectedCount - #entities,
    attachedSignals = attached,
    unattachedSignals = unattached
  }
  return entities, ox, oy
end

-- ---------------------------------------------------------------------------------------------------------------------
-- Arms

-- The end of a straight rail that faces world direction `dir`.
local function rail_end_facing(rail, dir)
  for _, side in ipairs({ defines.rail_direction.front, defines.rail_direction.back }) do
    local rail_end = rail.get_rail_end(side)
    if rail_end.location.direction == dir then return rail_end end
  end
  error("RAIL_END_NOT_FOUND")
end

-- World point at distance `distance` outward from the port, offset `right` to the right of the direction of motion.
local function arm_point(arm, distance, right)
  right = right or 0
  return {
    arm.px + arm.ox * distance - arm.dy * right,
    arm.py + arm.oy * distance + arm.dx * right
  }
end

local function build_arm_rails(arm, length)
  local far = arm_point(arm, length)
  generate_area(st.surface, arm.px, arm.py, far[1], far[2])
  arm.rails = {}
  local direction = (arm.dir == 0 or arm.dir == 8) and 0 or 4
  for index = 1, length / 2 do
    local rail = st.surface.create_entity({
      name = "straight-rail",
      position = arm_point(arm, 2 * index - 1),
      direction = direction,
      force = st.force
    })
    if not rail then error("ARM_BLOCKED: port " .. arm.id .. ", rail " .. index) end
    arm.rails[index] = rail
  end
end

-- An ordinary signal to the right of the direction of motion; the block boundary is at distance `distance` from the port.
local function build_arm_signal(arm, distance)
  for shift = 0, 6, 2 do
    local d = distance + shift
    local rail = arm.rails[arm.role == "in" and d / 2 + 1 or d / 2]
    if not rail then break end
    local slot = rail_end_facing(rail, arm.dir).out_signal_location
    local spec = { name = "rail-signal", position = slot.position, direction = slot.direction, force = st.force }
    if st.surface.can_place_entity(spec) then
      local signal = st.surface.create_entity(spec)
      if signal and #signal.get_connected_rails() > 0 then
        if shift > 0 then warn("port " .. arm.id .. ": arm signal moved " .. shift .. " tiles outwards") end
        return d
      end
      if signal then signal.destroy() end
    end
  end
  error("ARM_SIGNAL_NOT_PLACED: port " .. arm.id .. ", distance " .. distance)
end

local function create_stop(arm, distance, name)
  local stop = st.surface.create_entity({
    name = "train-stop",
    position = arm_point(arm, distance - 1, 2),
    direction = arm.dir,
    force = st.force
  })
  if not stop or not stop.connected_rail then error("ARM_STOP_NOT_PLACED: port " .. arm.id) end
  stop.backer_name = name
  st.exit_of_stop[stop.unit_number] = arm
  return stop
end

-- Coordinates of a point relative to the port: along the direction of motion and sideways from the track axis.
local function along_across(arm, p)
  local x, y = p.x - arm.px, p.y - arm.py
  return x * arm.dx + y * arm.dy, math.abs(x * arm.dy - y * arm.dx)
end

local function build_arms()
  local L, B = st.train_length, st.block_length
  st.ins, st.outs, st.arm_by_id = {}, {}, {}
  for _, port in ipairs(job.ports) do
    local v = VECTOR[port.dir16]
    local sign = port.role == "in" and -1 or 1
    local arm = {
      id = port.id, role = port.role, dir = port.dir16,
      px = port.x2 / 2 + st.ox, py = port.y2 / 2 + st.oy,
      dx = v[1], dy = v[2], ox = v[1] * sign, oy = v[2] * sign
    }
    st.arm_by_id[arm.id] = arm
    if arm.role == "in" then
      st.ins[#st.ins + 1] = arm
      -- Queue: at least four blocks and at least the braking distance, then the train spawn block.
      arm.queue_blocks = math.max(4, math.ceil(st.braking_distance / B))
      build_arm_rails(arm, arm.queue_blocks * B + SPAWN_GAP + even_ceil(L + 2))
    else
      st.outs[#st.outs + 1] = arm
      -- A train that started braking before the near stop is already entirely past the first block after the port.
      arm.near = math.ceil((B + L + 4 + st.braking_distance) / B) * B - 4
      arm.far = arm.near + B
      build_arm_rails(arm, arm.far + 8)
    end
  end
  for _, arm in ipairs(st.outs) do
    arm.stop_name = job.stopNames == "shared" and SHARED_STOP or ("FBS Exit " .. arm.id)
    arm.near_stop = create_stop(arm, arm.near, arm.stop_name)
    arm.far_stop = create_stop(arm, arm.far, arm.stop_name)
    arm.schedule = {
      current = 1,
      records = { { station = arm.stop_name, wait_conditions = { { type = "time", compare_type = "and", ticks = FOREVER } } } }
    }
    arm.held = {}
  end
  for _, arm in ipairs(st.outs) do
    for distance = B, arm.far, B do build_arm_signal(arm, distance) end
  end
  for _, arm in ipairs(st.ins) do
    arm.block_end = {}
    for j = 1, arm.queue_blocks do arm.block_end[j] = build_arm_signal(arm, j * B) end
  end
  for _, port in ipairs(job.ports) do
    local arm = st.arm_by_id[port.id]
    local inward = arm.role == "in" and arm.dir or (arm.dir + 8) % 16
    if not rail_end_facing(arm.rails[1], inward).make_copy().move_natural() then
      error("PORT_NOT_CONNECTED: no module rail ends at port " .. arm.id)
    end
  end
  for _, arm in ipairs(st.ins) do
    -- Block j lies between signal j (farther from the port) and signal j-1; spawn_rail is in the spawn block.
    arm.block_rail = {}
    for j = 1, arm.queue_blocks do arm.block_rail[j] = arm.rails[arm.block_end[j] / 2] end
    arm.spawn_rail = arm.rails[#arm.rails]
    arm.spawn_front = arm.block_end[arm.queue_blocks] + SPAWN_GAP
  end
end

-- ---------------------------------------------------------------------------------------------------------------------
-- Module blocks: where a train stands is determined by the block of the rail under its nose

local function find_class(representatives, rail, guess)
  if guess and rail.is_rail_in_same_rail_block_as(representatives[guess]) then return guess end
  for index, other in ipairs(representatives) do
    if index ~= guess and rail.is_rail_in_same_rail_block_as(other) then return index end
  end
end

local function classify_blocks(entities)
  local representatives, last = {}, nil
  st.module_rails = {}
  for _, entity in ipairs(entities) do
    if RAIL_NAMES[entity.name] then
      last = find_class(representatives, entity, last)
      if not last then
        representatives[#representatives + 1] = entity
        last = #representatives
      end
      st.module_rails[#st.module_rails + 1] = { rail = entity, block = last }
    end
  end

  -- unit_number of rails from which a train has not yet entered (entry) or has already passed the module (exit): the whole arm rail and the block at the port.
  local entry_blocks = {}
  local function port_zone(arm)
    local class = find_class(representatives, arm.rails[1])
    local zone, head = {}, {}
    for index, rail in ipairs(arm.rails) do
      zone[rail.unit_number] = true
      if arm.role == "in" and index <= arm.block_end[1] / 2 then head[rail.unit_number] = true end
    end
    for _, item in ipairs(st.module_rails) do
      if item.block == class then zone[item.rail.unit_number], head[item.rail.unit_number] = true, true end
    end
    arm.zone, arm.head = zone, head
    return class
  end
  for _, arm in ipairs(st.ins) do
    local class = port_zone(arm)
    if class then
      if entry_blocks[class] then warn("ports " .. entry_blocks[class] .. " and " .. arm.id .. " share one entry block") end
      entry_blocks[class] = arm.id
    end
  end
  st.exit_zone = {}
  for _, arm in ipairs(st.outs) do
    local class = port_zone(arm)
    if class and entry_blocks[class] then
      warn("ports " .. entry_blocks[class] .. " and " .. arm.id .. " share one block: no signal between entry and exit")
    end
    for unit in pairs(arm.zone) do st.exit_zone[unit] = true end
  end

  st.block_of_unit = {}
  for _, item in ipairs(st.module_rails) do st.block_of_unit[item.rail.unit_number] = item.block end
  st.waiting_zone = {}
  local wanted = {}
  for _, place in ipairs(job.waitingRails or {}) do
    local found = false
    for _, item in ipairs(st.module_rails) do
      local p = item.rail.position
      if 2 * (p.x - st.ox) == place.x2 and 2 * (p.y - st.oy) == place.y2 then wanted[item.block], found = true, true end
    end
    if not found then error("WAITING_RAIL_NOT_FOUND: " .. place.x2 .. "," .. place.y2) end
  end
  for _, item in ipairs(st.module_rails) do
    if wanted[item.block] then st.waiting_zone[item.rail.unit_number] = true end
  end
end

local function dump_blocks()
  local result = {}
  for _, item in ipairs(st.module_rails) do
    local p = item.rail.position
    result[#result + 1] = {
      name = item.rail.name, direction = item.rail.direction, cx = p.x - st.ox, cy = p.y - st.oy, block = item.block - 1
    }
  end
  return result
end

-- Train nose place: entry is the queue before the module, out the module has been passed, waiting an allowed waiting place,
-- inside the rest of the module.
local function place_of(rec)
  local front = rec.leads_forward
  if front == nil then front = rec.train.front_stock == rec.lead end
  local unit = (front and rec.train.front_end or rec.train.back_end).rail.unit_number
  if not rec.entered and rec.inp.zone[unit] then return "entry", unit end
  if st.exit_zone[unit] then return "out", unit end
  if st.waiting_zone[unit] then return "waiting", unit end
  return "inside", unit
end

-- ---------------------------------------------------------------------------------------------------------------------
-- Accounting

local function route_stats(from, exit, via)
  local key = from.id .. "\0" .. exit.id .. "\0" .. (via or "")
  local route = st.route_by_key[key]
  if not route then
    route = { from = from.id, to = exit.id, via = via, exit = exit, spawned = 0, departed = 0, transit = 0, max_wait = 0 }
    st.route_by_key[key] = route
    st.route_list[#st.route_list + 1] = route
  end
  return route
end

local function note_wait(rec, wait)
  if wait > rec.inp.max_head_wait then rec.inp.max_head_wait = wait end
  if wait > rec.route.max_wait then rec.route.max_wait = wait end
end

local function note_inside_stop(rec, t)
  for _, observer in ipairs(st.observers) do
    observer.inside_stopped_max = math.max(observer.inside_stopped_max, t - math.max(rec.since, observer.from))
  end
end

local function start_stop(rec, t)
  if not rec.since then rec.since, rec.open_since = t, st.open_clock end
end

local function end_stop(rec, t)
  if not rec.since then return end
  if rec.at_head and not rec.entered then
    rec.wait = rec.wait + t - rec.since
    if t > st.warmup then note_wait(rec, rec.wait) end
  end
  if rec.place == "inside" and not rec.departed then note_inside_stop(rec, t) end
  rec.since, rec.still, rec.across = nil, 0, nil
end

local function mark_departed(rec, t, when)
  rec.departed = when
  local exit = rec.out
  st.total_departed = st.total_departed + 1
  st.last_departure = t
  for _, closure in ipairs(st.reports) do
    if closure.opened and closure.arm == exit and not closure.first_departure and when >= closure.to then
      closure.first_departure = math.floor(when - closure.to)
    end
  end
  for _, closure in ipairs(st.reports) do
    if closure.left and closure.left[rec] then
      closure.left[rec] = nil
      if not next(closure.left) then closure.waiting_cleared = math.max(0, math.floor(when - closure.to)) end
    end
  end
  for _, other in ipairs(st.live) do
    if other.via_since and other.spawned < rec.spawned then st.overtakes = st.overtakes + 1 end
  end
  if rec.vanished and rec.vanished.arm ~= exit then rec.vanished.rerouted = rec.vanished.rerouted + 1 end
  if t > st.warmup then
    st.departed = st.departed + 1
    rec.inp.departed = rec.inp.departed + 1
    local route = route_stats(rec.inp, exit, rec.route.via)
    route.departed = route.departed + 1
    route.transit = route.transit + math.max(0, when - rec.entered)
    local window = math.floor((t - st.warmup - 1) / MINUTE) + 1
    if window <= MAX_WINDOWS then st.windows[window] = (st.windows[window] or 0) + 1 end
  end
end

-- How many tiles the train tail is already past the exit port; nil if the train is not yet on that exit's arm.
local function tail_beyond(exit, p)
  local along, across = along_across(exit, p)
  if along < HALF_CAR or across >= 1 then return nil end
  return along - HALF_CAR
end

local function check_departure(rec, speed, t)
  local p = rec.tail.position
  local exit, beyond = rec.out, tail_beyond(rec.out, p)
  if not beyond and job.stopNames == "shared" then
    for _, arm in ipairs(st.outs) do
      beyond = tail_beyond(arm, p)
      if beyond then
        exit = arm
        break
      end
    end
  end
  if not beyond then return end
  rec.out = exit
  mark_departed(rec, t, math.max(rec.entered, speed > 0 and t - beyond / speed or t))
end

local function drop_record(rec)
  local last = st.live[#st.live]
  st.live[rec.slot] = last
  last.slot = rec.slot
  st.live[#st.live] = nil
  st.by_id[rec.id] = nil
  if rec.inp.last == rec then rec.inp.last = nil end
end

local function destroy_stock(cars)
  st.scripting = true
  for _, car in pairs(cars) do
    if car.valid then car.destroy() end
  end
  st.scripting = false
end

local function crashed(rec, t)
  st.crashed = st.crashed + 1
  warn("train " .. rec.id .. " (" .. rec.inp.id .. " -> " .. rec.out.id .. ") lost or gained carriages at tick " .. t)
  destroy_stock(rec.cars)
  drop_record(rec)
end

local function describe(rec, t)
  local p = rec.lead.valid and rec.lead.position or { x = 0, y = 0 }
  return {
    id = rec.id, from = rec.inp.id, to = rec.out.id,
    x = p.x - st.ox, y = p.y - st.oy,
    speed = not rec.since and rec.train.valid and rec.train.speed or 0,
    state = rec.train.valid and STATE_NAME[rec.train.state] or "invalid",
    ticksStopped = rec.since and t - rec.since or 0,
    place = rec.place
  }
end

local function report_jam(kind, t)
  local trains = {}
  for _, rec in ipairs(st.live) do
    if rec.since and not rec.departed and (kind == "no-departure" or rec.place == "inside" or rec.place == "waiting") and #trains < MAX_LISTED_TRAINS then
      trains[#trains + 1] = describe(rec, t)
    end
  end
  return { tick = t, kind = kind, trains = trains }
end

-- Tick at which the train nose left the entry block: the length of rail under the train past this block is divided by the speed.
local function entry_tick(rec, speed, t)
  if speed == 0 then return t end
  local beyond = 0
  for _, rail in pairs(rec.train.get_rails()) do
    if not rec.inp.zone[rail.unit_number] then beyond = beyond + rail.rail_length end
  end
  return math.max(rec.spawned, t - math.min(SAMPLE_TICKS, beyond / speed))
end

-- Whether part of a train lies on module rails outside waiting places, that is, across a fork or a merge.
local function stands_across(rec)
  for _, rail in pairs(rec.train.get_rails()) do
    local unit = rail.unit_number
    if not (st.waiting_zone[unit] or st.exit_zone[unit] or rec.inp.zone[unit]) then return true end
  end
  return false
end

-- Trains at waiting places at the moment the exit opens.
local function count_waiting(closure)
  local blocks, count = {}, 0
  closure.left, closure.waiting_blocks = {}, 0
  for _, rec in ipairs(st.live) do
    if rec.since and not rec.departed and rec.place == "waiting" and rec.train.valid then
      local _, unit = place_of(rec)
      local block = st.block_of_unit[unit]
      count = count + 1
      closure.left[rec] = true
      if block and not blocks[block] then blocks[block], closure.waiting_blocks = true, closure.waiting_blocks + 1 end
    end
  end
  closure.waiting_trains = count
end

local function sample(t)
  local measured = t > st.warmup
  -- A clock that runs only when all exits are open.
  if st.shut == 0 then st.open_clock = st.open_clock + SAMPLE_TICKS end
  local waiting, on_waiting_rails, oldest_inside, oldest_waiting = false, false, nil, nil
  for _, arm in ipairs(st.ins) do arm.q, arm.near_entry, arm.approaching = 0, false, false end
  local index = 1
  while index <= #st.live do
    local rec = st.live[index]
    local train = rec.train
    if not (train.valid and rec.lead.valid and rec.tail.valid) then
      crashed(rec, t)
    else
      index = index + 1
      local speed = math.abs(train.speed)
      -- A train without a path keeps train.speed although it stands, so motion is determined by position, not speed.
      local p = rec.lead.position
      if p.x ~= rec.x or p.y ~= rec.y then
        rec.x, rec.y, rec.still = p.x, p.y, 0
        if speed > 0 then end_stop(rec, t) end
      else
        rec.still = rec.still + 1
      end
      if rec.since or rec.still >= 2 then speed = 0 end
      if not rec.departed then
        local place, unit = place_of(rec)
        rec.place = place
        if place == "entry" then
          local arm = rec.inp
          rec.at_head = arm.head[unit]
          if speed < QUEUE_SPEED then arm.q = arm.q + 1 end
          if rec.at_head then
            arm.near_entry, arm.approaching = true, true
          elseif -along_across(arm, p) <= arm.block_end[1] + st.braking_distance then
            arm.approaching = true
          end
        else
          rec.entered = rec.entered or entry_tick(rec, speed, t)
          check_departure(rec, speed, t)
        end
      end
      if speed == 0 then start_stop(rec, t - rec.still * SAMPLE_TICKS) end
      if rec.since and not rec.departed then
        waiting = true
        if job.waitingRails and rec.place ~= "entry" then
          if rec.across == nil then rec.across = stands_across(rec) end
          if rec.across then st.across_stopped_max = math.max(st.across_stopped_max, t - rec.since) end
        end
        if rec.place == "entry" then
          if rec.at_head then
            st.entry_stopped_max = math.max(st.entry_stopped_max, t - rec.since)
            if measured then note_wait(rec, rec.wait + t - rec.since) end
          end
        elseif rec.place == "waiting" then
          on_waiting_rails = true
          st.waiting_stopped_max = math.max(st.waiting_stopped_max, t - rec.since)
          if not oldest_waiting or rec.open_since < oldest_waiting then oldest_waiting = rec.open_since end
        elseif rec.place == "inside" then
          note_inside_stop(rec, t)
          if not oldest_inside or rec.since < oldest_inside then oldest_inside = rec.since end
        end
      end
    end
  end

  if measured then
    st.samples = st.samples + 1
    local all, all_approaching = true, true
    for _, arm in ipairs(st.ins) do
      arm.queue_sum = arm.queue_sum + arm.q
      if arm.q > arm.queue_max then arm.queue_max = arm.q end
      if not arm.near_entry then all = false end
      if not arm.approaching then all_approaching = false end
    end
    if t % 60 == 0 then
      st.saturation_samples = st.saturation_samples + 1
      if all then st.saturated = st.saturated + 1 end
      if all_approaching then st.approached = st.approached + 1 end
    end
  end

  if st.shut > 0 then
    if not st.blocked_during_closure and oldest_inside and t - oldest_inside >= STUCK_TICKS then
      st.blocked_during_closure = report_jam("module-stuck", t)
    end
  elseif not st.deadlock then
    if oldest_inside and t - math.max(oldest_inside, st.last_open) >= STUCK_TICKS then
      st.deadlock = report_jam("module-stuck", t)
    elseif oldest_waiting and st.open_clock - oldest_waiting >= WAITING_STUCK_TICKS then
      st.deadlock = report_jam("waiting-stuck", t)
    elseif waiting and t - math.max(st.last_departure, st.last_open) >= STUCK_TICKS then
      st.deadlock = report_jam((oldest_inside or on_waiting_rails) and "module-stuck" or "no-departure", t)
    end
  end
end

-- ---------------------------------------------------------------------------------------------------------------------
-- Train spawning

local function next_random(stream)
  stream.x = (stream.x * 16807) % LCG_MODULUS
  return stream.x
end

-- Product modulo 2^32: intermediate values are below 2^49, so Lua numbers do not round.
local function multiply32(a, b)
  return (a * (b % 65536) + (a * math.floor(b / 65536)) % 65536 * 65536) % 4294967296
end

-- Bit mixing (multiply, xor, shift): neighbouring seeds and numbers give independent values.
local function mix32(h)
  h = multiply32(bit32.bxor(h, bit32.rshift(h, 16)), 0x85ebca6b)
  h = multiply32(bit32.bxor(h, bit32.rshift(h, 13)), 0xc2b2ae35)
  return bit32.bxor(h, bit32.rshift(h, 16))
end

local function new_stream(salt)
  local h = mix32((job.seed + 0x9e3779b9) % 4294967296)
  h = mix32(bit32.bxor(h, multiply32(salt, 0x9e3779b9)))
  h = mix32((h + salt) % 4294967296)
  local stream = { x = h % (LCG_MODULUS - 1) + 1 }
  for _ = 1, 16 do next_random(stream) end
  return stream
end

local function pick_route(arm)
  local r = next_random(arm.route_stream) % arm.total_weight
  for _, route in ipairs(arm.routes) do
    r = r - route.weight
    if r < 0 then return route end
  end
end

-- The highest speed from which a train at the spawn point can brake within the free blocks ahead.
local function safe_speed(arm)
  local limit = 0
  for j = arm.queue_blocks, 1, -1 do
    if arm.block_rail[j].trains_in_block > 0 then
      limit = arm.block_end[j]
      break
    end
  end
  local free = arm.spawn_front - limit - 4
  if free <= 0 then return 0 end
  return math.min(st.max_speed, math.sqrt(2 * st.deceleration * free))
end

local function spawn_train(arm, speed, t)
  local route = pick_route(arm)
  local total = st.car_count
  local forward = arm.dir / 16
  local cars = {}
  st.scripting = true
  for i = 1, total do
    local is_front, is_rear = i <= job.train.front, i > job.train.front + job.train.wagons
    cars[i] = st.surface.create_entity({
      name = (is_front or is_rear) and "locomotive" or "cargo-wagon",
      position = arm_point(arm, arm.spawn_front + HALF_CAR + CAR_PITCH * (i - 1)),
      orientation = is_rear and (forward + 0.5) % 1 or forward,
      force = st.force
    })
    if cars[i] and (is_front or is_rear) then
      cars[i].get_fuel_inventory().insert({ name = job.fuel, count = job.fuelCount })
    end
  end
  st.scripting = false
  local lead, tail = cars[1], cars[total]
  if not (lead and tail) or lead.train ~= tail.train or #lead.train.carriages ~= total then
    error("TRAIN_NOT_BUILT: port " .. arm.id)
  end
  local train = lead.train
  train.schedule = route.schedule or route.exit.schedule
  local rec = {
    id = train.id, train = train, lead = lead, tail = tail, cars = cars, inp = arm, out = route.exit, route = route,
    slot = #st.live + 1, spawned = t, wait = 0, place = "entry", still = 0,
    -- With equal numbers of locomotives on both ends the game itself chooses which is the front, so we ask it every time.
    leads_forward = job.train.front ~= job.train.rear and train.front_stock == lead or nil
  }
  st.live[rec.slot] = rec
  st.by_id[rec.id] = rec
  arm.last = rec
  st.total_spawned = st.total_spawned + 1
  if t > st.warmup then
    st.spawned = st.spawned + 1
    route.spawned = route.spawned + 1
  end
  train.manual_mode = false
  if speed > 0 then train.speed = train.front_stock == lead and speed or -speed end
end

local function try_spawn(t)
  if job.supplyUntilMinute and t >= job.supplyUntilMinute * MINUTE then return end
  local count, turn = #st.ins, st.spawn_turn
  for offset = 1, count do
    if job.maxTrains and #st.live >= job.maxTrains then break end
    -- With a global train limit the queue of inputs goes round: the next is the input after the one that got a train.
    local position = (turn + offset - 1) % count + 1
    local arm = st.ins[position]
    if (not arm.interval or t >= arm.next_due) and arm.spawn_rail.trains_in_block == 0 then
      local speed, last = safe_speed(arm), arm.last
      -- A train appears moving, as if it arrived by a long line: as soon as the safe speed reaches the best one for the flow
      -- or the speed of its predecessor. Behind a standing queue it appears as soon as the zone is free.
      if not (last and last.train.valid) or speed >= math.min(st.flow_speed, last.since and 0 or math.abs(last.train.speed)) then
        spawn_train(arm, speed, t)
        st.spawn_turn = position
        if arm.interval then
          arm.served = arm.served + 1
          arm.next_due = arm.served * arm.interval + next_random(arm.arrival_stream) % math.max(1, math.floor(arm.interval))
        end
      end
    end
  end
end

-- ---------------------------------------------------------------------------------------------------------------------
-- Train removal and job events

local function remove_train(rec, t)
  if st.by_id[rec.id] ~= rec then return end
  if not (rec.train.valid and rec.tail.valid and rec.lead.valid) then return crashed(rec, t) end
  if not rec.departed then
    rec.entered = rec.entered or t
    check_departure(rec, math.abs(rec.train.speed), t)
  end
  local beyond = rec.departed and tail_beyond(rec.out, rec.tail.position)
  if not beyond or beyond < st.train_length then st.early_removals = st.early_removals + 1 end
  st.removed = st.removed + 1
  destroy_stock(rec.cars)
  drop_record(rec)
end

local function exit_of(train, rec)
  if job.stopNames ~= "shared" then return rec.out end
  local stop = train.path_end_stop or train.station
  return stop and st.exit_of_stop[stop.unit_number] or rec.out
end

local function on_state(event)
  if not st or not st.by_id then return end
  local train = event.train
  local rec = st.by_id[train.id]
  if not rec then return end
  local t = event.tick - st.t0
  local state = train.state
  local S = defines.train_state
  if event.old_state == S.wait_station then rec.via_since = nil end
  if state == S.wait_signal or PATHLESS[state] then
    if not rec.departed then rec.place = place_of(rec) end
    start_stop(rec, t)
  elseif event.old_state == S.wait_signal or PATHLESS[event.old_state] then
    end_stop(rec, t)
  end
  if state == S.no_path or state == S.destination_full then
    for _, observer in ipairs(st.observers) do
      if observer.no_path and not observer.seen[rec.id] then
        observer.seen[rec.id] = true
        observer.no_path = observer.no_path + 1
      end
    end
    if not rec.no_path then
      rec.no_path = true
      st.no_path = st.no_path + 1
    end
    if not rec.departed and not rec.lost_inside then
      local place = place_of(rec)
      if place == "inside" or place == "waiting" then
        rec.lost_inside = true
        st.path_lost_inside = st.path_lost_inside + 1
      end
    end
  elseif rec.route.via and not rec.via_done and (state == S.arrive_station or state == S.wait_station) then
    -- A stop inside the module: the train waits and then goes on to the exit.
    if state == S.wait_station then
      rec.via_done, rec.via_since = true, t
      local stop = train.station
      if stop and st.visits[stop.unit_number] then st.visits[stop.unit_number] = st.visits[stop.unit_number] + 1 end
    end
  elseif (state == S.arrive_station or state == S.wait_station) and not rec.arriving and not (rec.via_since and state == S.wait_station) then
    rec.arriving = true
    local exit = exit_of(train, rec)
    local queue = exit.closed and exit.held or st.to_remove
    queue[#queue + 1] = rec
  end
end

local function on_created(event)
  if not st or not st.by_id or st.scripting then return end
  if event.old_train_id_1 or event.old_train_id_2 then st.train_changes = st.train_changes + 1 end
end

local function on_died(event)
  if not st or not st.by_id then return end
  st.died = st.died + 1
  local entity = event.entity
  local p = entity.position
  if #st.collisions < 20 then
    st.collisions[#st.collisions + 1] = { tick = event.tick - st.t0, name = entity.name, x = p.x - st.ox, y = p.y - st.oy }
  end
end

local function stop_observing(report)
  for i, other in ipairs(st.observers) do
    if other == report then
      table.remove(st.observers, i)
      break
    end
  end
end

-- A station disappeared: only the near stop, or both. Trains heading to this exit are marked before the removal.
local function remove_stops(report)
  local arm = report.arm
  for _, rec in ipairs(st.live) do
    if not rec.departed and rec.train.valid and exit_of(rec.train, rec) == arm then rec.vanished = report end
  end
  st.observers[#st.observers + 1] = report
  -- Without both stops the exit is just as closed as with close-exit.
  if report.both then st.shut = st.shut + 1 end
  if arm.near_stop.valid then arm.near_stop.destroy() end
  if report.both and arm.far_stop.valid then arm.far_stop.destroy() end
end

local function restore_stops(report, t)
  local arm = report.arm
  if not arm.near_stop.valid then arm.near_stop = create_stop(arm, arm.near, arm.stop_name) end
  if not arm.far_stop.valid then arm.far_stop = create_stop(arm, arm.far, arm.stop_name) end
  if report.both then
    st.shut = st.shut - 1
    st.last_open = t
  end
end

local function schedule_events()
  st.agenda, st.reports, st.observers = {}, {}, {}
  local function at(tick, action)
    st.agenda[#st.agenda + 1] = { tick = math.max(1, tick), action = action, order = #st.agenda }
  end
  for _, event in ipairs(job.events or {}) do
    local arm = st.arm_by_id[event.port]
    local from, to = math.floor(event.fromMinute * MINUTE + 0.5), math.floor(event.toMinute * MINUTE + 0.5)
    if event.type == "close-exit" then
      local closure = { type = event.type, arm = arm, from = from, to = to, inside_stopped_max = 0 }
      st.reports[#st.reports + 1] = closure
      at(from - 10 * MINUTE, function(t) closure.before_tick, closure.before_count = t, st.total_departed end)
      at(from, function(t)
        closure.from_tick, closure.from_count = t, st.total_departed
        arm.closed = true
        st.shut = st.shut + 1
        st.observers[#st.observers + 1] = closure
      end)
      at(to, function(t)
        closure.to_tick, closure.to_count, closure.opened = t, st.total_departed, true
        count_waiting(closure)
        arm.closed = false
        st.shut = st.shut - 1
        stop_observing(closure)
        st.last_open = t
        for _, rec in ipairs(arm.held) do st.to_remove[#st.to_remove + 1] = rec end
        arm.held = {}
      end)
      at(to + 10 * MINUTE, function(t) closure.after_tick, closure.after_count = t, st.total_departed end)
    else
      local report = {
        type = event.type, arm = arm, from = from, to = to, both = event.both or false, inside_stopped_max = 0,
        no_path = 0, seen = {}, rerouted = 0
      }
      st.reports[#st.reports + 1] = report
      at(from, function() remove_stops(report) end)
      at(to, function(t) restore_stops(report, t) end)
      at(to + STOP_AFTERMATH_TICKS, function() stop_observing(report) end)
    end
  end
  table.sort(st.agenda, function(a, b)
    if a.tick ~= b.tick then return a.tick < b.tick end
    return a.order < b.order
  end)
  st.agenda_next = 1
end

-- ---------------------------------------------------------------------------------------------------------------------
-- Run and report

local function setup(tick)
  st = { warnings = {} }
  st.force = game.forces.player
  st.force.train_braking_force_bonus = job.brakingBonus
  game.map_settings.pollution.enabled = false
  game.map_settings.enemy_evolution.enabled = false
  game.map_settings.enemy_expansion.enabled = false
  st.surface = game.create_surface("fbs-rail-traffic")
  st.surface.generate_with_lab_tiles = true
  st.surface.always_day = true
  st.surface.peaceful_mode = true

  local loco, wagon = prototypes.entity["locomotive"], prototypes.entity["cargo-wagon"]
  local locos = job.train.front + job.train.rear
  st.car_count = locos + job.train.wagons
  st.train_length = CAR_PITCH * st.car_count - 1
  st.block_length = even_ceil(st.train_length + 2)
  -- Lower braking estimate, without friction: the sum of braking forces per train mass.
  st.deceleration = (locos * loco.braking_force + job.train.wagons * wagon.braking_force) * (1 + job.brakingBonus)
    / (locos * loco.weight + job.train.wagons * wagon.weight)
  local fuel = prototypes.item[job.fuel]
  if not fuel or fuel.fuel_value <= 0 then error("BAD_FUEL: " .. tostring(job.fuel)) end
  st.max_speed = loco.get_max_speed() * fuel.fuel_top_speed_multiplier
  if job.train.wagons > 0 then st.max_speed = math.min(st.max_speed, wagon.get_max_speed() or math.huge) end
  st.braking_distance = st.max_speed * st.max_speed / (2 * st.deceleration)
  -- Flow maximum v / (L + B + v² / 2b): a train, a block and the braking distance per train.
  st.flow_speed = math.min(st.max_speed, math.sqrt(2 * st.deceleration * (st.train_length + st.block_length)))

  st.exit_of_stop = {}
  local entities
  entities, st.ox, st.oy = import_module(st.surface, st.force)
  build_arms()
  classify_blocks(entities)
  if job.dumpBlocks then st.blocks = dump_blocks() end

  st.route_by_key, st.route_list = {}, {}
  for index, arm in ipairs(st.ins) do
    arm.routes, arm.total_weight = {}, 0
    arm.route_stream = new_stream(2 * index)
    arm.arrival_stream = new_stream(2 * index + 1)
    arm.departed, arm.queue_sum, arm.queue_max, arm.max_head_wait = 0, 0, 0, 0
    if job.supplyTrainsPerMinute then
      arm.interval = MINUTE / job.supplyTrainsPerMinute
      arm.served = 0
      arm.next_due = next_random(arm.arrival_stream) % math.max(1, math.floor(arm.interval))
    end
  end
  local via_names = {}
  for _, spec in ipairs(job.routes) do
    local arm = st.arm_by_id[spec.from]
    local route = route_stats(arm, st.arm_by_id[spec.to], spec.via and spec.via.station)
    route.weight = spec.weight
    if spec.via then
      local last = route.exit.schedule.records[1]
      route.schedule = { current = 1, records = {
        { station = spec.via.station, wait_conditions = { { type = "time", compare_type = "and", ticks = spec.via.ticks } } }, last
      } }
      via_names[spec.via.station] = true
    end
    arm.routes[#arm.routes + 1] = route
    arm.total_weight = arm.total_weight + spec.weight
  end

  st.via_stops, st.visits = {}, {}
  for _, entity in ipairs(entities) do
    if entity.name == "train-stop" and via_names[entity.backer_name] then
      st.via_stops[#st.via_stops + 1] = entity
      st.visits[entity.unit_number] = 0
    end
  end
  st.live, st.to_remove, st.windows, st.collisions = {}, {}, {}, {}
  st.warmup = math.floor(job.warmupMinutes * MINUTE + 0.5)
  st.total = st.warmup + math.floor(job.minutes * MINUTE + 0.5)
  for _, name in ipairs({
    "total_spawned", "total_departed", "spawned", "departed", "removed", "early_removals", "died", "crashed", "train_changes",
    "no_path", "path_lost_inside", "samples", "saturation_samples", "saturated", "approached", "spawn_turn", "last_departure", "last_open",
    "shut", "open_clock", "waiting_stopped_max", "entry_stopped_max", "across_stopped_max", "overtakes"
  }) do st[name] = 0 end
  schedule_events()
  st.t0 = tick
  st.by_id = {}
  log("FBS_RAIL_TRAFFIC start")
end

local function build_report(t)
  local measured = math.max(0, t - st.warmup)
  local function per_minute(count, ticks) return ticks > 0 and count * MINUTE / ticks or 0 end
  local routes, entries, windows, closures = {}, {}, {}, {}
  local spawned_by = {}
  for _, route in ipairs(st.route_list) do spawned_by[route.from] = (spawned_by[route.from] or 0) + route.spawned end
  for _, route in ipairs(st.route_list) do
    local from_total = spawned_by[route.from]
    routes[#routes + 1] = {
      from = route.from, to = route.to, via = route.via, spawned = route.spawned, departed = route.departed,
      requestedShare = (route.weight or 0) / st.arm_by_id[route.from].total_weight,
      spawnedShare = from_total > 0 and route.spawned / from_total or 0,
      tpm = per_minute(route.departed, measured),
      meanTransitTicks = route.departed > 0 and route.transit / route.departed or 0,
      maxEntryWaitTicks = route.max_wait
    }
  end
  for _, arm in ipairs(st.ins) do
    entries[#entries + 1] = {
      port = arm.id, departed = arm.departed, meanQueue = st.samples > 0 and arm.queue_sum / st.samples or 0,
      maxQueue = arm.queue_max, maxHeadWaitTicks = arm.max_head_wait
    }
  end
  for minute = 1, math.min(MAX_WINDOWS, math.ceil(measured / MINUTE)) do
    windows[minute] = { minute = minute, departed = st.windows[minute] or 0 }
  end
  for _, closure in ipairs(st.reports) do
    local report = {
      type = closure.type, port = closure.arm.id, fromTick = closure.from, toTick = closure.to,
      insideStoppedMax = closure.inside_stopped_max, firstDepartureAfterOpenTicks = closure.first_departure,
      both = closure.both, noPathTrains = closure.no_path, rerouted = closure.rerouted,
      waitingTrains = closure.waiting_trains, waitingBlocks = closure.waiting_blocks, waitingClearedTicks = closure.waiting_cleared
    }
    if closure.from_tick then
      report.tpmBefore = per_minute(closure.from_count - closure.before_count, closure.from_tick - closure.before_tick)
    end
    if closure.to_tick then
      report.tpmAfter = per_minute((closure.after_count or st.total_departed) - closure.to_count, (closure.after_tick or t) - closure.to_tick)
    end
    closures[#closures + 1] = report
  end
  local via_stops = {}
  for index, stop in ipairs(st.via_stops) do
    local p = stop.position
    via_stops[index] = { x = p.x - st.ox, y = p.y - st.oy, station = stop.backer_name, visits = st.visits[stop.unit_number] }
  end
  return {
    factorioVersion = script.active_mods.base,
    import = st.import,
    ticks = t,
    measuredTicks = measured,
    spawned = st.spawned,
    departed = st.departed,
    tpm = per_minute(st.departed, measured),
    perRoute = routes,
    perEntry = entries,
    perWindow = windows,
    saturated = st.saturation_samples > 0 and st.saturated / st.saturation_samples or 0,
    approaching = st.saturation_samples > 0 and st.approached / st.saturation_samples or 0,
    noPathTrains = st.no_path,
    pathLostInside = st.path_lost_inside,
    longestStop = { waiting = st.waiting_stopped_max, entry = st.entry_stopped_max, across = st.across_stopped_max },
    viaStops = via_stops,
    overtakes = st.overtakes,
    collisions = { destroyedStock = st.died, brokenTrains = st.crashed, trainChanges = st.train_changes, first = st.collisions },
    totals = {
      spawned = st.total_spawned, departed = st.total_departed, removed = st.removed, alive = #st.live,
      earlyRemovals = st.early_removals
    },
    stand = {
      trainLength = st.train_length, blockLength = st.block_length, maxSpeed = st.max_speed,
      deceleration = st.deceleration, brakingDistance = st.braking_distance
    },
    deadlock = st.deadlock,
    blockedDuringClosure = st.blocked_during_closure,
    events = closures,
    blocks = st.blocks,
    warnings = st.warnings
  }
end

local function write_report(file, report)
  helpers.write_file(file, helpers.table_to_json(report), false)
end

local function finish(t)
  log("FBS_RAIL_TRAFFIC finish " .. t)
  write_report(job.outputFile, build_report(t))
  script.finish_test(true)
end

local function step(event)
  if not st then return setup(event.tick) end
  if st.done then return end
  local t = event.tick - st.t0
  while st.agenda[st.agenda_next] and st.agenda[st.agenda_next].tick <= t do
    local entry = st.agenda[st.agenda_next]
    st.agenda_next = st.agenda_next + 1
    entry.action(t)
  end
  if #st.to_remove > 0 then
    local batch = st.to_remove
    st.to_remove = {}
    for _, rec in ipairs(batch) do remove_train(rec, t) end
  end
  if t % SAMPLE_TICKS == 0 then sample(t) end
  if t % SPAWN_CHECK_TICKS == 0 then try_spawn(t) end
  if t >= st.total or (job.stopOnDeadlock and st.deadlock) then
    st.done = true
    finish(t)
  elseif t > st.warmup and (t - st.warmup) % CHECKPOINT_TICKS == 0 then
    local report = build_report(t)
    report.partial = true
    write_report(job.checkpointFile, report)
  end
end

local function guarded(handler)
  return function(event)
    if st and st.failed then return end
    local ok, message = xpcall(handler, debug.traceback, event)
    if not ok then
      st = st or {}
      st.failed = true
      helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = "SCRIPT_ERROR", message = message }), false)
      script.finish_test(false)
    end
  end
end

script.on_event(defines.events.on_tick, guarded(step))
script.on_event(defines.events.on_train_changed_state, guarded(on_state))
script.on_event(defines.events.on_train_created, guarded(on_created))
script.on_event(defines.events.on_entity_died, guarded(on_died), { { filter = "rolling-stock" } })
