#!/usr/bin/env node
// Bundles the timeline store of the daemon version that will read the migrated history, so the
// converter writes with that daemon's own code instead of a copy of its schema.
//
//   node scripts/timeline-migration/build-target.mjs --out <dir> [--ref v0.22.4]
//
// With --ref the sources come from that git object. Without it they come from this checkout, which
// is what to use once the upgraded tree is checked out.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { isMainModule } from "../is-main-module.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE_PATHS = ["packages/server/src", "packages/protocol/src"];
const TIMELINE_MODULE = "packages/server/src/server/agent/timeline/index.ts";

const ENTRY = `
export { openDaemonDatabase } from "./packages/server/src/server/database/index.js";
export { createStoredAgentTimeline, timelineSchema } from "./packages/server/src/server/agent/timeline/index.js";
export { AgentTimelineItemPayloadSchema } from "@getpaseo/protocol/messages";
`;

/** Returns the path of a self-contained ES module exporting the target daemon's timeline store. */
export async function buildTarget({ outDir, ref }) {
  mkdirSync(outDir, { recursive: true });
  const sourceRoot = ref ? extractSources(ref, path.join(outDir, "source")) : repoRoot;
  if (!existsSync(path.join(sourceRoot, TIMELINE_MODULE))) {
    throw new Error(
      `${ref ?? "This checkout"} has no SQLite timeline store (${TIMELINE_MODULE}); pass --ref`,
    );
  }
  const outfile = path.join(outDir, "target.mjs");
  await build({
    stdin: { contents: ENTRY, resolveDir: sourceRoot, sourcefile: "timeline-target.ts" },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "error",
    nodePaths: [path.join(repoRoot, "node_modules")],
    plugins: [protocolSourcePlugin(sourceRoot)],
  });
  const origin = ref
    ? { ref, commit: git(["rev-parse", `${ref}^{commit}`]).trim() }
    : { ref: null, commit: git(["rev-parse", "HEAD"]).trim() };
  writeFileSync(path.join(outDir, "target.json"), `${JSON.stringify(origin, null, 2)}\n`);
  return outfile;
}

/** The workspace symlink points at this checkout's protocol; the target needs its own. */
function protocolSourcePlugin(sourceRoot) {
  return {
    name: "protocol-source",
    setup(api) {
      api.onResolve({ filter: /^@getpaseo\/protocol\// }, (args) => ({
        path: path.join(
          sourceRoot,
          "packages/protocol/src",
          `${args.path.slice("@getpaseo/protocol/".length)}.ts`,
        ),
      }));
    },
  };
}

function extractSources(ref, destination) {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  const archive = path.join(destination, "source.tar");
  git(["archive", "--output", archive, ref, ...SOURCE_PATHS]);
  execFileSync("tar", ["-xf", archive, "-C", destination]);
  rmSync(archive);
  return destination;
}

function git(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: "string" }, ref: { type: "string" } } });
  if (!values.out) throw new Error("Usage: build-target.mjs --out <dir> [--ref <git ref>]");
  console.log(await buildTarget({ outDir: path.resolve(values.out), ref: values.ref }));
}
