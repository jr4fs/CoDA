import { expect, test, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";

test.use({ channel: "chrome" });

async function signIn(page: Page) {
  const user = { userId: "evaluation-test-user", username: "Reviewer", email: "reviewer@example.test", exp: 4102444800 };
  const parts = [{ alg: "HS256", typ: "JWT" }, user].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  const token = parts + "." + createHmac("sha256", "codex-local-evaluation-test").update(parts).digest("base64url");
  await page.addInitScript(({ user, token }) => {
    localStorage.setItem("accessToken", token);
    localStorage.setItem("user", JSON.stringify({ ...user, id: user.userId }));
    localStorage.setItem("hideStep5Intro", "true");
  }, { user, token });
}

test("creates, reopens and drills into two independent multiclass indicators", async ({ page }) => {
  test.skip(process.env.EVALUATION_INTEGRATION !== "1", "Uses the disposable API and MongoDB on port 18080");
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/new-dashboard");
  await page.getByText("Enter task details", { exact: true }).click();
  await page.getByLabel("Task Name").fill("Combined indicators");
  await page.getByLabel("Description").fill("Synthetic shared records");
  await page.getByRole("button", { name: "Save task" }).click();
  await page.getByLabel("Text column name").fill("text");
  await page.getByLabel("Prediction label column", { exact: true }).fill("Mental health");
  await page.getByRole("button", { name: "Add second indicator" }).click();
  await page.getByLabel("Second indicator prediction column").fill("Substance use");
  for (const [id, names] of [["labels-json", ["Referral", "Discussion", "Neither"]], ["second-labels-json", ["Current", "Historical", "Neither"]]] as const) {
    const labels = names.map(name => ({ name, description: name }));
    await page.locator("#" + id).setInputFiles({ name: id + ".json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ labels })) });
  }
  await page.locator("#validation-dataset").setInputFiles({ name: "shared.csv", mimeType: "text/csv", buffer: Buffer.from(
    "id,date,text,Mental health,Substance use\nA,2026-01-01,one,Referral,Neither\nA,2026-02-01,two,Discussion,Current\nB,2026-01-02,three,Neither,Historical\nC,2026-02-02,four,Neither,\n") });
  await page.getByRole("button", { name: "Create dashboard", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/[a-f0-9]{24}$/);
  await page.reload();
  const health = page.getByRole("region", { name: "Mental health", exact: true });
  const substance = page.getByRole("region", { name: "Substance use", exact: true });
  await expect(health.getByText(/4 of 4 records classified/)).toBeVisible();
  await expect(substance.getByText(/3 of 4 records classified/)).toBeVisible();
  await expect(health.getByText("2 (50%)", { exact: true }).last()).toBeVisible();
  await expect(substance.getByText("1 (33%)", { exact: true }).last()).toBeVisible();
  const left = await health.getByText("Label Distribution Over Time", { exact: true }).boundingBox();
  const right = await substance.getByText("Label Distribution Over Time", { exact: true }).boundingBox();
  expect(right!.x).toBeGreaterThan(left!.x + left!.width);
  expect(Math.abs(right!.y - left!.y)).toBeLessThan(5);
  await substance.getByRole("button", { name: "Count", exact: true }).click();
  await expect(health.getByRole("button", { name: "Proportion", exact: true })).toHaveAttribute("aria-pressed", "true");
  await substance.getByRole("button", { name: "View", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Current", { exact: true }).first()).toBeVisible();
  await expect(dialog.getByText("Referral", { exact: true })).toHaveCount(0);
});

for (const width of [1440, 950, 390]) {
  test(`the final codebook rule is reachable at ${width}px`, async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width, height: 900 });
    const taskId = "6ad6f31aedcac0b9fd5ce065";
    const task = { _id: taskId, name: "Scroll fixture", description: "Scroll test", type: "Multiclass", labels: [], columns: ["text"], status: "ready",
      codebook: Array.from({ length: 80 }, (_, index) => `Guideline ${index + 1}`) };
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/getTask/" + taskId)) return route.fulfill({ json: { task } });
      if (path.includes("/get-annotations/")) return route.fulfill({ json: { success: true, annotations: [{ sampleId: 1, source: "guide", sampleContent: { text: "Example" }, aiAnnotation: { label: ["Example"], isCorrect: true } }] } });
      return route.fulfill({ json: { success: true, tasks: [] } });
    });
    await page.goto("/codebook-creation/" + taskId);
    const rules = page.getByRole("region", { name: "Codebook rules" });
    await rules.scrollIntoViewIfNeeded();
    await expect(rules).toBeInViewport();
    expect(await rules.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(500);
    await rules.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(rules.getByText("Guideline 80", { exact: true })).toBeInViewport();
    const add = page.getByRole("button", { name: "Add guideline", exact: true });
    await expect(add).toBeInViewport();
    await add.click();
    await page.getByRole("textbox", { name: "Guideline" }).fill("New review guideline");
    await page.getByRole("button", { name: "Add to pending guidelines" }).click();
    await expect(rules.getByText("New review guideline")).toHaveCount(1);
  });
}
