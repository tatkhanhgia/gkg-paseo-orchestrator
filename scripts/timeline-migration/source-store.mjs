// Reads the file-based timeline store exactly as FileAgentTimelineStore loads it
// (packages/server/src/server/agent/file-agent-timeline-store.ts), without ever writing to it.
// Used by the converter only: verify.mjs has its own reader so that one parsing mistake cannot
// hide in both places.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const LEGACY_FILE = /^agent-([A-Za-z0-9_-]+)\.json$/;
const ROW_FILE = /^\d+\.json$/;
const PENDING_FILE = /^[0-9a-f-]+\.json$/;
const ROW_KEYS = new Set(["seq", "timestamp", "item", "turnId", "providerMessageId"]);
// Left on some rows by the store's old history renumbering. The store ignores them on load, and
// they no longer match `seq`, but the target would trust them.
const STALE_PROJECTION_KEYS = new Set(["seqStart", "seqEnd", "sourceSeqRanges", "collapsed"]);

/**
 * Every agent with a history in the store, plus the entries that are not histories.
 * An agent directory name is the URI-encoded agent id; a legacy file name holds it as base64url.
 */
export function listSourceAgents(root) {
  const agents = new Map();
  const ignored = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const legacy = entry.isFile() ? LEGACY_FILE.exec(entry.name) : null;
    if (entry.isDirectory()) {
      const agentId = decodeURIComponent(entry.name);
      agents.set(agentId, { ...agents.get(agentId), agentId, directory: entry.name });
    } else if (legacy) {
      const agentId = Buffer.from(legacy[1], "base64url").toString("utf8");
      agents.set(agentId, { ...agents.get(agentId), agentId, legacyFile: entry.name });
    } else {
      ignored.push(entry.name);
    }
  }
  return {
    agents: [...agents.values()].toSorted((a, b) => (a.agentId < b.agentId ? -1 : 1)),
    ignored,
  };
}

/**
 * One agent's history. `damage` lists content the store could not load; the caller decides whether
 * to go on without it. `notes` counts harmless oddities worth showing in the report.
 */
export function readSourceAgent({ root, agent, itemSchema }) {
  const result = {
    epoch: null,
    historyComplete: false,
    rows: [],
    damage: [],
    notes: {},
    sourceBytes: 0,
  };
  const reader = { result, itemSchema };
  let rowsBySeq = new Map();
  let hasMetadata = false;

  if (agent.directory) {
    const directory = path.join(root, agent.directory);
    const metadata = readJson(reader, path.join(directory, "metadata.json"), "metadata.json", {
      optional: true,
    });
    hasMetadata = metadata !== undefined;
    if (hasMetadata) applyHead(reader, metadata, "metadata.json");
    noteUnexpectedEntries(reader, directory);

    const rowNames = listNames(path.join(directory, "rows"));
    for (const name of rowNames.toSorted(
      (a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10),
    )) {
      if (!ROW_FILE.test(name)) {
        note(result, name.endsWith(".tmp") ? "unfinishedWrites" : "unexpectedFiles");
        continue;
      }
      const value = readJson(reader, path.join(directory, "rows", name), `rows/${name}`);
      const row = parseRow(reader, value, `rows/${name}`);
      if (!row) continue;
      if (row.seq !== Number.parseInt(name, 10)) note(result, "seqDiffersFromFileName");
      if (rowsBySeq.has(row.seq)) damage(result, `rows/${name}`, `second row with seq ${row.seq}`);
      rowsBySeq.set(row.seq, row);
    }
  }

  if (!hasMetadata && rowsBySeq.size === 0 && agent.legacyFile) {
    rowsBySeq = readLegacy(reader, path.join(root, agent.legacyFile), agent.legacyFile);
  } else if (agent.legacyFile) {
    note(result, "supersededLegacyFile");
  }
  if (agent.directory)
    rowsBySeq = applyPending(reader, path.join(root, agent.directory), rowsBySeq);

  result.rows = [...rowsBySeq.values()].toSorted((a, b) => a.seq - b.seq);
  noteGaps(result);
  if (result.epoch === null) {
    // The store also makes one up when metadata.json is missing.
    result.epoch = randomUUID();
    note(result, "generatedEpoch");
  }
  return result;
}

/** Changes whenever the daemon writes to the agent: every write renames a file into place. */
export function sourceFingerprint(root, agent) {
  const paths = agent.directory
    ? ["", "rows", "pending"].map((name) => path.join(root, agent.directory, name))
    : [];
  if (agent.legacyFile) paths.push(path.join(root, agent.legacyFile));
  return paths
    .map((target) => statSync(target, { throwIfNoEntry: false, bigint: true })?.mtimeNs ?? "-")
    .join("/");
}

