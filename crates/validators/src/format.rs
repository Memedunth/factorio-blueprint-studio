//! Shared flat binary/array representation (`FBSV` v3) between TypeScript and Rust.
//!
//! v2 adds two entity flags and, after the block ports, the composition of a composed factory (blocks, all their
//! ports and the belt flows between them) that `BeltRoutingRule` and `WarmupTimeRule` read.
//!
//! v3 adds, after the composition, what `ThroughputValidationRule` reads besides that: the beacon count and the fluid
//! inputs of every plan node, interned IDs of the input ports, the catalog's fluid segment limit, the fluid entities
//! (pipes, underground pipes, tanks and pumps with their rotated fluid boxes) and the active fluid ports of machines.
//!
//! All strings (item IDs, recipe IDs, port IDs) are interned to dense integer IDs on the TypeScript side so
//! Rust never holds literal prototype/recipe names or calls back into JavaScript.

pub const MAGIC: u32 = 0x5653_4246; // 'FBSV'
pub const VERSION: u32 = 3;
pub const HEADER_INTS: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(i32)]
pub enum CardinalDir {
    N = 0,
    E = 1,
    S = 2,
    W = 3,
}

impl CardinalDir {
    pub fn from_i32(v: i32) -> Result<Self, String> {
        match v {
            0 => Ok(Self::N),
            1 => Ok(Self::E),
            2 => Ok(Self::S),
            3 => Ok(Self::W),
            _ => Err(format!("invalid CardinalDir: {v}")),
        }
    }

    pub fn step(self) -> (i32, i32) {
        match self {
            Self::N => (0, -1),
            Self::E => (1, 0),
            Self::S => (0, 1),
            Self::W => (-1, 0),
        }
    }

