import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { envSchema } from "../config/env";
import {
  calculateDetailedCostUsd,
  calculateEstimatedCostUsd,
  estimateReservationCostUsd,
  getProviderPricing,
} from "../services/ai/pricing";
import {
  getAIProvider,
  getAIProviderForProject,
  getReviewerAIProviderForProject,
} from "../services/ai/providerFactory";
import { AIProviderError, type AIProvider } from "../services/ai/types";
import { reviewCandidateBatch, type EvidenceContext } from "../services/ai/twoStageReviewService";
import { generateSiteTestCases } from "../services/generator";
import { reserveAiBudget } from "../services/ai/aiBudgetService";
import { ReportingService } from "../services/reportingService";
import { pool } from "../config/db";

describe("Phase B: Provider Flexibility, Configurable Reviewer, Centralized Cost & Retry Handling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // Improvement 14: Remove Unnecessary Gemini API Dependency
  // =========================================================================
  describe("Improvement 14: No unnecessary Gemini API dependency", () => {
    it("parses envSchema cleanly without GEMINI_API_KEY or AI_MODEL when using other providers", () => {
      const parsed = envSchema.parse({
        DATABASE_URL: "postgresql://localhost:5432/qa_test",
        PLATFORM_API_KEY: "test-platform-key-123456",
        OPENAI_API_KEY: "sk-openai-only-key",
        OPENAI_MODEL: "gpt-4o-mini",
      });

      expect(parsed.GEMINI_API_KEY).toBeUndefined();
      expect(parsed.AI_MODEL).toBe("gemini-3.1-flash-lite");
      expect(parsed.OPENAI_API_KEY).toBe("sk-openai-only-key");
    });

    it("does not silently fall back to Gemini when project provider credentials are missing", async () => {
      const querySpy = vi.spyOn(pool, "query").mockImplementation(async (sql: any) => {
        if (typeof sql === "string" && sql.includes("FROM project_ai_configurations")) {
          return {
            rowCount: 1,
            rows: [
              {
                provider: "openai",
                model: "gpt-4o-mini",
                api_key_enc: null,
                base_url: null,
                two_stage_review_enabled: false,
                review_provider: "groq",
                review_model: "openai/gpt-oss-120b",
                review_base_url: null,
              },
            ],
          } as any;
        }
        return { rowCount: 0, rows: [] } as any;
      });

      const origOpenAI = process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      try {
        await expect(getAIProviderForProject("proj-openai-missing")).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          provider: "openai",
        });
      } finally {
        if (origOpenAI !== undefined) process.env.OPENAI_API_KEY = origOpenAI;
        querySpy.mockRestore();
      }
    });

    it("instantiates OpenAI/Ollama providers directly without requiring Gemini credentials", () => {
      const origGemini = process.env.GEMINI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      try {
        const openai = getAIProvider("openai", { apiKey: "sk-test-openai" });
        expect(openai.providerType).toBe("openai");

        const ollama = getAIProvider("ollama", { baseUrl: "http://127.0.0.1:11434" });
        expect(ollama.providerType).toBe("ollama");

        expect(() => getAIProvider("gemini", { apiKey: "" })).toThrowError(AIProviderError);
      } finally {
        if (origGemini !== undefined) process.env.GEMINI_API_KEY = origGemini;
      }
    });
  });

  // =========================================================================
  // Improvement 15: Configurable Reviewer Provider
  // =========================================================================
  describe("Improvement 15: Configurable reviewer provider", () => {
    it("resolves configurable non-Groq reviewer provider without silently switching providers on missing key", async () => {
      const querySpy = vi.spyOn(pool, "query").mockImplementation(async (sql: any) => {
        if (typeof sql === "string" && sql.includes("FROM project_ai_configurations")) {
          return {
            rowCount: 1,
            rows: [
              {
                provider: "gemini",
                model: "gemini-2.5-flash",
                api_key_enc: null,
                base_url: null,
                two_stage_review_enabled: true,
                review_provider: "openai",
                review_model: "gpt-4o-mini",
                review_base_url: null,
              },
            ],
          } as any;
        }
        return { rowCount: 0, rows: [] } as any;
      });

      const origOpenAI = process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      try {
        await expect(getReviewerAIProviderForProject("proj-rev-openai")).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          provider: "openai",
        });

        const resolved = await getReviewerAIProviderForProject("proj-rev-openai", {
          apiKey: "sk-reviewer-openai",
        });
        expect(resolved.providerType).toBe("openai");
        expect(resolved.defaultModel).toBe("gpt-4o-mini");
      } finally {
        if (origOpenAI !== undefined) process.env.OPENAI_API_KEY = origOpenAI;
        querySpy.mockRestore();
      }
    });

    it("executes reviewCandidateBatch using a configured non-Groq reviewer provider and records reviewer telemetry", async () => {
      const recordedParams: any[] = [];
      vi.spyOn(pool, "connect").mockResolvedValue({
        query: vi.fn().mockImplementation(async (sql: string, params?: any[]) => {
          if (typeof sql === "string" && sql.includes("INSERT INTO ai_budget_reservations")) {
            return { rows: [{ id: "res-1" }], rowCount: 1 };
          }
          if (typeof sql === "string" && sql.includes("UPDATE ai_budget_reservations")) {
            return { rows: [{ project_id: "proj-rev-1" }], rowCount: 1 };
          }
          if (typeof sql === "string" && sql.includes("SELECT COALESCE(SUM(total_tokens)")) {
            return { rows: [{ total_tokens: "0", total_cost: "0" }], rowCount: 1 };
          }
          if (typeof sql === "string" && sql.includes("SELECT COALESCE(SUM(reserved_tokens)")) {
            return { rows: [{ reserved_tokens: "0", reserved_cost: "0" }], rowCount: 1 };
          }
          if (typeof sql === "string" && sql.includes("FROM project_ai_configurations")) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 1 };
        }),
        release: vi.fn(),
      } as any);

      vi.spyOn(pool, "query").mockImplementation(async (sql: any, params?: any[]) => {
        if (typeof sql === "string" && sql.includes("FROM project_ai_configurations")) {
          return {
            rowCount: 1,
            rows: [
              {
                provider: "gemini",
                model: "gemini-2.5-flash",
                api_key_enc: null,
                base_url: null,
                two_stage_review_enabled: true,
                review_provider: "ollama",
                review_model: "llama3.2",
                review_base_url: "http://127.0.0.1:11434",
              },
            ],
          } as any;
        }
        if (typeof sql === "string" && sql.includes("INSERT INTO ai_usage_logs")) {
          recordedParams.push(params);
        }
        return { rowCount: 0, rows: [] } as any;
      });

      const fakeReviewer: AIProvider = {
        providerType: "ollama",
        defaultModel: "llama3.2",
        generateText: async ({ prompt }) => {
          const rawJson = prompt.split("<CANDIDATE_TEST_CASES>\n")[1].split("\n</CANDIDATE_TEST_CASES>")[0];
          const parsed = JSON.parse(rawJson);
          return {
            text: JSON.stringify({
              candidate_reviews: [
                {
                  candidate_id: parsed[0].candidate_id,
                  verdict: "approved",
                  issues: [],
                  reason: "Matches DOM selector",
                  confidence: 0.99,
                },
              ],
              missing_scenarios: [],
              summary: "Reviewed via local Ollama reviewer",
            }),
            promptTokens: 320,
            completionTokens: 90,
            totalTokens: 410,
            estimatedCostUsd: 0,
            model: "llama3.2",
            provider: "ollama",
            durationMs: 25,
            isUsageEstimated: false,
          };
        },
        testConnection: async () => ({
          success: true,
          provider: "ollama",
          model: "llama3.2",
          latencyMs: 5,
        }),
      };

      const evidence: EvidenceContext = {
        source: "crawler_dom",
        appName: "TestApp",
        pagePath: "/orders",
        page: {
          url: "https://app.test/orders",
          path: "/orders",
          title: "Orders",
          headings: ["Orders"],
          text: "Orders management page",
          elements: [{ tag: "button", text: "New Order", selector: "#new-order" }],
        },
        elements: [{ tag: "button", text: "New Order", selector: "#new-order" }],
      };

      const results = await reviewCandidateBatch({
        projectId: "proj-rev-1",
        candidates: [
          {
            title: "Click New Order",
            description: "Opens order form",
            steps: ["goto /orders", "click #new-order", "expect text Orders"],
            expected_result: "Orders stays visible",
          },
        ],
        evidence,
        reviewerProviderInstance: fakeReviewer,
        skipCache: true,
      });

      expect(results).toHaveLength(1);
      expect(results[0].ai_review_metadata.review_status).toBe("reviewed");
      expect(results[0].ai_review_metadata.reviewer_provider).toBe("ollama");
      expect(results[0].ai_review_metadata.reviewer_model).toBe("llama3.2");
      expect(recordedParams.length).toBeGreaterThanOrEqual(1);
      // Feature is 'two_stage_review', model is 'llama3.2', provider is 'ollama', cost is 0
      expect(recordedParams[0][1]).toBe("two_stage_review");
      expect(recordedParams[0][2]).toBe("llama3.2");
      expect(recordedParams[0][6]).toBe(0);
      expect(recordedParams[0][9]).toBe("ollama");
    });
  });

  // =========================================================================
  // Improvement 16: Centralized Cost Calculation & Primary/Reviewer Usage
  // =========================================================================
  describe("Improvement 16: Centralized AI cost calculation", () => {
    it("calculates cached tokens without double-counting across providers", () => {
      // 1,000,000 prompt tokens of which 800,000 are cached (OpenAI gpt-4o: $2.50 uncached, $1.25 cached)
      // Uncached = 200k * 2.50/1M = $0.50; Cached = 800k * 1.25/1M = $1.00; Completion = 100k * 10/1M = $1.00 => $2.50
      const detailed = calculateDetailedCostUsd({
        provider: "openai",
        model: "gpt-4o",
        promptTokens: 1_000_000,
        completionTokens: 100_000,
        cachedTokens: 800_000,
      });

      expect(detailed.pricingKnown).toBe(true);
      expect(detailed.billablePromptTokens).toBe(200_000);
      expect(detailed.cachedTokens).toBe(800_000);
      expect(detailed.estimatedCostUsd).toBe(2.5);
    });

    it("returns 0 cost for Ollama local models and handles unknown models explicitly", () => {
      const ollamaCost = calculateEstimatedCostUsd("custom-local-qwen", 500_000, 100_000, "ollama");
      expect(ollamaCost).toBe(0);
      expect(getProviderPricing("ollama", "custom-local-qwen").pricingKnown).toBe(true);

      const unknownPricing = getProviderPricing("openai", "future-unlisted-model-x");
      expect(unknownPricing.pricingKnown).toBe(false);
      expect(unknownPricing.promptRatePerMillion).toBeNull();

      const unknownCost = calculateDetailedCostUsd({
        provider: "openai",
        model: "future-unlisted-model-x",
        promptTokens: 10_000,
        completionTokens: 2_000,
      });
      expect(unknownCost.pricingKnown).toBe(false);
      expect(unknownCost.estimatedCostUsd).toBe(0);
      expect(unknownCost.note).toContain("Pricing unavailable");
    });

    it("computes reservation cost dynamically from provider pricing table instead of fixed constants", async () => {
      const gpt4oReservation = estimateReservationCostUsd({
        provider: "openai",
        model: "gpt-4o",
        estimatedPromptTokens: 4000,
        estimatedCompletionTokens: 2000,
      });
      const flashReservation = estimateReservationCostUsd({
        provider: "gemini",
        model: "gemini-2.5-flash",
        estimatedPromptTokens: 4000,
        estimatedCompletionTokens: 2000,
      });
      expect(gpt4oReservation).toBeGreaterThan(flashReservation);

      let capturedCost = -1;
      vi.spyOn(pool, "connect").mockResolvedValue({
        query: vi.fn().mockImplementation(async (sql: string, params?: any[]) => {
          if (typeof sql === "string" && sql.includes("INSERT INTO ai_budget_reservations")) {
            capturedCost = params?.[2];
            return { rows: [{ id: "res-dyn-1" }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
        release: vi.fn(),
      } as any);

      await reserveAiBudget("proj-budget-cost", {
        provider: "openai",
        model: "gpt-4o",
        estimatedPromptTokens: 4000,
        estimatedCompletionTokens: 2000,
      });

      expect(capturedCost).toBe(gpt4oReservation);
    });

    it("distinguishes primary vs reviewer usage in ReportingService.getAiUsageMetrics", async () => {
      vi.spyOn(pool, "query").mockImplementation(async (sql: any) => {
        if (typeof sql === "string" && sql.includes("SUM(prompt_tokens)")) {
          return {
            rows: [{ total_calls: "3", total_prompt: "2000", total_completion: "700", total_tokens: "2700", total_cost: "0.0045" }],
          } as any;
        }
        if (typeof sql === "string" && sql.includes("FROM ai_cache_savings_logs")) {
          return { rows: [{ saved_tokens: "0", saved_cost: "0" }] } as any;
        }
        if (typeof sql === "string" && sql.includes("GROUP BY provider")) {
          return {
            rows: [
              { provider: "gemini", calls: "2", tokens: "2000", cost: "0.0040" },
              { provider: "groq", calls: "1", tokens: "700", cost: "0.0005" },
            ],
          } as any;
        }
        if (typeof sql === "string" && sql.includes("GROUP BY model")) {
          return {
            rows: [
              { model: "gemini-2.5-flash", provider: "gemini", calls: "2", tokens: "2000", cost: "0.0040" },
              { model: "openai/gpt-oss-120b", provider: "groq", calls: "1", tokens: "700", cost: "0.0005" },
            ],
          } as any;
        }
        if (typeof sql === "string" && sql.includes("GROUP BY feature")) {
          return {
            rows: [
              { feature: "loop_test_generation", calls: "2", tokens: "2000", cost: "0.0040" },
              { feature: "two_stage_review", calls: "1", tokens: "700", cost: "0.0005" },
            ],
          } as any;
        }
        return { rows: [] } as any;
      });

      const reporting = new ReportingService();
      const usage = await reporting.getAiUsageMetrics("proj-usage-1");
      expect(usage.byRole).toEqual([
        { role: "primary", calls: 2, totalTokens: 2000, estimatedCostUsd: 0.004 },
        { role: "reviewer", calls: 1, totalTokens: 700, estimatedCostUsd: 0.0005 },
      ]);
      expect(usage.byModel[0].pricingKnown).toBe(true);
    });
  });

  // =========================================================================
  // Improvement 17: Per-Page Retry Handling in Legacy generateSiteTestCases
  // =========================================================================
  describe("Improvement 17: Per-page retry & partial coverage reporting", () => {
    const twoPagesSite = {
      baseUrl: "https://example.test",
      isLoggedIn: false,
      loginSteps: [],
      pages: [
        {
          url: "https://example.test/page-one",
          path: "/page-one",
          title: "Page One",
          headings: ["Page One Section"],
          text: "Page One Section items",
          elements: [{ tag: "button", text: "Refresh", selector: "#refresh-one" }],
        },
        {
          url: "https://example.test/page-two",
          path: "/page-two",
          title: "Page Two",
          headings: ["Page Two Dashboard"],
          text: "Page Two Dashboard content",
          elements: [{ tag: "button", text: "Create", selector: "#create-two" }],
        },
      ],
    };

    it("does not degrade Page 2 to fallback when Page 1 exhausts retryable errors", async () => {
      let callCount = 0;
      const mockProvider: AIProvider = {
        providerType: "gemini",
        defaultModel: "gemini-2.5-flash",
        generateText: async ({ prompt }) => {
          callCount++;
          if (prompt.includes("/page-one")) {
            throw new AIProviderError({
              message: "503 transient failure on page one",
              code: "PROVIDER_UNAVAILABLE",
              provider: "gemini",
              retryable: true,
            });
          }
          return {
            text: JSON.stringify([
              {
                title: "Click Create on Page Two",
                description: "Verify page two button interaction",
                steps: ["goto /page-two", "click #create-two", "expect text Page Two Dashboard"],
                expected_result: "Page Two Dashboard visible",
              },
            ]),
            promptTokens: 100,
            completionTokens: 50,
            totalTokens: 150,
            estimatedCostUsd: 0.0001,
            model: "gemini-2.5-flash",
            provider: "gemini",
            durationMs: 10,
            isUsageEstimated: false,
          };
        },
        testConnection: async () => ({
          success: true,
          provider: "gemini",
          model: "gemini-2.5-flash",
          latencyMs: 5,
        }),
      };

      const result = await generateSiteTestCases(twoPagesSite, "DemoApp", {
        provider: mockProvider,
        retryDelaysMs: [0, 0],
      });

      // Page 1 tried 3 times (initial + 2 retries), then Page 2 tried once and succeeded!
      expect(callCount).toBe(4);
      expect(result.generation_mode).toBe("mixed");
      expect(result.status).toBe("partial");
      expect(result.coverageComplete).toBe(false);
      expect(result.pageResults).toEqual([
        expect.objectContaining({
          path: "/page-one",
          status: "fallback",
          retries: 2,
          generatedCount: 1,
          errorCategory: "retryable",
        }),
        expect.objectContaining({
          path: "/page-two",
          status: "success",
          retries: 0,
          generatedCount: 1,
        }),
      ]);
      expect(result.testCases.some((tc) => tc.title === "Click Create on Page Two")).toBe(true);
    });

    it("stops immediately on BUDGET_EXCEEDED after Page 1 succeeds, marks Page 2 skipped, and reports partial coverage", async () => {
      const threePagesSite = {
        ...twoPagesSite,
        pages: [
          ...twoPagesSite.pages,
          {
            url: "https://example.test/page-three",
            path: "/page-three",
            title: "Page Three",
            headings: ["Page Three"],
            text: "Page Three details",
            elements: [],
          },
        ],
      };

      let calls = 0;
      const mockProvider: AIProvider = {
        providerType: "gemini",
        defaultModel: "gemini-2.5-flash",
        generateText: async ({ prompt }) => {
          calls++;
          if (prompt.includes("/page-one")) {
            return {
              text: JSON.stringify([
                {
                  title: "Verify Page One Refresh",
                  description: "Click refresh",
                  steps: ["goto /page-one", "click #refresh-one", "expect text Page One Section"],
                  expected_result: "Section visible",
                },
              ]),
              promptTokens: 80,
              completionTokens: 40,
              totalTokens: 120,
              estimatedCostUsd: 0.0001,
              model: "gemini-2.5-flash",
              provider: "gemini",
              durationMs: 10,
              isUsageEstimated: false,
            };
          }
          throw new AIProviderError({
            message: "AI budget exceeded",
            code: "BUDGET_EXCEEDED",
            provider: "gemini",
            statusCode: 429,
            retryable: false,
          });
        },
        testConnection: async () => ({
          success: true,
          provider: "gemini",
          model: "gemini-2.5-flash",
          latencyMs: 5,
        }),
      };

      const result = await generateSiteTestCases(threePagesSite, "DemoApp", {
        provider: mockProvider,
        retryDelaysMs: [0, 0],
      });

      // Only 2 calls (Page 1 succeeded, Page 2 hit BUDGET_EXCEEDED and stopped, Page 3 skipped without calling AI)
      expect(calls).toBe(2);
      expect(result.testCases).toHaveLength(1);
      expect(result.status).toBe("partial");
      expect(result.coverageComplete).toBe(false);
      expect(result.pageResults.map((p) => [p.path, p.status, p.errorCategory])).toEqual([
        ["/page-one", "success", undefined],
        ["/page-two", "failed", "budget_exceeded"],
        ["/page-three", "skipped", "budget_exceeded"],
      ]);
    });
  });
});
