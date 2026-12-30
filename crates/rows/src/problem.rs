//! Row problem of the search (`RowProblem` of `packages/engine/src/rows/model.ts`) with the catalog facts the pole check
//! needs. JSON layout: `encodeRowProblem` of `packages/engine/src/rows/searchKernel.ts`.

use crate::json::Json;

/// Arms of one item on one face: index in `Problem::arms` and count.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Arms {
    pub proto: usize,
    pub count: i32,
}

#[derive(Clone, Debug)]
pub struct SolidPin {
    pub net: usize,
    /// Producer (`role === 'out'`).
    pub out: bool,
    pub rate: f64,
    pub full: f64,
    pub flows: [f64; 2],
    pub near: Arms,
    pub far: Arms,
}

/// Fluid port of a machine that is not flipped.
#[derive(Clone, Copy, Debug)]
pub struct FluidPin {
    pub net: usize,
    pub out: bool,
    pub dx: i32,
    pub bottom: bool,
}

#[derive(Clone, Debug)]
pub struct Kind {
    pub id: String,
    pub width: i32,
    pub height: i32,
    pub rotatable: bool,
    pub electric: bool,
    pub solids: Vec<SolidPin>,
    pub fluids: Vec<FluidPin>,
    /// Beacons a machine has to see (only with rows of beacons).
    pub beacons: i32,
    /// Columns free of fluid ports on a face: `[top, bottom]`, not flipped.
    faces: [i32; 2],
}

impl Kind {
    /// `fluidPinAt`: column and face of a port.
    #[inline]
    pub fn fluid_at(&self, pin: &FluidPin, flipped: bool) -> (i32, bool) {
        if flipped {
            (self.width - 1 - pin.dx, !pin.bottom)
        } else {
            (pin.dx, pin.bottom)
        }
    }

    /// Columns of a face left for arms.
    #[inline]
    pub fn free(&self, bottom: bool, flipped: bool) -> i32 {
        self.faces[usize::from(bottom != flipped)]
    }
}

#[derive(Clone, Debug)]
pub struct Unit {
    pub machines: Vec<usize>,
    pub direct: Option<Arms>,
    pub width: i32,
    pub height: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    West,
    East,
}

#[derive(Clone, Debug)]
pub struct Net {
    pub fluid: bool,
    pub from_outside: bool,
    pub to_outside: bool,
    pub side: Option<Side>,
    /// Two items on one belt, a lane for each (`partner`).
    pub paired: bool,
}

/// Inserter prototype.
#[derive(Clone, Copy, Debug)]
pub struct ArmProto {
    /// `beltItemsPerSecond`.
    pub speed: f64,
    pub electric: bool,
    /// The prototype that reaches over one tile (`prototypes.longArm`).
    pub long: bool,
}

/// Machine with a solid pin of a net: `pin` is the index in `Kind::solids`.
#[derive(Clone, Copy, Debug)]
pub struct NetPin {
    pub machine: usize,
    pub pin: usize,
    pub out: bool,
}

/// Beacons stand in rows of their own between rows of machines (`RowProblem.beaconRows`).
#[derive(Clone, Copy, Debug)]
pub struct BeaconRows {
    /// Reach of a beacon beyond its edge, tiles.
    pub reach: i32,
    /// A row of machines away from rows of beacons keeps beacons between its machines.
    pub inline: bool,
}

#[derive(Clone, Debug)]
pub struct Problem {
    pub units: Vec<Unit>,
    pub kinds: Vec<Kind>,
    /// Machine -> its kind.
    pub machines: Vec<usize>,
    /// Machine -> its unit.
    pub unit_of: Vec<usize>,
    pub nets: Vec<Net>,
    pub lane_rate: f64,
    pub beacon_width: i32,
    pub beacon_height: i32,
    pub beacon_electric: bool,
    pub beaconless: bool,
    pub beacon_rows: Option<BeaconRows>,
    pub belt_reach: i32,
    pub pipe_reach: i32,
    pub arms: Vec<ArmProto>,
    pub pole_radius: f64,
    pub pole_reach: f64,
    /// Net -> solid pins, in the order of machines and their pins (`pinsByNet`).
    pub solids: Vec<Vec<NetPin>>,
    /// Net -> fluid pins: machine and index in `Kind::fluids`.
    pub fluids: Vec<Vec<(usize, usize)>>,
    /// Nets with at least one pin.
    pub live: Vec<usize>,
    /// `machine * nets + net` -> index of the first solid pin of the net.
    first_pin: Vec<u8>,
}

fn index(value: i32, size: usize, what: &str) -> Result<usize, String> {
    usize::try_from(value)
        .ok()
        .filter(|&index| index < size)
        .ok_or_else(|| format!("{what} {value} is out of range"))
}

impl Problem {
    #[inline]
    pub fn kind(&self, machine: usize) -> &Kind {
        &self.kinds[self.machines[machine]]
    }

    /// `kind.solids.find((pin) => pin.net === net)` of a machine that has such a pin.
    #[inline]
    pub fn pin_of(&self, machine: usize, net: usize) -> &SolidPin {
        &self.kind(machine).solids[self.first_pin[machine * self.nets.len() + net] as usize]
    }

