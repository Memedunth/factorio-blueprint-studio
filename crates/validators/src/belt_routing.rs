//! Port of `BeltRoutingRule` (`beltRoutingRule.ts`) with the belt network it reads (`grid/beltNetwork.ts`), the corridor
//! check of composed factories (`compactConnections.ts`) and its max-flow (`capacityNetwork.ts`).
//!
//! Every map of the TypeScript rule keyed by entity ID is an array indexed by an ID slot here, and every `Map` whose
//! iteration order matters is a vector in insertion order, so issues come out in the same order with the same values.

use crate::capacity::Capacity;
use crate::format::{
    BlockPortFull, BlueprintInput, CardinalDir, EntityRole, IssueCode, PortSide, ValidatorOutput,
    FLAG_HAS_CRAFTING_SPEED, FLAG_RETAINS_PRODUCTS, FLAG_UNDERGROUND,
};
use crate::machines::domains_entities;
use crate::network::TileMap;
use std::collections::HashMap;

/// `epsilon` of `compactConnections.ts`.
const CORRIDOR_EPS: f64 = 1e-7;

/// Message variants of `UNDERGROUND_BELT_PAIR`.
pub const UG_UNTYPED: i32 = 0;
pub const UG_NO_OUTPUT: i32 = 1;
pub const UG_NO_INPUT: i32 = 2;
/// Message variants of `BELT_FLOW_MIX`.
pub const MIX_SPLITTER: i32 = 0;
pub const MIX_JUNCTION: i32 = 1;
pub const MIX_PRODUCT: i32 = 2;
pub const MIX_CORRIDOR: i32 = 3;

/// Ints of one issue: `code, kind, domain, entity, tx, ty, from, a0, a1, a2`; two floats follow per issue.
pub const ISSUE_INTS: usize = 10;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Belt,
    Underground,
    Splitter,
    Inserter,
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ug {
    None,
    Input,
    Output,
}

#[derive(Clone, Copy)]
pub(crate) struct Ent {
    pub(crate) id: i32,
    pub(crate) tx: i32,
    pub(crate) ty: i32,
    pub(crate) dir: CardinalDir,
    pub(crate) width: i32,
    pub(crate) height: i32,
    pub(crate) proto_key: i32,
    pub(crate) kind: Kind,
    pub(crate) ug: Ug,
    pub(crate) max_gap: i32,
    pub(crate) reach: i32,
    pub(crate) crafts: bool,
    pub(crate) retains: bool,
    pub(crate) capacity: f64,
    pub(crate) slot: usize,
    /// Index of the entity in `bp.entities`.
    pub(crate) idx: usize,
}

#[derive(Clone, Copy)]
pub(crate) struct Port {
    pub(crate) is_fluid: bool,
    pub(crate) has_offset: bool,
    pub(crate) side: PortSide,
    pub(crate) offset: i32,
    pub(crate) item: usize,
}

pub(crate) struct View {
    pub(crate) ents: Vec<Ent>,
    pub(crate) slots: usize,
    pub(crate) width: i32,
    pub(crate) height: i32,
    pub(crate) inputs: Vec<Port>,
    pub(crate) outputs: Vec<Port>,
    pub(crate) domain: i32,
}

pub(crate) struct Issue {
    code: IssueCode,
    kind: i32,
    domain: i32,
    entity: i32,
    tx: i32,
    ty: i32,
    from: i32,
    aux: [i32; 3],
    floats: [f64; 2],
}

impl Issue {
    fn at(code: IssueCode, kind: i32, domain: i32, e: &Ent, from: Option<&Ent>) -> Self {
        Self {
            code,
            kind,
            domain,
            entity: e.id,
            tx: e.tx,
            ty: e.ty,
            from: from.map_or(-1, |f| f.id),
            aux: [-1; 3],
            floats: [0.0; 2],
        }
    }

    fn whole(code: IssueCode, aux: [i32; 3], floats: [f64; 2]) -> Self {
        Self {
            code,
            kind: 0,
            domain: -1,
            entity: -1,
            tx: 0,
            ty: 0,
            from: -1,
            aux,
            floats,
        }
    }
}

