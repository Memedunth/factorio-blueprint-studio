//! `CapacityNetwork` (`validators/capacityNetwork.ts`): Edmonds–Karp on a residual graph, augmenting paths in the
//! same BFS order, so totals come out bit for bit the same.
//!
//! Parts of the network that meet only at the source and the sink do not change each other's paths. The search over
//! the whole network finds the shortest path of any part first and, among equally long ones, the path whose first edge
//! comes first at the source, because a queue keeps the order of the first steps on every level. So each part is
//! searched on its own and a heap merges their paths into that same order: a factory of many separate corridors costs
//! the sum of its corridors, not their product.

use std::cmp::Reverse;
use std::collections::BinaryHeap;

/// `epsilon` of `capacityNetwork.ts`.
const CAPACITY_EPS: f64 = 1e-8;

pub(crate) struct Capacity {
    edges: Vec<Vec<(usize, f64, usize)>>,
}

/// The place of a path in the order of the whole search: its number of edges and its first edge at the source.
type PathKey = (usize, usize);

/// A part of the network between the source and the sink.
struct Part {
    /// Edges of the source into this part, ascending.
    entries: Vec<usize>,
    /// The node and the edge the path found last enters the sink by.
    last: (usize, usize),
}

/// Buffers of the searches: a node belongs to one part, so its `parent` lasts until that part is searched again.
struct Search {
    parent: Vec<(usize, usize)>,
    seen: Vec<u32>,
    stamp: u32,
    queue: Vec<usize>,
}

impl Capacity {
    pub(crate) const SOURCE: usize = 0;
    pub(crate) const SINK: usize = 1;

    pub(crate) fn new() -> Self {
        Self {
            edges: vec![Vec::new(), Vec::new()],
        }
    }

    pub(crate) fn add_node(&mut self) -> usize {
        self.edges.push(Vec::new());
        self.edges.len() - 1
    }

    pub(crate) fn connect(&mut self, from: usize, to: usize, capacity: f64) {
        if from == to || capacity <= CAPACITY_EPS {
            return;
        }
        let out_len = self.edges[from].len();
        self.edges[to].push((from, 0.0, out_len));
        let in_len = self.edges[to].len();
        self.edges[from].push((to, capacity, in_len - 1));
    }

    /// The maximal flow from the source to the sink.
    pub(crate) fn solve(&mut self) -> f64 {
        self.solve_reachable().0
    }

    /// The maximal flow and, by node, whether the last search reached it: the `reachable` set of the TypeScript
    /// network, the source side of a minimal cut.
    pub(crate) fn solve_reachable(&mut self) -> (f64, Vec<bool>) {
        let n = self.edges.len();
        let mut total = 0.0;
        let mut reachable = vec![false; n];
        reachable[Self::SOURCE] = true;
        let mut parts = self.parts();
        let mut search = Search {
            parent: vec![(0, 0); n],
            seen: vec![0; n],
            stamp: 0,
            queue: Vec::with_capacity(n),
        };
        let mut paths: BinaryHeap<Reverse<(PathKey, usize)>> = BinaryHeap::new();
        for (index, part) in parts.iter_mut().enumerate() {
            if let Some(key) = self.path(part, &mut search, &mut reachable) {
                paths.push(Reverse((key, index)));
            }
        }
        while let Some(Reverse((_, index))) = paths.pop() {
            let part = &mut parts[index];
            let before = |to: usize| match to {
                Self::SINK => part.last,
                _ => search.parent[to],
            };
            let mut rate = f64::INFINITY;
            let mut to = Self::SINK;
            while to != Self::SOURCE {
                let (from, index) = before(to);
                rate = rate.min(self.edges[from][index].1);
                to = from;
            }
            let mut to = Self::SINK;
            while to != Self::SOURCE {
                let (from, index) = before(to);
                let (_, _, reverse) = self.edges[from][index];
                self.edges[from][index].1 -= rate;
                self.edges[to][reverse].1 += rate;
                to = from;
            }
            total += rate;
            if let Some(key) = self.path(part, &mut search, &mut reachable) {
                paths.push(Reverse((key, index)));
            }
        }
        (total, reachable)
    }

    /// The shortest path of one part, first in the order of the whole search, or `None` after marking what the source
    /// still reaches there: nothing changes in the part from then on.
    fn path(
        &self,
        part: &mut Part,
        search: &mut Search,
        reachable: &mut [bool],
    ) -> Option<PathKey> {
        let Search {
            parent,
            seen,
            stamp,
            queue,
        } = search;
        *stamp += 1;
        queue.clear();
        seen[Self::SOURCE] = *stamp;
        for &index in &part.entries {
            let (to, capacity, _) = self.edges[Self::SOURCE][index];
            if capacity <= CAPACITY_EPS || seen[to] == *stamp {
                continue;
            }
            seen[to] = *stamp;
            parent[to] = (Self::SOURCE, index);
            queue.push(to);
        }
        let mut head = 0;
        while head < queue.len() {
            let from = queue[head];
            head += 1;
            for (index, &(to, capacity, _)) in self.edges[from].iter().enumerate() {
                if capacity <= CAPACITY_EPS {
                    continue;
                }
                if to == Self::SINK {
                    part.last = (from, index);
                    let mut length = 2;
                    let mut node = from;
                    while parent[node].0 != Self::SOURCE {
                        node = parent[node].0;
                        length += 1;
                    }
                    return Some((length, parent[node].1));
                }
                if seen[to] != *stamp {
                    seen[to] = *stamp;
                    parent[to] = (from, index);
                    queue.push(to);
                }
            }
        }
        for &node in queue.iter() {
            reachable[node] = true;
        }
        None
    }

