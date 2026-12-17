export type ProjectHealthStatus = "HEALTHY" | "NEEDS_ATTENTION" | "AT_RISK" | "NOT_EVALUATED";

export type FailureClassification =
  | "inconclusive_result"
  | "flaky_failure"
  | "authentication_failure"
  | "network_failure"
  | "infrastructure_failure"
  | "application_defect"
  | "script_or_selector_failure"
  | "unclassified_failure";

export interface DefectSummary {
  confirmed: {
    critical_high: number;
    medium: number;
    low: number;
    total: number;
  };
  suspected: {
    critical_high: number;
    medium: number;
    low: number;
    total: number;
  };
  dismissed: number;
  confirmedDefects?: {
    critical?: number;
    high?: number;
    critical_high?: number;
    medium: number;
    low: number;
    total: number;
  };
  suspectedDefects?: {
    critical?: number;
    high?: number;
    critical_high?: number;
    medium: number;
    low: number;
    total: number;
  };
  dismissedDefects?: number;
}

export interface DomainHealth {
  status: ProjectHealthStatus;
  runId: string | null;
  runType: string | null;
  passRate: number | null;
  flakyRate: number | null;
  conclusiveCoverage: number | null;
  totalConclusiveResults: number;
  passedResults: number;
  failedResults: number;
  reasons: string[];
}

export interface DiscoveryMetrics {
  totalDiscovered?: number;
  visitedCount?: number;
  queuedCount?: number;
  failedCount?: number;
  skippedCount?: number;
  coveragePercent?: number;
  failureRatePercent?: number;
  failureRate?: number;
  healthStatus?: "HEALTHY" | "DEGRADED" | "AT_RISK" | "NOT_CRAWLED";
  totalCrawledPages?: number;
  failedPages?: number;
}

