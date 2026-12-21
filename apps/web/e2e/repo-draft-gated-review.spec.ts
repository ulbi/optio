import { expect, test } from "@playwright/test";
import { API } from "./stack-ports";

test("repo settings persist draft-gated review and re-review limit through the API", async ({
  page,
  request,
}) => {
  const fullName = `e2e-org/draft-gated-review-${Date.now()}`;
  const created = await request.post(`${API}/api/repos`, {
    data: { repoUrl: `https://github.com/${fullName}`, fullName },
  });
  expect(created.ok()).toBe(true);
  const { repo } = await created.json();
  const url = `/api/repos/${repo.id}`;
  const save = async () => {
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(url) && r.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save Settings" }).click();
    expect((await saved).ok()).toBe(true);
  };

  try {
    await page.goto(`/repos/${repo.id}`);
    const gated = page.getByRole("checkbox", { name: /Review only when ready for review/ });
    const limit = page.getByLabel("Auto re-reviews per PR");
    await expect(gated).not.toBeChecked();
    await expect(limit).toHaveValue("");

    await gated.check();
    await limit.fill("5");
    await save();

    await page.reload();
    await expect(gated).toBeChecked();
    await expect(limit).toHaveValue("5");

    const enabled = (await (await request.get(`${API}${url}`)).json()).repo;
    expect(enabled.draftGatedReview).toBe(true);
    expect(enabled.maxAutoRereviews).toBe(5);

    const cautious = page.getByRole("checkbox", { name: /Cautious Mode/ });
    await cautious.check();
    await save();
    await page.reload();
    await expect(gated).toBeChecked();
    await expect(
      page.getByText(/Cautious Mode takes precedence over draft-gated review/),
    ).toBeVisible();
    await cautious.uncheck();
    await save();

    await gated.uncheck();
    await limit.clear();
    await save();

    await page.reload();
    await expect(gated).not.toBeChecked();
    await expect(limit).toHaveValue("");

    const disabled = (await (await request.get(`${API}${url}`)).json()).repo;
    expect(disabled.draftGatedReview).toBe(false);
    expect(disabled.maxAutoRereviews).toBeNull();
  } finally {
    await request.delete(`${API}${url}`);
  }
});
