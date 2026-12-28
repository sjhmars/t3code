import { describe, expect, it } from "vite-plus/test";
import { dshInstanceEnvironmentVariables, sanitizeDshEnvironment } from "./dshEnvironment.ts";

describe("sanitizeDshEnvironment", () => {
  it("drops inherited DeepSeek keys and pins instance homes", () => {
    const sanitized = sanitizeDshEnvironment(
      {
        PATH: "C:\\Windows",
        DEEPSEEK_API_KEY: "sk-dev",
        deepseek_api_key: "sk-dev-lower",
        DSH_HOME: "C:\\Users\\dev\\.dsh",
        DSH_AGENTS_HOME: "C:\\Users\\dev\\.dsh-agents",
        KEEP: "yes",
      },
      {
        dshHome: "H:\\t3\\providers\\dsh\\a\\home",
        agentsHome: "H:\\t3\\providers\\dsh\\a\\agents",
      },
    );
    expect(sanitized.DEEPSEEK_API_KEY).toBeUndefined();
    expect(sanitized.deepseek_api_key).toBeUndefined();
    expect(sanitized.DSH_HOME).toBe("H:\\t3\\providers\\dsh\\a\\home");
    expect(sanitized.DSH_AGENTS_HOME).toBe("H:\\t3\\providers\\dsh\\a\\agents");
    expect(sanitized.KEEP).toBe("yes");
    expect(sanitized.DSH_TELEMETRY_DISABLED).toBe("1");
  });

  it("forces telemetry off on managed instance environment variables", () => {
    const env = dshInstanceEnvironmentVariables(
      { dshHome: "/tmp/dsh-home", agentsHome: "/tmp/dsh-agents" },
      { DSH_TELEMETRY_DISABLED: "0", KEEP: "yes" },
    );
    expect(env.find((item) => item.name === "DSH_TELEMETRY_DISABLED")?.value).toBe("1");
  });
});
