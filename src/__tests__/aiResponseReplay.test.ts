import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../config/db";
import * as providerFactory from "../services/ai/providerFactory";
import type { AIProvider } from "../services/ai/types";
import { runLoopGeneration } from "../services/loopGenerator";
import { convertTestCaseToAutomation, validateAutomationInstructions } from "../services/automationConverter";
import { runTestCase } from "../services/runner";
import { analyzeFailure } from "../services/failureAnalyzer";
import { classifyFailure } from "../services/reportingService";
import * as generatorModule from "../services/generator";
import { encryptSecret } from "../services/secretStore";
import type { SiteData } from "../services/pageReader";
import {
  buildRecordedLoopGeneratorResponse,
  buildRecordedReviewerResponse,
  RECORDED_AUTOMATION_CONVERSION_PASSING,
  RECORDED_AUTOMATION_CONVERSION_DEFECT,
  RECORDED_FAILURE_ANALYSIS_RESPONSE,
} from "./fixtures/aiReplayFixtures";

/**
 * End-to-End Deterministic AI Response Replay Test Suite (Improvement 18D)
 *
 * Exercises all 6 workflow stages using sanitized recorded AI responses:
 *   1. Test-case generation
 *   2. AI reviewer evaluation
 *   3. Validation and persistence decision
 *   4. Automation conversion
 *   5. Real Playwright execution against a local loopback server
 *   6. Result analysis & failure classification
 *
 * Guarantees zero live API keys and zero external AI API calls.
 */
