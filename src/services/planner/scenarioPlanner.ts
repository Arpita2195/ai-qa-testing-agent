import {
  type DiscoveredFunctionality,
  type PlannedScenario,
  generateScenarioId,
} from "./plannerTypesAndIds";

/**
 * Plans a scenario checklist covering positive, negative, boundary, and edge-case
 * test scenarios for a given functionality.
 */
export function planScenariosForFunctionality(
  func: DiscoveredFunctionality,
): PlannedScenario[] {
  const scenarios: PlannedScenario[] = [];
  const elements = func.elements || [];

  switch (func.category) {
    case "authentication": {
      scenarios.push({
        scenarioId: generateScenarioId(func, "positive", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Valid credentials authentication on ${func.pagePath}`,
        description: `Verify user can log in with valid credentials and transition to the authenticated view.`,
        category: "positive",
        priority: "critical",
        expectedBehavior: `User is successfully authenticated and redirected away from login or sees dashboard.`,
        status: "planned",
      });

      scenarios.push({
        scenarioId: generateScenarioId(func, "negative", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Invalid password rejection on ${func.pagePath}`,
        description: `Verify login attempt with wrong password displays appropriate error message and does not authenticate.`,
        category: "negative",
        priority: "high",
        expectedBehavior: `Error notification is displayed and password field remains available.`,
        status: "planned",
      });

      scenarios.push({
        scenarioId: generateScenarioId(func, "negative", 2),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Empty fields submission validation on ${func.pagePath}`,
        description: `Verify submitting empty username or password triggers required field validation.`,
        category: "negative",
        priority: "medium",
        expectedBehavior: `Validation alert or inline error prompts user to fill required fields.`,
        status: "planned",
      });

      scenarios.push({
        scenarioId: generateScenarioId(func, "boundary", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Maximum input length threshold on ${func.pagePath}`,
        description: `Verify username and password fields gracefully handle maximum allowed character lengths without crashing.`,
        category: "boundary",
        priority: "medium",
        expectedBehavior: `Input is bounded or rejected cleanly without unhandled server exception.`,
        status: "planned",
      });

      scenarios.push({
        scenarioId: generateScenarioId(func, "edge_case", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Whitespace handling in credentials on ${func.pagePath}`,
        description: `Verify handling of leading and trailing spaces in email/username field.`,
        category: "edge_case",
        priority: "low",
        expectedBehavior: `Spaces are trimmed appropriately or validated with clear error message.`,
        status: "planned",
      });
      break;
    }

    case "search_filter": {
      const searchEl = elements.find(
        (el) =>
          el.tag === "input" &&
          /search|filter|find|query|key/i.test(`${el.name || ""} ${el.placeholder || ""} ${el.text || ""}`),
      );
      const searchLabel = searchEl?.placeholder || searchEl?.name || "search";

      const selectEl = elements.find(
        (el) => el.tag === "select" || Boolean(el.options && el.options.length > 0) || (el.selector && /dropdown|select/i.test(el.selector)),
      );
      const selectLabel = selectEl?.placeholder || selectEl?.name || selectEl?.text || "filter";

      const applyBtn = elements.find(
        (el) => (el.tag === "button" || el.type === "button") && /apply|search|filter/i.test(el.text || ""),
      );
      const clearBtn = elements.find(
        (el) => (el.tag === "button" || el.type === "button") && /clear|reset/i.test(el.text || ""),
      );

      scenarios.push({
        scenarioId: generateScenarioId(func, "positive", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Filter records by query using "${searchLabel}" input on ${func.pagePath}`,
        description: `Verify entering a query into "${searchLabel}" and triggering filter renders matching records.`,
        category: "positive",
        priority: "high",
        expectedBehavior: `Matching items are rendered in the results list.`,
        status: "planned",
      });

      if (selectEl) {
        scenarios.push({
          scenarioId: generateScenarioId(func, "positive", 2),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Filter records by category using "${selectLabel}" dropdown on ${func.pagePath}`,
          description: `Verify selecting an option from "${selectLabel}" updates table rows accordingly.`,
          category: "positive",
          priority: "medium",
          expectedBehavior: `Filtered items matching the selected dropdown criteria are displayed.`,
          status: "planned",
        });
      } else if (applyBtn) {
        scenarios.push({
          scenarioId: generateScenarioId(func, "positive", 2),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Apply filter criteria using "${applyBtn.text}" button on ${func.pagePath}`,
          description: `Verify clicking "${applyBtn.text}" applies all active filter fields to the results.`,
          category: "positive",
          priority: "medium",
          expectedBehavior: `Table results refresh to reflect active filter parameters.`,
          status: "planned",
        });
      }

      scenarios.push({
        scenarioId: generateScenarioId(func, "negative", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Search with non-existent keyword using "${searchLabel}" on ${func.pagePath}`,
        description: `Verify searching for a non-existent item displays a friendly "no results found" message or empty table state.`,
        category: "negative",
        priority: "medium",
        expectedBehavior: `Empty state or "No matching records" feedback is displayed cleanly.`,
        status: "planned",
      });

      scenarios.push({
        scenarioId: generateScenarioId(func, "boundary", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: `Single-character search query boundary in "${searchLabel}" on ${func.pagePath}`,
        description: `Verify system handles single-character search or enforces minimum search length gracefully.`,
        category: "boundary",
        priority: "low",
        expectedBehavior: `System either filters results or informs user of minimum query length without errors.`,
        status: "planned",
      });

      if (clearBtn) {
        scenarios.push({
          scenarioId: generateScenarioId(func, "edge_case", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Reset filter criteria using "${clearBtn.text}" button on ${func.pagePath}`,
          description: `Verify clicking "${clearBtn.text}" clears the filter inputs and restores the default table view.`,
          category: "edge_case",
          priority: "medium",
          expectedBehavior: `Filter fields are reset and full record list is re-rendered.`,
          status: "planned",
        });
      } else {
        scenarios.push({
          scenarioId: generateScenarioId(func, "edge_case", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Special characters and quotes in "${searchLabel}" query on ${func.pagePath}`,
          description: `Verify query containing punctuation, symbols, or quotes does not cause script errors or broken state.`,
          category: "edge_case",
          priority: "medium",
          expectedBehavior: `Search executes safely with sanitized input.`,
          status: "planned",
        });
      }
      break;
    }

    case "crud": {
      const actionButtons = elements.filter(
        (el) =>
          (el.tag === "button" || el.type === "submit" || el.type === "button") &&
          Boolean(el.text) &&
          !/^(close|x|dismiss)$/i.test(el.text.trim()),
      );
      const textInputs = elements.filter(
        (el) =>
          (el.tag === "input" && !["password", "hidden"].includes(el.type || "")) ||
          el.tag === "textarea",
      );

      const primaryBtn = actionButtons[0];
      const primaryBtnText = primaryBtn?.text?.slice(0, 30) || "Submit";
      const primaryInput = textInputs[0];
      const primaryInputName = primaryInput?.placeholder || primaryInput?.name || primaryInput?.text || "input field";

      let posTitle = `Successful form submission with valid data on ${func.pagePath}`;
      let posDesc = `Verify all required form fields can be filled and submitted successfully with confirmation.`;
      if (/create|add|new/i.test(primaryBtnText)) {
        posTitle = `Click "${primaryBtnText}" button to open creation dialog on ${func.pagePath}`;
        posDesc = `Verify clicking "${primaryBtnText}" (${primaryBtn?.selector || "button"}) opens the creation modal or form.`;
      } else if (/trigger|process|run|execute|dispatch|sync/i.test(primaryBtnText)) {
        posTitle = `Execute operational process using "${primaryBtnText}" button on ${func.pagePath}`;
        posDesc = `Verify clicking "${primaryBtnText}" (${primaryBtn?.selector || "button"}) triggers the operational action cleanly.`;
      } else if (primaryBtn) {
        posTitle = `Submit action using "${primaryBtnText}" button on ${func.pagePath}`;
        posDesc = `Verify clicking "${primaryBtnText}" (${primaryBtn?.selector || "button"}) executes with proper feedback.`;
      }

      scenarios.push({
        scenarioId: generateScenarioId(func, "positive", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: posTitle,
        description: posDesc,
        category: "positive",
        priority: "critical",
        expectedBehavior: `Action completes successfully and confirmation or updated state is rendered.`,
        status: "planned",
      });

      if (actionButtons.length > 1) {
        const secondBtn = actionButtons[1];
        const secondBtnText = secondBtn.text.slice(0, 30);
        scenarios.push({
          scenarioId: generateScenarioId(func, "positive", 2),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Execute action using "${secondBtnText}" button on ${func.pagePath}`,
          description: `Verify clicking "${secondBtnText}" (${secondBtn.selector}) executes without errors.`,
          category: "positive",
          priority: "high",
          expectedBehavior: `Action triggers as expected and displays relevant status confirmation.`,
          status: "planned",
        });
      }

      let negTitle = `Missing required field validation on ${func.pagePath}`;
      let negDesc = `Verify submitting form without required inputs displays validation indicators and prevents submission.`;
      if (textInputs.length > 0 && primaryBtn) {
        negTitle = `Missing required field validation on form submission via "${primaryBtnText}" on ${func.pagePath}`;
        negDesc = `Verify submitting without required fields shows validation highlights and blocks submission.`;
      } else if (primaryBtn) {
        negTitle = `Verify disabled or unauthorized state handling for "${primaryBtnText}" button on ${func.pagePath}`;
        negDesc = `Verify "${primaryBtnText}" button handles edge conditions or unauthorized states gracefully.`;
      }

      scenarios.push({
        scenarioId: generateScenarioId(func, "negative", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: negTitle,
        description: negDesc,
        category: "negative",
        priority: "high",
        expectedBehavior: `Form submission is blocked and required fields or error indicators are displayed.`,
        status: "planned",
      });

      let bndTitle = `Input field character limit boundary on ${func.pagePath}`;
      let bndDesc = `Verify entering boundary lengths (e.g. min/max characters) is handled correctly by form inputs.`;
      if (textInputs.length > 0) {
        bndTitle = `Input field character limit boundary on "${primaryInputName}" on ${func.pagePath}`;
        bndDesc = `Verify entering boundary lengths into "${primaryInputName}" respects constraints without truncation.`;
      } else if (primaryBtn) {
        bndTitle = `Rapid click boundary test on "${primaryBtnText}" button on ${func.pagePath}`;
        bndDesc = `Verify rapid successive clicks on "${primaryBtnText}" do not cause duplicate requests or race conditions.`;
      }

      scenarios.push({
        scenarioId: generateScenarioId(func, "boundary", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: bndTitle,
        description: bndDesc,
        category: "boundary",
        priority: "medium",
        expectedBehavior: `Input respects field constraints without overflow or duplicate actions.`,
        status: "planned",
      });

      let edgTitle = `Unicode and special character inputs on ${func.pagePath}`;
      let edgDesc = `Verify form inputs accept and sanitize accented characters, emoji, and symbols.`;
      if (textInputs.length > 0) {
        edgTitle = `Unicode and special character inputs in "${primaryInputName}" on ${func.pagePath}`;
        edgDesc = `Verify "${primaryInputName}" handles accented characters, symbols, and whitespace correctly.`;
      } else if (primaryBtn) {
        edgTitle = `Interaction feedback and state update after clicking "${primaryBtnText}" on ${func.pagePath}`;
        edgDesc = `Verify clicking "${primaryBtnText}" provides visible visual feedback or status confirmation.`;
      }

      scenarios.push({
        scenarioId: generateScenarioId(func, "edge_case", 1),
        functionalityId: func.id,
        projectId: func.projectId,
        title: edgTitle,
        description: edgDesc,
        category: "edge_case",
        priority: "low",
        expectedBehavior: `Values are stored and redisplayed correctly or visual status feedback is shown.`,
        status: "planned",
      });
      break;
    }

    case "navigation": {
      const tabs = elements.filter(
        (el) =>
          (el.selector && /tab/i.test(el.selector)) ||
          el.tag === "li" ||
          (el.tag === "button" && /tab/i.test(el.selector || "")),
      );

      if (tabs.length > 0) {
        const tab1 = tabs[0];
        const tab1Text = tab1.text.slice(0, 30) || "First Tab";

        scenarios.push({
          scenarioId: generateScenarioId(func, "positive", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Switch to "${tab1Text}" tab on ${func.pagePath}`,
          description: `Verify clicking "${tab1Text}" tab activates its tab panel and displays the associated view.`,
          category: "positive",
          priority: "high",
          expectedBehavior: `Tab view switches and displays settings for ${tab1Text}.`,
          status: "planned",
        });

        if (tabs.length > 1) {
          const tab2 = tabs[1];
          const tab2Text = tab2.text.slice(0, 30) || "Second Tab";
          scenarios.push({
            scenarioId: generateScenarioId(func, "positive", 2),
            functionalityId: func.id,
            projectId: func.projectId,
            title: `Switch to "${tab2Text}" tab on ${func.pagePath}`,
            description: `Verify switching between tabs updates active tab content dynamically.`,
            category: "positive",
            priority: "medium",
            expectedBehavior: `Active tab content updates to ${tab2Text}.`,
            status: "planned",
          });
        }

        scenarios.push({
          scenarioId: generateScenarioId(func, "negative", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Active tab indicator state validation on ${func.pagePath}`,
          description: `Verify active tab has selected/active styling and ARIA selected attribute.`,
          category: "negative",
          priority: "medium",
          expectedBehavior: `Current tab displays active styling and proper aria-selected attribute.`,
          status: "planned",
        });

        scenarios.push({
          scenarioId: generateScenarioId(func, "boundary", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Tab switching state retention on ${func.pagePath}`,
          description: `Verify switching between tabs retains state without page reload or loss of context.`,
          category: "boundary",
          priority: "low",
          expectedBehavior: `Tabs toggle instantly without reloading the page or losing entered state.`,
          status: "planned",
        });

        scenarios.push({
          scenarioId: generateScenarioId(func, "edge_case", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Keyboard navigation and accessibility for tabs on ${func.pagePath}`,
          description: `Verify tabs can be focused and traversed using keyboard controls.`,
          category: "edge_case",
          priority: "low",
          expectedBehavior: `Focus moves to tab elements with outline and activates on Enter/Space.`,
          status: "planned",
        });
      } else {
        const linkEl = elements.find((el) => el.tag === "a" && el.text);
        const linkText = linkEl?.text?.slice(0, 30) || "navigation link";

        scenarios.push({
          scenarioId: generateScenarioId(func, "positive", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Primary navigation route traversal to "${linkText}" on ${func.pagePath}`,
          description: `Verify clicking navigation link loads destination page successfully without 404 or broken view.`,
          category: "positive",
          priority: "high",
          expectedBehavior: `Destination route loads with expected header and status.`,
          status: "planned",
        });

        scenarios.push({
          scenarioId: generateScenarioId(func, "negative", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Active navigation state indicator for "${linkText}" on ${func.pagePath}`,
          description: `Verify active navigation item reflects current page location.`,
          category: "negative",
          priority: "medium",
          expectedBehavior: `Current nav link has active CSS class or aria-current attribute.`,
          status: "planned",
        });
      }
      break;
    }

    default: {
      const ths = elements.filter((el) => el.tag === "th" || (el.selector && /header|column/i.test(el.selector)));
      const cols = ths.map((th) => th.text).filter(Boolean);

      if (cols.length > 0) {
        scenarios.push({
          scenarioId: generateScenarioId(func, "positive", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Verify data table renders columns (${cols.slice(0, 4).join(", ")}) on ${func.pagePath}`,
          description: `Verify the data table renders expected column headers (${cols.join(", ")}) and loaded rows.`,
          category: "positive",
          priority: "high",
          expectedBehavior: `Data table renders headers and rows cleanly.`,
          status: "planned",
        });

        scenarios.push({
          scenarioId: generateScenarioId(func, "negative", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Empty state and error handling in data table on ${func.pagePath}`,
          description: `Verify table renders clear empty state feedback if zero records are returned.`,
          category: "negative",
          priority: "medium",
          expectedBehavior: `Empty state or "No records found" indicator is rendered.`,
          status: "planned",
        });

        scenarios.push({
          scenarioId: generateScenarioId(func, "boundary", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Pagination and row display limits on ${func.pagePath}`,
          description: `Verify table pagination controls, page sizing, and boundary row counts render correctly.`,
          category: "boundary",
          priority: "low",
          expectedBehavior: `Pagination controls update table slice without errors.`,
          status: "planned",
        });

        scenarios.push({
          scenarioId: generateScenarioId(func, "edge_case", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `Table column sort order and responsive layout on ${func.pagePath}`,
          description: `Verify table column headers respond to sorting and adapt cleanly to container width.`,
          category: "edge_case",
          priority: "low",
          expectedBehavior: `Table headers and cells remain aligned and readable.`,
          status: "planned",
        });
      } else {
        const isStaticOrEmpty = elements.length === 0;
        const reviewTag = isStaticOrEmpty ? "[QA Review Required: Static View] " : "";

        scenarios.push({
          scenarioId: generateScenarioId(func, "positive", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `${reviewTag}Key page content display verification on ${func.pagePath}`,
          description: isStaticOrEmpty
            ? `Static view check: no interactive form inputs or buttons were detected on ${func.pagePath}. Verify page loads and main container is present.`
            : `Verify primary page headings, text content, and main container elements load properly.`,
          category: "positive",
          priority: "medium",
          expectedBehavior: `Page renders expected headings and visible content.`,
          status: "planned",
        });

        scenarios.push({
          scenarioId: generateScenarioId(func, "negative", 1),
          functionalityId: func.id,
          projectId: func.projectId,
          title: `${reviewTag}No error notifications on initial view of ${func.pagePath}`,
          description: `Verify page loads cleanly without unexpected error alerts or broken layout states.`,
          category: "negative",
          priority: "medium",
          expectedBehavior: `No error banners, console exceptions, or 500 error alerts are present.`,
          status: "planned",
        });
      }
      break;
    }
  }

  return scenarios;
}
