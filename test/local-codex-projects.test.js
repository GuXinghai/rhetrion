import { writeSourceFixture as writeFile, sourceFixtureFile } from './helpers/windows-source-fixture.js';
import { DatabaseSync } from "node:sqlite";
import { createProtectedFixtureTempDirectory } from './helpers/windows-owner-only-fixture.js';
import assert from "node:assert/strict";
import test from "node:test";
import { link, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWindowsSourceReadBinding } from "../src/platform/windows-filesystem.js";
import { readCodexLocalProjectMemberships } from "../src/platform/local-codex-projects.js";

const PROJECT_THREAD = "11111111-1111-4111-8111-111111111111";
const PROJECTLESS_THREAD = "22222222-2222-4222-8222-222222222222";
const CONFLICT_THREAD = "33333333-3333-4333-8333-333333333333";
const DANGLING_THREAD = "44444444-4444-4444-8444-444444444444";
const REMOTE_THREAD = "55555555-5555-4555-8555-555555555555";
const PRIVATE_CANARY = "GLOBAL_STATE_UNKNOWN_FIELD_MUST_NOT_LEAK";

async function fixture(t, document) {
  const codexHome = await createProtectedFixtureTempDirectory(join(tmpdir(), "local-codex-projects-"));
  t.after(() => rm(codexHome, { recursive: true, force: true }));
  const file = join(codexHome, ".codex-global-state.json");
  await writeFile(file, JSON.stringify(document), { mode: 0o600 });
  return { codexHome, file };
}

function baseDocument() {
  return {
    "local-projects": {
      "local-example": {
        id: "local-example",
        name: "Example project",
        rootPaths: ["C:\\synthetic\\non-git-project", "relative\\path", "C:\\bad\u0000path"],
        createdAt: 1,
        updatedAt: 2,
        privateUnknownField: PRIVATE_CANARY,
      },
    },
    "thread-project-assignments": {
      [PROJECT_THREAD]: { projectKind: "local", projectId: "local-example", ignored: PRIVATE_CANARY },
      [DANGLING_THREAD]: { projectKind: "local", projectId: "missing-project" },
      [REMOTE_THREAD]: { projectKind: "remote", projectId: "remote-project" },
    },
    "projectless-thread-ids": [PROJECTLESS_THREAD],
    ignoredGlobalField: PRIVATE_CANARY,
  };
}

test("SQLite global membership overrides stale JSON, isolates hosts and never merges scopes", async t => {
  let db;
  t.after(() => db?.close());
  const { codexHome } = await fixture(t, baseDocument());
  const path = sourceFixtureFile(join(codexHome, ".codex-global-state.sqlite"));
  db = new DatabaseSync(path);
  db.exec("PRAGMA user_version=1; CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key)) WITHOUT ROWID");
  const put = db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?,?)");
  const data = baseDocument();
  data["thread-project-assignments"] = {
    [REMOTE_THREAD]: { projectId: "local-example", projectKind: "local" },
    [PROJECTLESS_THREAD]: { projectId: "local-example", projectKind: "local" },
  };
  data["thread-project-membership-host-ids"] = { [REMOTE_THREAD]: "remote", [PROJECTLESS_THREAD]: "local" };
  data["projectless-thread-ids"] = [CONFLICT_THREAD];
  for (const [key, value] of Object.entries(data)) put.run("global", key, JSON.stringify(value));
  put.run("atom", "thread-project-assignments", JSON.stringify(baseDocument()["thread-project-assignments"]));
  put.run("global", "unrelated", "invalid");
  const before = await readFile(path);
  const actual = await readCodexLocalProjectMemberships(codexHome);
  assert.equal(actual.status, "available");
  assert.equal(actual.threads.has(PROJECT_THREAD), false);
  assert.equal(actual.threads.get(REMOTE_THREAD).kind, "unknown");
  assert.equal(actual.threads.get(PROJECTLESS_THREAD).kind, "project");
  assert.equal(actual.threads.get(CONFLICT_THREAD).kind, "non_project");
  assert.deepEqual(await readFile(path), before);
  for (const bad of ['{"a":1,"a":2}', 'null', '{', ' '.repeat(8 * 1024 * 1024 + 1)]) {
    put.run("global", "thread-project-assignments", bad);
    assert.equal((await readCodexLocalProjectMemberships(codexHome)).status, "unavailable");
  }
  put.run("global", "thread-project-assignments", "{}");
  db.exec("PRAGMA user_version=2");
  assert.equal((await readCodexLocalProjectMemberships(codexHome)).status, "unavailable");
});

test("a damaged SQLite file or lone sidecar blocks fallback to older JSON", async t => {
  for (const suffix of ["", "-wal"]) {
    const { codexHome } = await fixture(t, baseDocument());
    await writeFile(join(codexHome, ".codex-global-state.sqlite" + suffix), "invalid");
    assert.equal((await readCodexLocalProjectMemberships(codexHome)).status, "unavailable");
  }
});

test("global membership observes committed WAL rows only and refuses a multiply linked database", async t => {
  const { codexHome } = await fixture(t, baseDocument());
  const path = sourceFixtureFile(join(codexHome, ".codex-global-state.sqlite"));
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=1; CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key)) WITHOUT ROWID");
    db.prepare("INSERT INTO settings VALUES('global','projectless-thread-ids',?)").run(JSON.stringify([PROJECT_THREAD]));
    db.exec("BEGIN; UPDATE settings SET value='[]'");
    const result = await readCodexLocalProjectMemberships(codexHome);
    assert.equal(result.threads.get(PROJECT_THREAD)?.kind, "non_project");
    db.exec("ROLLBACK");
  } finally { db.close(); }
  await link(path, join(codexHome, "linked.sqlite"));
  assert.equal((await readCodexLocalProjectMemberships(codexHome)).status, "unavailable");
});

