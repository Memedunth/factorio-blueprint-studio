-- Space Age stand: Fulgora lightning strikes buildings without lightning rods and in an hour of measurement breaks the belts
-- of a blueprint that has no rods. Lightning does not affect production, so the stand turns it off on all planets.
-- Surface properties (pressure, gravity, magnetic field) that surface conditions depend on do not change.
for _, planet in pairs(data.raw.planet) do planet.lightning_properties = nil end
