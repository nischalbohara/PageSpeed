import fs from "node:fs";
import path from "node:path";
import { v2 as cloudinary } from "cloudinary";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const SCREENSHOTS_DIR = path.join(process.cwd(), "fixtures", "screenshots");
const CSV_PATH = path.join(process.cwd(), "reports", "pagespeed-ui.csv");

// Core Web Vitals taken from the "Discover what your real users are
// experiencing" section (Chrome UX Report, latest 28-day period). The
// Lighthouse "Diagnose performance issues" section is lab-only and is no
// longer used for these metrics.
const METRICS = [
  ["fcp", "First Contentful Paint"],
  ["lcp", "Largest Contentful Paint"],
  ["inp", "Interaction to Next Paint"],
  ["cls", "Cumulative Layout Shift"],
  ["ttfb", "Time to First Byte"],
];

const scoreColumns = (device) =>
  [
    `${device} Performance`,
    `${device} Accessibility`,
    `${device} Best Practices`,
    `${device} SEO`,
    ...METRICS.map(([, label]) => `${device} ${label}`),
  ].join(",");

const CSV_HEADER = [
  "Page",
  "URL",
  scoreColumns("Desktop"),
  scoreColumns("Mobile"),
  "Mobile Screenshot",
  "Desktop Screenshot",
].join(",");

function sanitizeName(name) {
  return name.replace(/[^a-z0-9]/gi, "_").toLowerCase();
}

async function runPageSpeedTest(page, url, name) {
  const outputDir = path.join(SCREENSHOTS_DIR, sanitizeName(name));
  fs.mkdirSync(outputDir, { recursive: true });

  await page.goto("https://pagespeed.web.dev/", {
    waitUntil: "domcontentloaded",
    timeout: 10_000,
  });
  await dismissCookieBanner(page, 4_000);

  const urlInput = await page.waitForSelector(
    'input[type="url"], input[placeholder*="Enter"], input[aria-label*="URL"], #url-field',
    { timeout: 15_000 },
  );
  await urlInput.fill(url);
  await urlInput.press("Enter");

  await waitForLighthouseData(page);

  const { mobile, desktop } = await scrapeScores(page);

  const mobileScreenshot = await captureTab(
    page,
    "Mobile",
    path.join(outputDir, `${sanitizeName(name)}_mobile.png`),
  );
  const desktopScreenshot = await captureTab(
    page,
    "Desktop",
    path.join(outputDir, `${sanitizeName(name)}_desktop.png`),
  );

  appendRow({
    name,
    url,
    mobile,
    desktop,
    screenshots: { mobile: mobileScreenshot, desktop: desktopScreenshot },
  });
}

async function waitForLighthouseData(page, timeoutMs = 240_000) {
  await page.waitForFunction(
    () => {
      const w = window;
      const mobileReady =
        w.__LIGHTHOUSE_MOBILE_JSON__?.categories?.performance?.score != null;
      const desktopReady =
        w.__LIGHTHOUSE_DESKTOP_JSON__?.categories?.performance?.score != null;
      if (mobileReady && desktopReady) return true;

      // Bail early on a visible error instead of burning the full timeout
      const error =
        document.querySelector(".ErrorMessage") ||
        document.querySelector('[class*="error-message"]');
      return Boolean(error && error.offsetParent !== null);
    },
    { timeout: timeoutMs, polling: 2000 },
  );
}

