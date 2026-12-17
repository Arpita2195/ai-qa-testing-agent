import type { PageData, PageElement, ScrapedPage } from "../pageReader";
import { isPageIdentityMatch, normalizePageIdentity } from "../../utils/urlPageMatcher";
import type { StateTransitionEvidenceRow } from "./stateTransitionTypes";
import type { AIReviewMetadata } from "./twoStageReviewSchemas";

export interface StepValidationIssue {
  stepIndex: number;
  kind: "syntax" | "selector" | "action" | "evidence" | "assertion";
  message: string;
}

export interface StepValidationInput {
  steps: string[];
  pageData?: PageData | ScrapedPage;
  pagePath?: string;
  appName?: string;
  elements?: PageElement[];
  visibleText?: string[];
  transitions?: StateTransitionEvidenceRow[];
  destinationPages?: Array<PageData | ScrapedPage>;
  category?: string;
}

export interface StepValidationResult {
  valid: boolean;
  invalidSteps: string[];
  issues: StepValidationIssue[];
  syntaxExecutability: boolean;
  selectorExistence: boolean;
  actionValidity: boolean;
  interactedSelectors: string[];
}

export function isGenericAssertion(text: string, appName?: string): boolean {
  const lower = text.trim().toLowerCase();
  if (!lower) return false;
  if (lower === "stockflow") return true;
  if (appName && lower === appName.trim().toLowerCase()) return true;
  return false;
}

function collectTransitionStrings(
  value: unknown,
  texts: string[],
  selectors: Set<string>,
  keyHint = "",
  depth = 0,
): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (/selector/i.test(keyHint)) {
      selectors.add(trimmed);
    } else {
      texts.push(trimmed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 50)) {
      collectTransitionStrings(item, texts, selectors, keyHint, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectTransitionStrings(v, texts, selectors, k, depth + 1);
    }
  }
}

function extractPostActionEvidence(
  interactedSelectors: string[],
  pagePath: string,
  transitions: StateTransitionEvidenceRow[],
  destinationPages: Array<PageData | ScrapedPage>,
): { texts: string[]; selectors: Set<string>; destinationPaths: Set<string> } {
  const texts: string[] = [];
  const selectors = new Set<string>();
  const destinationPaths = new Set<string>();

  const relevant = transitions.filter((t) => {
    if (interactedSelectors.length > 0) {
      if (interactedSelectors.some((sel) => t.trigger_selector === sel || t.trigger_selector.includes(sel))) {
        return true;
      }
    }
    if (pagePath && (t.source_path === pagePath || normalizePageIdentity(t.source_path).pathname === normalizePageIdentity(pagePath).pathname)) {
      return true;
    }
    return interactedSelectors.length === 0 && !pagePath;
  });

  const activeTransitions = relevant.length > 0 ? relevant : transitions;
  const pageByNormPath = new Map<string, PageData | ScrapedPage>();
  for (const dp of destinationPages) {
    const dpPath = "path" in dp ? dp.path : new URL(dp.url).pathname;
    pageByNormPath.set(normalizePageIdentity(dpPath).pathname, dp);
  }

  for (const t of activeTransitions) {
    if (t.destination_path) {
      destinationPaths.add(t.destination_path);
      texts.push(t.destination_path);

      const matchedDestPage = pageByNormPath.get(normalizePageIdentity(t.destination_path).pathname);
      if (matchedDestPage) {
        if (matchedDestPage.title) texts.push(matchedDestPage.title);
        if ("text" in matchedDestPage && matchedDestPage.text) texts.push(matchedDestPage.text);
        if ("headings" in matchedDestPage && Array.isArray(matchedDestPage.headings)) {
          texts.push(...matchedDestPage.headings);
        }
        for (const el of matchedDestPage.elements || []) {
          if (el.text) texts.push(el.text);
          if (el.selector) selectors.add(el.selector);
        }
      }
    }
    if (t.expected_intent) {
      texts.push(t.expected_intent);
    }
    if (t.transition_data && typeof t.transition_data === "object") {
      collectTransitionStrings(t.transition_data, texts, selectors);
    }
  }

  return { texts, selectors, destinationPaths };
}

/**
 * Shared Playwright DSL validator supporting all runner-supported web commands
 * and post-action outcome validation backed by initial DOM, observed state transitions,
 * and crawled destination pages.
 */
