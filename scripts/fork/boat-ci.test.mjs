import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { resolveTarget, verify } from "./boat-ci.mjs";

const parent = "a".repeat(40);
const head = "b".repeat(40);
const commit = "c".repeat(40);
const start = { parent, head, commit };

NodeTest.test("pins the PR merge and both parents, with no fallback to a head-only run", () => {
  const refs = `${parent}\trefs/heads/fork/main\n${head}\trefs/pull/42/head`;
  NodeAssert.throws(() => resolveTarget("42", () => refs), /Missing refs\/pull\/42\/merge/);
  NodeAssert.throws(() => resolveTarget("42x", () => refs), /Usage/);
  NodeAssert.deepEqual(
    resolveTarget("42", () => refs + `\n${commit}\trefs/pull/42/merge`),
    start,
  );
  NodeAssert.equal(resolveTarget("--main", () => refs).commit, parent);
});

NodeTest.test("every ref, job and measurement is required", () => {
  const jobs =
    "build lint packages rust smoke web1 web2 server1 server2 server3 server4 server5 server6 server7 server8";
  const results = new Map(jobs.split(" ").map((job) => [job, [`PASS ${job} ${commit}`]]));
  for (const key of Object.keys(start)) {
    NodeAssert.throws(() => verify(start, { ...start, [key]: "other" }, results), /changed/);
  }
  NodeAssert.throws(() => verify(start, start, results), /thread-transfer-result/);
  results.get("server2").push("thread-transfer-result");
  NodeAssert.throws(() => verify(start, start, results), /wire-transfer-benchmark/);
  results.get("server6").push("wire-transfer-benchmark");
  verify(start, start, results);
  results.set("web2", [`PASS web2 ${head}`]);
  results.delete("server4");
  NodeAssert.throws(() => verify(start, start, results), /web2, server4/);
});