test("reads explicit local project and projectless membership without leaking other global state", async t => {
  const { codexHome, file } = await fixture(t, baseDocument());
  const before = await readFile(file);
  const result = await readCodexLocalProjectMemberships(codexHome);
  assert.equal(result.status, "available");
  assert.deepEqual([...result.projects], [["local-example", {
    name: "Example project",
    rootPaths: ["C:\\synthetic\\non-git-project"],
  }]]);
  assert.deepEqual(result.threads.get(PROJECT_THREAD), { kind: "project", projectId: "local-example" });
  assert.deepEqual(result.threads.get(PROJECTLESS_THREAD), { kind: "non_project" });
  assert.deepEqual(result.threads.get(DANGLING_THREAD), { kind: "unknown" });
  assert.deepEqual(result.threads.get(REMOTE_THREAD), { kind: "unknown" });
  assert.doesNotMatch(JSON.stringify({
    projects: [...result.projects], threads: [...result.threads],
  }), new RegExp(PRIVATE_CANARY, "u"));
  assert.equal(JSON.stringify([...result.projects]), JSON.stringify([["local-example", {
    name: "Example project", rootPaths: ["C:\\synthetic\\non-git-project"],
  }]]));
  assert.deepEqual(await readFile(file), before);
});

test("conflicting normalized thread assignments and projectless markers remain unknown", async t => {
  const upper = CONFLICT_THREAD.toUpperCase();
  const document = baseDocument();
  document["thread-project-assignments"][CONFLICT_THREAD] = {
    projectKind: "local", projectId: "local-example",
  };
  document["thread-project-assignments"][upper] = {
    projectKind: "remote", projectId: "remote-project",
  };
  document["projectless-thread-ids"].push(CONFLICT_THREAD);
  const { codexHome } = await fixture(t, document);
  const result = await readCodexLocalProjectMemberships(codexHome);
  assert.equal(result.status, "available");
  assert.deepEqual(result.threads.get(CONFLICT_THREAD), { kind: "unknown" });
});

test("project key and embedded id must match before an assignment is accepted", async t => {
  const document = baseDocument();
  document["local-projects"]["local-example"].id = "different-project";
  const { codexHome } = await fixture(t, document);
  const result = await readCodexLocalProjectMemberships(codexHome);
  assert.equal(result.status, "available");
  assert.equal(result.projects.size, 0);
  assert.deepEqual(result.threads.get(PROJECT_THREAD), { kind: "unknown" });
});

test("malformed, oversized, or identity-changing input fails closed", async t => {
  const invalidDocuments = [
    { ...baseDocument(), "local-projects": Array.from({ length: 10_001 }, (_, index) => ({
      id: `local-${index}`, name: "Project", rootPaths: [],
    })) },
    { ...baseDocument(), "thread-project-assignments": Object.fromEntries(
      Array.from({ length: 25_001 }, (_, index) => [
        `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
        { projectKind: "remote", projectId: "remote" },
      ]),
    ) },
    { ...baseDocument(), "projectless-thread-ids": Array.from({ length: 25_001 }, (_, index) =>
      `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`) },
    { ...baseDocument(), "local-projects": { "local-example": {
      id: "local-example", name: "Example", rootPaths: Array(33).fill("C:\\synthetic\\root"),
    } } },
  ];
  for (const document of invalidDocuments) {
    const { codexHome } = await fixture(t, document);
    const result = await readCodexLocalProjectMemberships(codexHome);
    assert.equal(result.status, "unavailable");
    assert.equal(result.projects.size, 0);
    assert.equal(result.threads.size, 0);
  }

  const oversized = await fixture(t, {});
  await writeFile(oversized.file, `{"padding":"${"x".repeat(8 * 1024 * 1024)}"}`);
  const oversizedResult = await readCodexLocalProjectMemberships(oversized.codexHome);
  assert.equal(oversizedResult.status, "unavailable");
  assert.equal(oversizedResult.projects.size, 0);
  assert.equal(oversizedResult.threads.size, 0);

  const duplicate = await fixture(t, {});
  await writeFile(duplicate.file, "{\"local-projects\":{},\"local-projects\":{}}");
  const duplicateResult = await readCodexLocalProjectMemberships(duplicate.codexHome);
  assert.equal(duplicateResult.status, "unavailable");
  assert.equal(duplicateResult.projects.size, 0);
  assert.equal(duplicateResult.threads.size, 0);

  const cancelled = new AbortController();
  cancelled.abort(new Error("synthetic cancellation"));
  await assert.rejects(
    readCodexLocalProjectMemberships(oversized.codexHome, { signal: cancelled.signal }),
    /synthetic cancellation/u,
  );
});

for (const [label, field, value] of [
  ["replacement identity", "ino", "00000000000000000000000000000099"],
  ["file growth", "size", 1],
]) {
  test(`refuses ${label} detected between open and publication`, async t => {
    const { codexHome } = await fixture(t, baseDocument());
    const native = loadWindowsSourceReadBinding();
    const original = native.statSourceFile;
    let stats = 0;
    const mock = t.mock.method(native, "statSourceFile", function (lease) {
      const current = original.call(this, lease);
      stats += 1;
      if (stats !== 2) return current;
      return { ...current, [field]: field === "size" ? current.size + value : value };
    });
    try {
      const result = await readCodexLocalProjectMemberships(codexHome, {
        loadWindowsBinding: () => native,
      });
      assert.equal(result.status, "unavailable");
      assert.equal(result.projects.size, 0);
      assert.equal(result.threads.size, 0);
      assert.ok(mock.mock.callCount() >= 2);
    } finally { mock.mock.restore(); }
  });
}
