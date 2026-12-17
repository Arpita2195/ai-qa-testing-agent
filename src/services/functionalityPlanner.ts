import { pool } from "../config/db";
import { isInfrastructureOrCdnPath, isErrorPageContent } from "./urlGuard";
import type { PageElement, PageData, ScrapedPage, SiteData } from "./pageReader";
import {
  type DiscoveredFunctionality,
  type PlannedScenario,
  type CoverageReport,
  slugify,
  normalizeFunctionalityName,
  generateFunctionalityId,
  slugifyPagePath,
  generateScenarioId,
} from "./planner/plannerTypesAndIds";
import { planScenariosForFunctionality } from "./planner/scenarioPlanner";

export {
  type DiscoveredFunctionality,
  type PlannedScenario,
  type CoverageReport,
  slugify,
  normalizeFunctionalityName,
  generateFunctionalityId,
  slugifyPagePath,
  generateScenarioId,
  planScenariosForFunctionality,
};

/**
 * Discovers distinct functionalities from a scraped page's DOM elements and structure.
 */
export function discoverPageFunctionalities(
  page: ScrapedPage | PageData,
  projectId: string,
): DiscoveredFunctionality[] {
  const functionalities: DiscoveredFunctionality[] = [];
  let pagePath = "path" in page && page.path ? page.path : "/";
  try {
    if (page.url) {
      const parsedUrl = new URL(page.url, "http://localhost");
      if (parsedUrl.search && !pagePath.includes("?")) {
        pagePath = parsedUrl.pathname + parsedUrl.search;
      } else if (!pagePath || pagePath === "/") {
        pagePath = parsedUrl.pathname + (parsedUrl.search || "");
      }
    }
  } catch {}

  // Exclude CDN/infrastructure routes (e.g. /cdn-cgi/*, /.well-known/*)
  if (isInfrastructureOrCdnPath(pagePath) || (page.url && isInfrastructureOrCdnPath(page.url))) {
    return [];
  }

  const headings = "headings" in page ? page.headings : [];
  const elements = page.elements || [];
  const pageTitle = "title" in page ? page.title : "";
  const pageText = "text" in page ? page.text : "";

  // Exclude error pages (e.g. 404 Not Found, 500 Internal Server Error)
  if (isErrorPageContent(pageTitle, headings, pageText)) {
    return [];
  }

  const isActionButtonEl = (el: PageElement) =>
    el.tag === "button" ||
    el.type === "button" ||
    el.type === "submit" ||
    el.role === "button" ||
    Boolean(el.selector && el.selector.includes('[role="button"]'));

  const pushFunctionality = (
    name: string,
    category: DiscoveredFunctionality["category"],
    funcElements: PageElement[],
    interactionDetails: DiscoveredFunctionality["interactionDetails"],
  ) => {
    functionalities.push({
      id: generateFunctionalityId(projectId, pagePath, category, name),
      projectId,
      name,
      category,
      pageUrl: page.url,
      pagePath,
      elements: funcElements,
      interactionDetails,
      status: "discovered",
    });
  };

  // 1 & 2. Per-Form Authentication (Login, Signup, Password Change) and CRUD Discovery
  const passwordInputs = elements.filter((el) => el.tag === "input" && el.type === "password");
  const authOwnedSelectors = new Set<string>();

  const classifyAuthElements = (
    groupElements: PageElement[],
  ): { actionType: "login" | "signup" | "password_change"; titlePrefix: string } => {
    const pwFields = groupElements.filter((el) => el.tag === "input" && el.type === "password");
    const descriptorText = [
      ...groupElements.map((el) => `${el.text} ${el.name || ""} ${el.placeholder || ""} ${el.label || ""} ${el.selector}`),
    ]
      .join(" ")
      .toLowerCase();

    const looksLikePasswordChange =
      /new.?password|current.?password|old.?password|change.?password|update.?password|reset.?password/i.test(
        descriptorText,
      );
    const looksLikeSignup =
      /sign\s*up|signup|register|registration|create\s*account|confirm.?password|repeat.?password|full.?name|first.?name|last.?name|agree|terms/i.test(
        descriptorText,
      );

    if (looksLikePasswordChange) {
      return { actionType: "password_change", titlePrefix: "Password Management" };
    }
    if (looksLikeSignup || pwFields.length >= 2) {
      return { actionType: "signup", titlePrefix: "User Registration" };
    }
    return { actionType: "login", titlePrefix: "User Authentication" };
  };

  // Group elements by explicit <form> selector when available
  const formGroups = new Map<string, PageElement[]>();
  const formTagElements = elements.filter((el) => el.tag === "form");
  for (const el of elements) {
    if (el.formSelector) {
      const list = formGroups.get(el.formSelector) || [];
      list.push(el);
      formGroups.set(el.formSelector, list);
    }
  }

  if (formGroups.size > 0) {
    let crudFormCount = 0;
    let authTypeCount = new Map<string, number>();

    for (const [formSel, groupEls] of formGroups.entries()) {
      const groupPasswords = groupEls.filter((el) => el.tag === "input" && el.type === "password");
      const formEl = formTagElements.find((f) => f.selector === formSel);
      const groupSubmit = groupEls.find(
        (el) =>
          isActionButtonEl(el) &&
          (el.type === "submit" || /save|create|add|new|submit|update|send|log\s*in|sign\s*in|sign\s*up|register|change|reset|continue/i.test(`${el.text} ${el.name || ""}`)),
      );

      if (groupPasswords.length > 0) {
        const { actionType, titlePrefix } = classifyAuthElements(groupEls);
        const count = (authTypeCount.get(actionType) || 0) + 1;
        authTypeCount.set(actionType, count);
        const labelHint = formEl?.label || formEl?.text || groupSubmit?.text || "";
        const suffix = count > 1 && labelHint ? ` (${labelHint.slice(0, 30)})` : "";
        const authEls = groupEls.filter((el) => el.tag !== "a");
        for (const el of authEls) authOwnedSelectors.add(el.selector);

        pushFunctionality(`${titlePrefix}${suffix} on ${pagePath}`, "authentication", authEls, {
          formSelector: formSel,
          submitSelector: groupSubmit?.selector,
          inputSelectors: authEls.filter((el) => el.tag === "input").map((el) => el.selector),
          actionType,
          headings,
        });
      } else {
        const crudInputs = groupEls.filter(
          (el) =>
            ((el.tag === "input" && !["password", "hidden"].includes(el.type || "")) ||
              el.tag === "textarea" ||
              el.tag === "select") &&
            !/^(search|filter|find|query)$/i.test(`${el.name || ""} ${el.placeholder || ""} ${el.text || ""}`.trim()),
        );
        if (crudInputs.length > 0 || (groupSubmit && !/search|filter|reset|clear/i.test(groupSubmit.text || ""))) {
          crudFormCount++;
          const formLabel = (formEl?.label || formEl?.name || groupSubmit?.text || "").trim().slice(0, 40);
          const formName =
            formLabel && crudFormCount > 0 && (formGroups.size > 1 || formLabel.toLowerCase() !== "submit")
              ? `${formLabel} Form on ${pagePath}`
              : `Data Submission Form on ${pagePath}`;
          const formEls = groupSubmit ? [...crudInputs, groupSubmit] : crudInputs;
          pushFunctionality(formName, "crud", formEls, {
            formSelector: formSel,
            submitSelector: groupSubmit?.selector,
            inputSelectors: crudInputs.map((el) => el.selector),
            actionType: "form_submission",
            headings,
          });
        }
      }
    }
  } else if (passwordInputs.length > 0) {
    // Fallback heuristic when elements do not carry formSelector (e.g. minimal page fixtures)
    const authControlInputs = elements.filter(
      (el) =>
        el.tag === "input" &&
        (el.type === "password" ||
          /email|user|login|name|confirm|current|new|otp|token/i.test(
            `${el.type || ""} ${el.name || ""} ${el.placeholder || ""} ${el.label || ""} ${el.text || ""}`,
          )),
    );
    const authSubmit = elements.find(
      (el) =>
        isActionButtonEl(el) &&
        (/log\s*in|sign\s*in|sign\s*up|register|change\s*password|reset\s*password|continue/i.test(
          `${el.text} ${el.name || ""}`,
        ) ||
          el.type === "submit"),
    );
    const authElements = authSubmit
      ? Array.from(new Set([...authControlInputs, authSubmit]))
      : authControlInputs;
    const { actionType, titlePrefix } = classifyAuthElements(authElements);
    for (const el of authElements) authOwnedSelectors.add(el.selector);

    pushFunctionality(
      `${titlePrefix} on ${pagePath}`,
      "authentication",
      authElements.length > 0 ? authElements : passwordInputs,
      {
        submitSelector: authSubmit?.selector,
        inputSelectors: authControlInputs.map((el) => el.selector),
        actionType,
        headings,
      },
    );
  }

  // Helper: check if element is inside global navigation layout
  const isLayoutElement = (el: PageElement) =>
    Boolean(el.selector && /(aside|app-sidebar|\.sidebar|header|app-header|\.navbar)/i.test(el.selector));

  // Action Controls & Remaining Non-Auth CRUD Forms
  const actionButtons = elements.filter((el) => {
    if (!isActionButtonEl(el)) return false;
    if (authOwnedSelectors.has(el.selector)) return false;
    const text = (el.text || "").trim();
    const sel = (el.selector || "").toLowerCase();
    if (/palette|theme|dark-mode|light-mode/i.test(sel)) return false;
    if (/^(close|x|dismiss)$/i.test(text)) return false;
    return text.length > 0 || el.type === "submit";
  });

  // Action buttons that are operational triggers or creation actions
  const operationalButtons = actionButtons.filter((el) => {
    const t = `${el.text} ${el.name || ""} ${el.selector || ""}`.toLowerCase();
    return (
      /create|trigger|process|run|execute|dispatch|sync|export|download|quota|setting/i.test(t) &&
      !/^(search|filter|apply\s*filters?|clear|reset)$/i.test(el.text.trim())
    );
  });

  // Non-auth text inputs remaining outside already-handled forms
  const formInputs = elements.filter(
    (el) =>
      !authOwnedSelectors.has(el.selector) &&
      (!el.formSelector || formGroups.size === 0) &&
      ((el.tag === "input" && !["password", "hidden"].includes(el.type || "")) || el.tag === "textarea") &&
      !/search|filter|find|query|key/i.test(`${el.name || ""} ${el.placeholder || ""} ${el.text || ""}`),
  );

  const formSubmitButton = actionButtons.find((el) =>
    /save|create|add|new|submit|update|send/i.test(`${el.text} ${el.name || ""}`) || el.type === "submit",
  );

  if (operationalButtons.length > 0 && (formGroups.size === 0 || operationalButtons.some((b) => !b.formSelector))) {
    const buttonLabels = operationalButtons.map((b) => b.text.slice(0, 30));
    const formElements = [...formInputs, ...operationalButtons];
    pushFunctionality(
      `Action Controls & Operations (${buttonLabels.slice(0, 3).join(", ")}) on ${pagePath}`,
      "crud",
      formElements.length > 0 ? formElements : operationalButtons,
      {
        submitSelector: operationalButtons[0].selector,
        inputSelectors: formInputs.map((el) => el.selector),
        actionButtons: operationalButtons.map((b) => ({ text: b.text, selector: b.selector })),
        actionType: "action_controls",
        headings,
      },
    );
  } else if (formInputs.length > 0 && formSubmitButton && formGroups.size === 0) {
    const formElements = [...formInputs, formSubmitButton];
    pushFunctionality(`Data Submission Form on ${pagePath}`, "crud", formElements, {
      submitSelector: formSubmitButton.selector,
      inputSelectors: formInputs.map((el) => el.selector),
      actionType: "form_submission",
      headings,
    });
  }

  // 3. Identify Search & Filtering Controls
  const searchInputs = elements.filter(
    (el) =>
      el.tag === "input" &&
      /search|filter|find|query|key/i.test(`${el.name || ""} ${el.placeholder || ""} ${el.text || ""} ${el.type || ""}`),
  );
  const filterSelects = elements.filter(
    (el) =>
      !authOwnedSelectors.has(el.selector) &&
      (el.tag === "select" ||
        (el.tag !== "button" && el.tag !== "input" && (
          Boolean(el.options && el.options.length > 0) ||
          (el.selector && /dropdown|select|filter|module|plan/i.test(el.selector))
        ))),
  );
  const filterButtons = actionButtons.filter((el) =>
    /search|filter|apply|reset|clear/i.test(el.text || ""),
  );

  if (searchInputs.length > 0 || filterSelects.length > 0 || filterButtons.length > 0) {
    const seen = new Set<string>();
    const searchFilterElements: PageElement[] = [];
    for (const el of [...searchInputs, ...filterSelects, ...filterButtons]) {
      const key = el.selector || `${el.tag}:${el.text}`;
      if (!seen.has(key)) {
        seen.add(key);
        searchFilterElements.push(el);
      }
    }

    const filterLabels = [
      ...searchInputs.map((i) => i.placeholder || i.name || "Search"),
      ...filterSelects.map((s) => s.placeholder || s.name || s.text || "Filter"),
      ...filterButtons.map((b) => b.text),
    ].filter(Boolean);

    pushFunctionality(
      `Search & Filtering Controls (${filterLabels.slice(0, 3).join(", ") || "Filters"}) on ${pagePath}`,
      "search_filter",
      searchFilterElements,
      {
        inputSelectors: [...searchInputs, ...filterSelects].map((el) => el.selector),
        submitSelector: filterButtons.find((b) => /apply|search|filter/i.test(b.text))?.selector,
        actionType: "search_filter",
        headings,
      },
    );
  }

  // 4. Identify Tab View Navigation
  const tabElements = elements.filter(
    (el) =>
      (el.selector && /tab|p-tabview/i.test(el.selector)) ||
      el.role === "tab" ||
      (el.tag === "button" && /tab/i.test(el.selector || "")) ||
      (el.selector && /views\s*settings|pickwave/i.test(`${el.text} ${el.selector}`)),
  );
  if (tabElements.length > 1) {
    const tabLabels = tabElements.map((t) => t.text).filter(Boolean);
    pushFunctionality(
      `Tab View Controls (${tabLabels.slice(0, 3).join(", ")}) on ${pagePath}`,
      "navigation",
      tabElements,
      {
        tabs: tabElements.map((t) => ({ text: t.text, selector: t.selector })),
        actionType: "tab_navigation",
        headings,
      },
    );
  }

  // 5. Identify Data Records & Tables
  const tableElements = elements.filter(
    (el) => el.tag === "table" || (el.selector && /table|datatable|grid/i.test(el.selector)),
  );
  const thElements = elements.filter(
    (el) => el.tag === "th" || (el.selector && /header|column/i.test(el.selector)),
  );
  if (tableElements.length > 0 || thElements.length > 0) {
    const columnHeaders = thElements.map((th) => th.text).filter(Boolean);
    pushFunctionality(
      `Data Records Table${columnHeaders.length > 0 ? ` (${columnHeaders.slice(0, 4).join(", ")})` : ""} on ${pagePath}`,
      "data_display",
      [...tableElements, ...thElements],
      {
        columnHeaders,
        tableSelector: tableElements[0]?.selector,
        actionType: "data_table",
        headings,
      },
    );
  }

  // 6. Identify In-Page Navigation / Non-layout Links
  const navLinks = elements.filter(
    (el) =>
      (el.tag === "a" && el.href) ||
      (el.tag === "button" && /tab|nav|menu|page/i.test(`${el.selector} ${el.text}`)),
  );
  const inPageLinks = navLinks.filter((el) => !isLayoutElement(el));
  const linksToUse = inPageLinks.length > 0 ? inPageLinks : navLinks;

  if (linksToUse.length > 0 && tabElements.length <= 1 && functionalities.filter((f) => f.category === "navigation").length === 0) {
    pushFunctionality(`Navigation & Interactive Links on ${pagePath}`, "navigation", linksToUse.slice(0, 15), {
      actionType: "navigation",
      headings,
    });
  }

  // 7. Default General Page Functionality if no specific sub-features matched
  if (functionalities.length === 0) {
    pushFunctionality(`Content & View Verification on ${pagePath}`, "data_display", elements.slice(0, 20), {
      actionType: "page_display",
      headings,
    });
  }

  return functionalities;
}

