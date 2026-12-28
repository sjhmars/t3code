// oxlint-disable effecttsgo/node-builtin-import -- Import uses native no-overwrite file copies and free-space checks.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachment,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts/chatAttachment";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ThreadGroup, type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { T1DesktopResult } from "@t3tools/contracts/t1Desktop";
import * as DateTime from "effect/DateTime";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";
import { ProjectService } from "./ProjectService.ts";
import {
  openT3Source,
  T3SourceError,
  type T3Source,
  type T3SourceThread,
} from "./T3SessionSource.ts";

import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";

const decodeModel = Schema.decodeUnknownOption(ModelSelection);
const decodeGroup = Schema.decodeUnknownOption(ThreadGroup);
const decodeAttachment = Schema.decodeUnknownOption(ChatAttachment);
const digest = (...values: string[]) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(values)).digest("hex");
const makeThreadId = (source: string, id: string) =>
  ThreadId.make("t3-import-" + digest(source, id).slice(0, 32));
const inside = (parent: string, child: string) => {
  const path = NodePath.relative(parent, child);
  return (
    path === "" ||
    (!NodePath.isAbsolute(path) && path !== ".." && !path.startsWith(".." + NodePath.sep))
  );
};

interface Preview {
  readonly source: T3Source;
  readonly identity: string;
  readonly directory: string;
  readonly mappings: Map<string, string>;
  readonly timer: ReturnType<typeof setTimeout>;
  cursor: string;
  ids: ReadonlySet<string>;
  pageProjects: ReadonlySet<string>;
}

