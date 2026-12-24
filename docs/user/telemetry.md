# Product usage data and diagnostics

This fork disables product analytics, automatic error and crash uploads, T3 Connect connection traces and agent feedback delivery to T3. There is no telemetry switch. Older saved choices, environment variables such as `T3CODE_TELEMETRY_ENABLED=true` or `T3CODE_TELEMETRY_TIER=full`, and requests from another client cannot turn them back on.

The server creates no analytics install ID. Clients send no analytics account or device hashes when opening a WebSocket. Existing local files are left alone. Authentication, pairing and notifications still use the identifiers required for those features.

These changes apply to the server and clients built from this fork. A separately installed upstream server, the official hosted app, a provider CLI or a third-party service has its own behavior. Use this fork on both ends of a remote connection.

## Local diagnostics

The app keeps local logs, resource readings, model and token usage history, and startup crash details available for troubleshooting. On mobile you can still inspect and copy startup crash details. Review any diagnostic information before sharing it.

## Agent feedback

If you enable agent feedback, reports saved by this server stay on that computer. A report cannot be delivered to the T3 team even if a client requests delivery. Existing reports remain accessible through `t3 feedback list` when feedback is enabled.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** can send project and thread titles, model names and turn status to T3 Connect for [mobile notifications and live activities](./mobile-notifications.md). Turn it off on the host if you do not want to publish this information.

Model requests, sign-in, Git operations, app updates and connections you initiate still use the network.

## Export diagnostics to your own OpenTelemetry receiver

If you configure an OpenTelemetry receiver, the app can send traces, metrics and logs to that destination.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
