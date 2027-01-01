import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { run } from "../src/cli.mjs";
import { readAnchors, requestAnchors, requestedFor } from "../src/anchors.mjs";
import { encryptStore } from "../src/encrypt.mjs";
import { createHandoff } from "../src/handoff.mjs";
import { addLink } from "../src/links.mjs";
import { MAX_PINS, pinMemory, readPins, unpinMemory } from "../src/pins.mjs";
import { listSnapshots, writeMarker } from "../src/safety.mjs";
import { acceptPending, confirmMemory, filePath, listMemories, mergeMemories, queueForget, readAudit, rejectPending, saveMemory } from "../src/store.mjs";
import { previewUndo, undoLast } from "../src/undo.mjs";
import { readData } from "../src/vault.mjs";

const fresh = () => join(mkdtempSync(join(tmpdir(), "stashpad-undo-")), "s");
const put = (dir, id, text = `A note about ${id} for the synthetic project.`, extra = {}) =>
  saveMemory(dir, { id, kind: "fact", text, sourceType: "user", sourceRef: "test", ...extra });
const propose = (dir, id, text, extra = {}) => put(dir, id, text, { sourceType: "agent", ...extra });
const current = (dir) => listMemories(dir).rows.map((row) => row.id).sort();

// Every file of the store by its opened content, without the log, the snapshots and the marker.
function contents(dir, folder = dir, out = {}) {
  for (const name of readdirSync(folder).sort()) {
    if (name.startsWith(".") || name === "audit.jsonl") continue;
    const path = join(folder, name);
    if (statSync(path).isDirectory()) contents(dir, path, out);
    else out[relative(dir, path).replaceAll("\\", "/")] = readData(dir, path);
  }
  return out;
}

// Makes a change, checks that the preview writes nothing, and that the undo gives every file back.
function thereAndBack(dir, change) {
  const before = contents(dir);
  change();
  const after = contents(dir);
  assert.notDeepEqual(after, before);
  const log = readFileSync(join(dir, "audit.jsonl"), "utf8");
  const preview = previewUndo(dir);
  assert.deepEqual(contents(dir), after, "a preview changes no file");
  assert.equal(readFileSync(join(dir, "audit.jsonl"), "utf8"), log, "a preview writes no audit line");
  assert.deepEqual(undoLast(dir), preview, "the preview says what the undo does");
  assert.deepEqual(contents(dir), before);
  return preview;
}

// The undo is refused, and nothing in the store changes.
function refused(dir, message) {
  const before = contents(dir);
  assert.throws(() => previewUndo(dir), message);
  assert.throws(() => undoLast(dir), message);
  assert.deepEqual(contents(dir), before);
}

// A proposal from an earlier day, so the dates that accepting changes are not the same as before.
function makeOlder(dir, id) {
  const path = join(dir, "pending", `${id}.md`);
  writeFileSync(path, readFileSync(path, "utf8").replaceAll(/\d{4}-\d{2}-\d{2}/g, "2026-05-01"));
}

test("undo puts an accepted proposal back in the queue, exactly as it was", () => {
  const dir = fresh();
  propose(dir, "db-choice", "The app stores its data in Postgres.");
  makeOlder(dir, "db-choice");
  const done = thereAndBack(dir, () => acceptPending(dir, "db-choice"));
  assert.equal(done.action, "accepted");
  assert.deepEqual(done.changes, [{ id: "db-choice", change: "waiting" }]);
  assert.deepEqual(current(dir), []);
  const last = readAudit(dir).at(-1);
  assert.deepEqual([last.action, last.id, last.reason], ["undone", "db-choice", 'took back "accepted"']);
  acceptPending(dir, "db-choice");
  assert.deepEqual(current(dir), ["db-choice"], "it can be accepted again");
});

test("undo of an accepted replacement makes the old memory current again", () => {
  const dir = fresh();
  put(dir, "db-old", "The app stores its data in MySQL.");
  propose(dir, "db-new", "Storage moved over to Postgres in the spring.", { supersedes: "db-old" });
  const done = thereAndBack(dir, () => acceptPending(dir, "db-new"));
  assert.deepEqual(done.changes, [{ id: "db-new", change: "waiting" }, { id: "db-old", change: "current" }]);
  assert.deepEqual(current(dir), ["db-old"]);
  assert.equal(readAudit(dir, 50, "db-old").at(-1).action, "undone", "the log of the old memory shows it too");
});

