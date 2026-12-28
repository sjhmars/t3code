import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Path from "effect/Path";

const SAFE_INSTANCE_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export const isSafeDshInstanceId = (instanceId: string) => SAFE_INSTANCE_ID.test(instanceId);

export const dshToolsRoot = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "tools", "dsh");

export const dshRuntimeDir = (path: Path.Path, stateDir: string, version: string) =>
  path.join(dshToolsRoot(path, stateDir), "runtime", version);

export const dshCliDir = (path: Path.Path, stateDir: string, version: string) =>
  path.join(dshToolsRoot(path, stateDir), "cli", version);

export const dshProvidersRoot = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "providers", "dsh");

export const dshInstanceRoot = (
  path: Path.Path,
  stateDir: string,
  instanceId: ProviderInstanceId,
) => path.join(dshProvidersRoot(path, stateDir), instanceId);

export const dshInstanceHome = (
  path: Path.Path,
  stateDir: string,
  instanceId: ProviderInstanceId,
) => path.join(dshInstanceRoot(path, stateDir, instanceId), "home");

export const dshInstanceAgents = (
  path: Path.Path,
  stateDir: string,
  instanceId: ProviderInstanceId,
) => path.join(dshInstanceRoot(path, stateDir, instanceId), "agents");

export const dshInstanceWork = (
  path: Path.Path,
  stateDir: string,
  instanceId: ProviderInstanceId,
) => path.join(dshInstanceRoot(path, stateDir, instanceId), "work");

export const dshRegistryPath = (path: Path.Path, stateDir: string) =>
  path.join(dshProvidersRoot(path, stateDir), "instances.json");

export const dshInitRecordPath = (path: Path.Path, stateDir: string) =>
  path.join(dshProvidersRoot(path, stateDir), "init.json");

const normalize = (path: Path.Path, value: string) =>
  path
    .resolve(value)
    .replace(/[\\/]+$/, "")
    .toLowerCase();

/** 子路径必须严格位于父目录内，不能等于根本身。 */
export const isPathInside = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

export const isSamePath = (path: Path.Path, left: string, right: string) =>
  normalize(path, left) === normalize(path, right);
