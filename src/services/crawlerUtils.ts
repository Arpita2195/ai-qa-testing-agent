import crypto from "node:crypto";
import type { Page } from "@playwright/test";
import { isInfrastructureOrCdnPath } from "./urlGuard";
import type { PageElement, ScrapedPage } from "./pageReader";
import { redactSecrets } from "./runner";

export type PageType =
  | "auth"
  | "dashboard"
  | "list_table"
  | "form_editor"
  | "detail_view"
  | "settings"
  | "static"
  | "general";

export interface ElementCounts {
  forms: number;
  inputs: number;
  buttons: number;
  links: number;
  tables: number;
  filters: number;
  searchBars: number;
  pagination: number;
}

export const EMPTY_ELEMENT_COUNTS: ElementCounts = {
  forms: 0,
  inputs: 0,
  buttons: 0,
  links: 0,
  tables: 0,
  filters: 0,
  searchBars: 0,
  pagination: 0,
};

export interface CrawlPageResult {
  id?: string;
  url: string;
  path: string;
  depth: number;
  title: string;
  pageType: PageType;
  elementCounts: ElementCounts;
  domFingerprint: string;
  scrapedPage: ScrapedPage;
  discoveredLinks: string[];
  durationMs: number;
  status: "visited" | "failed" | "skipped";
  error?: string;
}

export interface EvidenceCaptureStats {
  attempted: number;
  persisted: number;
  failed: number;
  skipped: number;
  completenessRate: number;
}

export interface CrawlProgress {
  sessionId: string;
  projectId: string;
  currentUrl: string;
  currentDepth: number;
  pagesCrawled: number;
  pagesQueued: number;
  pagesFailed: number;
  latestPageType?: PageType;
  functionalitiesDiscovered: number;
  evidenceStats?: EvidenceCaptureStats;
}

export interface CrawlOptions {
  maxDepth?: number;
  maxPages?: number;
  maxElementsPerPage?: number;
  timeoutMs?: number;
  resume?: boolean;
  sessionId?: string;
  startPath?: string;
  readOnly?: boolean;
  onProgress?: (progress: CrawlProgress) => void | Promise<void>;
  createdBy?: string;
}

export interface CrawlResult {
  sessionId: string;
  projectId: string;
  baseUrl: string;
  isLoggedIn: boolean;
  totalPagesCrawled: number;
  pages: CrawlPageResult[];
  functionalitiesDiscovered: number;
  durationMs: number;
  status: "completed" | "partial" | "failed";
  error?: string;
  evidenceStats?: EvidenceCaptureStats;
}

export interface CrawledPageRow {
  id: string;
  project_id: string;
  session_id: string | null;
  url: string;
  path: string;
  depth: number;
  status: string;
  title: string | null;
  page_type: PageType;
  element_counts: ElementCounts;
  dom_fingerprint: string | null;
  scraped_data: ScrapedPage | null;
  error_message: string | null;
  duration_ms: number;
  created_at: Date;
  updated_at: Date;
}

export interface CrawlSessionRow {
  id: string;
  project_id: string;
  status: string;
  start_url: string;
  max_depth: number;
  max_pages: number;
  pages_crawled: number;
  pages_failed: number;
  functionalities_discovered: number;
  duration_ms: number;
  error_message: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * Normalizes a URL into canonical representation for crawling deduplication and anti-looping.
 */
export function normalizeCanonicalUrl(rawUrl: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(rawUrl, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }

    const trackingParams = new Set([
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "fbclid",
      "gclid",
      "msclkid",
      "mc_eid",
      "_ga",
      "_gl",
      "ref",
      "source",
      "session_id",
      "token",
      "timestamp",
      "_",
    ]);

    const cleanSearchParams = new URLSearchParams();
    const sortedKeys = Array.from(resolved.searchParams.keys()).sort();
    for (const key of sortedKeys) {
      if (!trackingParams.has(key.toLowerCase())) {
        const vals = resolved.searchParams.getAll(key);
        for (const val of vals) {
          cleanSearchParams.append(key, val);
        }
      }
    }

    let pathname = resolved.pathname;
    if (pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }

    let hash = "";
    if (resolved.hash && (resolved.hash.startsWith("#/") || resolved.hash.startsWith("#!/"))) {
      let hashPath = resolved.hash;
      if (hashPath.length > 3 && hashPath.endsWith("/")) {
        hashPath = hashPath.slice(0, -1);
      }
      hash = hashPath;
    }

    const search = cleanSearchParams.toString();
    const queryPart = search ? `?${search}` : "";
    return `${resolved.protocol}//${resolved.host.toLowerCase()}${pathname}${queryPart}${hash}`;
  } catch {
    return null;
  }
}