test("undo gives the files of an accepted proposal back as requested paths", () => {
  const project = mkdtempSync(join(tmpdir(), "stashpad-undo-files-"));
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, "app.js"), "start();\n");
  const dir = join(project, ".stashpad", "memories");
  propose(dir, "entry", "The app starts in app.js.");
  requestAnchors(dir, "entry", ["app.js"]);
  thereAndBack(dir, () => {
    acceptPending(dir, "entry");
    assert.deepEqual(Object.keys(readAnchors(dir).entry), ["app.js"]);
  });
  assert.deepEqual(requestedFor(dir, "entry"), ["app.js"]);
  assert.equal(readAnchors(dir).entry, undefined);
});

test("undo of an accepted ending request makes the memory current and the request wait again", () => {
  const dir = fresh();
  put(dir, "freeze", "No deploys until the release ships.");
  queueForget(dir, "freeze", "the release shipped", "chat of today", "tool");
  const done = thereAndBack(dir, () => acceptPending(dir, "forget-freeze"));
  assert.deepEqual(done.changes, [{ id: "freeze", change: "current" }, { id: "forget-freeze", change: "waiting" }]);
  assert.deepEqual(current(dir), ["freeze"]);
  acceptPending(dir, "forget-freeze");
  rmSync(join(dir, "pending"), { recursive: true });
  undoLast(dir); // also without the folder, which git leaves out when it is empty
  rejectPending(dir, "forget-freeze");
  assert.deepEqual(current(dir), ["freeze"]);
});

test("undo of a merge gives every ended memory its own end date back", () => {
  const dir = fresh();
  for (const id of ["keep", "first", "copy-a"]) put(dir, id);
  put(dir, "copy-b", undefined, { validTo: "2999-01-01" });
  mergeMemories(dir, "keep", ["first"]);
  const done = thereAndBack(dir, () => mergeMemories(dir, "keep", ["copy-a", "copy-b"]));
  assert.deepEqual(done.changes, [{ id: "copy-a", change: "current" }, { id: "copy-b", change: "current", valid_to: "2999-01-01" }]);
  assert.deepEqual(current(dir), ["copy-a", "copy-b", "keep"], "an earlier merge into the same memory stays");
  assert.deepEqual(readAudit(dir).slice(-2).map((e) => [e.action, e.id, e.target]), [["undone", "copy-a", "keep"], ["undone", "copy-b", "keep"]]);
});

test("undo of a pin and of an unpin, which goes back to its old place", () => {
  const dir = fresh();
  for (const id of ["one", "two", "three"]) put(dir, id);
  pinMemory(dir, "one");
  pinMemory(dir, "two");
  thereAndBack(dir, () => pinMemory(dir, "three"));
  pinMemory(dir, "three");
  thereAndBack(dir, () => unpinMemory(dir, "one"));
  assert.deepEqual(readPins(dir), ["one", "two", "three"]);
});

test("undo works in an encrypted store and leaves every file sealed", () => {
  const dir = fresh();
  const before = process.env.STASHPAD_PASSPHRASE;
  process.env.STASHPAD_PASSPHRASE = "a synthetic passphrase for this test";
  try {
    put(dir, "db-old", "The app stores its data in MySQL.");
    put(dir, "copy");
    pinMemory(dir, "db-old");
    encryptStore(dir);
    propose(dir, "db-new", "Storage moved over to Postgres in the spring.", { supersedes: "db-old" });
    thereAndBack(dir, () => acceptPending(dir, "db-new"));
    queueForget(dir, "copy", "not needed");
    thereAndBack(dir, () => acceptPending(dir, "forget-copy"));
    thereAndBack(dir, () => pinMemory(dir, "copy"));
    thereAndBack(dir, () => mergeMemories(dir, "db-old", ["copy"]));
    for (const path of ["db-old.md", "copy.md", "pins.json", "pending/db-new.md", "pending/forget-copy.json"]) {
      assert.match(readFileSync(join(dir, path), "utf8"), /^STASHPAD-SEALED/, path);
    }
  } finally {
    if (before === undefined) delete process.env.STASHPAD_PASSPHRASE;
    else process.env.STASHPAD_PASSPHRASE = before;
  }
});

