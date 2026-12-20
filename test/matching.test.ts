import assert from "node:assert/strict";
import { test } from "node:test";
import {
  installationMatchesSearch,
  matchInstallationsToLoaded,
} from "../src/matching";

test("matches a repository installation by its extracted runtime name", () => {
  assert.deepEqual(
    matchInstallationsToLoaded(
      [{ name: "OpenRCT2-Map-Size-Calculator", runtime_names: ["Map size calculator"], runtime_names_resolved: true }],
      [{ name: "Map size calculator" }],
    ),
    [0],
  );
});

test("does not claim ambiguous duplicate exact runtime names", () => {
  assert.deepEqual(
    matchInstallationsToLoaded(
      [{ name: "Plugin", runtime_names: ["Plugin"], runtime_names_resolved: true }],
      [{ name: "Plugin" }, { name: "Plugin" }],
    ),
    [-1],
  );
});

test("does not assign a loaded plugin shared by multiple installations", () => {
  assert.deepEqual(
    matchInstallationsToLoaded(
      [
        { name: "Same", runtime_names: ["Same"], runtime_names_resolved: true },
        { name: "Same", runtime_names: ["Same"], runtime_names_resolved: true },
      ],
      [{ name: "Same" }],
    ),
    [-1, -1],
  );
});

test("uses a unique fuzzy match only for unresolved runtime metadata", () => {
  const loaded = [{ name: "Park Map Sizea" }, { name: "Other Tool" }];
  assert.deepEqual(
    matchInstallationsToLoaded([{ name: "Park Map Size", runtime_names_resolved: false }], loaded),
    [0],
  );
  assert.deepEqual(
    matchInstallationsToLoaded([{ name: "Park Map Size", runtime_names_resolved: true }], loaded),
    [-1],
  );
});

test("rejects equally plausible fuzzy matches", () => {
  assert.deepEqual(
    matchInstallationsToLoaded(
      [{ name: "Park Map Size", runtime_names_resolved: false }],
      [{ name: "Park Map Sizea" }, { name: "Park Map Sizeb" }],
    ),
    [-1],
  );
});

test("searches runtime names so renamed installations remain discoverable", () => {
  assert.equal(installationMatchesSearch({
    name: "Repository project title",
    plugin_id: "project-id",
    author: "Example",
    runtime_names: ["Different in-game title"],
  }, "different in-game"), true);
});
