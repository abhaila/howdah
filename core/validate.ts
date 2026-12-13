/**
 * Every-path-has-a-writer validation (shaping A0.3, from Orbital's strongest engine idea).
 *
 * For every node N and every key k that N reads, EVERY path entry → N must pass through
 * the writer of k (publishing on success) before reaching N. If any writer-free path
 * exists, the graph is rejected before a run starts — a context read can then only fail
 * at runtime through an engine bug, never a graph bug.
 *
 * Method: forward MUST-analysis to a fixpoint.
 *
 *          in(entry)  = declared run inputs
 *          in(N)      = ⋂ out(P) over predecessors P     (⊤ = all keys, before first pass)
 *          out(N)     = in(N) ∪ writes(N)
 *
 *   The intersection makes it a MUST analysis: a key survives only if it is written on
 *   every incoming path. Cycles converge because sets only shrink from ⊤.
 *
 *   Node kinds do not matter here: every node — including an `approval` node, whose reads
 *   are its proposal + base keys and whose writes are its decision + feedback keys — is
 *   projected to reads/writes by Graph.toShape() (core/graph.ts nodeReads/nodeWrites).
 *
 *   HOW-73 — parallel steps. A node with `branches` forks: each branch's in-set is out(P)
 *   (its only predecessor), so a branch never sees a sibling's writes; and what P contributes
 *   to any OTHER successor (its join) is out(P) ∪ writes(every branch), because the join is
 *   reached only once every branch has succeeded. That union is the whole of join semantics
 *   for a MUST analysis.
 *
 *   HOW-101 — a node's own scopes. ContextStore.beginAttempt(N) runs BEFORE N reads anything,
 *   and it veils N's own `cleared` writes and invalidates its own `per-visit` writes. So what
 *   N may read is not in(N) but
 *
 *          available(N) = in(N) \ { k ∈ writes(N) : scope(k) ≠ sticky }     (GraphShape `hides`)
 *
 *   out(N) is unchanged: the attempt publishes on success, so successors and N's own edge
 *   conditions (checked against out(from)) still see the fresh value. A "revise X" step that
 *   reads and rewrites a `cleared` X used to validate clean and then fail at run time with
 *   "X is veiled (writer mid-attempt)".
 *
 *   Reachability. A node not reachable from entry gets in = ∅ (as a node with no predecessors
 *   always did), and an unreachable predecessor neither lends nor removes keys from a reachable
 *   node's in-set. Without this an unreachable cycle kept its ⊤ start value and its reads were
 *   never checked.
 *
 *   What remains a runtime property: a DIFFERENT writer's `per-visit` invalidation inside a
 *   loop — a read of another step's `per-visit` key can still fail legally once that writer
 *   re-enters; declare such reads with that in mind.
 */

export interface GraphShape {
  entry: string;
  /** run inputs: available at entry (shaping: `inputs="work,notes?"` — required ones only) */
  inputs: string[];
  /** `branches` (HOW-73): this node is a parallel fork over these nodes — see the header */
  /**
   * `hides` (HOW-101): the node's OWN non-sticky writes and their scope — its attempt veils or
   * invalidates them before it reads, so they are never available to the node itself.
   */
  nodes: Record<string, { reads: string[]; writes: string[]; branches?: string[]; hides?: Record<string, HiddenScope> }>;
  /** condition reads are evaluated AFTER `from` completes: checked against out(from) */
  edges: Array<{ from: string; to: string; reads?: string[] }>;
}

/** HOW-101: the scopes under which a node's own attempt hides a key from itself */
export type HiddenScope = "cleared" | "per-visit";

export interface Violation {
  node: string;
  key: string;
  /** one writer-free path from entry to the reading node, for the error message */
  witness: string[];
  /**
   * HOW-101: set when the read fails only because the node also writes `key` with this scope,
   * so its own attempt hides the value before it can read it. `witness` is then empty.
   */
  ownScope?: HiddenScope;
}