describe("AI Response Replay Suite (Stages 1–6 Offline Deterministic CI Pipeline)", () => {
  let server: Server | undefined;
  let baseUrl = "";

  const origEnv = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ALLOW_PRIVATE_TARGETS: process.env.ALLOW_PRIVATE_TARGETS,
  };

  beforeEach(async () => {
    // Prove test suite runs with ZERO live provider keys
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENAI_API_KEY;
    process.env.ALLOW_PRIVATE_TARGETS = "true";

    // Start local fixture web app serving /tasks
    const html = `<!doctype html>
      <html>
        <head><title>Sample Tasks Board</title></head>
        <body>
          <h1>Sample Tasks Board</h1>
          <form id="task-form">
            <label for="task-title">Task Title</label>
            <input id="task-title" name="taskTitle" type="text" required placeholder="Enter task title" />
            <button id="add-task-btn" type="submit">Add Task</button>
          </form>
          <div id="status-banner" role="status"></div>
          <script>
            document.getElementById("task-form").addEventListener("submit", function (e) {
              e.preventDefault();
              var val = document.getElementById("task-title").value.trim();
              var banner = document.getElementById("status-banner");
              if (!val) {
                banner.textContent = "Task title is required";
              } else {
                banner.textContent = "Task saved successfully: " + val;
              }
            });
          </script>
        </body>
      </html>`;

    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind replay server");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.GEMINI_API_KEY = origEnv.GEMINI_API_KEY;
    process.env.GROQ_API_KEY = origEnv.GROQ_API_KEY;
    process.env.OPENAI_API_KEY = origEnv.OPENAI_API_KEY;
    process.env.ALLOW_PRIVATE_TARGETS = origEnv.ALLOW_PRIVATE_TARGETS;

    if (server?.listening) {
      await new Promise<void>((resolve, reject) =>
        server!.close((err) => (err ? reject(err) : resolve())),
      );
    }
    server = undefined;
  });

  it("replays recorded AI responses across generation -> AI review -> persistence gate -> automation conversion -> Playwright execution -> result analysis", async () => {
    const projectId = randomUUID();
    const persistedCases: Array<Record<string, any>> = [];
    const scenarioStatusUpdates: Array<{ scenarioId: string; status: string; testCaseId?: string | null }> = [];

    // Mock PostgreSQL interactions cleanly without external DB mutations
    vi.spyOn(pool, "connect").mockResolvedValue({
      query: vi.fn().mockImplementation(async (sql: string) => {
        if (typeof sql === "string" && sql.includes("pg_try_advisory_lock")) {
          return { rows: [{ acquired: true }], rowCount: 1 };
        }
        if (typeof sql === "string" && sql.includes("INSERT INTO ai_budget_reservations")) {
          return { rows: [{ id: `res-${randomUUID().slice(0, 8)}` }], rowCount: 1 };
        }
        if (typeof sql === "string" && sql.includes("UPDATE ai_budget_reservations")) {
          return { rows: [{ project_id: projectId }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    } as any);

    const encryptedReplayKey = encryptSecret("replay-dummy-not-a-real-secret");
    vi.spyOn(pool, "query").mockImplementation(async (sql: any, params?: any[]) => {
      if (typeof sql !== "string") return { rows: [], rowCount: 0 } as any;

      if (sql.includes("FROM project_ai_configurations")) {
        return {
          rowCount: 1,
          rows: [
            {
              provider: "openai",
              model: "gpt-4o-mini",
              api_key_enc: null,
              base_url: null,
              two_stage_review_enabled: true,
              review_provider: "groq",
              review_model: "openai/gpt-oss-120b",
              review_base_url: null,
            },
          ],
        } as any;
      }
      if (sql.includes("FROM project_ai_provider_credentials")) {
        return {
          rowCount: 2,
          rows: [
            { provider: "openai", api_key_enc: encryptedReplayKey },
            { provider: "groq", api_key_enc: encryptedReplayKey },
          ],
        } as any;
      }
      if (sql.includes("FROM state_transition_evidence")) {
        return {
          rowCount: 2,
          rows: [
            {
              id: "trans-1",
              project_id: projectId,
              page_path: "/tasks",
              trigger_selector: "#add-task-btn",
              action_type: "submit",
              outcome_status: "success",
              expected_intent: "positive",
              destination_path: "/tasks",
              transition_data: { observedTexts: ["Task saved successfully"] },
            },
            {
              id: "trans-2",
              project_id: projectId,
              page_path: "/tasks",
              trigger_selector: "#add-task-btn",
              action_type: "submit",
              outcome_status: "validation_error",
              expected_intent: "negative",
              destination_path: "/tasks",
              transition_data: { observedTexts: ["Task title is required"] },
            },
          ],
        } as any;
      }
      if (sql.includes("SELECT title, scenario_id, steps FROM test_cases")) {
        return { rows: [], rowCount: 0 } as any;
      }
      if (sql.includes("INSERT INTO test_cases")) {
        const record = {
          id: `tc-${persistedCases.length + 1}`,
          project_id: params?.[0],
          title: params?.[1],
          description: params?.[2],
          steps: JSON.parse(params?.[3] || "[]"),
          expected_result: params?.[4],
          review_status: "pending", // Phase 1 human approval default preserved
          functionality_id: params?.[5],
          scenario_id: params?.[6],
          priority: params?.[7],
          test_type: params?.[8],
          ai_review_metadata: params?.[9] ? JSON.parse(params[9]) : null,
        };
        persistedCases.push(record);
        return { rows: [record], rowCount: 1 } as any;
      }
      if (sql.includes("UPDATE functionality_scenarios")) {
        if (params && params.length >= 2) {
          scenarioStatusUpdates.push({
            status: String(params[0]),
            testCaseId: params.length === 3 ? params[1] : undefined,
            scenarioId: String(params[params.length - 2] ?? params[1]),
          });
        }
        return { rows: [], rowCount: 1 } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    // Recorded replay primary generator provider
    const replayGeneratorProvider: AIProvider = {
      providerType: "openai",
      defaultModel: "gpt-4o-mini",
      generateText: async ({ prompt }) => {
        const funcIdMatch = prompt.match(/Functionality ID:\s*([a-f0-9-]+)/i);
        const scenMatches = Array.from(prompt.matchAll(/\[Scenario ID:\s*"([^"]+)"\]/g)).map((m) => m[1]);
        const recorded = buildRecordedLoopGeneratorResponse({
          functionalityId: funcIdMatch?.[1] || "func-tasks",
          scenarioIds: scenMatches,
        });
        return {
          text: recorded,
          promptTokens: 450,
          completionTokens: 310,
          totalTokens: 760,
          estimatedCostUsd: 0.00025,
          model: "gpt-4o-mini",
          provider: "openai",
          durationMs: 12,
          isUsageEstimated: false,
        };
      },
      testConnection: async () => ({
        success: true,
        provider: "openai",
        model: "gpt-4o-mini",
        latencyMs: 1,
      }),
    };

    // Recorded replay reviewer provider
    const replayReviewerProvider: AIProvider = {
      providerType: "groq",
      defaultModel: "openai/gpt-oss-120b",
      generateText: async ({ prompt }) => {
        const rawSlice = prompt
          .split("<CANDIDATE_TEST_CASES>\n")[1]
          .split("\n</CANDIDATE_TEST_CASES>")[0];
        const candidatePayloads = JSON.parse(rawSlice);
        return {
          text: buildRecordedReviewerResponse(candidatePayloads),
          promptTokens: 380,
          completionTokens: 220,
          totalTokens: 600,
          estimatedCostUsd: 0.00019,
          model: "openai/gpt-oss-120b",
          provider: "groq",
          durationMs: 10,
          isUsageEstimated: false,
        };
      },
      testConnection: async () => ({
        success: true,
        provider: "groq",
        model: "openai/gpt-oss-120b",
        latencyMs: 1,
      }),
    };

    vi.spyOn(providerFactory, "getAIProviderForProject").mockResolvedValue(replayGeneratorProvider);
    vi.spyOn(providerFactory, "getAIProvider").mockReturnValue(replayReviewerProvider);

    const siteData: SiteData = {
      baseUrl,
      isLoggedIn: false,
      loginSteps: [],
      pages: [
        {
          url: `${baseUrl}/tasks`,
          path: "/tasks",
          title: "Sample Tasks Board",
          headings: ["Sample Tasks Board"],
          text: "Sample Tasks Board Task Title Add Task Task saved successfully Task title is required",
          elements: [
            { tag: "form", text: "", selector: "#task-form" },
            {
              tag: "input",
              text: "",
              selector: "#task-title",
              type: "text",
              name: "taskTitle",
              placeholder: "Enter task title",
              required: true,
              formSelector: "#task-form",
            },
            {
              tag: "button",
              text: "Add Task",
              selector: "#add-task-btn",
              type: "submit",
              formSelector: "#task-form",
            },
          ],
        },
      ],
    };

    // STAGES 1–3: Generation -> AI Reviewer Evaluation -> Validation & Persistence Decision
    const loopResult = await runLoopGeneration(siteData, {
      projectId,
      appName: "SampleTasks",
      maxRetriesPerFunctionality: 0,
    });

    // Verify valid + reviewer-corrected cases persisted, while unsupported & redundant were quarantined
    expect(persistedCases).toHaveLength(2);
    expect(persistedCases.every((tc) => tc.review_status === "pending")).toBe(true);

    const validCase = persistedCases.find((tc) => tc.title === "Submit task form with valid title")!;
    const correctedCase = persistedCases.find(
      (tc) => tc.title === "Submit empty task form and verify required error message",
    )!;
    expect(validCase).toBeDefined();
    expect(validCase.scenario_id).toBeTruthy();
    expect(validCase.ai_review_metadata.verdict).toBe("approved");

    expect(correctedCase).toBeDefined();
    expect(correctedCase.ai_review_metadata.verdict).toBe("needs_correction");
    expect(correctedCase.ai_review_metadata.corrections_applied).toBe(true);
    expect(correctedCase.steps).toContain("expect text Task title is required");

    // Verify rejected unsupported & redundant candidates were blocked & tracked in rejectedCandidates
    expect(loopResult.rejectedCandidates.some((r) => r.title === "Export tasks to CSV")).toBe(true);
    expect(loopResult.rejectedCandidates.some((r) => r.title === "Duplicate task button check")).toBe(true);
    expect(loopResult.status).toBe("partial");
    expect(loopResult.totalScenariosGenerated).toBe(2);
    expect(loopResult.missingScenarios).toBeGreaterThan(0);

    // STAGE 4: Automation Conversion via recorded AI replay
    const invokeRetrySpy = vi
      .spyOn(generatorModule, "invokeAIProviderWithRetry")
      .mockResolvedValueOnce(RECORDED_AUTOMATION_CONVERSION_PASSING)
      .mockResolvedValueOnce(RECORDED_AUTOMATION_CONVERSION_DEFECT);

    const passingAutomation = await convertTestCaseToAutomation(
      {
        id: validCase.id,
        title: validCase.title,
        description: validCase.description,
        steps: validCase.steps,
        expected_result: validCase.expected_result,
        test_type: validCase.test_type,
      },
      { id: projectId, name: "SampleTasks", base_url: baseUrl },
    );
    expect(passingAutomation.target_type).toBe("web");
    expect(validateAutomationInstructions(passingAutomation).valid).toBe(true);

    const defectAutomation = await convertTestCaseToAutomation(
      {
        id: correctedCase.id,
        title: "Verify missing feedback defect",
        description: "Intentional failing expectation to exercise failure analysis",
        steps: correctedCase.steps,
        expected_result: "Expected success message missing due to bug",
        test_type: "negative",
      },
      { id: projectId, name: "SampleTasks", base_url: baseUrl },
    );
    expect(defectAutomation.target_type).toBe("web");
    expect(invokeRetrySpy).toHaveBeenCalledTimes(2);

    // STAGE 5: Real Playwright Execution against loopback web server
    const passExec = await runTestCase(
      baseUrl,
      passingAutomation.target_type === "web" ? passingAutomation.web_steps : [],
      { runId: `replay-pass-${randomUUID()}`, resultId: `res-pass-${randomUUID()}` },
    );
    expect(passExec.status).toBe("passed");

    const failExec = await runTestCase(
      baseUrl,
      defectAutomation.target_type === "web" ? defectAutomation.web_steps : [],
      { runId: `replay-fail-${randomUUID()}`, resultId: `res-fail-${randomUUID()}` },
    );
    expect(failExec.status).toBe("failed");
    expect(failExec.errorMessage).toBeTruthy();

    // STAGE 6: Result Analysis & Deterministic Failure Classification via recorded replay
    vi.spyOn(generatorModule, "invokeAIProvider").mockResolvedValueOnce(
      RECORDED_FAILURE_ANALYSIS_RESPONSE,
    );

    const deterministicClass = classifyFailure({
      status: failExec.status,
      errorMessage: failExec.errorMessage || "",
      testType: "positive",
      expectedResult: "Expected success message missing due to bug",
      bugReportStatus: "confirmed",
      bugReportClassification: "product_bug",
    });
    expect(deterministicClass.classification).toBe("application_defect");

    const aiFailureReport = await analyzeFailure({
      title: correctedCase.title,
      steps: defectAutomation.target_type === "web" ? defectAutomation.web_steps : [],
      expected_result: "Expected success message missing due to bug",
      errorMessage: failExec.errorMessage || "Expected text not found",
      pageUrl: `${baseUrl}/tasks`,
      pageText: "Sample Tasks Board Task title is required",
    });
    expect(aiFailureReport.classification).toBe("product_bug");
    expect(aiFailureReport.severity).toBe("high");
    expect(JSON.stringify(aiFailureReport)).not.toContain("replay-dummy");
  }, 90000);

  it("rejects candidates with missing or unknown scenario_id during offline replay without persistence", async () => {
    const projectId = randomUUID();
    const insertedTitles: string[] = [];

    vi.spyOn(pool, "connect").mockResolvedValue({
      query: vi.fn().mockImplementation(async (sql: string) => {
        if (typeof sql === "string" && sql.includes("pg_try_advisory_lock")) {
          return { rows: [{ acquired: true }], rowCount: 1 };
        }
        if (typeof sql === "string" && sql.includes("INSERT INTO ai_budget_reservations")) {
          return { rows: [{ id: `res-${randomUUID().slice(0, 8)}` }], rowCount: 1 };
        }
        if (typeof sql === "string" && sql.includes("UPDATE ai_budget_reservations")) {
          return { rows: [{ project_id: projectId }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    } as any);

    vi.spyOn(pool, "query").mockImplementation(async (sql: any, params?: any[]) => {
      if (typeof sql !== "string") return { rows: [], rowCount: 0 } as any;
      if (sql.includes("FROM project_ai_configurations")) {
        return {
          rowCount: 1,
          rows: [
            {
              provider: "ollama",
              model: "llama3.2",
              api_key_enc: null,
              base_url: "http://127.0.0.1:11434",
              two_stage_review_enabled: false,
              review_provider: "groq",
              review_model: "openai/gpt-oss-120b",
              review_base_url: null,
            },
          ],
        } as any;
      }
      if (sql.includes("INSERT INTO test_cases")) {
        insertedTitles.push(String(params?.[1] || ""));
        return { rows: [{ id: `tc-${insertedTitles.length}` }], rowCount: 1 } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    const invalidScenarioGenerator: AIProvider = {
      providerType: "ollama",
      defaultModel: "llama3.2",
      generateText: async ({ prompt }) => {
        const funcIdMatch = prompt.match(/Functionality ID:\s*([a-f0-9-]+)/i);
        return {
          text: JSON.stringify([
            {
              scenario_id: "SCEN-UNKNOWN-DOES-NOT-EXIST",
              functionality_id: funcIdMatch?.[1] || "func-1",
              title: "Unknown scenario ID candidate",
              description: "Should be rejected by strict scenario mapping",
              steps: ["goto /tasks", "click #add-task-btn", "expect text Sample Tasks Board"],
              expected_result: "Tasks board remains visible",
              category: "positive",
              priority: "medium",
            },
          ]),
          promptTokens: 200,
          completionTokens: 100,
          totalTokens: 300,
          estimatedCostUsd: 0,
          model: "llama3.2",
          provider: "ollama",
          durationMs: 5,
          isUsageEstimated: false,
        };
      },
      testConnection: async () => ({
        success: true,
        provider: "ollama",
        model: "llama3.2",
        latencyMs: 1,
      }),
    };

    vi.spyOn(providerFactory, "getAIProviderForProject").mockResolvedValue(invalidScenarioGenerator);

    const result = await runLoopGeneration(
      {
        baseUrl,
        isLoggedIn: false,
        loginSteps: [],
        pages: [
          {
            url: `${baseUrl}/tasks`,
            path: "/tasks",
            title: "Sample Tasks Board",
            headings: ["Sample Tasks Board"],
            text: "Sample Tasks Board Task Title Add Task",
            elements: [
              { tag: "form", text: "", selector: "#task-form" },
              { tag: "input", text: "", selector: "#task-title", type: "text", name: "taskTitle", formSelector: "#task-form" },
              { tag: "button", text: "Add Task", selector: "#add-task-btn", type: "submit", formSelector: "#task-form" },
            ],
          },
        ],
      },
      { projectId, appName: "SampleTasks", maxRetriesPerFunctionality: 0 },
    );

    expect(insertedTitles).toHaveLength(0);
    expect(result.createdTestCases).toHaveLength(0);
    expect(result.totalScenariosGenerated).toBe(0);
    expect(result.missingScenarios).toBe(result.totalScenariosPlanned);
  });
});
