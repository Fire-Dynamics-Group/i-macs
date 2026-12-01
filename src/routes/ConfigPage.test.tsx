/** @jsxImportSource react */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "get_sidecar_port") return 8765;
    throw new Error(`unmocked invoke: ${cmd}`);
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  message: vi.fn(),
}));

vi.mock("../lib/updater", () => ({
  checkForUpdates: vi.fn(async () => undefined),
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { _resetBaseUrl, type RefData } from "../api/client";
import ConfigPage, { flattenSections } from "./ConfigPage";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetchMock() {
  fetchMock.mockImplementation((url: string) => {
    if (url.includes("/api/healthz")) {
      return Promise.resolve(
        jsonResponse({ ok: true, macs_installed: true, com: true }),
      );
    }
    if (url.includes("/api/custom-sections")) {
      return Promise.resolve(jsonResponse([]));
    }
    if (url.includes("/api/ref-data")) {
      return Promise.resolve(
        jsonResponse({
          sections: {},
          decks: {},
          meshes: {},
          defaults: {},
        }),
      );
    }
    return Promise.resolve(jsonResponse({ detail: "not mocked" }, 404));
  });
}

function renderPage(initialPath = "/") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/" element={<ConfigPage />} />
          <Route path="/batches/:batch_id" element={<div>batch page</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  _resetBaseUrl();
  installFetchMock();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("ConfigPage", () => {
  it("defaults the fire analysis method to parametric", async () => {
    renderPage();
    const methodSelect = await screen.findByRole("combobox", {
      name: /analysis method/i,
    });
    // The form's defaultValues seed `method: "parametric"`, and the
    // ref-data reset effect keeps it (its fallback is also parametric).
    await waitFor(() => {
      expect(methodSelect).toHaveValue("parametric");
    });
  });

  it("labels catalogue sections with their family", () => {
    const refData = {
      sections: {
        IPE: [{ id: "IPE_500", name: "IPE 500", h: 500, b: 200 }],
      },
    } as unknown as RefData;

    expect(flattenSections(refData)[0].label).toBe("IPE 500 (IPE)");
  });

  it("does not repeat a suffix the section name already carries", () => {
    // The sidecar labels custom rows "<name> (Custom)" (app.py:167) — appending
    // the family again would render "My Beam (Custom) (Custom)".
    const refData = {
      sections: {
        Custom: [{ id: "CUSTOM_1", name: "My Beam (Custom)", h: 529.1, b: 165.9 }],
      },
    } as unknown as RefData;

    const [option] = flattenSections(refData);
    expect(option.label).toBe("My Beam (Custom)");
    expect(option.id).toBe("CUSTOM_1");
    expect(option.secondary).toBe("529.1 × 165.9");
  });

  it("offers a custom-sections panel for beams outside the catalogue", async () => {
    renderPage();
    expect(
      await screen.findByRole("button", { name: /add section/i }),
    ).toBeInTheDocument();
  });

  // sh_con is a percentage (engine.py divides by 100), not a length — the old
  // label said "spacing (mm)" and the field accepted any number.
  it("constrains every shear-connection input to 0-100%", async () => {
    renderPage();
    const inputs = await screen.findAllByRole("spinbutton", {
      name: /shear connection \(%\)/i,
    });
    // Centre (unprotected) beam plus perimeter sides A-D.
    expect(inputs).toHaveLength(5);
    for (const input of inputs) {
      expect(input).toHaveAttribute("min", "0");
      expect(input).toHaveAttribute("max", "100");
    }
  });

  // The HTML min/max attributes alone don't block submission — the resolver has
  // to reject it, or a 150% run reaches the engine as eta = 1.5.
  it("blocks submission when shear connection is outside 0-100%", async () => {
    const user = userEvent.setup();
    renderPage();
    const [centre] = await screen.findAllByRole("spinbutton", {
      name: /shear connection \(%\)/i,
    });
    // The ref-data effect reset()s the form; type after it lands or the
    // seeded 80 overwrites what we type.
    await waitFor(() => expect(centre).toHaveValue(80));

    await user.clear(centre);
    await user.type(centre, "150");
    await user.click(screen.getByRole("button", { name: /submit calculation/i }));

    expect(
      await screen.findByText(/must be between 0 and 100/i),
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/run")),
    ).toBe(false);
  });

  it("explains the degree of shear connection behind an info icon", async () => {
    const user = userEvent.setup();
    renderPage();
    const icons = await screen.findAllByRole("button", {
      name: /about shear connection/i,
    });
    expect(icons).toHaveLength(5);

    await user.click(icons[0]);
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent(/full composite action/i);
    expect(tip).toHaveTextContent(/EN 1994-1-1/i);
    // The minimum MACS+ checks against (shear_check.py:52).
    expect(tip).toHaveTextContent(/1 − \(355 \/ f/i);
  });
});

describe("ConfigPage — naming and .frc provenance", () => {
  /** Body of the most recent POST to `path`. */
  function lastPostBody(path: string): Record<string, unknown> {
    const call = [...fetchMock.mock.calls]
      .reverse()
      .find(([url, init]) => String(url).includes(path) && init?.method === "POST");
    if (!call) throw new Error(`no POST to ${path}`);
    return JSON.parse(call[1].body as string);
  }

  it("offers project and run name inputs", async () => {
    renderPage();
    expect(await screen.findByTestId("project-name-input")).toBeInTheDocument();
    expect(screen.getByTestId("batch-name-input")).toBeInTheDocument();
  });

  it("suggests previously-used project names", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/projects")) {
        return Promise.resolve(
          jsonResponse({ projects: ["Atlantic Park Unit 7", "Ark Royal"] }),
        );
      }
      if (url.includes("/api/healthz")) {
        return Promise.resolve(
          jsonResponse({ ok: true, macs_installed: true, com: true }),
        );
      }
      if (url.includes("/api/custom-sections")) return Promise.resolve(jsonResponse([]));
      if (url.includes("/api/ref-data")) {
        return Promise.resolve(
          jsonResponse({ sections: {}, decks: {}, meshes: {}, defaults: {} }),
        );
      }
      return Promise.resolve(jsonResponse({ detail: "not mocked" }, 404));
    });
    renderPage();
    await waitFor(() =>
      expect(
        document.querySelector('option[value="Atlantic Park Unit 7"]'),
      ).toBeInTheDocument(),
    );
  });

  it("sends the typed labels as meta on a single run", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/runs") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({ id: 7, uf_max: 0.5, overall_pass: true, checks: [] }),
        );
      }
      if (String(url).includes("/api/healthz")) {
        return Promise.resolve(
          jsonResponse({ ok: true, macs_installed: true, com: true }),
        );
      }
      if (String(url).includes("/api/custom-sections")) {
        return Promise.resolve(jsonResponse([]));
      }
      if (String(url).includes("/api/ref-data")) {
        return Promise.resolve(
          jsonResponse({ sections: {}, decks: {}, meshes: {}, defaults: {} }),
        );
      }
      return Promise.resolve(jsonResponse({ projects: [] }));
    });
    renderPage();

    await user.type(
      await screen.findByTestId("project-name-input"),
      "Atlantic Park Unit 7",
    );
    await user.type(screen.getByTestId("batch-name-input"), "  Plant deck  ");
    await user.click(screen.getByRole("button", { name: /submit calculation/i }));

    await waitFor(() => {
      const body = lastPostBody("/api/runs");
      expect(body.meta).toEqual({
        name: "Plant deck",
        project_name: "Atlantic Park Unit 7",
      });
    });
  });

  it("omits meta entirely when nothing is named", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/runs") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({ id: 7, uf_max: 0.5, overall_pass: true, checks: [] }),
        );
      }
      if (String(url).includes("/api/healthz")) {
        return Promise.resolve(
          jsonResponse({ ok: true, macs_installed: true, com: true }),
        );
      }
      if (String(url).includes("/api/custom-sections")) {
        return Promise.resolve(jsonResponse([]));
      }
      if (String(url).includes("/api/ref-data")) {
        return Promise.resolve(
          jsonResponse({ sections: {}, decks: {}, meshes: {}, defaults: {} }),
        );
      }
      return Promise.resolve(jsonResponse({ projects: [] }));
    });
    renderPage();

    await user.click(await screen.findByRole("button", { name: /submit calculation/i }));
    await waitFor(() => expect(lastPostBody("/api/runs").meta).toBeUndefined());
  });

  it("adopts the .frc's project name and links the run to the stored file", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/import-frc")) {
        return Promise.resolve(
          jsonResponse({
            params: { span1: 10.5 },
            project: { ProjectName: "Atlantic Park Unit 7" },
            frc_import_id: "sha256hash",
            frc_filename: "unit7.frc",
          }),
        );
      }
      if (String(url).includes("/api/runs") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({ id: 7, uf_max: 0.5, overall_pass: true, checks: [] }),
        );
      }
      if (String(url).includes("/api/healthz")) {
        return Promise.resolve(
          jsonResponse({ ok: true, macs_installed: true, com: true }),
        );
      }
      if (String(url).includes("/api/custom-sections")) {
        return Promise.resolve(jsonResponse([]));
      }
      if (String(url).includes("/api/ref-data")) {
        return Promise.resolve(
          jsonResponse({ sections: {}, decks: {}, meshes: {}, defaults: {} }),
        );
      }
      return Promise.resolve(jsonResponse({ projects: [] }));
    });
    renderPage();

    const input = (await screen.findByTestId("frc-file-input")) as HTMLInputElement;
    await user.upload(
      input,
      new File(["<Root/>"], "unit7.frc", { type: "text/xml" }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("project-name-input")).toHaveValue(
        "Atlantic Park Unit 7",
      ),
    );
    expect(screen.getByTestId("frc-provenance-note")).toHaveTextContent(
      "unit7.frc",
    );

    await user.click(screen.getByRole("button", { name: /submit calculation/i }));
    await waitFor(() =>
      expect(lastPostBody("/api/runs").meta).toEqual({
        project_name: "Atlantic Park Unit 7",
        frc_import_id: "sha256hash",
      }),
    );
  });

  it("tracks modified fields and supports reset when hydrated via ?from_batch", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/api/batches/b1")) {
        return Promise.resolve(
          jsonResponse({
            batch_id: "b1",
            created_at: "2026-04-01T12:00:00+00:00",
            mode: "sweep",
            sampling: "paired",
            status: "stopped",
            name: "Stopped Sweep",
            total_expected: 10,
            run_count: 2,
            pass_count: 0,
            fail_count: 0,
            error_count: 2,
            varying_params: { qf: [400, 500] },
            fixed_params: { span1: 9, u_sec_fy: "275" },
          }),
        );
      }
      if (String(url).includes("/api/healthz")) {
        return Promise.resolve(
          jsonResponse({ ok: true, macs_installed: true, com: true }),
        );
      }
      if (String(url).includes("/api/custom-sections")) {
        return Promise.resolve(jsonResponse([]));
      }
      if (String(url).includes("/api/ref-data")) {
        return Promise.resolve(
          jsonResponse({ sections: {}, decks: {}, meshes: {}, defaults: {} }),
        );
      }
      return Promise.resolve(jsonResponse({ projects: [] }));
    });

    renderPage("/?from_batch=b1");

    const banner = await screen.findByTestId("duplicate-run-banner");
    expect(banner).toHaveTextContent(/stopped sweep/i);
    expect(banner).toHaveTextContent(/0 fields modified/i);

    const spanInput = screen.getByRole("spinbutton", {
      name: /span 1/i,
    }) as HTMLInputElement;
    expect(spanInput).toHaveValue(9);

    await user.clear(spanInput);
    await user.type(spanInput, "12");

    await waitFor(() => {
      expect(screen.getByTestId("duplicate-run-banner")).toHaveTextContent(
        /1 field modified/i,
      );
    });
    expect(screen.getByTestId("modified-badge-span1")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /reset all changes/i }));
    await waitFor(() => {
      expect(spanInput).toHaveValue(9);
      expect(screen.getByTestId("duplicate-run-banner")).toHaveTextContent(
        /0 fields modified/i,
      );
    });
  });

  it("hydrates LHS varying_params min/max into range when ?from_batch is an LHS batch", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/api/batches/b_lhs")) {
        return Promise.resolve(
          jsonResponse({
            batch_id: "b_lhs",
            created_at: "2026-04-01T12:00:00+00:00",
            mode: "lhs",
            sampling: "lhs",
            status: "stopped",
            name: "LHS Batch",
            total_expected: 20,
            run_count: 3,
            pass_count: 0,
            fail_count: 0,
            error_count: 3,
            varying_params: { qf: { min: 300, max: 600 } },
            fixed_params: { span1: 9 },
          }),
        );
      }
      if (String(url).includes("/api/healthz")) {
        return Promise.resolve(
          jsonResponse({ ok: true, macs_installed: true, com: true }),
        );
      }
      if (String(url).includes("/api/custom-sections")) {
        return Promise.resolve(jsonResponse([]));
      }
      if (String(url).includes("/api/ref-data")) {
        return Promise.resolve(
          jsonResponse({ sections: {}, decks: {}, meshes: {}, defaults: {} }),
        );
      }
      return Promise.resolve(jsonResponse({ projects: [] }));
    });

    renderPage("/?from_batch=b_lhs");

    await screen.findByTestId("duplicate-run-banner");
    // The Fire Load (qf) varying parameter checkbox should be checked.
    const qfChip = screen.getByRole("checkbox", { name: /fire load/i });
    expect(qfChip).toBeChecked();
  });

  it("offers Stop & start sweep when a previous sweep is still running and submits once stopped", async () => {
    const user = userEvent.setup();
    let sweepActive = true;
    let sweepStopping = false;

    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/api/batches/b1/stop") && init?.method === "POST") {
        sweepStopping = true;
        // Simulate current run finishing right after stop is requested.
        setTimeout(() => {
          sweepActive = false;
          sweepStopping = false;
        }, 20);
        return Promise.resolve(jsonResponse({ stopping: true, status: "stopping" }));
      }
      if (u.includes("/api/batches/b1")) {
        return Promise.resolve(
          jsonResponse({
            batch_id: "b1",
            created_at: "2026-04-01T12:00:00+00:00",
            mode: "sweep",
            sampling: "paired",
            status: "running",
            name: "Running Sweep",
            total_expected: 10,
            run_count: 2,
            pass_count: 0,
            fail_count: 0,
            error_count: 2,
            varying_params: { qf: [400, 500] },
            fixed_params: { span1: 9 },
          }),
        );
      }
      if (u.includes("/api/sweeps/status")) {
        return Promise.resolve(
          jsonResponse({
            active: sweepActive,
            batch_id: sweepActive ? "b1" : null,
            stopping: sweepStopping,
            total: 10,
            completed: 2,
            errors: 2,
          }),
        );
      }
      if (u.endsWith("/api/sweeps") && init?.method === "POST") {
        if (sweepActive) {
          return Promise.resolve(
            jsonResponse({ error: "A sweep is already running" }, 409),
          );
        }
        return Promise.resolve(
          jsonResponse({ batch_id: "b2", total: 2, message: "Sweep started" }),
        );
      }
      if (u.includes("/api/healthz")) {
        return Promise.resolve(
          jsonResponse({ ok: true, macs_installed: true, com: true }),
        );
      }
      if (u.includes("/api/custom-sections")) {
        return Promise.resolve(jsonResponse([]));
      }
      if (u.includes("/api/ref-data")) {
        return Promise.resolve(
          jsonResponse({ sections: {}, decks: {}, meshes: {}, defaults: {} }),
        );
      }
      return Promise.resolve(jsonResponse({ projects: [] }));
    });

    renderPage("/?from_batch=b1");
    await screen.findByTestId("duplicate-run-banner");

    await user.click(screen.getByRole("button", { name: /run sweep/i }));

    // Should offer to stop the running batch and start this sweep.
    const stopAndRun = await screen.findByRole("button", {
      name: /stop running batch & start this sweep/i,
    });
    await user.click(stopAndRun);

    await waitFor(() => {
      expect(screen.getByText("batch page")).toBeInTheDocument();
    });
  });
});
