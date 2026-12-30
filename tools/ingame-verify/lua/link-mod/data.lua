-- The game's linked belt (linked-belt) carries only 15 items/s, so it would slow down red and blue ports.
-- The stand takes its copy with the speed of the fastest belt; the rest of the behaviour is standard.
local belt = table.deepcopy(data.raw["linked-belt"]["linked-belt"])
belt.name = "fbs-link-belt"
belt.minable = nil
belt.fast_replaceable_group = nil
for _, prototype in pairs(data.raw["transport-belt"]) do belt.speed = math.max(belt.speed, prototype.speed) end
data:extend { belt }
