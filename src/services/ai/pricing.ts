import { type AIProviderType } from "./types";

/**
 * Standard token pricing rates per 1M tokens (USD)
 */
export interface ProviderRate {
  promptRatePerMillion: number;
  completionRatePerMillion: number;
  cachedPromptRatePerMillion?: number;
}

export interface ProviderPricingInfo {
  provider: AIProviderType;
  model: string;
  promptRatePerMillion: number | null;
  completionRatePerMillion: number | null;
  cachedPromptRatePerMillion: number | null;
  isFreeApi: boolean;
  pricingKnown: boolean;
  note: string;
}

export interface DetailedCostResult {
  estimatedCostUsd: number;
  pricingKnown: boolean;
  billablePromptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  promptRatePerMillion: number | null;
  completionRatePerMillion: number | null;
  cachedPromptRatePerMillion: number | null;
  note: string;
}

export const DEFAULT_RATES: Record<string, ProviderRate> = {
  // Gemini
  "gemini-3.1-flash-lite": { promptRatePerMillion: 0.075, completionRatePerMillion: 0.3, cachedPromptRatePerMillion: 0.01875 },
  "gemini-2.5-flash": { promptRatePerMillion: 0.075, completionRatePerMillion: 0.3, cachedPromptRatePerMillion: 0.01875 },
  "gemini-2.5-flash-lite": { promptRatePerMillion: 0.075, completionRatePerMillion: 0.3, cachedPromptRatePerMillion: 0.01875 },
  "gemini-2.0-flash": { promptRatePerMillion: 0.1, completionRatePerMillion: 0.4, cachedPromptRatePerMillion: 0.025 },
  "gemini-1.5-flash": { promptRatePerMillion: 0.075, completionRatePerMillion: 0.3, cachedPromptRatePerMillion: 0.01875 },
  "gemini-1.5-pro": { promptRatePerMillion: 3.5, completionRatePerMillion: 10.5, cachedPromptRatePerMillion: 0.875 },
  "gemini-2.5-pro": { promptRatePerMillion: 3.5, completionRatePerMillion: 10.5, cachedPromptRatePerMillion: 0.875 },

  // OpenAI
  "gpt-4o": { promptRatePerMillion: 2.5, completionRatePerMillion: 10.0, cachedPromptRatePerMillion: 1.25 },
  "gpt-4o-mini": { promptRatePerMillion: 0.15, completionRatePerMillion: 0.6, cachedPromptRatePerMillion: 0.075 },
  "gpt-4-turbo": { promptRatePerMillion: 10.0, completionRatePerMillion: 30.0 },
  "gpt-3.5-turbo": { promptRatePerMillion: 0.5, completionRatePerMillion: 1.5 },
  "o3-mini": { promptRatePerMillion: 1.1, completionRatePerMillion: 4.4, cachedPromptRatePerMillion: 0.55 },
  "o1": { promptRatePerMillion: 15.0, completionRatePerMillion: 60.0, cachedPromptRatePerMillion: 7.5 },

  // Ollama (local execution - zero third-party API fee)
  "ollama": { promptRatePerMillion: 0.0, completionRatePerMillion: 0.0, cachedPromptRatePerMillion: 0.0 },

  // Groq
  "openai/gpt-oss-120b": { promptRatePerMillion: 0.15, completionRatePerMillion: 0.6, cachedPromptRatePerMillion: 0.075 },
  "llama-3.3-70b-versatile": { promptRatePerMillion: 0.59, completionRatePerMillion: 0.79 },
  "llama-3.1-8b-instant": { promptRatePerMillion: 0.05, completionRatePerMillion: 0.08 },
  "mixtral-8x7b-32768": { promptRatePerMillion: 0.24, completionRatePerMillion: 0.24 },
};

function findRateForModel(model: string, provider?: AIProviderType): ProviderRate | null {
  if (provider === "ollama") {
    return DEFAULT_RATES["ollama"];
  }

  const normalizedModel = (model || "").trim().toLowerCase();
  if (!normalizedModel) {
    return null;
  }

  if (DEFAULT_RATES[normalizedModel]) {
    return DEFAULT_RATES[normalizedModel];
  }

  // Match versioned model snapshots cleanly (e.g., gpt-4o-mini-2024-07-18 -> gpt-4o-mini,
  // gemini-2.5-flash-preview-05-20 -> gemini-2.5-flash) by longest prefix match.
  const sortedKeys = Object.keys(DEFAULT_RATES)
    .filter((k) => k !== "ollama")
    .sort((a, b) => b.length - a.length);

  for (const key of sortedKeys) {
    if (
      normalizedModel === key ||
      normalizedModel.startsWith(`${key}-`) ||
      normalizedModel.startsWith(`${key}:`)
    ) {
      return DEFAULT_RATES[key];
    }
  }

  return null;
}

/**
 * Resolves pricing information and disclosures for a given provider and model.
 */
