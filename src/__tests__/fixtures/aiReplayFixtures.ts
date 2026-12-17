/**
 * Sanitized, deterministic recorded AI provider responses for CI replay testing.
 * Contains zero real API keys, real user credentials, or production URLs.
 */

export function buildRecordedLoopGeneratorResponse(params: {
  functionalityId: string;
  scenarioIds: string[];
}): string {
  const [scenValid, scenCorrection, scenUnsupported, scenRedundant] = params.scenarioIds;

  return JSON.stringify([
    {
      // 1. Valid candidate matching planned scenario and observed DOM/transition evidence
      scenario_id: scenValid,
      functionality_id: params.functionalityId,
      title: "Submit task form with valid title",
      description: "Verify creating a task submits cleanly and displays confirmation banner",
      steps: [
        "goto /tasks",
        "fill #task-title | Sample Task Item",
        "click #add-task-btn",
        "expect text Task saved successfully",
      ],
      expected_result: "Confirmation message 'Task saved successfully' appears.",
      category: "positive",
      priority: "high",
    },
    {
      // 2. Needs-correction candidate (initial title/assertion weak; reviewer upgrades both within DOM/transition evidence)
      scenario_id: scenCorrection,
      functionality_id: params.functionalityId,
      title: "Attempt empty task submission",
      description: "Verify empty task title displays validation error",
      steps: [
        "goto /tasks",
        "click #add-task-btn",
        "expect text Sample Tasks Board",
      ],
      expected_result: "Validation error appears",
      category: "negative",
      priority: "medium",
    },
    {
      // 3. Unsupported hallucinated candidate (selector does not exist in DOM)
      scenario_id: scenUnsupported,
      functionality_id: params.functionalityId,
      title: "Export tasks to CSV",
      description: "Uses fabricated selector not present in page elements",
      steps: [
        "goto /tasks",
        "click #hallucinated-export-csv",
        "expect text Export ready",
      ],
      expected_result: "Export ready",
      category: "edge_case",
      priority: "low",
    },
    {
      // 4. Redundant candidate marked redundant by independent reviewer
      scenario_id: scenRedundant,
      functionality_id: params.functionalityId,
      title: "Duplicate task button check",
      description: "Duplicates positive submission coverage",
      steps: [
        "goto /tasks",
        "click #add-task-btn",
        "expect text Sample Tasks Board",
      ],
      expected_result: "Sample Tasks Board visible",
      category: "boundary",
      priority: "low",
    },
  ]);
}

export function buildRecordedReviewerResponse(candidatePayloads: Array<{
  candidate_id: string;
  title: string;
  steps: string[];
}>): string {
  const candidate_reviews = candidatePayloads.map((c) => {
    if (c.title === "Submit task form with valid title") {
      return {
        candidate_id: c.candidate_id,
        verdict: "approved",
        issues: [],
        reason: "Selectors and post-action banner verified against crawler DOM and transition evidence.",
        confidence: 0.98,
      };
    }
    if (c.title === "Attempt empty task submission") {
      return {
        candidate_id: c.candidate_id,
        verdict: "needs_correction",
        issues: ["Strengthen assertion to verify observed validation error banner"],
        reason: "Updated assertion to match observed empty-submit validation text.",
        confidence: 0.95,
        corrected_title: "Submit empty task form and verify required error message",
        corrected_steps: [
          "goto /tasks",
          "click #add-task-btn",
          "expect text Task title is required",
        ],
        corrected_expected_result: "Inline alert displays 'Task title is required'.",
        corrected_category: "negative",
        corrected_priority: "high",
      };
    }
    if (c.title === "Export tasks to CSV") {
      return {
        candidate_id: c.candidate_id,
        verdict: "unsupported",
        issues: ["Selector #hallucinated-export-csv is absent from crawler DOM"],
        reason: "Hallucinated selector and unsupported expectation.",
        confidence: 0.99,
      };
    }
    return {
      candidate_id: c.candidate_id,
      verdict: "redundant",
      issues: ["Duplicates existing form submission coverage"],
      reason: "Redundant candidate.",
      confidence: 0.92,
    };
  });

  return JSON.stringify({
    candidate_reviews,
    missing_scenarios: [],
    summary: "Reviewed 4 recorded candidates: 1 approved, 1 corrected, 1 unsupported, 1 redundant.",
  });
}

export const RECORDED_AUTOMATION_CONVERSION_PASSING = JSON.stringify({
  target_type: "web",
  web_steps: [
    "goto /tasks",
    "fill #task-title | Release Checklist",
    "click #add-task-btn",
    "expect text Task saved successfully",
  ],
  confidence: 0.97,
  reasoning: "Mapped approved task creation flow to Playwright DSL steps.",
});

export const RECORDED_AUTOMATION_CONVERSION_DEFECT = JSON.stringify({
  target_type: "web",
  web_steps: [
    "goto /tasks",
    "click #add-task-btn",
    "expect visible #missing-defect-banner",
  ],
  confidence: 0.91,
  reasoning: "Intentional failing assertion against missing feedback banner for replay testing.",
});

export const RECORDED_FAILURE_ANALYSIS_RESPONSE = JSON.stringify({
  title: "Missing validation feedback when submitting empty task title",
  description:
    "Clicking #add-task-btn without filling #task-title did not display the expected feedback on /tasks.",
  severity: "high",
  classification: "product_bug",
  probable_cause: "Empty submission handler omits expected user feedback banner.",
  reproduction_steps: [
    "Navigate to /tasks",
    "Click #add-task-btn with empty input",
    "Observe missing expected confirmation/validation message",
  ],
});
