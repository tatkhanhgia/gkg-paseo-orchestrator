#!/usr/bin/env node
// Proves that a converted database holds every message of the file-based store, in order.
//
// It shares no source-reading code with the converter, and reads the database through the target
// daemon's own timeline store. The target merges rows (streamed chunks into one message, tool call
// updates into one call), so it does not compare row counts: it follows every source sequence
// number to the one target row that covers it and compares what that row says.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isMainThread, workerData } from "node:worker_threads";
import { isMainModule } from "../is-main-module.mjs";
import { forEachOnWorkers, replyToItems } from "./worker-pool.mjs";

const DEFAULT_THREADS = 4;
const PAGE_SIZE = 200;
const SOURCE_FIELDS = ["timestamp", "item", "turnId", "providerMessageId"];
const PROJECTION_FIELDS = ["seq", "seqStart", "seqEnd", "sourceSeqRanges", "collapsed"];
const TARGET_FIELDS = new Set([...SOURCE_FIELDS, ...PROJECTION_FIELDS]);

const USAGE = `Usage: verify.mjs --source <agent-timelines> --database <paseo.db> --target <target.mjs>
  --report <file>             write the per-agent result as JSON (no chat content)
  --threads <n>               default ${DEFAULT_THREADS}
  --agents <id,...>           check only these agents
  --sample <n> [--seed <s>]   check a repeatable random choice of agents`;

/** `problems` is empty exactly when nothing is missing, added, reordered or altered. */
export async function verifyTimelines(options) {
  const { source, database, target, threads = DEFAULT_THREADS, agentIds, sample, seed } = options;
  const listing = listHistories(source);
  const complete = agentIds === undefined && sample === undefined;
  const chosen = agentIds ?? (sample ? pickSample(listing, sample, seed) : [...listing.keys()]);
  const items = chosen.map((agentId) => ({ agentId, files: listing.get(agentId) ?? {} }));

  const problems = checkDatabase(database, complete ? listing : null);
  const agents = [];
  await forEachOnWorkers({
    moduleUrl: import.meta.url,
    items,
    threads,
    workerData: { source, database, target },
    onResult: (result) => agents.push(result),
  });
  agents.sort((a, b) => (a.agentId < b.agentId ? -1 : 1));
  for (const agent of agents) {
    for (const problem of agent.problems) problems.push(`${agent.agentId}: ${problem}`);
  }
  return { complete, problems, totals: sumStats(agents), agents };
}

/** Structure of the file itself, and histories that exist only in the target. */
function checkDatabase(file, listing) {
  const problems = [];
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = database.prepare("PRAGMA integrity_check").all();
    if (integrity[0]?.integrity_check !== "ok") problems.push("database: integrity_check failed");
    if (database.prepare("PRAGMA foreign_key_check").all().length > 0) {
      problems.push("database: foreign_key_check failed");
    }
    const scopes = database.prepare("SELECT agent_id, subagent_id FROM timeline_scopes").all();
    for (const scope of listing ? scopes : []) {
      if (scope.subagent_id !== null || !listing.has(scope.agent_id)) {
        problems.push(`database: history without a source: ${scope.agent_id}`);
      }
    }
  } finally {
    database.close();
  }
  return problems;
}

async function checkAgent({ timeline, itemSchema, source, agentId, files }) {
  const problems = [];
  const stats = { sourceRows: 0, targetRows: 0, supersededToolUpdates: 0, shortenedWhenServed: 0 };
  const expected = loadExpected(source, files, problems);
  const scope = { agentId };
  const head = await timeline.describe(scope);
  stats.sourceRows = expected.events.size;

  if (expected.events.size === 0) {
    if (head) problems.push("target has a history but the source has no rows");
    return { agentId, stats, problems };
  }
  if (!head) {
    problems.push(`target has no history; ${expected.events.size} source rows missing`);
    return { agentId, stats, problems };
  }
  const lastSeq = lastKey(expected.events);
  if (expected.epoch !== null && head.epoch !== expected.epoch) problems.push("epoch differs");
  if (head.seq !== lastSeq) problems.push(`last seq is ${head.seq}, not ${lastSeq}`);

  const rows = await timeline.readRows(scope);
  stats.targetRows = rows.length;
  checkCoverage(rows, expected.events, problems);
  for (const row of rows) checkRow({ row, events: expected.events, itemSchema, problems, stats });
  await checkPaging({ timeline, scope, epoch: head.epoch, rows, problems, stats });
  return { agentId, stats, problems };
}

/** Every source row is covered by exactly one target row, and rows appear in source order. */
function checkCoverage(rows, events, problems) {
  const covered = new Set();
  let previousStart = 0;
  for (const row of rows) {
    if (row.seqStart <= previousStart) problems.push(`row ${row.seqStart} is out of order`);
    previousStart = row.seqStart;
    const seqs = coveredSeqs(row);
    if (seqs[0] !== row.seqStart) problems.push(`row ${row.seqStart} does not start its range`);
    for (const seq of seqs) {
      if (covered.has(seq)) problems.push(`seq ${seq} is in two rows`);
      if (!events.has(seq)) problems.push(`seq ${seq} is not in the source`);
      covered.add(seq);
    }
  }
  for (const seq of events.keys()) {
    if (!covered.has(seq)) problems.push(`seq ${seq} is missing`);
  }
}