fn ent_of(bp: &BlueprintInput, idx: usize, dx: i32, dy: i32) -> Ent {
    let e = &bp.entities[idx];
    let (kind, ug) = match e.role {
        EntityRole::Belt => (Kind::Belt, Ug::None),
        EntityRole::UndergroundInput => (Kind::Underground, Ug::Input),
        EntityRole::UndergroundOutput => (Kind::Underground, Ug::Output),
        EntityRole::Splitter => (Kind::Splitter, Ug::None),
        EntityRole::Inserter => (Kind::Inserter, Ug::None),
        EntityRole::Other if e.flags & FLAG_UNDERGROUND != 0 => (Kind::Underground, Ug::None),
        EntityRole::Other => (Kind::Other, Ug::None),
    };
    Ent {
        id: e.id,
        tx: e.tx - dx,
        ty: e.ty - dy,
        dir: e.dir,
        width: e.width,
        height: e.height,
        proto_key: e.proto_key,
        kind,
        ug,
        max_gap: if ug == Ug::Input { e.aux0 } else { 0 },
        reach: if kind == Kind::Inserter { e.aux0 } else { 0 },
        crafts: e.flags & FLAG_HAS_CRAFTING_SPEED != 0,
        retains: e.flags & FLAG_RETAINS_PRODUCTS != 0,
        capacity: e.belt_capacity,
        slot: 0,
        idx,
    }
}

/// Dense slots of entity IDs: entities with one ID share the slot, as they share a key of the TypeScript maps.
pub(crate) fn assign_slots(ents: &mut [Ent]) -> usize {
    let mut by_id: Vec<(i32, usize)> = ents.iter().enumerate().map(|(i, e)| (e.id, i)).collect();
    by_id.sort_unstable();
    let mut slots = 0;
    for (k, &(id, idx)) in by_id.iter().enumerate() {
        if k > 0 && by_id[k - 1].0 != id {
            slots += 1;
        }
        ents[idx].slot = slots;
    }
    if ents.is_empty() {
        0
    } else {
        slots + 1
    }
}

pub(crate) fn view(
    bp: &BlueprintInput,
    indices: impl Iterator<Item = usize>,
    dx: i32,
    dy: i32,
) -> Vec<Ent> {
    indices.map(|idx| ent_of(bp, idx, dx, dy)).collect()
}

/// `buildBeltNetwork`: occupied tiles, conveyors by tile in insertion order, `next` and `previous`.
pub(crate) struct Net {
    pub(crate) tiles: TileMap<usize>,
    conv_at: TileMap<usize>,
    pub(crate) conv: Vec<usize>,
    pub(crate) next: Vec<Option<usize>>,
    pub(crate) previous: Vec<Vec<usize>>,
}

impl Net {
    pub(crate) fn conveyor(&self, tx: i32, ty: i32) -> Option<usize> {
        self.conv_at.get(tx, ty).map(|k| self.conv[k])
    }

