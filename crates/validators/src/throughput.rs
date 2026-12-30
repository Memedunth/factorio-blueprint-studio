//! Port of `ThroughputValidationRule` (`throughputValidationRule.ts`) with its fluid capacity check
//! (`fluidCapacity.ts` on the network of `grid/fluidNetwork.ts`).
//!
//! Every `Map` and `Set` of the TypeScript rule whose iteration order matters is a vector in insertion order here,
//! maps keyed by entity ID are arrays indexed by an ID slot, and every sum runs in the same order, so issues come out
//! in the same order with the same values.

use std::collections::{HashMap, HashSet};

use crate::belt_routing::{
    assign_slots, ports_by_domain, spec_side, view, Ent, Kind, Net, Port, Ug, View,
};
use crate::capacity::Capacity;
use crate::format::{
    BlueprintInput, CardinalDir, EntityRole, FluidKind, IssueCode, PlanNodeInput, PlanRate,
    PortSide, ValidatorOutput, FLAG_HAS_MODULE_SLOTS, FLAG_RETAINS, FLAG_VOIDS_SURPLUS,
};
use crate::machines::{
    beacon_transmission, domains_entities, productive_amount, resolve_machine_recipe, BeaconIndex,
};
use crate::network::lane_from_side;

/// `epsilon` of `throughputValidationRule.ts` and the tolerance of `fluidCapacity.ts`.
const EPSILON: f64 = 1e-7;
/// `mixedInserterEfficiency` of `grid/inserterGeometry.ts`.
const MIXED_INSERTER_EFFICIENCY: f64 = 0.9;
/// The lane of a flow that may take either lane.
const ANY_LANE: usize = 2;

/// Ints of one issue: `code, entity, tx, ty, a0, a1, a2`; two floats follow per issue.
pub const ISSUE_INTS: usize = 7;

struct Issue {
    code: IssueCode,
    entity: i32,
    tx: i32,
    ty: i32,
    aux: [i32; 3],
    floats: [f64; 2],
}

impl Issue {
    fn at(code: IssueCode, e: &Ent, aux: [i32; 3], floats: [f64; 2]) -> Self {
        Self {
            code,
            entity: e.id,
            tx: e.tx,
            ty: e.ty,
            aux,
            floats,
        }
    }

    fn whole(code: IssueCode, aux: [i32; 3], floats: [f64; 2]) -> Self {
        Self {
            code,
            entity: -1,
            tx: 0,
            ty: 0,
            aux,
            floats,
        }
    }
}

/// A `Map<string, number>` of rates in insertion order; unlike `machines::Rates`, zero rates are kept.
#[derive(Clone, Default)]
struct OrderedRates(Vec<(usize, f64)>);

impl OrderedRates {
    fn get(&self, item: usize) -> Option<f64> {
        self.0
            .iter()
            .find(|(id, _)| *id == item)
            .map(|&(_, rate)| rate)
    }

    fn has(&self, item: usize) -> bool {
        self.0.iter().any(|(id, _)| *id == item)
    }

    /// `sumRate`: `rates.set(id, (rates.get(id) ?? 0) + amount)`.
    fn add(&mut self, item: usize, amount: f64) {
        match self.0.iter_mut().find(|(id, _)| *id == item) {
            Some((_, rate)) => *rate += amount,
            None => self.0.push((item, 0.0 + amount)),
        }
    }

    fn keys(&self) -> impl Iterator<Item = usize> + '_ {
        self.0.iter().map(|&(id, _)| id)
    }

    fn scaled(&self, scale: f64) -> Self {
        Self(
            self.0
                .iter()
                .map(|&(id, rate)| (id, rate * scale))
                .collect(),
        )
    }
}

/// A fluid flow at a segment: `(segment, is_source, rate)`.
type SegmentFlow = (usize, bool, f64);

/// `Math.min`: NaN if either is NaN.
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// `Math.max`: NaN if either is NaN.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// Distinct items in insertion order: a `Set<string>` of the TypeScript rule.
fn add_item(set: &mut Vec<usize>, item: usize) {
    if !set.contains(&item) {
        set.push(item);
    }
}

/// A port of the validated domain (`PortSpec`).
struct DomainPort {
    port: Port,
    rate: f64,
    /// Interned ID: the block port table of a composed factory, the port ID table otherwise.
    key: i32,
}

/// The plan of a domain as `new Map(production.map((node) => [node.recipeId, node]))`: the last node of a recipe,
/// iterated in the order the recipes first appear.
struct Plans<'a> {
    nodes: &'a [PlanNodeInput],
    last: Vec<Option<usize>>,
    order: Vec<usize>,
}

impl<'a> Plans<'a> {
    fn new(nodes: &'a [PlanNodeInput], num_recipes: usize) -> Self {
        let mut last = vec![None; num_recipes];
        let mut order = Vec::new();
        for (index, node) in nodes.iter().enumerate() {
            if last[node.recipe_id].is_none() {
                order.push(node.recipe_id);
            }
            last[node.recipe_id] = Some(index);
        }
        Self { nodes, last, order }
    }

    fn get(&self, recipe: usize) -> Option<&'a PlanNodeInput> {
        self.last[recipe].map(|index| &self.nodes[index])
    }

    /// `(role === 'input' ? plan?.inputs : plan?.outputs)?.find(...)?.ratePerSec`.
    fn planned(&self, recipe: usize, output: bool, item: usize) -> Option<f64> {
        let node = self.get(recipe)?;
        planned(if output { &node.outputs } else { &node.inputs }, item)
    }
}

fn planned(flows: &[PlanRate], item: usize) -> Option<f64> {
    flows
        .iter()
        .find(|flow| flow.item_id == item)
        .map(|flow| flow.rate_per_sec)
}

struct Transfer {
    items: Vec<usize>,
    capacity: f64,
}

struct Machine {
    /// Index in the domain's entities.
    ent: usize,
    terminal: bool,
    recipe: usize,
    input: OrderedRates,
    output: OrderedRates,
    arms_in: Vec<Transfer>,
    arms_out: Vec<Transfer>,
}

impl Machine {
    fn rates(&self, output: bool) -> &OrderedRates {
        if output {
            &self.output
        } else {
            &self.input
        }
    }
}

/// `input` and `output` rates of each recipe over all its machines.
#[derive(Default, Clone)]
struct Totals {
    input: OrderedRates,
    output: OrderedRates,
}

fn total_rate(totals: &[Option<Totals>], recipe: usize, output: bool, item: usize) -> f64 {
    totals[recipe]
        .as_ref()
        .and_then(|t| if output { &t.output } else { &t.input }.get(item))
        .unwrap_or(0.0)
}

/// An arm and the belts from it, along a local route or to an output port.
struct Route {
    arm: usize,
    capacity: f64,
    path: Vec<usize>,
}

/// `Map<Machine, OutputRoute[]>` in insertion order.
#[derive(Default)]
struct RouteMap {
    entries: Vec<(usize, Vec<Route>)>,
    /// Place of each machine in `entries`.
    at: HashMap<usize, usize>,
}

impl RouteMap {
    fn push(&mut self, machine: usize, route: Route) {
        let next = self.entries.len();
        match self.at.entry(machine).or_insert(next) {
            at if *at < next => self.entries[*at].1.push(route),
            _ => self.entries.push((machine, vec![route])),
        }
    }

    fn get(&self, machine: usize) -> Option<&Vec<Route>> {
        self.at.get(&machine).map(|&at| &self.entries[at].1)
    }
}

/// A link of the local supply network of one item, between ID slots.
#[derive(Clone, Copy)]
struct LocalLink {
    from: usize,
    to: usize,
    capacity: f64,
}

/// `Map<string, LocalLink>` keyed by `${from}:${to}:${key}`; the key is an arm's slot or `BELT_KEY`.
#[derive(Default)]
struct LinkMap {
    links: Vec<LocalLink>,
    index: HashMap<(usize, usize, i64), usize>,
}

const BELT_KEY: i64 = -1;

impl LinkMap {
    fn set(&mut self, from: usize, to: usize, capacity: f64, key: i64) {
        let link = LocalLink { from, to, capacity };
        match self.index.get(&(from, to, key)) {
            Some(&at) => self.links[at] = link,
            None => {
                self.index.insert((from, to, key), self.links.len());
                self.links.push(link);
            }
        }
    }
}

/// A branch of `traceConveyorBranches` in an arena.
struct Branch {
    path: Vec<usize>,
    children: Vec<usize>,
}

