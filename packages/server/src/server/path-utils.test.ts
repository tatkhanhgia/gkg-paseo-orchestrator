import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path, { resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { expandUserPath, isSameOrDescendantPath, resolvePathFromBase } from "./path-utils.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("isSameOrDescendantPath", () => {
  test("matches an existing workspace through a filesystem alias", () => {
    const root = mkdtempSync(path.join(tmpdir(), "paseo-path-alias-"));
    temporaryDirectories.push(root);
    const workspace = path.join(root, "workspace");
    const child = path.join(workspace, "packages", "server");
    const alias = path.join(root, "workspace-alias");
    mkdirSync(child, { recursive: true });
    symlinkSync(workspace, alias, process.platform === "win32" ? "junction" : "dir");

    expect(isSameOrDescendantPath(alias, workspace)).toBe(true);
    expect(isSameOrDescendantPath(alias, child)).toBe(true);
    expect(isSameOrDescendantPath(workspace, path.join(alias, "packages", "server"))).toBe(true);
  });

  test("keeps unrelated and lexical-prefix paths outside the workspace", () => {
    expect(isSameOrDescendantPath("/repo/work", "/repo/worktree")).toBe(false);
    expect(isSameOrDescendantPath("C:\\Repo\\Work", "c:\\repo\\work\\src")).toBe(true);
  });
});

test("expandUserPath and resolvePathFromBase expand ~/ everywhere and ~\\ only on win32", () => {
  expect(expandUserPath("~/dev/paseo")).toBe(resolve(homedir(), "dev/paseo"));
  expect(expandUserPath("~\\dev\\paseo", { platform: "win32" })).toBe(
    resolve(homedir(), "dev/paseo"),
  );

  const workspaceRoot = resolve("/tmp/posix-workspace");
  expect(resolvePathFromBase(workspaceRoot, "~\\notes.txt", { platform: "linux" })).toBe(
    resolve(workspaceRoot, "~\\notes.txt"),
  );
  expect(resolvePathFromBase(workspaceRoot, "\\notes.txt", { platform: "linux" })).toBe(
    resolve(workspaceRoot, "\\notes.txt"),
  );
  expect(resolvePathFromBase(workspaceRoot, "~\\notes.txt", { platform: "win32" })).toBe(
    resolve(homedir(), "notes.txt"),
  );
});

test("isSameOrDescendantPath uses explicit or host platform separator and casing rules", () => {
  expect(
    isSameOrDescendantPath("/projects/repo", "/projects/repo\\archive", { platform: "linux" }),
  ).toBe(false);
  expect(
    isSameOrDescendantPath("/home/Alice/repo", "/home/alice/repo", { platform: "linux" }),
  ).toBe(false);
  expect(isSameOrDescendantPath("C:\\Dev", "c:\\dev\\repo", { platform: "win32" })).toBe(true);
  expect(
    isSameOrDescendantPath("//Server/Share", "\\\\server\\share\\repo", { platform: "win32" }),
  ).toBe(true);
});
