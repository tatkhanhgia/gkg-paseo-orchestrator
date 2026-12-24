#!/usr/bin/env node
// Converts the file-based timeline store into a new SQLite timeline database.
// See README.md in this directory for the procedure. The source is only ever read.
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread, workerData } from "node:worker_threads";
import { isMainModule } from "../is-main-module.mjs";
import { listSourceAgents, readSourceAgent, sourceFingerprint } from "./source-store.mjs";
import { forEachOnWorkers, replyToItems } from "./worker-pool.mjs";

const DEFAULT_READERS = 4;

const USAGE = `Usage: convert.mjs --source <agent-timelines> --out <new paseo.db> --target <target.mjs>
  --report <file>     write the per-agent result as JSON (no chat content)
  --readers <n>       reader threads (default ${DEFAULT_READERS})
  --agents <id,...>   convert only these agents (rehearsal samples)
  --allow-damaged     publish the database without the damaged rows it lists`;

/**
 * Converts every history under `source` and moves the finished database to `out`. A run that
 * stops early, or finds damage it was not allowed to skip, leaves nothing at `out`.
 */
export async function convertTimelines(options) {
  const {
    source,
    out,
    target,
    readers = DEFAULT_READERS,
    agentIds,
    allowDamaged = false,
  } = options;
  assertSafePaths(source, out);
  const partial = `${out}.partial`;
  removeDatabase(partial);

  const startedAt = Date.now();
  const listing = listSourceAgents(source);
  const selected = agentIds ? pickAgents(listing.agents, agentIds) : listing.agents;
  const store = await openTarget(target, partial);
  const agents = [];
  try {
    await forEachOnWorkers({
      moduleUrl: import.meta.url,
      items: selected,
      threads: readers,
      workerData: { source, target },
      // A reader gets its next agent only after this one is written, which bounds memory.
      onResult: async (history) => agents.push(await writeAgent(store.timeline, history)),
    });
  } finally {
    await store.close();
  }

  agents.sort((a, b) => (a.agentId < b.agentId ? -1 : 1));
  const damaged = agents.filter((agent) => agent.damage.length > 0);
  const changed = findChanges(source, listing, agents);
  const published = changed.length === 0 && (damaged.length === 0 || allowDamaged);
  if (published) publish(partial, out);
  else removeDatabase(partial);
  return {
    published,
    partialSelection: agentIds !== undefined,
    totals: summarize(agents),
    seconds: (Date.now() - startedAt) / 1000,
    databaseBytes: published ? statSync(out).size : null,
    changedDuringRun: changed,
    ignoredEntries: listing.ignored,
    agents,
  };
}

async function writeAgent(timeline, history) {
  const { rows, ...result } = history;
  // An empty history must stay absent: the daemon keeps any history it finds, so an empty one
  // would stop it from importing the provider's.
  if (rows.length === 0) return { ...result, rows: 0, status: "empty" };
  const head = await timeline.create(
    { agentId: history.agentId },
    { epoch: history.epoch, rows, nextSeq: rows.at(-1).seq + 1 },
  );
  if (head.epoch !== history.epoch) throw new Error(`Epoch not kept for ${history.agentId}`);
  return { ...result, rows: rows.length, lastSeq: rows.at(-1).seq, status: "converted" };
}

async function openTarget(target, file) {
  const { createStoredAgentTimeline, openDaemonDatabase, timelineSchema } = await import(
    pathToFileURL(target).href
  );
  const report = (fields, message) => console.error("target store:", message ?? fields);
  const logger = { trace() {}, debug() {}, info() {}, warn: report, error: report };
  const database = openDaemonDatabase({ path: file, modules: [timelineSchema], logger });
  const timeline = createStoredAgentTimeline(database);
  return {
    timeline,
    async close() {
      await timeline.close();
      database.close();
    },
  };
}

async function serveReads() {
  const { AgentTimelineItemPayloadSchema } = await import(pathToFileURL(workerData.target).href);
  replyToItems((agent) => {
    const fingerprint = sourceFingerprint(workerData.source, agent);
    const history = readSourceAgent({
      root: workerData.source,
      agent,
      itemSchema: AgentTimelineItemPayloadSchema,
    });
    return { agentId: agent.agentId, fingerprint, ...history };
  });
}

