import * as NodeOS from "node:os";
import { hostRequestCode } from "@t3tools/shared/hostRequest";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Effect from "effect/Effect";
import type { RelayClientInstallProgressStage } from "@t3tools/contracts/relayClient";
import * as Clock from "effect/Clock";

import type { T1DesktopAction, T1DesktopResult } from "@t3tools/contracts/t1Desktop";
import packageJson from "../../package.json" with { type: "json" };
import * as CloudLink from "./CloudLink.ts";
import * as HostEnrollment from "./HostEnrollment.ts";
import { hasCloudPublicConfig, relayUrlConfig } from "./publicConfig.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

declare const __T1_DESKTOP_CONNECT__: boolean | undefined;

export const t1DesktopConnectEnabled =
  typeof __T1_DESKTOP_CONNECT__ !== "undefined" && __T1_DESKTOP_CONNECT__ && hasCloudPublicConfig;
const validAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

type ConnectAction =
  | Extract<T1DesktopAction, { action: "connectRequest" | "connectCancel" }>
  | { readonly action: "connectStatus" | "connectPrepare" | "connectUnlink" };

type ConnectState = Extract<T1DesktopResult, { kind: "connect" }>;

export const makeDesktopConnect = (enabled = t1DesktopConnectEnabled) => {
  let component: RelayClientInstallProgressStage | "missing" | "ready" | "error" = "missing";
  return Effect.fnUntraced(function* (input: ConnectAction) {
    const cloud = yield* CloudLink.CloudLink;
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const settings = yield* ServerSettingsService;
    const relayClient = yield* RelayClient.RelayClient;
    const allowed = ManagedLimits.allowsConnect(policy);
    const status = Effect.fnUntraced(function* (event: ConnectState["event"] = null) {
      const link = yield* cloud.linkState();
      const record = yield* HostEnrollment.readLocalHostRequest;
      const now = yield* Clock.currentTimeMillis;
      return {
        kind: "connect",
        enabled,
        allowed,
        hostname: NodeOS.hostname(),
        linked: link.linked && !link.linkRevoked,
        revoked: link.linkRevoked === true,
        reachable: link.reachability?.status === "reachable",
        requireDeviceApproval: (yield* settings.getSettings).requireConnectDeviceApproval,
        approvalLocked: policy.settings.lockedPaths.includes("requireConnectDeviceApproval"),
        component,
        event,
        request:
          record === null
            ? null
            : {
                id: record.requestId,
                status:
                  HostEnrollment.isActiveHostRequestStatus(record.status) &&
                  Date.parse(record.expiresAt) <= now
                    ? "expired"
                    : record.status,
                code: hostRequestCode({
                  requestId: record.requestId,
                  hostKeyThumbprint: record.hostKeyThumbprint,
                }),
                maskedEmail: record.maskedAddress,
                expiresAt: record.expiresAt,
              },
      } satisfies ConnectState;
    });
    if (input.action === "connectStatus" || !enabled) return yield* status();
    if (input.action === "connectUnlink") {
      yield* cloud.unlink();
      return yield* status("unlinked");
    }
    if (input.action === "connectCancel") {
      const result = yield* HostEnrollment.cancelDesktopHostRequest(input.requestId);
      return yield* status(
        result === "stale" ? "stale" : result === "cancelled" ? "cancelled" : null,
      );
    }
    if (!enabled || !allowed) return yield* status("failed");
    const install = relayClient
      .installWithProgress((event) =>
        Effect.sync(() => {
          if (event.type === "progress") component = event.stage;
        }),
      )
      .pipe(
        Effect.map(RelayClient.isPinnedManagedRelayClient),
        Effect.orElseSucceed(() => false),
        Effect.tap((ready) =>
          Effect.sync(() => {
            component = ready ? "ready" : "error";
          }),
        ),
      );
    if (input.action === "connectPrepare") return yield* status((yield* install) ? null : "failed");
    if (input.action !== "connectRequest") return yield* status("failed");

    const address = input.email.trim();
    if (!validAddress.test(address)) return yield* status("failed");
    const current = yield* status();
    if (
      current.linked ||
      current.request?.status === "pending" ||
      current.request?.status === "approved"
    )
      return current;
    if (!(yield* install)) return yield* status("failed");
    const latest = yield* status();
    if (
      latest.linked ||
      latest.request?.status === "pending" ||
      latest.request?.status === "approved"
    )
      return latest;
    const saved = yield* settings.updateSettings({
      requireConnectDeviceApproval: input.requireDeviceApproval,
    });
    if (saved.requireConnectDeviceApproval !== input.requireDeviceApproval)
      return yield* status("failed");
    yield* HostEnrollment.createHostRequest({
      relayUrl: yield* relayUrlConfig,
      address,
      reported: yield* HostEnrollment.hostReported(packageJson.version),
    });
    return yield* status();
  });
};
