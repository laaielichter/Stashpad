// Scores the search on the fixed question set (search-set.mjs), per kind of question.
// Usage: node scripts/eval-search.mjs [dev|held|all] [--json] [--misses] [--cases] [--compare baseline.json]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rankedSearch } from "../src/rank.mjs";
import { renderMemory } from "../src/store.mjs";
import { memoryMeta, scoreSet, searchSet } from "./search-set.mjs";
import { searchChanges } from "./search-changes.mjs";

const compare = process.argv.indexOf("--compare");
const baseline = compare < 0 ? null : process.argv[compare + 1];
if (compare >= 0 && (!baseline || baseline.startsWith("--"))) throw Error("--compare needs a baseline JSON file");
if (process.argv.includes("--misses") && process.argv.includes("--json") && (baseline || process.argv.includes("--cases"))) {
  throw Error("Run --misses separately from a JSON comparison");
}
const includeCases = process.argv.includes("--cases");
if (includeCases && !process.argv.includes("--json")) throw Error("--cases requires --json");
const half = process.argv.slice(2).find((a, i) => i + 2 !== compare + 1 && ["dev", "held", "all"].includes(a)) ?? "held";
const { memories, questions } = searchSet();
const asked = questions.filter((q) => half === "all" || q.half === half);
const dir = mkdtempSync(join(tmpdir(), "stashpad-set-"));
try {
  for (const { id, text } of memories) writeFileSync(join(dir, `${id}.md`), renderMemory(memoryMeta(id), text));
  const results = new Map();
  const search = (query) => {
    if (!results.has(query)) results.set(query, rankedSearch(dir, query, { limit: 10, verify: false }).results.map((r) => r.id));
    return results.get(query);
  };
  const scores = scoreSet(asked, search);
  const cases = (includeCases || baseline) ? asked.map((q) => ({ ...q, ids: search(q.query) })) : null;
  const changes = baseline ? searchChanges(JSON.parse(readFileSync(baseline, "utf8")).cases, cases) : null;
  if (process.argv.includes("--json")) console.log(JSON.stringify({
    half, memories: memories.length, questions: asked.length, scores,
    ...(includeCases ? { cases } : {}), ...(changes ? { changes } : {}),
  }, null, 2));
  else {
    console.log(`${memories.length} memories, ${asked.length} questions (${half})`);
    console.log("kind of question | questions | Hit@1 | Hit@5 | MRR");
    for (const [type, s] of Object.entries(scores)) console.log(type === "no answer" ? `${type} | ${s.questions} | no result for ${s.no_result}` : `${type} | ${s.questions} | ${s.hit_at_1} | ${s.hit_at_5} | ${s.mrr}`);
    if (changes) for (const [label, rows] of Object.entries(changes)) {
      console.log(label + " " + rows.length);
      for (const q of rows) console.log(`${label} | ${q.type} | ${q.query} | wanted ${q.gold ?? "nothing"} | ${q.before.join(", ") || "nothing"} -> ${q.after.join(", ") || "nothing"}`);
    }
  }
  if (process.argv.includes("--misses")) for (const q of asked) {
    const ids = search(q.query);
    if (q.gold === null ? ids.length > 0 : !ids.slice(0, 5).includes(q.gold)) console.log(`${q.type} | ${q.query} | wanted ${q.gold ?? "nothing"} | got ${ids.slice(0, 3).join(", ") || "nothing"}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
