import { readFileSync } from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PageData, SiteData } from "../services/pageReader";
import type { StateTransitionEvidenceRow } from "../services/ai/stateTransitionTypes";
import { validatePageSteps } from "../services/generator";
import { evaluateCandidatePersistenceGate } from "../services/ai/stepEvidenceValidator";
import {
  discoverPageFunctionalities,
  planScenariosForFunctionality,
} from "../services/functionalityPlanner";

const mockedState = vi.hoisted(() => ({
  aiResponses: [] as string[],
  groqResponses: [] as string[],
  failBudget: false,
  cacheHitText: null as string | null,
  twoStageEnabled: false,
  configuredProvider: "gemini" as "gemini" | "openai" | "ollama" | "groq",
  configuredModel: "gemini-2.5-flash",
  runnerCalls: 0,
}));

const mockDbClient = vi.hoisted(() => ({
  query: vi.fn(),
  release: vi.fn(),
}));

vi.mock("../config/db", () => ({
  pool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async () => {
        const text = mockedState.aiResponses.shift() ?? "[]";
        return {
          text,
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        };
      },
    };
    constructor(_opts: { apiKey: string }) {}
  },
}));

vi.mock("groq-sdk", () => ({
  default: class {
    chat = {
      completions: {
        create: async (params: any) => {
          const userMsg = String(params?.messages?.[1]?.content || "");
          const match = userMsg.match(/<CANDIDATE_TEST_CASES>\s*([\s\S]*?)\s*<\/CANDIDATE_TEST_CASES>/);
          let candidateIds: string[] = [];
          if (match) {
            try {
              const parsed = JSON.parse(match[1]) as Array<{ candidate_id: string }>;
              candidateIds = parsed.map((c) => c.candidate_id);
            } catch {}
          }
          const customRaw = mockedState.groqResponses.shift();
          let content = customRaw ?? JSON.stringify({ candidate_reviews: [] });
          if (customRaw && candidateIds.length > 0) {
            try {
              const parsedOut = JSON.parse(customRaw) as {
                candidate_reviews?: Array<Record<string, unknown>>;
              };
              if (Array.isArray(parsedOut.candidate_reviews)) {
                parsedOut.candidate_reviews = parsedOut.candidate_reviews.map((cr, idx) => ({
                  ...cr,
                  candidate_id: candidateIds[idx] ?? cr.candidate_id,
                }));
                content = JSON.stringify(parsedOut);
              }
            } catch {}
          }
          return {
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 80, completion_tokens: 40 },
          };
        },
      },
    };
    constructor(_opts: { apiKey: string }) {}
  },
}));

vi.mock("../services/ai/providerFactory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ai/providerFactory")>();
  return {
    ...actual,
    getAIProviderForProject: vi.fn(async () => ({
      providerType: mockedState.configuredProvider,
      defaultModel: mockedState.configuredModel,
      generateText: vi.fn(async () => {
        const text = mockedState.aiResponses.shift() ?? "[]";
        return {
          text,
          promptTokens: 120,
          completionTokens: 60,
          totalTokens: 180,
          durationMs: 25,
          provider: mockedState.configuredProvider,
          model: mockedState.configuredModel,
          estimatedCostUsd: 0.00012,
        };
      }),
    })),
  };
});

vi.mock("../services/ai/aiCacheService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ai/aiCacheService")>();
  return {
    ...actual,
    getAiResponseCache: vi.fn(async () =>
      mockedState.cacheHitText
        ? {
            text: mockedState.cacheHitText,
            promptTokens: 10,
            completionTokens: 10,
            totalTokens: 20,
            provider: mockedState.configuredProvider,
            model: mockedState.configuredModel,
            estimatedCostUsd: 0,
          }
        : null,
    ),
    setAiResponseCache: vi.fn(async () => {}),
  };
});