export function validateGraph(g: GraphShape): Violation[] {
  const ids = Object.keys(g.nodes);
  const idSet = new Set(ids);
  if (!idSet.has(g.entry)) throw new Error(`entry node not in graph: ${g.entry}`);
  for (const e of g.edges) {
    if (!idSet.has(e.from)) throw new Error(`edge from unknown node: ${e.from}`);
    if (!idSet.has(e.to)) throw new Error(`edge to unknown node: ${e.to}`);
  }

  // HOW-101: reachability first, so an unreachable cycle cannot keep its ⊤ start value
  const reachable = new Set<string>([g.entry]);
  const frontier = [g.entry];
  while (frontier.length) {
    const from = frontier.pop()!;
    for (const e of g.edges)
      if (e.from === from && !reachable.has(e.to)) { reachable.add(e.to); frontier.push(e.to); }
  }

  // only reachable predecessors count: an unreachable one neither lends nor removes keys
  const preds = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of g.edges) if (reachable.has(e.from)) preds.get(e.to)!.push(e.from);

  const allKeys = new Set<string>(g.inputs);
  for (const n of Object.values(g.nodes)) for (const w of n.writes) allKeys.add(w);

  // HOW-73: what a parallel step hands a non-branch successor (its join): out(P) ∪ every branch's writes
  const joinWrites = new Map<string, string[]>();
  for (const [id, n] of Object.entries(g.nodes))
    if (n.branches) joinWrites.set(id, n.branches.flatMap((b) => g.nodes[b]?.writes ?? []));
  const contribution = (p: string, to: string): Set<string> => {
    const base = out.get(p)!;
    const extra = joinWrites.get(p);
    if (!extra || g.nodes[p]!.branches!.includes(to)) return base;
    return new Set([...base, ...extra]);
  };

  // ⊤-initialised MUST analysis
  const TOP = new Set(allKeys);
  const out = new Map<string, Set<string>>(ids.map((id) => [id, new Set(TOP)]));
  const inSets = new Map<string, Set<string>>();

  let changed = true;
  while (changed) {
    changed = false;
    for (const id of ids) {
      const ps = preds.get(id)!;
      let inSet: Set<string>;
      if (id === g.entry) {
        inSet = new Set(g.inputs);
      } else if (ps.length === 0 || !reachable.has(id)) {
        inSet = new Set(); // unreachable-from-entry gets ⊥; reads there will be flagged
      } else {
        inSet = new Set(contribution(ps[0]!, id));
        for (const p of ps.slice(1)) {
          const po = contribution(p, id);
          for (const k of inSet) if (!po.has(k)) inSet.delete(k);
        }
      }
      inSets.set(id, inSet);
      const newOut = new Set(inSet);
      for (const w of g.nodes[id]!.writes) newOut.add(w);
      const oldOut = out.get(id)!;
      if (newOut.size !== oldOut.size || [...newOut].some((k) => !oldOut.has(k))) {
        out.set(id, newOut);
        changed = true;
      }
    }
  }

  const violations: Violation[] = [];
  for (const id of ids) {
    const available = inSets.get(id) ?? new Set();
    const hides = g.nodes[id]!.hides ?? {};
    for (const key of g.nodes[id]!.reads) {
      const ownScope = Object.hasOwn(hides, key) ? hides[key] : undefined;
      if (ownScope) {
        // HOW-101: beginAttempt hides it whatever reached this node — available(N) = in(N) \ hides
        violations.push({ node: id, key, witness: [], ownScope });
      } else if (!available.has(key)) {
        violations.push({ node: id, key, witness: witnessPath(g, id, key) });
      }
    }
  }
  // edge-condition reads: evaluated at from's exit, so out(from) is the availability set
  for (const e of g.edges) {
    for (const key of e.reads ?? []) {
      if (!out.get(e.from)!.has(key)) {
        violations.push({ node: `${e.from} → ${e.to} (condition)`, key, witness: witnessPath(g, e.from, key) });
      }
    }
  }
  return violations;
}

