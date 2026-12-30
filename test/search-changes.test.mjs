import { test } from "node:test";
import assert from "node:assert/strict";
import { searchChanges } from "../scripts/search-changes.mjs";

const q = { half: "held", type: "compound", query: "vertaling tool", gold: "a", ids: ["b", "c", "d", "e", "a"] };
const miss = { ...q, ids: ["b", "c", "d", "e", "f", "a"] };
const empty = { ...q, type: "no answer", query: "windmill", gold: null, ids: [] };
const noisy = { ...empty, ids: ["f"] };

test("pair by question, score the fifth slot and count correct silence", () => {
  const { won, lost } = searchChanges([q, noisy], [empty, miss]);
  assert.deepEqual(won.map(x => x.query), ["windmill"]);
  assert.deepEqual(lost.map(x => x.query), ["vertaling tool"]);
  assert.deepEqual(lost[0].before, q.ids);
  assert.deepEqual(lost[0].after, miss.ids);
  const reverse = searchChanges([empty, miss], [q, noisy]);
  assert.deepEqual(reverse.won.map(x => x.query), ["vertaling tool"]);
  assert.deepEqual(reverse.lost.map(x => x.query), ["windmill"]);
});

test("ignore movement within the top five and reject unpaired cases", () => {
  assert.deepEqual(searchChanges([q], [{ ...q, ids: ["a"] }]), { won: [], lost: [] });
  assert.throws(() => searchChanges([q, q], [q]), /Duplicate/);
  assert.throws(() => searchChanges([q], [q, q]), /Duplicate/);
  assert.throws(() => searchChanges([q], []), /Different/);
  for (const change of [{ gold: "b" }, { half: "dev" }, { type: "words" }, { query: "other" }]) {
    assert.throws(() => searchChanges([q], [{ ...q, ...change }]), /Different/);
  }
  assert.throws(() => searchChanges([{ ...q, ids: null }], [q]), /Invalid/);
  assert.throws(() => searchChanges(undefined, [q]), /--cases/);
});
