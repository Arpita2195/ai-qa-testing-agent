import { chromium, type Page } from "@playwright/test";
import { env } from "../config/env";
import { pool } from "../config/db";
import { setupAuthenticatedBrowser } from "./appAuth";
import {
  assertTargetUrlAllowed,
  attachUrlGuardToPage,
  validateTargetUrl,
  isInfrastructureOrCdnPath,
  isErrorPageContent,
} from "./urlGuard";
import {
  executePageStep,
  resolveStepPlaceholders,
  saveRedactedScreenshot,
} from "./runner";
import { waitForRealContent } from "./pageWait";

export { waitForRealContent };

export interface ElementValidationAttributes {
  min?: string;
  max?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

export interface PageElement {
  tag: string;
  text: string;
  selector: string;
  type?: string;
  href?: string;
  name?: string;
  placeholder?: string;
  label?: string;
  value?: string;
  required?: boolean;
  role?: string;
  tabIndex?: number;
  formSelector?: string;
  validation?: ElementValidationAttributes;
  options?: Array<{ text: string; value: string }>;
}

export interface PageData {
  title: string;
  url: string;
  text: string;
  elements: PageElement[];
}

export interface ScrapedPage {
  url: string;
  path: string;
  title: string;
  headings: string[];
  text: string;
  elements: PageElement[];
}

export interface SiteData {
  baseUrl: string;
  isLoggedIn: boolean;
  loginSteps: string[];
  pages: ScrapedPage[];
}

export interface ReadSiteOptions {
  path?: string;
  maxPages?: number;
}

export interface LoginElements {
  email: PageElement;
  password: PageElement;
  submit: PageElement;
}

export function isStockFlowUrl(url: string): boolean {
  if (!env.STOCKFLOW_BASE_URL) return false;
  try {
    return new URL(url).origin === new URL(env.STOCKFLOW_BASE_URL).origin;
  } catch {
    return url.trim().toLowerCase() === env.STOCKFLOW_BASE_URL.trim().toLowerCase();
  }
}

export function findLoginElements(elements: PageElement[]): LoginElements | null {
  const password = elements.find((el) => el.tag === "input" && el.type === "password");
  if (!password) return null;

  const email = elements.find(
    (el) =>
      el.tag === "input" &&
      el.type !== "password" &&
      /email|user|login/.test(`${el.type ?? ""} ${el.text} ${el.name ?? ""} ${el.placeholder ?? ""}`.toLowerCase()),
  );
  if (!email) return null;

  const submit = elements.find(
    (el) =>
      ["button", "input"].includes(el.tag) &&
      (el.type === "submit" || /sign in|log in|login|continue/i.test(`${el.text} ${el.name ?? ""} ${el.placeholder ?? ""}`)),
  );
  if (!submit) return null;

  return { email, password, submit };
}

export interface ExtractPageOptions {
  maxContentElements?: number;
  maxLayoutElements?: number;
  textLimit?: number;
}

function buildDomExtractionScript(config: {
  includeMeta: boolean;
  maxContentElements: number;
  maxLayoutElements: number;
  textLimit: number;
}): string {
  return `(() => {
    const MAX_CONTENT = ${config.maxContentElements};
    const MAX_LAYOUT = ${config.maxLayoutElements};
    const TEXT_LIMIT = ${config.textLimit};
    const INCLUDE_META = ${config.includeMeta ? "true" : "false"};

    function visible(element) {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0
      );
    }

    function selectorFor(element) {
      const tagName = element.tagName.toLowerCase();
      const isUnique = (selector) => {
        try {
          return document.querySelectorAll(selector).length === 1;
        } catch {
          return false;
        }
      };

      if (element instanceof HTMLElement && element.id) {
        const idSelector = "#" + CSS.escape(element.id);
        if (isUnique(idSelector)) {
          return idSelector;
        }
      }

      for (const attribute of ["data-testid", "data-test", "data-qa", "name", "aria-label", "placeholder", "role"]) {
        const value = element.getAttribute(attribute);
        if (!value) continue;
        const candidate = tagName + "[" + attribute + "=" + JSON.stringify(value) + "]";
        if (isUnique(candidate)) return candidate;
      }

      if (element instanceof HTMLAnchorElement && element.getAttribute("href")) {
        const candidate = "a[href=" + JSON.stringify(element.getAttribute("href")) + "]";
        if (isUnique(candidate)) return candidate;
      }

      if (
        (element instanceof HTMLInputElement || element instanceof HTMLButtonElement) &&
        element.type
      ) {
        const candidate = tagName + "[type=" + JSON.stringify(element.type) + "]";
        if (isUnique(candidate)) return candidate;
      }

      if (element.classList && element.classList.length > 0) {
        for (const cls of Array.from(element.classList)) {
          if (!cls.startsWith("ng-") && !cls.startsWith("p-element") && cls.length > 2) {
            const candidate = tagName + "." + CSS.escape(cls);
            if (isUnique(candidate)) return candidate;
          }
        }
      }

      const parts = [];
      let current = element;
      while (current && current !== document.documentElement) {
        const currentTag = current.tagName.toLowerCase();
        const siblings = current.parentElement
          ? Array.from(current.parentElement.children).filter(
              (sibling) => sibling.tagName === current.tagName,
            )
          : [];
        const index = siblings.indexOf(current) + 1;
        parts.unshift(currentTag + ":nth-of-type(" + index + ")");
        current = current.parentElement;
      }

      return parts.join(" > ");
    }

    function isLayoutNav(el) {
      return Boolean(
        el.closest("aside, nav, header, footer, .sidebar, .navbar, .menu, app-sidebar, app-header")
      );
    }

    function isCustomInteractive(el) {
      const tag = el.tagName.toLowerCase();
      if (tag !== "div" && tag !== "span") return true;
      const role = el.getAttribute("role");
      const tabIdx = el.getAttribute("tabindex");
      const hasOnClick = el.hasAttribute("onclick");
      const editable = el.getAttribute("contenteditable") === "true";
      const interactiveRoles = new Set([
        "button", "tab", "combobox", "listbox", "checkbox",
        "switch", "menuitem", "option", "radio", "link", "textbox",
      ]);
      if (hasOnClick || editable || (role && interactiveRoles.has(role)) || (tabIdx !== null && tabIdx !== "-1")) {
        return true;
      }
      const style = window.getComputedStyle(el);
      if (style.cursor === "pointer") {
        const hasChildInteractive = Boolean(el.querySelector("a, button, input, select, textarea"));
        const ownText = (el.textContent || "").trim();
        return !hasChildInteractive && ownText.length > 0 && ownText.length <= 80;
      }
      return false;
    }

    function interactionPriority(el) {
      const tag = el.tagName.toLowerCase();
      if (tag === "input" || tag === "select" || tag === "textarea" || tag === "form") return 100;
      if (tag === "button" || tag === "summary" || el.getAttribute("role") === "button" || el.getAttribute("role") === "tab") return 80;
      if (el.getAttribute("role") || el.hasAttribute("onclick") || el.hasAttribute("tabindex")) return 60;
      if (tag === "table" || tag === "th") return 50;
      return 30;
    }

    function getLabelForElement(el) {
      if (el instanceof HTMLElement && el.id) {
        try {
          const explicit = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (explicit && explicit.textContent?.trim()) {
            return explicit.textContent.trim();
          }
        } catch {}
      }
      const wrappingLabel = el.closest("label");
      if (wrappingLabel && wrappingLabel.textContent?.trim()) {
        return wrappingLabel.textContent.trim();
      }
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const labelEl = document.getElementById(labelledBy);
        if (labelEl && labelEl.textContent?.trim()) {
          return labelEl.textContent.trim();
        }
      }
      return undefined;
    }

    function isSensitiveField(el, rawVal) {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "password" || type === "hidden") return true;
      const descriptor = [
        el.getAttribute("name") || "",
        el.id || "",
        el.getAttribute("autocomplete") || "",
        el.getAttribute("placeholder") || "",
      ].join(" ").toLowerCase();
      if (/password|passwd|secret|token|apikey|api_key|auth|csrf|cookie|session|bearer|ssn|cvv|card/.test(descriptor)) {
        return true;
      }
      if (rawVal && (/^eyJ[a-zA-Z0-9_-]+\\./.test(rawVal) || /^bearer\\s+/i.test(rawVal))) {
        return true;
      }
      return false;
    }

    const rawElements = Array.from(
      document.querySelectorAll(
        "a, button, input, form, select, textarea, table, summary, [role='button'], [role='tab'], [role='combobox'], [role='listbox'], [role='checkbox'], [role='switch'], [role='menuitem'], [role='option'], [role='radio'], [role='link'], [role='textbox'], [onclick], [tabindex]:not([tabindex='-1']), [contenteditable='true'], div, span, th"
      ),
    ).filter((el) => visible(el) && isCustomInteractive(el));

    const deduplicated = [];
    const seenSelectors = new Set();
    for (const el of rawElements) {
      const sel = selectorFor(el);
      if (seenSelectors.has(sel)) continue;
      seenSelectors.add(sel);
      deduplicated.push({ el, sel, layout: isLayoutNav(el), priority: interactionPriority(el) });
    }

    const contentBucket = deduplicated
      .filter((item) => !item.layout)
      .sort((a, b) => b.priority - a.priority)
      .slice(0, MAX_CONTENT);
    const layoutBucket = deduplicated
      .filter((item) => item.layout)
      .sort((a, b) => b.priority - a.priority)
      .slice(0, MAX_LAYOUT);

    const prioritizedItems = [...contentBucket, ...layoutBucket];

    const elements = prioritizedItems.map(({ el: element, sel }) => {
      const tag = element.tagName.toLowerCase();
      const label = getLabelForElement(element);
      let text = "";
      if (tag === "th") {
        text = element.textContent?.trim() || "";
      } else if (tag === "table") {
        const ths = Array.from(element.querySelectorAll("th, [role='columnheader']"))
          .map((th) => th.textContent?.trim())
          .filter(Boolean);
        text = ths.length > 0 ? "Columns: " + ths.join(", ") : (element.textContent?.trim() || "").slice(0, 100);
      } else {
        text =
          element.getAttribute("aria-label")?.trim() ||
          element.getAttribute("title")?.trim() ||
          element.textContent?.trim() ||
          label ||
          element.getAttribute("placeholder")?.trim() ||
          element.getAttribute("name")?.trim() ||
          "";
      }

      const options = element instanceof HTMLSelectElement
        ? Array.from(element.options).map((option) => ({
            text: option.textContent?.trim() ?? "",
            value: option.value,
          }))
        : undefined;

      const rawVal = (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
        ? element.value
        : undefined;
      const safeVal = rawVal !== undefined && rawVal !== "" && !isSensitiveField(element, rawVal)
        ? rawVal.slice(0, 120)
        : undefined;

      const validation = {};
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        if (element.min) validation.min = element.min;
        if (element.max) validation.max = element.max;
        if (element.minLength > 0) validation.minLength = element.minLength;
        if (element.maxLength > 0 && element.maxLength < 524288) validation.maxLength = element.maxLength;
        if (element.pattern) validation.pattern = element.pattern;
      }

      const parentForm = tag !== "form" ? element.closest("form") : null;
      const formSelector = parentForm ? selectorFor(parentForm) : undefined;
      const role = element.getAttribute("role") ?? undefined;
      const tabAttr = element.getAttribute("tabindex");
      const tabIndex = tabAttr !== null && Number.isFinite(Number(tabAttr)) ? Number(tabAttr) : undefined;

      return {
        tag,
        text: text.slice(0, 120),
        selector: sel,
        type: element.getAttribute("type") ?? undefined,
        href: element instanceof HTMLAnchorElement ? element.href : undefined,
        name: element.getAttribute("name") ?? undefined,
        placeholder: element.getAttribute("placeholder") ?? undefined,
        label: label ? label.slice(0, 100) : undefined,
        value: safeVal,
        required: element instanceof HTMLInputElement ||
          element instanceof HTMLSelectElement ||
          element instanceof HTMLTextAreaElement
          ? element.required
          : undefined,
        role,
        tabIndex,
        formSelector,
        validation: Object.keys(validation).length > 0 ? validation : undefined,
        options,
      };
    });

    const pageText = (document.body?.innerText ?? "").trim().slice(0, TEXT_LIMIT);

    if (!INCLUDE_META) {
      return {
        title: document.title,
        url: window.location.href,
        text: pageText,
        elements,
      };
    }

    const headings = Array.from(
      document.querySelectorAll("h1, h2, h3, h4, h5, h6"),
    )
      .filter(visible)
      .map((h) => h.textContent?.trim() ?? "")
      .filter(Boolean);

    const parsed = new URL(window.location.href);
    return {
      url: window.location.href,
      path: parsed.pathname,
      title: document.title,
      headings,
      text: pageText,
      elements,
    };
  })()`;
}

export async function extractScrapedPage(
  page: Page,
  options: ExtractPageOptions = {},
): Promise<ScrapedPage> {
  const maxContentElements =
    options.maxContentElements ??
    (Number(process.env.CRAWLER_MAX_CONTENT_ELEMENTS) || 120);
  const maxLayoutElements =
    options.maxLayoutElements ??
    (Number(process.env.CRAWLER_MAX_LAYOUT_ELEMENTS) || 30);
  const textLimit = options.textLimit ?? 4000;

  return await page.evaluate<ScrapedPage>(
    buildDomExtractionScript({
      includeMeta: true,
      maxContentElements,
      maxLayoutElements,
      textLimit,
    }),
  );
}

export async function performStockFlowLogin(
  page: Page,
  baseUrl: string,
): Promise<{ loginSteps: string[]; authenticatedSteps: string[] }> {
  if (!isStockFlowUrl(baseUrl) || !env.STOCKFLOW_TEST_EMAIL || !env.STOCKFLOW_TEST_PASSWORD) {
    throw new Error(
      "Login required but test credentials are missing or login failed. Check the test credentials in .env",
    );
  }

  const initialData = await extractScrapedPage(page);
  const loginElements = findLoginElements(initialData.elements);
  if (!loginElements) {
    throw new Error(
      "Login required but test credentials are missing or login failed. Check the test credentials in .env",
    );
  }

  const { email, password, submit } = loginElements;
  const loginSteps = [
    `fill ${email.selector} | {{STOCKFLOW_TEST_EMAIL}}`,
    `fill ${password.selector} | {{STOCKFLOW_TEST_PASSWORD}}`,
    `click ${submit.selector}`,
  ];
  const authenticatedSteps = [...loginSteps, `expect not visible ${password.selector}`];

  try {
    await page.locator(email.selector).fill(env.STOCKFLOW_TEST_EMAIL);
    await page.locator(password.selector).fill(env.STOCKFLOW_TEST_PASSWORD);
    await page.locator(submit.selector).click();

    await page.locator(password.selector).waitFor({ state: "hidden", timeout: 30000 });

    const visiblePasswordCount = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('input[type="password"]')).filter((el) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return (
          style.visibility !== "hidden" &&
          style.display !== "none" &&
          rect.width > 0 &&
          rect.height > 0
        );
      }).length;
    });
    if (visiblePasswordCount > 0) {
      throw new Error("Password input still visible");
    }

    await waitForRealContent(page, 15000);
  } catch {
    throw new Error(
      "Login required but test credentials are missing or login failed. Check the test credentials in .env",
    );
  }

  return { loginSteps, authenticatedSteps };
}

