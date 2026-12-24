# Product analytics

This fork keeps the upstream RPC schema so it can communicate with older clients. Product analytics and relay tracing are disabled in the application code.

## Server

- [AnalyticsService](../../apps/server/src/telemetry/AnalyticsService.ts) provides a fixed Off status. It rejects direct and fleet tier writes with `TelemetryLockedError`. Event and error calls return false. There is no transport, queue, install ID, scheduled flush or shutdown hook.
- [Settings](../../packages/contracts/src/settings.ts) accept legacy tier values and decode them as Off. The server starts without gathering a startup heartbeat or looking up owners. Health and provider analytics skip their collectors.
- [FeedbackStore](../../apps/server/src/feedback/FeedbackStore.ts) saves local reports as unsent. Keep local token history, resource diagnostics and operator-configured OpenTelemetry independent.
- The server, headless CLI, desktop renderer and mobile clients use no product relay exporter. T3 Connect authentication, pairing, tunnels and optional activity publishing still work.

## Clients

[Socket authorization](../../packages/client-runtime/src/authorization/remote.ts) strips analytics fields from new and cached WebSocket URLs. Keep ticket, proof and routing fields intact. Clients do not create an analytics device ID. The desktop IPC method always answers false. The Web UI has no tier controls, fleet synchronization or automatic error uploader. The native mobile build excludes Expo Observe.

## Checking an upstream merge

Run the analytics service and identity tests, the socket authorization tests, the web and mobile runtime tests and the settings tests. Inspect new startup hooks, native plugins and connection parameters. With an isolated home, set a legacy Full tier and both opt-in environment variables, point the old ingest host at a local receiver and verify that no requests or analytics identity files appear. Also test a fresh home and confirm an explicitly configured OTLP receiver still works.

See [Product usage data and diagnostics](../user/telemetry.md) for the user-facing scope.