/// Visited marks by ID slot that are reset by stamp.
struct Marks {
    seen: Vec<u32>,
    stamp: u32,
}

impl Marks {
    fn new(slots: usize) -> Self {
        Self {
            seen: vec![0; slots],
            stamp: 0,
        }
    }

    fn reset(&mut self) {
        self.stamp += 1;
    }

    fn has(&self, slot: usize) -> bool {
        self.seen[slot] == self.stamp
    }

    fn add(&mut self, slot: usize) {
        self.seen[slot] = self.stamp;
    }
}

/// `traceConveyors`: belts from `start` along `next` until one repeats.
fn trace_path(ents: &[Ent], net: &Net, start: usize, marks: &mut Marks) -> Vec<usize> {
    marks.reset();
    let mut path = Vec::new();
    let mut belt = Some(start);
    while let Some(b) = belt {
        if marks.has(ents[b].slot) {
            break;
        }
        marks.add(ents[b].slot);
        path.push(b);
        belt = net.next[ents[b].slot];
    }
    path
}

/// `traceConveyorBranches`: the branch tree from `entry`.
struct BranchTracer<'a> {
    v: &'a View,
    net: &'a Net,
    arena: Vec<Branch>,
    belts: Marks,
    splitters: Marks,
}

impl BranchTracer<'_> {
    fn tree(&mut self, start: usize) -> usize {
        self.belts.reset();
        self.splitters.reset();
        self.trace(start)
    }

    fn trace(&mut self, entry: usize) -> usize {
        let ents = &self.v.ents;
        let net = self.net;
        let mut path = Vec::new();
        let mut belt = Some(entry);
        while let Some(b) = belt {
            if self.belts.has(ents[b].slot) {
                break;
            }
            self.belts.add(ents[b].slot);
            path.push(b);
            belt = net.next[ents[b].slot];
        }
        let mut children = Vec::new();
        if let Some(&t) = path.last() {
            let tail = &ents[t];
            let (dx, dy) = tail.dir.step();
            let ahead = if tail.ug == Ug::Input {
                None
            } else {
                net.tiles
                    .get(tail.tx + dx, tail.ty + dy)
                    .filter(|&a| ents[a].kind == Kind::Splitter && ents[a].dir == tail.dir)
            };
            if let Some(ahead) = ahead {
                let mut queue = vec![ahead];
                let mut head = 0;
                while head < queue.len() {
                    let sp = ents[queue[head]];
                    head += 1;
                    if self.splitters.has(sp.slot) {
                        continue;
                    }
                    self.splitters.add(sp.slot);
                    let (sdx, sdy) = sp.dir.step();
                    for ox in 0..sp.width {
                        for oy in 0..sp.height {
                            let (ox, oy) = (sp.tx + ox + sdx, sp.ty + oy + sdy);
                            if let Some(out) = net.conveyor(ox, oy) {
                                let o = &ents[out];
                                if !self.belts.has(o.slot)
                                    && o.dir != sp.dir.opposite()
                                    && !(o.ug == Ug::Output && o.dir == sp.dir)
                                {
                                    children.push(self.trace(out));
                                    continue;
                                }
                            }
                            if let Some(tile) = net.tiles.get(ox, oy) {
                                let te = &ents[tile];
                                if te.id != sp.id
                                    && !self.splitters.has(te.slot)
                                    && te.kind == Kind::Splitter
                                    && te.dir == sp.dir
                                {
                                    queue.push(tile);
                                }
                            }
                        }
                    }
                }
            }
        }
        self.arena.push(Branch { path, children });
        self.arena.len() - 1
    }

    /// `flattenConveyorBranches(tree).belts`.
    fn flatten(&self, branch: usize, out: &mut Vec<usize>) {
        out.extend_from_slice(&self.arena[branch].path);
        for &child in &self.arena[branch].children {
            self.flatten(child, out);
        }
    }
}

/// `walkOutput` of one arm that unloads a producer onto a belt: the routes to the output ports it reaches.
struct OutputWalk<'a> {
    bp: &'a BlueprintInput,
    v: &'a View,
    net: &'a Net,
    /// Output ports at each belt slot.
    ports_at: &'a [Vec<usize>],
    /// Belt slots an overflow recycler's arm picks from: what reaches them leaves the block, too.
    disposals: &'a [bool],
    outputs: &'a [DomainPort],
    producer: usize,
    arm: usize,
    capacity: f64,
    reached: Vec<usize>,
    splitters: Vec<usize>,
    marks: &'a mut Marks,
    routes: &'a mut [RouteMap],
}

impl OutputWalk<'_> {
    fn walk(&mut self, entry: usize, active: &[usize], prefix: &[usize]) {
        let v = self.v;
        let net = self.net;
        let bp = self.bp;
        let ents = &v.ents;
        let mut path = prefix.to_vec();
        self.marks.reset();
        for &b in prefix {
            self.marks.add(ents[b].slot);
        }
        let mut belt = Some(entry);
        while let Some(b) = belt {
            let slot = ents[b].slot;
            if self.marks.has(slot) {
                break;
            }
            self.marks.add(slot);
            path.push(b);
            if self.disposals[slot] {
                for &item in active {
                    add_item(&mut self.reached, item);
                }
            }
            for &p in &self.ports_at[slot] {
                let item = self.outputs[p].port.item;
                if !active.contains(&item) {
                    continue;
                }
                self.routes[p].push(
                    self.producer,
                    Route {
                        arm: self.arm,
                        capacity: self.capacity,
                        path: path.clone(),
                    },
                );
                add_item(&mut self.reached, item);
            }
            belt = net.next[slot];
        }
        let Some(&tail) = path.last() else { return };
        let tail = &ents[tail];
        if tail.ug == Ug::Input {
            return;
        }
        let (dx, dy) = tail.dir.step();
        let Some(ahead) = net.tiles.get(tail.tx + dx, tail.ty + dy) else {
            return;
        };
        let sp = ents[ahead];
        if sp.kind != Kind::Splitter || sp.dir != tail.dir || self.splitters.contains(&sp.slot) {
            return;
        }
        self.splitters.push(sp.slot);
        let (ax, ay) = sp.dir.step();
        let mut halves = Vec::with_capacity((sp.width * sp.height).max(0) as usize);
        for py in 0..sp.height {
            for px in 0..sp.width {
                halves.push((sp.tx + px, sp.ty + py));
            }
        }
        halves.sort_by_key(|&(tx, ty)| -ay * tx + ax * ty);
        let e = &bp.entities[sp.idx];
        let filter = (e.role == EntityRole::Splitter && e.aux2 >= 0).then_some(e.aux2 as usize);
        let priority = match e.aux1 {
            0 if e.role == EntityRole::Splitter => Some(0),
            1 if e.role == EntityRole::Splitter => Some(1),
            _ => None,
        };
        for (half, (hx, hy)) in halves.into_iter().enumerate() {
            let items: Vec<usize> = match (filter, priority) {
                (Some(filter), Some(priority)) => active
                    .iter()
                    .copied()
                    .filter(|&id| (half == priority) == (id == filter))
                    .collect(),
                _ => active.to_vec(),
            };
            if items.is_empty() {
                continue;
            }
            let Some(out) = net.conveyor(hx + dx, hy + dy) else {
                continue;
            };
            let o = &ents[out];
            if o.dir != sp.dir.opposite() && !(o.ug == Ug::Output && o.dir == sp.dir) {
                self.walk(out, &items, &path);
            }
        }
    }
}

/// `returnedFlows` (catalyst loops, `closeCatalystLoops`) of one arm that unloads a producer onto a belt: an
/// item that the producer's recipe both takes and makes may ride back, past splitters by their filters, to the belts
/// its machines pick it from. `belts` holds each belt it reaches (an entity index) with the items that reach it, in the
/// order of the TypeScript map; `fed` the items that reach a pickup of a machine that takes them.
struct ReturnWalk<'a> {
    bp: &'a BlueprintInput,
    v: &'a View,
    net: &'a Net,
    /// Items the machines that pick from each belt slot take, in the order of `pickupItems`.
    pickups: &'a [Vec<usize>],
    belts: Vec<(usize, Vec<usize>)>,
    /// Position in `belts` of each entity index there.
    at: HashMap<usize, usize>,
    fed: Vec<usize>,
    splitters: Vec<usize>,
}

