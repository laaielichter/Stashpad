// Match fixtures by value, not array position. A changed label or split needs a new baseline.
function index(rows) {
  if (!Array.isArray(rows)) throw Error("Expected a baseline from eval:search --json --cases");
  const map = new Map();
  for (const row of rows) {
    const { half, type, query, gold, ids } = row ?? {};
    if (!["dev", "held"].includes(half) || typeof type !== "string" || typeof query !== "string" ||
        !(gold === null || typeof gold === "string") || !Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
      throw Error("Invalid search case");
    }
    const key = JSON.stringify([half, type, query, gold]);
    if (map.has(key)) throw Error("Duplicate search case: " + query);
    map.set(key, row);
  }
  return map;
}

function hit({ ids, gold }) {
  return gold === null ? ids.length === 0 : ids.slice(0, 5).includes(gold);
}

export function searchChanges(before, after) {
  const previous = index(before);
  const current = index(after);
  const changes = { won: [], lost: [] };
  if (previous.size !== current.size) throw Error("Different question sets");
  for (const [key, row] of current) {
    const old = previous.get(key);
    if (!old) throw Error("Different question sets: " + row.query);
    if (hit(old) === hit(row)) continue;
    const { half, type, query, gold } = row;
    changes[hit(row) ? "won" : "lost"].push({ half, type, query, gold, before: old.ids, after: row.ids });
  }
  return changes;
}