/**
 * Saves discovered functionalities and their planned scenarios to the database.
 */
export async function persistFunctionalitiesAndScenarios(
  projectId: string,
  functionalities: DiscoveredFunctionality[],
  scenarios: PlannedScenario[],
): Promise<{ savedFunctionalities: number; savedScenarios: number }> {
  let savedFunctionalities = 0;
  let savedScenarios = 0;

  for (const func of functionalities) {
    const res = await pool.query(
      `INSERT INTO functionality_inventory
         (id, project_id, name, category, page_url, page_path, elements, interaction_details, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE
       SET name = EXCLUDED.name,
           elements = EXCLUDED.elements,
           interaction_details = EXCLUDED.interaction_details,
           updated_at = NOW()
       RETURNING id`,
      [
        func.id,
        projectId,
        func.name,
        func.category,
        func.pageUrl,
        func.pagePath,
        JSON.stringify(func.elements),
        JSON.stringify(func.interactionDetails),
        func.status,
      ],
    );
    if ((res.rowCount ?? 0) > 0) savedFunctionalities++;
  }

  for (const scen of scenarios) {
    const res = await pool.query(
      `INSERT INTO scenario_checklists
         (project_id, functionality_id, scenario_id, title, description, category, priority, expected_behavior, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (project_id, scenario_id) DO UPDATE
       SET functionality_id = EXCLUDED.functionality_id,
           title = EXCLUDED.title,
           description = EXCLUDED.description,
           category = EXCLUDED.category,
           priority = EXCLUDED.priority,
           expected_behavior = EXCLUDED.expected_behavior,
           updated_at = NOW()
       RETURNING id`,
      [
        projectId,
        scen.functionalityId,
        scen.scenarioId,
        scen.title,
        scen.description,
        scen.category,
        scen.priority,
        scen.expectedBehavior,
        scen.status,
      ],
    );
    if ((res.rowCount ?? 0) > 0) savedScenarios++;
  }

  return { savedFunctionalities, savedScenarios };
}