impl<'a> ReturnWalk<'a> {
    /// The flows from `drop` of the items in `own`; empty when `own` is.
    fn run(
        bp: &'a BlueprintInput,
        v: &'a View,
        net: &'a Net,
        pickups: &'a [Vec<usize>],
        drop: usize,
        own: &[usize],
    ) -> Self {
        let mut walk = Self {
            bp,
            v,
            net,
            pickups,
            belts: Vec::new(),
            at: HashMap::new(),
            fed: Vec::new(),
            splitters: Vec::new(),
        };
        if !own.is_empty() {
            walk.visit(drop, own);
        }
        walk
    }

    fn visit(&mut self, entry: usize, carried: &[usize]) {
        let ents = &self.v.ents;
        let net = self.net;
        let mut tail = None;
        let mut belt = Some(entry);
        while let Some(b) = belt {
            match self.at.get(&b) {
                Some(&k) => {
                    let known = &mut self.belts[k].1;
                    if carried.iter().all(|item| known.contains(item)) {
                        return;
                    }
                    for &item in carried {
                        add_item(known, item);
                    }
                }
                None => {
                    self.at.insert(b, self.belts.len());
                    self.belts.push((b, carried.to_vec()));
                }
            }
            let slot = ents[b].slot;
            for &item in &self.pickups[slot] {
                if carried.contains(&item) {
                    add_item(&mut self.fed, item);
                }
            }
            tail = Some(b);
            belt = net.next[slot];
        }
        let Some(tail) = tail else { return };
        let tail = &ents[tail];
        if tail.ug == Ug::Input {
            return;
        }
        let (dx, dy) = tail.dir.step();
        let Some(ahead) = net.tiles.get(tail.tx + dx, tail.ty + dy) else {
            return;
        };
        let sp = ents[ahead];
        if sp.kind != Kind::Splitter || sp.dir != tail.dir || self.splitters.contains(&sp.slot) {
            return;
        }
        self.splitters.push(sp.slot);
        let mut halves = Vec::with_capacity((sp.width * sp.height).max(0) as usize);
        for py in 0..sp.height {
            for px in 0..sp.width {
                halves.push((sp.tx + px, sp.ty + py));
            }
        }
        halves.sort_by_key(|&(tx, ty)| -dy * tx + dx * ty);
        let e = &self.bp.entities[sp.idx];
        let filter = (e.role == EntityRole::Splitter && e.aux2 >= 0).then_some(e.aux2 as usize);
        let priority = match e.aux1 {
            0 if e.role == EntityRole::Splitter => Some(0),
            1 if e.role == EntityRole::Splitter => Some(1),
            _ => None,
        };
        for (half, (hx, hy)) in halves.into_iter().enumerate() {
            let branch: Vec<usize> = match (filter, priority) {
                (Some(filter), Some(priority)) => carried
                    .iter()
                    .copied()
                    .filter(|&id| (half == priority) == (id == filter))
                    .collect(),
                _ => carried.to_vec(),
            };
            if branch.is_empty() {
                continue;
            }
            let Some(out) = net.conveyor(hx + dx, hy + dy) else {
                continue;
            };
            let o = &ents[out];
            if o.dir != sp.dir.opposite() && !(o.ug == Ug::Output && o.dir == sp.dir) {
                self.visit(out, &branch);
            }
        }
    }
}

/// Spatial machine effects (`spatialMachineEffects`) of the entity at `world`: crafting speed, productivity of its
/// modules and the number of covering beacons.
fn machine_effects(
    bp: &BlueprintInput,
    beacons: &BeaconIndex<'_>,
    world: usize,
) -> (f64, f64, usize) {
    let e = &bp.entities[world];
    let mut speed = e.own_speed_bonus;
    let mut count = 0;
    if e.flags & FLAG_HAS_MODULE_SLOTS != 0 {
        let covering = beacons.covering(e);
        count = covering.len();
        for b in covering {
            speed += b.transmitted_speed * beacon_transmission(b, count);
        }
    }
    let crafting_speed = e.base_crafting_speed * (1.0 + speed).max(0.2);
    (crafting_speed, e.own_prod_bonus.min(3.0), count)
}

/// One validation domain: a block of a composed factory in its own tiles, or the whole blueprint.
struct Domain<'a> {
    v: View,
    inputs: Vec<DomainPort>,
    outputs: Vec<DomainPort>,
    production: &'a [PlanNodeInput],
    furnace_recipe: i32,
    lab_recipe: i32,
}

/// Rates of a machine for the fluid check: the closure `(role, itemId) => rate scaled to the plan`.
#[derive(Default)]
struct PlannedRates {
    input: Vec<(usize, f64)>,
    output: Vec<(usize, f64)>,
}

/// Machines of one domain with their rates, as `measureMachines` leaves them.
struct Measured {
    machines: Vec<Machine>,
    /// Machine of each ID slot.
    machine_of: Vec<Option<usize>>,
    totals: Vec<Option<Totals>>,
}

struct Checker<'a> {
    bp: &'a BlueprintInput,
    beacons: BeaconIndex<'a>,
    /// Index of the last entity with each ID: `new Map(bp.entities.map((entity) => [entity.id, entity]))`.
    world: HashMap<i32, usize>,
    issues: Vec<Issue>,
    planned_rates: HashMap<i32, PlannedRates>,
}

