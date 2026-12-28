import { describe, expect, it } from "vite-plus/test";
import {
  inspectDeveloperCredentials,
  instanceHasAccountGrant,
  maskDshSecret,
  readInstanceApiKey,
  writeInstanceApiKey,
} from "./dshCredentials.ts";

const officialKey = "version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-test-official-aaaa1111\n";

describe("dshCredentials", () => {
  it("imports only the official default key ref", () => {
    const inspection = inspectDeveloperCredentials({
      credentialsText:
        "version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-test-official-aaaa1111\n  OPENAI_API_KEY: sk-other\n",
      profilePatches: [],
    });
    expect(inspection).toEqual({
      kind: "ready",
      candidate: { key: "sk-test-official-aaaa1111", ref: "DEEPSEEK_API_KEY" },
    });
  });

  it("accepts an empty official patch list and unrelated preferences", () => {
    expect(
      inspectDeveloperCredentials({
        credentialsText: officialKey,
        profilePatches: ["[]\n", "- id: llm-deepseek\n  config:\n    reasoningEffort: max\n"],
      }).kind,
    ).toBe("ready");
  });

  it("refuses a custom gateway", () => {
    const inspection = inspectDeveloperCredentials({
      credentialsText: officialKey,
      profilePatches: ["- id: llm-deepseek\n  config:\n    baseURL: https://gateway.example/v1\n"],
    });
    expect(inspection.kind).toBe("unknownSource");
  });

  it("refuses object patches, custom apiKeyEnv, HTTP, and non-default ports", () => {
    expect(
      inspectDeveloperCredentials({
        credentialsText: officialKey,
        profilePatches: ["plugins:\n  deepseek:\n    baseURL: https://api.deepseek.com\n"],
      }).kind,
    ).toBe("unknownSource");
    expect(
      inspectDeveloperCredentials({
        credentialsText: officialKey,
        profilePatches: ["- id: llm-deepseek\n  config:\n    apiKeyEnv: GATEWAY_API_KEY\n"],
      }).kind,
    ).toBe("unknownSource");
    expect(
      inspectDeveloperCredentials({
        credentialsText: officialKey,
        profilePatches: ["- id: llm-deepseek\n  config:\n    baseURL: http://api.deepseek.com\n"],
      }).kind,
    ).toBe("unknownSource");
    expect(
      inspectDeveloperCredentials({
        credentialsText: officialKey,
        profilePatches: [
          "- id: llm-deepseek\n  config:\n    baseURL: https://api.deepseek.com:8443/anthropic\n",
        ],
      }).kind,
    ).toBe("unknownSource");
  });

  it("requires manual entry when the profile patch cannot be parsed", () => {
    const inspection = inspectDeveloperCredentials({
      credentialsText: officialKey,
      profilePatches: [": : not yaml"],
    });
    expect(inspection.kind).toBe("unknownSource");
  });

  it("rejects credentials that are not version 1", () => {
    expect(
      inspectDeveloperCredentials({
        credentialsText: "refs:\n  DEEPSEEK_API_KEY: sk-test-official-aaaa1111\n",
        profilePatches: [],
      }).kind,
    ).toBe("failed");
  });

  it("updates only the instance copy", () => {
    const written = writeInstanceApiKey(
      "version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-old-value-bbbb2222\n  OTHER: keep\n",
      "sk-new-value-cccc3333",
    );
    expect(readInstanceApiKey(written)).toBe("sk-new-value-cccc3333");
    expect(written).toContain("OTHER:");
    expect(maskDshSecret("sk-new-value-cccc3333")).not.toContain("new-value");
  });

  it("recognizes the official account grant record", () => {
    expect(
      instanceHasAccountGrant(
        "version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n    payload: {}\n",
      ),
    ).toBe(true);
    expect(
      instanceHasAccountGrant("version: 1\nrecords:\n  other/account:\n    kind: grant\n"),
    ).toBe(false);
  });
});