/** Agents written to while converting, which means a daemon is running on the source. */
function findChanges(source, before, converted) {
  const after = new Map(listSourceAgents(source).agents.map((agent) => [agent.agentId, agent]));
  const fingerprints = new Map(converted.map((agent) => [agent.agentId, agent.fingerprint]));
  const known = new Set(before.agents.map((agent) => agent.agentId));
  const changed = [...after.keys()].filter((agentId) => !known.has(agentId));
  for (const [agentId, fingerprint] of fingerprints) {
    const agent = after.get(agentId);
    if (!agent || sourceFingerprint(source, agent) !== fingerprint) changed.push(agentId);
  }
  return changed;
}

function assertSafePaths(source, out) {
  if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Source is not a directory: ${source}`);
  }
  if (!path.relative(source, out).startsWith("..")) {
    throw new Error("The database must be outside the source directory");
  }
  for (const file of databaseFiles(out)) {
    if (existsSync(file)) throw new Error(`Refusing to replace ${file}`);
  }
}

function pickAgents(agents, agentIds) {
  const byId = new Map(agents.map((agent) => [agent.agentId, agent]));
  return agentIds.map((agentId) => {
    const agent = byId.get(agentId);
    if (!agent) throw new Error(`No history for agent ${agentId}`);
    return agent;
  });
}

function publish(partial, out) {
  // Closing the database checkpointed its log, so the main file is complete on its own.
  if (statSync(`${partial}-wal`, { throwIfNoEntry: false })?.size) {
    throw new Error(`${partial} still has unwritten log content`);
  }
  renameSync(partial, out);
  removeDatabase(partial);
  const directory = openSync(path.dirname(out), "r");
  fsyncSync(directory);
  closeSync(directory);
}

function removeDatabase(file) {
  for (const name of databaseFiles(file)) rmSync(name, { force: true });
}

function databaseFiles(file) {
  return [file, `${file}-wal`, `${file}-shm`];
}

function summarize(agents) {
  const totals = { agents: agents.length, converted: 0, empty: 0, rows: 0, damaged: 0 };
  const notes = {};
  let historyIncomplete = 0;
  for (const agent of agents) {
    totals[agent.status] += 1;
    totals.rows += agent.rows;
    totals.damaged += agent.damage.length;
    if (!agent.historyComplete) historyIncomplete += 1;
    for (const [key, count] of Object.entries(agent.notes)) notes[key] = (notes[key] ?? 0) + count;
  }
  return { ...totals, historyIncomplete, notes };
}

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: "string" },
      out: { type: "string" },
      target: { type: "string" },
      report: { type: "string" },
      readers: { type: "string" },
      agents: { type: "string" },
      "allow-damaged": { type: "boolean" },
    },
  });
  if (!values.source || !values.out || !values.target) throw new Error(USAGE);
  const result = await convertTimelines({
    source: path.resolve(values.source),
    out: path.resolve(values.out),
    target: path.resolve(values.target),
    readers: values.readers ? Number(values.readers) : undefined,
    agentIds: values.agents?.split(","),
    allowDamaged: values["allow-damaged"],
  });
  if (values.report) writeFileSync(values.report, `${JSON.stringify(result, null, 1)}\n`);
  const { agents, ...overview } = result;
  console.log(JSON.stringify(overview, null, 2));
  for (const agent of agents) {
    for (const entry of agent.damage) {
      console.error(`DAMAGED ${agent.agentId} ${entry.where}: ${entry.reason}`);
    }
  }
  if (result.changedDuringRun.length > 0) {
    console.error(
      `${result.changedDuringRun.length} agents changed while converting. Stop the daemon first.`,
    );
  }
  if (!result.published) {
    console.error("NOT PUBLISHED: no database was written. Fix the problems above and run again.");
    process.exitCode = 1;
  }
}

if (!isMainThread) await serveReads();
else if (isMainModule(import.meta.url)) await main();
