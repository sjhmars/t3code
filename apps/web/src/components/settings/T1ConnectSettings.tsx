import { useEffect, useState } from "react";
import { T } from "gt-react";
import type { T1DesktopAction, T1DesktopResult } from "@t3tools/contracts/t1Desktop";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsSection } from "./settingsLayout";

type ConnectState = Extract<T1DesktopResult, { kind: "connect" }>;

export function T1ConnectSettings() {
  const action = window.desktopBridge?.t1DesktopLocal;
  const available = action && navigator.userAgent.includes("Windows");
  const [state, setState] = useState<ConnectState | null>(null);
  const [email, setEmail] = useState("");
  const [approval, setApproval] = useState<boolean>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [lastEvent, setLastEvent] = useState<ConnectState["event"]>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polls native service status while this settings section is open.
  useEffect(() => {
    if (!available) return;
    let current = true;
    const refresh = () => {
      void action({ action: "connectStatus" })
        .then((result) => {
          if (current && result.kind === "connect") setState(result);
        })
        .catch(() => undefined);
    };
    refresh();
    const interval = window.setInterval(refresh, busy ? 480 : 5_000);
    return () => {
      current = false;
      window.clearInterval(interval);
    };
  }, [action, available, busy]);

  if (!available || !state) return null;
  const run = async (input: T1DesktopAction) => {
    setBusy(true);
    setFailed(false);
    setLastEvent(null);
    try {
      const result = await action(input);
      if (result.kind === "connect") {
        setState(result);
        setLastEvent(result.event);
        if (input.action === "connectRequest" && result.event === null) {
          setConfirmed(false);
          setEmail("");
        }
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const askApproval = state.approvalLocked
    ? state.requireDeviceApproval
    : (approval ?? state.requireDeviceApproval);
  const pending = state.request !== null && ["pending", "approved"].includes(state.request.status);
  return (
    <SettingsSection title={<T>T3 Connect phone authorization</T>}>
      <div className="space-y-3 py-3 text-sm">
        <div aria-live="polite">
          {lastEvent === "unlinked" ? <T>This computer was unlinked from T3 Connect.</T> : null}
          {lastEvent === "cancelled" || state.request?.status === "cancelled" ? (
            <T>The authorization request was withdrawn.</T>
          ) : null}
          {lastEvent === "stale" ? (
            <T>The previous request is no longer active. Check the current request.</T>
          ) : null}
          {state.request?.status === "rejected" ? (
            <T>The authorization request was denied. You can start a new request.</T>
          ) : null}
          {state.request?.status === "expired" ? (
            <T>The authorization request expired. Start a new request to continue.</T>
          ) : null}
          {state.request?.status === "failed" ? (
            <T>Linking could not finish. Review the settings and try a new request.</T>
          ) : null}
          {state.revoked ? (
            <T>The official service revoked this link. Start a new request to reconnect.</T>
          ) : null}
        </div>
        {!state.enabled ? (
          <p>
            <T>This build does not have phone authorization configured.</T>
          </p>
        ) : !state.allowed ? (
          <p>
            <T>Your organization has disabled T3 Connect.</T>
          </p>
        ) : state.linked ? (
          <>
            <p>
              {state.reachable ? (
                <T>Connected through T3 Connect.</T>
              ) : (
                <T>Linked. The tunnel is currently unreachable.</T>
              )}
            </p>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void run({ action: "connectUnlink" })}
            >
              <T>Unlink this computer</T>
            </Button>
            <p className="text-muted-foreground">
              <T>
                To remove the cloud host from your account, open T3 Connect host management in the
                official app.
              </T>
            </p>
          </>
        ) : pending && state.request ? (
          <>
            {state.request.status === "approved" ? (
              <p role="status">
                <T>Approved. T1 is setting up the tunnel.</T>
              </p>
            ) : null}
            <p>
              <T>
                Open the official phone app and check Account → T3 Connect. Compare the verification
                code before approving this computer.
              </T>
            </p>
            <dl className="grid grid-cols-2 gap-2">
              <dt>
                <T>Computer</T>
              </dt>
              <dd>{state.hostname}</dd>
              <dt>
                <T>Email</T>
              </dt>
              <dd>{state.request.maskedEmail}</dd>
              <dt>
                <T>Verification code</T>
              </dt>
              <dd className="font-mono">{state.request.code}</dd>
              <dt>
                <T>Expires</T>
              </dt>
              <dd>{new Date(state.request.expiresAt).toLocaleString()}</dd>
            </dl>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                if (state.request)
                  void run({ action: "connectCancel", requestId: state.request.id });
              }}
            >
              <T>Cancel request</T>
            </Button>
          </>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!confirmed) setConfirmed(true);
              else
                void run({ action: "connectRequest", email, requireDeviceApproval: askApproval });
            }}
          >
            <p>
              <T>
                Use your verified email from the official T3 account. The approved account can
                operate this computer remotely. Use an account you control.
              </T>
            </p>
            <p className="text-muted-foreground">
              <T>
                Confirmation downloads and verifies the tunnel component if needed. T3 Connect uses
                official hosted services, and remote traffic may pass through Cloudflare.
              </T>
            </p>
            <label className="block">
              <T>Verified email</T>
              <Input
                type="email"
                required
                maxLength={254}
                value={email}
                disabled={busy || confirmed}
                onChange={(event) => setEmail(event.currentTarget.value)}
              />
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={askApproval}
                disabled={busy || state.approvalLocked}
                onChange={(event) => setApproval(event.currentTarget.checked)}
              />
              <T>Require local approval for new devices</T>
            </label>
            {confirmed ? (
              <p className="break-words">
                {state.hostname} · {email}
              </p>
            ) : null}
            {busy ? (
              <p role="status">
                <ComponentStatus stage={state.component} />
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>
                {confirmed ? (
                  <T>Send authorization request</T>
                ) : (
                  <T>Review authorization request</T>
                )}
              </Button>
              {confirmed ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setConfirmed(false)}
                >
                  <T>Back</T>
                </Button>
              ) : null}
            </div>
          </form>
        )}
        {state.component === "error" ? (
          <p role="alert">
            <T>
              T1 could not download or verify the tunnel component. Review the connection and try
              again.
            </T>
          </p>
        ) : null}
        {failed || lastEvent === "failed" ? (
          <p role="alert">
            <T>T3 Connect could not complete the operation. Check your connection and retry.</T>
          </p>
        ) : null}
      </div>
    </SettingsSection>
  );
}

function ComponentStatus({ stage }: { readonly stage: ConnectState["component"] }) {
  switch (stage) {
    case "downloading":
      return <T>Downloading the tunnel component.</T>;
    case "verifying":
    case "validating":
      return <T>Verifying the tunnel component.</T>;
    case "installing":
    case "activating":
      return <T>Installing the tunnel component.</T>;
    case "ready":
      return <T>Sending the authorization request.</T>;
    default:
      return <T>Checking the tunnel component.</T>;
  }
}