export const makeT3Import = Effect.gen(function* () {
  const previews = new Map<string, Preview>();
  const discard = (token: string) => {
    const entry = previews.get(token);
    if (!entry) return;
    previews.delete(token);
    clearTimeout(entry.timer);
    entry.source.close();
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const token of previews.keys()) discard(token);
    }),
  );

  const ledger = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const exists =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 't1_t3_import_receipts'`;
    return {
      sql,
      imported: (identity: string) =>
        exists.length === 0
          ? Effect.succeed(new Set<string>())
          : sql<{ readonly source_thread_id: string }>`
          SELECT source_thread_id FROM t1_t3_import_receipts WHERE source_environment = ${identity}
        `.pipe(Effect.map((rows) => new Set(rows.map((row) => row.source_thread_id)))),
    };
  });

  const read = <A>(fn: () => A) =>
    Effect.try({
      try: fn,
      catch: (error) => (error instanceof T3SourceError ? error : new T3SourceError("unreadable")),
    });
  const disabled = Config.String("T1_DISABLE_T3_IMPORT").pipe(Config.withDefault("0"));
  const safeWorkspace = async (directory: string, source: string, target: string) => {
    if (!NodePath.isAbsolute(directory) || directory.startsWith("\\\\")) return null;
    try {
      const root = await NodeFSP.realpath(directory);
      const stats = await NodeFSP.lstat(root);
      return stats.isDirectory() && !inside(NodePath.dirname(source), root) && !inside(target, root)
        ? root
        : null;
    } catch {
      return null;
    }
  };

  const readPage = Effect.fnUntraced(function* (token: string, choice: Preview) {
    const config = yield* ServerConfig;
    const state = yield* ledger;
    const imported = yield* state.imported(choice.identity);
    const result = yield* read(() => {
      choice.source.validate();
      const threads: T3SourceThread[] = [];
      let cursor = choice.cursor;
      while (threads.length <= 2_000) {
        const page = choice.source.page(cursor, 200);
        const last = page.at(-1);
        if (!last) break;
        cursor = last.id;
        threads.push(...page.filter((thread) => !imported.has(thread.id)));
      }
      return { threads: threads.slice(0, 2_000), hasMore: threads.length > 2_000 };
    });
    if (result.threads.length === 0) {
      yield* read(() => discard(token));
      return { kind: "empty" } as const;
    }
    const { threads, hasMore } = result;
    choice.cursor = threads.at(-1)?.id ?? choice.cursor;
    choice.ids = new Set(threads.map(({ id }) => id));
    choice.pageProjects = new Set(threads.map(({ projectId }) => projectId));
    const locations = new Map<string, { root: string; available: boolean }>();
    for (const { projectId, workspaceRoot } of threads) {
      if (locations.has(projectId)) continue;
      const resolved =
        choice.mappings.get(projectId) ??
        (yield* Effect.promise(() =>
          safeWorkspace(workspaceRoot, choice.directory, config.baseDir),
        ));
      locations.set(projectId, { root: resolved ?? workspaceRoot, available: resolved !== null });
    }
    return {
      kind: "preview",
      token,
      hasMore,
      locationBound: choice.source.locationBound,
      threads: threads.map(({ id, title, projectTitle, projectId, archivedAt }) => {
        const location = locations.get(projectId);
        return {
          id,
          title,
          projectTitle,
          projectId,
          archived: archivedAt !== null,
          workspaceRoot: location?.root ?? "",
          workspaceAvailable: location?.available ?? false,
        };
      }),
    } satisfies T1DesktopResult;
  });

  const closePreview = (token: string) =>
    read(() => discard(token)).pipe(Effect.as({ kind: "empty" } as const));

  const preview = Effect.fnUntraced(function* (selected: string | undefined) {
    if ((yield* disabled) === "1") return { kind: "unavailable" } as const;
    const config = yield* ServerConfig;
    const directory = selected ?? NodePath.join(NodeOS.homedir(), ".t3", "userdata");
    const source = yield* Effect.tryPromise({
      try: () => openT3Source(directory, config.baseDir),
      catch: (error) => (error instanceof T3SourceError ? error : new T3SourceError("unreadable")),
    }).pipe(Effect.uninterruptible);
    const token = NodeCrypto.randomBytes(32).toString("hex");
    if (previews.size >= 4) {
      const oldest = previews.keys().next().value;
      if (oldest !== undefined) yield* closePreview(oldest);
    }
    // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Bounds the lifetime of a private snapshot after a window disappears.
    const timer = setTimeout(() => {
      try {
        discard(token);
      } catch {
        /* No source is changed on cleanup failure. */
      }
    }, 900_000).unref();
    const entry: Preview = {
      source,
      identity: source.identity,
      directory: source.directory,
      timer,
      mappings: new Map(),
      cursor: "",
      ids: new Set(),
      pageProjects: new Set(),
    };
    previews.set(token, entry);
    return yield* readPage(token, entry).pipe(
      Effect.onError(() => closePreview(token).pipe(Effect.ignore)),
    );
  }, Effect.uninterruptible);

  const next = (token: string) => {
    const choice = previews.get(token);
    return choice
      ? readPage(token, choice).pipe(Effect.onError(() => closePreview(token).pipe(Effect.ignore)))
      : Effect.succeed({ kind: "expired" } as const);
  };

  const mapWorkspace = Effect.fnUntraced(function* (
    token: string,
    projectId: string,
    directory: string,
  ) {
    const choice = previews.get(token);
    if (!choice?.pageProjects.has(projectId)) return { kind: "expired" } as const;
    const config = yield* ServerConfig;
    const workspace = yield* Effect.promise(() =>
      safeWorkspace(directory, choice.directory, config.baseDir),
    );
    if (workspace === null) return { kind: "unsafe" } as const;
    choice.mappings.set(projectId, workspace);
    return { kind: "workspaceMapped", projectId, workspaceRoot: workspace } as const;
  });

  const commit = Effect.fnUntraced(function* (
    token: string,
    ids: ReadonlyArray<string>,
    keepPreview = false,
  ) {
    if ((yield* disabled) === "1") return { kind: "unavailable" } as const;
    const choice = previews.get(token);
    if (!choice || ids.some((id) => !choice.ids.has(id))) return { kind: "expired" } as const;
    yield* read(() => choice.source.validate()).pipe(
      Effect.onError(() => closePreview(token).pipe(Effect.ignore)),
    );
    const config = yield* ServerConfig;
    const sink = yield* EventSinkV2;
    const projects = yield* ProjectService;
    const instanceRegistry = yield* ProviderInstanceRegistry;
    const configured = yield* Effect.forEach(
      (yield* instanceRegistry.listInstances).filter((instance) => instance.enabled),
      (instance) =>
        Effect.map(instance.snapshot.getSnapshot, (snapshot) => ({
          instanceId: instance.instanceId,
          snapshot,
        })),
    );
    const available = configured.filter(({ snapshot }) => snapshot.installed);
    const state = yield* ledger;
    const previouslyImported = yield* state.imported(choice.identity);
    let imported = 0;
    let failed = 0;
    let missingAttachments = 0;
    for (const id of new Set(ids)) {
      if (previouslyImported.has(id)) continue;
      const result = yield* Effect.gen(function* () {
        const source = yield* read(() =>
          (() => {
            const shell = choice.source.thread(id);
            return shell === undefined
              ? undefined
              : { shell, messages: choice.source.messages(id) };
          })(),
        );
        if (!source) return null;

        const files: string[] = [];
        const threadId = makeThreadId(choice.identity, id);
        const history = yield* Effect.tryPromise({
          try: async () => {
            let missing = 0;
            const events = [];
            const sourceRoot = NodePath.join(choice.directory, "attachments");
            const free = await NodeFSP.statfs(config.attachmentsDir);
            let budget = Math.max(0, free.bavail * free.bsize - 16 * 1024 * 1024);
            for (const [index, message] of source.messages.entries()) {
              const attachments: ChatAttachment[] = [];
              const rawList = Array.isArray(message.attachments) ? message.attachments : [];
              for (const raw of rawList) {
                const decoded = decodeAttachment(raw);
                if (
                  Option.isNone(decoded) ||
                  (decoded.value.type !== "file" && decoded.value.type !== "image") ||
                  (decoded.value.type === "image" &&
                    !isProviderSendTurnSupportedImageMimeType(decoded.value.mimeType))
                ) {
                  missing += 1;
                  continue;
                }
                const item = decoded.value;
                const from = resolveAttachmentPath({
                  attachmentsDir: sourceRoot,
                  attachment: item,
                });
                const info =
                  from === null
                    ? null
                    : await NodeFSP.lstat(from).catch((error: NodeJS.ErrnoException) => {
                        if (error.code === "ENOENT") return null;
                        throw error;
                      });
                if (
                  !from ||
                  !info?.isFile() ||
                  info.isSymbolicLink() ||
                  info.nlink !== 1 ||
                  !inside(sourceRoot, await NodeFSP.realpath(from))
                ) {
                  missing += 1;
                  continue;
                }
                const newId = createAttachmentId(threadId);
                const copied = newId === null ? null : { ...item, id: newId, sizeBytes: info.size };
                const to =
                  copied === null
                    ? null
                    : resolveAttachmentPath({
                        attachmentsDir: config.attachmentsDir,
                        attachment: copied,
                      });
                if (!to || copied === null || info.size > budget)
                  throw new T3SourceError("unreadable");
                await NodeFSP.copyFile(from, to, NodeFS.constants.COPYFILE_EXCL);
                files.push(to);
                attachments.push(copied);
                budget -= info.size;
              }
              const omitted = rawList.length - attachments.length;
              events.push(
                ...importedMessageEvents({
                  prefix: "t1-t3-import",
                  threadId,
                  index,
                  message: {
                    ...message,
                    text:
                      omitted === 0
                        ? message.text
                        : `${message.text}\n[T3: ${omitted} attachment(s) unavailable]`.trimStart(),
                    attachments,
                  },
                }),
              );
            }
            return { events, missing };
          },
          catch: () => new T3SourceError("unreadable"),
        }).pipe(
          Effect.flatMap((history) =>
            Effect.gen(function* () {
              const { shell } = source;
              const safeProject = yield* Effect.promise(() =>
                safeWorkspace(
                  choice.mappings.get(shell.projectId) ?? shell.workspaceRoot,
                  choice.directory,
                  config.baseDir,
                ),
              );
              const projectKey = digest(choice.identity, shell.projectId).slice(0, 32);
              const workspaceRoot =
                safeProject ?? NodePath.join(config.stateDir, "t3-import-history", projectKey);
              if (safeProject === null)
                yield* Effect.tryPromise({
                  try: () => NodeFSP.mkdir(workspaceRoot, { recursive: true }),
                  catch: () => new T3SourceError("unreadable"),
                });
              const existing = yield* projects.getByWorkspaceRoot(workspaceRoot);
              const projectId = Option.isSome(existing)
                ? existing.value.id
                : (yield* projects.bootstrap({
                    workspaceRoot,
                    title: shell.projectTitle.trim() || "T3 history",
                    projectId: ProjectId.make("t3-import-project-" + projectKey),
                    commandId: CommandId.make("t3-import-project-" + projectKey),
                  })).project.id;
              yield* state.sql`CREATE TABLE IF NOT EXISTS t1_t3_import_receipts (
            source_environment TEXT NOT NULL,
            source_thread_id TEXT NOT NULL,
            PRIMARY KEY (source_environment, source_thread_id)
          ) WITHOUT ROWID`;
              const createdAt = DateTime.makeUnsafe(shell.createdAt);
              const original = Option.getOrUndefined(decodeModel(shell.model));
              const exact =
                original && available.find(({ instanceId }) => instanceId === original.instanceId);
              const compatible =
                original &&
                available.find(({ snapshot }) =>
                  snapshot.models.some(({ slug }) => slug === original.model),
                );
              const provider = exact || compatible || available[0];
              const providerModels = provider?.snapshot.models ?? [];
              const matchedModel =
                original &&
                providerModels.find(
                  ({ slug, aliases }) =>
                    slug === original.model || aliases?.includes(original.model),
                );
              const group = Option.getOrUndefined(decodeGroup(shell.group));
              const modelSelection = {
                instanceId:
                  provider?.instanceId ?? ProviderInstanceId.make("t3-import-unconfigured"),
                model:
                  (matchedModel && matchedModel.slug) ||
                  providerModels.find(({ isDefault }) => isDefault)?.slug ||
                  providerModels[0]?.slug ||
                  original?.model ||
                  "default",
              };
              const thread: OrchestrationV2AppThread = {
                id: threadId,
                createdBy: "user",
                creationSource: "server",
                projectId,
                title: shell.title.trim() || "T3 history",
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                ...(group === undefined
                  ? {}
                  : { group: { ...group, id: digest(choice.identity, group.id).slice(0, 32) } }),
                branch: shell.branch,
                worktreePath: null,
                linkedPullRequest: null,
                branchPullRequest: null,
                activeProviderThreadId: null,
                historyOrigin: "v1_import",
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt,
                updatedAt: DateTime.makeUnsafe(shell.updatedAt),
                archivedAt:
                  shell.archivedAt === null ? null : DateTime.makeUnsafe(shell.archivedAt),
                settledOverride: null,
                settledAt: null,
                unsettledAt: null,
                snoozedUntil: null,
                snoozedAt: null,
                pinnedAt: null,
                pinOrderKey: null,
                activeOrderKey: null,
                lastVisitedAt: null,
                deletedAt: null,
              };
              const written = yield* sink.write({
                onlyIf:
                  state.sql`INSERT INTO t1_t3_import_receipts (source_environment, source_thread_id)
              VALUES (${choice.identity}, ${id}) ON CONFLICT DO NOTHING RETURNING source_thread_id
            `.pipe(
                    Effect.map((rows) => rows.length > 0),
                    Effect.orDie,
                  ),
                events: [
                  {
                    id: EventId.make("t1-t3-import:" + threadId),
                    type: "thread.created",
                    threadId,
                    providerInstanceId: modelSelection.instanceId,
                    occurredAt: createdAt,
                    payload: thread,
                  },
                  ...history.events,
                ],
              });
              if (written.length > 0) files.length = 0;
              return written.length > 0 ? history.missing : null;
            }),
          ),
          Effect.ensuring(
            Effect.forEach(
              files,
              (file) =>
                Effect.promise(() => NodeFSP.rm(file, { force: true }).catch(() => undefined)),
              { concurrency: 4, discard: true },
            ),
          ),
        );
        return history;
      }).pipe(Effect.exit, Effect.uninterruptible);
      if (result._tag === "Failure") {
        failed += 1;
      } else if (result.value !== null) {
        imported += 1;
        missingAttachments += result.value;
      }
    }
    if (!keepPreview) yield* closePreview(token);
    return imported === 0 && failed === 0
      ? ({ kind: "empty" } as const)
      : ({ kind: "imported", imported, failed, missingAttachments } satisfies T1DesktopResult);
  });
  return { preview, commit, next, closePreview, mapWorkspace };
});