/**
 * Validates whether an action or URL is destructive or terminates sessions.
 */
export function isDestructiveActionOrUrl(url: string, text = "", href = ""): boolean {
  const combined = `${url} ${text} ${href}`.toLowerCase();

  if (
    /\b(logout|signout|sign-out|log-out|auth\/logout|session\/destroy|api\/logout)\b/i.test(combined)
  ) {
    return true;
  }

  const destructiveKeywords = [
    "delete",
    "remove",
    "drop",
    "destroy",
    "purge",
    "erase",
    "truncate",
    "pay",
    "purchase",
    "buy",
    "checkout",
    "charge",
    "place order",
    "confirm order",
    "submit payment",
    "cancel subscription",
  ];

  return destructiveKeywords.some((kw) => combined.includes(kw));
}

/**
 * Computes a DOM structure fingerprint (SHA-256) to detect repetitive templates.
 */
export function computeDomFingerprint(
  title: string,
  headings: string[],
  elements: PageElement[],
): string {
  const sortedHeadings = [...headings].sort().join("|");
  const inputsCount = elements.filter(
    (el) => el.tag === "input" || el.tag === "textarea" || el.tag === "select",
  ).length;
  const buttonsCount = elements.filter((el) => el.tag === "button").length;
  const linksCount = elements.filter((el) => el.tag === "a").length;
  const signature = `${title.trim().toLowerCase()}::${sortedHeadings}::in=${inputsCount}:btn=${buttonsCount}:link=${linksCount}`;
  return crypto.createHash("sha256").update(signature).digest("hex");
}

/**
 * Classifies the page type and counts interactive elements.
 */
export function classifyPageType(
  title: string,
  headings: string[],
  elements: PageElement[],
  text: string,
): { pageType: PageType; elementCounts: ElementCounts } {
  const forms = elements.filter((el) => el.tag === "form");
  const inputs = elements.filter(
    (el) => el.tag === "input" || el.tag === "textarea" || el.tag === "select",
  );
  const buttons = elements.filter((el) => el.tag === "button");
  const links = elements.filter((el) => el.tag === "a");
  const passwordInputs = inputs.filter((el) => el.type === "password");

  const lowerTitle = title.toLowerCase();
  const lowerHeadings = headings.map((h) => h.toLowerCase()).join(" ");
  void text;

  const searchBars = inputs.filter(
    (el) =>
      el.type === "search" ||
      /search|query|find/i.test(`${el.name || ""} ${el.placeholder || ""}`),
  ).length;

  const filters = inputs.filter(
    (el) =>
      el.tag === "select" ||
      /filter|sort|category|status/i.test(`${el.name || ""} ${el.placeholder || ""}`),
  ).length;

  const tablesCount =
    elements.filter((el) => el.tag === "table").length ||
    (elements.some((el) => el.selector.includes("table") || el.selector.includes("tbody")) ? 1 : 0);

  const paginationCount = links.filter((el) =>
    /page|pagination|next|prev/i.test(`${el.text} ${el.selector}`),
  ).length;

  const elementCounts: ElementCounts = {
    forms: forms.length,
    inputs: inputs.length,
    buttons: buttons.length,
    links: links.length,
    tables: tablesCount,
    filters,
    searchBars,
    pagination: paginationCount,
  };

  if (
    passwordInputs.length > 0 ||
    /\b(?:log\s*in|sign\s*in|register|signup|sign\s*up|reset\s*password)\b/i.test(`${lowerTitle} ${lowerHeadings}`)
  ) {
    return { pageType: "auth", elementCounts };
  }

  if (
    /\b(?:settings|preferences|account\s*settings|configuration)\b/i.test(`${lowerTitle} ${lowerHeadings}`)
  ) {
    return { pageType: "settings", elementCounts };
  }

  if (
    /\b(?:dashboard|overview|analytics|metrics)\b/i.test(`${lowerTitle} ${lowerHeadings}`) &&
    (buttons.length > 0 || links.length > 3)
  ) {
    return { pageType: "dashboard", elementCounts };
  }

  if (
    tablesCount > 0 ||
    paginationCount > 0 ||
    /\b(?:list|inventory|users|products|orders|items|catalog|table)\b/i.test(`${lowerTitle} ${lowerHeadings}`)
  ) {
    return { pageType: "list_table", elementCounts };
  }

  if (
    forms.length > 0 ||
    (inputs.length >= 2 && buttons.some((b) => /\b(?:save|submit|create|update|add)\b/i.test(b.text)))
  ) {
    return { pageType: "form_editor", elementCounts };
  }

  if (
    /\b(?:details|view\s*item|view\s*order|profile)\b/i.test(`${lowerTitle} ${lowerHeadings}`) ||
    (inputs.length === 0 && buttons.some((b) => /\b(?:edit|back)\b/i.test(b.text)))
  ) {
    return { pageType: "detail_view", elementCounts };
  }

  if (inputs.length === 0 && buttons.length <= 1) {
    return { pageType: "static", elementCounts };
  }

  return { pageType: "general", elementCounts };
}

