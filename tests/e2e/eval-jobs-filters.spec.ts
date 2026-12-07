import { expect, test, type Page } from "@playwright/test";

const jobsPath = "/console/eval-jobs?tab=jobs";
const seattle = "na-us-seattle";
const mumbai = "as-in-mumbai";
const timestamp = "2026-12-07T14:00:00Z";

async function mockJobsAndSchedules(page: Page) {
  const regions = [
    { baseId: seattle, displayName: "Seattle", countryName: "United States", macroRegionName: "North America", isActive: true },
    { baseId: mumbai, displayName: "Mumbai", countryName: "India", macroRegionName: "Asia", isActive: true },
  ];
  const flows = [{ id: 7, name: "Inbound calls" }, { id: 8, name: "Web agent" }];
  const schedules = [
    { id: 1, name: "Mumbai expired", evalFlowId: 8, evalFlowName: "Web agent", region: mumbai, status: "inactive", isEnabled: true },
    { id: 2, name: "Mumbai active", evalFlowId: 8, evalFlowName: "Web agent", region: mumbai, status: "active", isEnabled: true },
    { id: 3, name: "Seattle expired", evalFlowId: 8, evalFlowName: "Web agent", region: seattle, status: "inactive", isEnabled: true },
    { id: 4, name: "Mumbai phone expired", evalFlowId: 7, evalFlowName: "Inbound calls", region: mumbai, status: "inactive", isEnabled: true },
  ].map((s) => ({ ...s, scheduleType: "recurring", targetTier: "private", runCount: 1, creatorName: "Scout" }));
  const job = {
    id: 42, kind: "eval", status: "failed", createdAt: timestamp, completedAt: timestamp,
    evalFlowId: 7, targetRegion: seattle, config: {}, tags: [],
  };

  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    let data: unknown = [];
    switch (url.pathname) {
      case "/api/auth/status":
        data = { initialized: true, user: { id: 1, username: "Scout", isAdmin: false, plan: "principal" } };
        break;
      case "/api/config":
        data = {};
        break;
      case "/api/health":
        data = { status: "operational", agents: { total: 1, online: 1, offline: 0 } };
        break;
      case "/api/region-locations":
        data = regions;
        break;
      case "/api/eval-flows":
        data = flows;
        break;
      case "/api/eval-schedules":
        data = schedules;
        break;
      case "/api/eval-jobs":
        data = { data: Number(url.searchParams.get("offset")) < 100 ? [job] : [], total: 100 };
        break;
      case "/api/eval-jobs/42/detail":
        data = { job, result: null, evalFlowName: "Inbound calls", creatorName: "Scout" };
        break;
    }
    await route.fulfill({ json: data });
  });
}