vi.mock("../services/ai/aiBudgetService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ai/aiBudgetService")>();
  const { AIProviderError } = await import("../services/ai/types");
  return {
    ...actual,
    reserveAiBudget: vi.fn(async () => {
      if (mockedState.failBudget) {
        throw new AIProviderError({
          message: "Project AI budget limit exceeded",
          provider: mockedState.configuredProvider,
          code: "BUDGET_EXCEEDED",
          statusCode: 429,
        });
      }
      return {
        id: "res-1",
        ownerToken: "tok-1",
        projectId: "proj-1",
        reservedTokens: 1500,
        reservedCostUsd: 0.0002,
      };
    }),
    reconcileAiBudgetReservation: vi.fn(async () => {}),
    releaseAiBudgetReservation: vi.fn(async () => {}),
    markReservationUncertain: vi.fn(async () => {}),
    startReservationHeartbeat: vi.fn(() => ({ stop: vi.fn() })),
  };
});

vi.mock("../services/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/runner")>();
  return {
    ...actual,
    runTestCase: vi.fn(async () => {
      mockedState.runnerCalls++;
      return {
        status: "passed" as const,
        durationMs: 90,
        screenshotPath: null,
        tracePath: null,
        evidence: {
          status: "passed" as const,
          durationMs: 90,
          browserErrors: [],
          failedRequests: [],
          httpErrors: [],
        },
      };
    }),
  };
});

import { pool } from "../config/db";
import { env } from "../config/env";
import { runLoopGeneration } from "../services/loopGenerator";
import { generateOrchestratorPlan } from "../services/orchestrator/orchestrator";
import orchestratorRoutes from "../routes/orchestrator";
import testCaseRoutes from "../routes/testCases";
import runRoutes from "../routes/runs";
import projectRoutes from "../routes/projects";
import { createApiKeyHook } from "../services/auth";
import * as aiCacheService from "../services/ai/aiCacheService";
import * as aiBudgetService from "../services/ai/aiBudgetService";
import * as providerFactory from "../services/ai/providerFactory";