    pub(crate) fn build(v: &View, issues: &mut Vec<Issue>) -> Self {
        let ents = &v.ents;
        let mut tiles = TileMap::from_bounds(ents.iter().flat_map(|e| {
            (0..e.width.max(0))
                .flat_map(move |dx| (0..e.height.max(0)).map(move |dy| (e.tx + dx, e.ty + dy)))
        }));
        let mut conv_at = TileMap::from_bounds(
            ents.iter()
                .filter(|e| matches!(e.kind, Kind::Belt | Kind::Underground))
                .map(|e| (e.tx, e.ty)),
        );
        let mut conv: Vec<usize> = Vec::new();
        let mut entrances = Vec::new();
        let mut exits = Vec::new();
        for (i, e) in ents.iter().enumerate() {
            for dx in 0..e.width {
                for dy in 0..e.height {
                    tiles.insert(e.tx + dx, e.ty + dy, i);
                }
            }
            if !matches!(e.kind, Kind::Belt | Kind::Underground) {
                continue;
            }
            match conv_at.get(e.tx, e.ty) {
                Some(k) => conv[k] = i,
                None => {
                    conv_at.insert(e.tx, e.ty, conv.len());
                    conv.push(i);
                }
            }
            if e.kind != Kind::Underground {
                continue;
            }
            match e.ug {
                Ug::Input => entrances.push(i),
                Ug::Output => exits.push(i),
                Ug::None => issues.push(Issue::at(
                    IssueCode::UndergroundBeltPair,
                    UG_UNTYPED,
                    v.domain,
                    e,
                    None,
                )),
            }
        }
        let mut net = Self {
            tiles,
            conv_at,
            conv,
            next: vec![None; v.slots],
            previous: vec![Vec::new(); v.slots],
        };

        let mut paired = vec![false; v.slots];
        for &i in &entrances {
            let e = &ents[i];
            let (dx, dy) = e.dir.step();
            for distance in 1..=e.max_gap + 1 {
                let Some(c) = net.conveyor(e.tx + dx * distance, e.ty + dy * distance) else {
                    continue;
                };
                let cand = &ents[c];
                if cand.proto_key != e.proto_key {
                    continue;
                }
                // The game joins the nearest mouth of the same belt on the line, an opposite one too.
                if cand.dir != e.dir && cand.dir != e.dir.opposite() {
                    continue;
                }
                if cand.dir == e.dir && cand.ug == Ug::Output && !paired[cand.slot] {
                    net.next[e.slot] = Some(c);
                    paired[cand.slot] = true;
                }
                break;
            }
            if net.next[e.slot].is_none() {
                issues.push(Issue::at(
                    IssueCode::UndergroundBeltPair,
                    UG_NO_OUTPUT,
                    v.domain,
                    e,
                    None,
                ));
            }
        }
        for &i in &exits {
            if !paired[ents[i].slot] {
                issues.push(Issue::at(
                    IssueCode::UndergroundBeltPair,
                    UG_NO_INPUT,
                    v.domain,
                    &ents[i],
                    None,
                ));
            }
        }

        for k in 0..net.conv.len() {
            let e = &ents[net.conv[k]];
            if e.ug == Ug::Input {
                continue;
            }
            let (dx, dy) = e.dir.step();
            let Some(d) = net.conveyor(e.tx + dx, e.ty + dy) else {
                continue;
            };
            let dest = &ents[d];
            if dest.dir == e.dir.opposite() || (dest.ug == Ug::Output && dest.dir == e.dir) {
                continue;
            }
            net.next[e.slot] = Some(d);
        }
        for k in 0..net.conv.len() {
            let c = net.conv[k];
            if let Some(d) = net.next[ents[c].slot] {
                net.previous[ents[d].slot].push(c);
            }
        }
        net
    }

    pub(crate) fn at_port(&self, v: &View, port: &Port) -> Option<usize> {
        if port.is_fluid || !port.has_offset {
            return None;
        }
        let o = port.offset;
        match port.side {
            PortSide::Top => self.conveyor(o, 0),
            PortSide::Bottom => self.conveyor(o, v.height - 1),
            PortSide::Left => self.conveyor(0, o),
            PortSide::Right => self.conveyor(v.width - 1, o),
        }
    }
}

/// `traceConveyorBranches` + `flattenConveyorBranches`, with visited sets that are reset by stamp.
struct Tracer {
    belt_seen: Vec<u32>,
    splitter_seen: Vec<u32>,
    stamp: u32,
    belts: Vec<usize>,
    /// Belts a trace stops at, as if they were seen: `validate_plain` has nothing left to do from them on.
    closed: Vec<bool>,
}

impl Tracer {
    fn new(slots: usize) -> Self {
        Self {
            belt_seen: vec![0; slots],
            splitter_seen: vec![0; slots],
            stamp: 0,
            belts: Vec::new(),
            closed: vec![false; slots],
        }
    }

    /// Belts in `self.belts` and the splitters, both in the order of the flattened branch tree.
    fn run(&mut self, v: &View, net: &Net, start: Option<usize>) -> Vec<usize> {
        self.stamp += 1;
        self.belts.clear();
        match start {
            Some(s) => self.trace(v, net, s),
            None => Vec::new(),
        }
    }