async function select(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("restores independent Jobs and Schedules filters through navigation and reload", async ({ page }) => {
  await mockJobsAndSchedules(page);
  await page.goto(jobsPath);

  const visibleJobs = page.getByRole("switch", { name: "All visible jobs" });
  const help = page.getByRole("button", { name: "About All visible jobs" });
  await expect(visibleJobs).toBeVisible();
  await expect(visibleJobs).not.toBeChecked();
  await expect(page.getByText("Job scope", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Jobs I started", { exact: true })).toHaveCount(0);
  const historyLength = await page.evaluate(() => history.length);
  await help.hover();
  await expect(page.getByRole("tooltip")).toContainText("every eval job you have permission to view");
  await help.press("Enter");
  await expect(page.getByRole("dialog", { name: "About All visible jobs" })).toContainText("Vox admins can view all eval jobs");
  await page.keyboard.press("Escape");

  await page.getByText("All visible jobs", { exact: true }).click();
  await expect(visibleJobs).toBeChecked();
  await select(page, "Time range", "Last 7 days");
  await select(page, "Status", "Failed");
  await select(page, "Region", "Seattle, United States \u00b7 North America");
  await select(page, "Eval Flow", "Inbound calls");
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  const pageTwoRequest = page.waitForRequest((request) => {
    const { pathname, searchParams } = new URL(request.url());
    return pathname === "/api/eval-jobs" && searchParams.get("offset") === "50";
  });
  await page.getByRole("link", { name: "Go to next page" }).click();
  expect(Object.fromEntries(new URL((await pageTwoRequest).url()).searchParams)).toEqual({
    scope: "visible", hours: "168", status: "failed", region: seattle, evalFlowId: "7", limit: "50", offset: "50",
  });

  const expectJobsView = async () => {
    await expect(visibleJobs).toBeChecked();
    await expect(page.getByRole("combobox", { name: "Time range" })).toHaveText("Last 7 days");
    await expect(page.getByRole("combobox", { name: "Status" })).toHaveText("Failed");
    await expect(page.getByRole("combobox", { name: "Region" })).toContainText("Seattle");
    await expect(page.getByRole("combobox", { name: "Eval Flow" })).toHaveText("Inbound calls");
    await expect(page.locator('[aria-current="page"]').filter({ hasText: /^2$/ })).toBeVisible();
  };
  await page.reload();
  await expectJobsView();

  await page.getByRole("tab", { name: "Schedules" }).click();
  await expect(page.getByRole("row")).toHaveCount(5);
  await select(page, "Eval Flow", "Web agent");
  await expect(page.getByRole("row")).toHaveCount(4);
  await select(page, "Region", "Mumbai");
  await expect(page.getByRole("row")).toHaveCount(3);
  await select(page, "Status", "Expired");
  await expect(page.getByRole("row")).toHaveCount(2);
  await expect(page.getByRole("row", { name: /Mumbai expired/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("row")).toHaveCount(2);

  await page.getByRole("tab", { name: "Jobs" }).click();
  await expectJobsView();
  const jobLink = page.getByRole("link", { name: "#42" });
  await jobLink.click();
  await expect(page.getByRole("heading", { name: /Job #42/ })).toBeVisible();
  await page.goBack();
  await expectJobsView();
  await jobLink.click();
  await page.reload();
  await page.getByRole("link", { name: "Back to Jobs" }).click();
  await expectJobsView();

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(visibleJobs).toBeChecked();
  await expect(page.getByRole("combobox", { name: "Time range" })).toHaveText("Last 24 hours");
  await expect(page.locator('[aria-current="page"]').filter({ hasText: /^1$/ })).toBeVisible();
  await page.getByRole("tab", { name: "Schedules" }).click();
  await expect(page.getByRole("row")).toHaveCount(2);
  await expect(page.getByRole("row", { name: /Mumbai expired/ })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByRole("row")).toHaveCount(5);
  await page.getByRole("tab", { name: "Jobs" }).click();
  await expect(visibleJobs).toBeChecked();
  await visibleJobs.press("Space");
  await expect(visibleJobs).toBeFocused();
  await expect(visibleJobs).not.toBeChecked();
  await expect(page).toHaveURL(jobsPath);
});

test("a saved page beyond the result count returns to the last page", async ({ page }) => {
  await mockJobsAndSchedules(page);
  await page.goto(`${jobsPath}&status=failed&page=9`);
  await expect(page).toHaveURL(/status=failed&page=2$/);
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveText("Failed");
  await expect(page.getByRole("link", { name: "#42" })).toBeVisible();
});

test.describe("Jobs on a narrow touch screen", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the scope help opens on tap", async ({ page }) => {
    await mockJobsAndSchedules(page);
    await page.goto(jobsPath);
    await expect(page.getByRole("switch", { name: "All visible jobs" })).toBeVisible();
    const help = page.getByRole("button", { name: "About All visible jobs" });
    await help.tap();
    const explanation = page.getByRole("dialog", { name: "About All visible jobs" });
    await expect(explanation).toContainText("every eval job you have permission to view");
    await expect(explanation).toBeInViewport({ ratio: 1 });
  });
});
