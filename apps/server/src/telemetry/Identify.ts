/** Legacy owner shape retained for callers using the analytics service interface. */
export interface TelemetryOwner {
  readonly source: "connect" | "device";
  readonly ownerId: string;
}