    fn trace(&mut self, v: &View, net: &Net, entry: usize) -> Vec<usize> {
        let ents = &v.ents;
        let mut tail = None;
        let mut belt = Some(entry);
        while let Some(b) = belt {
            let slot = ents[b].slot;
            if self.belt_seen[slot] == self.stamp || self.closed[slot] {
                break;
            }
            self.belt_seen[slot] = self.stamp;
            self.belts.push(b);
            tail = Some(b);
            belt = net.next[slot];
        }
        let mut splitters = Vec::new();
        let mut children: Vec<Vec<usize>> = Vec::new();
        let Some(t) = tail else {
            return splitters;
        };
        let tail = &ents[t];
        if tail.ug == Ug::Input {
            return splitters;
        }
        let (dx, dy) = tail.dir.step();
        let Some(ahead) = net.tiles.get(tail.tx + dx, tail.ty + dy) else {
            return splitters;
        };
        if ents[ahead].kind != Kind::Splitter || ents[ahead].dir != tail.dir {
            return splitters;
        }
        let mut queue = vec![ahead];
        let mut head = 0;
        while head < queue.len() {
            let s = queue[head];
            head += 1;
            let sp = ents[s];
            if self.splitter_seen[sp.slot] == self.stamp {
                continue;
            }
            self.splitter_seen[sp.slot] = self.stamp;
            splitters.push(s);
            let (sdx, sdy) = sp.dir.step();
            for ox in 0..sp.width {
                for oy in 0..sp.height {
                    let (ox, oy) = (sp.tx + ox + sdx, sp.ty + oy + sdy);
                    if let Some(out) = net.conveyor(ox, oy) {
                        let o = &ents[out];
                        if self.belt_seen[o.slot] != self.stamp
                            && o.dir != sp.dir.opposite()
                            && !(o.ug == Ug::Output && o.dir == sp.dir)
                        {
                            children.push(self.trace(v, net, out));
                            continue;
                        }
                    }
                    if let Some(tile) = net.tiles.get(ox, oy) {
                        let te = &ents[tile];
                        if te.id != sp.id
                            && self.splitter_seen[te.slot] != self.stamp
                            && te.kind == Kind::Splitter
                            && te.dir == sp.dir
                        {
                            queue.push(tile);
                        }
                    }
                }
            }
        }
        for child in children {
            splitters.extend(child);
        }
        splitters
    }
}

/// Distinct items in insertion order: a `Set<string>` of the TypeScript rule.
fn add_item(set: &mut Vec<usize>, item: usize) {
    if !set.contains(&item) {
        set.push(item);
    }
}

