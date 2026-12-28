import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { T, useGT } from "gt-react";
import * as Option from "effect/Option";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";
import { isLocalConnection } from "./providerSignInRouting";
import { usePreparedConnection } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function DshSetupSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly?: boolean;
}) {
  const gt = useGT();
  const local = isLocalConnection(Option.getOrNull(usePreparedConnection(props.environmentId)));
  const status = useEnvironmentQuery(
    serverEnvironment.dshHarnessStatus({ environmentId: props.environmentId, input: {} }),
  );
  const installLive = useEnvironmentQuery(
    serverEnvironment.dshHarnessInstallState({ environmentId: props.environmentId, input: {} }),
  );
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startDshHarnessInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelDshHarnessInstall, commandOptions);
  const rollbackInstall = useAtomCommand(
    serverEnvironment.rollbackDshHarnessInstall,
    commandOptions,
  );
  const bind = useAtomCommand(serverEnvironment.bindDshHarness, commandOptions);
  const prepareKey = useAtomCommand(serverEnvironment.prepareDshHarnessApiKey, commandOptions);
  const setKey = useAtomCommand(serverEnvironment.setDshHarnessApiKey, commandOptions);
  const clearKey = useAtomCommand(serverEnvironment.clearDshHarnessApiKey, commandOptions);
  const startLogin = useAtomCommand(serverEnvironment.startDshHarnessLogin, commandOptions);
  const cancelLogin = useAtomCommand(serverEnvironment.cancelDshHarnessLogin, commandOptions);
  const signOut = useAtomCommand(serverEnvironment.signOutDshHarness, commandOptions);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const autoImportTried = useRef(false);
  const instance = status.data?.instances.find((item) => item.instanceId === props.instanceId);
  const canManage = local && props.readOnly !== true;
  const install = installLive.data ?? status.data?.install;
  const installing =
    install?.phase === "downloading" ||
    install?.phase === "extracting" ||
    install?.phase === "verifying";

  const run = async (work: () => Promise<void>) => {
    setError(null);
    try {
      await work();
      status.refresh();
    } catch (cause) {
      setError(thrownErrorMessage(cause) ?? gt`The DeepSeek Harness request failed.`);
    }
  };

  const chooseApiKey = () =>
    run(async () => {
      const bound = await bind({
        environmentId: props.environmentId,
        input: { instanceId: props.instanceId, authMode: "apiKey" },
      });
      if (bound._tag === "Failure") throw squashAtomCommandFailure(bound);
      if (autoImportTried.current || instance?.importResult) return;
      autoImportTried.current = true;
      const prepared = await prepareKey({
        environmentId: props.environmentId,
        input: { instanceId: props.instanceId },
      });
      if (prepared._tag === "Failure") throw squashAtomCommandFailure(prepared);
    });

  if (!canManage) {
    return (
      <SettingsRow
        title={gt`DeepSeek Harness`}
        description={gt`Install and sign in on the computer that runs this environment.`}
      />
    );
  }

  return (
    <div className="grid gap-3">
      <SettingsRow
        title={gt`DeepSeek Harness`}
        description={
          status.data?.installed
            ? gt`Installed ${{ version: status.data.installedDshVersion ?? "" }}`
            : gt`T1 will download Node.js and the official CLI.`
        }
        control={
          <div className="flex gap-2">
            <Button
              size="xs"
              disabled={installing}
              onClick={() =>
                void run(async () => {
                  const result = await startInstall({
                    environmentId: props.environmentId,
                    input: {},
                  });
                  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                })
              }
            >
              {status.data?.installed ? <T>Repair</T> : <T>Install</T>}
            </Button>
            {installing && install?.operationId ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  void run(async () => {
                    const result = await cancelInstall({
                      environmentId: props.environmentId,
                      input: { operationId: install.operationId! },
                    });
                    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                  })
                }
              >
                <T>Cancel</T>
              </Button>
            ) : null}
            {install?.phase === "failed" || install?.phase === "cancelled" ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  void run(async () => {
                    const result = await startInstall({
                      environmentId: props.environmentId,
                      input: {},
                    });
                    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                  })
                }
              >
                <T>Retry</T>
              </Button>
            ) : null}
            {status.data?.previousDshVersion ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  void run(async () => {
                    const result = await rollbackInstall({
                      environmentId: props.environmentId,
                      input: {},
                    });
                    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                  })
                }
              >
                <T>Roll back</T>
              </Button>
            ) : null}
          </div>
        }
      />
      {installing ? (
        <p className="text-xs text-muted-foreground">
          {gt`Installing ${{ phase: install?.phase ?? "" }} ${{
            progress:
              install?.totalBytes && install.totalBytes > 0
                ? `${Math.round((install.downloadedBytes / install.totalBytes) * 100)}%`
                : "",
          }}`}
        </p>
      ) : null}
      {install?.message ? <p className="text-xs text-warning">{install.message}</p> : null}
      <SettingsRow
        title={gt`DeepSeek account`}
        description={
          instance?.accountSignedIn
            ? gt`Signed in with a DeepSeek account.`
            : gt`Opens the official Harness login page on this computer.`
        }
        control={
          <div className="flex gap-2">
            <Button
              size="xs"
              onClick={() =>
                void run(async () => {
                  const bound = await bind({
                    environmentId: props.environmentId,
                    input: { instanceId: props.instanceId, authMode: "account" },
                  });
                  if (bound._tag === "Failure") throw squashAtomCommandFailure(bound);
                  const login = await startLogin({
                    environmentId: props.environmentId,
                    input: { instanceId: props.instanceId },
                  });
                  if (login._tag === "Failure") throw squashAtomCommandFailure(login);
                })
              }
            >
              <T>Sign in</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                void run(async () => {
                  const cancelled = await cancelLogin({
                    environmentId: props.environmentId,
                    input: { instanceId: props.instanceId },
                  });
                  if (cancelled._tag === "Failure") throw squashAtomCommandFailure(cancelled);
                })
              }
            >
              <T>Cancel sign-in</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                void run(async () => {
                  const result = await signOut({
                    environmentId: props.environmentId,
                    input: { instanceId: props.instanceId },
                  });
                  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                })
              }
            >
              <T>Sign out</T>
            </Button>
          </div>
        }
      />
      <SettingsRow
        title={gt`API key`}
        description={
          instance?.apiKeyMasked
            ? gt`Saved as ${{ mask: instance.apiKeyMasked }}`
            : gt`The first API key setup can import one official key. Later changes stay in T1.`
        }
        control={
          <Button size="xs" variant="outline" onClick={() => void chooseApiKey()}>
            <T>Use API key</T>
          </Button>
        }
      />
      <div className="flex gap-2">
        <Input
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={gt`Paste a DeepSeek API key`}
        />
        <Button
          size="xs"
          onClick={() =>
            void run(async () => {
              autoImportTried.current = true;
              const bound = await bind({
                environmentId: props.environmentId,
                input: { instanceId: props.instanceId, authMode: "apiKey" },
              });
              if (bound._tag === "Failure") throw squashAtomCommandFailure(bound);
              if (apiKey.trim() === "") return;
              const saved = await setKey({
                environmentId: props.environmentId,
                input: { instanceId: props.instanceId, apiKey },
              });
              if (saved._tag === "Failure") throw squashAtomCommandFailure(saved);
              setApiKey("");
            })
          }
        >
          <T>Save key</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void run(async () => {
              autoImportTried.current = true;
              const cleared = await clearKey({
                environmentId: props.environmentId,
                input: { instanceId: props.instanceId },
              });
              if (cleared._tag === "Failure") throw squashAtomCommandFailure(cleared);
            })
          }
        >
          <T>Clear</T>
        </Button>
        <Button size="xs" variant="outline" onClick={() => status.refresh()}>
          <T>Check again</T>
        </Button>
      </div>
      {instance?.importResult ? (
        <p className="text-xs text-muted-foreground">
          {gt`First import result: ${{ result: instance.importResult }}`}
        </p>
      ) : null}
      {instance?.modelVerified ? (
        <p className="text-xs text-muted-foreground">
          <T>The selected model has replied successfully.</T>
        </p>
      ) : null}
      {error ? <p className="text-xs text-warning">{error}</p> : null}
    </div>
  );
}
