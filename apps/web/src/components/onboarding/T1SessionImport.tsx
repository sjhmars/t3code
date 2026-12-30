import { useRef, useState } from "react";
import { T, useGT, Var } from "gt-react";
import type { T1DesktopAction, T1DesktopResult } from "@t3tools/contracts/t1Desktop";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

type Preview = Extract<T1DesktopResult, { kind: "preview" }>;

export function T1SessionImport({ disabled }: { readonly disabled?: boolean }) {
  const gt = useGT();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const stop = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const bridge = window.desktopBridge;
  if (!bridge?.t1DesktopLocal || !navigator.userAgent.includes("Windows")) return null;
  const invoke = bridge.t1DesktopLocal;

  const dismiss = () => {
    if (!preview) return;
    setPreview(null);
    void invoke({ action: "discardPreview", token: preview.token }).catch(() => undefined);
  };

  const importSelected = async () => {
    if (!preview || selected.size === 0) return;
    const { token, hasMore } = preview;
    const ids = [...selected];
    let imported = 0;
    let failed = 0;
    let missingAttachments = 0;
    let completed = 0;
    let interrupted = false;
    stop.current = false;
    setBusy(true);
    setProgress({ done: 0, total: ids.length });
    try {
      for (let offset = 0; offset < ids.length && !stop.current; offset += 1) {
        const batch = await invoke({
          action: "import",
          token,
          ids: [ids[offset]!],
          keepPreview: true,
        });
        if (batch.kind !== "imported" && batch.kind !== "empty") {
          interrupted = true;
          break;
        }
        if (batch.kind === "imported") {
          imported += batch.imported;
          failed += batch.failed;
          missingAttachments += batch.missingAttachments;
        }
        completed += 1;
        setProgress({ done: completed, total: ids.length });
      }
      if (!stop.current && !interrupted && hasMore) {
        const page = await invoke({ action: "nextPreview", token });
        if (page.kind === "preview") {
          setPreview(page);
          setSelected(
            new Set(page.threads.filter(({ archived }) => !archived).map(({ id }) => id)),
          );
        } else if (page.kind === "empty") {
          setPreview(null);
        } else {
          interrupted = true;
        }
      } else {
        dismiss();
      }
    } catch {
      interrupted = true;
      dismiss();
    }
    if (imported > 0 || failed > 0 || interrupted || stop.current) {
      const counts = gt`Imported ${imported} sessions. Failed: ${failed}. Unavailable attachments: ${missingAttachments}.`;
      setNotice(
        stop.current
          ? gt`Import stopped. ${counts}`
          : interrupted
            ? gt`Import interrupted. ${counts}`
            : counts,
      );
    }
    setProgress(null);
    setBusy(false);
  };

  const request = async (action: T1DesktopAction) => {
    setBusy(true);
    const handleResult = (result: T1DesktopResult) => {
      if (result.kind === "empty") return;
      setMissing(result.kind === "missing");
      switch (result.kind) {
        case "workspaceMapped":
          setPreview(
            (current) =>
              current && {
                ...current,
                threads: current.threads.map((thread) =>
                  thread.projectId === result.projectId
                    ? { ...thread, workspaceRoot: result.workspaceRoot, workspaceAvailable: true }
                    : thread,
                ),
              },
          );
          return;
        case "preview":
          setNotice(null);
          setSelected(
            new Set(result.threads.filter(({ archived }) => !archived).map(({ id }) => id)),
          );
          setPreview(result);
          return;
        case "missing":
          setNotice(gt`No local T3 session data was found.`);
          return;
        case "imported": {
          setPreview(null);
          const imported = result.imported;
          const failed = result.failed;
          const missingAttachments = result.missingAttachments;
          setNotice(
            gt`Imported ${imported} sessions. Failed: ${failed}. Unavailable attachments: ${missingAttachments}.`,
          );
          return;
        }
        case "unsafe":
          setNotice(gt`Choose a different directory containing official T3 session data.`);
          return;
        case "unsupported":
          setNotice(gt`This T3 database version is unsupported or damaged.`);
          return;
        case "unreadable":
          setNotice(
            gt`T3 session data could not be read safely. Close T3 and its background server before retrying.`,
          );
          return;
        case "expired":
          setPreview(null);
          setNotice(gt`The session selection expired. Open the import again.`);
          return;
        default:
          setNotice(gt`Local T3 session import is unavailable.`);
      }
    };
    try {
      handleResult(await invoke(action));
    } catch {
      setNotice(gt`Local T3 session import is unavailable.`);
    }
    setBusy(false);
  };
  const toggle = (ids: ReadonlyArray<string>, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };
  const groups = new Map<string, Preview["threads"][number][]>();
  for (const thread of preview?.threads ?? []) {
    const group = groups.get(thread.projectId);
    if (group) group.push(thread);
    else groups.set(thread.projectId, [thread]);
  }
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || busy}
        onClick={() => void request({ action: "preview" })}
      >
        <T>Import sessions from T3</T>
      </Button>
      {notice ? (
        <div
          aria-live="polite"
          className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
        >
          {notice}
          {missing ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void request({ action: "chooseDirectory" })}
            >
              <T>Choose T3 data folder</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open && !busy) dismiss();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Import sessions from T3</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Sessions are copied once. Authorized remote devices may read these sessions if you
                enable remote access. Continuing a session can send some of its history to the
                selected model.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="max-h-[45vh] overflow-y-auto">
            <label className="flex items-center gap-2 py-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={
                  (preview?.threads.length ?? 0) > 0 && selected.size === preview?.threads.length
                }
                disabled={busy}
                onChange={(event) =>
                  toggle(preview?.threads.map(({ id }) => id) ?? [], event.currentTarget.checked)
                }
              />
              <T>Select all sessions</T>
            </label>
            {[...groups.entries()].map(([projectId, threads]) => (
              <fieldset key={projectId} className="mb-3 border-t pt-2">
                <label className="flex items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={threads.every(({ id }) => selected.has(id))}
                    disabled={busy}
                    onChange={(event) =>
                      toggle(
                        threads.map(({ id }) => id),
                        event.currentTarget.checked,
                      )
                    }
                  />
                  {threads[0]?.projectTitle}
                </label>
                <p className="break-all text-xs text-muted-foreground">
                  {threads[0]?.workspaceRoot}
                </p>
                {threads[0]?.workspaceAvailable === false ? (
                  <div className="flex flex-wrap items-center gap-2 py-1 text-xs text-muted-foreground">
                    <T>Keep history only or choose an existing project folder.</T>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        if (preview)
                          void request({
                            action: "chooseWorkspace",
                            token: preview.token,
                            projectId,
                          });
                      }}
                    >
                      <T>Choose project folder</T>
                    </Button>
                  </div>
                ) : null}
                {threads.map((thread) => (
                  <label key={thread.id} className="flex items-center gap-2 ps-5 text-sm">
                    <input
                      type="checkbox"
                      checked={selected.has(thread.id)}
                      disabled={busy}
                      onChange={(event) => toggle([thread.id], event.currentTarget.checked)}
                    />
                    {thread.title}{" "}
                    {thread.archived ? (
                      <span className="text-muted-foreground">
                        <T>Archived</T>
                      </span>
                    ) : null}
                  </label>
                ))}
              </fieldset>
            ))}
          </DialogPanel>
          {preview?.locationBound ? (
            <p className="px-6 text-xs text-muted-foreground">
              <T>
                This older backup is identified by its folder. Keep using the same folder to prevent
                duplicates.
              </T>
            </p>
          ) : null}
          {progress ? (
            <p role="status" className="px-6 text-sm">
              <T>
                Processed <Var>{progress.done}</Var> of <Var>{progress.total}</Var> sessions
              </T>
            </p>
          ) : null}
          <DialogFooter>
            {preview?.hasMore && !progress ? (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void request({ action: "nextPreview", token: preview.token })}
              >
                <T>Next page</T>
              </Button>
            ) : null}
            <Button
              variant="outline"
              disabled={busy && !progress}
              onClick={() => {
                if (progress) stop.current = true;
                else dismiss();
              }}
            >
              {progress ? <T>Stop after current session</T> : <T>Cancel</T>}
            </Button>
            <Button
              disabled={busy || selected.size === 0 || !preview}
              onClick={() => void importSelected()}
            >
              {busy ? (
                <T>Importing sessions</T>
              ) : (
                <T>
                  Import <Var>{selected.size}</Var> sessions
                </T>
              )}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
