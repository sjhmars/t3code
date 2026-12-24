import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  syncAutoSettleDaysField,
  hasChangedBackgroundActivitySettings,
  visibleBackgroundActivitySettings,
} from "./SettingsPanels.logic";

describe("background activity", () => {
  it("ignores hidden Git intervals in both settings formats without hiding other overrides", () => {
    const automaticGitFetchInterval = Duration.seconds(7);
    const custom = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "custom" as const,
        baseProfile: "balanced" as const,
        overrides: { automaticGitFetchInterval },
      },
    };
    for (const settings of [custom, { ...DEFAULT_SERVER_SETTINGS, automaticGitFetchInterval }]) {
      expect(hasChangedBackgroundActivitySettings(settings)).toBe(false);
      expect(visibleBackgroundActivitySettings(settings)).toEqual(
        DEFAULT_SERVER_SETTINGS.backgroundActivity,
      );
    }
    const providerHealthRefreshInterval = Duration.minutes(11);
    const changed = {
      ...custom,
      backgroundActivity: {
        ...custom.backgroundActivity,
        overrides: { automaticGitFetchInterval, providerHealthRefreshInterval },
      },
    };
    expect(hasChangedBackgroundActivitySettings(changed)).toBe(true);
    expect(visibleBackgroundActivitySettings(changed).overrides).toEqual({
      providerHealthRefreshInterval,
    });
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