function checkRow({ row, events, itemSchema, problems, stats }) {
  const fail = (what) => problems.push(`row ${row.seqStart} (${row.item.type}): ${what}`);
  const parts = coveredSeqs(row).flatMap((seq) => events.get(seq) ?? []);
  if (parts.length === 0) return;
  if (!itemSchema.safeParse(row.item).success) fail("clients would reject the item");
  for (const field of Object.keys(row)) {
    if (!TARGET_FIELDS.has(field)) fail(`unexpected field ${field}`);
  }

  const first = parts[0];
  const last = parts.at(-1);
  if (parts.some((part) => part.item.type !== row.item.type)) return fail("mixes item types");
  if (parts.some((part) => (part.turnId || undefined) !== row.turnId)) fail("turnId differs");
  if (row.timestamp !== last.timestamp) fail("timestamp differs");
  const messageIds = new Set(parts.map((part) => part.providerMessageId || undefined));
  if (messageIds.size > 1 || !messageIds.has(row.providerMessageId)) {
    fail("providerMessageId differs");
  }

  if (parts.length === 1) {
    if (!isDeepStrictEqual(row.item, first.item)) fail("item differs");
    return;
  }
  switch (row.item.type) {
    case "assistant_message":
    case "reasoning": {
      const text = parts.map((part) => part.item.text).join("");
      if (!isDeepStrictEqual(row.item, { ...first.item, text })) fail("text differs");
      if (
        parts.some((part) => (part.item.messageId ?? first.item.messageId) !== first.item.messageId)
      ) {
        fail("joins different messages");
      }
      return;
    }
    case "tool_call":
      stats.supersededToolUpdates += parts.length - 1;
      if (parts.some((part) => part.item.callId !== first.item.callId))
        fail("joins different calls");
      if (!isDeepStrictEqual(row.item, finalToolCall(parts))) fail("tool call state differs");
      return;
    default:
      fail(`${parts.length} source rows became one`);
  }
}

/**
 * What a tool call shows once all its updates arrived: the newest value of each field, except that
 * a detail of type "unknown" never hides a known one, metadata accumulates, and a call that ended
 * well has no error.
 */
function finalToolCall(parts) {
  const updates = parts.map((part) => part.item);
  const final = Object.assign({}, ...updates);
  final.detail = (updates.findLast((item) => item.detail.type !== "unknown") ?? final).detail;
  if (updates.some((item) => item.metadata)) {
    final.metadata = Object.assign({}, ...updates.map((item) => item.metadata));
  }
  const settled = updates.findLastIndex((item) =>
    ["failed", "completed", "canceled"].includes(item.status),
  );
  const later = updates.slice(settled + 1).findLast((item) => item.error !== undefined);
  if (later) final.error = later.error;
  else if (settled >= 0) {
    final.error = updates[settled].status === "failed" ? updates[settled].error : null;
  }
  return final;
}

/** Pages backwards from the newest row, as the app does while scrolling up. */
async function checkPaging({ timeline, scope, epoch, rows, problems, stats }) {
  const stored = new Map(rows.map((row) => [row.seqStart, row.item]));
  const seen = new Set();
  let request = { direction: "tail", limit: PAGE_SIZE };
  for (;;) {
    const page = await timeline.fetch(scope, request);
    const sizeBefore = seen.size;
    for (const row of page.rows) {
      if (!seen.has(row.seqStart) && !isDeepStrictEqual(row.item, stored.get(row.seqStart))) {
        stats.shortenedWhenServed += 1;
      }
      seen.add(row.seqStart);
    }
    if (!page.hasOlder) break;
    if (seen.size === sizeBefore) {
      problems.push(`paging stops at seq ${page.startSeq}`);
      return;
    }
    request = {
      direction: "before",
      limit: PAGE_SIZE,
      cursor: { epoch, seq: page.startSeq },
    };
  }
  const unreachable = rows.filter((row) => !seen.has(row.seqStart)).length;
  if (unreachable > 0) problems.push(`${unreachable} rows cannot be reached by scrolling`);
}

function coveredSeqs(row) {
  return row.sourceSeqRanges.flatMap(({ startSeq, endSeq }) =>
    Array.from({ length: endSeq - startSeq + 1 }, (_, index) => startSeq + index),
  );
}

function lastKey(events) {
  let last = 0;
  for (const seq of events.keys()) last = Math.max(last, seq);
  return last;
}