/// `BeltRoutingRule.validate` on a blueprint that is not composed (or on one block of a composed one); `bp` gives the
/// recipes of its machines.
fn validate_plain(bp: &BlueprintInput, v: &View, issues: &mut Vec<Issue>) {
    let net = Net::build(v, issues);
    let ents = &v.ents;
    let mut feeds: Vec<Vec<usize>> = vec![Vec::new(); v.slots];
    let mut splitter_feeds: Vec<Vec<usize>> = vec![Vec::new(); v.slots];
    let mut splitter_order: Vec<usize> = Vec::new();
    let mut splitter_entity: Vec<usize> = vec![0; v.slots];
    let mut entrances = vec![false; v.slots];
    let mut tracer = Tracer::new(v.slots);
    for input in &v.inputs {
        let start = net.at_port(v, input);
        if let Some(s) = start {
            entrances[ents[s].slot] = true;
        }
        let splitters = tracer.run(v, &net, start);
        for &b in &tracer.belts {
            add_item(&mut feeds[ents[b].slot], input.item);
        }
        for s in splitters {
            let slot = ents[s].slot;
            if splitter_feeds[slot].is_empty() {
                splitter_order.push(slot);
            }
            add_item(&mut splitter_feeds[slot], input.item);
            splitter_entity[slot] = s;
        }
    }
    for &slot in &splitter_order {
        if splitter_feeds[slot].len() >= 2 {
            issues.push(Issue::at(
                IssueCode::BeltFlowMix,
                MIX_SPLITTER,
                v.domain,
                &ents[splitter_entity[slot]],
                None,
            ));
        }
    }
    for &c in &net.conv {
        let belt = &ents[c];
        let resources = &feeds[belt.slot];
        if resources.len() < 2 {
            continue;
        }
        let incoming = &net.previous[belt.slot];
        let a = incoming.first().map(|&i| &ents[i]);
        let b = incoming.get(1).map(|&i| &ents[i]);
        let carried = a.map(|a| &feeds[a.slot]).filter(|f| !f.is_empty());
        let internal = !entrances[belt.slot];
        if internal
            && incoming.len() == 1
            && carried.is_some_and(|c| c.len() == 2 && c.iter().all(|it| resources.contains(it)))
        {
            continue;
        }
        let other = b.map(|b| &feeds[b.slot]).filter(|f| !f.is_empty());
        if let (Some(a), Some(b), Some(carried), Some(other)) = (a, b, carried, other) {
            let perpendicular = a.dir != belt.dir && a.dir != belt.dir.opposite();
            if internal
                && resources.len() == 2
                && incoming.len() == 2
                && perpendicular
                && b.dir == a.dir.opposite()
                && carried.len() == 1
                && other.len() == 1
                && belt.kind == Kind::Belt
                && carried.iter().any(|it| !other.contains(it))
            {
                continue;
            }
        }
        issues.push(Issue::at(
            IssueCode::BeltFlowMix,
            MIX_JUNCTION,
            v.domain,
            belt,
            None,
        ));
    }

    // Each start with the items its machine's recipe returns to itself (or a pass-through output port's own input item).
    let input_items: Vec<usize> = v.inputs.iter().map(|p| p.item).collect();
    let mut starts: Vec<(Option<usize>, Vec<usize>)> = v
        .outputs
        .iter()
        .map(|p| {
            let returns = if input_items.contains(&p.item) {
                vec![p.item]
            } else {
                Vec::new()
            };
            (net.at_port(v, p), returns)
        })
        .collect();
    for ins in ents.iter().filter(|e| e.kind == Kind::Inserter) {
        let (dx, dy) = ins.dir.step();
        let Some(pickup) = net
            .tiles
            .get(ins.tx + ins.reach * dx, ins.ty + ins.reach * dy)
        else {
            continue;
        };
        let p = &ents[pickup];
        if p.crafts && !p.retains {
            let drop = net
                .tiles
                .get(ins.tx - ins.reach * dx, ins.ty - ins.reach * dy);
            let recipe = bp.entities[p.idx].recipe_id;
            let returns = if recipe >= 0 {
                bp.recipes[recipe as usize].returned_items()
            } else {
                Vec::new()
            };
            starts.push((
                drop.and_then(|d| net.conveyor(ents[d].tx, ents[d].ty)),
                returns,
            ));
        }
    }
    // Once every belt a start leads to is marked, a later start has nothing to do there: arms along one row would each
    // walk the whole row otherwise. Colliding belts and repeated entity IDs may branch differently by start.
    let clean = v.slots == ents.len()
        && net
            .conv
            .iter()
            .all(|&c| net.tiles.get(ents[c].tx, ents[c].ty) == Some(c));
    let mut product = vec![false; v.slots];
    'starts: for (start, returns) in starts {
        tracer.run(v, &net, start);
        for &c in &tracer.belts {
            let current = &ents[c];
            if product[current.slot] {
                continue;
            }
            product[current.slot] = true;
            let fed = &feeds[current.slot];
            // A catalyst loop (`closeCatalystLoops`): the item a machine's recipe returns to itself rides
            // back onto the feed that brings in the rest of that item.
            if !fed.is_empty() && !returns.is_empty() && fed.iter().all(|it| returns.contains(it)) {
                continue;
            }
            if !fed.is_empty() {
                let prev = net.previous[current.slot]
                    .iter()
                    .find(|&&n| product[ents[n].slot])
                    .map(|&n| &ents[n]);
                issues.push(Issue::at(
                    IssueCode::BeltFlowMix,
                    MIX_PRODUCT,
                    v.domain,
                    current,
                    prev,
                ));
                continue 'starts;
            }
        }
        if clean {
            for &c in &tracer.belts {
                tracer.closed[ents[c].slot] = true;
            }
        }
    }
    if v.domain < 0 {
        validate_port_directions(bp, v, &net, issues);
    }
}

/// `BeltRoutingRule.portDirections`: an input's belt at an outside port may not face out, an output's must.
fn validate_port_directions(bp: &BlueprintInput, v: &View, net: &Net, issues: &mut Vec<Issue>) {
    let inputs = v.inputs.iter().zip(bp.input_port_keys.iter().copied());
    let outputs = v
        .outputs
        .iter()
        .zip(bp.outputs.iter().map(|p| p.port_id_key));
    for (output, (port, key)) in inputs.map(|p| (false, p)).chain(outputs.map(|p| (true, p))) {
        let Some(belt) = net.at_port(v, port).map(|b| &v.ents[b]) else {
            continue;
        };
        let out = match port.side {
            PortSide::Top => CardinalDir::N,
            PortSide::Right => CardinalDir::E,
            PortSide::Bottom => CardinalDir::S,
            PortSide::Left => CardinalDir::W,
        };
        if (belt.dir == out) == output {
            continue;
        }
        let mut issue = Issue::at(
            IssueCode::BeltPortDirection,
            i32::from(output),
            v.domain,
            belt,
            None,
        );
        issue.aux = [key, port.item as i32, 4 * out as i32 + belt.dir as i32];
        issues.push(issue);
    }
}

