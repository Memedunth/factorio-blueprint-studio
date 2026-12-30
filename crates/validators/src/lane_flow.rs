//! Port of `LaneFlowValidationRule` (`packages/engine/src/validators/laneFlowRule.ts`).

use crate::format::{
    BlueprintInput, EntityRole, IssueCode, PortInput, PortSide, Severity, ValidatorOutput,
};
use crate::machines::{
    domains_entities, entity_effects, entity_retains, resolve_machine_recipe, BeaconIndex, Rates,
};
use crate::network::{
    build_lane_network, lane_from_side, LaneEdge, LaneMapping, LaneNetwork, LaneNode, NodeKind,
    TileMap,
};
use crate::rate_limiter::detect_belt_rate_limits;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap};

const EPSILON: f64 = 1e-6;
const MAX_ITERATIONS: usize = 32;
const CONVERGENCE: f64 = 1e-7;
const LANE_LIMIT_TOLERANCE: f64 = 0.01;
const GATE_ROUNDING: f64 = 0.001;
const BUSY_LANE_SHARE: f64 = 0.63;
const BUSY_LANE_SWING_RATE: f64 = 1.0;
const BUSY_LANE_ARM_SHARE: f64 = 0.44;

#[inline]
fn lane_limit(node: &LaneNode) -> f64 {
    if node.kind == NodeKind::Splitter {
        node.capacity
    } else {
        node.capacity / 2.0
    }
}

#[inline]
fn busy_lane_transfer_rate(belt_ips: f64, direct_ips: f64) -> f64 {
    belt_ips.min(BUSY_LANE_SWING_RATE.max(BUSY_LANE_ARM_SHARE * direct_ips))
}

struct MachineFlow {
    entity_idx: usize,
    entity_id: i32,
    input: Rates,
    output: Rates,
    capacity: Rates,
    output_capacity: Rates,
    domain: usize,
    recipe_id: usize,
}

struct DropEntry {
    lane: usize,
    item_id: usize,
    rate: f64,
    arm_entity_idx: usize,
}

struct PickupEntry {
    consumer_idx: usize,
    near: usize,
}

#[derive(Clone)]
struct RecordedIssue {
    code: IssueCode,
    severity: Severity,
    entity_id: i32,
    tx: i32,
    ty: i32,
    aux0: i32,
    aux1: i32,
    extra: Vec<i32>,
    floats: [f64; 4],
}

fn port_node(port: &PortInput, bp: &BlueprintInput, by_tile: &TileMap<usize>) -> Option<usize> {
    if port.is_fluid || !port.has_offset {
        return None;
    }
    let offset = port.offset_tile;
    let (tx, ty) = match port.side {
        PortSide::Left => (0, offset),
        PortSide::Right => (bp.width - 1, offset),
        PortSide::Top => (offset, 0),
        PortSide::Bottom => (offset, bp.height - 1),
    };
    by_tile.get(tx, ty)
}

fn build_machine_flows(bp: &BlueprintInput) -> (Vec<MachineFlow>, BTreeMap<i32, usize>, bool) {
    let mut machines = Vec::new();
    let mut by_entity_id = BTreeMap::new();
    let mut has_plan = false;
    let members = domains_entities(bp);
    let beacons = BeaconIndex::new(&bp.beacons);

    for (domain_idx, domain) in bp.domains.iter().enumerate() {
        if !domain.production.is_empty() {
            has_plan = true;
        }
        let mut plans_by_recipe: BTreeMap<usize, usize> = BTreeMap::new();
        for (p_idx, p) in domain.production.iter().enumerate() {
            plans_by_recipe.insert(p.recipe_id, p_idx);
        }

        let mut total_in: BTreeMap<usize, Rates> = BTreeMap::new();
        let mut total_out: BTreeMap<usize, Rates> = BTreeMap::new();
        let mut local: Vec<MachineFlow> = Vec::new();

        for &entity_idx in &members[domain_idx] {
            let entity = &bp.entities[entity_idx];
            let Some(recipe_id) =
                resolve_machine_recipe(entity, domain.furnace_recipe_id, domain.lab_recipe_id)
            else {
                continue;
            };
            let recipe = &bp.recipes[recipe_id];
            let (crafting_speed, productivity) = entity_effects(entity, &beacons);
            let crafts = crafting_speed / recipe.craft_time_sec;
            let prod = if recipe.allow_productivity {
                productivity
            } else {
                0.0
            };

            let mut input = Rates::default();
            for ing in &recipe.ingredients {
                if !ing.is_fluid {
                    input.add(ing.item_id, crafts * ing.amount);
                }
            }
            if entity.aux1 >= 0 && entity.fuel_per_sec > 0.0 {
                input.add(entity.aux1 as usize, entity.fuel_per_sec);
            }
            let capacity = input.clone();

            let mut output = Rates::default();
            if !entity_retains(entity) {
                for res in &recipe.results {
                    if !res.is_fluid {
                        let amt = res.amount
                            + (res.amount - res.ignored_by_productivity).max(0.0) * prod.min(3.0);
                        output.add(res.item_id, crafts * amt);
                    }
                }
            }
            let output_capacity = output.clone();

            let tin = total_in.entry(recipe_id).or_default();
            for &(item_id, rate) in &input.entries {
                tin.add(item_id, rate);
            }
            let tout = total_out.entry(recipe_id).or_default();
            for &(item_id, rate) in &output.entries {
                tout.add(item_id, rate);
            }

            local.push(MachineFlow {
                entity_idx,
                entity_id: entity.id,
                input,
                output,
                capacity,
                output_capacity,
                domain: domain_idx,
                recipe_id,
            });
        }

        for mut flow in local {
            let plan = plans_by_recipe
                .get(&flow.recipe_id)
                .map(|&idx| &domain.production[idx]);
            if let Some(tin) = total_in.get(&flow.recipe_id) {
                for (item_id, rate) in &mut flow.input.entries {
                    if let Some(target) = plan
                        .and_then(|p| p.inputs.iter().find(|e| e.item_id == *item_id))
                        .map(|e| e.rate_per_sec)
                    {
                        let sum = tin.get(*item_id);
                        if sum > 0.0 {
                            *rate = *rate * target / sum;
                        }
                    }
                }
            }
            if let Some(tout) = total_out.get(&flow.recipe_id) {
                for (item_id, rate) in &mut flow.output.entries {
                    if let Some(target) = plan
                        .and_then(|p| p.outputs.iter().find(|e| e.item_id == *item_id))
                        .map(|e| e.rate_per_sec)
                    {
                        let sum = tout.get(*item_id);
                        if sum > 0.0 {
                            *rate = *rate * target / sum;
                        }
                    }
                }
            }
            let idx = machines.len();
            by_entity_id.insert(flow.entity_id, idx);
            machines.push(flow);
        }
    }

    (machines, by_entity_id, has_plan)
}

struct ItemNetwork<'a> {
    item_id: usize,
    order: Vec<usize>, // global node indices
    edges: Vec<&'a LaneEdge>,
    consumers: Vec<usize>,      // machine indices
    sources: Vec<(usize, f64)>, // (global node idx, rate)
    splitters: bool,
    /// Local edge indices leaving and entering each local node, in `edges` order: `links.list[links.start[ln]..]`.
    out_links: Links,
    in_links: Links,
}

/// Adjacency of one network in compressed rows: the sweep repeats up to `MAX_ITERATIONS` times per network, so the
/// lists are built once instead of on every sweep.
#[derive(Default)]
struct Links {
    start: Vec<usize>,
    list: Vec<usize>,
}

impl Links {
    /// Rows of `nodes` local nodes from `(node, edge)` pairs in edge order; each row keeps that order.
    fn build(nodes: usize, pairs: impl Iterator<Item = (usize, usize)> + Clone) -> Links {
        let mut start = vec![0usize; nodes + 1];
        for (node, _) in pairs.clone() {
            start[node + 1] += 1;
        }
        for node in 0..nodes {
            start[node + 1] += start[node];
        }
        let mut next = start.clone();
        let mut list = vec![0usize; start[nodes]];
        for (node, edge) in pairs {
            list[next[node]] = edge;
            next[node] += 1;
        }
        Links { start, list }
    }

    #[inline]
    fn of(&self, node: usize) -> &[usize] {
        &self.list[self.start[node]..self.start[node + 1]]
    }
}

struct NetSweepResult {
    arrivals: Vec<[f64; 2]>,
    used: Vec<[f64; 2]>,
    consumed: Vec<[f64; 2]>,
    used_on_edge: Vec<[f64; 2]>,
    remaining: Vec<f64>,
}

struct SimResult {
    arrivals: Vec<[Rates; 2]>,
    used: Vec<Rates>,
    loads: Vec<[Rates; 2]>,
    remaining: Vec<Rates>,
}

