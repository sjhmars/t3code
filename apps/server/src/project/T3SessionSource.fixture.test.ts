import * as NodeAssert from "node:assert/strict";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspect the WAL and shared-memory files synchronously while the fixture holds its SQLite connection.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The native SQLite fixture opens host paths directly, including Windows temporary directories.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { test } from "vite-plus/test";
import { T3SourceError, withT3Source } from "./T3SessionSource.ts";

const date = "2026-12-25T00:00:00.000Z";

test("reads a V1 fixture in source order and excludes deleted or streaming threads", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t1-source-"));
  try {
    const own = NodePath.join(root, "T1");
    const source = NodePath.join(root, "中文");
    NodeFS.mkdirSync(own);
    NodeFS.mkdirSync(source);
    const path = NodePath.join(source, "state.sqlite");
    NodeFS.writeFileSync(NodePath.join(source, "environment-id"), "fixture-source-id");
    const db = new NodeSqlite.DatabaseSync(path);
    db.exec(`
      CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT);
      CREATE TABLE projection_threads (thread_id TEXT, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT);
      CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, is_streaming INTEGER, created_at TEXT, attachments_json TEXT);
      INSERT INTO projection_projects VALUES ('p', 'fixture', 'H:/fixture', NULL);
      INSERT INTO projection_threads VALUES
        ('one', 'p', 'same title', '${date}', '${date}', '${date}', NULL),
        ('two', 'p', 'same title', '${date}', '${date}', NULL, NULL),
        ('deleted', 'p', 'deleted', '${date}', '${date}', NULL, '${date}'),
        ('running', 'p', 'running', '${date}', '${date}', NULL, NULL);
      INSERT INTO projection_thread_messages VALUES
        ('b', 'one', 'user', '', 0, '${date}', '[{"id":"fake-picture"}]'),
        ('a', 'one', 'assistant', 'history', 0, '${date}', '[]'),
        ('stream', 'running', 'assistant', 'draft', 1, '${date}', NULL);
    `);
    db.close();
    const before = NodeFS.readFileSync(path);
    const identity = await withT3Source(source, own, (reader) => {
      NodeAssert.deepEqual(
        reader.page("", 1).map((thread) => thread.id),
        ["one"],
      );
      NodeAssert.deepEqual(
        reader.page("one", 50).map((thread) => thread.id),
        ["two"],
      );
      NodeAssert.equal(reader.thread("one")?.archivedAt, date);
      NodeAssert.deepEqual(
        reader.messages("one").map((message) => message.text),
        ["", "history"],
      );
      NodeAssert.deepEqual(reader.messages("one")[0]?.attachments, [{ id: "fake-picture" }]);
      return reader.identity;
    });
    NodeAssert.deepEqual(NodeFS.readFileSync(path), before);
    const moved = NodePath.join(root, "backup");
    NodeFS.renameSync(source, moved);
    NodeAssert.equal(await withT3Source(moved, own, (reader) => reader.identity), identity);
    await NodeAssert.rejects(
      () => withT3Source(own, own, () => null),
      (error) => error instanceof T3SourceError && error.code === "unsafe",
    );
    NodeFS.writeFileSync(NodePath.join(moved, "statev2.sqlite"), "invalid file");
    await NodeAssert.rejects(
      () => withT3Source(moved, own, () => null),
      (error) => error instanceof T3SourceError && error.code === "unsupported",
    );
  } finally {
    NodeFS.rmSync(root, { force: true, recursive: true });
  }
});

test("refuses an active WAL without writing and reads V2 ordinal history after checkpoint", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t1-source-wal-"));
  const own = NodePath.join(root, "T1");
  const source = NodePath.join(root, "T3");
  NodeFS.mkdirSync(own);
  NodeFS.mkdirSync(source);
  const path = NodePath.join(source, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    NodeFS.writeFileSync(NodePath.join(source, "state.sqlite"), "not a database");
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT, schema_version INTEGER);
      INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections', 2);
      CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_threads
        (thread_id TEXT, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_messages
        (message_id TEXT, thread_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items
        (thread_id TEXT, ordinal INTEGER, type TEXT, payload_json TEXT);
      INSERT INTO projection_projects VALUES ('p', 'fixture', 'H:/fixture', NULL);
      INSERT INTO orchestration_v2_projection_threads VALUES ('one', 'p', 'WAL thread', '${date}', '${date}', NULL, NULL, '{"modelSelection":{"instanceId":"t3-fixture","model":"fixture-model"},"group":{"id":"shared","name":"Grouped"}}');
      INSERT INTO orchestration_v2_projection_messages VALUES
        ('assistant', 'one', 'assistant', 0, '${date}', '{"text":"second","attachments":[]}'),
        ('user', 'one', 'user', 0, '${date}', '{"text":"first","attachments":[]}');
      INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('one', 1, 'user_message', '{"messageId":"user"}'),
        ('one', 2, 'assistant_message', '{"messageId":"assistant"}');
    `);
    const targetFiles = [path, path + "-wal", path + "-shm"];
    const before = targetFiles.map((file) => NodeFS.readFileSync(file));
    await NodeAssert.rejects(
      () => withT3Source(source, own, () => null),
      (error) => error instanceof T3SourceError && error.code === "unreadable",
    );
    targetFiles.forEach((file, index) =>
      NodeAssert.deepEqual(NodeFS.readFileSync(file), before[index], file),
    );
    db.exec(
      "CREATE TABLE batch_size_fixture (value BLOB); INSERT INTO batch_size_fixture VALUES (zeroblob(258 * 1024 * 1024)); PRAGMA wal_checkpoint(TRUNCATE)",
    );
    db.close();
    const stopped = NodeFS.statSync(path);
    NodeAssert.ok(stopped.size > 256 * 1024 * 1024);
    const snapshots = () =>
      NodeFS.readdirSync(NodeOS.tmpdir()).filter((name) => name.startsWith("t1-t3-import-"));
    const previousSnapshots = snapshots();
    NodeAssert.deepEqual(
      await withT3Source(source, own, (reader) => {
        NodeAssert.equal(snapshots().length, previousSnapshots.length + 1);
        NodeAssert.equal(reader.page("", 10)[0]?.id, "one");
        NodeAssert.deepEqual(reader.thread("one")?.group, { id: "shared", name: "Grouped" });
        NodeAssert.deepEqual(reader.thread("one")?.model, {
          instanceId: "t3-fixture",
          model: "fixture-model",
        });
        NodeAssert.equal(snapshots().length, previousSnapshots.length + 1);
        return reader.messages("one").map(({ text }) => text);
      }),
      ["first", "second"],
    );
    NodeAssert.deepEqual(snapshots(), previousSnapshots);
    NodeAssert.equal(NodeFS.statSync(path).mtimeMs, stopped.mtimeMs);
    NodeAssert.equal(NodeFS.statSync(path).size, stopped.size);
  } finally {
    if (db.isOpen) db.close();
    NodeFS.rmSync(root, { force: true, recursive: true });
  }
});