/// `validateCompactBelts`: corridors between the blocks of a composed factory.
fn validate_corridors(bp: &BlueprintInput, v: &View, issues: &mut Vec<Issue>) {
    let net = Net::build(v, issues);
    let ents = &v.ents;
    let stamp_entities: i32 = bp.domains.iter().map(|d| d.entity_count).sum();
    let mut source = vec![false; v.slots];
    let mut target: Vec<Option<usize>> = vec![None; v.slots];
    let at = |tx: i32, ty: i32| net.tiles.get(tx, ty);
    for flow in &bp.belt_flows {
        if let Some(f) = at(flow.source.tx, flow.source.ty) {
            source[ents[f].slot] = true;
        }
        if let Some(t) = at(flow.target.tx, flow.target.ty) {
            target[ents[t].slot] = Some(flow.target.item_id);
        }
    }
    let allowed = |e: &Ent| e.id > stamp_entities || source[e.slot] || target[e.slot].is_some();
    let has_capacity = |e: &Ent| e.capacity != 0.0 && !e.capacity.is_nan();

    // `edges` of the TypeScript rule: per entity ID in insertion order.
    let mut edge_lists: Vec<(usize, Vec<usize>)> = Vec::new();
    let mut edge_at: Vec<Option<usize>> = vec![None; v.slots];
    let mut set_edges =
        |slot: usize, from: usize, to: Vec<usize>, lists: &mut Vec<(usize, Vec<usize>)>| {
            match edge_at[slot] {
                Some(k) => lists[k] = (from, to),
                None => {
                    edge_at[slot] = Some(lists.len());
                    lists.push((from, to));
                }
            }
        };
    for (i, e) in ents.iter().enumerate() {
        if !allowed(e) || !has_capacity(e) || target[e.slot].is_some() {
            continue;
        }
        if e.ug == Ug::Input {
            if let Some(pair) = net.next[e.slot] {
                if allowed(&ents[pair]) {
                    set_edges(e.slot, i, vec![pair], &mut edge_lists);
                }
            }
            continue;
        }
        let (sx, sy) = e.dir.step();
        let mut neighbours = Vec::new();
        for dy in 0..e.height {
            for dx in 0..e.width {
                let Some(n) = net.tiles.get(e.tx + dx + sx, e.ty + dy + sy) else {
                    continue;
                };
                let ne = &ents[n];
                if !has_capacity(ne) || !allowed(ne) || ne.dir == e.dir.opposite() {
                    continue;
                }
                if ne.ug == Ug::Output && ne.dir == e.dir {
                    continue;
                }
                if ne.kind == Kind::Splitter && ne.dir != e.dir {
                    continue;
                }
                neighbours.push(n);
            }
        }
        set_edges(e.slot, i, neighbours, &mut edge_lists);
    }
    let edges_of = |slot: usize| edge_at[slot].map(|k| &edge_lists[k].1);

    // Reachable sets by source entity ID (sorted slots) and the resource first claimed for each entity.
    let mut reached_by: Vec<Option<Vec<usize>>> = vec![None; v.slots];
    let mut resource_of: Vec<Option<usize>> = vec![None; v.slots];
    let mut seen = vec![0u32; v.slots];
    let mut stamp = 0u32;
    struct Group {
        resource: usize,
        sources: Vec<(usize, f64)>,
        targets: Vec<(usize, f64)>,
    }
    let mut groups: Vec<Group> = Vec::new();
    // Place of each `(group, is_target, entity)` in the list of its group.
    let mut end_at: HashMap<(usize, bool, usize), usize> = HashMap::new();
    let mut bump = |group: &mut Group, g: usize, is_target: bool, entity: usize, rate: f64| {
        let list = if is_target {
            &mut group.targets
        } else {
            &mut group.sources
        };
        let at = *end_at.entry((g, is_target, entity)).or_insert(list.len());
        match list.get_mut(at) {
            Some((_, r)) => *r += rate,
            None => list.push((entity, 0.0 + rate)),
        }
    };
    for flow in &bp.belt_flows {
        let from = at(flow.source.tx, flow.source.ty);
        let to = at(flow.target.tx, flow.target.ty);
        let resource = flow.source.item_id;
        let (Some(from), Some(to)) = (
            from.filter(|&f| has_capacity(&ents[f])),
            to.filter(|&t| has_capacity(&ents[t])),
        ) else {
            let missing_source = from.is_none_or(|f| !has_capacity(&ents[f]));
            let key = if missing_source {
                flow.source.port_key
            } else {
                flow.target.port_key
            };
            issues.push(Issue::whole(
                IssueCode::CompactBeltPort,
                [resource as i32, key, -1],
                [0.0; 2],
            ));
            continue;
        };
        let from_slot = ents[from].slot;
        if reached_by[from_slot].is_none() {
            stamp += 1;
            seen[from_slot] = stamp;
            let mut reachable = vec![from_slot];
            let mut queue = vec![from];
            let mut head = 0;
            while head < queue.len() {
                let entity = queue[head];
                head += 1;
                let e = &ents[entity];
                let existing = resource_of[e.slot].or(target[e.slot]);
                if let Some(existing) = existing.filter(|&x| x != resource) {
                    let mut issue =
                        Issue::at(IssueCode::BeltFlowMix, MIX_CORRIDOR, v.domain, e, None);
                    issue.aux = [existing as i32, resource as i32, -1];
                    issues.push(issue);
                }
                resource_of[e.slot] = Some(resource);
                if let Some(next) = edges_of(e.slot) {
                    for &c in next {
                        let cs = ents[c].slot;
                        if seen[cs] == stamp {
                            continue;
                        }
                        seen[cs] = stamp;
                        reachable.push(cs);
                        queue.push(c);
                    }
                }
            }
            reachable.sort_unstable();
            reached_by[from_slot] = Some(reachable);
        }
        let reachable = reached_by[from_slot].as_ref().expect("set above");
        if reachable.binary_search(&ents[to].slot).is_err() {
            let mut issue = Issue::at(
                IssueCode::CompactBeltDisconnected,
                0,
                v.domain,
                &ents[to],
                Some(&ents[from]),
            );
            issue.aux = [resource as i32, flow.source.port_key, flow.target.port_key];
            issues.push(issue);
        }
        let g = match groups.iter().position(|g| g.resource == resource) {
            Some(g) => g,
            None => {
                groups.push(Group {
                    resource,
                    sources: Vec::new(),
                    targets: Vec::new(),
                });
                groups.len() - 1
            }
        };
        bump(&mut groups[g], g, false, from, flow.rate);
        bump(&mut groups[g], g, true, to, flow.rate);
    }

    // Entities and edges of each resource in the order the TypeScript rule visits them.
    let mut members: Vec<Vec<usize>> = vec![Vec::new(); groups.len()];
    let mut edge_groups: Vec<Vec<usize>> = vec![Vec::new(); groups.len()];
    let mut group_by_item: Vec<Option<usize>> = vec![None; bp.num_items];
    for (g, group) in groups.iter().enumerate() {
        group_by_item[group.resource] = Some(g);
    }
    for (i, e) in ents.iter().enumerate() {
        if let Some(g) = resource_of[e.slot].and_then(|r| group_by_item[r]) {
            members[g].push(i);
        }
    }
    for (k, (from, _)) in edge_lists.iter().enumerate() {
        if let Some(g) = resource_of[ents[*from].slot].and_then(|r| group_by_item[r]) {
            edge_groups[g].push(k);
        }
    }
    let mut node_of: Vec<(usize, usize)> = vec![(0, 0); v.slots];
    for (g, group) in groups.iter().enumerate() {
        let mut network = Capacity::new();
        for &i in &members[g] {
            let e = &ents[i];
            let input = network.add_node();
            let output = network.add_node();
            let lanes = if e.kind == Kind::Splitter { 2.0 } else { 1.0 };
            network.connect(input, output, lanes * e.capacity);
            node_of[e.slot] = (input, output);
        }
        let in_group = |slot: usize| resource_of[slot] == Some(group.resource);
        for &k in &edge_groups[g] {
            let (from, ref destinations) = edge_lists[k];
            let a = node_of[ents[from].slot];
            for &to in destinations {
                if in_group(ents[to].slot) {
                    let b = node_of[ents[to].slot];
                    network.connect(a.1, b.0, ents[to].capacity);
                }
            }
        }
        for &(entity, rate) in &group.sources {
            if in_group(ents[entity].slot) {
                network.connect(Capacity::SOURCE, node_of[ents[entity].slot].0, rate);
            }
        }
        let mut expected = 0.0;
        for &(entity, rate) in &group.targets {
            if in_group(ents[entity].slot) {
                network.connect(node_of[ents[entity].slot].1, Capacity::SINK, rate);
            }
            expected += rate;
        }
        let total = network.solve();
        if total + CORRIDOR_EPS < expected {
            issues.push(Issue::whole(
                IssueCode::ThroughputCompactBelts,
                [group.resource as i32, -1, -1],
                [total, expected],
            ));
        }
    }
    validate_port_directions(bp, v, &net, issues);
}