/**
 * Retrieves all discovered functionalities for a project.
 */
export async function getProjectFunctionalities(
  projectId: string,
): Promise<DiscoveredFunctionality[]> {
  const res = await pool.query(
    `SELECT id, project_id AS "projectId", name, category, page_url AS "pageUrl",
            page_path AS "pagePath", elements, interaction_details AS "interactionDetails", status
     FROM functionality_inventory
     WHERE project_id = $1
     ORDER BY created_at ASC`,
    [projectId],
  );
  return res.rows;
}

/**
 * Retrieves planned scenarios for a project, optionally filtered by functionality or status.
 */
export async function getProjectScenarios(
  projectId: string,
  options: { functionalityId?: string; status?: string } = {},
): Promise<PlannedScenario[]> {
  let query = `
    SELECT id, project_id AS "projectId", functionality_id AS "functionalityId",
           scenario_id AS "scenarioId", title, description, category, priority,
           expected_behavior AS "expectedBehavior", status, test_case_id AS "testCaseId"
    FROM scenario_checklists
    WHERE project_id = $1
  `;
  const params: unknown[] = [projectId];

  if (options.functionalityId) {
    params.push(options.functionalityId);
    query += ` AND functionality_id = $${params.length}`;
  }
  if (options.status) {
    params.push(options.status);
    query += ` AND status = $${params.length}`;
  }

  query += ` ORDER BY created_at ASC`;
  const res = await pool.query(query, params);
  return res.rows;
}