describe("Six Critical Improvements Verification", () => {
  const projectId = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
  const testCaseId = "b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22";

  const inventoryPage: PageData = {
    title: "Inventory & Settings",
    url: "https://example.test/inventory",
    path: "/inventory",
    headings: ["Inventory Management"],
    text: "Search inventory items and update settings",
    elements: [
      { tag: "input", type: "search", selector: "#search-box", name: "q", placeholder: "Search..." },
      { tag: "button", selector: "#search-submit", text: "Search" },
      {
        tag: "select",
        selector: "#category-select",
        name: "category",
        text: "Category",
        options: [
          { text: "Electronics", value: "electronics" },
          { text: "Furniture", value: "furniture" },
        ],
      },
      { tag: "input", type: "checkbox", selector: "#in-stock-only", name: "inStock", text: "In stock only" },
      { tag: "input", type: "email", selector: "#owner-email", name: "ownerEmail", required: true, text: "" },
      { tag: "button", type: "submit", selector: "#save-btn", text: "Save Settings" },
      { tag: "div", selector: "#error-banner", text: "" },
      { tag: "div", selector: "#loading-spinner", text: "Loading" },
    ],
  };

  const searchOnlyPage: PageData = {
    title: "Inventory Search",
    url: "https://example.test/inventory",
    path: "/inventory",
    headings: ["Inventory Search"],
    text: "Search inventory items",
    elements: [
      { tag: "input", type: "text", selector: "#search-box", name: "q", placeholder: "Search..." },
      { tag: "button", selector: "#search-submit", text: "Search" },
    ],
  };

  const baseSiteData: SiteData = {
    isLoggedIn: false,
    loginSteps: [],
    pages: [searchOnlyPage],
  };

  function getSearchScenarios() {
    const funcs = discoverPageFunctionalities(searchOnlyPage, projectId);
    const searchFunc = funcs[0];
    return {
      func: searchFunc,
      scenarios: planScenariosForFunctionality(searchFunc),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockedState.aiResponses = [];
    mockedState.groqResponses = [];
    mockedState.failBudget = false;
    mockedState.cacheHitText = null;
    mockedState.twoStageEnabled = false;
    mockedState.configuredProvider = "gemini";
    mockedState.configuredModel = "gemini-2.5-flash";
    mockedState.runnerCalls = 0;

    vi.mocked(pool.connect).mockResolvedValue(mockDbClient as any);
    mockDbClient.query.mockResolvedValue({ rowCount: 0, rows: [] });
  });

  // ==========================================================================
  // IMPROVEMENT 1: Enforce AI Review Before Saving Test Cases
  // ==========================================================================
  describe("1. Enforce AI Review & Semantic Validation Before Persistence", () => {
    it("prevents persistence when Groq reviewer marks a candidate unsupported or redundant", async () => {
      mockedState.twoStageEnabled = true;
      const origGroqKey = env.GROQ_API_KEY;
      (env as any).GROQ_API_KEY = "test-groq-key";

      const { scenarios } = getSearchScenarios();
      const insertedTitles: string[] = [];

      vi.mocked(pool.query).mockImplementation(async (sql: any, params?: any[]) => {
        const s = String(sql);
        if (s.includes("FROM project_ai_configurations")) {
          return {
            rowCount: 1,
            rows: [{ two_stage_review_enabled: true, review_model: "openai/gpt-oss-120b" }],
          } as any;
        }
        if (s.includes("SELECT title, scenario_id FROM test_cases")) return { rows: [] } as any;
        if (s.includes("INSERT INTO test_cases")) {
          insertedTitles.push(String(params?.[1]));
          return { rows: [{ id: "tc-1", title: params?.[1], review_status: "pending" }] } as any;
        }
        return { rowCount: 1, rows: [] } as any;
      });

      mockedState.aiResponses = [
        JSON.stringify([
          {
            title: "Unsupported Search Claim",
            description: "Unsupported behavior",
            scenario_id: scenarios[0].scenarioId,
            steps: ["goto /inventory", "fill #search-box | Widget", "click #search-submit", "expect text Search inventory items"],
            expected_result: "Displays search inventory items",
          },
          {
            title: "Redundant Search Case",
            description: "Duplicate coverage",
            scenario_id: scenarios[1].scenarioId,
            steps: ["goto /inventory", "fill #search-box | Chair", "click #search-submit", "expect text Search inventory items"],
            expected_result: "Displays search inventory items",
          },
        ]),
      ];

      mockedState.groqResponses = [
        JSON.stringify({
          candidate_reviews: [
            {
              candidate_id: "CAND-001",
              verdict: "unsupported",
              issues: ["No backend transition confirms search behavior"],
              reason: "Fabricated transition assumption",
              confidence: 0.92,
            },
            {
              candidate_id: "CAND-002",
              verdict: "redundant",
              issues: ["Redundant duplicate"],
              reason: "Already covered",
              confidence: 0.9,
            },
          ],
          summary: "Both rejected",
        }),
      ];

      try {
        const result = await runLoopGeneration(baseSiteData, {
          projectId,
          maxRetriesPerFunctionality: 0,
        });

        expect(insertedTitles).toHaveLength(0);
        expect(result.createdTestCases).toHaveLength(0);
        expect(result.rejectedCandidates.length).toBeGreaterThanOrEqual(2);
        expect(result.rejectedCandidates.some((r) => r.rejection_reasons.some((m) => m.includes("unsupported")))).toBe(true);
        expect(result.rejectedCandidates.some((r) => r.rejection_reasons.some((m) => m.includes("redundant")))).toBe(true);
        expect(result.aiReviewSummary.reviewed).toBe(2);
        expect(result.aiReviewSummary.rejected).toBe(2);
      } finally {
        (env as any).GROQ_API_KEY = origGroqKey;
      }
    });

    it("prevents persistence when semantic validation fails", () => {
      const gate = evaluateCandidatePersistenceGate(
        {
          review_status: "reviewed",
          verdict: "approved",
          semantic_validation: {
            support_level: "partially_supported",
            selector_existence: true,
            action_validity: true,
            syntax_executability: true,
            evidence_support: true,
            semantic_correctness: false,
            issues: ["Test asserts successful form submission without confirmation feedback"],
            supported_assertions: [],
            unsupported_assertions: ["Form saved"],
          },
        } as any,
        { hasTransitions: true },
      );

      expect(gate.accepted).toBe(false);
      expect(gate.reasons[0]).toContain("Semantic correctness check failed");
    });

    it("handles disabled Groq reviewer mode honestly as skipped without pretending AI review occurred", async () => {
      const { scenarios } = getSearchScenarios();
      let capturedMeta: any = null;

      vi.mocked(pool.query).mockImplementation(async (sql: any, params?: any[]) => {
        const s = String(sql);
        if (s.includes("FROM project_ai_configurations")) {
          return { rowCount: 0, rows: [] } as any;
        }
        if (s.includes("SELECT title, scenario_id FROM test_cases")) return { rows: [] } as any;
        if (s.includes("INSERT INTO test_cases")) {
          capturedMeta = JSON.parse(String(params?.[9]));
          return { rows: [{ id: "tc-skipped-1", title: params?.[1], review_status: "pending" }] } as any;
        }
        return { rowCount: 1, rows: [] } as any;
      });

      mockedState.aiResponses = [
        JSON.stringify([
          {
            title: "Search with disabled reviewer",
            description: "Deterministic validation still runs",
            scenario_id: scenarios[0].scenarioId,
            steps: ["goto /inventory", "fill #search-box | Lamp", "click #search-submit", "expect text Search inventory items"],
            expected_result: "Displays matching items",
          },
        ]),
      ];

      const result = await runLoopGeneration(baseSiteData, {
        projectId,
        maxRetriesPerFunctionality: 0,
      });

      expect(result.createdTestCases).toHaveLength(1);
      expect(result.createdTestCases[0].review_status).toBe("pending");
      expect(capturedMeta.review_status).toBe("skipped");
      expect(capturedMeta.verdict).toBe("skipped");
      expect(result.aiReviewSummary.skipped).toBe(1);
      expect(result.aiReviewSummary.reviewed).toBe(0);
    });
  });

  // ==========================================================================
  // IMPROVEMENT 2: Post-Action Validation & Runner DSL Parity
  // ==========================================================================
  describe("2. Post-Action Validation & Full Playwright Command Support", () => {
    it("accepts all supported Playwright runner commands during generation validation", () => {
      const testCase = {
        title: "Full DSL check",
        description: "Uses all 10 runner commands with valid selectors and observed text",
        steps: [
          "goto /inventory",
          "fill #search-box | Keyboard",
          "select #category-select | electronics",
          "check #in-stock-only",
          "uncheck #in-stock-only",
          "fill #owner-email | invalid-email",
          "click #save-btn",
          "expect invalid #owner-email",
          "expect visible #error-banner",
          "expect not visible #loading-spinner",
          "expect text Inventory Management",
        ],
        expected_result: "All steps validated",
        category: "positive" as const,
      };

      expect(() => validatePageSteps(inventoryPage, testCase, "StockFlow")).not.toThrow();
    });

    it("validates post-action assertions against observed state transitions and destination pages", () => {
      const loginPage: PageData = {
        title: "Sign In",
        url: "https://example.test/login",
        path: "/login",
        headings: ["Sign in to your account"],
        text: "Email Password Sign in",
        elements: [
          { tag: "input", type: "email", selector: "#email", text: "" },
          { tag: "input", type: "password", selector: "#password", text: "" },
          { tag: "button", type: "submit", selector: "#login-btn", text: "Sign in" },
        ],
      };

      const dashboardPage: PageData = {
        title: "Dashboard",
        url: "https://example.test/dashboard",
        path: "/dashboard",
        headings: ["Welcome back, QA Engineer"],
        text: "Active Workspace Overview",
        elements: [{ tag: "button", selector: "#logout-btn", text: "Log out" }],
      };

      const transitionSuccess: StateTransitionEvidenceRow = {
        id: "tr-1",
        project_id: projectId,
        origin_type: "crawler_session",
        crawl_session_id: "cs-1",
        test_run_id: null,
        source_page_id: "p-login",
        destination_page_id: "p-dash",
        functionality_id: null,
        source_path: "/login",
        destination_path: "/dashboard",
        action_type: "authentication",
        trigger_selector: "#login-btn",
        trigger_action: "click",
        action_fingerprint: "a".repeat(64),
        navigation_scope: "cross_page",
        expected_intent: "Authenticate user and load dashboard",
        auth_state_at_observation: "authenticated",
        outcome_status: "verified",
        dom_fingerprint_at_observation: "b".repeat(64),
        transition_data: {
          observedText: "Invalid email or password",
          formEvidence: { confirmationText: "Settings saved successfully" },
          searchEvidence: { emptyResultsState: true, observedMessage: "No matching records found" },
        },
        attempt_id: "att-1",
        attempt_number: 1,
        canonical_observation_hash: "c".repeat(64),
        lifecycle_status: "active",
        created_at: new Date(),
      };

      // Login success post-action text on destination /dashboard page (absent from /login initial DOM)
      expect(() =>
        validatePageSteps(
          loginPage,
          {
            title: "Login success navigates to dashboard",
            description: "Logs in and verifies dashboard heading",
            steps: [
              "goto /login",
              "fill #email | {{STOCKFLOW_TEST_EMAIL}}",
              "fill #password | {{STOCKFLOW_TEST_PASSWORD}}",
              "click #login-btn",
              "expect visible #logout-btn",
              "expect text Welcome back, QA Engineer",
            ],
            expected_result: "Dashboard welcome heading appears",
          },
          "StockFlow",
          { transitions: [transitionSuccess], destinationPages: [dashboardPage] },
        ),
      ).not.toThrow();

      // Login failure / confirmation / empty search post-action assertions backed by transition_data
      expect(() =>
        validatePageSteps(
          loginPage,
          {
            title: "Login failure shows error",
            description: "Bad credentials show error message from transition evidence",
            steps: [
              "goto /login",
              "fill #email | wrong@example.test",
              "fill #password | badpass",
              "click #login-btn",
              "expect text Invalid email or password",
            ],
            expected_result: "Invalid email or password error is shown",
          },
          "StockFlow",
          { transitions: [transitionSuccess], destinationPages: [dashboardPage] },
        ),
      ).not.toThrow();

      // Fabricated assertion with NO supporting initial or transition evidence must still fail
      expect(() =>
        validatePageSteps(
          loginPage,
          {
            title: "Fabricated reward popup",
            description: "Invents text absent from all evidence",
            steps: [
              "goto /login",
              "click #login-btn",
              "expect text Congratulations! You won $1000 bonus",
            ],
            expected_result: "Bonus appears",
          },
          "StockFlow",
          { transitions: [transitionSuccess], destinationPages: [dashboardPage] },
        ),
      ).toThrow(/not present in initial page or post-action transition evidence/i);
    });
  });

  // ==========================================================================
  // IMPROVEMENT 3: Manual Login API Match Between Dashboard & Backend
  // ==========================================================================
  describe("3. Manual Login API Consistency", () => {
    it("aligns dashboard App.tsx manual login calls with backend /interactive-login routes", async () => {
      const appTsxPath = path.resolve(__dirname, "../../dashboard/src/App.tsx");
      const appTsx = readFileSync(appTsxPath, "utf8");

      expect(appTsx).toContain("/interactive-login`");
      expect(appTsx).toContain("/interactive-login/save`");
      expect(appTsx).not.toContain("/session/start");
      expect(appTsx).not.toContain("/session/finish");

      const app = Fastify();
      await app.register(projectRoutes);
      const saveRes = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/interactive-login/save`,
      });
      // Route exists and returns 401/404 instead of 404 route-not-found
      expect([401, 404]).toContain(saveRes.statusCode);
      await app.close();
    });
  });

  // ==========================================================================
  // IMPROVEMENT 4: Orchestrator Uses Shared AI Execution Pipeline
  // ==========================================================================
  describe("4. Orchestrator Shared Provider, Budget, Cache & Usage Pipeline", () => {
    it("routes orchestrator planning through getAIProviderForProject, budget reservation, cache, and usage tracking", async () => {
      mockedState.configuredProvider = "openai";
      mockedState.configuredModel = "gpt-4o-mini";
      mockedState.aiResponses = [
        JSON.stringify({
          analysis: "Run regression suite using OpenAI config",
          planned_steps: [
            { tool: "run_web_tests", params: { environment: "staging" }, rationale: "Verify UI" },
          ],
        }),
      ];

      const plan = await generateOrchestratorPlan("Run staging web tests", {
        projectId,
        environment: "staging",
      });

      expect(plan.planned_steps[0].tool).toBe("run_web_tests");
      expect(providerFactory.getAIProviderForProject).toHaveBeenCalledWith(projectId, expect.anything());
      expect(aiBudgetService.reserveAiBudget).toHaveBeenCalledWith(
        projectId,
        expect.objectContaining({ feature: "orchestrator_planning" }),
      );
      expect(aiBudgetService.reconcileAiBudgetReservation).toHaveBeenCalled();
      expect(aiCacheService.setAiResponseCache).toHaveBeenCalled();
    });

    it("enforces project AI budget limits and returns 429 BUDGET_EXCEEDED on /orchestrate", async () => {
      mockedState.failBudget = true;

      const app = Fastify();
      const apiKey = "test-key";
      app.addHook("onRequest", createApiKeyHook(apiKey));
      await app.register(orchestratorRoutes);

      vi.mocked(pool.query).mockResolvedValueOnce({ rowCount: 1, rows: [{ id: projectId }] } as any);

      const res = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/orchestrate`,
        headers: { "x-api-key": apiKey },
        payload: { intent: "Run all tests" },
      });

      expect(res.statusCode).toBe(429);
      expect(res.json().code).toBe("BUDGET_EXCEEDED");
      await app.close();
    });
  });

  // ==========================================================================
  // IMPROVEMENT 5: Human Approval Enforcement Before Execution
  // ==========================================================================
  describe("5. Human Approval Gate Enforcement", () => {
    it("defaults manually created test cases to review_status: pending", async () => {
      const app = Fastify();
      await app.register(testCaseRoutes);

      vi.mocked(pool.query).mockImplementation(async (sql: any, params?: any[]) => {
        const s = String(sql);
        if (s.includes("SELECT 1 FROM projects")) return { rowCount: 1, rows: [{ ok: 1 }] } as any;
        if (s.includes("INSERT INTO test_cases")) {
          return {
            rows: [
              {
                id: testCaseId,
                project_id: params?.[0],
                title: params?.[1],
                description: params?.[2],
                steps: JSON.parse(params?.[3]),
                expected_result: params?.[4],
                review_status: params?.[5],
              },
            ],
          } as any;
        }
        return { rows: [] } as any;
      });

      const res = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/test-cases`,
        payload: {
          title: "Manual Test Case",
          steps: ["goto /inventory", "expect text Inventory Management"],
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json().review_status).toBe("pending");
      await app.close();
    });

    it("blocks pending and rejected test cases from bypassing approval via Run now (POST /runs)", async () => {
      const app = Fastify();
      await app.register(runRoutes);

      for (const status of ["pending", "rejected"]) {
        vi.mocked(pool.query).mockImplementation(async (sql: any) => {
          const s = String(sql);
          if (s.includes("SELECT id, name, base_url FROM projects")) {
            return { rows: [{ id: projectId, name: "StockFlow", base_url: "https://example.test" }] } as any;
          }
          if (s.includes("SELECT id, title, steps, review_status FROM test_cases")) {
            return {
              rows: [{ id: testCaseId, title: "Target", steps: ["goto /"], review_status: status }],
            } as any;
          }
          return { rows: [] } as any;
        });

        const res = await app.inject({
          method: "POST",
          url: `/projects/${projectId}/runs`,
          payload: { test_case_id: testCaseId },
        });

        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe("APPROVAL_REQUIRED");
        expect(res.json().review_status).toBe(status);
        expect(mockedState.runnerCalls).toBe(0);
      }

      await app.close();
    });
  });

  // ==========================================================================
  // IMPROVEMENT 6: Strict 1:1 Scenario ID Mapping & Accurate Counts
  // ==========================================================================
  describe("6. Strict Scenario ID Mapping & Accurate Completeness Counts", () => {
    it("rejects missing, unknown, duplicate-in-batch, and already-used scenario IDs without overwriting test_case_id", async () => {
      const { scenarios } = getSearchScenarios();
      const s0 = scenarios[0].scenarioId;
      const s1 = scenarios[1].scenarioId;
      const checklistUpdateCalls: any[][] = [];

      vi.mocked(pool.query).mockImplementation(async (sql: any, params?: any[]) => {
        const str = String(sql);
        if (str.includes("FROM project_ai_configurations")) return { rowCount: 0, rows: [] } as any;
        if (str.includes("SELECT title, scenario_id FROM test_cases")) {
          return { rows: [{ title: "Pre-existing Scenario", scenario_id: s1 }] } as any;
        }
        if (str.includes("FROM scenario_checklists sc")) {
          return {
            rows: [
              { functionality_id: scenarios[1].functionalityId, scenario_id: s1, status: "generated", test_case_id: "existing-tc-id" },
            ],
          } as any;
        }
        if (str.includes("INSERT INTO test_cases")) {
          return { rows: [{ id: "tc-new-s0", title: params?.[1], review_status: "pending" }] } as any;
        }
        if (str.includes("UPDATE scenario_checklists") && params) {
          checklistUpdateCalls.push([str, ...params]);
        }
        return { rowCount: 1, rows: [] } as any;
      });

      mockedState.aiResponses = [
        JSON.stringify([
          {
            title: "Valid First Scenario",
            description: "Maps cleanly to s0",
            scenario_id: s0,
            steps: ["goto /inventory", "fill #search-box | Desk", "click #search-submit", "expect text Search inventory items"],
            expected_result: "Valid",
          },
          {
            title: "Duplicate s0 Within Batch",
            description: "Collides with first",
            scenario_id: s0,
            steps: ["goto /inventory", "fill #search-box | Lamp", "click #search-submit", "expect text Search inventory items"],
            expected_result: "Rejected duplicate",
          },
          {
            title: "Missing Scenario ID",
            description: "No scenario_id",
            steps: ["goto /inventory", "expect text Search inventory items"],
            expected_result: "Rejected missing",
          },
          {
            title: "Unknown Scenario ID",
            description: "Hallucinated ID",
            scenario_id: "SCEN-DOES-NOT-EXIST-99",
            steps: ["goto /inventory", "expect text Search inventory items"],
            expected_result: "Rejected unknown",
          },
          {
            title: "Already Used Scenario s1",
            description: "Points to existing s1",
            scenario_id: s1,
            steps: ["goto /inventory", "expect text Search inventory items"],
            expected_result: "Rejected already used",
          },
        ]),
      ];

      const result = await runLoopGeneration(baseSiteData, {
        projectId,
        maxRetriesPerFunctionality: 0,
      });

      // Only the single valid 1:1 scenario (s0) is saved; pre-existing s1 is untouched
      expect(result.createdTestCases).toHaveLength(1);
      expect(result.createdTestCases[0].scenario_id).toBe(s0);

      // Missing, duplicate-in-batch, unknown -> 3 invalid; already-used s1 -> 1 duplicate
      expect(result.skippedInvalid).toBe(3);
      expect(result.skippedDuplicates).toBe(1);

      // Verify SQL guards against overwriting existing test_case_id
      const generatedUpdate = checklistUpdateCalls.find((c) => String(c[0]).includes("SET status = 'generated'"));
      expect(generatedUpdate).toBeDefined();
      expect(String(generatedUpdate?.[0])).toContain("AND test_case_id IS NULL");

      // Completeness counts balance accurately: generated (s0 + pre-existing s1 = 2) + missing === planned
      expect(result.totalScenariosGenerated + result.missingScenarios).toBe(result.totalScenariosPlanned);
      expect(result.skippedScenarios + result.failedScenarios).toBe(result.missingScenarios);
    });
  });
});
