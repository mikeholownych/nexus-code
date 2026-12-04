import assert from "node:assert/strict";
import { test } from "node:test";
import { resourceConfigProblem, resourceStorageLayoutProblem } from "./resources.mjs";

const MiB = 1024 * 1024;
const split = {
  storageBytes: 72 * MiB,
  workspaceBytes: 64 * MiB,
  homeBytes: 8 * MiB,
  workspaceRoot: "/srv/nexus-qual/t4-ws",
  homeRoot: "/srv/nexus-qual/t4-home",
};

test("split qualification storage keeps the task workspace full-disk cap separate from durable HOME", () => {
  assert.equal(resourceStorageLayoutProblem(split), null);
});

test("split qualification storage rejects quotas that do not add up to the total cap", () => {
  assert.match(resourceStorageLayoutProblem({ ...split, homeBytes: 7 * MiB }), /workspaceBytes \+ homeBytes must equal storageBytes/);
});

test("split qualification storage rejects overlapping workspace and HOME roots", () => {
  assert.match(resourceStorageLayoutProblem({ ...split, homeRoot: `${split.workspaceRoot}/home` }), /must be separate non-overlapping roots/);
});

test("split qualification storage rejects incomplete split declarations", () => {
  const { homeBytes: _homeBytes, ...incomplete } = split;
  assert.match(resourceStorageLayoutProblem(incomplete), /must be configured together/);
});

test("resource preflight rejects an invalid split before consulting host mount state", () => {
  assert.match(resourceConfigProblem({
    cpuPercent: 800,
    memoryBytes: 16 * 1024 * MiB,
    tasks: 4096,
    ...split,
    homeBytes: 7 * MiB,
  }), /workspaceBytes \+ homeBytes must equal storageBytes/);
});

