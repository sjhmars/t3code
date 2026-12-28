import { DSH_ACCOUNT_ROUTE, DSH_OFFICIAL_ROUTE } from "./dshManifest.ts";

export type DshModelRoute = typeof DSH_ACCOUNT_ROUTE | typeof DSH_OFFICIAL_ROUTE;

/** 从 ACP 握手返回的模型标识解析路由，不靠子串猜测。 */
export const parseDshModelRoute = (modelId: string): DshModelRoute | null => {
  const trimmed = modelId.trim();
  if (!trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      !Array.isArray(parsed) ||
      parsed.length < 2 ||
      typeof parsed[0] !== "string" ||
      typeof parsed[1] !== "string" ||
      parsed[1].trim() === ""
    ) {
      return null;
    }
    if (parsed[0] === DSH_ACCOUNT_ROUTE || parsed[0] === DSH_OFFICIAL_ROUTE) return parsed[0];
    return null;
  } catch {
    return null;
  }
};

export const dshRouteForAuthMode = (authMode: "account" | "apiKey"): DshModelRoute =>
  authMode === "account" ? DSH_ACCOUNT_ROUTE : DSH_OFFICIAL_ROUTE;