export function validateStepsAgainstEvidence(input: StepValidationInput): StepValidationResult {
  const {
    steps,
    pageData,
    appName = "StockFlow",
    transitions = [],
    destinationPages = [],
    category,
  } = input;

  const elements = input.elements || pageData?.elements || [];
  const elementMap = new Map(elements.map((el) => [el.selector, el]));
  const initialSelectors = new Set(elements.map((el) => el.selector));

  const effectivePagePath =
    input.pagePath ||
    (pageData ? ("path" in pageData ? pageData.path : new URL(pageData.url).pathname) : "");

  const headings = pageData && "headings" in pageData && Array.isArray(pageData.headings) ? pageData.headings : [];
  const initialVisibleText = [
    ...(input.visibleText || []),
    ...(pageData
      ? [
          pageData.title,
          "text" in pageData ? pageData.text : "",
          ...headings,
          ...elements.map((el) => el.text || ""),
        ]
      : elements.map((el) => el.text || "")),
  ]
    .map((t) => (t || "").trim())
    .filter(Boolean);

  const issues: StepValidationIssue[] = [];
  const interactedSelectors: string[] = [];
  let syntaxExecutability = true;
  let selectorExistence = true;
  let actionValidity = true;
  let hasInteracted = false;

  const recordIssue = (stepIndex: number, kind: StepValidationIssue["kind"], message: string) => {
    issues.push({ stepIndex, kind, message });
    if (kind === "syntax") syntaxExecutability = false;
    if (kind === "selector") selectorExistence = false;
    if (kind === "action") actionValidity = false;
  };

  for (const [idx, rawStep] of steps.entries()) {
    const step = rawStep.trim();

    if (step.startsWith("goto ")) {
      const targetPath = step.slice("goto ".length).trim();
      if (!targetPath.startsWith("/")) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: goto path must start with "/"`);
        continue;
      }
      if (effectivePagePath && targetPath !== effectivePagePath) {
        const matchesIdentity = pageData ? isPageIdentityMatch(targetPath, pageData) : false;
        const matchesTransitionDest = transitions.some((t) => t.destination_path === targetPath);
        if (!matchesIdentity && !matchesTransitionDest) {
          recordIssue(
            idx,
            "syntax",
            `Step ${idx + 1}: goto path "${targetPath}" does not match page "${effectivePagePath}" (goto path is not present in the page data)`,
          );
        }
      }
      continue;
    }

    if (step.startsWith("click ")) {
      const selector = step.slice("click ".length).trim();
      if (!selector) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: click requires a CSS selector`);
        continue;
      }
      const postEvidence = hasInteracted
        ? extractPostActionEvidence(interactedSelectors, effectivePagePath, transitions, destinationPages)
        : null;
      if (!initialSelectors.has(selector) && !(postEvidence && postEvidence.selectors.has(selector))) {
        recordIssue(idx, "selector", `Step ${idx + 1}: click selector "${selector}" was not found in page evidence`);
      } else {
        const el = elementMap.get(selector);
        if (el && el.tag === "input" && (el.type === "text" || el.type === "search")) {
          recordIssue(
            idx,
            "action",
            `Step ${idx + 1}: clicking text/search input "${selector}" without filling it is incomplete`,
          );
        }
      }
      interactedSelectors.push(selector);
      hasInteracted = true;
      continue;
    }

    if (step.startsWith("fill ")) {
      const rest = step.slice("fill ".length);
      const sep = rest.indexOf("|");
      if (sep === -1) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: fill step is missing delimiter ("|")`);
        continue;
      }
      const selector = rest.slice(0, sep).trim();
      if (!selector) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: fill requires a CSS selector`);
        continue;
      }
      if (!initialSelectors.has(selector)) {
        recordIssue(idx, "selector", `Step ${idx + 1}: fill selector "${selector}" was not found in page evidence`);
      } else {
        const el = elementMap.get(selector);
        if (el && el.tag !== "input" && el.tag !== "textarea" && el.tag !== "select") {
          recordIssue(idx, "action", `Step ${idx + 1}: cannot fill non-input element <${el.tag}> ("${selector}")`);
        }
      }
      interactedSelectors.push(selector);
      hasInteracted = true;
      continue;
    }

    if (step.startsWith("select ")) {
      const rest = step.slice("select ".length);
      const sep = rest.indexOf("|");
      if (sep === -1) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: select step is missing delimiter ("|")`);
        continue;
      }
      const selector = rest.slice(0, sep).trim();
      const option = rest.slice(sep + 1).trim();
      if (!selector || !option) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: select requires a selector and option value`);
        continue;
      }
      if (!initialSelectors.has(selector)) {
        recordIssue(idx, "selector", `Step ${idx + 1}: select selector "${selector}" was not found in page evidence`);
      } else {
        const el = elementMap.get(selector);
        if (el && el.tag && el.tag !== "select") {
          recordIssue(idx, "action", `Step ${idx + 1}: cannot select option on non-select element <${el.tag}> ("${selector}")`);
        } else if (
          el?.options &&
          el.options.length > 0 &&
          (!category || category === "positive")
        ) {
          const lowerOpt = option.toLowerCase();
          const hasOption = el.options.some((opt) => {
            if (typeof opt === "string") {
              return (opt as string).trim().toLowerCase() === lowerOpt;
            }
            return (
              opt.value.trim().toLowerCase() === lowerOpt ||
              opt.text.trim().toLowerCase() === lowerOpt
            );
          });
          if (!hasOption) {
            recordIssue(
              idx,
              "action",
              `Step ${idx + 1}: select option "${option}" is not listed in <select> options for "${selector}"`,
            );
          }
        }
      }
      interactedSelectors.push(selector);
      hasInteracted = true;
      continue;
    }

    if (step.startsWith("check ") || step.startsWith("uncheck ")) {
      const verb = step.startsWith("check ") ? "check" : "uncheck";
      const selector = step.slice(`${verb} `.length).trim();
      if (!selector) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: ${verb} requires a CSS selector`);
        continue;
      }
      if (!initialSelectors.has(selector)) {
        recordIssue(idx, "selector", `Step ${idx + 1}: ${verb} selector "${selector}" was not found in page evidence`);
      } else {
        const el = elementMap.get(selector);
        const roleCheckbox = selector.includes("checkbox") || selector.includes("switch");
        if (el && el.tag && el.tag !== "input" && !roleCheckbox) {
          recordIssue(idx, "action", `Step ${idx + 1}: cannot ${verb} non-input element <${el.tag}> ("${selector}")`);
        } else if (el && el.tag === "input" && el.type && el.type !== "checkbox" && (verb === "uncheck" || el.type !== "radio")) {
          recordIssue(idx, "action", `Step ${idx + 1}: cannot ${verb} input of type "${el.type}" ("${selector}")`);
        }
      }
      interactedSelectors.push(selector);
      hasInteracted = true;
      continue;
    }

    if (step.startsWith("expect invalid ")) {
      const selector = step.slice("expect invalid ".length).trim();
      if (!selector) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: expect invalid requires a CSS selector`);
        continue;
      }
      if (!initialSelectors.has(selector)) {
        recordIssue(idx, "selector", `Step ${idx + 1}: expect invalid selector "${selector}" was not found in page evidence`);
      } else {
        const el = elementMap.get(selector);
        if (el && el.tag && el.tag !== "input" && el.tag !== "select" && el.tag !== "textarea") {
          recordIssue(idx, "action", `Step ${idx + 1}: expect invalid targets non-form control <${el.tag}> ("${selector}")`);
        }
      }
      continue;
    }

    if (step.startsWith("expect visible ") || step.startsWith("expect not visible ")) {
      const prefix = step.startsWith("expect not visible ") ? "expect not visible " : "expect visible ";
      const selector = step.slice(prefix.length).trim();
      if (!selector) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: ${prefix.trim()} requires a CSS selector`);
        continue;
      }
      const postEvidence = hasInteracted
        ? extractPostActionEvidence(interactedSelectors, effectivePagePath, transitions, destinationPages)
        : null;
      const knownSelector =
        initialSelectors.has(selector) ||
        Boolean(postEvidence && postEvidence.selectors.has(selector));
      if (!knownSelector) {
        recordIssue(
          idx,
          "selector",
          `Step ${idx + 1}: ${prefix.trim()} selector "${selector}" was not found in page or transition evidence`,
        );
      }
      continue;
    }

    if (step.startsWith("expect text ")) {
      const text = step.slice("expect text ".length).trim();
      if (!text) {
        recordIssue(idx, "syntax", `Step ${idx + 1}: expect text is empty`);
        continue;
      }
      if (isGenericAssertion(text, appName)) {
        recordIssue(
          idx,
          "assertion",
          `Step ${idx + 1}: generic app name assertion "${text}" is not allowed, must be specific to the page`,
        );
        continue;
      }

      const lowerText = text.toLowerCase();
      const inInitialText = initialVisibleText.some((vt) => vt.toLowerCase().includes(lowerText));

      if (!hasInteracted) {
        if ((initialVisibleText.length > 0 || pageData || elements.length > 0) && !inInitialText) {
          recordIssue(
            idx,
            "evidence",
            `Step ${idx + 1}: expect text "${text}" is not present in visible page text`,
          );
        }
      } else {
        const postEvidence = extractPostActionEvidence(
          interactedSelectors,
          effectivePagePath,
          transitions,
          destinationPages,
        );
        const inPostActionText = postEvidence.texts.some((pt) => pt.toLowerCase().includes(lowerText));
        if (!inInitialText && !inPostActionText) {
          recordIssue(
            idx,
            "evidence",
            `Step ${idx + 1}: expect text "${text}" is not present in initial page or post-action transition evidence`,
          );
        }
      }
      continue;
    }

    recordIssue(idx, "syntax", `Step ${idx + 1}: unsupported step format "${step}"`);
  }

  return {
    valid: issues.length === 0,
    invalidSteps: issues.map((i) => i.message),
    issues,
    syntaxExecutability,
    selectorExistence,
    actionValidity,
    interactedSelectors,
  };
}

export interface PersistenceGateResult {
  accepted: boolean;
  reasons: string[];
}

/**
 * Enforces AI review verdicts, evidence validation, and semantic validation
 * before persisting generated test cases. Keeps AI review status separate from
 * human approval status.
 */
export function evaluateCandidatePersistenceGate(
  aiReviewMetadata: AIReviewMetadata | Record<string, unknown> | undefined,
  options: { hasTransitions?: boolean } = {},
): PersistenceGateResult {
  if (!aiReviewMetadata) {
    return { accepted: true, reasons: [] };
  }

  const meta = aiReviewMetadata as Partial<AIReviewMetadata>;
  const reasons: string[] = [];

  if (meta.verdict === "unsupported") {
    reasons.push(
      `Groq reviewer marked candidate as unsupported${meta.reason ? `: ${meta.reason}` : ""}`,
    );
  } else if (meta.verdict === "redundant") {
    reasons.push(
      `Groq reviewer marked candidate as redundant${meta.reason ? `: ${meta.reason}` : ""}`,
    );
  } else if (meta.verdict === "needs_correction" && !meta.corrections_applied) {
    const issueSummary = meta.issues && meta.issues.length > 0 ? `: ${meta.issues.join("; ")}` : "";
    reasons.push(`Groq reviewer flagged candidate as needing correction without valid applied corrections${issueSummary}`);
  }

  if (meta.evidence_validation && meta.evidence_validation.valid === false) {
    const invalidList = meta.evidence_validation.invalid_steps || [];
    reasons.push(
      invalidList.length > 0
        ? `Evidence validation failed: ${invalidList.join("; ")}`
        : "Evidence validation failed",
    );
  }

  const sem = meta.semantic_validation;
  if (sem) {
    if (sem.selector_existence === false) {
      reasons.push("Semantic validation failed: selector does not exist in observed DOM evidence");
    }
    if (sem.action_validity === false) {
      reasons.push("Semantic validation failed: action is invalid for target element");
    }
    if (sem.syntax_executability === false) {
      reasons.push("Semantic validation failed: step syntax is invalid or unsupported");
    }
    if (sem.support_level === "unsupported") {
      reasons.push("Semantic validation marked candidate unsupported");
    } else if (sem.support_level === "inconclusive") {
      reasons.push("Semantic validation marked candidate inconclusive");
    }

    if (sem.semantic_correctness === false) {
      const noEmpiricalOnly =
        !options.hasTransitions &&
        !sem.evidence_support &&
        (sem.support_level === "partially_supported" || sem.support_level === "review_incomplete") &&
        (sem.issues || []).every((i) =>
          i.includes("No empirical state transition evidence was recorded"),
        );

      if (!noEmpiricalOnly) {
        const issueDetails = sem.issues && sem.issues.length > 0 ? `: ${sem.issues.join("; ")}` : "";
        reasons.push(`Semantic correctness check failed${issueDetails}`);
      }
    }
  }

  return {
    accepted: reasons.length === 0,
    reasons: Array.from(new Set(reasons)),
  };
}