async function findNavigationLinks(page: Page, allowedOrigin: string): Promise<string[]> {
  const rawLinks = await page.evaluate((origin) => {
    const selectors = [
      "aside a[href]",
      "header a[href]",
      "nav a[href]",
      '[role="navigation"] a[href]',
      '[aria-label*="menu" i] a[href]',
      '[aria-label*="navigation" i] a[href]',
      ".sidebar a[href]",
      ".menu a[href]",
      ".nav a[href]",
      ".navbar a[href]",
    ];

    const found = new Set<HTMLAnchorElement>();
    for (const selector of selectors) {
      document.querySelectorAll<HTMLAnchorElement>(selector).forEach((el) => found.add(el));
    }

    if (found.size === 0) {
      document.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((el) => found.add(el));
    }

    const destructiveKeywords = [
      "delete",
      "remove",
      "pay",
      "purchase",
      "logout",
      "log-out",
      "signout",
      "sign-out",
      "confirm",
      "submit",
    ];

    const results: string[] = [];
    for (const a of found) {
      const href = a.getAttribute("href");
      if (!href || href.startsWith("#") || href.startsWith("javascript:") || href.startsWith("mailto:")) {
        continue;
      }

      try {
        const resolved = new URL(href, window.location.href);
        if (resolved.origin !== origin) continue;

        const normalizedHref = resolved.origin + resolved.pathname;
        const text = (a.textContent ?? "").toLowerCase();
        const fullCheck = `${text} ${href.toLowerCase()}`;

        const isDestructive =
          destructiveKeywords.some((word) => fullCheck.includes(word)) ||
          /\b(?:place|make|confirm|submit)\s*order\b/i.test(text);
        if (isDestructive) continue;

        if (!results.includes(normalizedHref)) {
          results.push(normalizedHref);
        }
      } catch {
        // invalid URL
      }
    }
    return results;
  }, allowedOrigin);
  return (rawLinks || []).filter((link) => !isInfrastructureOrCdnPath(link));
}

