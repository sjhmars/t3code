import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";

export const DSH_HARNESS_KEY = "dsh-harness";

export const isManagedDshInstance = (instance: ProviderInstanceConfig | undefined) => {
  if (instance?.driver !== "acpRegistry") return false;
  const config = instance.config;
  return (
    config !== null &&
    typeof config === "object" &&
    !Array.isArray(config) &&
    (config as { managedHarness?: unknown }).managedHarness === "dsh"
  );
};

export const managedDshInstanceConfig = () => ({
  source: "local" as const,
  commandPath: "",
  commandArgs: [] as string[],
  managedHarness: "dsh",
});
