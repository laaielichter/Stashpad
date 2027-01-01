// Takes back the last change a person made: an accepted proposal or ending request, a merge, a pin or
// an unpin. Nothing extra is kept for it. The audit log says what the last change was, and together with
// the files as they are now that is enough to work out how things were before. When the two do not fit
// together (a file was changed by hand, say), it refuses and changes nothing.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { releaseAnchors } from "./anchors.mjs";
import { StoreError } from "./errors.mjs";
import { writeAtomic, writeNew } from "./fsx.mjs";
import { readLinks } from "./links.mjs";
import { withStoreLock } from "./lock.mjs";
import { hasValidIdShape, validateMemory } from "./memory-format.mjs";
import { MAX_PINS, readPins, writePins } from "./pins.mjs";
import { autoSnapshot, prepareForWrite } from "./safety.mjs";
import { appendAudit, contentHash, filePath, isCurrent, readAuditLog, readMemory, renderMemory } from "./store.mjs";
import { sealAt } from "./vault.mjs";

// What agents add while nobody is looking: a new proposal or handoff must not hide the last change.
const isBackground = (action) => action === "queued" || action === "refused" || String(action).startsWith("handoff-");

const ELSEWHERE = 'Undo takes back accept, merge, pin and unpin. For anything else, see "stashpad snapshots" and "stashpad restore".';

function load(dir, id) {
  const { text } = readMemory(dir, id);
  const { meta, body, errors } = validateMemory(text, id);
  if (errors.length > 0) throw new StoreError(`"${id}" has a problem, fix it first:\n- ${errors.join("\n- ")}`);
  return { meta, body };
}

const write = (dir, path, text, how) => how(path, sealAt(dir, path, text));

// A step has run(), and back() for when a later step fails: a half-done undo would leave a memory
// both in the store and in the queue.

// Gives an ended memory the end date it had before (usually none).
function reopen(dir, id, { expires = null, supersededBy = null } = {}) {
  const { meta, body } = load(dir, id);
  if (meta.valid_to === null || meta.superseded_by !== supersededBy) {
    throw new StoreError(`"${id}" was changed after that, so the change cannot be taken back. Nothing changed.`);
  }
  const before = { ...meta, valid_to: expires, superseded_by: null };
  return {
    id,
    change: isCurrent(before) ? "current" : "ended",
    ...(expires === null ? {} : { valid_to: expires }),
    run: () => write(dir, filePath(dir, id), renderMemory(before, body), writeAtomic),
    back: () => write(dir, filePath(dir, id), renderMemory(meta, body), writeAtomic),
  };
}

function waitAgain(dir, id, name, text) {
  const path = join(dir, "pending", name);
  if (existsSync(path)) throw new StoreError(`"${id}" is already waiting for review. Accept or reject it first. Nothing changed.`);
  const run = () => {
    mkdirSync(join(dir, "pending"), { recursive: true }); // git leaves out an empty folder
    write(dir, path, text, writeNew);
  };
  return { id, change: "waiting", run, back: () => rmSync(path, { force: true }) };
}

// A proposal that became a memory: it waits for review again, and the memory it replaced is current again.
function planAccepted(dir, entries, { id }) {
  const saved = entries.at(-2);
  if (saved?.action !== "saved" || saved.id !== id) throw new StoreError(`the audit log does not say what accepting "${id}" saved, so it cannot be taken back.`);
  const { meta, body } = load(dir, id);
  if (contentHash(body) !== saved.hash) throw new StoreError(`the text of "${id}" was changed by hand after it was accepted, so it cannot be taken back. Nothing changed.`);
  if (readPins(dir).includes(id)) throw new StoreError(`"${id}" is pinned. Unpin it first: stashpad unpin ${id}`);
  const linked = readLinks(dir).find((link) => link.from === id || link.to === id);
  if (linked) throw new StoreError(`"${id}" is linked to another memory. Unlink it first: stashpad unlink ${linked.from} ${linked.to}`);

  // Accepting set last_confirmed_at to that day; while it waited, it was the day of the proposal.
  const steps = [waitAgain(dir, id, `${id}.md`, renderMemory({ ...meta, last_confirmed_at: meta.created_at }, body))];
  if (meta.supersedes !== null) steps.push(reopen(dir, meta.supersedes, { supersededBy: id }));
  // The anchors first: when their file cannot be read, the memory is still there.
  const finish = () => {
    releaseAnchors(dir, id);
    rmSync(filePath(dir, id));
  };
  return { steps, finish, log: [{ id, ...(meta.supersedes === null ? {} : { target: meta.supersedes }) }] };
}

