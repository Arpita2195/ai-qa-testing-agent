import type { FastifyPluginAsync } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool } from "../config/db";
import { assertProjectAccess } from "../services/authService";
import { logAuditEvent } from "../services/auditLogger";
import { validateMobileDsl } from "../services/mobile/mobileDsl";
import { runMobileTestWithRetries } from "../services/executionManager";
import { enqueueJob } from "../services/jobs/jobQueue";
import { redactSecrets, scrubEvidence, classifyRunStatus } from "../services/runner";
import { writeRunReport } from "../services/runReport";
import { recordStoredArtifact } from "../services/storage/storageService";
import { inMemoryMetrics } from "../services/observability/metricsService";
import { logger } from "../services/observability/logger";
import { env } from "../config/env";
import { assertSafeAppiumUrl } from "../services/mobile/appiumClient";
import {
  discoverAndroidDevices,
  resolveMobileDeviceConfiguration,
  type MobileDeviceConfiguration,
} from "../services/mobile/deviceRegistry";

const projectParamsSchema = z.object({
  projectId: z.string().uuid(),
});

const mobileRunBodySchema = z.object({
  test_case_id: z.string().uuid().optional(),
  include_non_approved: z.boolean().default(false),
  app_package: z.string().min(1).default("com.android.settings"),
  app_activity: z.string().optional(),
  device_udid: z.string().min(1).optional(),
  platform: z.literal("android").default("android"),
  retries: z.number().int().min(0).max(5).default(1),
  async: z.boolean().default(false),
  steps: z.array(z.string().min(1)).optional(),
});

const validateDslBodySchema = z.object({
  steps: z.array(z.string().min(1)).min(1),
});

const registerDeviceBodySchema = z.object({
  name: z.string().min(1).max(100),
  platform: z.literal("android").default("android"),
  udid: z.string().min(1).max(100),
  os_version: z.string().max(50).optional(),
  appium_url: z.string().url().default(env.APPIUM_URL),
});