impl Checker<'_> {
    /// `measureMachines`, `validateBelts` and the rate closures of one domain.
    fn domain(&mut self, d: &Domain) {
        let plans = Plans::new(d.production, self.bp.num_recipes);
        let mut measured = self.measure(d, &plans);
        self.belts(d, &plans, &mut measured);
        let ents = &d.v.ents;
        for machine in &measured.machines {
            let scale = |output: bool| -> Vec<(usize, f64)> {
                machine
                    .rates(output)
                    .0
                    .iter()
                    .map(|&(item, rate)| {
                        let total = total_rate(&measured.totals, machine.recipe, output, item);
                        match plans.planned(machine.recipe, output, item) {
                            Some(planned) if total != 0.0 => (item, rate * planned / total),
                            _ => (item, rate),
                        }
                    })
                    .collect()
            };
            self.planned_rates.insert(
                ents[machine.ent].id,
                PlannedRates {
                    input: scale(false),
                    output: scale(true),
                },
            );
        }
    }

    /// `measureMachines`.
    fn measure(&mut self, d: &Domain, plans: &Plans) -> Measured {
        let bp = self.bp;
        let ents = &d.v.ents;
        let mut machines: Vec<Machine> = Vec::new();
        let mut machine_of: Vec<Option<usize>> = vec![None; d.v.slots];
        let mut totals: Vec<Option<Totals>> = vec![None; bp.num_recipes];
        for (i, ent) in ents.iter().enumerate() {
            let e = &bp.entities[ent.idx];
            let Some(recipe_id) = resolve_machine_recipe(e, d.furnace_recipe, d.lab_recipe) else {
                continue;
            };
            let recipe = &bp.recipes[recipe_id];
            let (crafting_speed, own_productivity, beacons) =
                machine_effects(bp, &self.beacons, self.world[&ent.id]);
            let required = plans.get(recipe_id).map_or(-1, |node| node.beacon_count);
            if required >= 0 && beacons as i32 != required {
                self.issues.push(Issue::at(
                    IssueCode::ThroughputBeaconCoverage,
                    ent,
                    [beacons as i32, required, -1],
                    [0.0; 2],
                ));
            }
            let crafts = crafting_speed / recipe.craft_time_sec;
            let productivity = if recipe.allow_productivity {
                own_productivity
            } else {
                0.0
            };
            let mut input = OrderedRates::default();
            let mut output = OrderedRates::default();
            for ing in &recipe.ingredients {
                input.add(ing.item_id, crafts * ing.amount);
            }
            if e.role != EntityRole::Splitter && e.aux1 >= 0 {
                input.add(e.aux1 as usize, e.fuel_per_sec);
            }
            for res in &recipe.results {
                let amount =
                    productive_amount(res.amount, res.ignored_by_productivity, productivity);
                output.add(res.item_id, crafts * amount);
            }
            let total = totals[recipe_id].get_or_insert_with(Totals::default);
            for &(item, rate) in &input.0 {
                total.input.add(item, rate);
            }
            for &(item, rate) in &output.0 {
                total.output.add(item, rate);
            }
            let machine = Machine {
                ent: i,
                terminal: e.flags & FLAG_RETAINS != 0,
                recipe: recipe_id,
                input,
                output,
                arms_in: Vec::new(),
                arms_out: Vec::new(),
            };
            match machine_of[ent.slot] {
                Some(at) => machines[at] = machine,
                None => {
                    machine_of[ent.slot] = Some(machines.len());
                    machines.push(machine);
                }
            }
        }
        for &recipe in &plans.order {
            let node = plans.get(recipe).expect("planned recipe");
            for out in &node.outputs {
                let actual = total_rate(&totals, node.recipe_id, true, out.item_id);
                if actual + EPSILON < out.rate_per_sec {
                    self.issues.push(Issue::whole(
                        IssueCode::ThroughputProduction,
                        [node.recipe_id as i32, out.item_id as i32, -1],
                        [actual, out.rate_per_sec],
                    ));
                }
            }
        }
        Measured {
            machines,
            machine_of,
            totals,
        }
    }

    /// `beltAtPort`'s report of a solid port without a conveyor.
    fn report_port(&mut self, d: &Domain, port: &DomainPort, belt: Option<usize>) {
        if belt.is_none() && !d.production.is_empty() && !port.port.is_fluid && port.port.has_offset
        {
            self.issues.push(Issue::whole(
                IssueCode::ThroughputBeltPort,
                [port.key, port.port.item as i32, -1],
                [0.0; 2],
            ));
        }
    }

    /// `validateBelts`.
    fn belts(&mut self, d: &Domain, plans: &Plans, measured: &mut Measured) {
        let bp = self.bp;
        let v = &d.v;
        let ents = &v.ents;
        let mut scratch = Vec::new();
        let net = Net::build(v, &mut scratch);
        let machine_of = &measured.machine_of;
        let machines = &mut measured.machines;
        let machine_at = |i: usize| machine_of[ents[i].slot];
        let is_conveyor = |i: usize| net.conveyor(ents[i].tx, ents[i].ty).is_some();
        let ends = |ins: &Ent| {
            let (dx, dy) = ins.dir.step();
            (
                net.tiles
                    .get(ins.tx + ins.reach * dx, ins.ty + ins.reach * dy),
                net.tiles
                    .get(ins.tx - ins.reach * dx, ins.ty - ins.reach * dy),
            )
        };

        // Feeds: the branch tree of each input port and the items on its belts.
        let mut tracer = BranchTracer {
            v,
            net: &net,
            arena: Vec::new(),
            belts: Marks::new(v.slots),
            splitters: Marks::new(v.slots),
        };
        let mut feeds: Vec<(usize, usize, Vec<usize>)> = Vec::new();
        for (p, port) in d.inputs.iter().enumerate() {
            let start = net.at_port(v, &port.port);
            self.report_port(d, port, start);
            let Some(start) = start else { continue };
            let tree = tracer.tree(start);
            let mut belts = Vec::new();
            tracer.flatten(tree, &mut belts);
            feeds.push((p, tree, belts));
        }
        let mut feed_items: Vec<Option<Vec<usize>>> = vec![None; v.slots];
        let mut ports_at: Vec<Vec<usize>> = vec![Vec::new(); v.slots];
        let mut outside = Vec::new();
        for port in d.inputs.iter().chain(&d.outputs) {
            add_item(&mut outside, port.port.item);
        }
        let mut local_items: Vec<usize> = Vec::new();
        for node in d.production {
            for (flow, &fluid) in node.inputs.iter().zip(&node.input_is_fluid) {
                if !fluid && !outside.contains(&flow.item_id) {
                    add_item(&mut local_items, flow.item_id);
                }
            }
        }
        let mut links: Vec<LinkMap> = local_items.iter().map(|_| LinkMap::default()).collect();
        let local_items = local_items;
        let is_local = |item: usize| local_items.contains(&item);
        let connect = |links: &mut [LinkMap],
                       item: usize,
                       from: usize,
                       to: usize,
                       capacity: f64,
                       key: i64| {
            if let Some(k) = local_items.iter().position(|&x| x == item) {
                links[k].set(from, to, capacity, key);
            }
        };
        let mut local_routes = RouteMap::default();
        let has_solid_output = d
            .outputs
            .iter()
            .any(|p| !p.port.is_fluid && p.port.has_offset);
        for (p, port) in d.outputs.iter().enumerate() {
            let end = net.at_port(v, &port.port);
            self.report_port(d, port, end);
            if let Some(end) = end {
                ports_at[ents[end].slot].push(p);
            }
        }
        for (p, _, belts) in &feeds {
            for &b in belts {
                add_item(
                    feed_items[ents[b].slot].get_or_insert_with(Vec::new),
                    d.inputs[*p].port.item,
                );
            }
        }
        // A product that the block also exports is not local, but machines along its belt still take it from there.
        let mut consumed: Vec<usize> = Vec::new();
        for m in machines.iter() {
            for item in m.input.keys() {
                add_item(&mut consumed, item);
            }
        }
        let mut marks = Marks::new(v.slots);
        // `pickupItems` of `returnedFlows`, built on the first producer whose recipe returns an item.
        let mut pickup_items: Option<Vec<Vec<usize>>> = None;
        let pickup_items_of = |machines: &[Machine]| {
            let mut items: Vec<Vec<usize>> = vec![Vec::new(); v.slots];
            for ins in ents.iter().filter(|e| e.kind == Kind::Inserter) {
                let (pickup, drop) = ends(ins);
                let (Some(pickup), Some(consumer)) = (pickup, drop.and_then(machine_at)) else {
                    continue;
                };
                if !is_conveyor(pickup) {
                    continue;
                }
                for item in machines[consumer].input.keys() {
                    add_item(&mut items[ents[pickup].slot], item);
                }
            }
            items
        };
        for (i, ins) in ents.iter().enumerate() {
            if ins.kind != Kind::Inserter {
                continue;
            }
            let (pickup, drop) = ends(ins);
            let Some(producer) = pickup.and_then(machine_at) else {
                continue;
            };
            let Some(drop) = drop.filter(|&d| is_conveyor(d)) else {
                continue;
            };
            let outputs: Vec<usize> = machines[producer].output.keys().collect();
            let shared: Vec<usize> = outputs
                .iter()
                .copied()
                .filter(|&item| !is_local(item) && consumed.contains(&item))
                .collect();
            let items: Vec<usize> = outputs
                .iter()
                .copied()
                .filter(|&item| is_local(item))
                .collect();
            if items.is_empty() && shared.is_empty() {
                continue;
            }
            let path = trace_path(ents, &net, drop, &mut marks);
            for &b in &path {
                for &item in &shared {
                    add_item(feed_items[ents[b].slot].get_or_insert_with(Vec::new), item);
                }
            }
            let own: Vec<usize> = bp.recipes[machines[producer].recipe]
                .results
                .iter()
                .filter(|r| !r.is_fluid && machines[producer].input.get(r.item_id).is_some())
                .map(|r| r.item_id)
                .collect();
            if !own.is_empty() {
                let pickups = pickup_items.get_or_insert_with(|| pickup_items_of(machines));
                let returned = ReturnWalk::run(bp, v, &net, pickups, drop, &own);
                for (b, carried) in &returned.belts {
                    for &item in carried {
                        add_item(feed_items[ents[*b].slot].get_or_insert_with(Vec::new), item);
                    }
                }
            }
            if items.is_empty() {
                continue;
            }
            let capacity = bp.entities[ins.idx].belt_ips;
            let from = ents[machines[producer].ent].slot;
            for &item in &items {
                connect(
                    &mut links,
                    item,
                    from,
                    ents[drop].slot,
                    capacity,
                    ins.slot as i64,
                );
                for &b in &path {
                    add_item(feed_items[ents[b].slot].get_or_insert_with(Vec::new), item);
                    if let Some(after) = net.next[ents[b].slot] {
                        let (from, to) = (ents[b].slot, ents[after].slot);
                        connect(&mut links, item, from, to, ents[b].capacity, BELT_KEY);
                    }
                }
            }
            local_routes.push(
                producer,
                Route {
                    arm: i,
                    capacity,
                    path,
                },
            );
        }

        let mut disposals = vec![false; v.slots];
        for ins in ents.iter().filter(|e| e.kind == Kind::Inserter) {
            if let (Some(pickup), Some(drop)) = ends(ins) {
                if bp.entities[ents[drop].idx].flags & FLAG_VOIDS_SURPLUS != 0 {
                    disposals[ents[pickup].slot] = true;
                }
            }
        }
        let mut pickups: Vec<Vec<usize>> = vec![Vec::new(); v.slots];
        let mut output_routes: Vec<RouteMap> =
            d.outputs.iter().map(|_| RouteMap::default()).collect();
        for (i, ins) in ents.iter().enumerate() {
            if ins.kind != Kind::Inserter {
                continue;
            }
            let (pickup, drop) = ends(ins);
            // An arm that unloads a machine onto bare ground spills nothing, but the product never leaves.
            if let (Some(pickup), None) = (pickup, drop) {
                if let Some(m) = machine_at(pickup) {
                    self.issues.push(Issue::at(
                        IssueCode::InserterDropEmpty,
                        ins,
                        [machines[m].recipe as i32, -1, -1],
                        [0.0; 2],
                    ));
                }
            }
            let (Some(pickup), Some(drop)) = (pickup, drop) else {
                continue;
            };
            let e = &bp.entities[ins.idx];
            let producer = machine_at(pickup);
            let consumer = machine_at(drop);
            if let (Some(producer), Some(consumer)) = (producer, consumer) {
                if producer != consumer {
                    let items: Vec<usize> = machines[producer]
                        .output
                        .keys()
                        .filter(|&item| machines[consumer].input.has(item))
                        .collect();
                    let capacity = e.direct_ips;
                    let from = ents[machines[producer].ent].slot;
                    let to = ents[machines[consumer].ent].slot;
                    for &item in &items {
                        connect(&mut links, item, from, to, capacity, ins.slot as i64);
                    }
                    machines[producer].arms_out.push(Transfer {
                        items: items.clone(),
                        capacity,
                    });
                    machines[consumer]
                        .arms_in
                        .push(Transfer { items, capacity });
                }
            }
            if let Some(consumer) = consumer.filter(|_| is_conveyor(pickup)) {
                let items = match &feed_items[ents[pickup].slot] {
                    Some(items) => items.clone(),
                    None if feeds.is_empty() => machines[consumer].input.keys().collect(),
                    None => Vec::new(),
                };
                let efficiency = if items.len() > 1 {
                    MIXED_INSERTER_EFFICIENCY
                } else {
                    1.0
                };
                let capacity = e.belt_ips * efficiency;
                let to = ents[machines[consumer].ent].slot;
                for &item in &items {
                    connect(
                        &mut links,
                        item,
                        ents[pickup].slot,
                        to,
                        capacity,
                        ins.slot as i64,
                    );
                }
                machines[consumer]
                    .arms_in
                    .push(Transfer { items, capacity });
                pickups[ents[pickup].slot].push(consumer);
            }
            if let Some(producer) = producer.filter(|_| is_conveyor(drop)) {
                let capacity = e.belt_ips;
                let active: Vec<usize> = machines[producer].output.keys().collect();
                let local = local_routes
                    .get(producer)
                    .is_some_and(|routes| routes.iter().any(|r| ents[r.arm].id == ins.id));
                let mut walk = OutputWalk {
                    bp,
                    v,
                    net: &net,
                    ports_at: &ports_at,
                    disposals: &disposals,
                    outputs: &d.outputs,
                    producer,
                    arm: i,
                    capacity,
                    reached: Vec::new(),
                    splitters: Vec::new(),
                    marks: &mut marks,
                    routes: &mut output_routes,
                };
                walk.walk(drop, &active, &[]);
                let mut reached = walk.reached;
                if has_solid_output && !local {
                    // An item that rides back to its own machines' pickups instead of a port still leaves through
                    // this arm (including burner fuel produced by the machine's own recipe).
                    let own: Vec<usize> = bp.recipes[machines[producer].recipe]
                        .results
                        .iter()
                        .filter(|r| {
                            !r.is_fluid && machines[producer].input.get(r.item_id).is_some()
                        })
                        .map(|r| r.item_id)
                        .collect();
                    if !own.is_empty() {
                        let pickups = pickup_items.get_or_insert_with(|| pickup_items_of(machines));
                        let returned = ReturnWalk::run(bp, v, &net, pickups, drop, &own);
                        for &item in &returned.fed {
                            add_item(&mut reached, item);
                        }
                    }
                }
                let keep = !has_solid_output || local || !reached.is_empty();
                let items = if has_solid_output && !local {
                    reached
                } else {
                    active
                };
                if keep {
                    machines[producer]
                        .arms_out
                        .push(Transfer { items, capacity });
                }
            }
        }

        // Strictly local producers (all outputs internal, no external output routes) are paced by downstream demand.
        let mut exported = vec![false; machines.len()];
        for routes in &output_routes {
            for (m, _) in &routes.entries {
                exported[*m] = true;
            }
        }
        let mut cap_scales: Vec<Option<f64>> = vec![None; v.slots];
        for (k, &item) in local_items.iter().enumerate() {
            if links[k].links.is_empty() {
                continue;
            }
            let mut adj: Vec<Option<Vec<usize>>> = vec![None; v.slots];
            for link in &links[k].links {
                adj[link.from].get_or_insert_with(Vec::new).push(link.to);
                adj[link.to].get_or_insert_with(Vec::new).push(link.from);
            }
            let mut seen = vec![false; v.slots];
            for m in 0..machines.len() {
                let slot = ents[machines[m].ent].slot;
                if seen[slot] || !machines[m].output.has(item) || adj[slot].is_none() {
                    continue;
                }
                let mut comp = vec![slot];
                seen[slot] = true;
                let mut head = 0;
                while head < comp.len() {
                    let eid = comp[head];
                    head += 1;
                    for &nb in adj[eid].iter().flatten() {
                        if !seen[nb] {
                            seen[nb] = true;
                            comp.push(nb);
                        }
                    }
                }
                let mut sup = 0.0;
                let mut dem = 0.0;
                for &eid in &comp {
                    if let Some(cm) = machine_of[eid] {
                        sup += machines[cm].output.get(item).unwrap_or(0.0);
                        dem += machines[cm].input.get(item).unwrap_or(0.0);
                    }
                }
                if sup > EPSILON && dem > EPSILON && dem + EPSILON < sup {
                    let scale = dem / sup;
                    for &eid in &comp {
                        let Some(pm) = machine_of[eid] else { continue };
                        if !machines[pm].output.has(item) || exported[pm] {
                            continue;
                        }
                        if machines[pm].output.keys().all(is_local) {
                            cap_scales[eid] = Some(js_max(cap_scales[eid].unwrap_or(0.0), scale));
                        }
                    }
                }
            }
        }

        self.inserters(ents, machines, &cap_scales, plans, &measured.totals);
        for (k, &item) in local_items.iter().enumerate() {
            self.local_supply(
                item,
                ents,
                machines,
                machine_of,
                &links[k].links,
                plans,
                &measured.totals,
            );
        }

        // Belt loads by lane: [right, left, either].
        let mut loads: Vec<Option<[f64; 3]>> = vec![None; v.slots];
        let charge = |loads: &mut Vec<Option<[f64; 3]>>, belt: usize, lane: usize, rate: f64| {
            if rate <= EPSILON {
                return;
            }
            loads[ents[belt].slot].get_or_insert([0.0; 3])[lane] += rate;
        };
        let next_lane = |belt: usize, after: usize, lane: usize| {
            let (b, a) = (&ents[belt], &ents[after]);
            if b.dir != a.dir && net.previous[a.slot].len() > 1 {
                lane_from_side(b.dir, a.dir)
            } else {
                lane
            }
        };
        let charge_path =
            |loads: &mut Vec<Option<[f64; 3]>>, arm: usize, path: &[usize], rate: f64| {
                let mut lane = lane_from_side(ents[arm].dir, ents[path[0]].dir);
                for (index, &belt) in path.iter().enumerate() {
                    charge(loads, belt, lane, rate);
                    if let Some(&after) = path.get(index + 1) {
                        lane = next_lane(belt, after, lane);
                    }
                }
            };

        for (producer, routes) in &local_routes.entries {
            let mut total_capacity = 0.0;
            for route in routes {
                total_capacity += route.capacity;
            }
            let machine = &machines[*producer];
            let scale = cap_scales[ents[machine.ent].slot].unwrap_or(1.0);
            let mut nominal = 0.0;
            for &(item, rate) in &machine.output.0 {
                nominal += if is_local(item) { rate * scale } else { 0.0 };
            }
            if total_capacity == 0.0 || total_capacity.is_nan() {
                continue;
            }
            for route in routes {
                charge_path(
                    &mut loads,
                    route.arm,
                    &route.path,
                    nominal * route.capacity / total_capacity,
                );
            }
        }

        let arena = &tracer.arena;
        // Shared by the feeds: each clears its deposits, and `measure_demand` writes every branch of its tree.
        let mut deposits: Vec<Option<f64>> = vec![None; v.slots];
        let mut demand = vec![0.0; arena.len()];
        for (p, tree, belts) in &feeds {
            let port = &d.inputs[*p];
            let mut by_machine: Vec<(usize, Vec<usize>)> = Vec::new();
            let mut place_of: HashMap<usize, usize> = HashMap::new();
            for &b in belts {
                deposits[ents[b].slot] = None;
                for &m in &pickups[ents[b].slot] {
                    let at = *place_of.entry(m).or_insert(by_machine.len());
                    match by_machine.get_mut(at) {
                        Some((_, positions)) => positions.push(b),
                        None => by_machine.push((m, vec![b])),
                    }
                }
            }
            let mut assigned = 0.0;
            for (m, positions) in &by_machine {
                let rate = machines[*m].input.get(port.port.item).unwrap_or(0.0);
                if rate == 0.0 || rate.is_nan() {
                    continue;
                }
                assigned += rate;
                for &b in positions {
                    let slot = ents[b].slot;
                    deposits[slot] =
                        Some(deposits[slot].unwrap_or(0.0) + rate / positions.len() as f64);
                }
            }
            let deposit = |b: usize| deposits[ents[b].slot].unwrap_or(0.0);
            measure_demand(arena, *tree, &deposit, &mut demand);
            let mut stack = vec![(*tree, port.rate, ANY_LANE)];
            // `chargeBranch` depth first, children in order.
            while let Some((branch, incoming, start_lane)) = stack.pop() {
                let mut remaining = incoming;
                let mut lane = start_lane;
                let path = &arena[branch].path;
                for (index, &belt) in path.iter().enumerate() {
                    charge(&mut loads, belt, lane, remaining);
                    if assigned != 0.0 && !assigned.is_nan() {
                        remaining -= port.rate * deposit(belt) / assigned;
                    }
                    if let Some(&after) = path.get(index + 1) {
                        lane = next_lane(belt, after, lane);
                    }
                }
                let children = &arena[branch].children;
                if children.is_empty() || remaining <= EPSILON {
                    continue;
                }
                let mut child_total = 0.0;
                for &child in children {
                    child_total += demand[child];
                }
                for &child in children.iter().rev() {
                    let share = if child_total > EPSILON {
                        demand[child] / child_total
                    } else {
                        1.0 / children.len() as f64
                    };
                    stack.push((child, remaining * share, lane));
                }
            }
        }

        for (p, port) in d.outputs.iter().enumerate() {
            let Some(end) = net.at_port(v, &port.port) else {
                continue;
            };
            let mut branches: Vec<(usize, &[usize], f64)> = Vec::new();
            let mut assigned = 0.0;
            for (m, arms) in &output_routes[p].entries {
                let rate = machines[*m].output.get(port.port.item).unwrap_or(f64::NAN);
                assigned += rate;
                for route in arms {
                    branches.push((route.arm, &route.path, rate / arms.len() as f64));
                }
            }
            if (assigned == 0.0 || assigned.is_nan())
                && !feed_items[ents[end].slot]
                    .as_ref()
                    .is_some_and(|items| items.contains(&port.port.item))
            {
                marks.reset();
                let mut belt = Some(end);
                while let Some(b) = belt {
                    if marks.has(ents[b].slot) {
                        break;
                    }
                    marks.add(ents[b].slot);
                    charge(&mut loads, b, ANY_LANE, port.rate);
                    let upstream = &net.previous[ents[b].slot];
                    belt = (upstream.len() == 1).then(|| upstream[0]);
                }
            }
            for (arm, path, weight) in branches {
                charge_path(&mut loads, arm, path, port.rate * weight / assigned);
            }
        }

        // Rows of belts over their capacity, once per row and limit.
        let mut overloaded: HashSet<(CardinalDir, i32, u64, bool)> = HashSet::new();
        for &c in &net.conv {
            let belt = &ents[c];
            let limit = belt.capacity;
            let Some(load) = loads[belt.slot] else {
                continue;
            };
            if limit == 0.0 || limit.is_nan() {
                continue;
            }
            let total = load[0] + load[1] + load[2];
            let lane_peak = js_max(load[0], load[1]);
            if total <= limit + EPSILON && lane_peak <= limit / 2.0 + EPSILON {
                continue;
            }
            let over_lane = lane_peak > limit / 2.0 + EPSILON;
            let coord = if matches!(belt.dir, CardinalDir::N | CardinalDir::S) {
                belt.tx
            } else {
                belt.ty
            };
            // `${limit}` of the row key is the same string for 0 and -0.
            let row = (belt.dir, coord, (limit + 0.0).to_bits(), over_lane);
            if !overloaded.insert(row) {
                continue;
            }
            let (carried, shown) = if over_lane {
                (lane_peak, limit / 2.0)
            } else {
                (total, limit)
            };
            self.issues.push(Issue::at(
                IssueCode::ThroughputBelt,
                belt,
                [over_lane as i32, -1, -1],
                [carried, shown],
            ));
        }
    }

    /// `checkInserters` on the machines, local producers paced by demand scaled down.
    fn inserters(
        &mut self,
        ents: &[Ent],
        machines: &[Machine],
        cap_scales: &[Option<f64>],
        plans: &Plans,
        totals: &[Option<Totals>],
    ) {
        for machine in machines {
            let recipe = &self.bp.recipes[machine.recipe];
            let scale = cap_scales[ents[machine.ent].slot];
            for output in [false, true] {
                if output && machine.terminal {
                    continue;
                }
                let mut fluids = Vec::new();
                if output {
                    for res in recipe.results.iter().filter(|r| r.is_fluid) {
                        add_item(&mut fluids, res.item_id);
                    }
                } else {
                    for ing in recipe.ingredients.iter().filter(|r| r.is_fluid) {
                        add_item(&mut fluids, ing.item_id);
                    }
                }
                let rates = match scale {
                    Some(scale) => machine.rates(output).scaled(scale),
                    None => machine.rates(output).clone(),
                };
                let demands: Vec<(usize, f64)> = rates
                    .0
                    .into_iter()
                    .filter(|(item, _)| !fluids.contains(item))
                    .collect();
                if demands.is_empty() {
                    continue;
                }
                let arms = if output {
                    &machine.arms_out
                } else {
                    &machine.arms_in
                };
                let mut network = Capacity::new();
                let nodes: Vec<usize> = arms
                    .iter()
                    .map(|arm| {
                        let id = network.add_node();
                        network.connect(id, Capacity::SINK, arm.capacity);
                        id
                    })
                    .collect();
                let mut needed = 0.0;
                for (item, rate) in demands {
                    let total = total_rate(totals, machine.recipe, output, item);
                    let scaled = match plans.planned(machine.recipe, output, item) {
                        Some(planned) if total > EPSILON => rate * js_min(1.0, planned / total),
                        _ => rate,
                    };
                    let id = network.add_node();
                    network.connect(Capacity::SOURCE, id, scaled);
                    for (arm, &node) in arms.iter().zip(&nodes) {
                        if arm.items.contains(&item) {
                            network.connect(id, node, scaled);
                        }
                    }
                    needed += scaled;
                }
                let total = network.solve();
                if total + EPSILON < needed {
                    self.issues.push(Issue::at(
                        IssueCode::ThroughputInserter,
                        &ents[machine.ent],
                        [output as i32, -1, -1],
                        [total, needed],
                    ));
                }
            }
        }
    }

    /// `validateLocalSupply` of one local item.
    #[allow(clippy::too_many_arguments)]
    fn local_supply(
        &mut self,
        item: usize,
        ents: &[Ent],
        machines: &[Machine],
        machine_of: &[Option<usize>],
        links: &[LocalLink],
        plans: &Plans,
        totals: &[Option<Totals>],
    ) {
        let slots = machine_of.len();
        let mut adjacent: Vec<Option<Vec<usize>>> = vec![None; slots];
        for (index, link) in links.iter().enumerate() {
            for id in [link.from, link.to] {
                adjacent[id].get_or_insert_with(Vec::new).push(index);
            }
        }
        let scale_for = |machine: &Machine| {
            let total = total_rate(totals, machine.recipe, false, item);
            match plans.planned(machine.recipe, false, item) {
                Some(planned) if total > EPSILON => js_min(1.0, planned / total),
                _ => 1.0,
            }
        };
        let mut visited = vec![false; slots];
        let mut edge_seen = vec![false; links.len()];
        let mut node_of: Vec<usize> = vec![0; slots];
        for consumer in machines {
            let id = ents[consumer.ent].slot;
            if !consumer.input.has(item) || visited[id] {
                continue;
            }
            // Keep independent repeat cells in separate residual networks.
            let mut component = vec![id];
            let mut edges = Vec::new();
            visited[id] = true;
            let mut head = 0;
            while head < component.len() {
                let entity = component[head];
                head += 1;
                for &edge in adjacent[entity].iter().flatten() {
                    if !edge_seen[edge] {
                        edge_seen[edge] = true;
                        edges.push(edge);
                    }
                    let link = &links[edge];
                    let neighbour = if link.from == entity {
                        link.to
                    } else {
                        link.from
                    };
                    if visited[neighbour] {
                        continue;
                    }
                    visited[neighbour] = true;
                    component.push(neighbour);
                }
            }
            let mut network = Capacity::new();
            for &entity in &component {
                node_of[entity] = network.add_node();
            }
            let mut needed = 0.0;
            for &entity in &component {
                let Some(m) = machine_of[entity] else {
                    continue;
                };
                let machine = &machines[m];
                // A consumer takes its planned share, not its full speed: another ingredient or its own output may
                // hold it back.
                let demand = machine.input.get(item).unwrap_or(0.0) * scale_for(machine);
                let supply = machine.output.get(item).unwrap_or(0.0);
                network.connect(Capacity::SOURCE, node_of[entity], supply);
                network.connect(node_of[entity], Capacity::SINK, demand);
                needed += demand;
            }
            for &edge in &edges {
                let link = &links[edge];
                network.connect(node_of[link.from], node_of[link.to], link.capacity);
            }
            let total = network.solve();
            if total + EPSILON < needed {
                self.issues.push(Issue::at(
                    IssueCode::ThroughputLocalSupply,
                    &ents[consumer.ent],
                    [item as i32, -1, -1],
                    [total, needed],
                ));
            }
        }
    }
}

