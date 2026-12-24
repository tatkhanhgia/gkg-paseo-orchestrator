// Runs the real converter and verifier against this checkout's timeline store.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { buildTarget } from "./timeline-migration/build-target.mjs";
import { convertTimelines } from "./timeline-migration/convert.mjs";
import { verifyTimelines } from "./timeline-migration/verify.mjs";

const TIME = "2026-01-02T03:04:05.000Z";
let workDir;
let target;

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), "timeline-migration-"));
  target = await buildTarget({ outDir: path.join(workDir, "target") });
});
after(() => rmSync(workDir, { recursive: true, force: true }));

const user = (text) => ({ type: "user_message", text });
const assistant = (text) => ({ type: "assistant_message", text });
const reasoning = (text) => ({ type: "reasoning", text });
const shell = (status, output) => ({
  type: "tool_call",
  callId: "call-1",
  name: "Bash",
  status,
  error: null,
  detail: { type: "shell", command: "ls", ...(output ? { output } : {}) },
});
const row = (seq, item, extra) => ({ seq, timestamp: TIME, item, ...extra });

const CONVERSATION = [
  row(1, user("question")),
  row(2, reasoning("thin"), { turnId: "t1" }),
  row(3, reasoning("king"), { turnId: "t1" }),
  row(4, shell("running"), { turnId: "t1" }),
  row(5, assistant("Hel"), { turnId: "t1" }),
  row(6, assistant("lo"), { turnId: "t1" }),
  row(7, shell("completed", "file.txt"), { turnId: "t1" }),
];

function createCase(name) {
  const root = path.join(workDir, name);
  const source = path.join(root, "agent-timelines");
  mkdirSync(source, { recursive: true });
  return { source, out: path.join(root, "paseo.db"), target };
}

function writeAgent(source, agentId, { rows = [], pending = {}, epoch = "epoch-1" }) {
  const directory = path.join(source, agentId);
  mkdirSync(path.join(directory, "rows"), { recursive: true });
  mkdirSync(path.join(directory, "pending"));
  const metadata = { version: 1, epoch, historyComplete: true };
  writeFileSync(path.join(directory, "metadata.json"), JSON.stringify(metadata));
  for (const value of rows) {
    writeFileSync(path.join(directory, "rows", `${value.seq}.json`), JSON.stringify(value));
  }
  for (const [name, manifest] of Object.entries(pending)) {
    const value = { version: 1, epoch, historyComplete: true, ...manifest };
    writeFileSync(path.join(directory, "pending", name), JSON.stringify(value));
  }
}

/** What the new daemon would show for an agent, or null when it has no history. */
async function readTarget(database, agentId) {
  const { createStoredAgentTimeline, openDaemonDatabase, timelineSchema } = await import(target);
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const opened = openDaemonDatabase({ path: database, modules: [timelineSchema], logger });
  const timeline = createStoredAgentTimeline(opened);
  try {
    const head = await timeline.describe({ agentId });
    if (!head) return null;
    const rows = await timeline.readRows({ agentId });
    return {
      epoch: head.epoch,
      lastSeq: head.seq,
      shown: rows.map(({ seqStart, item }) => [
        seqStart,
        item.type === "tool_call" ? `${item.status}:${item.detail.output}` : item.text,
      ]),
    };
  } finally {
    await timeline.close();
    opened.close();
  }
}

const listTree = (root) =>
  readdirSync(root, { recursive: true })
    .toSorted()
    .map((name) => `${name} ${statSync(path.join(root, name)).mtimeMs}`);

test("shows the same conversation, ignoring stale projection fields and keeping gaps", async () => {
  const paths = createCase("conversation");
  // The old store left these fields behind when it renumbered rows. Trusting them would put row 9
  // at the start of the conversation and collide with row 1.
  const stale = {
    seqStart: 1,
    seqEnd: 2,
    sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
    collapsed: [],
  };
  writeAgent(paths.source, "agent-a", {
    epoch: "kept-epoch",
    rows: [...CONVERSATION, row(9, user("after a gap"), stale)],
  });

  const result = await convertTimelines(paths);

  assert.equal(result.published, true);
  assert.deepEqual(await readTarget(paths.out, "agent-a"), {
    epoch: "kept-epoch",
    lastSeq: 9,
    shown: [
      [1, "question"],
      [2, "thinking"],
      [4, "completed:file.txt"],
      [5, "Hello"],
      [9, "after a gap"],
    ],
  });
  const check = await verifyTimelines({ ...paths, database: paths.out });
  assert.deepEqual(check.problems, []);
  assert.equal(check.totals.sourceRows, 8);
});

test("applies staged writes and reads the single-file format without changing the source", async () => {
  const paths = createCase("formats");
  writeAgent(paths.source, "overlaid", {
    rows: [row(1, user("old")), row(2, user("kept"))],
    pending: {
      "a1.json": { rows: [row(1, user("rewritten")), row(3, user("added"))], replace: false },
    },
  });
  writeAgent(paths.source, "replaced", {
    rows: [row(1, user("old")), row(2, user("dropped"))],
    pending: { "a1.json": { epoch: "epoch-2", rows: [row(1, user("new"))], replace: true } },
  });
  const legacyName = `agent-${Buffer.from("legacy/id").toString("base64url")}.json`;
  const legacy = { version: 1, epoch: "epoch-3", nextSeq: 2, rows: [row(1, user("first"))] };
  writeFileSync(path.join(paths.source, legacyName), JSON.stringify(legacy));
  const untouched = listTree(paths.source);

  await convertTimelines(paths);

  const shown = [];
  for (const agentId of ["overlaid", "replaced", "legacy/id"]) {
    const { epoch, shown: rows } = await readTarget(paths.out, agentId);
    shown.push([epoch, ...rows.map(([, text]) => text)]);
  }
  assert.deepEqual(shown, [
    ["epoch-1", "rewritten", "kept", "added"],
    ["epoch-2", "new"],
    ["epoch-3", "first"],
  ]);
  assert.deepEqual((await verifyTimelines({ ...paths, database: paths.out })).problems, []);
  assert.deepEqual(listTree(paths.source), untouched);
});

