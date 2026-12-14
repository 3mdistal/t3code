// oxlint-disable effecttsgo/node-builtin-import -- Builds real folders and links on disk.
// fork: see FORK.md.
import { afterEach, assert, beforeEach, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { removeWorktreeContents } from "./worktreeContentsWorker.ts";

let root = "";
beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-worktree-contents-"));
});
afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

// Run under Electron 44 on Windows, upstream's `rmSync` leaves `worktree.removing-*` behind here.
it("leaves nothing beside a worktree that held junctions and read-only files", () => {
  const outside = NodePath.join(root, "outside");
  const worktree = NodePath.join(root, "worktree");
  const store = NodePath.join(worktree, "node_modules", ".pnpm", "pkg@1.0.0", "lib");
  NodeFS.mkdirSync(outside);
  NodeFS.writeFileSync(NodePath.join(outside, "keep.txt"), "keep\n");
  NodeFS.mkdirSync(store, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(worktree, ".git"), "gitdir: elsewhere\n");
  NodeFS.writeFileSync(NodePath.join(store, "index.js"), "x\n", { mode: 0o444 });
  for (const [link, target] of [
    ["node_modules/pkg", store],
    ["node_modules/parent", worktree],
    ["outside", outside],
    ["dangling", NodePath.join(root, "gone")],
  ] as const) {
    NodeFS.symlinkSync(target, NodePath.join(worktree, link), "junction");
  }

  removeWorktreeContents(worktree);

  assert.deepEqual(NodeFS.readdirSync(root), ["outside"]);
  assert.equal(NodeFS.readFileSync(NodePath.join(outside, "keep.txt"), "utf8"), "keep\n");
});
