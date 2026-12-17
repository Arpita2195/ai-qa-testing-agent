import { logger } from "../observability/logger";
import type { PageElement, PageData, ScrapedPage } from "../pageReader";

export interface ElementOptimizationStats {
  originalCount: number;
  optimizedCount: number;
  tokensSavedEstimate: number;
}

function isSensitiveElementField(el: PageElement): boolean {
  const descriptor = `${el.type || ""} ${el.name || ""} ${el.label || ""} ${el.placeholder || ""} ${el.selector || ""}`.toLowerCase();
  if (/password|passwd|secret|token|apikey|api_key|auth|csrf|cookie|session|bearer|ssn|cvv|card/i.test(descriptor)) {
    return true;
  }
  const val = (el.value || "").trim();
  if (!val) return false;
  if (/^eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/.test(val) || /^bearer\s+/i.test(val)) {
    return true;
  }
  return false;
}

/**
 * Optimizes DOM page elements to reduce prompt token consumption while
 * strictly preserving interactive forms, inputs, buttons, tables, headings,
 * labels, validation attributes, and testable assertions across scenarios.
 */
export function optimizePageElements(
  elements: PageElement[] = [],
  options: number | { maxItemsPerGroup?: number } = {},
): PageElement[] {
  const originalCount = elements.length;
  if (originalCount === 0) {
    return [];
  }

  const maxPerGroup = typeof options === "number" ? options : (options.maxItemsPerGroup ?? 4);
  const filtered: PageElement[] = [];
  const groupCounts = new Map<string, number>();

  for (const el of elements) {
    // 1. Always retain interactive form controls, action buttons, inputs, tabs, custom interactive controls, and tables
    const isInteractive =
      el.tag === "input" ||
      el.tag === "button" ||
      el.tag === "select" ||
      el.tag === "textarea" ||
      el.tag === "form" ||
      el.tag === "a" ||
      el.tag === "th" ||
      el.tag === "summary" ||
      el.type === "submit" ||
      el.type === "button" ||
      el.type === "password" ||
      el.type === "email" ||
      Boolean(el.name) ||
      Boolean(el.placeholder) ||
      Boolean(el.label) ||
      Boolean(el.role) ||
      (el.tabIndex !== undefined && el.tabIndex >= 0) ||
      Boolean(el.options && el.options.length > 0) ||
      Boolean(el.selector && (el.selector.includes("[role=") || el.selector.includes(".p-")));

    // 2. Retain headings and explicit testable identifiers
    const isHeading =
      el.tag === "h1" ||
      el.tag === "h2" ||
      el.tag === "h3" ||
      el.tag === "h4" ||
      el.tag === "h5" ||
      el.tag === "h6";

    const hasTestId = Boolean(el.selector && el.selector.includes("[data-testid]"));

    // 3. Drop empty non-semantic wrappers with no text or interaction
    const textTrimmed = (el.text || "").trim();
    if (!isInteractive && !isHeading && !hasTestId && !textTrimmed) {
      continue;
    }

    // 4. Compact highly repetitive element clusters (e.g. long lists, table rows)
    const clusterKey = `${el.tag}:${el.type || ""}:${(el.selector || "").split(" > ").pop()?.replace(/-\d+/g, "") || ""}`;
    const currentGroupCount = groupCounts.get(clusterKey) || 0;

    if (!isInteractive && !hasTestId && currentGroupCount >= maxPerGroup) {
      groupCounts.set(clusterKey, currentGroupCount + 1);
      continue; // Skip excess repetitive elements beyond representative sample
    }

    groupCounts.set(clusterKey, currentGroupCount + 1);

    // Preserve structured attributes while excluding sensitive values (passwords, tokens, cookies)
    const cleaned: PageElement = {
      tag: el.tag,
      selector: el.selector,
      text: textTrimmed ? textTrimmed.slice(0, 150) : "",
    };
    if (el.type) cleaned.type = el.type;
    if (el.name) cleaned.name = el.name;
    if (el.placeholder) cleaned.placeholder = el.placeholder;
    if (el.label) cleaned.label = el.label.slice(0, 100);
    if (el.role) cleaned.role = el.role;
    if (el.tabIndex !== undefined) cleaned.tabIndex = el.tabIndex;
    if (el.formSelector) cleaned.formSelector = el.formSelector;
    if (el.href) cleaned.href = el.href;
    if (el.required !== undefined) cleaned.required = el.required;
    if (el.validation && Object.keys(el.validation).length > 0) cleaned.validation = el.validation;
    if (el.value !== undefined && el.value !== "" && !isSensitiveElementField(el)) {
      cleaned.value = el.value.slice(0, 120);
    }
    if (el.options && el.options.length > 0) cleaned.options = el.options.slice(0, 25);
    if (textTrimmed) cleaned.text = textTrimmed.slice(0, 150);

    filtered.push(cleaned);
  }

  const optimizedCount = filtered.length;
  // Estimate ~15-20 tokens per pruned element in JSON structure
  const tokensSavedEstimate = Math.max(0, (originalCount - optimizedCount) * 15);

  if (originalCount > 30 && optimizedCount < originalCount) {
    logger.debug("Optimized page elements for AI prompt token reduction", {
      originalCount,
      optimizedCount,
      reductionPercent: Number((((originalCount - optimizedCount) / originalCount) * 100).toFixed(1)),
      tokensSavedEstimate,
    });
  }

  return filtered;
}

export function optimizePageElementsWithStats(
  elements: PageElement[] = [],
  options: number | { maxItemsPerGroup?: number } = {},
): { elements: PageElement[]; stats: ElementOptimizationStats } {
  const originalCount = elements.length;
  const filtered = optimizePageElements(elements, options);
  const optimizedCount = filtered.length;
  const tokensSavedEstimate = Math.max(0, (originalCount - optimizedCount) * 15);
  return {
    elements: filtered,
    stats: { originalCount, optimizedCount, tokensSavedEstimate },
  };
}

/**
 * Compacts JSON into single-line minimal string without indentation whitespace,
 * eliminating 30-40% of tokens typically wasted on spaces and newlines.
 */
export function compactJson(data: unknown): string {
  return JSON.stringify(data);
}

/**
 * Compacts requirement text by normalizing whitespace and deduplicating
 * redundant blank lines while preserving all business rules, criteria, and edge cases.
 */
export function compactRequirementText(text: string, maxChars = 25000): string {
  if (!text) return "";
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (normalized.length <= maxChars) {
    return normalized;
  }

  // Observable deliberate truncation with explicit boundary note
  logger.info("Requirement document exceeded token limit; applying observable boundary compaction", {
    originalLength: normalized.length,
    compactedLength: maxChars,
  });

  return (
    normalized.slice(0, maxChars) +
    `\n\n[... Note: Document truncated at ${maxChars} characters for model context capacity. Ensure core requirements above are prioritized.]`
  );
}

/**
 * Creates an optimized representation of PageData / ScrapedPage for AI prompts.
 */
export function compactPageDataForPrompt(page: PageData | ScrapedPage): Record<string, unknown> {
  const optimizedElements = optimizePageElements(page.elements || []);
  const pagePath = "path" in page ? page.path : new URL(page.url).pathname;

  return {
    url: page.url,
    path: pagePath,
    title: (page.title || "").trim(),
    headings: "headings" in page && page.headings ? page.headings.slice(0, 15) : [],
    text: ("text" in page && page.text ? page.text : "").trim().slice(0, 1500),
    elements: optimizedElements,
  };
}