/**
 * Extracts links from navigation, anchors, and dynamic SPA routes on the current page.
 */
export async function extractPageLinks(page: Page, allowedOrigin: string): Promise<string[]> {
  try {
    const results = await page.evaluate((origin) => {
      const candidates = new Set<string>();

      document.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
        const href = a.getAttribute("href");
        if (href && !href.startsWith("javascript:") && !href.startsWith("mailto:") && !href.startsWith("tel:")) {
          candidates.add(href);
        }
      });

      document.querySelectorAll("[data-nav], [data-href], [routerlink]").forEach((el) => {
        const target =
          el.getAttribute("data-nav") ||
          el.getAttribute("data-href") ||
          el.getAttribute("routerlink");
        if (target) candidates.add(target);
      });

      const navContainers = document.querySelectorAll(
        "nav a[href], aside a[href], header a[href], [role='navigation'] a[href], .sidebar a[href], .menu a[href], .navbar a[href]",
      );
      navContainers.forEach((el) => {
        const href = el.getAttribute("href");
        if (href) candidates.add(href);
      });

      const paginationLinks = document.querySelectorAll(".pagination a[href], [aria-label*='page' i] a[href]");
      paginationLinks.forEach((el) => {
        const href = el.getAttribute("href");
        if (href) candidates.add(href);
      });

      const list: string[] = [];
      for (const href of candidates) {
        try {
          const resolved = new URL(href, window.location.href);
          if (resolved.origin === origin) {
            list.push(resolved.href);
          }
        } catch {}
      }
      return list;
    }, allowedOrigin);
    const validLinks = Array.isArray(results) ? results : [];
    return validLinks.filter((link) => !isInfrastructureOrCdnPath(link));
  } catch {
    return [];
  }
}

/**
 * Scrubs and redacts secrets from ScrapedPage structure before persistence.
 */
export function scrubScrapedData(scraped?: ScrapedPage): ScrapedPage | null {
  if (!scraped) return null;
  return {
    ...scraped,
    title: redactSecrets(scraped.title),
    headings: scraped.headings.map((h) => redactSecrets(h)),
    text: redactSecrets(scraped.text),
    elements: (scraped.elements || []).map((el) => ({
      ...el,
      text: redactSecrets(el.text),
      name: el.name ? redactSecrets(el.name) : undefined,
      placeholder: el.placeholder ? redactSecrets(el.placeholder) : undefined,
      value:
        el.type === "password" || /password|secret|token|auth/i.test(`${el.name || ""} ${el.placeholder || ""}`)
          ? undefined
          : el.value
            ? redactSecrets(el.value)
            : undefined,
    })),
  };
}