/// Whether the mixed items of a lane part on filtered splitters before anything takes them. Every tile of a mixed belt
/// asks, so the answers are kept: outside belt loops they do not depend on the way there (`topo_pos` leaves out the
/// loops and what follows them, and nothing there leads back).
struct Separation<'a> {
    nodes: &'a [LaneNode],
    outgoing: &'a [Vec<&'a LaneEdge>],
    pickups: &'a [Vec<PickupEntry>],
    port_items: &'a [Option<usize>],
    topo_pos: &'a [Option<usize>],
    /// The distinct item lists asked for; the walk and the answers name them by number.
    lists: Vec<Vec<usize>>,
    list_numbers: HashMap<Vec<usize>, usize>,
    /// Nodes of a loop on the current way.
    seen: Vec<bool>,
    /// Answers by node with the list asked for.
    known: Vec<Vec<(usize, bool)>>,
}

/// A node on the current way: the list it carries and the number of its branches asked so far.
struct Step {
    node: usize,
    list: usize,
    asked: usize,
}

enum Branch {
    /// The next node to ask, with the list that goes there.
    Ask(usize, usize),
    /// Every branch parts.
    Parted,
    /// The splitter has no way out for some of the items.
    Stuck,
}

impl<'a> Separation<'a> {
    fn new(
        nodes: &'a [LaneNode],
        outgoing: &'a [Vec<&'a LaneEdge>],
        pickups: &'a [Vec<PickupEntry>],
        port_items: &'a [Option<usize>],
        topo_pos: &'a [Option<usize>],
    ) -> Self {
        Self {
            nodes,
            outgoing,
            pickups,
            port_items,
            topo_pos,
            lists: Vec::new(),
            list_numbers: HashMap::new(),
            seen: vec![false; nodes.len()],
            known: vec![Vec::new(); nodes.len()],
        }
    }

    /// Depth first with the way on an explicit stack: a lane can stay mixed for more tiles than the call stack of
    /// WASM holds. All branches must part, so one that does not answers every question on the way.
    fn before_use(&mut self, start: usize, carried: &[usize]) -> bool {
        let list = self.number(carried);
        let mut way: Vec<Step> = Vec::new();
        let mut parts = self.enter(&mut way, start, list);
        while parts {
            let Some(step) = way.last_mut() else {
                return true;
            };
            match self.branch(step) {
                Branch::Ask(to, list) => parts = self.enter(&mut way, to, list),
                Branch::Parted => self.leave(&mut way, true),
                Branch::Stuck => parts = false,
            }
        }
        while !way.is_empty() {
            self.leave(&mut way, false);
        }
        false
    }

    fn number(&mut self, items: &[usize]) -> usize {
        if let Some(&list) = self.list_numbers.get(items) {
            return list;
        }
        let list = self.lists.len();
        self.lists.push(items.to_vec());
        self.list_numbers.insert(items.to_vec(), list);
        list
    }

    /// Answers at once, or puts the node on the way and returns `true` for the time being.
    fn enter(&mut self, way: &mut Vec<Step>, node: usize, list: usize) -> bool {
        if self.lists[list].len() <= 1 {
            return true;
        }
        let in_loop = self.topo_pos[node].is_none();
        if in_loop && self.seen[node] {
            return false;
        }
        if let Some(&(_, ok)) = self.known[node].iter().find(|&&(of, _)| of == list) {
            return ok;
        }
        if !self.pickups[node].is_empty()
            || self.port_items[node].is_some()
            || self.outgoing[node].is_empty()
        {
            return false;
        }
        self.seen[node] = in_loop;
        way.push(Step {
            node,
            list,
            asked: 0,
        });
        true
    }

    /// Takes the last node off the way with its answer.
    fn leave(&mut self, way: &mut Vec<Step>, ok: bool) {
        let Some(Step { node, list, .. }) = way.pop() else {
            return;
        };
        if self.topo_pos[node].is_none() {
            self.seen[node] = false;
        } else {
            self.known[node].push((list, ok));
        }
    }

    /// The next branch of the node: each link, or the two halves of a filtered splitter.
    fn branch(&mut self, step: &mut Step) -> Branch {
        let (node, links) = (&self.nodes[step.node], &self.outgoing[step.node]);
        let (Some(filter), Some(prio_half)) = (node.filter_item_id, node.output_priority) else {
            let Some(link) = links.get(step.asked) else {
                return Branch::Parted;
            };
            step.asked += 1;
            return Branch::Ask(link.to, step.list);
        };
        while step.asked < 2 {
            let matched = step.asked == 0;
            step.asked += 1;
            let carried = self.lists[step.list].iter().copied();
            let items: Vec<usize> = carried.filter(|&id| (id == filter) == matched).collect();
            if items.is_empty() {
                continue;
            }
            // The half must lead somewhere even with one item left.
            let half = if matched { prio_half } else { 1 - prio_half };
            return match links.iter().find(|l| l.half == Some(half)) {
                Some(link) => Branch::Ask(link.to, self.number(&items)),
                None => Branch::Stuck,
            };
        }
        Branch::Parted
    }
}

struct Reporter<'a> {
    entities: &'a [crate::format::EntityInput],
    issues: Vec<RecordedIssue>,
    reported: BTreeSet<String>,
}

