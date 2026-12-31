// Single-file exports readable without Stashpad.
import { REQUIRED_KEYS } from "./memory-format.mjs";
import { readPins } from "./pins.mjs";
import { isCurrent, readEntries, todayIso } from "./store.mjs";

// Current memories by default. With includeEnded, ended ones too (they carry valid_to).
export function exportMemories(dir, { includeEnded = false, today = todayIso() } = {}) {
  const { entries, skipped } = readEntries(dir);
  const lines = entries
    .filter((entry) => includeEnded || isCurrent(entry.meta, today))
    .map(({ id, body, meta }) =>
      JSON.stringify({
        id,
        kind: meta.kind,
        text: body,
        valid_from: meta.valid_from,
        valid_to: meta.valid_to,
        supersedes: meta.supersedes,
        superseded_by: meta.superseded_by,
        source_type: meta.source_type,
        source_ref: meta.source_ref,
        trust: meta.trust,
        created_at: meta.created_at,
        last_confirmed_at: meta.last_confirmed_at,
      }),
    );
  return { text: lines.map((line) => `${line}\n`).join(""), count: lines.length, skipped };
}

function csvCell(value) {
  const text = String(value ?? "");
  // CSV quotes keep delimiters inside the cell, but spreadsheets can still evaluate its contents.
  const prefix = /^\s*[=+@\-\t\r\n＝＋－＠]/u.test(text) ? "'" : "";
  return `"${prefix}${text.replaceAll('"', '""')}"`;
}

export function exportCsv(dir, { includeEnded = false, today = todayIso() } = {}) {
  const { entries, skipped } = readEntries(dir);
  const pins = new Set(readPins(dir));
  const header = [...REQUIRED_KEYS, "pinned", "text"].join(",");
  const pinned = [];
  const others = [];
  for (const { id, meta, body } of entries) {
    if (!includeEnded && !isCurrent(meta, today)) continue;
    const isPinned = pins.has(id);
    const fields = [...REQUIRED_KEYS.map((key) => meta[key]), isPinned, body];
    const rows = isPinned ? pinned : others;
    rows.push(fields.map(csvCell).join(","));
  }
  const text = [header, ...pinned, ...others].join("\r\n") + "\r\n";
  return { text, count: pinned.length + others.length, skipped };
}

export function exportMarkdown(dir, { includeEnded = false, today = todayIso() } = {}) {
  const { entries, skipped } = readEntries(dir);
  const current = entries.filter((entry) => isCurrent(entry.meta, today));
  const ended = includeEnded ? entries.filter((entry) => !isCurrent(entry.meta, today)) : [];
  const section = (entry, heading = "##") => {
    const { id, body, meta } = entry;
    const validTo = meta.valid_to ?? "current";
    return `${heading} ${id}\n- Kind: ${meta.kind}\n- Valid from: ${meta.valid_from}\n- Valid to: ${validTo}\n- Source: ${meta.source_type}: ${meta.source_ref}\n\n${body}`;
  };
  const parts = ["# Stashpad export", ...current.map((entry) => section(entry))];
  if (ended.length > 0) parts.push(`## Ended memories\n\n${ended.map((entry) => section(entry, "###")).join("\n\n")}`);
  return { text: `${parts.join("\n\n")}\n`, count: current.length + ended.length, skipped };
}
