import { expect, test } from "@playwright/test";

test.use({ channel: "chrome" });

test("uploads a review dataset without a separate full dataset", async ({ page }) => {
  const taskId = "6ad6f31aedcac0b9fd5ce065";
  const payload = Buffer.from(JSON.stringify({ userId: "reviewer", username: "Reviewer", exp: 4102444800 })).toString("base64url");
  await page.addInitScript((token) => {
    localStorage.setItem("accessToken", token);
    localStorage.setItem("user", JSON.stringify({ id: "reviewer", username: "Reviewer" }));
    localStorage.setItem("hideStep1Intro", "true");
  }, `x.${payload}.x`);
  let submitted = false;
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/inference/models")) return route.fulfill({ json: [{ value: "gpt-oss:120b", label: "GPT-OSS 120B" }] });
    if (path.endsWith("/tasks/create")) {
      const body = route.request().postDataBuffer()!.toString("latin1");
      expect(body).not.toContain('name="d_all_full"');
      expect(body).toContain('name="d_all"; filename="review.csv"');
      expect(body).toContain('"taskname": "Example"');
      expect(body).toContain('"name": "Referral"');
      expect(body).toContain('"guidelines": []');
      submitted = true;
      return route.fulfill({ json: { success: true, taskId, task: { _id: taskId } } });
    }
    return route.fulfill({ json: { success: true, tasks: [], annotations: [] } });
  });
  await page.goto("/new-codebook");
  await page.getByText("Enter task details", { exact: true }).click();
  await page.getByLabel("Task Name").fill("Example");
  await page.getByLabel("Description").fill("Example task");
  await page.getByRole("button", { name: "Save task" }).click();
  await page.getByLabel("Text column name").fill("note");
  await page.getByRole("button", { name: "Enter label details" }).click();
  await page.getByLabel("Label name").fill("Referral");
  await page.getByRole("dialog").getByLabel("Description").fill("Referral to a provider");
  await page.getByLabel("Keywords").fill("appointment\nreferral");
  await page.getByRole("button", { name: "Save labels" }).click();
  await page.locator("#unlabeled-dataset").setInputFiles({ name: "review.csv", mimeType: "text/csv", buffer: Buffer.from("note\nreview") });
  await page.getByRole("button", { name: /Remove review.csv/ }).click();
  await expect(page.getByRole("button", { name: "Upload and build D_val" })).toBeDisabled();
  await page.locator("#unlabeled-dataset").setInputFiles({ name: "review.csv", mimeType: "text/csv", buffer: Buffer.from("note\nreview") });
  await expect(page.locator("#full-dataset")).toHaveCount(0);
  await page.getByRole("button", { name: "Upload and build D_val" }).click();
  await expect.poll(() => submitted).toBe(true);
});