impl<'a> Reporter<'a> {
    fn new(entities: &'a [crate::format::EntityInput]) -> Self {
        Self {
            entities,
            issues: Vec::new(),
            reported: BTreeSet::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn report(
        &mut self,
        code: IssueCode,
        severity: Severity,
        entity_idx: usize,
        aux0: i32,
        aux1: i32,
        extra: Vec<i32>,
        floats: [f64; 4],
        dedupe: String,
    ) {
        if self.reported.insert(dedupe) {
            let e = &self.entities[entity_idx];
            self.issues.push(RecordedIssue {
                code,
                severity,
                entity_id: e.id,
                tx: e.tx,
                ty: e.ty,
                aux0,
                aux1,
                extra,
                floats,
            });
        }
    }
}

/// What one run of the analysis returns.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Wanted {
    Issues,
    Tiles,
    /// The issues, and the tile flows as well when an issue is an error: a composer reads the flows of a rejected
    /// blueprint (`LaneFlowValidationRule.flowAt`), and they come from the same simulation.
    IssuesAndTilesOnError,
}

/// Issues and output port lanes of the rule.
pub fn validate_lane_flow(bp: &BlueprintInput) -> ValidatorOutput {
    analyse(bp, Wanted::Issues).0
}

/// Stationary flows of the same analysis by belt tile, what `LaneFlowValidationRule.flowAt` answers from: per tile
/// `[tx, ty, n, item × n]` and `[arrived, used] × n`. Tiles outside the simulation (belt loops) are left out.
pub fn lane_flow_tiles(bp: &BlueprintInput) -> ValidatorOutput {
    analyse(bp, Wanted::Tiles).0
}

/// [`validate_lane_flow`] and, when one of its issues is an error, [`lane_flow_tiles`] of the same simulation; both
/// outputs are those of the separate calls.
pub fn validate_lane_flow_with_tiles(
    bp: &BlueprintInput,
) -> (ValidatorOutput, Option<ValidatorOutput>) {
    analyse(bp, Wanted::IssuesAndTilesOnError)
}

/// Per tile `[tx, ty, n, item × n]` and `[arrived, used] × n` of [`lane_flow_tiles`]; items in ascending order.
fn tile_output(
    order: &[usize],
    nodes: &[LaneNode],
    by_tile: &TileMap<usize>,
    run: &SimResult,
) -> ValidatorOutput {
    let mut ints = Vec::new();
    let mut floats = Vec::new();
    let mut items: Vec<usize> = Vec::new();
    for &n_idx in order {
        let [right, left] = &run.arrivals[n_idx];
        let used = &run.used[n_idx];
        items.clear();
        for rates in [right, left, used] {
            items.extend(rates.entries.iter().map(|&(item_id, _)| item_id));
        }
        items.sort_unstable();
        items.dedup();
        for &(tx, ty) in &nodes[n_idx].halves {
            if by_tile.get(tx, ty) != Some(n_idx) {
                continue;
            }
            ints.extend([tx, ty, items.len() as i32]);
            ints.extend(items.iter().map(|&item_id| item_id as i32));
            for &item_id in &items {
                floats.push(right.get(item_id) + left.get(item_id));
                floats.push(used.get(item_id));
            }
        }
    }
    ValidatorOutput { ints, floats }
}

fn analyse(bp: &BlueprintInput, wanted: Wanted) -> (ValidatorOutput, Option<ValidatorOutput>) {
    let network = build_lane_network(bp);
    let LaneNetwork {
        nodes,
        edges,
        by_tile,
    } = &network;
    let num_nodes = nodes.len();
    if num_nodes == 0 {
        if wanted == Wanted::Tiles {
            return (
                ValidatorOutput {
                    ints: Vec::new(),
                    floats: Vec::new(),
                },
                None,
            );
        }
        return (
            ValidatorOutput {
                ints: vec![0, 0],
                floats: vec![0.0, 0.0],
            },
            None,
        );
    }

    let mut reporter = Reporter::new(&bp.entities);

    let gates = detect_belt_rate_limits(bp);
    let (machines, machine_by_id, has_plan) = build_machine_flows(bp);

    let mut tile_coords = Vec::new();
    for e in &bp.entities {
        for dx in 0..e.width {
            for dy in 0..e.height {
                tile_coords.push((e.tx + dx, e.ty + dy));
            }
        }
    }
    let mut tiles: TileMap<usize> = TileMap::from_bounds(tile_coords.into_iter());
    for (idx, e) in bp.entities.iter().enumerate() {
        for dx in 0..e.width {
            for dy in 0..e.height {
                tiles.insert(e.tx + dx, e.ty + dy, idx);
            }
        }
    }

    let mut arm_indices: Vec<usize> = (0..bp.entities.len())
        .filter(|&idx| bp.entities[idx].role == EntityRole::Inserter)
        .collect();
    arm_indices.sort_by_key(|&idx| bp.entities[idx].id);

    struct UnloaderArm {
        arm_entity_idx: usize,
        node: Option<usize>,
        capacity: f64,
    }

    let mut drops: Vec<Vec<DropEntry>> = (0..num_nodes).map(|_| Vec::new()).collect();
    let mut pickups: Vec<Vec<PickupEntry>> = (0..num_nodes).map(|_| Vec::new()).collect();
    let mut direct_supply: Vec<Vec<usize>> = vec![Vec::new(); machines.len()];
    let mut belt_demand: Vec<Option<Rates>> = vec![None; machines.len()];
    let mut belt_demand_order: Vec<usize> = Vec::new();
    let mut unloaders: Vec<Vec<UnloaderArm>> = (0..machines.len()).map(|_| Vec::new()).collect();
    let mut unloaders_order: Vec<usize> = Vec::new();

    for &arm_idx in &arm_indices {
        let arm = &bp.entities[arm_idx];
        let (dx, dy) = arm.dir.step();
        let reach = arm.aux0;
        let Some(pickup_e_idx) = tiles.get(arm.tx + reach * dx, arm.ty + reach * dy) else {
            continue;
        };
        let Some(drop_e_idx) = tiles.get(arm.tx - reach * dx, arm.ty - reach * dy) else {
            continue;
        };
        let pickup_e = &bp.entities[pickup_e_idx];
        let drop_e = &bp.entities[drop_e_idx];
        let producer = machine_by_id.get(&pickup_e.id).copied();
        let consumer = machine_by_id.get(&drop_e.id).copied();
        let belt_cap = arm.belt_ips;
        if let (Some(p_idx), Some(c_idx)) = (producer, consumer) {
            for &(item_id, _) in &machines[p_idx].output.entries {
                if !direct_supply[c_idx].contains(&item_id) {
                    direct_supply[c_idx].push(item_id);
                }
            }
        }
        if let Some(p_idx) = producer {
            let node = if consumer.is_some() {
                None
            } else {
                by_tile.get(drop_e.tx, drop_e.ty)
            };
            let cap = if consumer.is_some() {
                arm.direct_ips
            } else {
                belt_cap
            };
            if unloaders[p_idx].is_empty() {
                unloaders_order.push(p_idx);
            }
            unloaders[p_idx].push(UnloaderArm {
                arm_entity_idx: arm_idx,
                node,
                capacity: cap,
            });
        }
        if let Some(c_idx) = consumer {
            if let Some(n_idx) = by_tile.get(pickup_e.tx, pickup_e.ty) {
                if nodes[n_idx].kind != NodeKind::Splitter {
                    if !pickups[n_idx].iter().any(|p| p.consumer_idx == c_idx) {
                        pickups[n_idx].push(PickupEntry {
                            consumer_idx: c_idx,
                            near: lane_from_side(arm.dir, nodes[n_idx].dir),
                        });
                    }
                    if belt_demand[c_idx].is_none() {
                        belt_demand[c_idx] = Some(machines[c_idx].input.clone());
                        belt_demand_order.push(c_idx);
                    }
                }
            }
        }
    }

    for &c_idx in &belt_demand_order {
        if let Some(demand) = &mut belt_demand[c_idx] {
            for &item_id in &direct_supply[c_idx] {
                demand.remove(item_id);
            }
        }
    }

    for &p_idx in &unloaders_order {
        let arms = &unloaders[p_idx];
        let total_cap: f64 = arms.iter().map(|a| a.capacity).sum();
        if total_cap == 0.0 {
            continue;
        }
        for arm in arms {
            let Some(n_idx) = arm.node else {
                continue;
            };
            if nodes[n_idx].kind == NodeKind::Splitter {
                continue;
            }
            let lane = lane_from_side(bp.entities[arm.arm_entity_idx].dir, nodes[n_idx].dir);
            for &(item_id, rate) in &machines[p_idx].output.entries {
                drops[n_idx].push(DropEntry {
                    lane,
                    item_id,
                    rate: rate * arm.capacity / total_cap,
                    arm_entity_idx: arm.arm_entity_idx,
                });
            }
        }
    }

    let mut outgoing: Vec<Vec<&LaneEdge>> = (0..num_nodes).map(|_| Vec::new()).collect();
    let mut incoming: Vec<Vec<&LaneEdge>> = (0..num_nodes).map(|_| Vec::new()).collect();
    let mut indegree: Vec<usize> = vec![0; num_nodes];

    for edge in edges {
        outgoing[edge.from].push(edge);
        incoming[edge.to].push(edge);
        indegree[edge.to] += 1;
        if edge.unmodeled {
            let to_node = &nodes[edge.to];
            reporter.report(
                IssueCode::LaneUnmodeledSideload,
                Severity::Warning,
                to_node.entity_idx,
                -1,
                -1,
                Vec::new(),
                [0.0; 4],
                format!("unmodeled:{}", to_node.id),
            );
        }
    }

    let mut order: Vec<usize> = Vec::with_capacity(num_nodes);
    let mut ready: BinaryHeap<Reverse<usize>> = BinaryHeap::new();
    for (idx, &deg) in indegree.iter().enumerate() {
        if deg == 0 {
            ready.push(Reverse(idx));
        }
    }
    while let Some(Reverse(n_idx)) = ready.pop() {
        order.push(n_idx);
        for edge in &outgoing[n_idx] {
            indegree[edge.to] -= 1;
            if indegree[edge.to] == 0 {
                ready.push(Reverse(edge.to));
            }
        }
    }
    if order.len() < num_nodes {
        if let Some((idx, _)) = indegree.iter().enumerate().find(|(_, &deg)| deg > 0) {
            let looped = &nodes[idx];
            reporter.report(
                IssueCode::LaneCycle,
                Severity::Warning,
                looped.entity_idx,
                -1,
                -1,
                Vec::new(),
                [0.0; 4],
                "cycle".to_string(),
            );
        }
    }

    let mut port_items: Vec<Option<usize>> = vec![None; num_nodes];
    for port in &bp.outputs {
        if let Some(n_idx) = port_node(port, bp, by_tile) {
            port_items[n_idx] = Some(port.item_id);
        }
    }

    let mut port_caps: Vec<Option<Rates>> = vec![None; num_nodes];
    let mut port_cap_nodes: Vec<usize> = Vec::new();
    for block_port in &bp.block_ports {
        let Some(n_idx) = by_tile.get(block_port.tx, block_port.ty) else {
            continue;
        };
        if port_caps[n_idx].is_none() {
            port_caps[n_idx] = Some(Rates::default());
            port_cap_nodes.push(n_idx);
        }
        port_caps[n_idx]
            .as_mut()
            .unwrap()
            .add(block_port.item_id, block_port.rate_per_sec);
    }

    let mut cap_lane: Vec<Option<usize>> = vec![None; num_nodes];
    // The walk that last passed each node, by its number.
    let mut walked: Vec<usize> = vec![0; num_nodes];
    for (walk, &start_idx) in (1..).zip(&port_cap_nodes) {
        let caps = port_caps[start_idx].as_ref().unwrap();
        let mut near = [0.0_f64; 2];
        let mut cur = Some(start_idx);
        while let Some(c) = cur {
            if walked[c] == walk || nodes[c].kind == NodeKind::Splitter {
                break;
            }
            walked[c] = walk;
            for p in &pickups[c] {
                if let Some(demand) = &belt_demand[p.consumer_idx] {
                    for &(item_id, _) in &caps.entries {
                        near[p.near] += demand.get(item_id);
                    }
                }
            }
            let links = &outgoing[c];
            cur = if links.len() == 1 && links[0].mapping == LaneMapping::Keep {
                Some(links[0].to)
            } else {
                None
            };
        }
        if (near[0] - near[1]).abs() > EPSILON {
            cap_lane[start_idx] = Some(if near[0] > near[1] { 0 } else { 1 });
        }
    }

    // Build per-item disconnected-component networks ordered by item_locale_rank.
    let mut topo_pos: Vec<Option<usize>> = vec![None; num_nodes];
    for (pos, &n_idx) in order.iter().enumerate() {
        topo_pos[n_idx] = Some(pos);
    }

    let mut sources_of: Vec<Vec<(usize, f64)>> = vec![Vec::new(); bp.num_items];
    for (n_idx, list) in drops.iter().enumerate() {
        for d in list {
            sources_of[d.item_id].push((n_idx, 0.0));
        }
    }
    for port in &bp.inputs {
        if let Some(n_idx) = port_node(port, bp, by_tile) {
            sources_of[port.item_id].push((n_idx, port.rate_per_sec));
        }
    }

    let mut item_order: Vec<usize> = (0..bp.num_items)
        .filter(|&id| !sources_of[id].is_empty())
        .collect();
    item_order.sort_by_key(|&id| bp.item_locale_rank[id]);

    let mut networks: Vec<ItemNetwork<'_>> = Vec::new();
    let mut in_reach = vec![false; num_nodes];
    let mut parent = vec![0usize; num_nodes];
    let mut reach_nodes: Vec<usize> = Vec::new();
    let mut root_to_part: Vec<Option<usize>> = vec![None; num_nodes];

    let find_root = |parent: &mut [usize], mut x: usize| -> usize {
        while parent[x] != x {
            let up = parent[parent[x]];
            parent[x] = up;
            x = up;
        }
        x
    };

    for item_id in item_order {
        let srcs = &sources_of[item_id];
        reach_nodes.clear();
        let mut stack: Vec<usize> = srcs.iter().map(|&(n, _)| n).collect();
        while let Some(n) = stack.pop() {
            if in_reach[n] || topo_pos[n].is_none() {
                continue;
            }
            in_reach[n] = true;
            parent[n] = n;
            reach_nodes.push(n);
            for edge in &outgoing[n] {
                stack.push(edge.to);
            }
        }
        for &n in &reach_nodes {
            for edge in &outgoing[n] {
                if in_reach[edge.to] {
                    let rx = find_root(&mut parent, n);
                    let ry = find_root(&mut parent, edge.to);
                    if rx != ry {
                        if topo_pos[rx].unwrap() < topo_pos[ry].unwrap() {
                            parent[ry] = rx;
                        } else {
                            parent[rx] = ry;
                        }
                    }
                }
            }
        }

        let mut pickup_node: BTreeMap<usize, usize> = BTreeMap::new();
        for &n in &reach_nodes {
            for p in &pickups[n] {
                if !belt_demand[p.consumer_idx]
                    .as_ref()
                    .is_some_and(|d| d.contains(item_id))
                {
                    continue;
                }
                if let Some(&other) = pickup_node.get(&p.consumer_idx) {
                    let rx = find_root(&mut parent, other);
                    let ry = find_root(&mut parent, n);
                    if rx != ry {
                        if topo_pos[rx].unwrap() < topo_pos[ry].unwrap() {
                            parent[ry] = rx;
                        } else {
                            parent[rx] = ry;
                        }
                    }
                } else {
                    pickup_node.insert(p.consumer_idx, n);
                }
            }
        }

        reach_nodes.sort_by_key(|&n| topo_pos[n].unwrap());
        let mut local_parts: Vec<ItemNetwork<'_>> = Vec::new();
        for &n in &reach_nodes {
            let r = find_root(&mut parent, n);
            let p_idx = if let Some(idx) = root_to_part[r] {
                idx
            } else {
                let idx = local_parts.len();
                root_to_part[r] = Some(idx);
                local_parts.push(ItemNetwork {
                    item_id,
                    order: Vec::new(),
                    edges: Vec::new(),
                    consumers: Vec::new(),
                    sources: Vec::new(),
                    splitters: false,
                    out_links: Links::default(),
                    in_links: Links::default(),
                });
                idx
            };
            let part = &mut local_parts[p_idx];
            part.order.push(n);
            if nodes[n].kind == NodeKind::Splitter {
                part.splitters = true;
            }
            for &edge in &outgoing[n] {
                if in_reach[edge.to] {
                    part.edges.push(edge);
                }
            }
        }
        for (&consumer_idx, &n) in &pickup_node {
            let r = find_root(&mut parent, n);
            let p_idx = root_to_part[r].unwrap();
            local_parts[p_idx].consumers.push(consumer_idx);
        }
        for &(n, rate) in srcs {
            if rate > 0.0 && in_reach[n] {
                let r = find_root(&mut parent, n);
                let p_idx = root_to_part[r].unwrap();
                local_parts[p_idx].sources.push((n, rate));
            }
        }
        for &n in &reach_nodes {
            in_reach[n] = false;
            root_to_part[n] = None;
        }
        networks.extend(local_parts);
    }

    let mut local_of = vec![usize::MAX; num_nodes];
    for net in &mut networks {
        for (li, &gn) in net.order.iter().enumerate() {
            local_of[gn] = li;
        }
        let ends = |pick: fn(&LaneEdge) -> usize| {
            let local_of = &local_of;
            net.edges
                .iter()
                .enumerate()
                .map(move |(le, edge)| (local_of[pick(edge)], le))
        };
        let out_links = Links::build(net.order.len(), ends(|edge| edge.from));
        let in_links = Links::build(net.order.len(), ends(|edge| edge.to));
        net.out_links = out_links;
        net.in_links = in_links;
        for &gn in &net.order {
            local_of[gn] = usize::MAX;
        }
    }

    let mut global_to_local: Vec<usize> = vec![usize::MAX; num_nodes];
    let mut consumer_to_local: Vec<usize> = vec![usize::MAX; machines.len()];

    let sweep_net = |limit: bool,
                     pulls: &[[f64; 2]],
                     net: &ItemNetwork<'_>,
                     global_to_local: &mut [usize],
                     consumer_to_local: &mut [usize]|
     -> NetSweepResult {
        let n_cnt = net.order.len();
        let e_cnt = net.edges.len();
        for (li, &gn) in net.order.iter().enumerate() {
            global_to_local[gn] = li;
        }
        for (lc, &gc) in net.consumers.iter().enumerate() {
            consumer_to_local[gc] = lc;
        }

        let mut incoming_lanes = vec![[0.0_f64; 2]; n_cnt];
        for &(gn, rate) in &net.sources {
            if rate > 0.0 {
                let ln = global_to_local[gn];
                incoming_lanes[ln][0] += rate / 2.0;
                incoming_lanes[ln][1] += rate / 2.0;
            }
        }

        let mut arrivals = vec![[0.0_f64; 2]; n_cnt];
        let mut offered: Vec<Option<[f64; 2]>> = vec![None; n_cnt];
        let mut consumed = vec![[0.0_f64; 2]; n_cnt];
        let mut sent = vec![[0.0_f64; 2]; e_cnt];
        let mut remaining: Vec<f64> = net
            .consumers
            .iter()
            .map(|&c_idx| belt_demand[c_idx].as_ref().unwrap().get(net.item_id))
            .collect();

        for (ln, &gn) in net.order.iter().enumerate() {
            let mut lanes = incoming_lanes[ln];
            for d in &drops[gn] {
                if d.item_id == net.item_id && d.rate > 0.0 {
                    lanes[d.lane] += d.rate;
                }
            }
            let node = &nodes[gn];
            let half = lane_limit(node);
            let factors = if limit && half > 0.0 {
                [
                    (half / lanes[0].max(EPSILON)).min(1.0),
                    (half / lanes[1].max(EPSILON)).min(1.0),
                ]
            } else {
                [1.0, 1.0]
            };
            let limited = factors[0] < 1.0 || factors[1] < 1.0;
            let cap = port_caps[gn].as_ref().and_then(|c| {
                c.entries
                    .iter()
                    .find(|&&(id, _)| id == net.item_id)
                    .map(|&(_, v)| v)
            });
            let gate = if limit && node.kind == NodeKind::Belt {
                gates.get(&node.id).copied()
            } else {
                None
            };
            let carried = lanes[0] + lanes[1];
            let gated = gate.is_some_and(|g| carried - g > EPSILON.max(carried * GATE_ROUNDING));

            if limited || port_caps[gn].is_some() || gated {
                offered[ln] = Some(lanes);
            }
            if limited {
                lanes[0] *= factors[0];
                lanes[1] *= factors[1];
            }
            if gated {
                let g = gate.unwrap();
                let total = lanes[0] + lanes[1];
                if total > g + EPSILON {
                    lanes[0] = lanes[0] * g / total;
                    lanes[1] = lanes[1] * g / total;
                }
            }
            if let Some(c) = cap {
                let total = lanes[0] + lanes[1];
                if total > c {
                    if let Some(first) = cap_lane[gn] {
                        let kept = c.min(lanes[first]);
                        lanes[first] = kept;
                        lanes[1 - first] = c - kept;
                    } else {
                        lanes[0] = lanes[0] * c / total;
                        lanes[1] = lanes[1] * c / total;
                    }
                }
            }

            arrivals[ln] = lanes;
            let mut taken = [0.0_f64; 2];
            for p in &pickups[gn] {
                let lc = consumer_to_local[p.consumer_idx];
                if lc == usize::MAX {
                    continue;
                }
                let mut left = remaining[lc];
                for &idx in &[p.near, 1 - p.near] {
                    if left <= EPSILON {
                        break;
                    }
                    let available = lanes[idx];
                    if available <= EPSILON {
                        continue;
                    }
                    let amount = left.min(available);
                    lanes[idx] = available - amount;
                    if amount > 0.0 {
                        taken[idx] += amount;
                    }
                    left -= amount;
                }
                remaining[lc] = left;
            }
            consumed[ln] = taken;

            let links = net.out_links.of(ln);
            if node.kind == NodeKind::Splitter {
                let mut branches = [None::<usize>; 2];
                for &le in links {
                    if let Some(h) = net.edges[le].half {
                        if h < 2 && branches[h].is_none() {
                            branches[h] = Some(le);
                        }
                    }
                }
                let live_count = branches[0].is_some() as usize + branches[1].is_some() as usize;
                if live_count > 0 {
                    for lane in 0..2 {
                        let total = lanes[lane];
                        if total <= EPSILON {
                            continue;
                        }
                        let mut offer = [0.0_f64; 2];
                        let pull = [
                            branches[0].map_or(0.0, |le| pulls[le][lane]),
                            branches[1].map_or(0.0, |le| pulls[le][lane]),
                        ];
                        if live_count == 1 {
                            let h = if branches[0].is_some() { 0 } else { 1 };
                            offer[h] = total;
                        } else if let (Some(filter), Some(p_half)) =
                            (node.filter_item_id, node.output_priority)
                        {
                            let h = if net.item_id == filter {
                                p_half
                            } else {
                                1 - p_half
                            };
                            offer[h] = total;
                        } else if let Some(p_half) = node.output_priority {
                            offer[p_half] = total;
                            offer[1 - p_half] = (total - pull[p_half]).max(0.0);
                        } else {
                            offer[0] = (total / 2.0).max(total - pull[1]);
                            offer[1] = (total / 2.0).max(total - pull[0]);
                        }
                        for h in 0..2 {
                            if let Some(le) = branches[h] {
                                let rate = offer[h];
                                if rate > 0.0 {
                                    let edge = net.edges[le];
                                    let target_lane = match edge.mapping {
                                        LaneMapping::Keep => lane,
                                        LaneMapping::Lane(l) => l,
                                    };
                                    incoming_lanes[global_to_local[edge.to]][target_lane] += rate;
                                    sent[le][lane] += rate;
                                }
                            }
                        }
                    }
                }
            } else {
                for &le in links {
                    let edge = net.edges[le];
                    let lt = global_to_local[edge.to];
                    for (lane, &rate) in lanes.iter().enumerate() {
                        if rate > 0.0 {
                            let target_lane = match edge.mapping {
                                LaneMapping::Keep => lane,
                                LaneMapping::Lane(l) => l,
                            };
                            incoming_lanes[lt][target_lane] += rate;
                            sent[le][lane] += rate;
                        }
                    }
                }
            }
        }

        let mut used = vec![[0.0_f64; 2]; n_cnt];
        let mut used_on_edge = vec![[0.0_f64; 2]; e_cnt];
        for ln in (0..n_cnt).rev() {
            let gn = net.order[ln];
            let taken = consumed[ln];
            let mut total = taken;
            let arrival = arrivals[ln];
            if port_items[gn] == Some(net.item_id) {
                for lane in 0..2 {
                    let rem = arrival[lane] - taken[lane];
                    if rem > 0.0 {
                        total[lane] += rem;
                    }
                }
            }
            for &le in net.out_links.of(ln) {
                for lane in 0..2 {
                    let u = used_on_edge[le][lane];
                    if u > 0.0 {
                        total[lane] += u;
                    }
                }
            }
            used[ln] = total;
            let feeds = net.in_links.of(ln);
            if feeds.is_empty() {
                continue;
            }
            let before = offered[ln];
            let node = &nodes[gn];
            for lane in 0..2 {
                let rate = total[lane];
                if rate <= 0.0 || rate.is_nan() {
                    continue;
                }
                let arrived = arrival[lane];
                if arrived <= EPSILON {
                    continue;
                }
                let draw = rate.min(arrived);
                let brought = arrived.max(before.map_or(0.0, |b| b[lane]));

                let contrib = |le: usize| -> [f64; 2] {
                    let f = sent[le];
                    match net.edges[le].mapping {
                        LaneMapping::Keep => {
                            if lane == 0 {
                                [f[0], 0.0]
                            } else {
                                [0.0, f[1]]
                            }
                        }
                        LaneMapping::Lane(l) => {
                            if l == lane {
                                f
                            } else {
                                [0.0, 0.0]
                            }
                        }
                    }
                };

                if node.kind == NodeKind::Splitter {
                    let mut offer = [0.0_f64; 2];
                    for &le in feeds {
                        let c = contrib(le);
                        let h = net.edges[le].to_half.unwrap_or(0);
                        offer[h] += c[0] + c[1];
                    }
                    let from_edges = offer[0] + offer[1];
                    if from_edges <= 0.0 {
                        continue;
                    }
                    let demand = from_edges.min(draw * from_edges / brought);
                    let mut take = [0.0_f64; 2];
                    if let Some(first) = node.input_priority {
                        take[first] = demand.min(offer[first]);
                        take[1 - first] = offer[1 - first].min(demand - take[first]);
                    } else if offer[0] < demand / 2.0 {
                        take[0] = offer[0];
                        take[1] = offer[1].min(demand - offer[0]);
                    } else if offer[1] < demand / 2.0 {
                        take[1] = offer[1];
                        take[0] = offer[0].min(demand - offer[1]);
                    } else {
                        take[0] = demand / 2.0;
                        take[1] = demand / 2.0;
                    }
                    for &le in feeds {
                        let h = net.edges[le].to_half.unwrap_or(0);
                        if offer[h] <= 0.0 || offer[h].is_nan() {
                            continue;
                        }
                        let c = contrib(le);
                        for (source, &flow) in c.iter().enumerate() {
                            if flow > 0.0 {
                                let pull_amt = take[h] * flow / offer[h];
                                if pull_amt > 0.0 {
                                    used_on_edge[le][source] += pull_amt;
                                }
                            }
                        }
                    }
                } else {
                    let mut straight = 0.0;
                    let mut side = 0.0;
                    for &le in feeds {
                        let c = contrib(le);
                        let f = c[0] + c[1];
                        if net.edges[le].mapping == LaneMapping::Keep {
                            straight += f;
                        } else {
                            side += f;
                        }
                    }
                    if straight + side <= 0.0 {
                        continue;
                    }
                    let pulled = draw * (straight + side) / brought;
                    let from_straight = if node.kind == NodeKind::Belt && side > EPSILON {
                        straight.min(pulled)
                    } else {
                        pulled * straight / (straight + side)
                    };
                    for &le in feeds {
                        let share = if net.edges[le].mapping == LaneMapping::Keep {
                            if straight > 0.0 {
                                from_straight / straight
                            } else {
                                0.0
                            }
                        } else if side > 0.0 {
                            (pulled - from_straight) / side
                        } else {
                            0.0
                        };
                        let c = contrib(le);
                        for (source, &flow) in c.iter().enumerate() {
                            if flow > 0.0 {
                                let pull_amt = flow * share;
                                if pull_amt > 0.0 {
                                    used_on_edge[le][source] += pull_amt;
                                }
                            }
                        }
                    }
                }
            }
        }

        for &gn in &net.order {
            global_to_local[gn] = usize::MAX;
        }
        for &gc in &net.consumers {
            consumer_to_local[gc] = usize::MAX;
        }

        NetSweepResult {
            arrivals,
            used,
            consumed,
            used_on_edge,
            remaining,
        }
    };

    let mut simulate = |limit: bool| -> SimResult {
        let mut arrivals: Vec<[Rates; 2]> = (0..num_nodes)
            .map(|_| [Rates::default(), Rates::default()])
            .collect();
        let mut used_lanes: Vec<[Rates; 2]> = (0..num_nodes)
            .map(|_| [Rates::default(), Rates::default()])
            .collect();
        let mut remaining: Vec<Rates> = belt_demand
            .iter()
            .map(|d| d.clone().unwrap_or_default())
            .collect();

        for net in &networks {
            let mut pulls = vec![[0.0_f64; 2]; net.edges.len()];
            let mut run = sweep_net(
                limit,
                &pulls,
                net,
                &mut global_to_local,
                &mut consumer_to_local,
            );
            if net.splitters {
                for _iter in 1..MAX_ITERATIONS {
                    let mut delta = 0.0_f64;
                    for (le, &before) in pulls.iter().enumerate() {
                        let after = run.used_on_edge[le];
                        delta = delta
                            .max((after[0] - before[0]).abs())
                            .max((after[1] - before[1]).abs());
                    }
                    pulls = run.used_on_edge;
                    if delta < CONVERGENCE {
                        break;
                    }
                    run = sweep_net(
                        limit,
                        &pulls,
                        net,
                        &mut global_to_local,
                        &mut consumer_to_local,
                    );
                }
            }
            for (ln, &gn) in net.order.iter().enumerate() {
                for lane in 0..2 {
                    arrivals[gn][lane].add(net.item_id, run.arrivals[ln][lane]);
                    used_lanes[gn][lane].add(net.item_id, run.used[ln][lane]);
                }
            }
            let _ = &run.consumed;
            for (lc, &gc) in net.consumers.iter().enumerate() {
                remaining[gc].set(net.item_id, run.remaining[lc]);
            }
        }

        let mut loads: Vec<[Rates; 2]> = (0..num_nodes)
            .map(|_| [Rates::default(), Rates::default()])
            .collect();
        let mut used: Vec<Rates> = (0..num_nodes).map(|_| Rates::default()).collect();
        for &gn in &order {
            for lane in 0..2 {
                for &(item_id, rate) in &arrivals[gn][lane].entries {
                    let u = used_lanes[gn][lane].get(item_id);
                    let share = if rate > EPSILON {
                        (u / rate).min(1.0)
                    } else {
                        0.0
                    };
                    if rate * share > EPSILON {
                        loads[gn][lane].set(item_id, rate * share);
                    }
                }
            }
            let mut total = used_lanes[gn][0].clone();
            for &(item_id, rate) in &used_lanes[gn][1].entries {
                total.add(item_id, rate);
            }
            used[gn] = total;
        }

        SimResult {
            arrivals,
            used,
            loads,
            remaining,
        }
    };

    let baseline_run = simulate(false);

    struct OverloadEntry {
        entity_idx: usize,
        aux0: i32,
        aux1: i32,
        extra: Vec<i32>,
        floats: [f64; 4],
        dedupe: String,
    }
    let mut overloads: Vec<OverloadEntry> = Vec::new();
    let overload_at = reporter.issues.len();
    let mut separation = Separation::new(nodes, &outgoing, &pickups, &port_items, &topo_pos);
    let row_key = |node: &LaneNode| -> String {
        let coord = match node.dir {
            crate::format::CardinalDir::N | crate::format::CardinalDir::S => node.tx,
            crate::format::CardinalDir::E | crate::format::CardinalDir::W => node.ty,
        };
        format!("{}:{coord}", node.dir as i32)
    };

    for &gn in &order {
        let node = &nodes[gn];
        let half = lane_limit(node);
        let rk = row_key(node);
        for (lane, lane_rates) in baseline_run.loads[gn].iter().enumerate() {
            let mut items: Vec<usize> = lane_rates.entries.iter().map(|&(id, _)| id).collect();
            items.sort_unstable();
            if items.len() > 1 && !separation.before_use(gn, &items) {
                let mut key = String::from("mix:");
                for (i, id) in items.iter().enumerate() {
                    if i > 0 {
                        key.push('+');
                    }
                    key.push_str(&id.to_string());
                }
                key.push(':');
                key.push_str(&rk);
                let extra: Vec<i32> = items.iter().map(|&id| id as i32).collect();
                reporter.report(
                    IssueCode::LaneMix,
                    Severity::Error,
                    node.entity_idx,
                    lane as i32,
                    -1,
                    extra,
                    [0.0; 4],
                    key,
                );
            }
            let total = lane_rates.total();
            if half <= 0.0 || total <= half + EPSILON {
                continue;
            }
            overloads.push(OverloadEntry {
                entity_idx: node.entity_idx,
                aux0: lane as i32,
                aux1: -1,
                extra: items.iter().map(|&id| id as i32).collect(),
                floats: [total, half, 0.0, 0.0],
                dedupe: format!("overload:{rk}:{lane}"),
            });
        }
    }

    for &gn in &order {
        let list = &drops[gn];
        let half = lane_limit(&nodes[gn]);
        if list.is_empty() || half <= 0.0 {
            continue;
        }
        let loads = &baseline_run.loads[gn];
        for (lane, load_rates) in loads.iter().enumerate() {
            let mut here_sum = 0.0;
            let mut by_arm: Vec<(usize, f64)> = Vec::new();
            for d in list {
                if d.lane != lane {
                    continue;
                }
                here_sum += d.rate;
                if let Some((_, rate)) = by_arm.iter_mut().find(|(idx, _)| *idx == d.arm_entity_idx)
                {
                    *rate += d.rate;
                } else {
                    by_arm.push((d.arm_entity_idx, d.rate));
                }
            }
            let upstream = load_rates.total() - here_sum;
            if upstream <= BUSY_LANE_SHARE * half + EPSILON {
                continue;
            }
            for (arm_idx, rate) in by_arm {
                let arm = &bp.entities[arm_idx];
                let limit = busy_lane_transfer_rate(arm.belt_ips, arm.direct_ips);
                if rate > limit + EPSILON {
                    reporter.report(
                        IssueCode::LaneBusyDrop,
                        Severity::Error,
                        arm_idx,
                        -1,
                        -1,
                        Vec::new(),
                        [rate, upstream, half, limit],
                        format!("busy:{}", arm.id),
                    );
                }
            }
        }
    }

    let gate_binds = nodes.iter().any(|node| {
        if node.kind != NodeKind::Belt {
            return false;
        }
        let Some(&gate) = gates.get(&node.id) else {
            return false;
        };
        let loads = &baseline_run.loads[node.index];
        let flow = loads[0].total() + loads[1].total();
        flow - gate > EPSILON.max(flow * GATE_ROUNDING)
    });

    let use_limited = !overloads.is_empty() || gate_binds;
    let final_run_storage;
    let final_run = if use_limited {
        final_run_storage = simulate(true);
        &final_run_storage
    } else {
        &baseline_run
    };

    if wanted == Wanted::Tiles {
        return (tile_output(&order, nodes, by_tile, final_run), None);
    }

    let mut delivered = Rates::default();
    let mut planned = Rates::default();
    let mut output_lanes_keys: Vec<i32> = Vec::new();
    let mut output_lanes_vals: Vec<f64> = Vec::new();

    for port in &bp.outputs {
        let Some(n_idx) = port_node(port, bp, by_tile) else {
            continue;
        };
        planned.add(port.item_id, port.rate_per_sec);
        let arrival = &baseline_run.arrivals[n_idx];
        output_lanes_keys.push(port.port_id_key);
        output_lanes_vals.push(arrival[0].get(port.item_id));
        output_lanes_vals.push(arrival[1].get(port.item_id));
        let limited = &final_run.arrivals[n_idx];
        for lane in 0..2 {
            let mut entries = arrival[lane].entries.to_vec();
            entries.sort_by_key(|&(id, _)| bp.item_locale_rank[id]);
            for (item_id, rate) in entries {
                if item_id == port.item_id {
                    delivered.add(item_id, rate.min(limited[lane].get(item_id)));
                } else if rate > EPSILON {
                    reporter.report(
                        IssueCode::LaneWrongOutputResource,
                        Severity::Error,
                        nodes[n_idx].entity_idx,
                        lane as i32,
                        item_id as i32,
                        vec![port.port_id_key],
                        [rate, 0.0, 0.0, 0.0],
                        format!("wrong:{}:{item_id}", port.port_id_key),
                    );
                }
            }
        }
    }

    let mut planned_entries = planned.entries.to_vec();
    planned_entries.sort_by_key(|&(id, _)| bp.item_locale_rank[id]);
    for (item_id, rate) in planned_entries {
        let actual = delivered.get(item_id);
        if actual + EPSILON + rate * 1e-6 < rate {
            if let Some(port) = bp
                .outputs
                .iter()
                .find(|p| p.item_id == item_id && !p.is_fluid)
            {
                if let Some(n_idx) = port_node(port, bp, by_tile) {
                    reporter.report(
                        IssueCode::LaneOutputShortfall,
                        Severity::Error,
                        nodes[n_idx].entity_idx,
                        -1,
                        item_id as i32,
                        Vec::new(),
                        [actual, rate, 0.0, 0.0],
                        format!("short:{item_id}"),
                    );
                }
            }
        }
    }

    let mut supplied = Rates::default();
    let mut required = Rates::default();
    for port in &bp.inputs {
        if !port.is_fluid {
            supplied.add(port.item_id, port.rate_per_sec);
        }
    }
    for list in &drops {
        for d in list {
            supplied.add(d.item_id, d.rate);
        }
    }
    for &c_idx in &belt_demand_order {
        for &(item_id, rate) in &belt_demand[c_idx].as_ref().unwrap().entries {
            required.add(item_id, rate);
        }
    }
    for port in &bp.outputs {
        if !port.is_fluid {
            required.add(port.item_id, port.rate_per_sec);
        }
    }
    let strict = |item_id: usize| -> bool {
        let req = required.get(item_id);
        has_plan || supplied.get(item_id) + EPSILON + req * 1e-6 >= req
    };

    let tolerance = if !use_limited {
        1e-6
    } else {
        LANE_LIMIT_TOLERANCE
    };

    let starve = |reporter: &mut Reporter<'_>,
                  consumer_idx: usize,
                  item_id: usize,
                  need: f64,
                  unconstrained: f64| {
        let demand = belt_demand[consumer_idx].as_ref().unwrap().get(item_id);
        let c = &machines[consumer_idx];
        reporter.report(
            IssueCode::LaneStarvation,
            Severity::Error,
            c.entity_idx,
            -1,
            item_id as i32,
            Vec::new(),
            [demand - need, demand - unconstrained, 0.0, 0.0],
            format!("starve:{}:{item_id}", c.entity_id),
        );
    };

    struct ShortGroup {
        domain: usize,
        recipe_id: usize,
        item_id: usize,
        deficit: f64,
        planned: f64,
        machines: Vec<usize>,
    }
    let mut short_groups: Vec<ShortGroup> = Vec::new();
    let mut group_at: HashMap<(usize, usize, usize), usize> = HashMap::new();
    for &c_idx in &belt_demand_order {
        let needs = &final_run.remaining[c_idx];
        let demand_map = belt_demand[c_idx].as_ref().unwrap();
        for &(item_id, need) in &needs.entries {
            let demand = demand_map.get(item_id);
            if !strict(item_id) {
                let unconstrained = baseline_run.remaining[c_idx].get(item_id);
                if need - unconstrained > EPSILON + demand * tolerance {
                    starve(&mut reporter, c_idx, item_id, need, unconstrained);
                }
                continue;
            }
            if need <= EPSILON + demand * tolerance.max(1e-5) {
                continue;
            }
            let m = &machines[c_idx];
            let at = *group_at
                .entry((m.domain, m.recipe_id, item_id))
                .or_insert(short_groups.len());
            if let Some(entry) = short_groups.get_mut(at) {
                entry.deficit += need;
                entry.machines.push(c_idx);
            } else {
                short_groups.push(ShortGroup {
                    domain: m.domain,
                    recipe_id: m.recipe_id,
                    item_id,
                    deficit: need,
                    planned: 0.0,
                    machines: vec![c_idx],
                });
            }
        }
    }

    if !short_groups.is_empty() {
        // The first domain of each entity; a composed factory has entities outside its blocks.
        let mut domain_of: Vec<Option<usize>> =
            vec![(!bp.is_compact).then_some(0); bp.entities.len()];
        if bp.is_compact {
            for (idx, members) in domains_entities(bp).iter().enumerate().rev() {
                for &entity_idx in members {
                    domain_of[entity_idx] = Some(idx);
                }
            }
        }

        let mut sources: Vec<Option<Rates>> = vec![None; num_nodes];
        let mut source_nodes: Vec<usize> = Vec::new();
        for (n_idx, list) in drops.iter().enumerate() {
            for d in list {
                if sources[n_idx].is_none() {
                    sources[n_idx] = Some(Rates::default());
                    source_nodes.push(n_idx);
                }
                sources[n_idx].as_mut().unwrap().add(d.item_id, d.rate);
            }
        }
        for port in &bp.inputs {
            if let Some(n_idx) = port_node(port, bp, by_tile) {
                if sources[n_idx].is_none() {
                    sources[n_idx] = Some(Rates::default());
                    source_nodes.push(n_idx);
                }
                sources[n_idx]
                    .as_mut()
                    .unwrap()
                    .add(port.item_id, port.rate_per_sec);
            }
        }

        let mut spare: BTreeMap<(usize, usize), f64> = BTreeMap::new();
        for bp_port in &bp.block_ports {
            let Some(n_idx) = by_tile.get(bp_port.tx, bp_port.ty) else {
                continue;
            };
            let arr = &final_run.arrivals[n_idx];
            let arrived = arr[0].get(bp_port.item_id) + arr[1].get(bp_port.item_id);
            let draw = arrived.min(final_run.used[n_idx].get(bp_port.item_id));
            let key = (bp_port.domain, bp_port.item_id);
            *spare.entry(key).or_insert(0.0) += (arrived.min(bp_port.rate_per_sec) - draw).max(0.0);
        }
        for n_idx in source_nodes {
            let Some(domain) = domain_of[nodes[n_idx].entity_idx] else {
                continue;
            };
            let arr = &final_run.arrivals[n_idx];
            let rates = sources[n_idx].as_ref().unwrap();
            for &(item_id, rate) in &rates.entries {
                let arrived = arr[0].get(item_id) + arr[1].get(item_id);
                if arrived <= EPSILON {
                    continue;
                }
                let draw = arrived.min(final_run.used[n_idx].get(item_id));
                let key = (domain, item_id);
                *spare.entry(key).or_insert(0.0) += rate * (1.0 - draw / arrived).max(0.0);
            }
        }

        let unused_at = |n_idx: usize, item_id: usize| -> f64 {
            let arr = &final_run.arrivals[n_idx];
            (arr[0].get(item_id) + arr[1].get(item_id) - final_run.used[n_idx].get(item_id))
                .max(0.0)
        };

        let mut pickup_nodes: Vec<Vec<usize>> = vec![Vec::new(); machines.len()];
        for (n_idx, list) in pickups.iter().enumerate() {
            for p in list {
                pickup_nodes[p.consumer_idx].push(n_idx);
            }
        }
        let mut peers: BTreeMap<(usize, usize), Vec<usize>> = BTreeMap::new();
        for &c_idx in &belt_demand_order {
            let m = &machines[c_idx];
            peers
                .entry((m.domain, m.recipe_id))
                .or_default()
                .push(c_idx);
        }

        let mut producer_room: BTreeMap<(usize, usize), f64> = BTreeMap::new();
        let mut sorted_m: Vec<usize> = (0..machines.len()).collect();
        sorted_m.sort_by_key(|&idx| machines[idx].entity_id);
        for m_idx in sorted_m {
            if unloaders[m_idx].is_empty() {
                continue;
            }
            let m = &machines[m_idx];
            for &(item_id, rate) in &m.output_capacity.entries {
                *producer_room.entry((m.domain, item_id)).or_insert(0.0) +=
                    (rate - m.output.get(item_id)).max(0.0);
            }
        }

        short_groups.sort_by_key(|g| {
            (
                bp.domain_locale_rank[g.domain],
                bp.recipe_pipe_locale_rank[g.recipe_id],
                bp.item_locale_rank[g.item_id],
            )
        });

        for entry in &mut short_groups {
            let item_id = entry.item_id;
            let mut headroom = 0.0;
            for &peer_idx in peers.get(&(entry.domain, entry.recipe_id)).unwrap() {
                let planned_amt = belt_demand[peer_idx].as_ref().unwrap().get(item_id);
                entry.planned += planned_amt;
                let room = (machines[peer_idx].capacity.get(item_id) - planned_amt).max(0.0);
                if room <= EPSILON {
                    continue;
                }
                let mut backed_up = 0.0_f64;
                for &pn in &pickup_nodes[peer_idx] {
                    backed_up = backed_up.max(unused_at(pn, item_id));
                }
                headroom += room.min(backed_up);
            }
            let domain_key = (entry.domain, item_id);
            headroom += producer_room.get(&domain_key).copied().unwrap_or(0.0);
            let avail_spare = spare.get(&domain_key).copied().unwrap_or(0.0);
            let cover = headroom.min(avail_spare);
            spare.insert(domain_key, avail_spare - cover);
            if entry.deficit - cover <= EPSILON + entry.planned * 1e-5 {
                continue;
            }
            for &c_idx in &entry.machines {
                let rem = final_run.remaining[c_idx].get(item_id);
                starve(&mut reporter, c_idx, item_id, rem, 0.0);
            }
        }
    }

    if !overloads.is_empty()
        && reporter.issues.iter().any(|i| {
            i.code == IssueCode::LaneStarvation || i.code == IssueCode::LaneOutputShortfall
        })
    {
        let tail = reporter.issues.split_off(overload_at);
        for o in overloads {
            reporter.report(
                IssueCode::LaneOverload,
                Severity::Error,
                o.entity_idx,
                o.aux0,
                o.aux1,
                o.extra,
                o.floats,
                o.dedupe,
            );
        }
        reporter.issues.extend(tail);
    }
    let issues = reporter.issues;

    let mut load_sum_r = 0.0;
    let mut load_sum_l = 0.0;
    for &gn in &order {
        let loads = &final_run.loads[gn];
        let r = loads[0].total();
        let l = loads[1].total();
        for _ in &nodes[gn].halves {
            load_sum_r += r;
            load_sum_l += l;
        }
    }

    let mut out_ints = Vec::with_capacity(2 + issues.len() * 8 + output_lanes_keys.len());
    let mut out_floats = Vec::with_capacity(issues.len() * 4 + output_lanes_vals.len() + 2);
    out_ints.push(issues.len() as i32);
    out_ints.push(output_lanes_keys.len() as i32);
    for iss in &issues {
        out_ints.push(iss.code as i32);
        out_ints.push(iss.severity as i32);
        out_ints.push(iss.entity_id);
        out_ints.push(iss.tx);
        out_ints.push(iss.ty);
        out_ints.push(iss.aux0);
        out_ints.push(iss.aux1);
        out_ints.push(iss.extra.len() as i32);
        out_ints.extend_from_slice(&iss.extra);
        out_floats.extend_from_slice(&iss.floats);
    }
    out_ints.extend_from_slice(&output_lanes_keys);
    out_floats.extend_from_slice(&output_lanes_vals);
    out_floats.push(load_sum_r);
    out_floats.push(load_sum_l);

    let tiles = (wanted == Wanted::IssuesAndTilesOnError
        && issues.iter().any(|issue| issue.severity == Severity::Error))
    .then(|| tile_output(&order, nodes, by_tile, final_run));
    (
        ValidatorOutput {
            ints: out_ints,
            floats: out_floats,
        },
        tiles,
    )
}

#[cfg(test)]
mod tests {
    use super::{PickupEntry, Separation};
    use crate::format::CardinalDir;
    use crate::network::{LaneEdge, LaneMapping, LaneNode, NodeKind};