export function getProviderPricing(
  provider: AIProviderType,
  model = "",
): ProviderPricingInfo {
  if (provider === "ollama") {
    return {
      provider: "ollama",
      model: model || "llama3.2",
      promptRatePerMillion: 0,
      completionRatePerMillion: 0,
      cachedPromptRatePerMillion: 0,
      isFreeApi: true,
      pricingKnown: true,
      note: "Local execution incurs no third-party API token fees (local hardware and electricity costs apply).",
    };
  }

  const rate = findRateForModel(model, provider);
  if (!rate) {
    return {
      provider,
      model: model || "unknown",
      promptRatePerMillion: null,
      completionRatePerMillion: null,
      cachedPromptRatePerMillion: null,
      isFreeApi: false,
      pricingKnown: false,
      note: `Pricing table entry unavailable for ${provider} model '${model || "unknown"}'; costs cannot be reliably estimated.`,
    };
  }

  return {
    provider,
    model: model || "default",
    promptRatePerMillion: rate.promptRatePerMillion,
    completionRatePerMillion: rate.completionRatePerMillion,
    cachedPromptRatePerMillion: rate.cachedPromptRatePerMillion ?? null,
    isFreeApi: false,
    pricingKnown: true,
    note: "Estimated pricing based on published token rates. Actual billed amounts depend on provider invoicing.",
  };
}

/**
 * Calculates detailed estimated cost for AI tokens in USD, accounting for provider cached tokens
 * without double-counting and handling unknown model pricing explicitly.
 */
export function calculateDetailedCostUsd(input: {
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  provider?: AIProviderType;
}): DetailedCostResult {
  const validPromptTokens = Math.max(0, input.promptTokens || 0);
  const validCompletionTokens = Math.max(0, input.completionTokens || 0);
  // Cached prompt tokens are a subset of promptTokens reported by Gemini/OpenAI; clamp so they never exceed promptTokens.
  const validCachedTokens = Math.min(validPromptTokens, Math.max(0, input.cachedTokens || 0));
  const billablePromptTokens = Math.max(0, validPromptTokens - validCachedTokens);

  if (input.provider === "ollama") {
    return {
      estimatedCostUsd: 0,
      pricingKnown: true,
      billablePromptTokens,
      cachedTokens: validCachedTokens,
      completionTokens: validCompletionTokens,
      promptRatePerMillion: 0,
      completionRatePerMillion: 0,
      cachedPromptRatePerMillion: 0,
      note: "Local Ollama execution incurs zero API token fee.",
    };
  }

  const rate = findRateForModel(input.model, input.provider);
  if (!rate) {
    return {
      estimatedCostUsd: 0,
      pricingKnown: false,
      billablePromptTokens,
      cachedTokens: validCachedTokens,
      completionTokens: validCompletionTokens,
      promptRatePerMillion: null,
      completionRatePerMillion: null,
      cachedPromptRatePerMillion: null,
      note: `Pricing unavailable for unknown model '${input.model || "unknown"}' (provider: ${input.provider || "unspecified"}).`,
    };
  }

  if (validPromptTokens === 0 && validCompletionTokens === 0) {
    return {
      estimatedCostUsd: 0,
      pricingKnown: true,
      billablePromptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      promptRatePerMillion: rate.promptRatePerMillion,
      completionRatePerMillion: rate.completionRatePerMillion,
      cachedPromptRatePerMillion: rate.cachedPromptRatePerMillion ?? null,
      note: "Zero tokens consumed.",
    };
  }

  const cachedRate = rate.cachedPromptRatePerMillion ?? rate.promptRatePerMillion;
  const uncachedPromptCost = (billablePromptTokens / 1_000_000) * rate.promptRatePerMillion;
  const cachedPromptCost = (validCachedTokens / 1_000_000) * cachedRate;
  const completionCost = (validCompletionTokens / 1_000_000) * rate.completionRatePerMillion;

  return {
    estimatedCostUsd: Number((uncachedPromptCost + cachedPromptCost + completionCost).toFixed(6)),
    pricingKnown: true,
    billablePromptTokens,
    cachedTokens: validCachedTokens,
    completionTokens: validCompletionTokens,
    promptRatePerMillion: rate.promptRatePerMillion,
    completionRatePerMillion: rate.completionRatePerMillion,
    cachedPromptRatePerMillion: cachedRate,
    note: "Estimated using published provider/model token rates.",
  };
}

/**
 * Calculates estimated cost for AI tokens in USD.
 * Note: Costs are estimations for budgeting/monitoring and do not represent exact third-party billing.
 */
export function calculateEstimatedCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
  provider?: AIProviderType,
  cachedTokens = 0,
): number {
  return calculateDetailedCostUsd({
    model,
    promptTokens,
    completionTokens,
    cachedTokens,
    provider,
  }).estimatedCostUsd;
}

/**
 * Computes conservative pre-flight budget reservation cost for a planned AI invocation
 * using the centralized pricing table rather than hardcoded constants.
 */
export function estimateReservationCostUsd(params: {
  provider?: AIProviderType;
  model?: string;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
}): number {
  const provider = params.provider || "gemini";
  const model = params.model || (provider === "groq" ? "openai/gpt-oss-120b" : provider === "openai" ? "gpt-4o-mini" : provider === "ollama" ? "llama3.2" : "gemini-3.1-flash-lite");
  return calculateEstimatedCostUsd(
    model,
    params.estimatedPromptTokens,
    params.estimatedCompletionTokens,
    provider,
  );
}
