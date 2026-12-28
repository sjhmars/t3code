const BLOCKED_EXACT = new Set(["OPENAI_API_KEY"]);

const keepKey = (name: string) => {
  const upper = name.toUpperCase();
  if (BLOCKED_EXACT.has(upper)) return false;
  if (upper.startsWith("DSH_")) return false;
  if (upper.startsWith("DEEPSEEK_")) return false;
  return true;
};

/** 去掉继承的 DSH/DeepSeek 变量，固定实例目录，并关闭 CLI 统计。 */
export const sanitizeDshEnvironment = (
  environment: NodeJS.ProcessEnv,
  homes: { readonly dshHome: string; readonly agentsHome: string },
): NodeJS.ProcessEnv => {
  const next: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined || !keepKey(name)) continue;
    next[name] = value;
  }
  next.DSH_HOME = homes.dshHome;
  next.DSH_AGENTS_HOME = homes.agentsHome;
  next.DSH_TELEMETRY_DISABLED = "1";
  return next;
};

export const dshInstanceEnvironmentVariables = (
  homes: {
    readonly dshHome: string;
    readonly agentsHome: string;
  },
  hostEnvironment: NodeJS.ProcessEnv = {},
) => {
  const blocked = Object.keys(hostEnvironment)
    .filter((name) => !keepKey(name))
    .map((name) => ({ name, value: "", sensitive: name.toUpperCase().includes("KEY") }));
  return [
    { name: "DSH_HOME", value: homes.dshHome, sensitive: false },
    { name: "DSH_AGENTS_HOME", value: homes.agentsHome, sensitive: false },
    { name: "DSH_TELEMETRY_DISABLED", value: "1", sensitive: false },
    { name: "DEEPSEEK_API_KEY", value: "", sensitive: true },
    { name: "DEEPSEEK_BASE_URL", value: "", sensitive: false },
    ...blocked.filter(
      (item) =>
        item.name.toUpperCase() !== "DSH_HOME" &&
        item.name.toUpperCase() !== "DSH_AGENTS_HOME" &&
        item.name.toUpperCase() !== "DSH_TELEMETRY_DISABLED" &&
        item.name.toUpperCase() !== "DEEPSEEK_API_KEY" &&
        item.name.toUpperCase() !== "DEEPSEEK_BASE_URL",
    ),
  ];
};