    /// A lane network by hand: what a [`Separation`] reads.
    #[derive(Default)]
    struct Graph {
        nodes: Vec<LaneNode>,
        edges: Vec<LaneEdge>,
        pickups: Vec<Vec<PickupEntry>>,
        port_items: Vec<Option<usize>>,
    }

    impl Graph {
        /// A node with an optional filter: the item and the half it leaves by.
        fn node(&mut self, filter: Option<(usize, usize)>) -> usize {
            let index = self.nodes.len();
            self.nodes.push(LaneNode {
                index,
                entity_idx: index,
                id: index as i32,
                tx: 0,
                ty: index as i32,
                proto_key: 0,
                kind: match filter {
                    Some(_) => NodeKind::Splitter,
                    None => NodeKind::Belt,
                },
                dir: CardinalDir::S,
                capacity: 15.0,
                halves: Vec::new(),
                max_ug_dist: 0,
                input_priority: None,
                output_priority: filter.map(|(_, half)| half),
                filter_item_id: filter.map(|(item, _)| item),
            });
            self.pickups.push(Vec::new());
            self.port_items.push(None);
            index
        }

        fn link(&mut self, from: usize, to: usize, half: Option<usize>) {
            self.edges.push(LaneEdge {
                from,
                to,
                mapping: LaneMapping::Keep,
                half,
                to_half: None,
                unmodeled: false,
            });
        }

