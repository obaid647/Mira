import { expect, test } from '@playwright/test';

const routes = [
  ['/', 'Mira handles the calls and your business keeps moving.'],
  ['/privacy', 'Privacy Policy'],
  ['/terms', 'Terms of Service'],
];

for (const [path, heading] of routes) {
  test(path + ' serves the public template', async ({ request, page }) => {
    expect((await request.head(path)).status()).toBe(200);
    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    await expect(page).toHaveTitle(path === '/' ? 'Mira | AI Receptionist for Canadian Businesses' : heading + ' | Mira');
    await expect(page.locator('h1')).toHaveText(heading);
    await expect(page.locator('a[href^="mailto:contact.mirahq@gmail.com?subject="]').first()).toBeVisible();
    const origin = process.env.PUBLIC_SITE_ORIGIN;
    const canonical = page.locator('link[rel="canonical"]');
    if (origin) {
      await expect(canonical).toHaveAttribute('href', new URL(path, origin).href);
    } else {
      await expect(canonical).toHaveCount(0);
    }
    const stylesheet = await page.locator('link[rel="stylesheet"]').first().getAttribute('href');
    expect((await request.get(stylesheet!)).status()).toBe(200);
    await expect(page.locator('footer')).toContainText(String(new Date().getUTCFullYear()));
    await expect(page.locator('footer nav[aria-label="Legal"] a')).toHaveCount(2);
    if (path === '/') {
      await expect(page.locator('main section')).toHaveCount(9);
      for (const id of ['features', 'how-it-works', 'contact', 'faq']) {
        await page.locator(`a[href="/#${id}"]`).first().click();
        await expect(page.locator('#' + id)).toBeInViewport();
      }
    } else {
      await expect(page.locator('article h2')).toHaveCount(path === '/privacy' ? 17 : 32);
      await expect(page.locator('time[datetime="2026-12-29"]')).toHaveCount(2);
    }
  });
}

test.use({ javaScriptEnabled: false });

for (const width of [320, 768, 1440]) {
  test(`navigation without JavaScript at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    for (const [path, heading] of routes) {
      await page.locator(`nav a[href="${path}"]`).click();
      await expect(page).toHaveURL(path);
      expect((await page.reload())?.status()).toBe(200);
      await expect(page.locator('h1')).toHaveText(heading);

      expect(await page.locator('body').evaluate(body => body.scrollWidth)).toBeLessThanOrEqual(width);
      await page.keyboard.press('Tab');
      await expect(page.locator('.skip')).toBeFocused();
      await expect(page.locator('.skip')).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Enter');
      await expect(page.locator('main')).toBeFocused();
    }
  });
}