test("new proposals and handoffs do not hide the last change", () => {
  const dir = fresh();
  put(dir, "rule");
  pinMemory(dir, "rule");
  propose(dir, "later", "An agent noticed something else in the meantime.");
  assert.throws(() => propose(dir, "later-copy", "An agent noticed something else in the meantime."), /not queued/);
  createHandoff(dir, { text: "Pick up the release notes." });
  assert.equal(undoLast(dir).action, "pinned");
  assert.deepEqual(readPins(dir), []);
});

test("undo goes back one step and refuses what it cannot take back", () => {
  const dir = fresh();
  assert.throws(() => undoLast(dir), /no change to take back/);
  assert.equal(existsSync(dir), false, "a folder without a store is not turned into one");
  put(dir, "rule");
  refused(dir, /"saved rule", which undo cannot take back/);
  pinMemory(dir, "rule");
  undoLast(dir);
  refused(dir, /already taken back/);
  pinMemory(dir, "rule");
  confirmMemory(dir, "rule");
  refused(dir, /"confirmed rule", which undo cannot take back/);
  writeFileSync(join(dir, "audit.jsonl"), `${JSON.stringify({ action: "merged", id: "../outside", target: "rule", of: 1, expires: null })}\n`);
  refused(dir, /cannot take back/);
});

test("undo refuses when a memory changed after it was accepted", () => {
  const dir = fresh();
  put(dir, "other");
  propose(dir, "fact-a", "The queue runs every ten minutes.");
  acceptPending(dir, "fact-a");
  addLink(dir, "fact-a", "other");
  refused(dir, /linked to another memory.*stashpad unlink fact-a other/);
  rmSync(join(dir, "links.json"));
  writeFileSync(join(dir, "pins.json"), '{"pinned":["fact-a"]}');
  refused(dir, /is pinned/);
  rmSync(join(dir, "pins.json"));
  const path = filePath(dir, "fact-a");
  writeFileSync(path, readFileSync(path, "utf8").replace("ten minutes", "five minutes"));
  refused(dir, /changed by hand/);
});

test("undo refuses when an ended memory or a pin changed since", () => {
  const dir = fresh();
  put(dir, "keep");
  put(dir, "copy");
  const path = filePath(dir, "copy");
  const before = readFileSync(path, "utf8");
  mergeMemories(dir, "keep", ["copy"]);
  writeFileSync(path, before);
  refused(dir, /"copy" was changed after that/);
  pinMemory(dir, "copy");
  writeFileSync(join(dir, "pins.json"), '{"pinned":[]}');
  refused(dir, /not pinned any more/);
  pinMemory(dir, "copy");
  unpinMemory(dir, "copy");
  writeFileSync(join(dir, "pins.json"), '{"pinned":["copy"]}');
  refused(dir, /already pinned again/);
});

test("undo refuses when the queue, the replaced memory or the log no longer fit", () => {
  const dir = fresh();
  put(dir, "db-old", "The app stores its data in MySQL.");
  propose(dir, "db-new", "Storage moved over to Postgres in the spring.", { supersedes: "db-old" });
  const waiting = join(dir, "pending", "db-new.md");
  const proposal = readFileSync(waiting, "utf8");
  acceptPending(dir, "db-new");
  writeFileSync(waiting, proposal);
  refused(dir, /"db-new" is already waiting for review/);
  rmSync(waiting);
  const old = filePath(dir, "db-old");
  const ended = readFileSync(old, "utf8");
  writeFileSync(old, ended.replace("superseded_by: db-new", "superseded_by: db-third"));
  refused(dir, /"db-old" was changed after that/);
  writeFileSync(old, ended);
  const log = join(dir, "audit.jsonl");
  const lines = readFileSync(log, "utf8").trimEnd().split("\n");
  writeFileSync(log, `${lines.filter((line) => !line.includes('"saved","id":"db-new"')).join("\n")}\n`);
  refused(dir, /does not say what accepting "db-new" saved/);
});