/// `measureDemand`: deposits along a branch and its subtree.
fn measure_demand(
    arena: &[Branch],
    branch: usize,
    deposit: &dyn Fn(usize) -> f64,
    demand: &mut [f64],
) -> f64 {
    let mut total = 0.0;
    for &b in &arena[branch].path {
        total += deposit(b);
    }
    for &child in &arena[branch].children {
        total += measure_demand(arena, child, deposit, demand);
    }
    demand[branch] = total;
    total
}

/// A node of the fluid network (`FluidNode`) with its neighbours both ways.
struct FluidNode {
    entity: usize,
    links: Vec<usize>,
    /// Tiles it covers: `[left, top, right, bottom]`.
    span: [i32; 4],
}

/// `validateFluidCapacity` on the network of `buildFluidNetwork`.
fn fluid_capacity(
    bp: &BlueprintInput,
    rates: &HashMap<i32, PlannedRates>,
    issues: &mut Vec<Issue>,
) {
    let mut nodes: Vec<FluidNode> = Vec::new();
    let mut contacts: Vec<(usize, i32, i32, CardinalDir)> = Vec::new();
    let mut contact_at: HashMap<(i32, i32, CardinalDir), usize> = HashMap::new();
    let mut tunnels: Vec<(usize, i32)> = Vec::new();
    let mut tunnel_at: HashMap<(i32, i32), usize> = HashMap::new();
    let mut pumps: Vec<(usize, usize, Option<f64>)> = Vec::new();
    let footprint = |idx: usize| {
        let e = &bp.entities[idx];
        [e.tx, e.ty, e.tx + e.width, e.ty + e.height]
    };
    let mut add_contact =
        |node: usize, tx: i32, ty: i32, dir: CardinalDir| match contact_at.get(&(tx, ty, dir)) {
            Some(&at) => contacts[at] = (node, tx, ty, dir),
            None => {
                contact_at.insert((tx, ty, dir), contacts.len());
                contacts.push((node, tx, ty, dir));
            }
        };
    for fe in &bp.fluid_entities {
        let e = &bp.entities[fe.entity];
        let mut new_node = |span: [i32; 4]| {
            nodes.push(FluidNode {
                entity: fe.entity,
                links: Vec::new(),
                span,
            });
            nodes.len() - 1
        };
        match fe.kind {
            FluidKind::Pipe | FluidKind::UndergroundPipe => {
                let node = new_node(footprint(fe.entity));
                if fe.kind == FluidKind::Pipe {
                    for dir in [
                        CardinalDir::N,
                        CardinalDir::E,
                        CardinalDir::S,
                        CardinalDir::W,
                    ] {
                        add_contact(node, e.tx, e.ty, dir);
                    }
                } else {
                    add_contact(node, e.tx, e.ty, e.dir);
                    match tunnel_at.get(&(e.tx, e.ty)) {
                        Some(&at) => tunnels[at] = (node, fe.range),
                        None => {
                            tunnel_at.insert((e.tx, e.ty), tunnels.len());
                            tunnels.push((node, fe.range));
                        }
                    }
                }
            }
            FluidKind::Tank | FluidKind::Pump => {
                let span = |k: usize| {
                    let [dx, dy, w, h] = fe.spans[k];
                    [e.tx + dx, e.ty + dy, e.tx + dx + w, e.ty + dy + h]
                };
                let pump = fe.kind == FluidKind::Pump;
                let input = new_node(if pump { span(0) } else { footprint(fe.entity) });
                let output = if pump { new_node(span(1)) } else { input };
                if pump {
                    pumps.push((input, output, fe.capacity));
                }
                for c in &fe.contacts {
                    let node = if c.node == 1 { output } else { input };
                    add_contact(node, e.tx + c.dx, e.ty + c.dy, c.side);
                }
            }
        }
    }
    for &(node, tx, ty, dir) in &contacts {
        let (dx, dy) = dir.step();
        if let Some(&other) = contact_at.get(&(tx + dx, ty + dy, dir.opposite())) {
            let other = contacts[other].0;
            nodes[node].links.push(other);
            nodes[other].links.push(node);
        }
    }
    let mut partners: Vec<Option<usize>> = vec![None; nodes.len()];
    for &(node, range) in &tunnels {
        let e = &bp.entities[nodes[node].entity];
        let (dx, dy) = e.dir.opposite().step();
        for distance in 1..=range {
            let Some(&at) = tunnel_at.get(&(e.tx + dx * distance, e.ty + dy * distance)) else {
                continue;
            };
            let candidate = tunnels[at].0;
            if bp.entities[nodes[candidate].entity].dir != e.dir.opposite() {
                continue;
            }
            partners[node] = Some(candidate);
            break;
        }
    }
    for &(node, _) in &tunnels {
        if let Some(partner) = partners[node] {
            if partners[partner] == Some(node) {
                nodes[node].links.push(partner);
                nodes[partner].links.push(node);
            }
        }
    }

    // Machines whose fluid box touches a node belong to that node's segment (their whole footprint).
    let mut machine_flows: Vec<(usize, usize, usize, bool)> = Vec::new();
    let mut machines_at: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    for mf in &bp.machine_fluid_ports {
        let m = &bp.entities[mf.entity];
        for port in &mf.ports {
            let (dx, dy) = port.side.step();
            let (tx, ty) = (m.tx + port.dx + dx, m.ty + port.dy + dy);
            if let Some(&at) = contact_at.get(&(tx, ty, port.side.opposite())) {
                let node = contacts[at].0;
                machine_flows.push((node, mf.entity, port.item_id, port.is_output));
                if !machines_at[node].contains(&mf.entity) {
                    machines_at[node].push(mf.entity);
                }
            }
        }
    }
    let mut boundary: Vec<(usize, usize, f64, bool)> = Vec::new();
    for (ports, is_input) in [(&bp.inputs, true), (&bp.outputs, false)] {
        for port in ports.iter() {
            if !port.is_fluid || !port.has_offset {
                continue;
            }
            let (dir, tx, ty) = match port.side {
                PortSide::Top => (CardinalDir::N, port.offset_tile, 0),
                PortSide::Right => (CardinalDir::E, bp.width - 1, port.offset_tile),
                PortSide::Bottom => (CardinalDir::S, port.offset_tile, bp.height - 1),
                PortSide::Left => (CardinalDir::W, 0, port.offset_tile),
            };
            if let Some(&at) = contact_at.get(&(tx, ty, dir)) {
                boundary.push((contacts[at].0, port.item_id, port.rate_per_sec, is_input));
            }
        }
    }

    let mut component: Vec<Option<usize>> = vec![None; nodes.len()];
    let mut segments = 0;
    for start in 0..nodes.len() {
        if component[start].is_some() {
            continue;
        }
        let mut span = nodes[start].span;
        let mut queue = vec![start];
        component[start] = Some(segments);
        let mut head = 0;
        while head < queue.len() {
            let node = queue[head];
            head += 1;
            let mut cover = |[l, t, r, b]: [i32; 4]| {
                span = [
                    span[0].min(l),
                    span[1].min(t),
                    span[2].max(r),
                    span[3].max(b),
                ];
            };
            cover(nodes[node].span);
            for &m in &machines_at[node] {
                cover(footprint(m));
            }
            for &next in &nodes[node].links {
                if component[next].is_none() {
                    component[next] = Some(segments);
                    queue.push(next);
                }
            }
        }
        segments += 1;
        let limit = bp.fluid_segment_limit;
        let (width, height) = (span[2] - span[0], span[3] - span[1]);
        if limit != 0.0 && !limit.is_nan() && (width as f64 > limit || height as f64 > limit) {
            let e = &bp.entities[nodes[start].entity];
            issues.push(Issue {
                code: IssueCode::ThroughputPipeSegment,
                entity: e.id,
                tx: e.tx,
                ty: e.ty,
                aux: [width, height, -1],
                floats: [limit, 0.0],
            });
        }
    }
    if pumps.is_empty() {
        return;
    }
    let segment = |node: usize| component[node].expect("every node has a segment");

    let mut flows: Vec<(usize, Vec<SegmentFlow>)> = Vec::new();
    let mut add_flow = |node: usize, item: usize, source: bool, rate: f64| {
        if rate.is_nan() || rate <= 0.0 {
            return;
        }
        let entry = (segment(node), source, rate);
        match flows.iter_mut().find(|(x, _)| *x == item) {
            Some((_, entries)) => entries.push(entry),
            None => flows.push((item, vec![entry])),
        }
    };
    for &(node, item, rate, is_input) in &boundary {
        add_flow(node, item, is_input, rate);
    }
    for &(node, machine, item, is_output) in &machine_flows {
        let rate = rates
            .get(&bp.entities[machine].id)
            .and_then(|r| {
                let list = if is_output { &r.output } else { &r.input };
                list.iter().find(|(x, _)| *x == item).map(|&(_, rate)| rate)
            })
            .unwrap_or(0.0);
        add_flow(node, item, is_output, rate);
    }

    let links: Vec<(usize, usize, usize, Option<f64>)> = pumps
        .iter()
        .map(|&(input, output, capacity)| {
            (
                segment(input),
                segment(output),
                nodes[input].entity,
                capacity,
            )
        })
        .collect();
    let mut reported: HashSet<i32> = HashSet::new();
    for (item, entries) in &flows {
        let solve = |limited: bool| {
            let mut network = Capacity::new();
            let ids: Vec<usize> = (0..segments).map(|_| network.add_node()).collect();
            let mut max_rate = 0.0;
            for &(_, _, rate) in entries {
                max_rate += rate;
            }
            for &(segment, source, rate) in entries {
                if source {
                    network.connect(Capacity::SOURCE, ids[segment], rate);
                } else {
                    network.connect(ids[segment], Capacity::SINK, rate);
                }
            }
            for &(from, to, _, capacity) in &links {
                let capacity = if limited {
                    capacity.unwrap_or(max_rate)
                } else {
                    max_rate
                };
                network.connect(ids[from], ids[to], capacity);
            }
            let (total, reachable) = network.solve_reachable();
            (total, reachable, ids)
        };
        let (limited, reachable, ids) = solve(true);
        let (required, _, _) = solve(false);
        if limited + EPSILON >= required {
            continue;
        }
        for &(from, to, entity, capacity) in &links {
            let e = &bp.entities[entity];
            let Some(capacity) = capacity else { continue };
            if reported.contains(&e.id) || !reachable[ids[from]] || reachable[ids[to]] {
                continue;
            }
            reported.insert(e.id);
            issues.push(Issue {
                code: IssueCode::ThroughputPump,
                entity: e.id,
                tx: e.tx,
                ty: e.ty,
                aux: [*item as i32, -1, -1],
                floats: [capacity, required - limited],
            });
        }
    }
}

