// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Synchronous Node SQLite source reads and path checks share a single short transaction.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export type SourceFailure = "missing" | "unsafe" | "unsupported" | "unreadable";

export class T3SourceError extends Error {
  readonly code: SourceFailure;

  constructor(code: SourceFailure) {
    super(code);
    this.code = code;
  }
}

export interface T3SourceThread {
  readonly id: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly model: unknown;
  readonly group: unknown;
  readonly branch: string | null;
}

export interface T3SourceMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  readonly attachments: unknown;
}

const exists = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function inside(root: string, path: string): boolean {
  const suffix = NodePath.relative(root, path);
  return (
    suffix === "" ||
    (!NodePath.isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + NodePath.sep))
  );
}

function safeChild(root: string, name: string): string {
  const path = NodePath.join(root, name);
  const stat = NodeFS.lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    !inside(root, NodeFS.realpathSync(path))
  ) {
    throw new T3SourceError("unsafe");
  }
  return path;
}

const sourceId = (directory: string) => {
  const idFile = NodePath.join(directory, "environment-id");
  const identity = exists(idFile) ? safeChild(directory, "environment-id") : null;
  if (identity !== null) {
    if (NodeFS.lstatSync(identity).size > 512) throw new T3SourceError("unsupported");
    const id = NodeFS.readFileSync(identity, "utf8").trim();
    if (!/^[a-z0-9_-]{1,256}$/i.test(id)) throw new T3SourceError("unsupported");
    return NodeCrypto.createHash("sha256")
      .update("environment:" + id)
      .digest("hex");
  }
  return NodeCrypto.createHash("sha256")
    .update("directory:" + directory.toLowerCase())
    .digest("hex");
};

const sourceOptions = {
  enableDoubleQuotedStringLiterals: false,
  allowExtension: false,
  timeout: 500,
} as const;

async function openDatabase(directory: string, name: string) {
  const source = safeChild(directory, name);
  const header = Buffer.alloc(100);
  const fd = NodeFS.openSync(source, "r");
  let scratch: string | undefined;
  const closeScratch = () => {
    if (scratch !== undefined) NodeFS.rmSync(scratch, { recursive: true, force: true });
  };
  try {
    const busy = () =>
      ["-wal", "-shm", "-journal"].some((suffix) => exists(source + suffix)) ||
      exists(NodePath.join(directory, "server-runtime.json"));
    const before = NodeFS.fstatSync(fd, { bigint: true });
    if (
      NodeFS.readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.subarray(0, 16).toString("ascii") !== "SQLite format 3\0"
    ) {
      throw new T3SourceError("unsupported");
    }
    if (busy()) throw new T3SourceError("unreadable");
    if (header[18] === 2 || header[19] === 2) {
      // A checkpointed source can be copied without SQLite touching its WAL read marks.
      scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t1-t3-import-"));
      const copy = NodePath.join(scratch, "source.sqlite");
      await NodeFSP.copyFile(source, copy, NodeFS.constants.COPYFILE_EXCL);
      const after = NodeFS.fstatSync(fd, { bigint: true });
      const current = NodeFS.lstatSync(source, { bigint: true });
      const same = (stat: typeof before) =>
        stat.size === before.size &&
        stat.dev === before.dev &&
        stat.ino === before.ino &&
        stat.mtimeNs === before.mtimeNs &&
        stat.ctimeNs === before.ctimeNs;
      const copyFd = NodeFS.openSync(copy, "r+");
      try {
        const copiedHeader = Buffer.alloc(header.length);
        if (
          busy() ||
          !same(after) ||
          !same(current) ||
          current.isSymbolicLink() ||
          NodeFS.fstatSync(copyFd, { bigint: true }).size !== before.size ||
          NodeFS.readSync(copyFd, copiedHeader, 0, copiedHeader.length, 0) !==
            copiedHeader.length ||
          !copiedHeader.equals(header)
        )
          throw new T3SourceError("unreadable");
        NodeFS.writeSync(copyFd, Buffer.from([1, 1]), 0, 2, 18);
      } finally {
        NodeFS.closeSync(copyFd);
      }
      return {
        database: new NodeSqlite.DatabaseSync(copy, { ...sourceOptions, readOnly: true }),
        closeScratch,
      };
    }
    return {
      database: new NodeSqlite.DatabaseSync(source, { ...sourceOptions, readOnly: true }),
      closeScratch,
    };
  } catch (error) {
    closeScratch();
    throw error;
  } finally {
    NodeFS.closeSync(fd);
  }
}

