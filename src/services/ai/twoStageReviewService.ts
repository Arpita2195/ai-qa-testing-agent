import crypto from "node:crypto";
import { pool } from "../../config/db";
import { env } from "../../config/env";
import { redactSecrets } from "../runner";
import { calculateEstimatedCostUsd } from "./pricing";
import { getAIProvider } from "./providerFactory";
import { AIProviderError, type AIProvider, type AIProviderType } from "./types";
import { generateAiCacheKey, getAiResponseCache, setAiResponseCache } from "./aiCacheService";
import {
  reserveAiBudget,
  reconcileAiBudgetReservation,
  releaseAiBudgetReservation,
  markReservationUncertain,
  startReservationHeartbeat,
  isConfirmedProviderFailure,
} from "./aiBudgetService";
import {
  type CandidateTestCase,
  type GroqReviewOutput,
  type AIReviewMetadata,
  type SemanticValidation,
  candidateTestCaseSchema,
  groqReviewOutputSchema,
} from "./twoStageReviewSchemas";
import {
  getDecryptedProjectAiConfig,
  getDefaultReviewModelForProvider,
  getEnvApiKeyForProvider,
} from "./projectAiConfigService";
import type { PageData, ScrapedPage, PageElement } from "../pageReader";
import { StateTransitionEvidenceRow } from "./stateTransitionTypes";
import { validateCandidateSemanticEvidence } from "./semanticEvidenceValidator";
import { validateStepsAgainstEvidence } from "./stepEvidenceValidator";

export interface EvidenceContext {
  source: "crawler_dom" | "requirements_doc";
  appName?: string;
  page?: PageData | ScrapedPage;
  pages?: (PageData | ScrapedPage)[];
  functionalityName?: string;
  pagePath?: string;
  elements?: PageElement[];
  visibleText?: string[];
  requirementText?: string;
  transitions?: StateTransitionEvidenceRow[];
}

export interface ReviewBatchInput {
  projectId: string;
  candidates: Array<{
    title: string;
    description?: string;
    steps: string[];
    expected_result: string;
    category?: "positive" | "negative" | "boundary" | "edge_case" | string;
    priority?: "critical" | "high" | "medium" | "low" | string;
    scenario_id?: string;
    functionality_id?: string;
    preconditions?: string;
    test_data?: Record<string, unknown>;
  }>;
  evidence: EvidenceContext;
  actorId?: string;
  reviewerProviderInstance?: AIProvider;
  skipCache?: boolean;
}

function buildFallbackReviewResult(params: {
  candidate: CandidateTestCase;
  evidenceSource: "crawler_dom" | "requirements_doc";
  preAudit?: { valid: boolean; invalidSteps: string[] };
  semanticValidation?: SemanticValidation;
  reviewStatus: "skipped" | "incomplete";
  verdict: "skipped" | "error";
  reviewerProvider: AIProviderType;
  reviewerModel: string;
  reason: string;
  reviewError?: string;
  extraIssues?: string[];
  unsupportedSuggestions?: string[];
  fallbackToPrimary?: boolean;
}): ReviewedCandidateResult {
  const { candidate: c, preAudit, semanticValidation: sem } = params;
  const issues = params.extraIssues ?? preAudit?.invalidSteps ?? [];

  return {
    candidate_id: c.candidate_id,
    title: c.title,
    description: c.description,
    steps: c.steps,
    expected_result: c.expected_result,
    category: c.category,
    priority: c.priority,
    scenario_id: c.scenario_id,
    functionality_id: c.functionality_id,
    preconditions: c.preconditions,
    test_data: c.test_data,
    ai_review_metadata: {
      review_status: params.reviewStatus,
      reviewer_provider: params.reviewerProvider,
      reviewer_model: params.reviewerModel,
      reviewed_at: new Date().toISOString(),
      verdict: params.verdict,
      issues,
      reason: params.reason,
      ...(params.reviewError ? { review_error: params.reviewError } : {}),
      corrections_applied: false,
      ...(params.fallbackToPrimary !== undefined ? { fallback_to_primary: params.fallbackToPrimary } : {}),
      evidence_validation: preAudit
        ? {
            source: params.evidenceSource,
            valid: preAudit.valid,
            invalid_steps: preAudit.invalidSteps,
            unsupported_suggestions: params.unsupportedSuggestions ?? [],
          }
        : undefined,
      semantic_validation: sem
        ? params.reviewStatus === "incomplete"
          ? { ...sem, support_level: "review_incomplete" }
          : sem
        : undefined,
    },
  };
}