/** BFS from entry to `target` avoiding writers of `key` — the path that proves the hole. */
function witnessPath(g: GraphShape, target: string, key: string): string[] {
  if (g.inputs.includes(key)) return []; // shouldn't happen: inputs are always available
  // HOW-73: a parallel step counts as a writer of whatever one of its branches writes
  const writes = (n: GraphShape["nodes"][string]): boolean =>
    n.writes.includes(key) || (n.branches ?? []).some((b) => g.nodes[b]?.writes.includes(key));
  const writers = new Set(Object.entries(g.nodes).filter(([, n]) => writes(n)).map(([id]) => id));
  const queue: string[][] = [[g.entry]];
  const seen = new Set([g.entry]);
  while (queue.length) {
    const path = queue.shift()!;
    const last = path[path.length - 1]!;
    if (last === target) return path;
    // a path through a writer would satisfy the read; witness must avoid writers
    if (writers.has(last)) continue;
    for (const e of g.edges) {
      if (e.from === last && !seen.has(e.to)) {
        seen.add(e.to);
        queue.push([...path, e.to]);
      }
    }
  }
  return [];
}

export function formatViolations(vs: Violation[]): string {
  return vs
    .map((v) =>
      v.ownScope
        ? `node "${v.node}" reads "${v.key}", which it also writes with scope "${v.ownScope}" — its own attempt ` +
          `hides that value before it can read it (make "${v.key}" sticky, or read a different key)`
        : `node "${v.node}" reads "${v.key}" but no writer covers every path` +
          (v.witness.length ? ` — writer-free path: ${v.witness.join(" → ")}` : ""),
    )
    .join("\n");
}

/**
 * HOW-54: the nodes that sit on a CYCLE — a strongly connected component of more than one node,
 * or a node with an edge to itself. Tarjan's algorithm, iterative so a long graph cannot blow
 * the stack. Computed from the shape alone (no conditions are evaluated), so it is the set of
 * nodes a run COULD revisit: the only place "this visit changed nothing" can mean a stalled loop.
 */
export function cycleNodes(g: Pick<GraphShape, "nodes" | "edges">): Set<string> {
  const ids = Object.keys(g.nodes);
  const succ = new Map<string, string[]>(ids.map((id) => [id, []]));
  const selfLoop = new Set<string>();
  for (const e of g.edges) {
    succ.get(e.from)?.push(e.to);
    if (e.from === e.to) selfLoop.add(e.from);
  }
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out = new Set<string>(selfLoop);
  let next = 0;
  for (const root of ids) {
    if (index.has(root)) continue;
    // each frame: the node and how many of its successors have been visited
    const work: Array<{ v: string; i: number }> = [{ v: root, i: 0 }];
    index.set(root, next); low.set(root, next); next++;
    stack.push(root); onStack.add(root);
    while (work.length) {
      const frame = work.at(-1)!;
      const ws = succ.get(frame.v) ?? [];
      if (frame.i < ws.length) {
        const w = ws[frame.i++]!;
        if (!index.has(w)) {
          index.set(w, next); low.set(w, next); next++;
          stack.push(w); onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) low.set(frame.v, Math.min(low.get(frame.v)!, index.get(w)!));
        continue;
      }
      work.pop();
      const parent = work.at(-1);
      if (parent) low.set(parent.v, Math.min(low.get(parent.v)!, low.get(frame.v)!));
      if (low.get(frame.v) === index.get(frame.v)) {
        const scc: string[] = [];
        for (;;) {
          const w = stack.pop()!;
          onStack.delete(w);
          scc.push(w);
          if (w === frame.v) break;
        }
        if (scc.length > 1) for (const w of scc) out.add(w);
      }
    }
  }
  return out;
}