/**
 * Calculates deterministic coverage statistics comparing planned vs generated scenarios.
 */
export async function calculateCoverage(projectId: string): Promise<CoverageReport> {
  const funcsRes = await pool.query(
    `SELECT COUNT(*)::int AS total FROM functionality_inventory WHERE project_id = $1`,
    [projectId],
  );
  const totalFunctionalities = funcsRes.rows[0]?.total || 0;

  const scenariosRes = await pool.query<{
    category: "positive" | "negative" | "boundary" | "edge_case";
    status: "planned" | "generated" | "failed" | "skipped";
    count: number;
  }>(
    `SELECT sc.category,
            CASE WHEN sc.status = 'generated' AND tc.id IS NOT NULL THEN 'generated'
                 WHEN sc.status = 'failed' THEN 'failed'
                 WHEN sc.status = 'skipped' THEN 'skipped'
                 ELSE 'planned'
            END AS status,
            COUNT(*)::int AS count
     FROM scenario_checklists sc
     LEFT JOIN test_cases tc ON sc.test_case_id = tc.id
     WHERE sc.project_id = $1
     GROUP BY sc.category,
              CASE WHEN sc.status = 'generated' AND tc.id IS NOT NULL THEN 'generated'
                   WHEN sc.status = 'failed' THEN 'failed'
                   WHEN sc.status = 'skipped' THEN 'skipped'
                   ELSE 'planned'
              END`,
    [projectId],
  );

  const categories = ["positive", "negative", "boundary", "edge_case"] as const;
  const byCategory: CoverageReport["byCategory"] = {
    positive: { planned: 0, generated: 0, percent: 0 },
    negative: { planned: 0, generated: 0, percent: 0 },
    boundary: { planned: 0, generated: 0, percent: 0 },
    edge_case: { planned: 0, generated: 0, percent: 0 },
  };

  let totalScenariosPlanned = 0;
  let totalScenariosGenerated = 0;

  for (const row of scenariosRes.rows) {
    const cat = row.category;
    if (byCategory[cat]) {
      byCategory[cat].planned += row.count;
      totalScenariosPlanned += row.count;
      if (row.status === "generated") {
        byCategory[cat].generated += row.count;
        totalScenariosGenerated += row.count;
      }
    }
  }

  for (const cat of categories) {
    const planned = byCategory[cat].planned;
    const gen = byCategory[cat].generated;
    byCategory[cat].percent = planned > 0 ? Number(((gen / planned) * 100).toFixed(1)) : 0;
  }

  const overallCoveragePercent =
    totalScenariosPlanned > 0
      ? Number(((totalScenariosGenerated / totalScenariosPlanned) * 100).toFixed(1))
      : 0;

  return {
    projectId,
    totalFunctionalities,
    totalScenariosPlanned,
    totalScenariosGenerated,
    totalScenariosMissing: Math.max(0, totalScenariosPlanned - totalScenariosGenerated),
    overallCoveragePercent,
    byCategory,
  };
}