/** Writes the daemon staged but did not finish; it replays them on the next load. */
function applyPending(reader, directory, rowsBySeq) {
  let rows = rowsBySeq;
  const names = listNames(path.join(directory, "pending"));
  for (const name of names.toSorted((a, b) => a.localeCompare(b))) {
    if (!PENDING_FILE.test(name)) {
      note(reader.result, name.endsWith(".tmp") ? "unfinishedWrites" : "unexpectedFiles");
      continue;
    }
    const label = `pending/${name}`;
    const manifest = readJson(reader, path.join(directory, "pending", name), label);
    if (manifest === undefined) continue;
    if (!Array.isArray(manifest?.rows) || !applyHead(reader, manifest, label)) {
      damage(reader.result, label, "not a pending write");
      continue;
    }
    note(reader.result, "pendingWrites");
    if (manifest.replace === true) rows = new Map();
    for (const [index, value] of manifest.rows.entries()) {
      const row = parseRow(reader, value, `${label}#${index}`);
      if (row) rows.set(row.seq, row);
    }
  }
  return rows;
}

function readLegacy(reader, file, label) {
  const rows = new Map();
  const document = readJson(reader, file, label);
  if (document === undefined) return rows;
  if (
    document?.version !== 1 ||
    !Array.isArray(document.rows) ||
    !applyHead(reader, document, label)
  ) {
    damage(reader.result, label, "not a version 1 timeline");
    return rows;
  }
  note(reader.result, "legacyFormat");
  let previous = 0;
  for (const [index, value] of document.rows.entries()) {
    const row = parseRow(reader, value, `${label}#${index}`);
    if (!row) continue;
    if (row.seq <= previous) damage(reader.result, `${label}#${index}`, "seq does not increase");
    previous = Math.max(previous, row.seq);
    rows.set(row.seq, row);
  }
  return rows;
}

function applyHead(reader, value, label) {
  if (typeof value?.epoch !== "string" || value.epoch === "") {
    damage(reader.result, label, "missing epoch");
    return false;
  }
  reader.result.epoch = value.epoch;
  reader.result.historyComplete = value.historyComplete === true;
  return true;
}

/** Keeps only the fields the store loads; see STALE_PROJECTION_KEYS. */
function parseRow(reader, value, label) {
  if (value === undefined) return null;
  const problem = describeRowProblem(value, reader.itemSchema);
  if (problem) {
    damage(reader.result, label, problem);
    return null;
  }
  for (const key of Object.keys(value)) {
    if (ROW_KEYS.has(key)) continue;
    note(reader.result, STALE_PROJECTION_KEYS.has(key) ? `stale:${key}` : `unknownKey:${key}`);
  }
  return {
    seq: value.seq,
    timestamp: value.timestamp,
    item: value.item,
    ...(value.turnId === undefined ? {} : { turnId: value.turnId }),
    ...(value.providerMessageId === undefined
      ? {}
      : { providerMessageId: value.providerMessageId }),
  };
}

function describeRowProblem(value, itemSchema) {
  if (typeof value !== "object" || value === null) return "not an object";
  if (!Number.isSafeInteger(value.seq) || value.seq < 1) return "invalid seq";
  if (typeof value.timestamp !== "string") return "invalid timestamp";
  for (const key of ["turnId", "providerMessageId"]) {
    if (value[key] !== undefined && typeof value[key] !== "string") return `invalid ${key}`;
  }
  const parsed = itemSchema.safeParse(value.item);
  if (parsed.success) return null;
  // Paths only: issue messages can quote chat content.
  const paths = parsed.error.issues.map((issue) => issue.path.join(".") || issue.code);
  return `item rejected by the target schema (${value.item?.type}: ${paths.join(", ")})`;
}

/** The parsed file, or undefined after recording why it could not be read. */
function readJson(reader, file, label, { optional = false } = {}) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (optional && error.code === "ENOENT") return undefined;
    damage(reader.result, label, `unreadable: ${error.code}`);
    return undefined;
  }
  reader.result.sourceBytes += text.length;
  try {
    return JSON.parse(text);
  } catch {
    // The parser's message quotes the text, which is chat content.
    damage(reader.result, label, `invalid JSON (${text.length} characters)`);
    return undefined;
  }
}

function listNames(directory) {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function noteUnexpectedEntries(reader, directory) {
  for (const name of listNames(directory)) {
    if (name === "metadata.json" || name === "rows" || name === "pending") continue;
    note(reader.result, name.endsWith(".tmp") ? "unfinishedWrites" : "unexpectedFiles");
  }
}

function noteGaps(result) {
  let expected = 1;
  for (const row of result.rows) {
    if (row.seq !== expected) note(result, "seqGaps");
    expected = row.seq + 1;
  }
}

function note(result, key) {
  result.notes[key] = (result.notes[key] ?? 0) + 1;
}

function damage(result, where, reason) {
  result.damage.push({ where, reason });
}