test("publishes nothing when rows are damaged, unless told to leave them out", async () => {
  const paths = createCase("damaged");
  writeAgent(paths.source, "agent-a", { rows: CONVERSATION });
  const rows = path.join(paths.source, "agent-a", "rows");
  writeFileSync(path.join(rows, "6.json"), '{"seq":6,"timest');
  writeFileSync(path.join(rows, "8.json"), JSON.stringify(row(8, { type: "from-the-future" })));

  const strict = await convertTimelines(paths);
  assert.equal(strict.published, false);
  assert.equal(existsSync(paths.out), false);
  assert.deepEqual(
    strict.agents[0].damage.map((entry) => entry.where),
    ["rows/6.json", "rows/8.json"],
  );

  const allowed = await convertTimelines({ ...paths, allowDamaged: true });
  assert.equal(allowed.published, true);
  assert.equal((await readTarget(paths.out, "agent-a")).lastSeq, 7);
  const { problems } = await verifyTimelines({ ...paths, database: paths.out });
  assert.ok(problems.includes("agent-a: source file rows/6.json is unreadable"));
  assert.ok(problems.includes("agent-a: seq 8 is missing"));
});

test("leaves an agent without rows absent so the daemon can import the provider's history", async () => {
  const paths = createCase("empty");
  writeAgent(paths.source, "agent-a", { rows: CONVERSATION });
  writeAgent(paths.source, "agent-empty", {});

  const result = await convertTimelines(paths);

  assert.equal(result.agents.find((agent) => agent.agentId === "agent-empty").status, "empty");
  assert.equal(await readTarget(paths.out, "agent-empty"), null);
});

test("publishes nothing when the source changes during the run", async () => {
  const paths = createCase("changing");
  writeAgent(paths.source, "agent-a", { rows: CONVERSATION });

  const running = convertTimelines(paths);
  writeAgent(paths.source, "agent-new", { rows: CONVERSATION });
  const result = await running;

  assert.deepEqual(result.changedDuringRun, ["agent-new"]);
  assert.equal(existsSync(paths.out), false);
});

test("starts over after an interrupted run and never replaces a database", async () => {
  const interrupted = createCase("interrupted");
  writeAgent(interrupted.source, "agent-gone", { rows: CONVERSATION });
  await convertTimelines({ ...interrupted, out: `${interrupted.out}.partial` });
  rmSync(path.join(interrupted.source, "agent-gone"), { recursive: true });
  writeAgent(interrupted.source, "agent-a", { rows: CONVERSATION });

  await convertTimelines(interrupted);

  assert.equal(await readTarget(interrupted.out, "agent-gone"), null);
  assert.equal(existsSync(`${interrupted.out}.partial`), false);
  await assert.rejects(convertTimelines(interrupted), /Refusing to replace/);
});

test("the verifier reports every kind of loss", async (t) => {
  const paths = createCase("tampered");
  writeAgent(paths.source, "agent-a", { rows: CONVERSATION });
  const tampering = [
    {
      name: "missing message",
      sql: "DELETE FROM timeline_rows WHERE seq_start = 1; DELETE FROM timeline_source_ranges WHERE start_seq = 1",
      problem: "agent-a: seq 1 is missing",
    },
    {
      name: "altered streamed text",
      sql: `UPDATE timeline_text SET text_json = '"Help"' WHERE seq_start = 5`,
      problem: "agent-a: row 5 (assistant_message): text differs",
    },
    {
      name: "altered message",
      sql: "UPDATE timeline_rows SET row = replace(row, 'question', 'answer') WHERE seq_start = 1",
      problem: "agent-a: row 1 (user_message): item differs",
    },
    {
      name: "tool call left at an earlier state",
      sql: "UPDATE timeline_rows SET row = replace(row, 'completed', 'running') WHERE seq_start = 4",
      problem: "agent-a: row 4 (tool_call): tool call state differs",
    },
    {
      name: "changed epoch",
      sql: "UPDATE timeline_scopes SET epoch = 'other'",
      problem: "agent-a: epoch differs",
    },
    {
      name: "missing agent",
      sql: "DELETE FROM timeline_scopes",
      problem: "agent-a: target has no history; 7 source rows missing",
    },
    {
      name: "agent that is not in the source",
      sql: "UPDATE timeline_scopes SET agent_id = 'stranger'",
      problem: "database: history without a source: stranger",
    },
  ];
  for (const [index, { name, sql, problem }] of tampering.entries()) {
    await t.test(name, async () => {
      const out = path.join(path.dirname(paths.out), `tampered-${index}.db`);
      await convertTimelines({ ...paths, out });
      const database = new DatabaseSync(out);
      database.exec(sql);
      database.close();
      const { problems } = await verifyTimelines({ ...paths, database: out });
      assert.ok(problems.includes(problem), `got ${JSON.stringify(problems)}`);
    });
  }
});