    pub fn opposite(self) -> Self {
        match self {
            Self::N => Self::S,
            Self::E => Self::W,
            Self::S => Self::N,
            Self::W => Self::E,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum PortSide {
    Top = 0,
    Right = 1,
    Bottom = 2,
    Left = 3,
}

impl PortSide {
    pub fn from_i32(v: i32) -> Result<Self, String> {
        match v {
            0 => Ok(Self::Top),
            1 => Ok(Self::Right),
            2 => Ok(Self::Bottom),
            3 => Ok(Self::Left),
            _ => Err(format!("invalid PortSide: {v}")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum EntityRole {
    Other = 0,
    Belt = 1,
    UndergroundInput = 2,
    UndergroundOutput = 3,
    Splitter = 4,
    Inserter = 5,
}

impl EntityRole {
    pub fn from_i32(v: i32) -> Result<Self, String> {
        match v {
            0 => Ok(Self::Other),
            1 => Ok(Self::Belt),
            2 => Ok(Self::UndergroundInput),
            3 => Ok(Self::UndergroundOutput),
            4 => Ok(Self::Splitter),
            5 => Ok(Self::Inserter),
            _ => Err(format!("invalid EntityRole: {v}")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum IssueCode {
    LaneUnmodeledSideload = 0,
    LaneCycle = 1,
    LaneMix = 2,
    LaneOverload = 3,
    LaneBusyDrop = 4,
    LaneWrongOutputResource = 5,
    LaneOutputShortfall = 6,
    LaneStarvation = 7,
    SteadyStateUnconverged = 8,
    SteadyStateShortfall = 9,
    UndergroundBeltPair = 10,
    BeltFlowMix = 11,
    CompactBeltPort = 12,
    CompactBeltDisconnected = 13,
    ThroughputCompactBelts = 14,
    WarmupSlow = 15,
    ThroughputBeaconCoverage = 16,
    ThroughputProduction = 17,
    ThroughputBeltPort = 18,
    InserterDropEmpty = 19,
    ThroughputInserter = 20,
    ThroughputLocalSupply = 21,
    ThroughputBelt = 22,
    ThroughputPipeSegment = 23,
    ThroughputPump = 24,
    BeltPortDirection = 25,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum Severity {
    Info = 0,
    Warning = 1,
    Error = 2,
}

pub const FLAG_HAS_CRAFTING_SPEED: i32 = 1 << 0;
pub const FLAG_IS_FURNACE: i32 = 1 << 1;
pub const FLAG_IS_LAB: i32 = 1 << 2;
pub const FLAG_RETAINS: i32 = 1 << 3;
pub const FLAG_HAS_MODULE_SLOTS: i32 = 1 << 4;
pub const FLAG_RETAINS_PRODUCTS: i32 = 1 << 5;
pub const FLAG_UNDERGROUND: i32 = 1 << 6;
/// An overflow recycler: whatever an arm feeds it is destroyed.
pub const FLAG_VOIDS_SURPLUS: i32 = 1 << 7;

#[derive(Clone, Debug)]
pub struct RecipeIngredient {
    pub item_id: usize,
    pub is_fluid: bool,
    pub amount: f64,
}

#[derive(Clone, Debug)]
pub struct RecipeResult {
    pub item_id: usize,
    pub is_fluid: bool,
    pub amount: f64,
    pub ignored_by_productivity: f64,
}

#[derive(Clone, Debug)]
pub struct RecipeInput {
    pub allow_productivity: bool,
    pub craft_time_sec: f64,
    pub ingredients: Vec<RecipeIngredient>,
    pub results: Vec<RecipeResult>,
}

impl RecipeInput {
    /// Solid items the recipe both takes and makes (Kovarex, eggs, crushed chunks), distinct, in ingredient order: a
    /// machine of it returns them to itself (catalyst loops, `returnedItems` of `beltRoutingRule.ts`).
    pub fn returned_items(&self) -> Vec<usize> {
        let mut own = Vec::new();
        for ing in &self.ingredients {
            if !ing.is_fluid
                && !own.contains(&ing.item_id)
                && self
                    .results
                    .iter()
                    .any(|r| !r.is_fluid && r.item_id == ing.item_id)
            {
                own.push(ing.item_id);
            }
        }
        own
    }
}

#[derive(Clone, Debug)]
pub struct EntityInput {
    pub id: i32,
    pub tx: i32,
    pub ty: i32,
    pub dir: CardinalDir,
    pub width: i32,
    pub height: i32,
    pub role: EntityRole,
    pub proto_key: i32,
    pub aux0: i32,
    pub aux1: i32,
    pub aux2: i32,
    pub recipe_id: i32,
    pub flags: i32,
    pub belt_capacity: f64,
    pub belt_ips: f64,
    pub direct_ips: f64,
    pub base_crafting_speed: f64,
    pub own_speed_bonus: f64,
    pub own_prod_bonus: f64,
    pub fuel_per_sec: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct WireInput {
    pub a: i32,
    pub ca: i32,
    pub b: i32,
    pub cb: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct CircuitBeltInput {
    pub entity_id: i32,
    pub signal_id: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct CircuitCombinatorInput {
    pub entity_id: i32,
    pub signal_id: i32,
    pub value: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct BeaconInput {
    pub left: i32,
    pub right: i32,
    pub top: i32,
    pub bottom: i32,
    pub distribution_effectivity: f64,
    pub diminishing_exponent: f64,
    pub transmitted_speed: f64,
}

#[derive(Clone, Debug)]
pub struct PlanRate {
    pub item_id: usize,
    pub rate_per_sec: f64,
}

#[derive(Clone, Debug)]
pub struct PlanNodeInput {
    pub recipe_id: usize,
    pub inputs: Vec<PlanRate>,
    pub outputs: Vec<PlanRate>,
    /// v3: `beaconCount` of the node, `-1` where the plan sets none.
    pub beacon_count: i32,
    /// v3: `isFluid` of each input.
    pub input_is_fluid: Vec<bool>,
}

#[derive(Clone, Debug)]
pub struct DomainInput {
    pub first_entity_id: i32,
    pub entity_count: i32,
    pub furnace_recipe_id: i32,
    pub lab_recipe_id: i32,
    pub production: Vec<PlanNodeInput>,
}

#[derive(Clone, Copy, Debug)]
pub struct PortInput {
    pub is_fluid: bool,
    pub has_offset: bool,
    pub side: PortSide,
    pub offset_tile: i32,
    pub item_id: usize,
    pub port_id_key: i32,
    pub rate_per_sec: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct BlockPortInput {
    pub domain: usize,
    pub tx: i32,
    pub ty: i32,
    pub item_id: usize,
    pub rate_per_sec: f64,
}

/// A block of a composed factory: its place, size and interned ID.
#[derive(Clone, Copy, Debug)]
pub struct BlockInput {
    pub tx: i32,
    pub ty: i32,
    pub width: i32,
    pub height: i32,
    pub id_key: i32,
}

/// Any port of a block, in global tiles.
#[derive(Clone, Copy, Debug)]
pub struct BlockPortFull {
    pub domain: usize,
    pub tx: i32,
    pub ty: i32,
    pub side: CardinalDir,
    pub is_input: bool,
    pub is_fluid: bool,
    pub item_id: usize,
    pub port_key: i32,
    pub rate_per_sec: f64,
}

/// One end of a belt flow between blocks.
#[derive(Clone, Copy, Debug)]
pub struct FlowEnd {
    pub tx: i32,
    pub ty: i32,
    pub port_key: i32,
    pub item_id: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct BeltFlowInput {
    pub source: FlowEnd,
    pub target: FlowEnd,
    pub rate: f64,
}

/// What a fluid entity of `grid/fluidNetwork.ts` is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum FluidKind {
    Pipe = 0,
    UndergroundPipe = 1,
    Tank = 2,
    Pump = 3,
}

impl FluidKind {
    pub fn from_i32(v: i32) -> Result<Self, String> {
        match v {
            0 => Ok(Self::Pipe),
            1 => Ok(Self::UndergroundPipe),
            2 => Ok(Self::Tank),
            3 => Ok(Self::Pump),
            _ => Err(format!("invalid FluidKind: {v}")),
        }
    }
}

/// A rotated fluid box of a tank or a pump: the tile from the entity's top left, the side it opens to and the node it
/// belongs to (`1` for the output side of a pump).
#[derive(Clone, Copy, Debug)]
pub struct FluidContact {
    pub dx: i32,
    pub dy: i32,
    pub side: CardinalDir,
    pub node: usize,
}

/// A pipe, underground pipe, storage tank or pump. Pipes open to every side and underground pipes to their direction,
/// so only tanks and pumps carry contacts; only pumps carry `spans`, the box of each of their two nodes (`dx, dy,
/// width, height` from the entity's top left) that `validateFluidCapacity` measures.
#[derive(Clone, Debug)]
pub struct FluidEntityInput {
    pub entity: usize,
    pub kind: FluidKind,
    pub range: i32,
    pub capacity: Option<f64>,
    pub contacts: Vec<FluidContact>,
    pub spans: Vec<[i32; 4]>,
}

#[derive(Clone, Copy, Debug)]
pub struct MachineFluidPort {
    pub dx: i32,
    pub dy: i32,
    pub side: CardinalDir,
    pub item_id: usize,
    pub is_output: bool,
}

/// The active fluid ports of a machine with a recipe (`getActiveFluidPorts`).
#[derive(Clone, Debug)]
pub struct MachineFluidInput {
    pub entity: usize,
    pub ports: Vec<MachineFluidPort>,
}

#[derive(Clone, Debug)]
pub struct BlueprintInput {
    pub width: i32,
    pub height: i32,
    pub is_compact: bool,
    pub has_plan: bool,
    pub num_items: usize,
    pub num_recipes: usize,
    pub item_locale_rank: Vec<i32>,
    pub recipe_locale_rank: Vec<i32>,
    pub recipe_pipe_locale_rank: Vec<i32>,
    pub domain_locale_rank: Vec<i32>,
    pub recipes: Vec<RecipeInput>,
    pub entities: Vec<EntityInput>,
    pub wires: Vec<WireInput>,
    pub circuit_belts: Vec<CircuitBeltInput>,
    pub circuit_ariths: Vec<CircuitCombinatorInput>,
    pub circuit_deciders: Vec<CircuitCombinatorInput>,
    pub beacons: Vec<BeaconInput>,
    pub domains: Vec<DomainInput>,
    pub inputs: Vec<PortInput>,
    pub outputs: Vec<PortInput>,
    pub block_ports: Vec<BlockPortInput>,
    pub blocks: Vec<BlockInput>,
    pub all_block_ports: Vec<BlockPortFull>,
    pub belt_flows: Vec<BeltFlowInput>,
    /// v3: `fluidSegmentLimit` of the catalog, `0` where it has none.
    pub fluid_segment_limit: f64,
    /// v3: interned IDs of the input ports (the output ports carry theirs), in the table of the output port IDs.
    pub input_port_keys: Vec<i32>,
    pub fluid_entities: Vec<FluidEntityInput>,
    pub machine_fluid_ports: Vec<MachineFluidInput>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ValidatorOutput {
    pub ints: Vec<i32>,
    pub floats: Vec<f64>,
}

struct Cursor<'a, T> {
    slice: &'a [T],
    at: usize,
}

impl<'a, T: Copy> Cursor<'a, T> {
    fn new(slice: &'a [T]) -> Self {
        Self { slice, at: 0 }
    }

    fn next(&mut self, what: &str) -> Result<T, String> {
        if self.at >= self.slice.len() {
            return Err(format!("unexpected end of {what} at {}", self.at));
        }
        let v = self.slice[self.at];
        self.at += 1;
        Ok(v)
    }

    fn remaining(&self) -> usize {
        self.slice.len() - self.at
    }
}

fn non_neg(v: i32, what: &str) -> Result<usize, String> {
    if v < 0 {
        Err(format!("negative count for {what}: {v}"))
    } else {
        Ok(v as usize)
    }
}

impl BlueprintInput {
    pub fn parse(ints: &[i32], floats: &[f64]) -> Result<Self, String> {
        if ints.len() < HEADER_INTS {
            return Err(format!(
                "input ints shorter than header ({} < {HEADER_INTS})",
                ints.len()
            ));
        }
        let mut ic = Cursor::new(ints);
        let mut fc = Cursor::new(floats);

        let width = ic.next("ints")?;
        let height = ic.next("ints")?;
        let is_compact = ic.next("ints")? != 0;
        let has_plan = ic.next("ints")? != 0;
        let num_items = non_neg(ic.next("ints")?, "num_items")?;
        let num_recipes = non_neg(ic.next("ints")?, "num_recipes")?;
        let num_entities = non_neg(ic.next("ints")?, "num_entities")?;
        let num_wires = non_neg(ic.next("ints")?, "num_wires")?;
        let num_circuit_belts = non_neg(ic.next("ints")?, "num_circuit_belts")?;
        let num_circuit_ariths = non_neg(ic.next("ints")?, "num_circuit_ariths")?;
        let num_circuit_deciders = non_neg(ic.next("ints")?, "num_circuit_deciders")?;
        let num_beacons = non_neg(ic.next("ints")?, "num_beacons")?;
        let num_domains = non_neg(ic.next("ints")?, "num_domains")?;
        let num_inputs = non_neg(ic.next("ints")?, "num_inputs")?;
        let num_outputs = non_neg(ic.next("ints")?, "num_outputs")?;
        let num_block_ports = non_neg(ic.next("ints")?, "num_block_ports")?;

        let mut item_locale_rank = Vec::with_capacity(num_items);
        for _ in 0..num_items {
            item_locale_rank.push(ic.next("item_locale_rank")?);
        }
        let mut recipe_locale_rank = Vec::with_capacity(num_recipes);
        for _ in 0..num_recipes {
            recipe_locale_rank.push(ic.next("recipe_locale_rank")?);
        }
        let mut recipe_pipe_locale_rank = Vec::with_capacity(num_recipes);
        for _ in 0..num_recipes {
            recipe_pipe_locale_rank.push(ic.next("recipe_pipe_locale_rank")?);
        }
        let mut domain_locale_rank = Vec::with_capacity(num_domains);
        for _ in 0..num_domains {
            domain_locale_rank.push(ic.next("domain_locale_rank")?);
        }

        let mut recipes = Vec::with_capacity(num_recipes);
        for _ in 0..num_recipes {
            let allow_productivity = ic.next("recipe.allow_productivity")? != 0;
            let num_ing = non_neg(ic.next("recipe.num_ing")?, "num_ing")?;
            let num_res = non_neg(ic.next("recipe.num_res")?, "num_res")?;
            let craft_time_sec = fc.next("recipe.craft_time_sec")?;
            let mut ingredients = Vec::with_capacity(num_ing);
            for _ in 0..num_ing {
                let item_id = non_neg(ic.next("ing.item_id")?, "item_id")?;
                let is_fluid = ic.next("ing.is_fluid")? != 0;
                let amount = fc.next("ing.amount")?;
                if item_id >= num_items {
                    return Err(format!("ingredient item_id {item_id} >= {num_items}"));
                }
                ingredients.push(RecipeIngredient {
                    item_id,
                    is_fluid,
                    amount,
                });
            }
            let mut results = Vec::with_capacity(num_res);
            for _ in 0..num_res {
                let item_id = non_neg(ic.next("res.item_id")?, "item_id")?;
                let is_fluid = ic.next("res.is_fluid")? != 0;
                let amount = fc.next("res.amount")?;
                let ignored_by_productivity = fc.next("res.ignored")?;
                if item_id >= num_items {
                    return Err(format!("result item_id {item_id} >= {num_items}"));
                }
                results.push(RecipeResult {
                    item_id,
                    is_fluid,
                    amount,
                    ignored_by_productivity,
                });
            }
            recipes.push(RecipeInput {
                allow_productivity,
                craft_time_sec,
                ingredients,
                results,
            });
        }

        let mut entities = Vec::with_capacity(num_entities);
        for _ in 0..num_entities {
            let id = ic.next("entity.id")?;
            let tx = ic.next("entity.tx")?;
            let ty = ic.next("entity.ty")?;
            let dir = CardinalDir::from_i32(ic.next("entity.dir")?)?;
            let ew = ic.next("entity.width")?;
            let eh = ic.next("entity.height")?;
            let role = EntityRole::from_i32(ic.next("entity.role")?)?;
            let proto_key = ic.next("entity.proto_key")?;
            let aux0 = ic.next("entity.aux0")?;
            let aux1 = ic.next("entity.aux1")?;
            let aux2 = ic.next("entity.aux2")?;
            let recipe_id = ic.next("entity.recipe_id")?;
            let flags = ic.next("entity.flags")?;
            if recipe_id >= num_recipes as i32 {
                return Err(format!("entity recipe_id {recipe_id} >= {num_recipes}"));
            }
            let belt_capacity = fc.next("entity.belt_capacity")?;
            let belt_ips = fc.next("entity.belt_ips")?;
            let direct_ips = fc.next("entity.direct_ips")?;
            let base_crafting_speed = fc.next("entity.base_crafting_speed")?;
            let own_speed_bonus = fc.next("entity.own_speed_bonus")?;
            let own_prod_bonus = fc.next("entity.own_prod_bonus")?;
            let fuel_per_sec = fc.next("entity.fuel_per_sec")?;
            entities.push(EntityInput {
                id,
                tx,
                ty,
                dir,
                width: ew,
                height: eh,
                role,
                proto_key,
                aux0,
                aux1,
                aux2,
                recipe_id,
                flags,
                belt_capacity,
                belt_ips,
                direct_ips,
                base_crafting_speed,
                own_speed_bonus,
                own_prod_bonus,
                fuel_per_sec,
            });
        }

        let mut wires = Vec::with_capacity(num_wires);
        for _ in 0..num_wires {
            wires.push(WireInput {
                a: ic.next("wire.a")?,
                ca: ic.next("wire.ca")?,
                b: ic.next("wire.b")?,
                cb: ic.next("wire.cb")?,
            });
        }
        let mut circuit_belts = Vec::with_capacity(num_circuit_belts);
        for _ in 0..num_circuit_belts {
            circuit_belts.push(CircuitBeltInput {
                entity_id: ic.next("cb.id")?,
                signal_id: ic.next("cb.sig")?,
            });
        }
        let mut circuit_ariths = Vec::with_capacity(num_circuit_ariths);
        for _ in 0..num_circuit_ariths {
            circuit_ariths.push(CircuitCombinatorInput {
                entity_id: ic.next("ca.id")?,
                signal_id: ic.next("ca.sig")?,
                value: fc.next("ca.cost")?,
            });
        }
        let mut circuit_deciders = Vec::with_capacity(num_circuit_deciders);
        for _ in 0..num_circuit_deciders {
            circuit_deciders.push(CircuitCombinatorInput {
                entity_id: ic.next("cd.id")?,
                signal_id: ic.next("cd.sig")?,
                value: fc.next("cd.add")?,
            });
        }

        let mut beacons = Vec::with_capacity(num_beacons);
        for _ in 0..num_beacons {
            beacons.push(BeaconInput {
                left: ic.next("beacon.left")?,
                right: ic.next("beacon.right")?,
                top: ic.next("beacon.top")?,
                bottom: ic.next("beacon.bottom")?,
                distribution_effectivity: fc.next("beacon.eff")?,
                diminishing_exponent: fc.next("beacon.exp")?,
                transmitted_speed: fc.next("beacon.speed")?,
            });
        }

        let mut domains = Vec::with_capacity(num_domains);
        for _ in 0..num_domains {
            let first_entity_id = ic.next("domain.first_entity_id")?;
            let entity_count = ic.next("domain.entity_count")?;
            let furnace_recipe_id = ic.next("domain.furnace_recipe_id")?;
            let lab_recipe_id = ic.next("domain.lab_recipe_id")?;
            let num_plan_nodes = non_neg(ic.next("domain.num_plan_nodes")?, "num_plan_nodes")?;
            let mut production = Vec::with_capacity(num_plan_nodes);
            for _ in 0..num_plan_nodes {
                let recipe_id = non_neg(ic.next("plan.recipe_id")?, "plan.recipe_id")?;
                if recipe_id >= num_recipes {
                    return Err(format!("plan recipe_id {recipe_id} >= {num_recipes}"));
                }
                let n_in = non_neg(ic.next("plan.n_in")?, "n_in")?;
                let n_out = non_neg(ic.next("plan.n_out")?, "n_out")?;
                let mut p_in = Vec::with_capacity(n_in);
                for _ in 0..n_in {
                    let item_id = non_neg(ic.next("plan_in.item")?, "item_id")?;
                    if item_id >= num_items {
                        return Err(format!("plan input item_id {item_id} >= {num_items}"));
                    }
                    p_in.push(PlanRate {
                        item_id,
                        rate_per_sec: fc.next("plan_in.rate")?,
                    });
                }
                let mut p_out = Vec::with_capacity(n_out);
                for _ in 0..n_out {
                    let item_id = non_neg(ic.next("plan_out.item")?, "item_id")?;
                    if item_id >= num_items {
                        return Err(format!("plan output item_id {item_id} >= {num_items}"));
                    }
                    p_out.push(PlanRate {
                        item_id,
                        rate_per_sec: fc.next("plan_out.rate")?,
                    });
                }
                production.push(PlanNodeInput {
                    recipe_id,
                    inputs: p_in,
                    outputs: p_out,
                    beacon_count: -1,
                    input_is_fluid: Vec::new(),
                });
            }
            domains.push(DomainInput {
                first_entity_id,
                entity_count,
                furnace_recipe_id,
                lab_recipe_id,
                production,
            });
        }

        let mut inputs = Vec::with_capacity(num_inputs);
        for _ in 0..num_inputs {
            let is_fluid = ic.next("in.is_fluid")? != 0;
            let has_offset = ic.next("in.has_offset")? != 0;
            let side = PortSide::from_i32(ic.next("in.side")?)?;
            let offset_tile = ic.next("in.offset_tile")?;
            let item_id = non_neg(ic.next("in.item_id")?, "item_id")?;
            if item_id >= num_items {
                return Err(format!("input port item_id {item_id} >= {num_items}"));
            }
            inputs.push(PortInput {
                is_fluid,
                has_offset,
                side,
                offset_tile,
                item_id,
                port_id_key: 0,
                rate_per_sec: fc.next("in.rate")?,
            });
        }

        let mut outputs = Vec::with_capacity(num_outputs);
        for _ in 0..num_outputs {
            let is_fluid = ic.next("out.is_fluid")? != 0;
            let has_offset = ic.next("out.has_offset")? != 0;
            let side = PortSide::from_i32(ic.next("out.side")?)?;
            let offset_tile = ic.next("out.offset_tile")?;
            let item_id = non_neg(ic.next("out.item_id")?, "item_id")?;
            let port_id_key = ic.next("out.port_id_key")?;
            if item_id >= num_items {
                return Err(format!("output port item_id {item_id} >= {num_items}"));
            }
            outputs.push(PortInput {
                is_fluid,
                has_offset,
                side,
                offset_tile,
                item_id,
                port_id_key,
                rate_per_sec: fc.next("out.rate")?,
            });
        }

        let mut block_ports = Vec::with_capacity(num_block_ports);
        for _ in 0..num_block_ports {
            let domain = non_neg(ic.next("bp.domain")?, "domain")?;
            let tx = ic.next("bp.tx")?;
            let ty = ic.next("bp.ty")?;
            let item_id = non_neg(ic.next("bp.item_id")?, "item_id")?;
            if domain >= num_domains {
                return Err(format!("block port domain {domain} >= {num_domains}"));
            }
            if item_id >= num_items {
                return Err(format!("block port item_id {item_id} >= {num_items}"));
            }
            block_ports.push(BlockPortInput {
                domain,
                tx,
                ty,
                item_id,
                rate_per_sec: fc.next("bp.rate")?,
            });
        }

        let num_blocks = non_neg(ic.next("composition.blocks")?, "num_blocks")?;
        let num_all_ports = non_neg(ic.next("composition.ports")?, "num_all_ports")?;
        let num_flows = non_neg(ic.next("composition.flows")?, "num_flows")?;
        let mut blocks = Vec::with_capacity(num_blocks);
        for _ in 0..num_blocks {
            blocks.push(BlockInput {
                tx: ic.next("block.tx")?,
                ty: ic.next("block.ty")?,
                width: ic.next("block.width")?,
                height: ic.next("block.height")?,
                id_key: ic.next("block.id")?,
            });
        }
        let item = |v: i32, what: &str| -> Result<usize, String> {
            let id = non_neg(v, what)?;
            if id >= num_items {
                return Err(format!("{what} {id} >= {num_items}"));
            }
            Ok(id)
        };
        let mut all_block_ports = Vec::with_capacity(num_all_ports);
        for _ in 0..num_all_ports {
            let domain = non_neg(ic.next("port.domain")?, "port.domain")?;
            if domain >= num_blocks {
                return Err(format!("port domain {domain} >= {num_blocks}"));
            }
            let tx = ic.next("port.tx")?;
            let ty = ic.next("port.ty")?;
            let side = CardinalDir::from_i32(ic.next("port.side")?)?;
            let is_input = ic.next("port.direction")? == 0;
            let is_fluid = ic.next("port.kind")? != 0;
            let item_id = item(ic.next("port.item")?, "port item_id")?;
            let port_key = ic.next("port.key")?;
            all_block_ports.push(BlockPortFull {
                domain,
                tx,
                ty,
                side,
                is_input,
                is_fluid,
                item_id,
                port_key,
                rate_per_sec: fc.next("port.rate")?,
            });
        }
        let mut belt_flows = Vec::with_capacity(num_flows);
        for _ in 0..num_flows {
            let mut end = |what: &str| -> Result<FlowEnd, String> {
                Ok(FlowEnd {
                    tx: ic.next(what)?,
                    ty: ic.next(what)?,
                    port_key: ic.next(what)?,
                    item_id: item(ic.next(what)?, "flow item_id")?,
                })
            };
            let source = end("flow.source")?;
            let target = end("flow.target")?;
            belt_flows.push(BeltFlowInput {
                source,
                target,
                rate: fc.next("flow.rate")?,
            });
        }

        // v3: what `ThroughputValidationRule` reads besides the sections above.
        let fluid_segment_limit = fc.next("fluid_segment_limit")?;
        for domain in &mut domains {
            for node in &mut domain.production {
                node.beacon_count = ic.next("plan.beacon_count")?;
                node.input_is_fluid = (0..node.inputs.len())
                    .map(|_| ic.next("plan.input_is_fluid").map(|v| v != 0))
                    .collect::<Result<_, _>>()?;
            }
        }
        let input_port_keys = (0..inputs.len())
            .map(|_| ic.next("in.port_id_key"))
            .collect::<Result<Vec<_>, _>>()?;
        let entity = |v: i32, what: &str| -> Result<usize, String> {
            let idx = non_neg(v, what)?;
            if idx >= num_entities {
                return Err(format!("{what} {idx} >= {num_entities}"));
            }
            Ok(idx)
        };
        let num_fluid = non_neg(ic.next("fluid.count")?, "num_fluid_entities")?;
        let mut fluid_entities = Vec::with_capacity(num_fluid);
        for _ in 0..num_fluid {
            let idx = entity(ic.next("fluid.entity")?, "fluid entity")?;
            let kind = FluidKind::from_i32(ic.next("fluid.kind")?)?;
            let range = ic.next("fluid.range")?;
            let has_capacity = ic.next("fluid.has_capacity")? != 0;
            let capacity = fc.next("fluid.capacity")?;
            let num_contacts = non_neg(ic.next("fluid.contacts")?, "fluid contacts")?;
            let mut contacts = Vec::with_capacity(num_contacts);
            for _ in 0..num_contacts {
                contacts.push(FluidContact {
                    dx: ic.next("contact.dx")?,
                    dy: ic.next("contact.dy")?,
                    side: CardinalDir::from_i32(ic.next("contact.side")?)?,
                    node: non_neg(ic.next("contact.node")?, "contact node")?,
                });
            }
            let num_spans = if kind == FluidKind::Pump { 2 } else { 0 };
            let mut spans = Vec::with_capacity(num_spans);
            for _ in 0..num_spans {
                spans.push([
                    ic.next("span.dx")?,
                    ic.next("span.dy")?,
                    ic.next("span.width")?,
                    ic.next("span.height")?,
                ]);
            }
            fluid_entities.push(FluidEntityInput {
                entity: idx,
                kind,
                range,
                capacity: has_capacity.then_some(capacity),
                contacts,
                spans,
            });
        }
        let num_machines = non_neg(ic.next("machine_fluid.count")?, "num_machine_fluid")?;
        let mut machine_fluid_ports = Vec::with_capacity(num_machines);
        for _ in 0..num_machines {
            let idx = entity(ic.next("machine_fluid.entity")?, "fluid machine")?;
            let num_ports = non_neg(ic.next("machine_fluid.ports")?, "machine fluid ports")?;
            let mut ports = Vec::with_capacity(num_ports);
            for _ in 0..num_ports {
                ports.push(MachineFluidPort {
                    dx: ic.next("fluid_port.dx")?,
                    dy: ic.next("fluid_port.dy")?,
                    side: CardinalDir::from_i32(ic.next("fluid_port.side")?)?,
                    item_id: item(ic.next("fluid_port.item")?, "fluid port item_id")?,
                    is_output: ic.next("fluid_port.role")? != 0,
                });
            }
            machine_fluid_ports.push(MachineFluidInput { entity: idx, ports });
        }

        if ic.remaining() != 0 || fc.remaining() != 0 {
            return Err(format!(
                "trailing input data: {} ints, {} floats",
                ic.remaining(),
                fc.remaining()
            ));
        }

        Ok(Self {
            width,
            height,
            is_compact,
            has_plan,
            num_items,
            num_recipes,
            item_locale_rank,
            recipe_locale_rank,
            recipe_pipe_locale_rank,
            domain_locale_rank,
            recipes,
            entities,
            wires,
            circuit_belts,
            circuit_ariths,
            circuit_deciders,
            beacons,
            domains,
            inputs,
            outputs,
            block_ports,
            blocks,
            all_block_ports,
            belt_flows,
            fluid_segment_limit,
            input_port_keys,
            fluid_entities,
            machine_fluid_ports,
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ComparisonStats {
    pub max_exact_float_diff: f64,
    pub max_fixed3_diff: f64,
    pub max_fixed4_diff: f64,
}

impl Default for ComparisonStats {
    fn default() -> Self {
        Self {
            max_exact_float_diff: 0.0,
            max_fixed3_diff: 0.0,
            max_fixed4_diff: 0.0,
        }
    }
}

impl ComparisonStats {
    pub fn merge(&mut self, other: Self) {
        self.max_exact_float_diff = self.max_exact_float_diff.max(other.max_exact_float_diff);
        self.max_fixed3_diff = self.max_fixed3_diff.max(other.max_fixed3_diff);
        self.max_fixed4_diff = self.max_fixed4_diff.max(other.max_fixed4_diff);
    }
}

fn check_fixed(actual: f64, parsed_from_ts: f64, decimals: i32) -> (bool, f64) {
    let diff = (actual - parsed_from_ts).abs();
    let step = 10_f64.powi(-decimals);
    // Allow 0.5 ULP of the decimal representation plus 1e-6 for IEEE rounding boundary differences.
    let ok = diff <= 0.5 * step + 1e-6;
    (ok, diff)
}

pub fn compare_lane_flow(
    expected: &ValidatorOutput,
    actual: &ValidatorOutput,
) -> Result<ComparisonStats, String> {
    if expected.ints != actual.ints {
        return Err(format!(
            "lane_flow ints mismatch:\n  expected: {:?}\n  actual:   {:?}",
            expected.ints, actual.ints
        ));
    }
    if expected.floats.len() != actual.floats.len() {
        return Err(format!(
            "lane_flow floats length mismatch: expected {}, actual {}",
            expected.floats.len(),
            actual.floats.len()
        ));
    }
    let issue_count = *expected.ints.first().unwrap_or(&0) as usize;
    let mut stats = ComparisonStats::default();
    let issue_floats = issue_count * 4;
    for i in 0..issue_count {
        let base = i * 4;
        for j in 0..4 {
            let exp_v = expected.floats[base + j];
            let act_v = actual.floats[base + j];
            let (ok, diff) = check_fixed(act_v, exp_v, 3);
            stats.max_fixed3_diff = stats.max_fixed3_diff.max(diff);
            if !ok {
                return Err(format!(
                    "lane_flow issue #{i} float[{j}] mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
                ));
            }
        }
    }
    for j in issue_floats..expected.floats.len() {
        let exp_v = expected.floats[j];
        let act_v = actual.floats[j];
        let diff = (act_v - exp_v).abs();
        stats.max_exact_float_diff = stats.max_exact_float_diff.max(diff);
        if diff > 1e-9 {
            return Err(format!(
                "lane_flow exact float[{j}] mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
            ));
        }
    }
    Ok(stats)
}

pub fn compare_steady_state(
    expected: &ValidatorOutput,
    actual: &ValidatorOutput,
) -> Result<ComparisonStats, String> {
    if expected.ints != actual.ints {
        return Err(format!(
            "steady_state ints mismatch:\n  expected: {:?}\n  actual:   {:?}",
            expected.ints, actual.ints
        ));
    }
    if expected.floats.len() != actual.floats.len() {
        return Err(format!(
            "steady_state floats length mismatch: expected {}, actual {}",
            expected.floats.len(),
            actual.floats.len()
        ));
    }
    let issue_count = *expected.ints.first().unwrap_or(&0) as usize;
    let mut stats = ComparisonStats::default();
    let mut int_at = 4usize;
    let mut float_at = 0usize;
    for i in 0..issue_count {
        if int_at + 8 > expected.ints.len() {
            return Err(format!("truncated steady_state issue #{i} ints"));
        }
        let code = expected.ints[int_at];
        let kind = expected.ints[int_at + 5];
        let extra = expected.ints[int_at + 7] as usize;
        int_at += 8 + extra * 2;
        if float_at + 2 > expected.floats.len() {
            return Err(format!("truncated steady_state issue #{i} floats"));
        }
        if code == IssueCode::SteadyStateUnconverged as i32 && kind == 2 {
            // lastDelta formatted with .toFixed(4)
            let exp_v = expected.floats[float_at];
            let act_v = actual.floats[float_at];
            let (ok, diff) = check_fixed(act_v, exp_v, 4);
            stats.max_fixed4_diff = stats.max_fixed4_diff.max(diff);
            if !ok {
                return Err(format!(
                    "steady_state unconverged delta mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
                ));
            }
            float_at += 2;
        } else if code == IssueCode::SteadyStateUnconverged as i32 && kind == 3 {
            float_at += 2;
            for k in 0..extra {
                for j in 0..2 {
                    let exp_v = expected.floats[float_at];
                    let act_v = actual.floats[float_at];
                    let (ok, diff) = check_fixed(act_v, exp_v, 3);
                    stats.max_fixed3_diff = stats.max_fixed3_diff.max(diff);
                    if !ok {
                        return Err(format!(
                            "steady_state unconverged shortfall #{k}[{j}] mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
                        ));
                    }
                    float_at += 1;
                }
            }
        } else {
            for j in 0..2 {
                let exp_v = expected.floats[float_at + j];
                let act_v = actual.floats[float_at + j];
                let (ok, diff) = check_fixed(act_v, exp_v, 3);
                stats.max_fixed3_diff = stats.max_fixed3_diff.max(diff);
                if !ok {
                    return Err(format!(
                        "steady_state issue #{i} float[{j}] mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
                    ));
                }
            }
            float_at += 2;
        }
    }
    Ok(stats)
}

/// Belt routing: ints exactly; the corridor throughput and its plan (`THROUGHPUT_COMPACT_BELTS`) within half a digit
/// of `.toFixed(3)`, as the recording parses them from the message; every other float exactly.
pub fn compare_belt_routing(
    expected: &ValidatorOutput,
    actual: &ValidatorOutput,
) -> Result<ComparisonStats, String> {
    if expected.ints != actual.ints {
        return Err(format!(
            "belt_routing ints mismatch:\n  expected: {:?}\n  actual:   {:?}",
            expected.ints, actual.ints
        ));
    }
    if expected.floats.len() != actual.floats.len() {
        return Err(format!(
            "belt_routing floats length mismatch: expected {}, actual {}",
            expected.floats.len(),
            actual.floats.len()
        ));
    }
    let mut stats = ComparisonStats::default();
    let count = *expected.ints.first().unwrap_or(&0) as usize;
    for i in 0..count {
        let code = expected.ints[1 + i * crate::belt_routing::ISSUE_INTS];
        for j in 0..2 {
            let (exp_v, act_v) = (expected.floats[2 * i + j], actual.floats[2 * i + j]);
            if code == IssueCode::ThroughputCompactBelts as i32 {
                let (ok, diff) = check_fixed(act_v, exp_v, 3);
                stats.max_fixed3_diff = stats.max_fixed3_diff.max(diff);
                if !ok {
                    return Err(format!(
                        "belt_routing issue #{i} float[{j}] mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
                    ));
                }
            } else if exp_v != act_v {
                return Err(format!(
                    "belt_routing issue #{i} float[{j}] mismatch: expected {exp_v}, actual {act_v}"
                ));
            }
        }
    }
    Ok(stats)
}

/// Warmup: ints exactly and the floats of each issue (`excess, share, capacity, seconds`, recorded exactly from
/// `warmupFindings`) within 1e-9.
pub fn compare_warmup(
    expected: &ValidatorOutput,
    actual: &ValidatorOutput,
) -> Result<ComparisonStats, String> {
    if expected.ints != actual.ints {
        return Err(format!(
            "warmup ints mismatch:\n  expected: {:?}\n  actual:   {:?}",
            expected.ints, actual.ints
        ));
    }
    if expected.floats.len() != actual.floats.len() {
        return Err(format!(
            "warmup floats length mismatch: expected {}, actual {}",
            expected.floats.len(),
            actual.floats.len()
        ));
    }
    let mut stats = ComparisonStats::default();
    for (j, (exp_v, act_v)) in expected.floats.iter().zip(&actual.floats).enumerate() {
        let diff = (act_v - exp_v).abs();
        stats.max_exact_float_diff = stats.max_exact_float_diff.max(diff);
        if diff > 1e-9 {
            return Err(format!(
                "warmup float[{j}] mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
            ));
        }
    }
    Ok(stats)
}

/// Throughput: ints exactly; the floats each message prints with `.toFixed(3)` (production, inserter and local supply
/// rates, a belt's load and a pump's shortfall) within half a digit, and the ones printed whole (a belt's limit, a
/// segment limit, a pump's capacity) exactly, as the recording parses them from the message.
pub fn compare_throughput(
    expected: &ValidatorOutput,
    actual: &ValidatorOutput,
) -> Result<ComparisonStats, String> {
    if expected.ints != actual.ints {
        return Err(format!(
            "throughput ints mismatch:\n  expected: {:?}\n  actual:   {:?}",
            expected.ints, actual.ints
        ));
    }
    if expected.floats.len() != actual.floats.len() {
        return Err(format!(
            "throughput floats length mismatch: expected {}, actual {}",
            expected.floats.len(),
            actual.floats.len()
        ));
    }
    let mut stats = ComparisonStats::default();
    let count = *expected.ints.first().unwrap_or(&0) as usize;
    for i in 0..count {
        let code = expected.ints[1 + i * crate::throughput::ISSUE_INTS];
        let fixed: [bool; 2] = match code {
            c if c == IssueCode::ThroughputProduction as i32
                || c == IssueCode::ThroughputInserter as i32
                || c == IssueCode::ThroughputLocalSupply as i32 =>
            {
                [true, true]
            }
            c if c == IssueCode::ThroughputBelt as i32 => [true, false],
            c if c == IssueCode::ThroughputPump as i32 => [false, true],
            _ => [false, false],
        };
        for (j, &is_fixed) in fixed.iter().enumerate() {
            let (exp_v, act_v) = (expected.floats[2 * i + j], actual.floats[2 * i + j]);
            if exp_v.is_nan() && act_v.is_nan() {
                continue;
            }
            if is_fixed {
                let (ok, diff) = check_fixed(act_v, exp_v, 3);
                stats.max_fixed3_diff = stats.max_fixed3_diff.max(diff);
                if !ok {
                    return Err(format!(
                        "throughput issue #{i} float[{j}] mismatch: expected {exp_v}, actual {act_v} (diff {diff})"
                    ));
                }
            } else if exp_v != act_v {
                return Err(format!(
                    "throughput issue #{i} float[{j}] mismatch: expected {exp_v}, actual {act_v}"
                ));
            }
        }
    }
    Ok(stats)
}
