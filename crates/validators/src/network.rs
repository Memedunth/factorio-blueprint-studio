//! Deterministic lane-level transport network (`packages/engine/src/grid/laneNetwork.ts`).

use crate::format::{BlueprintInput, CardinalDir, EntityRole};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeKind {
    Belt,
    UndergroundInput,
    UndergroundOutput,
    Splitter,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaneMapping {
    Keep,
    Lane(usize),
}

#[derive(Clone, Debug)]
pub struct LaneNode {
    pub index: usize,
    pub entity_idx: usize,
    pub id: i32,
    pub tx: i32,
    pub ty: i32,
    pub proto_key: i32,
    pub kind: NodeKind,
    pub dir: CardinalDir,
    pub capacity: f64,
    pub halves: Vec<(i32, i32)>,
    pub max_ug_dist: i32,
    pub input_priority: Option<usize>,
    pub output_priority: Option<usize>,
    pub filter_item_id: Option<usize>,
}

#[derive(Clone, Copy, Debug)]
pub struct LaneEdge {
    pub from: usize,
    pub to: usize,
    pub mapping: LaneMapping,
    pub half: Option<usize>,
    pub to_half: Option<usize>,
    pub unmodeled: bool,
}

/// The largest bounding box (tiles) of a dense grid, and the largest number of pages of a paged one.
const MAX_CELLS: usize = 4_000_000;
/// Side of a page in tiles.
const PAGE: usize = 64;

/// Fast deterministic tile lookup: dense bounding-box grid, pages of tiles for huge factories and a `BTreeMap` fallback
/// for huge sparse coordinates.
pub enum TileMap<T> {
    Dense {
        min_x: i32,
        min_y: i32,
        width: usize,
        height: usize,
        cells: Vec<Option<T>>,
    },
    /// Pages are filled on the first insert there.
    Paged {
        min_x: i32,
        min_y: i32,
        width: usize,
        height: usize,
        pages: Vec<Option<Box<[Option<T>]>>>,
    },
    Sparse(BTreeMap<(i32, i32), T>),
}

impl<T: Copy> TileMap<T> {
    pub fn from_bounds(coords: impl Iterator<Item = (i32, i32)>) -> Self {
        let mut min_x = i32::MAX;
        let mut min_y = i32::MAX;
        let mut max_x = i32::MIN;
        let mut max_y = i32::MIN;
        let mut any = false;
        for (x, y) in coords {
            any = true;
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
        if !any {
            return Self::Dense {
                min_x: 0,
                min_y: 0,
                width: 0,
                height: 0,
                cells: Vec::new(),
            };
        }
        let w = (max_x as i64 - min_x as i64 + 1) as usize;
        let h = (max_y as i64 - min_y as i64 + 1) as usize;
        if let Some(area) = w.checked_mul(h).filter(|&area| area <= MAX_CELLS) {
            return Self::Dense {
                min_x,
                min_y,
                width: w,
                height: h,
                cells: vec![None; area],
            };
        }
        if let Some(count) = w
            .div_ceil(PAGE)
            .checked_mul(h.div_ceil(PAGE))
            .filter(|&count| count <= MAX_CELLS)
        {
            return Self::Paged {
                min_x,
                min_y,
                width: w,
                height: h,
                pages: vec![None; count],
            };
        }
        Self::Sparse(BTreeMap::new())
    }

    /// Page of the tile at `(dx, dy)` from the corner of a map `width` tiles wide, and its cell there.
    fn page_cell(dx: usize, dy: usize, width: usize) -> (usize, usize) {
        (
            dy / PAGE * width.div_ceil(PAGE) + dx / PAGE,
            dy % PAGE * PAGE + dx % PAGE,
        )
    }

    pub fn insert(&mut self, tx: i32, ty: i32, value: T) {
        match self {
            Self::Dense {
                min_x,
                min_y,
                width,
                height,
                cells,
            } => {
                let dx = tx as i64 - *min_x as i64;
                let dy = ty as i64 - *min_y as i64;
                if dx >= 0 && dy >= 0 && (dx as usize) < *width && (dy as usize) < *height {
                    cells[dy as usize * *width + dx as usize] = Some(value);
                }
            }
            Self::Paged {
                min_x,
                min_y,
                width,
                height,
                pages,
            } => {
                let dx = tx as i64 - *min_x as i64;
                let dy = ty as i64 - *min_y as i64;
                if dx >= 0 && dy >= 0 && (dx as usize) < *width && (dy as usize) < *height {
                    let (page, cell) = Self::page_cell(dx as usize, dy as usize, *width);
                    pages[page].get_or_insert_with(|| vec![None; PAGE * PAGE].into_boxed_slice())
                        [cell] = Some(value);
                }
            }
            Self::Sparse(map) => {
                map.insert((tx, ty), value);
            }
        }
    }

    pub fn get(&self, tx: i32, ty: i32) -> Option<T> {
        match self {
            Self::Dense {
                min_x,
                min_y,
                width,
                height,
                cells,
            } => {
                let dx = tx as i64 - *min_x as i64;
                let dy = ty as i64 - *min_y as i64;
                if dx >= 0 && dy >= 0 && (dx as usize) < *width && (dy as usize) < *height {
                    cells[dy as usize * *width + dx as usize]
                } else {
                    None
                }
            }
            Self::Paged {
                min_x,
                min_y,
                width,
                height,
                pages,
            } => {
                let dx = tx as i64 - *min_x as i64;
                let dy = ty as i64 - *min_y as i64;
                if dx >= 0 && dy >= 0 && (dx as usize) < *width && (dy as usize) < *height {
                    let (page, cell) = Self::page_cell(dx as usize, dy as usize, *width);
                    pages[page].as_ref().and_then(|cells| cells[cell])
                } else {
                    None
                }
            }
            Self::Sparse(map) => map.get(&(tx, ty)).copied(),
        }
    }
}

/// Lane 0 is right of the travel direction and lane 1 is left.
#[inline]
pub fn lane_from_side(from: CardinalDir, along: CardinalDir) -> usize {
    let (dx, dy) = from.step();
    let (ax, ay) = along.step();
    if dx * ay - dy * ax > 0 {
        0
    } else {
        1
    }
}

pub struct LaneNetwork {
    pub nodes: Vec<LaneNode>,
    pub edges: Vec<LaneEdge>,
    pub by_tile: TileMap<usize>,
}

fn priority_to_half(v: i32) -> Option<usize> {
    match v {
        0 => Some(0),
        1 => Some(1),
        _ => None,
    }
}

pub fn build_lane_network(bp: &BlueprintInput) -> LaneNetwork {
    let mut order_by_id: Vec<usize> = (0..bp.entities.len()).collect();
    order_by_id.sort_by_key(|&idx| bp.entities[idx].id);

    let mut nodes = Vec::new();
    let mut tile_coords = Vec::new();
    for &entity_idx in &order_by_id {
        let e = &bp.entities[entity_idx];
        let kind = match e.role {
            EntityRole::Belt => NodeKind::Belt,
            EntityRole::Splitter => NodeKind::Splitter,
            EntityRole::UndergroundInput => NodeKind::UndergroundInput,
            EntityRole::UndergroundOutput => NodeKind::UndergroundOutput,
            _ => continue,
        };
        let mut halves = Vec::with_capacity((e.width * e.height).max(0) as usize);
        for dy in 0..e.height {
            for dx in 0..e.width {
                let coord = (e.tx + dx, e.ty + dy);
                halves.push(coord);
                tile_coords.push(coord);
            }
        }
        let (ax, ay) = e.dir.step();
        halves.sort_by_key(|&(tx, ty)| -ay * tx + ax * ty);
        let index = nodes.len();
        nodes.push(LaneNode {
            index,
            entity_idx,
            id: e.id,
            tx: e.tx,
            ty: e.ty,
            proto_key: e.proto_key,
            kind,
            dir: e.dir,
            capacity: e.belt_capacity,
            halves,
            max_ug_dist: if kind == NodeKind::UndergroundInput {
                e.aux0
            } else {
                0
            },
            input_priority: if kind == NodeKind::Splitter {
                priority_to_half(e.aux0)
            } else {
                None
            },
            output_priority: if kind == NodeKind::Splitter {
                priority_to_half(e.aux1)
            } else {
                None
            },
            filter_item_id: if kind == NodeKind::Splitter && e.aux2 >= 0 {
                Some(e.aux2 as usize)
            } else {
                None
            },
        });
    }

    let mut by_tile = TileMap::from_bounds(tile_coords.into_iter());
    for node in &nodes {
        for &(tx, ty) in &node.halves {
            by_tile.insert(tx, ty, node.index);
        }
    }

    #[derive(Clone, Copy)]
    struct PendingLink {
        from: usize,
        to: usize,
        half: Option<usize>,
        to_half: Option<usize>,
    }

    let mut edges = Vec::new();
    let mut pending: Vec<PendingLink> = Vec::new();

    for node in &nodes {
        if node.kind == NodeKind::UndergroundInput {
            let (dx, dy) = node.dir.step();
            let reach = node.max_ug_dist;
            for distance in 1..=(reach + 1) {
                if let Some(cand_idx) =
                    by_tile.get(node.tx + dx * distance, node.ty + dy * distance)
                {
                    let cand = &nodes[cand_idx];
                    if cand.proto_key != node.proto_key || cand.dir != node.dir {
                        continue;
                    }
                    if cand.kind == NodeKind::UndergroundOutput {
                        edges.push(LaneEdge {
                            from: node.index,
                            to: cand_idx,
                            mapping: LaneMapping::Keep,
                            half: None,
                            to_half: None,
                            unmodeled: false,
                        });
                    }
                    break;
                }
            }
            continue;
        }
        let (dx, dy) = node.dir.step();
        for (half, &(hx, hy)) in node.halves.iter().enumerate() {
            let tx = hx + dx;
            let ty = hy + dy;
            let Some(to_idx) = by_tile.get(tx, ty) else {
                continue;
            };
            let to = &nodes[to_idx];
            if to_idx == node.index || to.dir == node.dir.opposite() {
                continue;
            }
            if to.kind == NodeKind::Splitter && to.dir != node.dir {
                continue;
            }
            if to.kind == NodeKind::UndergroundOutput && to.dir == node.dir {
                continue;
            }
            let to_half = if to.kind == NodeKind::Splitter {
                to.halves.iter().position(|&h| h == (tx, ty))
            } else {
                None
            };
            pending.push(PendingLink {
                from: node.index,
                to: to_idx,
                half: if node.kind == NodeKind::Splitter {
                    Some(half)
                } else {
                    None
                },
                to_half,
            });
        }
    }

    let mut feeders_pos: Vec<Option<usize>> = vec![None; nodes.len()];
    let mut feeders: Vec<(usize, Vec<PendingLink>)> = Vec::new();
    for link in pending {
        if let Some(pos) = feeders_pos[link.to] {
            feeders[pos].1.push(link);
        } else {
            let pos = feeders.len();
            feeders_pos[link.to] = Some(pos);
            feeders.push((link.to, vec![link]));
        }
    }

    for (to_idx, links) in feeders {
        let to = &nodes[to_idx];
        let rear = links.iter().any(|l| nodes[l.from].dir == to.dir);
        let sides_count = links.iter().filter(|l| nodes[l.from].dir != to.dir).count();
        for link in links {
            let from_dir = nodes[link.from].dir;
            if from_dir == to.dir {
                edges.push(LaneEdge {
                    from: link.from,
                    to: link.to,
                    mapping: LaneMapping::Keep,
                    half: link.half,
                    to_half: link.to_half,
                    unmodeled: false,
                });
                continue;
            }
            let curve = to.kind == NodeKind::Belt && !rear && sides_count == 1;
            let mapping = if curve {
                LaneMapping::Keep
            } else {
                LaneMapping::Lane(lane_from_side(from_dir, to.dir))
            };
            edges.push(LaneEdge {
                from: link.from,
                to: link.to,
                mapping,
                half: link.half,
                to_half: link.to_half,
                unmodeled: to.kind != NodeKind::Belt,
            });
        }
    }

    edges.sort_by_key(|e| (e.from, e.to));
    LaneNetwork {
        nodes,
        edges,
        by_tile,
    }
}

#[cfg(test)]
mod tests {
    use super::TileMap;
    use std::collections::BTreeMap;

    #[test]
    fn every_size_of_tile_map_answers_as_a_map_of_coordinates() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut next = |below: i32| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            ((state >> 11) % below as u64) as i32
        };
        let mut kinds = [0; 3];
        for (width, height) in [
            (40, 30),
            (70, 90_000),
            (3_001, 2_999),
            (2_000_000, 1_900_000),
        ] {
            let corner = (next(200) - 100, next(200) - 100);
            let mut coords: Vec<(i32, i32)> = (0..5_000)
                .map(|_| (corner.0 + next(width), corner.1 + next(height)))
                .collect();
            coords.extend([corner, (corner.0 + width - 1, corner.1 + height - 1)]);
            let mut map = TileMap::from_bounds(coords.iter().copied());
            kinds[match map {
                TileMap::Dense { .. } => 0,
                TileMap::Paged { .. } => 1,
                TileMap::Sparse(_) => 2,
            }] += 1;
            let mut expected = BTreeMap::new();
            for (value, &(tx, ty)) in coords.iter().enumerate() {
                map.insert(tx, ty, value);
                expected.insert((tx, ty), value);
            }
            for &(tx, ty) in &coords {
                for (dx, dy) in [(0, 0), (1, 0), (0, 1), (-1, 0), (0, -1), (64, 64)] {
                    let at = (tx + dx, ty + dy);
                    assert_eq!(map.get(at.0, at.1), expected.get(&at).copied(), "{at:?}");
                }
            }
        }
        assert_eq!(kinds, [1, 2, 1]);
    }
}