function listHistories(source) {
  const histories = new Map();
  const add = (agentId, files) => histories.set(agentId, { ...histories.get(agentId), ...files });
  for (const name of readdirSync(source)) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("agent-") && name.endsWith(".json")) {
      const encoded = name.slice("agent-".length, -".json".length);
      add(Buffer.from(encoded, "base64url").toString("utf8"), { singleFile: name });
    } else {
      add(decodeURIComponent(name), { directory: name });
    }
  }
  return histories;
}

/** The history the old daemon would show: its row files, then the writes it had only staged. */
function loadExpected(source, files, problems) {
  const expected = { epoch: null, events: new Map() };
  const context = { expected, problems, source };
  const directory = files.directory;
  const hasMetadata = directory ? loadDirectory(context, directory) : false;
  if (files.singleFile && !hasMetadata && expected.events.size === 0) {
    const document = readSource(context, files.singleFile);
    if (document) addHistory(context, document, files.singleFile);
  }
  const staged = directory ? jsonNames(path.join(source, directory, "pending")) : [];
  for (const name of staged.toSorted((a, b) => a.localeCompare(b))) {
    const document = readSource(context, directory, "pending", name);
    if (document?.replace) expected.events.clear();
    if (document) addHistory(context, document, `pending/${name}`);
  }
  return expected;
}

function loadDirectory(context, directory) {
  const names = readdirSync(path.join(context.source, directory));
  const metadata = names.includes("metadata.json")
    ? readSource(context, directory, "metadata.json")
    : null;
  const rows = [];
  for (const name of jsonNames(path.join(context.source, directory, "rows"))) {
    const row = readSource(context, directory, "rows", name);
    if (row) rows.push(row);
  }
  addHistory(context, { epoch: metadata?.epoch ?? null, rows }, "rows");
  return metadata !== null;
}

function addHistory({ expected, problems }, { epoch, rows }, where) {
  expected.epoch = epoch;
  if (!Array.isArray(rows)) problems.push(`source history in ${where} is unusable`);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Number.isInteger(row?.seq) || typeof row.item?.type !== "string") {
      problems.push(`source row in ${where} is unusable`);
      continue;
    }
    const fields = SOURCE_FIELDS.map((field) => [field, row[field]]);
    expected.events.set(row.seq, Object.fromEntries(fields));
  }
}

function readSource({ source, problems }, ...segments) {
  try {
    return JSON.parse(readFileSync(path.join(source, ...segments), "utf8"));
  } catch {
    problems.push(`source file ${segments.slice(-2).join("/")} is unreadable`);
    return null;
  }
}

function jsonNames(directory) {
  return namesIn(directory).filter((name) => name.endsWith(".json"));
}

function namesIn(directory) {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function pickSample(listing, count, seed = "0") {
  const rank = (agentId) => createHash("sha256").update(`${seed}:${agentId}`).digest("hex");
  return [...listing.keys()].toSorted((a, b) => (rank(a) < rank(b) ? -1 : 1)).slice(0, count);
}

function sumStats(agents) {
  const totals = { agents: agents.length };
  for (const { stats } of agents) {
    for (const [key, count] of Object.entries(stats)) totals[key] = (totals[key] ?? 0) + count;
  }
  return totals;
}

async function serveChecks() {
  const { source, database, target } = workerData;
  const module = await import(pathToFileURL(target).href);
  const logger = { trace() {}, debug() {}, info() {}, warn: console.error, error: console.error };
  const timeline = module.createStoredAgentTimeline(
    module.openDaemonDatabase({ path: database, modules: [module.timelineSchema], logger }),
  );
  const itemSchema = module.AgentTimelineItemPayloadSchema;
  replyToItems(({ agentId, files }) =>
    checkAgent({ timeline, itemSchema, source, agentId, files }),
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: "string" },
      database: { type: "string" },
      target: { type: "string" },
      report: { type: "string" },
      threads: { type: "string" },
      agents: { type: "string" },
      sample: { type: "string" },
      seed: { type: "string" },
    },
  });
  if (!values.source || !values.database || !values.target) throw new Error(USAGE);
  const result = await verifyTimelines({
    source: path.resolve(values.source),
    database: path.resolve(values.database),
    target: path.resolve(values.target),
    threads: values.threads ? Number(values.threads) : undefined,
    agentIds: values.agents?.split(","),
    sample: values.sample ? Number(values.sample) : undefined,
    seed: values.seed,
  });
  if (values.report) writeFileSync(values.report, `${JSON.stringify(result, null, 1)}\n`);
  console.log(JSON.stringify({ complete: result.complete, totals: result.totals }, null, 2));
  for (const problem of result.problems.slice(0, 50)) console.error(`PROBLEM ${problem}`);
  if (result.problems.length > 0) {
    console.error(`FAILED: ${result.problems.length} problems`);
    process.exitCode = 1;
  } else {
    console.log(result.complete ? "OK: no history is lost" : "OK for the agents checked");
  }
}

if (!isMainThread) await serveChecks();
else if (isMainModule(import.meta.url)) await main();
