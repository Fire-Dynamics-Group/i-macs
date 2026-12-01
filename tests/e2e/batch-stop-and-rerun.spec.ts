import { test, expect } from "@playwright/test";

import { installSidecarMock } from "./fixtures/sidecar-mock";
import { installTauriShim } from "./fixtures/tauri-mock";

const SIDECAR_PORT = 9999;
const LOG_DIR = "C:\\Users\\Test\\AppData\\Local\\i-macs\\logs";

test.beforeEach(async ({ page }) => {
  await installTauriShim(page, { sidecarPort: SIDECAR_PORT, logDir: LOG_DIR });
});

test.describe("Batch stop & edit-rerun (end-to-end states)", () => {
  test("stops a failing live batch, transitions to Stopped early view, and reruns with modified inputs from run 1", async ({
    page,
  }) => {
    let batchStatus: "running" | "stopping" | "stopped" = "running";
    const stoppedBatchBase = {
      batch_id: "B_FAIL",
      created_at: "2026-04-01T12:00:00+00:00",
      mode: "sweep",
      sampling: "paired",
      name: "Failing Span Sweep",
      project_name: "Alpha Tower",
      total_expected: 10,
      run_count: 2,
      pass_count: 0,
      fail_count: 0,
      error_count: 2,
      varying_params: { qf: [400, 500] },
      fixed_params: { span1: 11, u_sec_fy: "275" },
    };

    const failingRuns = [
      {
        id: 101,
        batch_id: "B_FAIL",
        qf: 400,
        uf_max: null,
        error: "COMError: Section failed",
        overall_pass: false,
        checks: [],
      },
      {
        id: 102,
        batch_id: "B_FAIL",
        qf: 500,
        uf_max: null,
        error: "COMError: Section failed",
        overall_pass: false,
        checks: [],
      },
    ];

    await installSidecarMock(page, {
      sidecarPort: SIDECAR_PORT,
      batchRuns: failingRuns,
      sweepEvents: [
        {
          event: "run_completed",
          data: {
            type: "run_completed",
            batch_id: "B_FAIL",
            run: failingRuns[0],
            total: 10,
            completed: 1,
            errors: 1,
          },
        },
        {
          event: "run_completed",
          data: {
            type: "run_completed",
            batch_id: "B_FAIL",
            run: failingRuns[1],
            total: 10,
            completed: 2,
            errors: 2,
          },
        },
        // No batch_done yet — simulates an in-flight batch with errors.
      ],
      submitSweep: {
        status: 200,
        body: { batch_id: "B_NEW", total: 2, message: "Sweep started" },
      },
    });

    // Dynamic state overrides for B_FAIL, B_NEW, and /api/batches/*/stop.
    // Registered after installSidecarMock so Playwright evaluates these first.
    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/batches/B_FAIL`, async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          json: { ...stoppedBatchBase, status: batchStatus },
        });
      }
      return route.fallback();
    });

    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/batches/B_FAIL/stop`, async (route) => {
      if (route.request().method() === "POST") {
        batchStatus = "stopping";
        return route.fulfill({
          status: 200,
          json: { stopping: true, status: "stopping" },
        });
      }
      return route.fallback();
    });

    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/batches/B_NEW`, async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          json: {
            ...stoppedBatchBase,
            batch_id: "B_NEW",
            name: "Fixed Span Sweep",
            status: "running",
            run_count: 0,
            error_count: 0,
            total_expected: 2,
          },
        });
      }
      return route.fallback();
    });

    // 1. Live batch progress with failing runs
    await page.goto("/batches/B_FAIL");
    await expect(page.getByRole("heading", { name: "Failing Span Sweep" })).toBeVisible();
    await expect(page.getByRole("button", { name: /stop batch/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /^stop & edit$/i })).toBeVisible();
    await expect(page.getByText(/2 runs failed/i)).toBeVisible();
    if (process.env.EVIDENCE_DIR) {
      await page.screenshot({
        path: `${process.env.EVIDENCE_DIR}/e2e-1-live-failing-batch.png`,
        fullPage: true,
      });
    }

    // 2. Click Stop batch -> Stopping...
    await page.getByRole("button", { name: /stop batch/i }).click();
    await expect(page.getByText(/stopping after current run/i)).toBeVisible();

    // 3. Simulate backend finishing current run and marking batch 'stopped'
    batchStatus = "stopped";
    await page.reload();
    await expect(page.getByText(/stopped early \(2 of 10 runs kept\)/i)).toBeVisible();
    if (process.env.EVIDENCE_DIR) {
      await page.screenshot({
        path: `${process.env.EVIDENCE_DIR}/e2e-2-stopped-early-view.png`,
        fullPage: true,
      });
    }

    // 4. Click Rerun batch -> /?from_batch=B_FAIL with full setup hydrated
    await page.getByRole("link", { name: /rerun batch/i }).click();
    await expect(page).toHaveURL(/\/\?from_batch=B_FAIL$/);

    const banner = page.getByTestId("duplicate-run-banner");
    await expect(banner).toContainText(/0 fields modified/i);

    const spanInput = page.getByRole("spinbutton", { name: /span 1/i });
    await expect(spanInput).toHaveValue("11");

    // 5. Edit Span 1 -> Modified badge + banner count updates -> Reset all changes
    await spanInput.fill("9.5");
    await expect(banner).toContainText(/1 field modified/i);
    await expect(page.getByTestId("modified-badge-span1")).toBeVisible();
    if (process.env.EVIDENCE_DIR) {
      await page.screenshot({
        path: `${process.env.EVIDENCE_DIR}/e2e-3-config-modified-badge.png`,
        fullPage: false,
      });
    }

    await page.getByRole("button", { name: /reset all changes/i }).click();
    await expect(spanInput).toHaveValue("11");
    await expect(banner).toContainText(/0 fields modified/i);
    await expect(page.getByTestId("modified-badge-span1")).toHaveCount(0);

    // 6. Re-edit and submit a new batch from run 1
    await spanInput.fill("9.5");
    const submitPromise = page.waitForRequest(
      (req) => req.method() === "POST" && req.url().endsWith("/api/sweeps"),
    );
    await page.getByRole("button", { name: "Run sweep" }).click();
    const submitReq = await submitPromise;
    const payload = JSON.parse(submitReq.postData() ?? "{}");
    expect(payload.fixed.span1).toBe(9.5);
    expect(payload.sweep.qf).toEqual([400, 500]);

    await expect(page).toHaveURL(/\/batches\/B_NEW$/);
  });

  test("History page shows Stop on running batch, Stopped badge on stopped batch, and Edit & rerun on both", async ({
    page,
  }) => {
    await installSidecarMock(page, {
      sidecarPort: SIDECAR_PORT,
      batches: {
        total: 2,
        batches: [
          {
            batch_id: "B_RUN",
            created_at: "2026-04-02T12:00:00+00:00",
            mode: "sweep",
            sampling: "paired",
            status: "running",
            name: "Active Sweep",
            total_expected: 10,
            run_count: 3,
            pass_count: 1,
            fail_count: 0,
            error_count: 2,
            varying_params: { span1: [8, 9] },
            fixed_params: {},
          },
          {
            batch_id: "B_STOP",
            created_at: "2026-04-01T12:00:00+00:00",
            mode: "lhs",
            sampling: "lhs",
            status: "stopped",
            name: "Stopped LHS",
            total_expected: 20,
            run_count: 4,
            pass_count: 2,
            fail_count: 0,
            error_count: 2,
            varying_params: { qf: { min: 300, max: 600 } },
            fixed_params: { span1: 9 },
          },
        ],
      },
    });

    await page.goto("/runs");
    await expect(page.getByRole("link", { name: "Active Sweep" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Stopped LHS" })).toBeVisible();

    const stopButtons = page.getByRole("button", { name: /^stop$/i });
    await expect(stopButtons).toHaveCount(1);
    await expect(page.getByText("Stopped", { exact: true })).toBeVisible();

    await expect(page.getByRole("button", { name: /stop & edit/i })).toHaveCount(1);
    const editLinks = page.getByRole("link", { name: /edit & rerun/i });
    await expect(editLinks).toHaveCount(1);
    await expect(editLinks.nth(0)).toHaveAttribute("href", "/?from_batch=B_STOP");
  });

  test("Stop & edit stops running batch as you leave and auto-waits on ConfigPage before launching", async ({
    page,
  }) => {
    let sweepActive = true;
    let sweepStopping = false;

    await installSidecarMock(page, {
      sidecarPort: SIDECAR_PORT,
      batchRuns: [],
      sweepEvents: [],
    });

    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/batches/B_RUN`, async (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          json: {
            batch_id: "B_RUN",
            created_at: "2026-04-02T12:00:00+00:00",
            mode: "sweep",
            sampling: "paired",
            status: sweepActive ? (sweepStopping ? "stopping" : "running") : "stopped",
            name: "Active Sweep",
            total_expected: 10000,
            run_count: 199,
            pass_count: 199,
            fail_count: 0,
            error_count: 0,
            varying_params: { qf: [400, 500] },
            fixed_params: { span1: 9 },
          },
        });
      }
      return route.fallback();
    });

    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/sweeps/status`, async (route) => {
      return route.fulfill({
        status: 200,
        json: {
          active: sweepActive,
          batch_id: sweepActive ? "B_RUN" : null,
          stopping: sweepStopping,
          total: 10000,
          completed: 199,
          errors: 0,
        },
      });
    });

    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/batches/B_RUN/stop`, async (route) => {
      if (route.request().method() === "POST") {
        sweepStopping = true;
        return route.fulfill({ status: 200, json: { stopping: true, status: "stopping" } });
      }
      return route.fallback();
    });

    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/sweeps`, async (route) => {
      if (route.request().method() === "POST") {
        if (sweepActive) {
          return route.fulfill({ status: 409, json: { error: "A sweep is already running" } });
        }
        return route.fulfill({
          status: 200,
          json: { batch_id: "B_NEW", total: 2, message: "Sweep started" },
        });
      }
      return route.fallback();
    });

    await page.route(`http://127.0.0.1:${SIDECAR_PORT}/api/batches/B_NEW`, async (route) => {
      return route.fulfill({
        status: 200,
        json: {
          batch_id: "B_NEW",
          created_at: "2026-04-02T12:01:00+00:00",
          mode: "sweep",
          sampling: "paired",
          status: "running",
          total_expected: 2,
          run_count: 0,
          pass_count: 0,
          fail_count: 0,
          error_count: 0,
          varying_params: { qf: [400, 500] },
          fixed_params: { span1: 10 },
        },
      });
    });

    // Click Stop & edit on the live 10,000-run batch.
    await page.goto("/batches/B_RUN");
    await page.getByRole("button", { name: /^stop & edit$/i }).click();
    await expect(page).toHaveURL(/\/\?from_batch=B_RUN$/);

    // Proactive banner shows that the previous batch is stopping after its current run.
    const activeBanner = page.getByTestId("active-sweep-banner");
    await expect(activeBanner).toContainText(/stopping previous batch after its current run/i);
    if (process.env.EVIDENCE_DIR) {
      await page.screenshot({
        path: `${process.env.EVIDENCE_DIR}/e2e-4-proactive-stopping-banner.png`,
        fullPage: true,
      });
    }

    // Edit Span 1 and click Run sweep while B_RUN is still finishing its current run.
    await page.getByRole("spinbutton", { name: /span 1/i }).fill("10");
    setTimeout(() => {
      sweepActive = false;
      sweepStopping = false;
    }, 200);
    await page.getByRole("button", { name: "Run sweep" }).click();

    // Automatically waits for active=false and lands on the new batch without any 409!
    await expect(page).toHaveURL(/\/batches\/B_NEW$/);
  });
});