/// The validation domains (`validationDomains`): the blocks of a composed factory in their own tiles, or the whole
/// blueprint.
fn domains(bp: &BlueprintInput) -> Vec<Domain<'_>> {
    if !bp.is_compact {
        let mut ents = view(bp, 0..bp.entities.len(), 0, 0);
        let slots = assign_slots(&mut ents);
        let port = |p: &crate::format::PortInput, key: i32| DomainPort {
            port: Port {
                is_fluid: p.is_fluid,
                has_offset: p.has_offset,
                side: p.side,
                offset: p.offset_tile,
                item: p.item_id,
            },
            rate: p.rate_per_sec,
            key,
        };
        let domain = &bp.domains[0];
        return vec![Domain {
            v: View {
                ents,
                slots,
                width: bp.width,
                height: bp.height,
                inputs: Vec::new(),
                outputs: Vec::new(),
                domain: -1,
            },
            inputs: bp
                .inputs
                .iter()
                .zip(&bp.input_port_keys)
                .map(|(p, &key)| port(p, key))
                .collect(),
            outputs: bp.outputs.iter().map(|p| port(p, p.port_id_key)).collect(),
            production: &domain.production,
            furnace_recipe: domain.furnace_recipe_id,
            lab_recipe: domain.lab_recipe_id,
        }];
    }
    let block_ports = ports_by_domain(bp);
    bp.domains
        .iter()
        .zip(&bp.blocks)
        .zip(domains_entities(bp))
        .enumerate()
        .map(|(d, ((domain, block), members))| {
            let mut ents = view(bp, members.into_iter(), block.tx, block.ty);
            let slots = assign_slots(&mut ents);
            let spec = |p: &crate::format::BlockPortFull| {
                let (lx, ly) = (p.tx - block.tx, p.ty - block.ty);
                DomainPort {
                    port: Port {
                        is_fluid: p.is_fluid,
                        has_offset: true,
                        side: spec_side(p.side),
                        offset: if matches!(p.side, CardinalDir::N | CardinalDir::S) {
                            lx
                        } else {
                            ly
                        },
                        item: p.item_id,
                    },
                    rate: p.rate_per_sec,
                    key: p.port_key,
                }
            };
            let ports = block_ports[d].iter().copied();
            Domain {
                v: View {
                    ents,
                    slots,
                    width: block.width,
                    height: block.height,
                    inputs: Vec::new(),
                    outputs: Vec::new(),
                    domain: d as i32,
                },
                inputs: ports.clone().filter(|p| p.is_input).map(spec).collect(),
                outputs: ports.filter(|p| !p.is_input).map(spec).collect(),
                production: &domain.production,
                furnace_recipe: domain.furnace_recipe_id,
                lab_recipe: domain.lab_recipe_id,
            }
        })
        .collect()
}

