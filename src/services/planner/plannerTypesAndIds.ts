import { createHash } from "node:crypto";
import type { PageElement } from "../pageReader";

export interface DiscoveredFunctionality {
  id: string;
  projectId: string;
  name: string;
  category: "authentication" | "crud" | "search_filter" | "navigation" | "data_display" | "general";
  pageUrl: string;
  pagePath: string;
  elements: PageElement[];
  interactionDetails: {
    formSelector?: string;
    submitSelector?: string;
    inputSelectors?: string[];
    actionType?: string;
    headings?: string[];
    actionButtons?: Array<{ text: string; selector: string }>;
    tabs?: Array<{ text: string; selector: string }>;
    columnHeaders?: string[];
    tableSelector?: string;
  };
  status: "discovered" | "in_progress" | "completed" | "failed";
}

export interface PlannedScenario {
  id?: string;
  scenarioId: string;
  functionalityId: string;
  projectId: string;
  title: string;
  description: string;
  category: "positive" | "negative" | "boundary" | "edge_case";
  priority: "critical" | "high" | "medium" | "low";
  expectedBehavior: string;
  status: "planned" | "generated" | "failed" | "skipped";
  testCaseId?: string | null;
}

export interface CoverageReport {
  projectId: string;
  totalFunctionalities: number;
  totalScenariosPlanned: number;
  totalScenariosGenerated: number;
  totalScenariosMissing: number;
  overallCoveragePercent: number;
  byCategory: {
    positive: { planned: number; generated: number; percent: number };
    negative: { planned: number; generated: number; percent: number };
    boundary: { planned: number; generated: number; percent: number };
    edge_case: { planned: number; generated: number; percent: number };
  };
}

/**
 * Normalizes a title or path into a concise URL-safe slug for backward compatibility and human readability.
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20)
    .toUpperCase() || "FUNC";
}

export function normalizeFunctionalityName(name: string): string {
  return (name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Generates a deterministic PostgreSQL-compatible UUID from projectId, normalized pagePath,
 * category, and normalized functionality name so repeated non-resume crawls/runs resolve
 * to the exact same functionality_inventory ID without merging genuinely distinct features.
 */
export function generateFunctionalityId(
  projectId: string,
  pagePath: string,
  category: string,
  name: string,
): string {
  const normPath = (pagePath || "/").trim().toLowerCase() || "/";
  const normCat = (category || "general").trim().toLowerCase();
  const normName = normalizeFunctionalityName(name);
  const digest = createHash("sha256")
    .update(`${projectId}|${normPath}|${normCat}|${normName}`)
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Normalizes a URL page path into a concise alphanumeric slug for scenario identification.
 */
export function slugifyPagePath(path: string): string {
  const cleanPath = (path || "/").trim();
  if (cleanPath === "" || cleanPath === "/") return "ROOT";
  return cleanPath
    .replace(/^\/+|\/+$/g, "")
    .replace(/[?=&]+/g, "-")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .toUpperCase()
    .slice(0, 24) || "PAGE";
}

/**
 * Generates a deterministic, collision-resistant scenario ID.
 */
export function generateScenarioId(
  func: DiscoveredFunctionality,
  scenarioCategory: "positive" | "negative" | "boundary" | "edge_case" | "POS" | "NEG" | "BND" | "EDG",
  index: number,
): string {
  const catCodeMap: Record<string, string> = {
    positive: "POS",
    negative: "NEG",
    boundary: "BND",
    edge_case: "EDG",
    POS: "POS",
    NEG: "NEG",
    BND: "BND",
    EDG: "EDG",
  };
  const catCode = catCodeMap[scenarioCategory] || "POS";

  const funcCategoryMap: Record<string, string> = {
    authentication: "AUTH",
    search_filter: "SEARCH",
    crud: "FORM",
    navigation: "NAV",
    data_display: "VIEW",
    general: "GEN",
  };
  const funcCatCode = funcCategoryMap[func.category] || "GEN";
  const pathSlug = slugifyPagePath(func.pagePath);

  const signatureInput = `${(func.pagePath || "/").trim().toLowerCase()}|${func.category || "general"}|${(func.name || "").trim().toLowerCase()}`;
  const sigHash = createHash("sha256").update(signatureInput).digest("hex").slice(0, 8).toUpperCase();

  const indexStr = String(index).padStart(2, "0");
  return `SCEN-${funcCatCode}-${pathSlug}-${sigHash}-${catCode}-${indexStr}`;
}