    /// Parts in the order of their first edge at the source; nothing joins the source and the sink directly.
    fn parts(&self) -> Vec<Part> {
        let mut parts: Vec<Part> = Vec::new();
        let mut part_of = vec![usize::MAX; self.edges.len()];
        let mut stack = Vec::new();
        for (index, &(first, _, _)) in self.edges[Self::SOURCE].iter().enumerate() {
            debug_assert_ne!(first, Self::SINK);
            if part_of[first] == usize::MAX {
                part_of[first] = parts.len();
                stack.push(first);
                while let Some(node) = stack.pop() {
                    for &(to, _, _) in &self.edges[node] {
                        if to > Self::SINK && part_of[to] == usize::MAX {
                            part_of[to] = parts.len();
                            stack.push(to);
                        }
                    }
                }
                parts.push(Part {
                    entries: Vec::new(),
                    last: (0, 0),
                });
            }
            parts[part_of[first]].entries.push(index);
        }
        parts
    }
}

#[cfg(test)]
mod tests {
    use super::{Capacity, CAPACITY_EPS};

    /// The search over the whole network at once, as `capacityNetwork.ts` runs it.
    fn solve_whole(edges: &mut [Vec<(usize, f64, usize)>]) -> (f64, Vec<bool>) {
        let mut total = 0.0;
        loop {
            let mut parent: Vec<Option<(usize, usize)>> = vec![None; edges.len()];
            let mut seen = vec![false; edges.len()];
            seen[Capacity::SOURCE] = true;
            let mut queue = vec![Capacity::SOURCE];
            let mut head = 0;
            while head < queue.len() && !seen[Capacity::SINK] {
                let from = queue[head];
                head += 1;
                for (index, &(to, capacity, _)) in edges[from].iter().enumerate() {
                    if capacity > CAPACITY_EPS && !seen[to] {
                        seen[to] = true;
                        parent[to] = Some((from, index));
                        queue.push(to);
                    }
                }
            }
            if !seen[Capacity::SINK] {
                return (total, seen);
            }
            let mut path = Vec::new();
            let mut to = Capacity::SINK;
            while let Some((from, index)) = parent[to] {
                path.push((from, index));
                to = from;
            }
            let rate = path.iter().fold(f64::INFINITY, |rate, &(from, index)| {
                rate.min(edges[from][index].1)
            });
            for (from, index) in path {
                let (to, _, reverse) = edges[from][index];
                edges[from][index].1 -= rate;
                edges[to][reverse].1 += rate;
            }
            total += rate;
        }
    }

    #[test]
    fn parts_give_the_flow_of_the_whole_search_bit_for_bit() {
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        let mut next = |below: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 11) as usize % below
        };
        let mut saturated = 0;
        for round in 0..3000 {
            let mut network = Capacity::new();
            let parts = 1 + next(6);
            for _ in 0..parts {
                let nodes: Vec<usize> = (0..1 + next(9)).map(|_| network.add_node()).collect();
                let rate =
                    |value: usize| value as f64 / 7.0 + if round % 3 == 0 { 0.0 } else { 0.1 };
                for _ in 0..next(3 * nodes.len() + 1) {
                    let (a, b) = (nodes[next(nodes.len())], nodes[next(nodes.len())]);
                    network.connect(a, b, rate(next(20)));
                }
                for _ in 0..next(5) {
                    network.connect(Capacity::SOURCE, nodes[next(nodes.len())], rate(next(20)));
                }
                for _ in 0..next(5) {
                    network.connect(nodes[next(nodes.len())], Capacity::SINK, rate(next(20)));
                }
            }
            // Sources of the parts interleave at the source, as those of corridors do.
            for _ in 0..next(6) {
                let node = 2 + next(network.edges.len() - 2);
                network.connect(Capacity::SOURCE, node, next(9) as f64 / 3.0);
            }
            let mut whole = network.edges.clone();
            let (total, reachable) = solve_whole(&mut whole);
            let (actual, actual_reachable) = network.solve_reachable();
            assert_eq!(actual.to_bits(), total.to_bits(), "round {round}");
            assert_eq!(actual_reachable, reachable, "round {round}");
            let bits = |edges: &[Vec<(usize, f64, usize)>]| -> Vec<u64> {
                edges.iter().flatten().map(|e| e.1.to_bits()).collect()
            };
            assert_eq!(bits(&network.edges), bits(&whole), "round {round}");
            saturated += (total > 0.0) as usize;
        }
        assert!(saturated > 1000);
    }

    /// A search stays in its part, so separate corridors must not end up in one.
    #[test]
    fn separate_corridors_are_searched_apart() {
        for corridors in [10, 1_000] {
            let mut network = Capacity::new();
            for _ in 0..corridors {
                let (from, to) = (network.add_node(), network.add_node());
                network.connect(Capacity::SOURCE, from, 1.0);
                network.connect(from, to, 2.0);
                network.connect(to, Capacity::SINK, 1.0);
            }
            let parts = network.parts();
            assert_eq!(parts.len(), corridors);
            assert!(parts.iter().all(|part| part.entries.len() == 1));
        }
    }
}