        fn pick(&mut self, node: usize) {
            self.pickups[node].push(PickupEntry {
                consumer_idx: 0,
                near: 0,
            });
        }

        fn outgoing(&self) -> Vec<Vec<&LaneEdge>> {
            let mut outgoing = vec![Vec::new(); self.nodes.len()];
            for edge in &self.edges {
                outgoing[edge.from].push(edge);
            }
            outgoing
        }

        /// `topo_pos` of the rule: `None` in loops and after them.
        fn topo_pos(&self) -> Vec<Option<usize>> {
            let mut indegree = vec![0; self.nodes.len()];
            for edge in &self.edges {
                indegree[edge.to] += 1;
            }
            let mut ready: Vec<usize> = (0..self.nodes.len())
                .filter(|&node| indegree[node] == 0)
                .collect();
            let mut pos = vec![None; self.nodes.len()];
            let mut head = 0;
            while head < ready.len() {
                let node = ready[head];
                pos[node] = Some(head);
                head += 1;
                for edge in self.edges.iter().filter(|edge| edge.from == node) {
                    indegree[edge.to] -= 1;
                    if indegree[edge.to] == 0 {
                        ready.push(edge.to);
                    }
                }
            }
            pos
        }
    }

    /// The question as it was first written: one call per node, no answers kept.
    fn recursive(
        graph: &Graph,
        outgoing: &[Vec<&LaneEdge>],
        topo_pos: &[Option<usize>],
        seen: &mut Vec<usize>,
        node: usize,
        carried: &[usize],
    ) -> bool {
        if carried.len() <= 1 {
            return true;
        }
        let in_loop = topo_pos[node].is_none();
        if in_loop && seen.contains(&node) {
            return false;
        }
        let links = &outgoing[node];
        if !graph.pickups[node].is_empty() || graph.port_items[node].is_some() || links.is_empty() {
            return false;
        }
        if in_loop {
            seen.push(node);
        }
        let mut ask =
            |to: usize, items: &[usize]| recursive(graph, outgoing, topo_pos, seen, to, items);
        let LaneNode {
            filter_item_id,
            output_priority,
            ..
        } = graph.nodes[node];
        let ok = if let (Some(filter), Some(half)) = (filter_item_id, output_priority) {
            let (matched, rest): (Vec<usize>, Vec<usize>) =
                carried.iter().partition(|&&id| id == filter);
            [(matched, half), (rest, 1 - half)]
                .iter()
                .all(|(items, half)| {
                    items.is_empty()
                        || links
                            .iter()
                            .find(|l| l.half == Some(*half))
                            .is_some_and(|l| ask(l.to, items))
                })
        } else {
            links.iter().all(|l| ask(l.to, carried))
        };
        if in_loop {
            seen.pop();
        }
        ok
    }

