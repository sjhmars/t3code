import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { DSH_DEFAULT_KEY_REF, DSH_OFFICIAL_API_HOSTS } from "./dshManifest.ts";

export interface DshCredentialDocument {
  readonly version?: unknown;
  readonly refs?: Record<string, unknown>;
  readonly records?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

const DSH_ACCOUNT_RECORD = "deepseek-account-platform/default";
const ENDPOINT_KEYS = new Set([
  "baseURL",
  "baseUrl",
  "inferenceOrigin",
  "platformOrigin",
  "searchBaseURL",
  "fetchBaseURL",
]);

export const maskDshSecret = (value: string) => {
  const chars = Array.from(value);
  if (chars.length < 12) return "********";
  return `${chars.slice(0, 3).join("")}…${chars.slice(-4).join("")}`;
};

const parseDshCredentials = (text: string): DshCredentialDocument | null => {
  try {
    const parsed = parseYaml(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as DshCredentialDocument;
  } catch {
    return null;
  }
};

const officialHost = (hostname: string) =>
  DSH_OFFICIAL_API_HOSTS.includes(hostname as (typeof DSH_OFFICIAL_API_HOSTS)[number]);

/** 只接受官方 HTTPS 默认端口，自定义网关、HTTP 和非标端口都视为未知来源。 */
const officialEndpoint = (value: string) => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    if (url.port !== "" && url.port !== "443") return false;
    if (url.username !== "" || url.password !== "") return false;
    return officialHost(url.hostname);
  } catch {
    return false;
  }
};

export interface DshImportCandidate {
  readonly key: string;
  readonly ref: string;
}

export type DshImportInspection =
  | { readonly kind: "ready"; readonly candidate: DshImportCandidate }
  | { readonly kind: "notFound" }
  | { readonly kind: "unknownSource" }
  | { readonly kind: "failed" };

const collectPatchTexts = (patches: ReadonlyArray<string | null>) =>
  patches.filter((text): text is string => text !== null && text.trim() !== "");

const inspectPatchValue = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.every(inspectPatchValue);
  if (value === null || typeof value !== "object") return true;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (key === "apiKeyEnv") {
      if (nested !== DSH_DEFAULT_KEY_REF) return false;
    }
    if (ENDPOINT_KEYS.has(key)) {
      if (typeof nested !== "string" || !officialEndpoint(nested)) return false;
    }
    if (!inspectPatchValue(nested)) return false;
  }
  return true;
};

/** 官方 cordis.patch.yml 必须是顶层数组；空列表和无关偏好可以导入。 */
const inspectPatchDocument = (text: string): boolean => {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  for (const entry of parsed) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    if (!inspectPatchValue(entry)) return false;
  }
  return true;
};

/** 只根据官方凭据文件和真实补丁结构判断密钥归属，无法判断则要求手填。 */
export const inspectDeveloperCredentials = (input: {
  readonly credentialsText: string | null;
  readonly profilePatches: ReadonlyArray<string | null>;
}): DshImportInspection => {
  if (input.credentialsText === null) return { kind: "notFound" };
  const document = parseDshCredentials(input.credentialsText);
  if (document === null) return { kind: "failed" };
  if (document.version !== 1) return { kind: "failed" };
  const refs = document.refs;
  if (refs === undefined || typeof refs !== "object" || Array.isArray(refs))
    return { kind: "notFound" };
  const key = refs[DSH_DEFAULT_KEY_REF];
  if (typeof key !== "string" || key.trim() === "") return { kind: "notFound" };

  for (const patchText of collectPatchTexts(input.profilePatches)) {
    if (!inspectPatchDocument(patchText)) return { kind: "unknownSource" };
  }

  return { kind: "ready", candidate: { key: key.trim(), ref: DSH_DEFAULT_KEY_REF } };
};

export const readInstanceApiKey = (text: string | null) => {
  if (text === null) return null;
  const document = parseDshCredentials(text);
  const key = document?.refs?.[DSH_DEFAULT_KEY_REF];
  return typeof key === "string" && key.trim() !== "" ? key : null;
};

export const writeInstanceApiKey = (existingText: string | null, apiKey: string | null) => {
  const document =
    existingText === null ? { version: 1, refs: {} } : parseDshCredentials(existingText);
  if (document === null) {
    throw new Error("The instance credential file could not be parsed.");
  }
  const refs = { ...document.refs };
  if (apiKey === null || apiKey.trim() === "") delete refs[DSH_DEFAULT_KEY_REF];
  else refs[DSH_DEFAULT_KEY_REF] = apiKey;
  return stringifyYaml({ ...document, version: 1, refs });
};

export const clearInstanceAccountGrant = (existingText: string | null) => {
  if (existingText === null) return null;
  const document = parseDshCredentials(existingText);
  if (document === null) {
    throw new Error("The instance credential file could not be parsed.");
  }
  const records = { ...document.records };
  delete records[DSH_ACCOUNT_RECORD];
  return stringifyYaml({ ...document, version: 1, records });
};

export const instanceHasAccountGrant = (text: string | null) => {
  if (text === null) return false;
  const document = parseDshCredentials(text);
  const record = document?.records?.[DSH_ACCOUNT_RECORD];
  if (record === undefined || typeof record !== "object" || record === null) return false;
  return (record as { kind?: unknown }).kind === "grant";
};