export function computeProjectHealth(params: {
  defects: DefectSummary | any;
  discovery: DiscoveryMetrics | any;
  webHealth: DomainHealth | ProjectHealthStatus;
  apiHealth: DomainHealth | ProjectHealthStatus;
  latestWebRun?: any;
  latestApiRun?: any;
}): {
  overallStatus: ProjectHealthStatus;
  overallHealth: ProjectHealthStatus;
  label: string;
  reasons: string[];
  webHealth: DomainHealth;
  apiHealth: DomainHealth;
} {
  const { defects, discovery } = params;
  const webHealth: DomainHealth =
    typeof params.webHealth === "string"
      ? {
          status: params.webHealth,
          runId: params.latestWebRun?.id || null,
          runType: "web",
          passRate: params.latestWebRun?.passRate ?? null,
          flakyRate: null,
          conclusiveCoverage: null,
          totalConclusiveResults: 0,
          passedResults: 0,
          failedResults: 0,
          reasons: params.webHealth === "AT_RISK" ? ["Web testing domain is AT_RISK"] : [],
        }
      : params.webHealth;

  const apiHealth: DomainHealth =
    typeof params.apiHealth === "string"
      ? {
          status: params.apiHealth,
          runId: params.latestApiRun?.id || null,
          runType: "api",
          passRate: params.latestApiRun?.passRate ?? null,
          flakyRate: null,
          conclusiveCoverage: null,
          totalConclusiveResults: 0,
          passedResults: 0,
          failedResults: 0,
          reasons: params.apiHealth === "AT_RISK" ? ["API testing domain is AT_RISK"] : [],
        }
      : params.apiHealth;

  const reasons: string[] = [];

  const confirmedCritHigh =
    defects?.confirmed?.critical_high ??
    ((defects?.confirmedDefects?.critical || 0) + (defects?.confirmedDefects?.high || 0));
  const confirmedMedium =
    defects?.confirmed?.medium ??
    (defects?.confirmedDefects?.medium || 0);
  const suspectedCritHigh =
    defects?.suspected?.critical_high ??
    ((defects?.suspectedDefects?.critical || 0) + (defects?.suspectedDefects?.high || 0));

  const discFailureRate =
    discovery?.failureRatePercent ??
    discovery?.failureRate ??
    0;
  const isCrawlAtRisk =
    discovery?.healthStatus === "AT_RISK" || discFailureRate >= 20;
  const isCrawlDegraded =
    discovery?.healthStatus === "DEGRADED" || discFailureRate >= 10;

  // Precedence 1: Confirmed Critical/High Defects
  if (confirmedCritHigh >= 1) {
    reasons.push(
      `Critical project risk: ${confirmedCritHigh} confirmed critical/high product defect(s) unresolved.`
    );
    return {
      overallStatus: "AT_RISK",
      overallHealth: "AT_RISK",
      label: "At Risk • Confirmed Critical Defect",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  // Precedence 2: Severe Discovery Crash
  if (isCrawlAtRisk) {
    reasons.push(`Website discovery failed: ${discFailureRate}% crawl failure rate exceeded threshold.`);
    return {
      overallStatus: "AT_RISK",
      overallHealth: "AT_RISK",
      label: "At Risk • Severe Crawl Failure",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  // Precedence 3: Both Domains Untested
  if (webHealth.status === "NOT_EVALUATED" && apiHealth.status === "NOT_EVALUATED") {
    if (confirmedMedium >= 3) {
      reasons.push(`Warning: ${confirmedMedium} confirmed medium product defect(s) unresolved.`);
      return {
        overallStatus: "NEEDS_ATTENTION",
        overallHealth: "NEEDS_ATTENTION",
        label: "Needs Attention • Confirmed Defects",
        reasons,
        webHealth,
        apiHealth,
      };
    }
    if (isCrawlDegraded) {
      reasons.push(`Website discovery degraded: ${discovery?.failedCount || 0} page(s) failed during exploration.`);
      return {
        overallStatus: "NEEDS_ATTENTION",
        overallHealth: "NEEDS_ATTENTION",
        label: "Needs Attention • Crawl Degraded",
        reasons,
        webHealth,
        apiHealth,
      };
    }
    reasons.push("No conclusive test execution telemetry exists for web or API testing.");
    if (suspectedCritHigh > 0) {
      reasons.push(
        `Notice: ${suspectedCritHigh} suspected critical/high defect(s) pending QA triage.`
      );
    }
    return {
      overallStatus: "NOT_EVALUATED",
      overallHealth: "NOT_EVALUATED",
      label: "Not Evaluated • Untested",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  // Precedence 4: Domain Severity Dominance
  if (webHealth.status === "AT_RISK" || apiHealth.status === "AT_RISK") {
    if (webHealth.status === "AT_RISK") {
      reasons.push(...(webHealth.reasons.length > 0 ? webHealth.reasons : ["Web testing domain is AT_RISK"]));
    }
    if (apiHealth.status === "AT_RISK") {
      reasons.push(...(apiHealth.reasons.length > 0 ? apiHealth.reasons : ["API testing domain is AT_RISK"]));
    }
    return {
      overallStatus: "AT_RISK",
      overallHealth: "AT_RISK",
      label: "At Risk",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  if (webHealth.status === "NEEDS_ATTENTION" || apiHealth.status === "NEEDS_ATTENTION") {
    reasons.push(...webHealth.reasons);
    reasons.push(...apiHealth.reasons);
    return {
      overallStatus: "NEEDS_ATTENTION",
      overallHealth: "NEEDS_ATTENTION",
      label: "Needs Attention",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  if (confirmedMedium >= 3) {
    reasons.push(`Warning: ${confirmedMedium} confirmed medium product defect(s) unresolved.`);
    return {
      overallStatus: "NEEDS_ATTENTION",
      overallHealth: "NEEDS_ATTENTION",
      label: "Needs Attention • Confirmed Medium Defects",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  if (isCrawlDegraded) {
    reasons.push(`Website discovery degraded: ${discovery?.failedCount || 0} page(s) failed during exploration.`);
    return {
      overallStatus: "NEEDS_ATTENTION",
      overallHealth: "NEEDS_ATTENTION",
      label: "Needs Attention • Crawl Degraded",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  if (suspectedCritHigh > 0) {
    reasons.push(
      `Notice: ${suspectedCritHigh} suspected critical/high defect(s) pending QA triage.`
    );
  }

  // Both Healthy or One Healthy + One Untested
  if (webHealth.status === "HEALTHY" && apiHealth.status === "HEALTHY") {
    reasons.push("All quality bars met across Web and API testing.");
    return {
      overallStatus: "HEALTHY",
      overallHealth: "HEALTHY",
      label: "Healthy",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  if (webHealth.status === "HEALTHY" && apiHealth.status === "NOT_EVALUATED") {
    reasons.push("Web testing quality bars met. API testing not evaluated.");
    return {
      overallStatus: "HEALTHY",
      overallHealth: "HEALTHY",
      label: "Healthy • API Untested",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  if (webHealth.status === "NOT_EVALUATED" && apiHealth.status === "HEALTHY") {
    reasons.push("API testing quality bars met. Web testing not evaluated.");
    return {
      overallStatus: "HEALTHY",
      overallHealth: "HEALTHY",
      label: "Healthy • Web Untested",
      reasons,
      webHealth,
      apiHealth,
    };
  }

  return {
    overallStatus: "NOT_EVALUATED",
    overallHealth: "NOT_EVALUATED",
    label: "Not Evaluated",
    reasons,
    webHealth,
    apiHealth,
  };
}

export function classifyFailure(params: {
  status: string;
  errorMessage?: string | null;
  error?: string | null;
  flaky?: boolean;
  retryCount?: number;
  attempts?: any;
  previousRunStatus?: string;
  actualStatus?: number | null;
  actualStatusCode?: number | null;
  expectedStatus?: number | null;
  expectedStatusCode?: number | null;
  testType?: string | null;
  expectedResult?: string | null;
  scenarioCategory?: string | null;
  bugReportClassification?: string | null;
  bugReportStatus?: string | null;
  domain?: "web" | "api";
}): { classification: FailureClassification; label: string; confidenceScore: number } {
  const {
    status,
    errorMessage,
    error,
    flaky,
    previousRunStatus,
    attempts = [],
    actualStatus = params.actualStatusCode ?? null,
    expectedStatus = params.expectedStatusCode ?? null,
    testType,
    expectedResult = "",
    scenarioCategory,
    bugReportClassification,
    bugReportStatus,
  } = params;

  const rawError = errorMessage ?? error ?? "";
  const msg = rawError.toLowerCase();
  const exp = (expectedResult || "").toLowerCase();
  const isNegativeIntent =
    testType === "negative" ||
    scenarioCategory === "negative" ||
    /(invalid|negative|error message|unauthorized|access denied|should fail)/i.test(exp);

  // Step 1: Inconclusive check (FIRST)
  if (status === "inconclusive" || /(timed out before assertion|inconclusive)/i.test(msg)) {
    return { classification: "inconclusive_result", label: "Inconclusive Result", confidenceScore: 0.95 };
  }

  // Step 2: Flaky test check
  let hasAttemptTransition = false;
  if (Array.isArray(attempts) && attempts.length > 1) {
    const statuses = attempts.map((a: any) => a?.status);
    hasAttemptTransition = statuses.includes("passed") && statuses.includes("failed");
  }
  if (flaky === true || previousRunStatus === "passed" || hasAttemptTransition) {
    return { classification: "flaky_failure", label: "Flaky Test", confidenceScore: 0.85 };
  }

  // Step 3: Authentication failure check (evidence-based)
  if (
    (actualStatus === 401 || actualStatus === 403) &&
    expectedStatus !== 401 &&
    expectedStatus !== 403
  ) {
    return { classification: "authentication_failure", label: "Authentication Failure", confidenceScore: 0.9 };
  }
  if (
    /(401 unauthorized|403 forbidden|csrf token|jwt expired|session expired|invalid token|authentication failed)/i.test(
      msg
    )
  ) {
    if (isNegativeIntent) {
      return { classification: "script_or_selector_failure", label: "Script / Assertion Failure", confidenceScore: 0.85 };
    }
    if (testType === "positive" || /(dashboard|logged in|welcome|success)/i.test(exp)) {
      return { classification: "authentication_failure", label: "Authentication Failure", confidenceScore: 0.9 };
    }
    return { classification: "unclassified_failure", label: "Unclassified Failure", confidenceScore: 0.5 };
  }

  // Step 4: Network failure check
  if (
    /(econnrefused|enotfound|etimedout|econnreset|net::err_|dns_probe_|fetch failed|socket hang up)/i.test(
      msg
    ) ||
    (actualStatus === 0 && msg.includes("network"))
  ) {
    return { classification: "network_failure", label: "Network Failure", confidenceScore: 0.9 };
  }

  // Step 5: Infrastructure failure check
  if (
    actualStatus === 502 ||
    actualStatus === 503 ||
    actualStatus === 504 ||
    /(502 bad gateway|503 service unavailable|504 gateway timeout|database connection|redis connection|out of memory|browser disconnected|target closed|target page, context or browser has been closed|crashed)/i.test(
      msg
    )
  ) {
    return { classification: "infrastructure_failure", label: "Infrastructure Failure", confidenceScore: 0.95 };
  }

  // Step 6: Application defect check (Requires verified evidence!)
  if (bugReportStatus === "confirmed" && bugReportClassification === "product_bug") {
    return { classification: "application_defect", label: "Application Defect (Confirmed)", confidenceScore: 0.95 };
  }
  if (/(assertionerror|expect\(received\)\.toequal|expected status to be|actual_status does not match|expected .* to deeply equal)/i.test(msg)) {
    return { classification: "application_defect", label: "Application Defect", confidenceScore: 0.85 };
  }

  // Step 7: Script or selector failure check
  if (
    /(waiting for locator|element not found|locator\.click|timeout \d+ms exceeded while waiting for locator|strict mode violation)/i.test(
      msg
    )
  ) {
    return { classification: "script_or_selector_failure", label: "Script / Selector Failure", confidenceScore: 0.85 };
  }

  // Step 8: Default fallback for missing or insufficient evidence
  return { classification: "unclassified_failure", label: "Unclassified Failure", confidenceScore: 0.5 };
}
