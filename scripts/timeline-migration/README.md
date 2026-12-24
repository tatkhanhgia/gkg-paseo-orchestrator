# Timeline migration

Converts the file-based chat history in `$PASEO_HOME/agent-timelines` into the SQLite timeline
store (`$PASEO_HOME/paseo.db`). The daemon does not read the old files: it refuses to start while
that directory holds any, so convert them and rename the directory before its first start.

The tools only read the source. They write one new database and refuse to replace an existing one.

## Run it

```bash
work=/path/to/work-dir   # any directory outside agent-timelines
node scripts/timeline-migration/build-target.mjs --out "$work/target"
node scripts/timeline-migration/convert.mjs --source <agent-timelines> --out "$work/paseo.db" \
  --target "$work/target/target.mjs" --report "$work/convert.json"
node scripts/timeline-migration/verify.mjs --source <agent-timelines> --database "$work/paseo.db" \
  --target "$work/target/target.mjs" --report "$work/verify.json"
```

Stop the daemon first: `convert` publishes nothing when the source changed during the run. Use the
database only when `convert` exits 0 and `verify` prints `OK: no history is lost`. Before the new
daemon starts, move `paseo.db` into `$PASEO_HOME` and rename `agent-timelines` to keep it: the
renamed directory is the only way back, because the old daemon cannot read `paseo.db`.

`convert` builds in `<out>.partial` and renames it at the end, so an interrupted run leaves nothing
at `<out>`; run it again to start over. Damaged rows are listed and stop publication.
`--allow-damaged` publishes without them, and `verify` then keeps failing with exactly those rows.

## What "not lost" means

The old store keeps one file per event; the new one merges streamed text into one message and tool
call updates into one call, as the old daemon already did when it displayed them. `verify` follows
every source sequence number to the target row that covers it and compares text, final tool call
state, order, timestamps and ids. Intermediate tool call states are the only content not kept.

Agents without any row get no history in the database. The daemon keeps whatever history it finds,
so an empty one would stop it from importing the provider's.

## Histories without a prompt

The old daemon did not record the assignment that started a role-bound agent, so many histories
have rows but no prompt. Reload agent and unarchive keep such a history as it is instead of
appending the provider's, because nothing says where the provider's turns would continue it.

## Changing the daemon's timeline store

The tools bundle these exports from this checkout with `build-target.mjs`: `openDaemonDatabase`
(`server/database`), `createStoredAgentTimeline` and `timelineSchema` (`server/agent/timeline`),
`AgentTimeline.create/describe/readRows/fetch/close`, and `AgentTimelineItemPayloadSchema`
(`@getpaseo/protocol/messages`). After changing one of them, run
`node --test scripts/timeline-migration.test.mjs`.