const mobileRoutes: FastifyPluginAsync = async (fastify) => {
  // 1. Mobile & Appium Server Status Check
  fastify.get<{ Params: { projectId: string }; Querystring: { device_udid?: string } }>(
    "/projects/:projectId/mobile/status",
    async (request, reply) => {
      const params = projectParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid projectId: expected a UUID" });
      }

      if (request.user) {
        await assertProjectAccess(request.user, params.data.projectId, "viewer");
      }

      const requestedDeviceUdid = request.query.device_udid;
      let configuredAppiumUrl = env.APPIUM_URL;
      if (requestedDeviceUdid) {
        try {
          const device = await resolveMobileDeviceConfiguration(params.data.projectId, requestedDeviceUdid);
          if (!device) throw new Error("No active Android device is registered for this project.");
          configuredAppiumUrl = device.appiumUrl;
        } catch (error) {
          return reply.code(400).send({
            error: error instanceof Error ? error.message : "Unable to resolve the selected Android device",
          });
        }
      }
      const appiumUrl = assertSafeAppiumUrl(configuredAppiumUrl, env.APPIUM_TRUSTED_REMOTE_URL);
      const statusUrl = new URL("status", `${appiumUrl.toString().replace(/\/$/, "")}/`);
      let appiumOnline = false;
      let appiumVersion = "unknown";
      let appiumReady = false;
      let appiumError: string | undefined;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      try {
        const res = await fetch(statusUrl, { signal: controller.signal });
        if (!res.ok) {
          appiumError = `Appium status endpoint returned HTTP ${res.status}.`;
        } else {
          const data = await res.json() as { value?: { ready?: boolean; build?: { version?: string } } };
          appiumOnline = true;
          appiumReady = Boolean(data?.value?.ready);
          appiumVersion = data?.value?.build?.version || "unknown";
          if (!appiumReady) appiumError = "Appium is running but is not ready to accept sessions.";
        }
      } catch (error) {
        appiumError = error instanceof Error ? error.message : String(error);
      } finally {
        clearTimeout(timeout);
      }

      const isRemote = Boolean(env.APPIUM_TRUSTED_REMOTE_URL);
      const [discovery, activeDevicesRes] = await Promise.all([
        discoverAndroidDevices(),
        pool.query<{ count: string }>(
          `SELECT count(*) FROM mobile_devices
           WHERE project_id = $1 AND platform = 'android' AND is_active = TRUE`,
          [params.data.projectId],
        ),
      ]);
      const hasActiveDevices = parseInt(activeDevicesRes.rows[0]?.count || "0", 10) > 0;
      const localAdbAvailable = discovery.devices.some((device) => device.state === "device");
      const androidAvailable = isRemote
        ? Boolean(appiumReady && hasActiveDevices)
        : localAdbAvailable;

      return reply.code(200).send({
        appium: {
          online: appiumOnline,
          ready: appiumReady,
          version: appiumVersion,
          url: appiumUrl.origin + appiumUrl.pathname.replace(/\/$/, ""),
          driver: "UiAutomator2",
          isRemote,
          ...(appiumError ? { error: appiumError } : {}),
        },
        android: {
          available: androidAvailable,
          hasRegisteredDevice: hasActiveDevices,
          devices: discovery.devices,
          isRemote,
          remoteReady: isRemote && appiumReady && hasActiveDevices,
          discoverySource: isRemote
            ? (appiumReady && hasActiveDevices ? "remote_appium" : "none")
            : (localAdbAvailable ? "local_adb" : "none"),
          ...(discovery.error ? { error: discovery.error } : {}),
        },
        ios: {
          available: false,
          status: "unsupported",
          notice: "This mobile workflow currently supports Android devices only.",
        },
      });
    },
  );

  // 2. Validate Mobile DSL steps
  fastify.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/mobile/validate",
    async (request, reply) => {
      const params = projectParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid projectId: expected a UUID" });
      }

      if (request.user) {
        await assertProjectAccess(request.user, params.data.projectId, "viewer");
      }

      const body = validateDslBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({
          error: `Invalid validation payload: ${body.error.issues.map((i) => i.message).join(", ")}`,
        });
      }

      const result = validateMobileDsl(body.data.steps);
      return reply.code(200).send(result);
    },
  );

  // 3. List Mobile Devices
  fastify.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/mobile/devices",
    async (request, reply) => {
      const params = projectParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid projectId: expected a UUID" });
      }

      if (request.user) {
        await assertProjectAccess(request.user, params.data.projectId, "viewer");
      }

      const [devicesRes, discovery, verifiedRes] = await Promise.all([
        pool.query(
          `SELECT id, project_id, name, platform, udid, os_version, appium_url, is_active, created_at
           FROM mobile_devices WHERE project_id = $1 ORDER BY created_at ASC`,
          [params.data.projectId],
        ),
        discoverAndroidDevices(),
        pool.query<{ udid: string }>(
          `SELECT DISTINCT (tr.device_info->>'udid') AS udid
           FROM test_results tr
           JOIN test_runs r ON r.id = tr.run_id
           WHERE r.project_id = $1 AND r.run_type = 'mobile' AND tr.status IN ('passed', 'failed')
             AND tr.device_info->>'udid' IS NOT NULL`,
          [params.data.projectId],
        ),
      ]);
      const isRemote = Boolean(env.APPIUM_TRUSTED_REMOTE_URL);
      const detectedByUdid = new Map(discovery.devices.map((device) => [device.udid, device]));
      const verifiedUdids = new Set(verifiedRes.rows.map((row) => row.udid));

      const devices = devicesRes.rows.map((device) => {
        const detected = detectedByUdid.get(device.udid);
        const isLocallyDetected = detected?.state === "device";
        const isVerifiedRemote = isRemote && device.is_active && verifiedUdids.has(device.udid);

        let state = "not detected";
        let discoverySource = "none";
        let connected = false;

        if (isLocallyDetected) {
          state = detected?.state || "device";
          discoverySource = "local_adb";
          connected = true;
        } else if (isRemote && device.is_active) {
          discoverySource = "remote_appium";
          if (isVerifiedRemote) {
            state = "remote_verified";
            connected = true;
          } else {
            state = "unverified_remote";
            connected = false;
          }
        }

        return {
          ...device,
          connected,
          state,
          discoverySource,
          model: detected?.model,
          verified: isLocallyDetected || isVerifiedRemote,
        };
      });

      return reply.code(200).send({
        devices,
        isRemote,
        ...(discovery.error ? { discoveryError: discovery.error } : {}),
      });
    },
  );

  // 4. Register a Mobile Device
  fastify.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/mobile/devices",
    async (request, reply) => {
      const params = projectParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid projectId: expected a UUID" });
      }

      if (request.user) {
        await assertProjectAccess(request.user, params.data.projectId, "qa_manager");
      }

      const body = registerDeviceBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({
          error: `Invalid device registration payload: ${body.error.issues.map((i) => i.message).join(", ")}`,
        });
      }

      const rawBody = request.body as Record<string, unknown> | undefined;
      // Security: In trusted remote execution mode (e.g. AWS), project users cannot override the administrator-configured Appium endpoint
      if (
        env.APPIUM_TRUSTED_REMOTE_URL &&
        rawBody?.appium_url &&
        typeof rawBody.appium_url === "string" &&
        rawBody.appium_url.replace(/\/$/, "") !== env.APPIUM_URL.replace(/\/$/, "")
      ) {
        return reply.code(400).send({
          error: "Configured remote Appium endpoint cannot be overridden through project device registration.",
        });
      }

      let appiumUrl: string;
      try {
        appiumUrl = assertSafeAppiumUrl(body.data.appium_url, env.APPIUM_TRUSTED_REMOTE_URL).toString().replace(/\/$/, "");
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : "Invalid Appium URL",
        });
      }

      const existingDevice = await pool.query<{ id: string }>(
        `SELECT id FROM mobile_devices
         WHERE project_id = $1 AND platform = 'android' AND udid = $2 AND is_active = TRUE
         LIMIT 1`,
        [params.data.projectId, body.data.udid],
      );
      if (existingDevice.rowCount) {
        return reply.code(409).send({ error: "This Android device is already registered and active for this project." });
      }

      const finalAppiumUrl = env.APPIUM_TRUSTED_REMOTE_URL
        ? env.APPIUM_URL.replace(/\/$/, "")
        : appiumUrl;

      const insertRes = await pool.query(
        `INSERT INTO mobile_devices (id, project_id, name, platform, udid, os_version, appium_url, is_active)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, TRUE)
         RETURNING *`,
        [
          params.data.projectId,
          body.data.name,
          body.data.platform,
          body.data.udid,
          body.data.os_version || null,
          finalAppiumUrl,
        ],
      );

      return reply.code(201).send(insertRes.rows[0]);
    },
  );

  // 5. Trigger Mobile Test Run (Synchronous or Asynchronous via Job Queue)
  fastify.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/mobile/runs",
    async (request, reply) => {
      const params = projectParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid projectId: expected a UUID" });
      }

      if (request.user) {
        await assertProjectAccess(request.user, params.data.projectId, "qa_engineer");
      }

      const body = mobileRunBodySchema.safeParse(request.body || {});
      if (!body.success) {
        return reply.code(400).send({
          error: `Invalid mobile run payload: ${body.error.issues.map((i) => i.message).join(", ")}`,
        });
      }

      const projectRes = await pool.query<{ id: string; name: string; base_url: string }>(
        "SELECT id, name, base_url FROM projects WHERE id = $1",
        [params.data.projectId],
      );
      const project = projectRes.rows[0];
      if (!project) {
        return reply.code(404).send({ error: "Project not found" });
      }

      let deviceConfiguration: MobileDeviceConfiguration | null;
      try {
        deviceConfiguration = await resolveMobileDeviceConfiguration(
          project.id,
          body.data.device_udid,
          false,
        );
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : "Unable to resolve an Android device",
        });
      }

      if (!deviceConfiguration) {
        return reply.code(400).send({
          error: "No Android device is configured. Register an active device before running tests.",
        });
      }

      // If ad-hoc steps provided in request, validate them first
      if (body.data.steps && body.data.steps.length > 0) {
        const val = validateMobileDsl(body.data.steps);
        if (!val.valid) {
          return reply.code(400).send({
            error: `Mobile DSL validation failed: ${val.errors.join("; ")}`,
          });
        }
      } else if (body.data.test_case_id) {
        const tcStatusRes = await pool.query<{ id: string; review_status: string }>(
          "SELECT id, review_status FROM test_cases WHERE project_id = $1 AND id = $2",
          [project.id, body.data.test_case_id],
        );
        const targetTc = tcStatusRes.rows[0];
        if (!targetTc) {
          return reply.code(404).send({ error: "Test case not found" });
        }
        if (targetTc.review_status !== "approved") {
          await logAuditEvent({
            actorId: request.user?.id,
            action: "MOBILE_TEST_RUN_BLOCKED_UNAPPROVED",
            projectId: project.id,
            targetResource: targetTc.id,
            outcome: "denied",
            details: { reviewStatus: targetTc.review_status },
            ipAddress: request.ip,
          });
          return reply.code(403).send({
            error:
              targetTc.review_status === "rejected"
                ? "Cannot execute rejected mobile test case. Approval by a QA Manager is required."
                : "Cannot execute pending mobile test case. Approval by a QA Manager is required before running.",
            code: "APPROVAL_REQUIRED",
            review_status: targetTc.review_status,
          });
        }
      }

      const allowNonApprovedOverride = Boolean(body.data.include_non_approved && !body.data.test_case_id && !body.data.steps?.length);
      if (allowNonApprovedOverride) {
        if (request.user) {
          await assertProjectAccess(request.user, project.id, "qa_manager");
        }
        await logAuditEvent({
          actorId: request.user?.id,
          action: "NON_APPROVED_MOBILE_RUN_OVERRIDE",
          projectId: project.id,
          outcome: "success",
          details: { includeNonApproved: true, note: "Excludes rejected test cases" },
          ipAddress: request.ip,
        });
      }

      const runId = randomUUID();

      // Create test_runs record with run_type = 'mobile'
      await pool.query(
        `INSERT INTO test_runs
           (id, project_id, status, started_at, run_type, test_case_id, retries, trigger_source)
         VALUES ($1, $2, 'running', NOW(), 'mobile', $3, $4, 'manual')`,
        [runId, project.id, body.data.test_case_id ?? null, body.data.retries],
      );

      await logAuditEvent({
        actorId: request.user?.id,
        action: "MOBILE_TEST_RUN_TRIGGERED",
        projectId: project.id,
        targetResource: `Mobile Run ${runId}`,
        outcome: "success",
        details: {
          runId,
          testCaseId: body.data.test_case_id,
          deviceUdid: deviceConfiguration.udid,
          platform: body.data.platform,
        },
        ipAddress: request.ip,
      });

      // Async execution via PostgreSQL background job queue
      if (body.data.async) {
        const job = await enqueueJob({
          projectId: project.id,
          queueName: "mobile_tests",
          jobType: "mobile_execution",
          payload: {
            runId,
            projectId: project.id,
            testCaseId: body.data.test_case_id,
            includeNonApproved: allowNonApprovedOverride,
            appPackage: body.data.app_package,
            appActivity: body.data.app_activity,
            deviceUdid: deviceConfiguration.udid,
            appiumUrl: deviceConfiguration.appiumUrl,
            platform: body.data.platform,
            retries: body.data.retries,
          },
          createdBy: request.user?.id,
        });

        return reply.code(202).send({
          runId,
          jobId: job.id,
          status: "queued",
          message: "Mobile test run enqueued into background job queue",
        });
      }

      // Synchronous execution:
      // Fetch target test cases or use provided ad-hoc steps
      let testCases: Array<{
        id: string;
        title: string;
        steps: string[];
        review_status: string;
        mobile_steps?: string[];
        app_package?: string;
        app_activity?: string;
      }> = [];

      if (body.data.steps && body.data.steps.length > 0) {
        // Ad-hoc run
        testCases = [
          {
            id: body.data.test_case_id || randomUUID(),
            title: "Ad-hoc Mobile Execution",
            steps: body.data.steps,
            review_status: "approved",
            mobile_steps: body.data.steps,
            app_package: body.data.app_package,
            app_activity: body.data.app_activity,
          },
        ];
      } else if (body.data.test_case_id) {
        const tcRes = await pool.query<{
          id: string;
          title: string;
          steps: string[];
          review_status: string;
          mobile_steps?: string[];
          app_package?: string;
          app_activity?: string;
        }>(
          `SELECT tc.id, tc.title, tc.steps, tc.review_status,
                  tca.mobile_steps, tca.app_package, tca.app_activity
           FROM test_cases tc
           LEFT JOIN test_case_automations tca ON tca.test_case_id = tc.id
           WHERE tc.project_id = $1 AND tc.id = $2`,
          [project.id, body.data.test_case_id],
        );
        testCases = tcRes.rows;
      } else {
        const tcRes = await pool.query<{
          id: string;
          title: string;
          steps: string[];
          review_status: string;
          mobile_steps?: string[];
          app_package?: string;
          app_activity?: string;
        }>(
          `SELECT tc.id, tc.title, tc.steps, tc.review_status,
                  tca.mobile_steps, tca.app_package, tca.app_activity
           FROM test_cases tc
           LEFT JOIN test_case_automations tca ON tca.test_case_id = tc.id
           WHERE tc.project_id = $1
             AND (tc.review_status = 'approved' OR ($2::boolean AND tc.review_status != 'rejected'))
           ORDER BY tc.created_at ASC`,
          [project.id, allowNonApprovedOverride],
        );
        testCases = tcRes.rows;
      }

      if (testCases.length === 0) {
        await pool.query(
          "UPDATE test_runs SET status = 'skipped', finished_at = NOW(), total_count = 0 WHERE id = $1",
          [runId],
        );
        return reply.code(200).send({
          runId,
          status: "skipped",
          message: "No approved mobile test cases found to execute.",
          results: [],
        });
      }

      const results: any[] = [];
      let passedCount = 0;
      let failedCount = 0;
      let inconclusiveCount = 0;
      let skippedCount = 0;
      let flakyCount = 0;

      for (const tc of testCases) {
        const resultId = randomUUID();
        const shouldRun =
          tc.review_status === "approved" ||
          (allowNonApprovedOverride && tc.review_status !== "rejected");

        const effectiveSteps =
          tc.mobile_steps && tc.mobile_steps.length > 0
            ? tc.mobile_steps
            : tc.steps;

        const effectiveAppPackage = tc.app_package || body.data.app_package;
        const effectiveAppActivity = tc.app_activity || body.data.app_activity;

        let execution;
        if (shouldRun) {
          execution = await runMobileTestWithRetries(
            effectiveSteps,
            { runId, resultId },
            {
              projectId: project.id,
              retries: body.data.retries,
              appPackage: effectiveAppPackage,
              appActivity: effectiveAppActivity,
              deviceUdid: deviceConfiguration!.udid,
              appiumUrl: deviceConfiguration!.appiumUrl,
              platform: body.data.platform,
            },
          );
        } else {
          execution = {
            status: "skipped" as const,
            errorMessage: "Test case is not approved",
            durationMs: 0,
            screenshotPath: null,
            deviceInfo: {
              platform: body.data.platform,
              deviceName: deviceConfiguration?.udid ?? "unconfigured",
              osVersion: "Android",
              udid: deviceConfiguration?.udid ?? "",
            },
            flaky: false,
            retryCount: 0,
            attempts: [],
            stepResults: [],
            evidence: {
              status: "skipped" as const,
              durationMs: 0,
              failureStep: null,
              failureStepIndex: null,
              errorMessage: "Test case is not approved",
              screenshotPath: null,
              deviceLogs: [],
              crashEvidence: { crashed: false },
              stepResults: [],
              deviceInfo: {
                platform: body.data.platform,
                deviceName: deviceConfiguration?.udid ?? "unconfigured",
                osVersion: "Android",
                udid: deviceConfiguration?.udid ?? "",
              },
              evidencePath: null,
            },
          };
        }

        if (execution.status === "passed") passedCount++;
        else if (execution.status === "failed") {
          failedCount++;
          logger.testFailure(`Mobile test case "${tc.title}" failed: ${execution.errorMessage}`, {
            runId,
            testCaseId: tc.id,
            errorMessage: execution.errorMessage,
          });
        } else if (execution.status === "inconclusive") inconclusiveCount++;
        else if (execution.status === "skipped") skippedCount++;

        if (execution.flaky) flakyCount++;

        inMemoryMetrics.trackTestExecution({
          status: execution.status as any,
          durationMs: execution.durationMs,
          projectId: project.id,
          executionType: "mobile" as any,
        });

        // Insert into test_results
        await pool.query(
          `INSERT INTO test_results
             (id, run_id, test_case_id, status, error_message, duration_ms, screenshot_path, evidence, retry_count, flaky, attempts, device_info)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            resultId,
            runId,
            tc.id,
            execution.status,
            execution.errorMessage ? redactSecrets(execution.errorMessage) : null,
            execution.durationMs,
            execution.screenshotPath,
            JSON.stringify(scrubEvidence(execution.evidence as any)),
            execution.retryCount,
            execution.flaky,
            JSON.stringify(execution.attempts),
            JSON.stringify(execution.deviceInfo),
          ],
        );

        if (execution.screenshotPath) {
          await recordStoredArtifact({
            projectId: project.id,
            runId,
            resultId,
            artifactType: "screenshot",
            storageKey: `runs/${runId}/${resultId}/screenshot.png`,
            contentType: "image/png",
          });
        }

        results.push({
          id: resultId,
          testCaseId: tc.id,
          title: tc.title,
          status: execution.status,
          durationMs: execution.durationMs,
          errorMessage: execution.errorMessage ?? null,
          screenshotPath: execution.screenshotPath,
          flaky: execution.flaky,
          retryCount: execution.retryCount,
          deviceInfo: execution.deviceInfo,
          stepResults: execution.stepResults,
        });
      }

      const overallStatus = classifyRunStatus(results.map((r) => r.status));
      const finishedAt = new Date();

      await pool.query(
        `UPDATE test_runs
         SET status = $1, finished_at = $2, flaky_count = $3, inconclusive_count = $4, skipped_count = $5, total_count = $6
         WHERE id = $7`,
        [overallStatus, finishedAt, flakyCount, inconclusiveCount, skippedCount, testCases.length, runId],
      );

      return reply.code(200).send({
        runId,
        status: overallStatus,
        totalCount: testCases.length,
        passedCount,
        failedCount,
        inconclusiveCount,
        flakyCount,
        results,
      });
    },
  );

  // 6. List project mobile runs
  fastify.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/mobile/runs",
    async (request, reply) => {
      const params = projectParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid projectId: expected a UUID" });
      }

      if (request.user) {
        await assertProjectAccess(request.user, params.data.projectId, "viewer");
      }

      const runsRes = await pool.query(
        `SELECT tr.*,
                (SELECT count(*) FROM test_results WHERE run_id = tr.id AND status = 'passed') as passed_count,
                (SELECT count(*) FROM test_results WHERE run_id = tr.id AND status = 'failed') as failed_count
         FROM test_runs tr
         WHERE tr.project_id = $1 AND tr.run_type = 'mobile'
         ORDER BY tr.started_at DESC
         LIMIT 50`,
        [params.data.projectId],
      );

      return reply.code(200).send({ runs: runsRes.rows });
    },
  );
};

export default mobileRoutes;