export interface ReviewedCandidateResult {
  candidate_id: string;
  title: string;
  description: string;
  steps: string[];
  expected_result: string;
  category: "positive" | "negative" | "boundary" | "edge_case";
  priority: "critical" | "high" | "medium" | "low";
  scenario_id?: string;
  functionality_id?: string;
  preconditions?: string;
  test_data?: Record<string, unknown>;
  ai_review_metadata: AIReviewMetadata;
}

/**
 * Validates browser automation steps against crawler DOM evidence and observed state transitions.
 * Ensures selectors exist, actions match element types, and assertions are supported by pre/post-action evidence.
 */
export function validateStepsAgainstDomEvidence(
  steps: string[],
  evidence: EvidenceContext,
  category?: string,
): { valid: boolean; invalidSteps: string[] } {
  const result = validateStepsAgainstEvidence({
    steps,
    pageData: evidence.page,
    pagePath: evidence.pagePath,
    appName: evidence.appName,
    elements: evidence.elements || evidence.page?.elements,
    visibleText: evidence.visibleText,
    transitions: evidence.transitions,
    destinationPages: evidence.pages,
    category,
  });

  return {
    valid: result.valid,
    invalidSteps: result.invalidSteps,
  };
}

function validateRequirementsCorrection(
  correctedSteps: string[],
  correctedExpectedResult: string,
  evidence: EvidenceContext,
): { valid: boolean; invalidSteps: string[] } {
  const invalidSteps: string[] = [];
  if (!correctedSteps || correctedSteps.length === 0) {
    return { valid: false, invalidSteps: ["Corrected steps list cannot be empty"] };
  }

  const dslPattern =
    /^(goto|click|fill|select|check|uncheck|expect text|expect visible|expect not visible|expect invalid)\b/i;
  const usesDsl = correctedSteps.some((s) => dslPattern.test(s.trim()));

  for (const [idx, rawStep] of correctedSteps.entries()) {
    const step = rawStep.trim();
    if (!step) {
      invalidSteps.push(`Step ${idx + 1}: corrected step is empty`);
      continue;
    }
    if (/submitted without errors|works properly|functions as expected/i.test(step)) {
      invalidSteps.push(`Step ${idx + 1}: vague assertion "${step}" is not allowed`);
    }
  }

  if (usesDsl) {
    const dslCheck = validateStepsAgainstEvidence({
      steps: correctedSteps,
      pageData: evidence.page,
      pagePath: evidence.pagePath,
      appName: evidence.appName || "Application",
      elements: evidence.elements || evidence.page?.elements || [],
      visibleText: evidence.visibleText,
      transitions: evidence.transitions,
      destinationPages: evidence.pages,
    });
    if ((evidence.elements && evidence.elements.length > 0) || (evidence.page?.elements && evidence.page.elements.length > 0)) {
      invalidSteps.push(...dslCheck.invalidSteps);
    } else {
      invalidSteps.push(
        ...dslCheck.issues
          .filter((i) => i.kind === "syntax" || i.kind === "assertion")
          .map((i) => i.message),
      );
    }
  }

  const expTrimmed = correctedExpectedResult.trim();
  if (!expTrimmed || /submitted without errors|works properly/i.test(expTrimmed)) {
    invalidSteps.push(`Corrected expected_result "${correctedExpectedResult}" is vague or empty`);
  }

  return {
    valid: invalidSteps.length === 0,
    invalidSteps: Array.from(new Set(invalidSteps)),
  };
}

/**
 * Assigns stable unique candidate IDs to raw candidate test cases.
 */
function assignStableCandidateIds(
  rawCandidates: ReviewBatchInput["candidates"],
): CandidateTestCase[] {
  return rawCandidates.map((c) => {
    const candidateId = `cand_${crypto.randomUUID()}`;
    const category = (["positive", "negative", "boundary", "edge_case"].includes(c.category || "")
      ? c.category
      : "positive") as "positive" | "negative" | "boundary" | "edge_case";
    const priority = (["critical", "high", "medium", "low"].includes(c.priority || "")
      ? c.priority
      : "medium") as "critical" | "high" | "medium" | "low";

    return candidateTestCaseSchema.parse({
      candidate_id: candidateId,
      title: c.title,
      description: c.description || "",
      steps: c.steps,
      expected_result: c.expected_result,
      category,
      priority,
      scenario_id: c.scenario_id,
      functionality_id: c.functionality_id,
      preconditions: c.preconditions,
      test_data: c.test_data,
      original_steps: [...c.steps],
    });
  });
}

