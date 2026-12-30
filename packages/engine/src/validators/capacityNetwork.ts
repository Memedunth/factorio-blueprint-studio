const epsilon = 1e-8;

/** Small residual networks used to apportion demand among shared inserters and parallel pumps. */
export class CapacityNetwork {
  private readonly edges: Array<Array<{ to: number; capacity: number; reverse: number }>> = [[], []];
  static readonly source = 0;
  static readonly sink = 1;

  addNode(): number {
    return this.edges.push([]) - 1;
  }

  connect(from: number, to: number, capacity: number): void {
    if (from === to || capacity <= epsilon) return;
    const outgoing = this.edges[from]!;
    const incoming = this.edges[to]!;
    incoming.push({ to: from, capacity: 0, reverse: outgoing.length });
    outgoing.push({ to, capacity, reverse: incoming.length - 1 });
  }

  solve() {
    const { source, sink } = CapacityNetwork;
    let total = 0;
    // Breadth-first search in flat arrays: a heating network of thousands of pipes is searched once per consumer.
    const nodes = this.edges.length;
    const visited = new Uint8Array(nodes);
    const cameFrom = new Int32Array(nodes);
    const cameBy = new Int32Array(nodes);
    const queue = new Int32Array(nodes);
    for (;;) {
      visited.fill(0);
      queue[0] = source;
      visited[source] = 1;
      let length = 1;
      for (let head = 0; head < length && !visited[sink]; head++) {
        const from = queue[head]!;
        const edges = this.edges[from]!;
        for (let index = 0; index < edges.length; index++) {
          const { to, capacity } = edges[index]!;
          if (capacity <= epsilon || visited[to]) continue;
          visited[to] = 1;
          cameFrom[to] = from;
          cameBy[to] = index;
          queue[length++] = to;
        }
      }
      if (!visited[sink]) return { total, reachable: new Set(queue.subarray(0, length)) };
      let rate = Infinity;
      for (let to = sink; to !== source;) {
        const from = cameFrom[to]!;
        rate = Math.min(rate, this.edges[from]![cameBy[to]!]!.capacity);
        to = from;
      }
      for (let to = sink; to !== source;) {
        const from = cameFrom[to]!;
        const edge = this.edges[from]![cameBy[to]!]!;
        edge.capacity -= rate;
        this.edges[to]![edge.reverse]!.capacity += rate;
        to = from;
      }
      total += rate;
    }
  }
}
