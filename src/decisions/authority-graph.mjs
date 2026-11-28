export function stronglyConnectedComponents(graph) {
  const reverse = new Map();
  for (const [from, targets] of graph) {
    if (!reverse.has(from)) reverse.set(from, new Set());
    for (const to of targets) {
      if (!reverse.has(to)) reverse.set(to, new Set());
      reverse.get(to).add(from);
    }
  }

  const visited = new Set();
  const finished = [];
  for (const start of graph.keys()) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack = [[start, graph.get(start)?.values() ?? [][Symbol.iterator]()]];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const next = frame[1].next();
      if (next.done) {
        finished.push(frame[0]);
        stack.pop();
      } else if (!visited.has(next.value)) {
        visited.add(next.value);
        stack.push([next.value, graph.get(next.value)?.values() ?? [][Symbol.iterator]()]);
      }
    }
  }

  visited.clear();
  const components = [];
  for (let index = finished.length - 1; index >= 0; index -= 1) {
    const start = finished[index];
    if (visited.has(start)) continue;
    visited.add(start);
    const component = [];
    const stack = [start];
    while (stack.length) {
      const current = stack.pop();
      component.push(current);
      for (const from of reverse.get(current) ?? []) {
        if (visited.has(from)) continue;
        visited.add(from);
        stack.push(from);
      }
    }
    components.push(component);
  }
  return components;
}

export function reachableNodes(graph, start) {
  const seen = new Set();
  const pending = [start];
  while (pending.length) {
    const current = pending.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    pending.push(...(graph.get(current) ?? []));
  }
  return seen;
}

export function authorityEdgesByTarget(edges) {
  const byTarget = new Map();
  for (const edge of edges) {
    if (!edge.valid || !edge.active) continue;
    const entries = byTarget.get(edge.target) ?? [];
    entries.push(edge);
    byTarget.set(edge.target, entries);
  }
  return byTarget;
}

export function sameOriginAuthorityConflicts(byTarget, report, invalidOrigins) {
  for (const [target, targetEdges] of byTarget) {
    const whole = targetEdges.filter((edge) => edge.scope === 'record');
    const partial = targetEdges.filter((edge) => edge.scope === 'ruling');
    function conflict(entries) {
      if (entries.length < 2) return;
      const origins = [...new Set(entries.map((edge) => edge.from))];
      const declarations = [...new Set(entries.map((edge) => JSON.stringify([edge.scope, edge.ruling, edge.kind])))];
      if (origins.length !== 1 || declarations.length < 2) return;
      invalidOrigins.add(origins[0]);
      report(
        'decision-authority-conflict',
        `${target} receives conflicting overlapping authority declarations from ${origins[0]}`,
        [target, ...origins],
        { remedy: 'Declare one non-overlapping authority action, or split the replacement into explicitly ordered records.' },
      );
    }
    conflict(whole);
    const byRuling = new Map();
    for (const edge of partial) {
      const entries = byRuling.get(edge.ruling) ?? [];
      entries.push(edge);
      byRuling.set(edge.ruling, entries);
    }
    for (const entries of byRuling.values()) conflict(entries);
    if (whole.length && partial.length) {
      for (const origin of new Set(whole.map((edge) => edge.from))) {
        conflict([...whole.filter((edge) => edge.from === origin), ...partial.filter((edge) => edge.from === origin)]);
      }
    }
  }
}

export function incomparableAuthorityConflicts(byTarget, graph, report) {
  for (const [target, targetEdges] of byTarget) {
    const whole = targetEdges.filter((edge) => edge.scope === 'record');
    const partial = targetEdges.filter((edge) => edge.scope === 'ruling');
    const reported = new Set();
    function incomparable(entries) {
      if (entries.length < 2) return;
      const origins = [...new Set(entries.map((edge) => edge.from))].sort();
      if (origins.length < 2) return;
      const declarations = [...new Set(entries.map((edge) => JSON.stringify([edge.scope, edge.ruling, edge.kind])))];
      const signature = JSON.stringify([target, origins, declarations]);
      if (reported.has(signature)) return;
      const reachability = new Map();
      function ordered(from, to) {
        let seen = reachability.get(from);
        if (!seen) {
          seen = reachableNodes(graph, from);
          reachability.set(from, seen);
        }
        return seen.has(to);
      }
      let conflict = false;
      for (let left = 0; left < origins.length && !conflict; left += 1) {
        for (let right = left + 1; right < origins.length; right += 1) {
          if (!ordered(origins[left], origins[right]) && !ordered(origins[right], origins[left])) {
            conflict = true;
            break;
          }
        }
      }
      if (!conflict) return;
      reported.add(signature);
      report(
        'decision-incomparable-replacements',
        `${target} has incomparable replacements from ${origins.join(', ')}; number, recency and retrieval score cannot choose one`,
        [target, ...origins],
        {
          blocking: false,
          remedy: 'Add an explicit supersession chain between the replacements, or withdraw one of the claims.',
        },
      );
    }
    incomparable(whole);
    const byRuling = new Map();
    for (const edge of partial) {
      const entries = byRuling.get(edge.ruling) ?? [];
      entries.push(edge);
      byRuling.set(edge.ruling, entries);
    }
    for (const entries of byRuling.values()) incomparable(entries);
    if (whole.length && partial.length) {
      const wholeOrigins = new Set(whole.map((edge) => edge.from));
      incomparable([...whole, ...partial.filter((edge) => !wholeOrigins.has(edge.from))]);
    }
  }
}