// An ending request that was accepted: the memory is current again and the request waits for review again.
function planForgotten(dir, entries, { id, target, reason }) {
  const asked = entries.findLast((entry) => entry.action === "queued" && entry.id === id);
  const request = {
    action: "forget", target, reason,
    source_type: asked?.source_type ?? "agent",
    source_ref: asked?.source_ref ?? "agent request",
  };
  return {
    steps: [reopen(dir, target), waitAgain(dir, id, `${id}.json`, `${JSON.stringify(request, null, 2)}\n`)],
    log: [{ id, target }],
  };
}

// One merge can end several memories. Each has its own line in the log, which says how many there were.
function planMerged(dir, entries, last) {
  if (last.expires === undefined || !Number.isInteger(last.of)) {
    throw new StoreError("this merge was made by an older Stashpad, which did not record what is needed to take it back. See \"stashpad snapshots\".");
  }
  const lines = entries.slice(-last.of);
  if (lines.length !== last.of || lines.some((line) => line.target !== last.target || line.of !== last.of)) {
    throw new StoreError("the audit log does not hold every line of this merge, so it cannot be taken back. Nothing changed.");
  }
  return {
    steps: lines.map((line) => reopen(dir, line.id, { expires: line.expires })),
    log: lines.map(({ id, target }) => ({ id, target })),
  };
}

function planPinned(dir, entries, { id }) {
  const pins = readPins(dir);
  if (!pins.includes(id)) throw new StoreError(`"${id}" is not pinned any more. Nothing changed.`);
  return { steps: [{ id, change: "unpinned", run: () => writePins(dir, pins.filter((pin) => pin !== id)) }], log: [{ id }] };
}

// Pins reach the agent in order, so an unpinned memory goes back to its old place.
function planUnpinned(dir, entries, { id, position }) {
  const pins = readPins(dir);
  if (pins.includes(id)) throw new StoreError(`"${id}" is already pinned again. Nothing changed.`);
  if (pins.length >= MAX_PINS) throw new StoreError(`already ${MAX_PINS} pinned memories. Unpin one first.`);
  load(dir, id);
  const before = Number.isInteger(position) ? pins.toSpliced(position, 0, id) : [...pins, id];
  return { steps: [{ id, change: "pinned", run: () => writePins(dir, before) }], log: [{ id }] };
}

const PLANS = { accepted: planAccepted, forgotten: planForgotten, merged: planMerged, pinned: planPinned, unpinned: planUnpinned };

function makePlan(dir) {
  const entries = readAuditLog(dir).entries.filter((entry) => typeof entry.action === "string");
  const end = entries.findLastIndex((entry) => !isBackground(entry.action));
  if (end < 0) throw new StoreError("there is no change to take back.");
  const last = entries[end];
  if (last.action === "undone") throw new StoreError("the last change was already taken back. Undo goes back one step.");
  const ids = [last.id, last.target].filter((id) => id !== undefined);
  const plan = Object.hasOwn(PLANS, last.action) && ids.every((id) => typeof id === "string" && hasValidIdShape(id)) ? PLANS[last.action] : null;
  if (plan === null) throw new StoreError(`the last change was "${last.action} ${last.id}", which undo cannot take back. ${ELSEWHERE}`);
  return { ...plan(dir, entries.slice(0, end + 1), last), last };
}

const report = ({ last, steps, log }) => ({
  action: last.action,
  ids: log.map((line) => line.id),
  ...(typeof last.target === "string" ? { target: last.target } : {}),
  at: last.at,
  changes: steps.map(({ run, back, ...change }) => change),
});

// What "stashpad undo" would do. Writes nothing. It throws the same errors as the undo itself.
export const previewUndo = (dir) => report(makePlan(dir));

export function undoLast(dir) {
  if (!existsSync(dir)) return previewUndo(dir); // says there is nothing; taking the lock would make the folder
  return withStoreLock(dir, () => {
    const plan = makePlan(dir);
    prepareForWrite(dir);
    autoSnapshot(dir);
    const done = [];
    try {
      for (const step of plan.steps) {
        step.run();
        done.push(step);
      }
      plan.finish?.();
    } catch (error) {
      for (const step of done.reverse()) step.back?.();
      throw error;
    }
    for (const line of plan.log) appendAudit(dir, { action: "undone", ...line, reason: `took back "${plan.last.action}"` });
    return report(plan);
  });
}

const CHANGED = { accepted: "accepted", forgotten: "accepted", merged: "merged", pinned: "pinned", unpinned: "unpinned" };
const NOW = { current: "is current again", waiting: "waits for review again", pinned: "is pinned again", unpinned: "is not pinned any more" };

export function describeUndo({ action, ids, target, at, changes }) {
  const into = action === "merged" ? ` into ${target}` : "";
  return [
    `Last change: ${CHANGED[action]} ${ids.join(", ")}${into} (${at}).`,
    ...changes.map(({ id, change, valid_to }) => `  ${id} ${valid_to === undefined ? NOW[change] : `ends on ${valid_to} again`}`),
  ];
}