export async function readSite(
  projectOrUrl: string | { id: string; base_url: string; name?: string },
  options: ReadSiteOptions = {},
): Promise<SiteData> {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });
  const startTime = Date.now();
  // Keep synchronous page reading within 25s so the full request (read + AI generation) finishes under the 60s reverse proxy limit
  const TOTAL_TIMEOUT_MS = 25000;

  try {
    let baseUrl: string;
    let projectId: string | undefined;

    if (typeof projectOrUrl === "string") {
      baseUrl = projectOrUrl;
      try {
        const found = await pool.query<{ id: string }>(
          "SELECT id FROM projects WHERE base_url = $1 OR base_url = $2 LIMIT 1",
          [baseUrl, baseUrl.replace(/\/+$/, "")],
        );
        if (found.rowCount && found.rows[0]) {
          projectId = found.rows[0].id;
        }
      } catch {}
    } else {
      baseUrl = projectOrUrl.base_url;
      projectId = projectOrUrl.id;
    }

    await assertTargetUrlAllowed(baseUrl);

    let setupResult;
    if (projectId) {
      setupResult = await setupAuthenticatedBrowser(browser, projectId, baseUrl);
    } else {
      const context = await browser.newContext();
      const page = await context.newPage();
      attachUrlGuardToPage(page);
      await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      await waitForRealContent(page, 30000);

      const passwordLocator = page.locator('input[type="password"]');
      const hasPasswordInput =
        (await passwordLocator.count()) > 0 && (await passwordLocator.first().isVisible());

      let isLoggedIn = false;
      let loginSteps: string[] = [];

      if (hasPasswordInput) {
        const credentialsAvailable =
          isStockFlowUrl(baseUrl) &&
          Boolean(env.STOCKFLOW_TEST_EMAIL) &&
          Boolean(env.STOCKFLOW_TEST_PASSWORD);

        if (!credentialsAvailable) {
          throw new Error(
            "This app needs a login. Add test credentials or log in manually on the project page.",
          );
        }

        const loginResult = await performStockFlowLogin(page, baseUrl);
        isLoggedIn = true;
        loginSteps = loginResult.authenticatedSteps;
      }

      setupResult = { context, page, isLoggedIn, loginSteps, usedSession: false };
    }

    const { page, isLoggedIn, loginSteps } = setupResult;
    page.setDefaultTimeout(30000);

    if (options.path && options.path.trim()) {
      let requestedPath = options.path.trim();
      if (!requestedPath.startsWith("/") && !requestedPath.startsWith("http://") && !requestedPath.startsWith("https://")) {
        requestedPath = "/" + requestedPath;
      }
      const targetUrl = new URL(requestedPath, baseUrl).toString();
      await assertTargetUrlAllowed(targetUrl);
      if (page.url() !== targetUrl) {
        const resp = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        if (resp && typeof resp.status === "function" && resp.status() >= 400) {
          throw new Error(`Target page "${targetUrl}" failed with HTTP ${resp.status()}`);
        }
        await waitForRealContent(page, 30000);
      }
      const scraped = await extractScrapedPage(page);
      const isExplicitLoginRequest = /\b(login|signin|sign-in|auth)\b/i.test(requestedPath);
      if (!isLoggedIn && !isExplicitLoginRequest && (/\b(login|signin|sign-in)\b/i.test(scraped.path) || page.url().includes("returnUrl="))) {
        throw new Error(
          `Target page "${targetUrl}" redirected to login (${scraped.url}). Authentication is required to access this page. Please ensure valid credentials or a manual login session are saved for this project.`,
        );
      }
      if (isErrorPageContent(scraped.title, scraped.headings, scraped.text)) {
        const errorDetail =
          scraped.headings.find((h) => /not found|404|error|denied|forbidden|oops/i.test(h)) ||
          (scraped.path.includes("not-found") ? "404 Page Not Found" : scraped.title);
        throw new Error(
          `Target page "${targetUrl}" does not exist on this application (loaded "${errorDetail}"). Please provide a valid page route (e.g. /inventory) or leave the field blank to generate tests for the application.`,
        );
      }
      return {
        baseUrl,
        isLoggedIn,
        loginSteps,
        pages: [scraped],
      };
    }

    const pages: ScrapedPage[] = [];
    const visitedUrls = new Set<string>();

    const landingPage = await extractScrapedPage(page);
    if (!isErrorPageContent(landingPage.title, landingPage.headings, landingPage.text) && !isInfrastructureOrCdnPath(landingPage.path)) {
      pages.push(landingPage);
    }
    const normalizedLanding = landingPage.url.split("#")[0].split("?")[0];
    visitedUrls.add(normalizedLanding);

    const origin = new URL(page.url()).origin;
    const navLinks = await findNavigationLinks(page, origin);

    for (const linkUrl of navLinks) {
      if (pages.length >= 5) break;
      if (Date.now() - startTime >= TOTAL_TIMEOUT_MS) break;

      const normalized = linkUrl.split("#")[0].split("?")[0];
      if (visitedUrls.has(normalized)) continue;
      visitedUrls.add(normalized);

      if (isInfrastructureOrCdnPath(linkUrl)) continue;

      const guard = await validateTargetUrl(linkUrl);
      if (!guard.valid) continue;

      try {
        const resp = await page.goto(linkUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        if (resp && typeof resp.status === "function" && resp.status() >= 400) continue;
        await waitForRealContent(page, 30000);
        const subPage = await extractScrapedPage(page);
        if (isErrorPageContent(subPage.title, subPage.headings, subPage.text) || isInfrastructureOrCdnPath(subPage.path)) {
          continue;
        }
        pages.push(subPage);
      } catch (err) {
        console.warn(`Failed to read link page ${linkUrl}:`, err instanceof Error ? err.message : String(err));
      }
    }

    return {
      baseUrl,
      isLoggedIn,
      loginSteps,
      pages,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function readPage(url: string, steps: string[] = []): Promise<PageData> {
  await assertTargetUrlAllowed(url);
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage();
    attachUrlGuardToPage(page);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await waitForRealContent(page, 30000);
    for (const step of steps) {
      await executePageStep(page, url, resolveStepPlaceholders(step));
    }
    await waitForRealContent(page, 30000);

    return await page.evaluate<PageData>(
      buildDomExtractionScript({
        includeMeta: false,
        maxContentElements: Number(process.env.CRAWLER_MAX_CONTENT_ELEMENTS) || 100,
        maxLayoutElements: 20,
        textLimit: 4000,
      }),
    );
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function savePageScreenshot(url: string): Promise<string> {
  await assertTargetUrlAllowed(url);
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const page = await browser.newPage();
    attachUrlGuardToPage(page);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    return await saveRedactedScreenshot(page);
  } finally {
    await browser.close().catch(() => {});
  }
}