/**
 * Builds the Groq review prompt with strict anti-hallucination mandate and structured evidence.
 */
function buildGroqReviewPrompt(
  candidates: CandidateTestCase[],
  evidence: EvidenceContext,
): { systemInstruction: string; userPrompt: string } {
  const systemInstruction = `You are a Senior QA Automation Auditor reviewing candidate test cases generated by an AI assistant.
Your responsibility is to strictly audit each test case against provided application evidence.

AUDIT CRITERIA:
1. Evidence Verification: Test steps MUST interact ONLY with selectors and text documented in the provided evidence.
2. Grammar and Syntax: Browser steps must use ONLY:
   - "goto /path"
   - "click <css selector>"
   - "fill <css selector> | <value>"
   - "select <css selector> | <option>"
   - "check <css selector>"
   - "uncheck <css selector>"
   - "expect text <specific visible text>"
   - "expect visible <css selector>"
   - "expect not visible <css selector>"
   - "expect invalid <css selector>"
3. Assertion Strength: Reject vague assertions ("submitted without errors", generic app names like "${evidence.appName || "Application"}"). Require specific state assertions.
4. Completeness & Gaps: Identify missing negative, boundary, or edge-case tests.
5. Anti-Hallucination Mandate: Do NOT invent application features, selectors, or behaviors that are not supported by the evidence. Any proposed missing scenario MUST include an evidence_anchor.
6. Evidence Support Mandate: Test case assertions MUST be supported by observed destination state or transitions. An action cannot be assumed to succeed if observed transition outcome is unverified or error. A redirect alone does NOT prove login. Observed positive transitions do NOT prove negative or edge behavior.

RETURN FORMAT:
You MUST respond with valid JSON matching this schema:
{
  "candidate_reviews": [
    {
      "candidate_id": "<must match the exact candidate_id provided>",
      "verdict": "approved" | "needs_correction" | "redundant" | "unsupported",
      "issues": ["string description of issues found"],
      "reason": "explanation of review judgment",
      "confidence": 0.0 to 1.0,
      "corrected_title": "optional improved title",
      "corrected_steps": ["optional corrected steps using ONLY evidence selectors"],
      "corrected_expected_result": "optional improved assertion",
      "corrected_category": "positive" | "negative" | "boundary" | "edge_case",
      "corrected_priority": "critical" | "high" | "medium" | "low"
    }
  ],
  "missing_scenarios": [
    {
      "title": "description of missing scenario",
      "category": "negative" | "boundary" | "edge_case",
      "priority": "critical" | "high" | "medium" | "low",
      "evidence_anchor": "exact selector or text from evidence this is based on",
      "reason": "why this scenario is necessary"
    }
  ],
  "summary": "brief summary of review findings"
}`;

  let evidenceSection = "";
  if (evidence.source === "crawler_dom") {
    const elements = (evidence.elements || evidence.page?.elements || []).map((el) => ({
      tag: el.tag,
      selector: el.selector,
      text: (el.text || "").slice(0, 80),
      type: el.type,
      name: el.name,
      placeholder: el.placeholder,
      label: el.label,
      role: el.role,
      required: el.required,
      href: el.href,
      validation: el.validation,
      options: el.options?.slice(0, 20),
    }));
    const pageHeadings = evidence.page && "headings" in evidence.page ? evidence.page.headings : [];
    const pageBodyText =
      evidence.page && "text" in evidence.page && evidence.page.text
        ? evidence.page.text.trim().slice(0, 1500)
        : "";
    evidenceSection = `SOURCE: Crawled DOM Evidence
Feature/Page: ${evidence.functionalityName || evidence.pagePath || "Application Page"}
Path: ${evidence.pagePath || ""}
Available Page Elements:
${JSON.stringify(elements, null, 2)}
Visible Page Headings/Texts:
${JSON.stringify(evidence.visibleText || pageHeadings, null, 2)}${pageBodyText ? `\nVisible Page Body Text Excerpt:\n${JSON.stringify(pageBodyText)}` : ""}`;

    if (evidence.transitions && evidence.transitions.length > 0) {
      const sanitizedTransitions = evidence.transitions.slice(0, 10).map((t) => ({
        action_type: t.action_type,
        trigger_selector: t.trigger_selector,
        source_path: t.source_path,
        destination_path: t.destination_path,
        navigation_scope: t.navigation_scope,
        auth_state: t.auth_state_at_observation,
        outcome_status: t.outcome_status,
        expected_intent: t.expected_intent,
        transition_data: t.transition_data,
      }));
      evidenceSection += `\n\nObserved State Transition Evidence:\n${JSON.stringify(sanitizedTransitions, null, 2)}`;
    }
  } else {
    evidenceSection = `SOURCE: Requirements Specification Document
Requirements Text:
${(evidence.requirementText || "").slice(0, 6000)}`;
  }

  const candidatePayload = candidates.map((c) => ({
    candidate_id: c.candidate_id,
    title: c.title,
    description: c.description,
    category: c.category,
    priority: c.priority,
    steps: c.steps,
    expected_result: c.expected_result,
    scenario_id: c.scenario_id,
  }));

  const userPrompt = `Audit the following candidate test cases against the verified evidence:

<APPLICATION_EVIDENCE>
${redactSecrets(evidenceSection)}
</APPLICATION_EVIDENCE>

<CANDIDATE_TEST_CASES>
${JSON.stringify(candidatePayload, null, 2)}
</CANDIDATE_TEST_CASES>

Provide your review in structured JSON format.`;

  return { systemInstruction, userPrompt };
}