/// `ThroughputValidationRule.validate`. Output: `[issues, …ISSUE_INTS per issue]` and two floats per issue.
pub fn validate_throughput(bp: &BlueprintInput) -> ValidatorOutput {
    let mut world = HashMap::with_capacity(bp.entities.len());
    for (idx, e) in bp.entities.iter().enumerate() {
        world.insert(e.id, idx);
    }
    let mut checker = Checker {
        bp,
        beacons: BeaconIndex::new(&bp.beacons),
        world,
        issues: Vec::new(),
        planned_rates: HashMap::new(),
    };
    for domain in domains(bp) {
        checker.domain(&domain);
    }
    let Checker {
        mut issues,
        planned_rates,
        ..
    } = checker;
    fluid_capacity(bp, &planned_rates, &mut issues);

    let mut ints = Vec::with_capacity(1 + issues.len() * ISSUE_INTS);
    let mut floats = Vec::with_capacity(issues.len() * 2);
    ints.push(issues.len() as i32);
    for i in &issues {
        ints.extend_from_slice(&[
            i.code as i32,
            i.entity,
            i.tx,
            i.ty,
            i.aux[0],
            i.aux[1],
            i.aux[2],
        ]);
        floats.extend_from_slice(&i.floats);
    }
    ValidatorOutput { ints, floats }
}