test("undo of an unpin refuses a memory that is gone and a full list of pins", () => {
  const dir = fresh();
  put(dir, "rule");
  pinMemory(dir, "rule");
  unpinMemory(dir, "rule");
  const pins = join(dir, "pins.json");
  const none = readFileSync(pins, "utf8");
  writeFileSync(pins, JSON.stringify({ pinned: Array.from({ length: MAX_PINS }, (_, n) => `rule-${n}`) }));
  refused(dir, /already 12 pinned/);
  writeFileSync(pins, none);
  rmSync(filePath(dir, "rule"));
  refused(dir, /no memory named "rule"/);
});

test("undo takes the daily snapshot and never writes into a newer store", () => {
  const dir = fresh();
  put(dir, "rule");
  pinMemory(dir, "rule");
  const before = contents(dir);
  writeMarker(dir, 99);
  assert.throws(() => undoLast(dir), /this store uses format 99/);
  assert.deepEqual(contents(dir), before);
  writeMarker(dir, 1);
  assert.equal(listSnapshots(dir).length, 0);
  undoLast(dir);
  assert.equal(listSnapshots(dir).length, 1);
});

test("undo refuses a merge from before the log held the end dates, and one with lines missing", () => {
  const dir = fresh();
  for (const id of ["keep", "other", "first", "copy-a", "copy-b", "copy-c", "copy-d"]) put(dir, id);
  const path = join(dir, "audit.jsonl");
  const dropOneLine = () => {
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    writeFileSync(path, `${[...lines.slice(0, -2), lines.at(-1)].join("\n")}\n`);
  };
  // The line before the gap belongs to an earlier merge, of one memory or into another one.
  mergeMemories(dir, "keep", ["first"]);
  mergeMemories(dir, "keep", ["copy-a", "copy-b"]);
  dropOneLine();
  refused(dir, /does not hold every line of this merge/);
  mergeMemories(dir, "other", ["copy-c", "copy-d"]);
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  dropOneLine();
  refused(dir, /does not hold every line of this merge/);
  writeFileSync(path, `${lines.at(-1)}\n`);
  refused(dir, /does not hold every line of this merge/);
  const old = lines.map((line) => JSON.stringify({ ...JSON.parse(line), of: undefined, expires: undefined }));
  writeFileSync(path, `${old.join("\n")}\n`);
  refused(dir, /older Stashpad/);
});

test("a step that fails leaves the store as it was", () => {
  const dir = fresh();
  put(dir, "freeze");
  queueForget(dir, "freeze", "the release shipped");
  acceptPending(dir, "forget-freeze");
  const before = contents(dir);
  rmSync(join(dir, "pending"), { recursive: true });
  writeFileSync(join(dir, "pending"), "not a folder");
  assert.throws(() => undoLast(dir));
  rmSync(join(dir, "pending"));
  assert.deepEqual(contents(dir), before, "the memory has not become current without its request");
  assert.notEqual(readAudit(dir).at(-1).action, "undone");
});

test("the undo command shows the change first and does it with --yes", async () => {
  const dir = fresh();
  put(dir, "keep");
  put(dir, "copy", undefined, { validTo: "2999-01-01" });
  mergeMemories(dir, "keep", ["copy"]);
  const cli = async (...args) => {
    const out = [];
    const err = [];
    const io = { stdout: (s) => out.push(s), stderr: (s) => err.push(s), env: {}, cwd: dir, readStdin: async () => "" };
    return { code: await run([...args, "--dir", dir], io), out: out.join("\n"), err: err.join("\n") };
  };
  const shown = await cli("undo");
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /^Last change: merged copy into keep \(.+\)\.\nUndo would take it back:\n {2}copy ends on 2999-01-01 again\nNothing changed\. Run again with --yes to do it\.$/);
  const json = JSON.parse((await cli("undo", "--json")).out);
  assert.deepEqual([json.status, json.action, json.ids, json.target], ["dry-run", "merged", ["copy"], "keep"]);
  assert.deepEqual(current(dir), ["keep"], "both only look");
  assert.equal((await cli("undo", "copy", "--yes")).code, 2, "it takes no id");
  const done = await cli("undo", "--yes");
  assert.match(done.out, /Taken back:\n {2}copy ends on 2999-01-01 again$/);
  assert.deepEqual(current(dir), ["copy", "keep"]);
  const again = await cli("undo", "--yes");
  assert.equal(again.code, 1);
  assert.match(again.err, /already taken back/);
});