/// The ports of every validation domain, each list in `bp.all_block_ports` order: one pass serves every domain.
pub(crate) fn ports_by_domain(bp: &BlueprintInput) -> Vec<Vec<&BlockPortFull>> {
    let mut ports: Vec<Vec<&BlockPortFull>> = vec![Vec::new(); bp.domains.len()];
    for port in &bp.all_block_ports {
        if let Some(list) = ports.get_mut(port.domain) {
            list.push(port);
        }
    }
    ports
}

pub(crate) fn spec_side(side: CardinalDir) -> PortSide {
    match side {
        CardinalDir::N => PortSide::Top,
        CardinalDir::E => PortSide::Right,
        CardinalDir::S => PortSide::Bottom,
        CardinalDir::W => PortSide::Left,
    }
}

/// `BeltRoutingRule.validate`. Output: `[issues, …ISSUE_INTS per issue]` and two floats per issue (the corridor
/// throughput and its plan for `THROUGHPUT_COMPACT_BELTS`, zeros otherwise).
pub fn validate_belt_routing(bp: &BlueprintInput) -> ValidatorOutput {
    let mut issues = Vec::new();
    let whole = |domain: i32, ents: Vec<Ent>, inputs, outputs| {
        let mut ents = ents;
        let slots = assign_slots(&mut ents);
        View {
            ents,
            slots,
            width: bp.width,
            height: bp.height,
            inputs,
            outputs,
            domain,
        }
    };
    let port = |p: &crate::format::PortInput| Port {
        is_fluid: p.is_fluid,
        has_offset: p.has_offset,
        side: p.side,
        offset: p.offset_tile,
        item: p.item_id,
    };
    if bp.is_compact {
        let members = domains_entities(bp);
        let block_ports = ports_by_domain(bp);
        for (d, (members, block)) in members.into_iter().zip(&bp.blocks).enumerate() {
            let mut ents = view(bp, members.into_iter(), block.tx, block.ty);
            let slots = assign_slots(&mut ents);
            let ports = block_ports[d].iter().copied();
            let spec = |p: &BlockPortFull| {
                let (lx, ly) = (p.tx - block.tx, p.ty - block.ty);
                Port {
                    is_fluid: p.is_fluid,
                    has_offset: true,
                    side: spec_side(p.side),
                    offset: if matches!(p.side, CardinalDir::N | CardinalDir::S) {
                        lx
                    } else {
                        ly
                    },
                    item: p.item_id,
                }
            };
            let v = View {
                ents,
                slots,
                width: block.width,
                height: block.height,
                inputs: ports.clone().filter(|p| p.is_input).map(spec).collect(),
                outputs: ports.filter(|p| !p.is_input).map(spec).collect(),
                domain: d as i32,
            };
            validate_plain(bp, &v, &mut issues);
        }
        let v = whole(
            -1,
            view(bp, 0..bp.entities.len(), 0, 0),
            bp.inputs.iter().map(port).collect(),
            bp.outputs.iter().map(port).collect(),
        );
        validate_corridors(bp, &v, &mut issues);
    } else {
        let v = whole(
            -1,
            view(bp, 0..bp.entities.len(), 0, 0),
            bp.inputs.iter().map(port).collect(),
            bp.outputs.iter().map(port).collect(),
        );
        validate_plain(bp, &v, &mut issues);
    }

    let mut ints = Vec::with_capacity(1 + issues.len() * ISSUE_INTS);
    let mut floats = Vec::with_capacity(issues.len() * 2);
    ints.push(issues.len() as i32);
    for i in &issues {
        ints.extend_from_slice(&[
            i.code as i32,
            i.kind,
            i.domain,
            i.entity,
            i.tx,
            i.ty,
            i.from,
            i.aux[0],
            i.aux[1],
            i.aux[2],
        ]);
        floats.extend_from_slice(&i.floats);
    }
    ValidatorOutput { ints, floats }
}
