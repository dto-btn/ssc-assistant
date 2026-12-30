import { test, expect } from "@playwright/test";

for (const language of ["en", "fr"] as const) {
  test(`shows the ${language} callback status before the application loads`, async ({ page, context }) => {
    await context.addCookies([{
      name: "lang_setting",
      value: language,
      url: "http://localhost:4173",
    }]);

    let releaseScript!: () => void;
    const scriptBlocked = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    await page.route("**/src/index.tsx", async (route) => {
      await scriptBlocked;
      await route.abort();
    });

    try {
      await page.goto("/suggest-callback?suggestionContextId=test", { waitUntil: "commit" });
      const status = page.getByRole("status");
      await expect(status).toBeVisible();
      await expect(status).toHaveAttribute("lang", language);
      await expect(status).toHaveText(language === "fr"
        ? "Chargement de votre suggestion..."
        : "Loading your suggestion...");
      const position = await status.evaluate((element) => {
        const spinner = element.children[0].getBoundingClientRect();
        const message = element.children[1].getBoundingClientRect();
        return {
          x: (spinner.left + message.right) / 2,
          y: (message.top + message.bottom) / 2,
          viewportX: window.innerWidth / 2,
          viewportY: window.innerHeight / 2,
        };
      });
      expect(Math.abs(position.x - position.viewportX)).toBeLessThan(4);
      expect(position.y).toBeCloseTo(position.viewportY, 0);
    } finally {
      releaseScript();
    }
  });
}

test("does not show the callback status on other routes", async ({ page }) => {
  await page.route("**/src/index.tsx", (route) => route.abort());
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("status")).toHaveCount(0);
});
