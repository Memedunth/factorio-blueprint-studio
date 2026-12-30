-- Where a pump must stand to reach a standing fluid wagon, and how fast it moves fluid. Every rig is a straight
-- track, one wagon and its pumps, described for an eastbound track (`x` along it, `y` across) and turned by
-- `turns` quarters clockwise. An infinity pipe behind each pump is an endless source or sink of a fixed level.
local job = require("job")

local CARDINAL = { [0] = defines.direction.north, defines.direction.east, defines.direction.south, defines.direction.west }
local SPACING = 32
local rigs = {}

local function turn(x, y, turns)
  for _ = 1, turns do x, y = -y, x end
  return x, y
end

local function setup()
  local surface = game.create_surface("fluid-wagon")
  surface.generate_with_lab_tiles = true
  local columns = math.ceil(math.sqrt(#job.rigs))
  local half = columns * SPACING / 2
  surface.request_to_generate_chunks({ half, half }, math.ceil(half / 32) + 2)
  surface.force_generate_chunk_requests()
  surface.create_global_electric_network()
  local source = surface.create_entity({ name = "electric-energy-interface", position = { -20, -20 }, force = "player" })
  source.electric_buffer_size = 1e12
  source.power_production = 1e12
  source.energy = 1e12

  for index, spec in ipairs(job.rigs) do
    local ox = ((index - 1) % columns) * SPACING + 1
    local oy = math.floor((index - 1) / columns) * SPACING + 1
    local function place(name, x, y, options)
      local dx, dy = turn(x, y, spec.turns)
      options = options or {}
      options.name, options.position, options.force = name, { ox + dx, oy + dy }, "player"
      return assert(surface.create_entity(options), name .. " in rig " .. index)
    end
    for x = -8, 8, 2 do
      place("straight-rail", x, 0, { direction = CARDINAL[(1 + spec.turns) % 2] })
    end
    local wagon = place("fluid-wagon", spec.shift, 0, { orientation = (0.25 + spec.turns / 4) % 1 })
    local rig = { spec = spec, wagon = wagon, pumps = {}, curve = {} }
    local wx, wy = turn(spec.shift, 0, spec.turns)
    rig.poseError = math.max(math.abs(wagon.position.x - ox - wx), math.abs(wagon.position.y - oy - wy))
    if spec.mode == "unload" then wagon.set_fluid(1, { name = "water", amount = job.capacity }) end
    for i, p in ipairs(spec.pumps) do
      local pump = place("pump", p.x, p.y, { direction = CARDINAL[(p.dir + spec.turns) % 4] })
      -- The fluid leaves at the front: the source is behind a loading pump, the sink is in front of an unloading one.
      local back = spec.mode == "load" and 1.5 or -1.5
      local bx, by = turn(0, back, p.dir)
      local pipe = place("infinity-pipe", p.x + bx, p.y + by)
      pipe.set_infinity_pipe_filter({ name = "water", percentage = spec.level, mode = "exactly" })
      rig.pumps[i] = pump
    end
    rigs[index] = rig
  end
end

local function amount(wagon)
  local fluid = wagon.get_fluid(1)
  return fluid and fluid.amount or 0
end

local tick = 0
local function step()
  if tick == 0 then setup() end
  tick = tick + 1
  for _, rig in ipairs(rigs) do
    local now = amount(rig.wagon)
    if not rig.started and now ~= (rig.spec.mode == "load" and 0 or job.capacity) then rig.started = tick end
    if not rig.finished and now == (rig.spec.mode == "load" and job.capacity or 0) then rig.finished = tick end
    if rig.spec.curve and tick % job.curveStep == 0 then rig.curve[#rig.curve + 1] = now end
  end
  if tick < job.ticks then return end
  local result = { factorioVersion = script.active_mods.base, rigs = {},
    prototype = {
      wagonCapacity = prototypes.entity["fluid-wagon"].fluid_capacity,
      pumpingSpeed = prototypes.entity["pump"].get_pumping_speed(),
      valveMaxDistance = prototypes.entity["pump"].fluid_wagon_tank_valve_max_distance,
      tankCapacity = prototypes.entity["storage-tank"].fluid_capacity,
      connectorSpeed = prototypes.entity["pump"].fluid_wagon_connector_speed
    } }
  for index, rig in ipairs(rigs) do
    local targets = {}
    for i, pump in ipairs(rig.pumps) do
      local list = rig.spec.mode == "load" and pump.pump_output_rail_targets or pump.pump_input_rail_targets
      targets[i] = #list
    end
    result.rigs[index] = { poseError = rig.poseError, targets = targets, started = rig.started,
      finished = rig.finished, curve = rig.curve }
  end
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.on_event(defines.events.on_tick, nil)
  script.finish_test(true)
end

script.on_event(defines.events.on_tick, function()
  local ok, message = xpcall(step, debug.traceback)
  if ok then return end
  script.on_event(defines.events.on_tick, nil)
  helpers.write_file(job.outputFile, helpers.table_to_json({ fatal = message }), false)
  script.finish_test(false)
end)