    pub fn from_json(json: &Json) -> Result<Problem, String> {
        let arms = json
            .list("arms")?
            .iter()
            .map(|arm| {
                Ok(ArmProto {
                    speed: arm.number("speed")?,
                    electric: arm.flag("electric"),
                    long: arm.flag("long"),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let read_arms = |json: &Json| -> Result<Arms, String> {
            let words = json.ints()?;
            match words[..] {
                [proto, count] => Ok(Arms {
                    proto: index(proto, arms.len(), "arm")?,
                    count,
                }),
                _ => Err("arms are [prototype, count]".into()),
            }
        };
        let nets = json
            .list("nets")?
            .iter()
            .map(|net| {
                Ok(Net {
                    fluid: net.flag("fluid"),
                    from_outside: net.flag("from"),
                    to_outside: net.flag("to"),
                    side: match net.get("side") {
                        None => None,
                        Some(Json::Text(side)) if side == "W" => Some(Side::West),
                        Some(Json::Text(side)) if side == "E" => Some(Side::East),
                        Some(other) => return Err(format!("unknown side {other:?}")),
                    },
                    paired: net.flag("paired"),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let net_index = |json: &Json| index(json.int("net")?, nets.len(), "net");
        let kinds = json
            .list("kinds")?
            .iter()
            .map(|kind| {
                let solids = kind
                    .list("solids")?
                    .iter()
                    .map(|pin| {
                        let flows = pin
                            .list("flows")?
                            .iter()
                            .map(Json::as_number)
                            .collect::<Result<Vec<_>, _>>()?;
                        let net = net_index(pin)?;
                        if flows.len() != 1 + usize::from(nets[net].paired) {
                            return Err(format!("{} flows of a pin of net {net}", flows.len()));
                        }
                        Ok(SolidPin {
                            net,
                            out: pin.flag("out"),
                            rate: pin.number("rate")?,
                            full: pin.number("full")?,
                            flows: [flows[0], flows.get(1).copied().unwrap_or(0.0)],
                            near: read_arms(pin.field("near")?)?,
                            far: read_arms(pin.field("far")?)?,
                        })
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                let fluids = kind
                    .list("fluids")?
                    .iter()
                    .map(|pin| {
                        Ok(FluidPin {
                            net: net_index(pin)?,
                            out: pin.flag("out"),
                            dx: pin.int("dx")?,
                            bottom: pin.flag("bottom"),
                        })
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                let (width, height) = (kind.int("width")?, kind.int("height")?);
                if !(1..=16).contains(&width) || !(1..=16).contains(&height) {
                    return Err(format!("machine of {width}x{height} tiles"));
                }
                let ports =
                    |bottom: bool| fluids.iter().filter(|pin| pin.bottom == bottom).count() as i32;
                Ok(Kind {
                    id: match kind.field("id")? {
                        Json::Text(id) => id.clone(),
                        other => return Err(format!("kind id {other:?}")),
                    },
                    width,
                    height,
                    rotatable: kind.flag("rotatable"),
                    beacons: kind.get("beacons").map_or(Ok(0), Json::as_int)?,
                    electric: kind.flag("electric"),
                    faces: [width - ports(false), width - ports(true)],
                    solids,
                    fluids,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let machines = json
            .field("machines")?
            .ints()?
            .into_iter()
            .map(|kind| index(kind, kinds.len(), "kind"))
            .collect::<Result<Vec<_>, _>>()?;
        let units = json
            .list("units")?
            .iter()
            .map(|unit| {
                Ok(Unit {
                    machines: unit
                        .field("machines")?
                        .ints()?
                        .into_iter()
                        .map(|machine| index(machine, machines.len(), "machine"))
                        .collect::<Result<_, _>>()?,
                    direct: unit.get("direct").map(read_arms).transpose()?,
                    width: unit.int("width")?,
                    height: unit.int("height")?,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut unit_of = vec![usize::MAX; machines.len()];
        for (id, unit) in units.iter().enumerate() {
            for &machine in &unit.machines {
                unit_of[machine] = id;
            }
        }
        if units.is_empty() || unit_of.contains(&usize::MAX) {
            return Err("every machine must stand in a unit".into());
        }
        let mut solids = vec![Vec::new(); nets.len()];
        let mut fluids = vec![Vec::new(); nets.len()];
        let mut first_pin = vec![u8::MAX; machines.len() * nets.len()];
        for (machine, &kind) in machines.iter().enumerate() {
            for (pin, solid) in kinds[kind].solids.iter().enumerate() {
                solids[solid.net].push(NetPin {
                    machine,
                    // Two pins of one net and role on a machine read the first one, like `find` does.
                    pin: kinds[kind]
                        .solids
                        .iter()
                        .position(|other| other.net == solid.net && other.out == solid.out)
                        .unwrap_or(pin),
                    out: solid.out,
                });
                let first = &mut first_pin[machine * nets.len() + solid.net];
                *first = (*first).min(pin as u8);
            }
            for (at, fluid) in kinds[kind].fluids.iter().enumerate() {
                fluids[fluid.net].push((machine, at));
            }
        }
        let live = (0..nets.len())
            .filter(|&net| !solids[net].is_empty() || !fluids[net].is_empty())
            .collect();
        let beacon = json.field("beacon")?;
        let beacon_rows = json
            .get("beaconRows")
            .map(|rows| -> Result<_, String> {
                Ok(BeaconRows {
                    reach: rows.int("reach")?,
                    inline: rows.flag("inline"),
                })
            })
            .transpose()?;
        let beacon_width = beacon.int("width")?;
        if beacon_width < 1 {
            return Err(format!("beacon of {beacon_width} columns"));
        }
        let reach = json.field("reach")?;
        let pole = json.field("pole")?;
        Ok(Problem {
            units,
            kinds,
            machines,
            unit_of,
            nets,
            lane_rate: json.number("laneRate")?,
            beacon_width,
            beacon_height: beacon.int("height")?,
            beacon_electric: beacon.flag("electric"),
            beaconless: json.flag("beaconless"),
            beacon_rows,
            belt_reach: reach.int("belt")?,
            pipe_reach: reach.int("pipe")?,
            arms,
            pole_radius: pole.number("radius")?,
            pole_reach: pole.number("reach")?,
            solids,
            fluids,
            live,
            first_pin,
        })
    }
}
