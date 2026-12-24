import "../../index.css";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { GeneralSettingsPanel, AboutSettingsPanel } from "./SettingsPanels";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { searchSettings } from "./settingsSearch";

it("keeps analytics out of General and preserves manual OTLP export", async () => {
  await page.viewport(1160, 900);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <GeneralSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/general" },
  );
  await expect.element(screen.getByText("Notifications", { exact: true }).first()).toBeVisible();
  expect(document.querySelector('[id="privacy"],[id="telemetry"]')).toBeNull();
  expect(document.body.innerText).not.toMatch(/telemetry|product analytics|product usage data/i);
  expect(searchSettings("tracking").map((x) => x.id)).not.toContain("telemetry");
  expect(searchSettings("OTLP").map((x) => x.id)).toContain("telemetry-export");
  expect(localStorage.getItem("t3code:analytics-device-id")).toBeNull();
});
it.each(["en", "zh"])("shows local build notice and privacy link in %s", async (locale) => {
  await page.viewport(1160, 900);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <AboutSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/about", locale },
  );
  await expect
    .element(
      screen.getByText(
        locale === "zh"
          ? "此版本不会向 T3 发送产品使用统计或崩溃报告。"
          : "This build does not send product analytics or crash reports to T3.",
        { exact: true },
      ),
    )
    .toBeVisible();
  expect(document.querySelector('a[href*="privacy"]')).not.toBeNull();
});