async function scrapeScores(page) {
  const emptyMetrics = {
    fcp: "N/A",
    lcp: "N/A",
    inp: "N/A",
    cls: "N/A",
    ttfb: "N/A",
  };
  const fallback = {
    performance: "N/A",
    accessibility: "N/A",
    bestPractices: "N/A",
    seo: "N/A",
    metrics: { ...emptyMetrics },
  };

  try {
    const scraped = await page.evaluate(() => {
      const w = window;

      // Category scores still come from the Lighthouse (lab) result.
      const extractScores = (data) => {
        if (!data?.categories) return null;
        const score = (key) =>
          Math.round((data.categories[key]?.score ?? 0) * 100).toString();
        return {
          performance: score("performance"),
          accessibility: score("accessibility"),
          bestPractices: score("best-practices"),
          seo: score("seo"),
        };
      };

      // Metrics are read from the field-data section ("Discover what your real
      // users are experiencing" → latest 28-day period), NOT the Lighthouse
      // "Diagnose performance issues" lab section.
      const FIELD_LABELS = {
        fcp: "First Contentful Paint (FCP)",
        lcp: "Largest Contentful Paint (LCP)",
        inp: "Interaction to Next Paint (INP)",
        cls: "Cumulative Layout Shift (CLS)",
        ttfb: "Time to First Byte (TTFB)",
      };

      const readFieldPanel = (panel) => {
        const leaves = Array.from(panel.querySelectorAll("*")).filter(
          (el) => el.children.length === 0,
        );

        return Object.fromEntries(
          Object.entries(FIELD_LABELS).map(([key, label]) => {
            const labelEl = leaves.find(
              (el) => el.textContent.trim() === label,
            );
            if (!labelEl) return [key, "N/A"];

            // The label sits inside span > a; its card is the grandparent and
            // the first non-label text leaf within the card is the value.
            const card = labelEl.parentElement?.parentElement;
            const valueEl = card
              ? Array.from(card.querySelectorAll("*")).find(
                  (el) =>
                    el.children.length === 0 &&
                    el.textContent.trim() &&
                    el.textContent.trim() !== label,
                )
              : null;

            return [key, valueEl?.textContent.trim() || "N/A"];
          }),
        );
      };

      const fieldMetrics = (device) => {
        const panel = Array.from(
          document.querySelectorAll('[role="tabpanel"]'),
        ).find((p) =>
          (p.getAttribute("aria-labelledby") || "")
            .toLowerCase()
            .includes(device),
        );
        return panel ? readFieldPanel(panel) : null;
      };

      return {
        mobile: {
          scores: extractScores(w.__LIGHTHOUSE_MOBILE_JSON__),
          metrics: fieldMetrics("mobile"),
        },
        desktop: {
          scores: extractScores(w.__LIGHTHOUSE_DESKTOP_JSON__),
          metrics: fieldMetrics("desktop"),
        },
      };
    });

    const merge = (part) => ({
      ...fallback,
      ...(part?.scores ?? {}),
      metrics: part?.metrics ?? { ...emptyMetrics },
    });

    return {
      mobile: merge(scraped?.mobile),
      desktop: merge(scraped?.desktop),
    };
  } catch (e) {
    console.warn(`Could not scrape scores: ${e.message}`);
    return { mobile: fallback, desktop: fallback };
  }
}

async function dismissCookieBanner(page, timeoutMs = 2_000) {
  const acceptBtn = page
    .locator(
      'button:has-text("Ok, Got it"), button:has-text("Accept all"), button:has-text("Reject all")',
    )
    .first();

  const visible = await acceptBtn
    .waitFor({ state: "visible", timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);
  if (!visible) return;

  await acceptBtn.click({ timeout: 3_000 }).catch(() => {});
  await acceptBtn.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
}

async function captureTab(page, tabName, screenshotPath) {
  const tab = page.locator(`[role="tab"]:has-text("${tabName}")`).first();
  await tab.click();
  await page
    .waitForFunction(
      (name) => {
        const target = Array.from(
          document.querySelectorAll('[role="tab"]'),
        ).find((t) => t.textContent?.includes(name));
        return target?.getAttribute("aria-selected") === "true";
      },
      tabName,
      { timeout: 5_000 },
    )
    .catch(() => {}); // non-fatal — screenshot whatever is visible

  await dismissCookieBanner(page);
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.screenshot({ path: screenshotPath, fullPage: true });

  const upload = await cloudinary.uploader.upload(screenshotPath, {
    folder: "FoundEnergyPages-test",
    public_id: path.basename(screenshotPath, ".png"),
  });
  return upload.secure_url;
}

function appendRow(result) {
  fs.mkdirSync(path.dirname(CSV_PATH), { recursive: true });
  if (!fs.existsSync(CSV_PATH)) {
    fs.writeFileSync(CSV_PATH, CSV_HEADER + "\n", "utf-8");
  }

  const values = (report) => [
    report.performance,
    report.accessibility,
    report.bestPractices,
    report.seo,
    ...METRICS.map(
      ([key]) => `"${(report.metrics[key] ?? "N/A").replace(/"/g, "")}"`,
    ),
  ];

  const row = [
    `"${result.name}"`,
    `"${result.url}"`,
    ...values(result.desktop),
    ...values(result.mobile),
    `"${result.screenshots.mobile}"`,
    `"${result.screenshots.desktop}"`,
  ].join(",");

  fs.appendFileSync(CSV_PATH, row + "\n", "utf-8");
}

export { sanitizeName, runPageSpeedTest };