    #[test]
    fn the_walk_answers_as_the_recursion_on_random_networks() {
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        let mut next = |below: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 11) as usize % below
        };
        // Answers by whether the question starts in or after a loop.
        let mut parted = [0, 0];
        let mut mixed = [0, 0];
        // Nodes where one list parts and another does not.
        let mut by_list = 0;
        for round in 0..6_000 {
            let mut graph = Graph::default();
            let size = 2 + next(11);
            for _ in 0..size {
                let filter = (next(5) < 2).then(|| (next(4), next(2)));
                graph.node(filter);
            }
            for node in 0..size {
                match next(24) {
                    0 => graph.pick(node),
                    1 => graph.port_items[node] = Some(next(4)),
                    _ => {}
                }
                let splitter = graph.nodes[node].kind == NodeKind::Splitter;
                for half in 0..if splitter { 2 } else { 1 } {
                    // Most links lead on, a few back into a loop, and a few halves lead nowhere.
                    let to = match next(16) {
                        0 => continue,
                        1 => next(size),
                        _ if node + 1 < size => node + 1 + next((size - node - 1).min(4)),
                        _ => continue,
                    };
                    graph.link(node, to, splitter.then_some(half));
                }
            }
            let (outgoing, topo_pos) = (graph.outgoing(), graph.topo_pos());
            let mut separation = Separation::new(
                &graph.nodes,
                &outgoing,
                &graph.pickups,
                &graph.port_items,
                &topo_pos,
            );
            for node in 0..size {
                let mut answers = [false; 2];
                for _ in 0..4 {
                    let items: Vec<usize> = (0..4).filter(|_| next(3) > 0).collect();
                    let expected =
                        recursive(&graph, &outgoing, &topo_pos, &mut Vec::new(), node, &items);
                    assert_eq!(
                        separation.before_use(node, &items),
                        expected,
                        "round {round}, node {node}, items {items:?}"
                    );
                    assert!(!separation.seen.contains(&true), "round {round}");
                    if items.len() > 1 {
                        answers[expected as usize] = true;
                        let counts = if expected { &mut parted } else { &mut mixed };
                        counts[topo_pos[node].is_none() as usize] += 1;
                    }
                }
                by_list += (answers == [true, true]) as usize;
            }
        }
        assert!(
            parted.iter().chain(&mixed).all(|&count| count > 1_000) && by_list > 500,
            "{parted:?} parted, {mixed:?} mixed, {by_list} by list"
        );
    }

    /// The chain of belts before a filtered splitter is longer than a call stack holds. Many tiles ask, and
    /// each answer is found once: the work grows with the lane, not with its square.
    #[test]
    fn a_long_mixed_lane_is_walked_once_on_a_small_stack() {
        const TILES: usize = 20_000;
        let ask = |second_picks: bool| {
            let mut graph = Graph::default();
            for tile in 0..TILES {
                graph.node(None);
                graph.link(tile, tile + 1, None);
            }
            let splitter = graph.node(Some((3, 0)));
            for half in 0..2 {
                let out = graph.node(None);
                graph.link(splitter, out, Some(half));
            }
            if second_picks {
                graph.pick(TILES - 1);
            }
            let (outgoing, topo_pos) = (graph.outgoing(), graph.topo_pos());
            let mut separation = Separation::new(
                &graph.nodes,
                &outgoing,
                &graph.pickups,
                &graph.port_items,
                &topo_pos,
            );
            for tile in (0..TILES).step_by(100) {
                assert_eq!(separation.before_use(tile, &[3, 5]), !second_picks);
            }
            separation.known.iter().map(Vec::len).sum::<usize>()
        };
        let small = std::thread::Builder::new().stack_size(128 * 1024);
        let answers = small.spawn(move || (ask(false), ask(true))).unwrap();
        // With the splitter, and without the picked tile: that one answers at once.
        assert_eq!(answers.join().unwrap(), (TILES + 1, TILES - 1));
    }
}
