-- Drives one locomotive + wagons train slowly along every track of the job and records, every tick,
-- the centre and orientation of every carriage together with the rails the game finds under that centre.
-- The train is in manual mode and its speed is set each tick, so neither fuel nor a schedule is needed.
local job = require("job")

local RAIL_TYPES = { "straight-rail", "half-diagonal-rail", "curved-rail-a", "curved-rail-b" }
local runs = {}

local function setup()
  for index, track in ipairs(job.tracks) do
    local surface = game.create_surface("stock-on-curves-" .. index)
    surface.generate_with_lab_tiles = true
    surface.request_to_generate_chunks({ 64, 64 }, 5)
    surface.force_generate_chunk_requests()
    local rail_index = {}
    for i, rail in ipairs(track.rails) do
      local entity = surface.create_entity({ name = rail.name, direction = rail.direction, position = { rail.x, rail.y }, force = "player" })
      if not entity or entity.position.x ~= rail.x or entity.position.y ~= rail.y then
        error("rail " .. i .. " of track " .. track.id .. " was not placed")
      end
      rail_index[entity.unit_number] = i - 1
    end
    local train
    for i, stock in ipairs(track.stock) do
      local entity = surface.create_entity({
        name = stock.name, position = { stock.x, stock.y }, orientation = track.orientation, force = "player"
      })
      if not entity then error("carriage " .. i .. " of track " .. track.id .. " was not placed") end
      train = entity.train
    end
    if #train.carriages ~= #track.stock then error("carriages of track " .. track.id .. " did not couple") end
    train.manual_mode = true
    runs[index] = {
      id = track.id, surface = surface, train = train, ticks = track.ticks, railIndex = rail_index, samples = {}
    }
  end
end

local function record(run)
  for _, carriage in ipairs(run.train.carriages) do
    local under = {}
    for _, rail in ipairs(run.surface.find_entities_filtered({ position = carriage.position, type = RAIL_TYPES })) do
      under[#under + 1] = run.railIndex[rail.unit_number]
    end
    table.sort(under)
    run.samples[#run.samples + 1] = {
      stock = carriage.name, x = carriage.position.x, y = carriage.position.y,
      orientation = carriage.orientation, rails = under
    }
  end
end

local function finish(ok, fatal)
  script.on_event(defines.events.on_tick, nil)
  local tracks = {}
  for index, run in ipairs(runs) do tracks[index] = { id = run.id, samples = run.samples } end
  local result = { factorioVersion = script.active_mods.base, tracks = tracks, fatal = fatal }
  helpers.write_file(job.outputFile, helpers.table_to_json(result), false)
  script.finish_test(ok)
end

local elapsed = 0
local function step()
  if elapsed == 0 then setup() end
  local busy = false
  for _, run in ipairs(runs) do
    if elapsed < run.ticks then
      busy = true
      if elapsed > 0 and run.train.speed == 0 then error("train on track " .. run.id .. " stopped at tick " .. elapsed) end
      record(run)
      run.train.speed = job.speed
    elseif run.train.speed ~= 0 then
      run.train.speed = 0
    end
  end
  elapsed = elapsed + 1
  return busy
end

script.on_event(defines.events.on_tick, function()
  local ok, result = xpcall(step, debug.traceback)
  if not ok then finish(false, result) elseif not result then finish(true) end
end)
