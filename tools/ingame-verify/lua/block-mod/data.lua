-- Space Age block stand (`src/blocks.ts`): what the Space Age game lacks for the unchanged `control.lua` to work.

-- The output sink is a steel chest, and the game places it only at gravity from 0.1, so not on a platform. A block that has
-- such a chest of its own is filtered out by the stand through the catalog (`findForbiddenEntities`).
data.raw.container["steel-chest"].surface_conditions = nil

-- The engine's `research` pseudo-recipe takes one of each of the six base game packs; Space Age has no such technology.
local packs = {
  "automation-science-pack", "logistic-science-pack", "military-science-pack",
  "chemical-science-pack", "production-science-pack", "utility-science-pack"
}
local ingredients = {}
for index, name in ipairs(packs) do ingredients[index] = { name, 1 } end
data:extend { {
  type = "technology", name = "fbs-six-packs", icon = data.raw.technology["atomic-bomb"].icon, icon_size = 256,
  unit = { count = 5000, time = 45, ingredients = ingredients }
} }
