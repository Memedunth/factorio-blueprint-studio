-- An isolated hot body in a square of belts. First verify the same belts freeze
-- with the body cold. No neighbouring source or pipe can mask a missing corner.
local stand = require("stand")
local job = require("job")
local tick, samples = 0, {}
local result = { planet = "aquilo", probe = "transport-belt", zones = {} }

local function setup()
  local s = game.create_surface("heat-probe")
  game.planets.aquilo.associate_surface(s)
  assert(s.planet.prototype.entities_require_heating)
  s.generate_with_lab_tiles = true
  s.request_to_generate_chunks({0,0}, 2)
  s.force_generate_chunk_requests()
  for i, name in ipairs({"heat-pipe", "heating-tower"}) do
    local x = (i-1)*20
    local body = assert(s.create_entity{name=name, position={x+0.5,0.5}, force="player"})
    local sample = {body=body, cells={}}
    samples[name] = sample
    local r = math.floor(body.prototype.tile_width/2)
    assert(body.prototype.tile_height == 2*r+1)
    for dy=-r-3,r+3 do
      for dx=-r-3,r+3 do
        if math.max(math.abs(dx),math.abs(dy)) > r then
          local belt = assert(s.create_entity{name=result.probe, position={x+dx+0.5,dy+0.5}, force="player"})
          table.insert(sample.cells, {belt=belt, dx=dx, dy=dy})
        end
      end
    end
  end
end

stand.run(job.outputFile, function()
  tick = tick+1
  if tick == 1 then setup() end
  if tick == job.phase then
    for _, sample in pairs(samples) do
      for _, cell in ipairs(sample.cells) do assert(cell.belt.frozen, "cold control did not freeze") end
      sample.body.temperature = 500
    end
  elseif tick == 2*job.phase then
    for name, sample in pairs(samples) do
      assert(sample.body.temperature > 30)
      local zone = {width=sample.body.prototype.tile_width, coldFrozen=#sample.cells, thawed={}}
      for _, cell in ipairs(sample.cells) do
        if not cell.belt.frozen then table.insert(zone.thawed, {cell.dx,cell.dy}) end
      end
      assert(#zone.thawed > 0 and #zone.thawed < zone.coldFrozen)
      result.zones[name] = zone
    end
    stand.finish(job.outputFile, result)
  end
end)