const text = (value: unknown): string => {
  if (typeof value !== "string") throw new T3SourceError("unsupported");
  return value;
};
const timestamp = (value: unknown): string => {
  const decoded = text(value);
  if (!Number.isFinite(Date.parse(decoded))) throw new T3SourceError("unsupported");
  return decoded;
};

export interface T3Source {
  readonly identity: string;
  readonly directory: string;
  readonly page: (after: string, limit: number) => ReadonlyArray<T3SourceThread>;
  readonly thread: (id: string) => T3SourceThread | undefined;
  readonly messages: (threadId: string) => ReadonlyArray<T3SourceMessage>;
  readonly close: () => void;
  readonly validate: () => void;
  readonly locationBound: boolean;
}

export async function openT3Source(
  selectedDirectory: string,
  ownDirectory: string,
): Promise<T3Source> {
  try {
    if (!NodePath.isAbsolute(selectedDirectory) || selectedDirectory.startsWith("\\\\"))
      throw new T3SourceError("unsafe");
    if (!exists(selectedDirectory)) throw new T3SourceError("missing");
    const canonical = NodeFS.realpathSync(selectedDirectory);
    const own = NodeFS.realpathSync(ownDirectory);
    if (
      canonical.toLowerCase() !== NodePath.resolve(selectedDirectory).toLowerCase() ||
      inside(own, canonical) ||
      !NodeFS.lstatSync(canonical).isDirectory()
    ) {
      throw new T3SourceError("unsafe");
    }
    const v2 = exists(NodePath.join(canonical, "statev2.sqlite"));
    const name = v2 ? "statev2.sqlite" : "state.sqlite";
    if (!exists(NodePath.join(canonical, name))) throw new T3SourceError("missing");
    const identity = sourceId(canonical);
    const sourcePath = safeChild(canonical, name);
    const sourceStat = NodeFS.statSync(sourcePath, { bigint: true });
    const validate = () => {
      const current = NodeFS.statSync(safeChild(canonical, name), { bigint: true });
      if (
        NodeFS.realpathSync(canonical) !== canonical ||
        sourceId(canonical) !== identity ||
        current.dev !== sourceStat.dev ||
        current.ino !== sourceStat.ino ||
        current.size !== sourceStat.size ||
        current.mtimeNs !== sourceStat.mtimeNs ||
        current.ctimeNs !== sourceStat.ctimeNs ||
        ["-wal", "-shm", "-journal"].some((suffix) => exists(sourcePath + suffix)) ||
        (!v2 && exists(NodePath.join(canonical, "statev2.sqlite"))) ||
        exists(NodePath.join(canonical, "server-runtime.json"))
      )
        throw new T3SourceError("unreadable");
    };
    const { database, closeScratch } = await openDatabase(canonical, name);
    const close = () => {
      try {
        database.close();
      } finally {
        closeScratch();
      }
    };
    try {
      validate();
      database.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
      const table = v2 ? "orchestration_v2_projection_threads" : "projection_threads";
      const messagesTable = v2
        ? "orchestration_v2_projection_messages"
        : "projection_thread_messages";
      const column = (tableName: string, columnName: string) =>
        database
          .prepare("SELECT name FROM pragma_table_info(?) WHERE name = ?")
          .get(tableName, columnName) !== undefined;
      if (v2) {
        const metadata = database
          .prepare(
            "SELECT schema_version FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'",
          )
          .get();
        if (
          metadata === undefined ||
          (metadata.schema_version !== 1 && metadata.schema_version !== 2)
        ) {
          throw new T3SourceError("unsupported");
        }
      }
      const busy = v2 ? "streaming" : "is_streaming";
      const archive = column(table, "archived_at") ? "t.archived_at" : "NULL";
      const model = v2
        ? "json_extract(t.payload_json, '$.modelSelection')"
        : column(table, "model_selection_json")
          ? "t.model_selection_json"
          : "NULL";
      const group = v2 ? "json_extract(t.payload_json, '$.group')" : "NULL";
      const branch = v2
        ? "json_extract(t.payload_json, '$.branch')"
        : column(table, "branch")
          ? "t.branch"
          : "NULL";
      const lookup = `SELECT t.thread_id, t.project_id, t.title, t.created_at, t.updated_at,
        ${archive} AS archived_at, ${model} AS model, ${group} AS thread_group, ${branch} AS branch, p.title AS project_title, p.workspace_root
        FROM ${table} t LEFT JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
        WHERE t.deleted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM ${messagesTable} m WHERE m.thread_id = t.thread_id AND m.${busy} <> 0
        )`;
      const page = database.prepare(lookup + " AND t.thread_id > ? ORDER BY t.thread_id LIMIT ?");
      const thread = database.prepare(lookup + " AND t.thread_id = ?");
      const toThread = (row: Record<string, unknown>): T3SourceThread => ({
        id: text(row.thread_id),
        projectId: text(row.project_id),
        projectTitle: row.project_title === null ? "T3 history" : text(row.project_title),
        workspaceRoot: row.workspace_root === null ? "" : text(row.workspace_root),
        title: text(row.title),
        createdAt: timestamp(row.created_at),
        updatedAt: timestamp(row.updated_at),
        archivedAt: row.archived_at === null ? null : timestamp(row.archived_at),
        model: decodeOptionalJson(row.model),
        group: decodeOptionalJson(row.thread_group),
        branch: typeof row.branch === "string" ? row.branch : null,
      });
      return {
        close,
        validate,
        locationBound: !exists(NodePath.join(canonical, "environment-id")),
        identity,
        directory: canonical,
        page: (after, limit) => page.all(after, limit).map(toThread),
        thread: (id) => {
          const row = thread.get(id);
          return row === undefined ? undefined : toThread(row);
        },
        messages: (threadId) => {
          const legacyAttachment =
            !v2 && column(messagesTable, "attachments_json") ? "attachments_json" : "NULL";
          const fields = v2
            ? "json_extract(m.payload_json, '$.text') AS text, json_extract(m.payload_json, '$.attachments') AS attachments"
            : `m.text, ${legacyAttachment} AS attachments`;
          const order = v2
            ? `COALESCE((SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items it
                WHERE it.thread_id = m.thread_id AND it.type IN ('user_message', 'assistant_message')
                AND json_extract(it.payload_json, '$.messageId') = m.message_id), 2147483647),`
            : "";
          return database
            .prepare(`SELECT role, created_at, ${fields} FROM ${messagesTable} m
            WHERE thread_id = ? AND role IN ('user', 'assistant')
            ORDER BY ${order} created_at, rowid`)
            .all(threadId)
            .map((row) => ({
              role: row.role === "user" ? "user" : "assistant",
              text: text(row.text),
              createdAt: timestamp(row.created_at),
              attachments: row.attachments === null ? [] : JSON.parse(text(row.attachments)),
            }));
        },
      };
    } catch (error) {
      close();
      throw error;
    }
  } catch (error) {
    if (error instanceof T3SourceError) throw error;
    throw new T3SourceError("unreadable");
  }
}

export async function withT3Source<A>(
  selectedDirectory: string,
  ownDirectory: string,
  use: (source: T3Source) => A,
): Promise<A> {
  const source = await openT3Source(selectedDirectory, ownDirectory);
  try {
    return use(source);
  } finally {
    source.close();
  }
}

function decodeOptionalJson(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