/**
 * Reviews a batch of candidate test cases using Groq independent reviewer.
 * Enforces strict budget reservations, evidence validation, stable ID mapping,
 * and graceful fallback to primary candidates on review errors.
 */
export async function reviewCandidateBatch(
  input: ReviewBatchInput,
): Promise<ReviewedCandidateResult[]> {
  const { projectId, evidence, actorId } = input;

  // 1. Assign stable unique candidate IDs
  const candidates = assignStableCandidateIds(input.candidates);
  if (candidates.length === 0) {
    return [];
  }

  // 2. Safeguard 1: Pre-audit original Gemini-generated test steps against crawler evidence
  const preAuditMap = new Map<string, { valid: boolean; invalidSteps: string[] }>();
  if (evidence.source === "crawler_dom") {
    for (const c of candidates) {
      const audit = validateStepsAgainstDomEvidence(c.steps, evidence, c.category);
      preAuditMap.set(c.candidate_id, audit);
    }
  }

  // 2b. Safeguard 2: Semantic Evidence Validation against empirical state transitions
  const semanticValidationMap = new Map<string, SemanticValidation>();
  for (const c of candidates) {
    const sem = validateCandidateSemanticEvidence(c, evidence, evidence.transitions || []);
    semanticValidationMap.set(c.candidate_id, sem);
  }

  // 3. Check project AI configuration to verify two_stage_review_enabled
  const config = await getDecryptedProjectAiConfig(projectId);
  const twoStageEnabled = Boolean(config?.twoStageReviewEnabled);
  const reviewProvider: AIProviderType = config?.reviewProvider || "groq";
  const reviewModel = config?.reviewModel?.trim() || getDefaultReviewModelForProvider(reviewProvider);

  // If two-stage review is not enabled, mark as skipped and return primary candidates
  if (!twoStageEnabled) {
    return candidates.map((c) =>
      buildFallbackReviewResult({
        candidate: c,
        evidenceSource: evidence.source,
        preAudit: preAuditMap.get(c.candidate_id),
        semanticValidation: semanticValidationMap.get(c.candidate_id),
        reviewStatus: "skipped",
        verdict: "skipped",
        reviewerProvider: reviewProvider,
        reviewerModel: reviewModel,
        reason: "Two-stage AI review is not enabled for this project",
      }),
    );
  }

  // 4. Resolve configured reviewer provider & credentials (no silent provider fallback)
  const reviewerApiKey =
    reviewProvider === "ollama"
      ? undefined
      : config?.reviewerApiKey || getEnvApiKeyForProvider(reviewProvider);
  const reviewBaseUrl =
    reviewProvider === "ollama"
      ? config?.reviewBaseUrl || process.env.OLLAMA_BASE_URL || env.OLLAMA_BASE_URL || "http://127.0.0.1:11434"
      : undefined;

  if (!input.reviewerProviderInstance && reviewProvider !== "ollama" && !reviewerApiKey) {
    return candidates.map((c) =>
      buildFallbackReviewResult({
        candidate: c,
        evidenceSource: evidence.source,
        preAudit: preAuditMap.get(c.candidate_id),
        semanticValidation: semanticValidationMap.get(c.candidate_id),
        reviewStatus: "incomplete",
        verdict: "skipped",
        reviewerProvider: reviewProvider,
        reviewerModel: reviewModel,
        reason: `${reviewProvider} reviewer API key is not configured`,
        reviewError: `Missing ${reviewProvider} reviewer credentials`,
        fallbackToPrimary: true,
      }),
    );
  }

  // 5. Build prompt and calculate budget reservation via unified provider pricing
  const { systemInstruction, userPrompt } = buildGroqReviewPrompt(candidates, evidence);
  const fullPromptLength = systemInstruction.length + userPrompt.length;
  const estimatedPromptTokens = Math.ceil((fullPromptLength / 4) * 1.25);
  const maxOutputTokens = 4096;
  const estimatedTokens = Math.min(estimatedPromptTokens + maxOutputTokens, 12000);
  const estimatedCompletionTokens = 1024;
  const estimatedCostUsd = calculateEstimatedCostUsd(
    reviewModel,
    estimatedPromptTokens,
    estimatedCompletionTokens,
    reviewProvider,
  );

  // Check review response cache before reserving budget (when enabled & cacheable)
  const normalizedReviewPromptForCache = JSON.stringify({
    systemInstruction,
    evidence: userPrompt.split("<CANDIDATE_TEST_CASES>")[0],
    candidates: candidates.map((c) => ({
      title: c.title,
      steps: c.steps,
      expected_result: c.expected_result,
      category: c.category,
      priority: c.priority,
    })),
  });
  const reviewCacheKey = generateAiCacheKey({
    projectId,
    provider: reviewProvider,
    model: reviewModel,
    feature: "two_stage_review",
    prompt: normalizedReviewPromptForCache,
    responseFormat: "json",
    temperature: 0.1,
    maxOutputTokens,
  });

  let reviewerOutput: GroqReviewOutput | null = null;
  let reviewerError: string | undefined;

  if (!input.skipCache) {
    try {
      const cached = await getAiResponseCache(projectId, reviewCacheKey);
      if (cached) {
        const parsedCached = JSON.parse(cached.text);
        const validatedCached = groqReviewOutputSchema.safeParse(parsedCached);
        if (validatedCached.success) {
          reviewerOutput = validatedCached.data;
        }
      }
    } catch {
      // Cache miss or non-JSON cache entry; proceed cleanly to provider
    }
  }

  if (!reviewerOutput) {
    const reservation = await reserveAiBudget(projectId, {
      provider: reviewProvider,
      model: reviewModel,
      estimatedTokens,
      estimatedPromptTokens,
      estimatedCompletionTokens,
      estimatedCostUsd,
      feature: "two_stage_review",
      actorId,
    });

    const heartbeat = startReservationHeartbeat(reservation.id, reservation.ownerToken, 45000, 300);

    try {
      const providerInstance =
        input.reviewerProviderInstance ??
        getAIProvider(reviewProvider, {
          apiKey: reviewerApiKey,
          model: reviewModel,
          baseUrl: reviewBaseUrl,
          timeoutMs: 60000,
        });

      const genResult = await providerInstance.generateText({
        systemInstruction,
        prompt: userPrompt,
        responseFormat: "json",
        maxOutputTokens,
        temperature: 0.1,
        model: reviewModel,
      });

      const responseContent = genResult.text || "";
      const promptTokens = genResult.promptTokens ?? estimatedPromptTokens;
      const completionTokens = genResult.completionTokens ?? Math.ceil(responseContent.length / 4);
      const cachedTokens = genResult.cachedTokens ?? 0;
      const actualCostUsd = calculateEstimatedCostUsd(
        reviewModel,
        promptTokens,
        completionTokens,
        reviewProvider,
        cachedTokens,
      );

      // Reconcile budget and log separate two_stage_review telemetry under actual provider/model
      await reconcileAiBudgetReservation(
        reservation.id,
        {
          promptTokens,
          completionTokens,
          cachedTokens,
          estimatedCostUsd: actualCostUsd,
          model: reviewModel,
          provider: reviewProvider,
          feature: "two_stage_review",
          durationMs: genResult.durationMs || 0,
          createdBy: actorId,
        },
        reservation.ownerToken,
      );

      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(responseContent);
      } catch {
        throw new Error(`${reviewProvider} reviewer returned invalid JSON in review response`);
      }

      const validated = groqReviewOutputSchema.safeParse(parsedRaw);
      if (!validated.success) {
        throw new Error(
          `${reviewProvider} review output schema validation failed: ${validated.error.issues.map((i) => i.message).join(", ")}`,
        );
      }

      reviewerOutput = validated.data;

      if (!input.skipCache && responseContent.trim()) {
        await setAiResponseCache({
          projectId,
          cacheKey: reviewCacheKey,
          provider: reviewProvider,
          model: reviewModel,
          feature: "two_stage_review",
          prompt: normalizedReviewPromptForCache,
          responseText: responseContent,
          promptTokens,
          completionTokens,
          estimatedCostUsd: actualCostUsd,
        });
      }
    } catch (err) {
      const rawError = err instanceof Error ? err.message : String(err);
      const origMessage =
        err instanceof AIProviderError &&
        typeof (err.originalError as { message?: unknown } | undefined)?.message === "string"
          ? (err.originalError as { message: string }).message
          : undefined;
      reviewerError = redactSecrets(
        origMessage && !rawError.includes(origMessage)
          ? `${rawError}: ${origMessage}`
          : rawError,
      );
      if (isConfirmedProviderFailure(err)) {
        await releaseAiBudgetReservation(reservation.id, reservation.ownerToken);
      } else {
        await markReservationUncertain(reservation.id, reviewerError, reservation.ownerToken);
      }
    } finally {
      heartbeat.stop();
    }
  }

  // 6. Handle reviewer failure / timeout (never silently switch reviewer providers)
  if (!reviewerOutput) {
    return candidates.map((c) =>
      buildFallbackReviewResult({
        candidate: c,
        evidenceSource: evidence.source,
        preAudit: preAuditMap.get(c.candidate_id),
        semanticValidation: semanticValidationMap.get(c.candidate_id),
        reviewStatus: "incomplete",
        verdict: "error",
        reviewerProvider: reviewProvider,
        reviewerModel: reviewModel,
        reason: `Independent ${reviewProvider} review failed or timed out`,
        reviewError: reviewerError || `Unknown ${reviewProvider} reviewer error`,
        fallbackToPrimary: true,
      }),
    );
  }

  // 7. Process reviewer output and apply evidence-supported corrections
  const reviewMap = new Map<string, GroqReviewOutput["candidate_reviews"][number]>();
  for (const cr of reviewerOutput.candidate_reviews) {
    reviewMap.set(cr.candidate_id, cr);
  }

  // Audit missing scenarios from reviewer: filter out unanchored hallucinations
  const unsupportedSuggestions: string[] = [];
  for (const ms of reviewerOutput.missing_scenarios) {
    if (evidence.source === "crawler_dom") {
      const elements = evidence.elements || evidence.page?.elements || [];
      const anchorExists = elements.some(
        (el) => el.selector === ms.evidence_anchor || (el.text && el.text.includes(ms.evidence_anchor)),
      );
      if (!anchorExists) {
        unsupportedSuggestions.push(
          `Groq suggested missing scenario "${ms.title}" but evidence anchor "${ms.evidence_anchor}" was not found in crawler evidence`,
        );
      }
    } else {
      const reqText = evidence.requirementText || "";
      if (!reqText.includes(ms.evidence_anchor)) {
        unsupportedSuggestions.push(
          `Groq suggested missing scenario "${ms.title}" but evidence anchor "${ms.evidence_anchor}" was not found in requirements text`,
        );
      }
    }
  }

  const results: ReviewedCandidateResult[] = [];

  for (const c of candidates) {
    const cr = reviewMap.get(c.candidate_id);
    const preAudit = preAuditMap.get(c.candidate_id);

    if (!cr) {
      // Reviewer omitted this candidate from review response
      results.push(
        buildFallbackReviewResult({
          candidate: c,
          evidenceSource: evidence.source,
          preAudit,
          semanticValidation: semanticValidationMap.get(c.candidate_id),
          reviewStatus: "incomplete",
          verdict: "error",
          reviewerProvider: reviewProvider,
          reviewerModel: reviewModel,
          reason: "Reviewer omitted this candidate from its response",
          extraIssues: ["Omitted from reviewer output"],
          unsupportedSuggestions,
          fallbackToPrimary: true,
        }),
      );
      continue;
    }

    // Check if Groq proposed corrections
    let finalTitle = c.title;
    let finalSteps = c.steps;
    let finalExpectedResult = c.expected_result;
    let finalCategory = c.category;
    let finalPriority = c.priority;
    let correctionsApplied = false;
    let correctionRejectionReason: string | undefined;

    if (cr.verdict === "needs_correction" && cr.corrected_steps && cr.corrected_steps.length > 0) {
      if (evidence.source === "crawler_dom") {
        // Validate Groq's corrected steps against crawler DOM evidence
        const correctionAudit = validateStepsAgainstDomEvidence(
          cr.corrected_steps,
          evidence,
          cr.corrected_category || c.category,
        );
        if (correctionAudit.valid) {
          finalTitle = cr.corrected_title || c.title;
          finalSteps = cr.corrected_steps;
          finalExpectedResult = cr.corrected_expected_result || c.expected_result;
          if (cr.corrected_category) finalCategory = cr.corrected_category;
          if (cr.corrected_priority) finalPriority = cr.corrected_priority;
          correctionsApplied = true;
        } else {
          correctionRejectionReason = `Groq corrections rejected: ${correctionAudit.invalidSteps.join("; ")}`;
        }
      } else {
        // Validate requirements-doc corrections strictly (syntax, vague assertions, DSL if present)
        const reqCorrectionAudit = validateRequirementsCorrection(
          cr.corrected_steps,
          cr.corrected_expected_result || c.expected_result,
          evidence,
        );
        if (reqCorrectionAudit.valid) {
          finalTitle = cr.corrected_title || c.title;
          finalSteps = cr.corrected_steps;
          finalExpectedResult = cr.corrected_expected_result || c.expected_result;
          if (cr.corrected_category) finalCategory = cr.corrected_category;
          if (cr.corrected_priority) finalPriority = cr.corrected_priority;
          correctionsApplied = true;
        } else {
          correctionRejectionReason = `Groq corrections rejected: ${reqCorrectionAudit.invalidSteps.join("; ")}`;
        }
      }
    }

    const issues = [...cr.issues];
    if (correctionRejectionReason) {
      issues.push(correctionRejectionReason);
    }
    if (preAudit && !preAudit.valid) {
      issues.push(...preAudit.invalidSteps);
    }

    let finalSem = semanticValidationMap.get(c.candidate_id);
    if (correctionsApplied) {
      finalSem = validateCandidateSemanticEvidence(
        {
          ...c,
          title: finalTitle,
          steps: finalSteps,
          expected_result: finalExpectedResult,
          category: finalCategory,
          priority: finalPriority,
        },
        evidence,
        evidence.transitions || []
      );
    }
    if (cr.verdict === "unsupported" && finalSem) {
      finalSem = {
        ...finalSem,
        support_level: "unsupported",
      };
    }

    results.push({
      candidate_id: c.candidate_id,
      title: finalTitle,
      description: c.description,
      steps: finalSteps,
      expected_result: finalExpectedResult,
      category: finalCategory,
      priority: finalPriority,
      scenario_id: c.scenario_id,
      functionality_id: c.functionality_id,
      preconditions: c.preconditions,
      test_data: c.test_data,
      ai_review_metadata: {
        review_status: "reviewed",
        reviewer_provider: reviewProvider,
        reviewer_model: reviewModel,
        reviewed_at: new Date().toISOString(),
        verdict: cr.verdict,
        issues,
        reason: cr.reason,
        confidence: cr.confidence,
        corrections_applied: correctionsApplied,
        original_candidate: correctionsApplied
          ? {
              title: c.title,
              steps: c.steps,
              expected_result: c.expected_result,
            }
          : undefined,
        evidence_validation: {
          source: evidence.source,
          valid: preAudit ? preAudit.valid : true,
          invalid_steps: preAudit ? preAudit.invalidSteps : [],
          unsupported_suggestions: unsupportedSuggestions,
        },
        semantic_validation: finalSem,
      },
    });
  }

  return results;
}
