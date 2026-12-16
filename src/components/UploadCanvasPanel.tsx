import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getUploadCanvasSummary,
  getUploadCanvasConfig,
  putUploadCanvasConfig,
  startUploadCanvasSignIn,
  signOutUploadCanvas,
  createUploadCanvasHandoff,
  searchUploadCanvasProjects,
  linkUploadCanvasProject,
  unlinkUploadCanvasProject,
  pushUploadCanvasRun,
  type UploadCanvasConfigUpdate,
  type UploadCanvasProject,
  type SampleRunSummary,
  type SampleRunSelectionMode,
  type SampleRunSpec,
} from "../api/client";

export const UPLOAD_CANVAS_PRODUCTION_BACKEND =
  "https://backendfornextapp-production.up.railway.app";
export const UPLOAD_CANVAS_PRODUCTION_WEB = "https://upload-canvas.vercel.app";
export const UPLOAD_CANVAS_SIGN_IN_MESSAGE = "Sign in to Upload Canvas";
export const UPLOAD_CANVAS_NOT_AUTHORISED_MESSAGE = "Not authorised";

/** Map a failed project search onto the message the list should show. */
export function uploadCanvasSearchMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const lower = message.toLowerCase();
  if (
    /\b403\b/.test(message) ||
    /not authorised/.test(lower) ||
    /not authorized/.test(lower)
  ) {
    return UPLOAD_CANVAS_NOT_AUTHORISED_MESSAGE;
  }
  if (
    /\b401\b/.test(message) ||
    /sign in/.test(lower) ||
    /not configured/.test(lower) ||
    /app key/.test(lower) ||
    /imacs_app_key/.test(lower)
  ) {
    return UPLOAD_CANVAS_SIGN_IN_MESSAGE;
  }
  if (/\b404\b/.test(message) || /not found/.test(lower)) {
    return "Upload Canvas project search failed (not found).";
  }
  if (
    /failed to fetch/.test(lower) ||
    /network/.test(lower) ||
    /unreachable/.test(lower) ||
    /\b502\b/.test(message) ||
    /econnrefused/.test(lower)
  ) {
    return "Upload Canvas backend is unreachable.";
  }
  if (/\b503\b/.test(message)) {
    return "Upload Canvas backend is unreachable.";
  }
  return message || "Upload Canvas project search failed.";
}

interface UploadCanvasPanelProps {
  jobId: string;
}

/** How often to re-read the summary while a New project handoff is still unclaimed. */
const CLAIM_POLL_MS = 400;

async function safeOpenUrl(url: string) {
  // 1. Try Tauri invoke command open_external_url (native host OS opener)
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_external_url", { url });
    return;
  } catch (err) {
    console.warn("Tauri invoke open_external_url failed:", err);
  }

  // 2. Try Tauri plugin-opener
  try {
    const opener = await import("@tauri-apps/plugin-opener");
    if (opener?.openUrl) {
      await opener.openUrl(url);
      return;
    }
  } catch (err) {
    console.warn("Tauri plugin-opener openUrl failed:", err);
  }

  // 3. Fallback to window.open
  if (typeof window !== "undefined") {
    window.open(url, "_blank");
  }
}

export function UploadCanvasPanel({ jobId }: UploadCanvasPanelProps) {
  const queryClient = useQueryClient();
  const [showChooser, setShowChooser] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [openedUrl, setOpenedUrl] = useState<string | null>(null);
  const [awaitingClaim, setAwaitingClaim] = useState(false);
  const [backendUrl, setBackendUrl] = useState(UPLOAD_CANVAS_PRODUCTION_BACKEND);
  const [webUrl, setWebUrl] = useState(UPLOAD_CANVAS_PRODUCTION_WEB);
  const [urlsFromConfig, setUrlsFromConfig] = useState(false);
  const [awaitingSignIn, setAwaitingSignIn] = useState(false);
  const [settingsNote, setSettingsNote] = useState<string | null>(null);
  const [run1Slot, setRun1Slot] = useState<{ mode: SampleRunSelectionMode; runNumberText: string }>({
    mode: "closest_to_1",
    runNumberText: "",
  });
  const [run2Slot, setRun2Slot] = useState<{ mode: SampleRunSelectionMode; runNumberText: string }>({
    mode: "random",
    runNumberText: "",
  });
  const wasSignedInOnStartRef = useRef(false);
  const sawSignInInProgressRef = useRef(false);

  const buildSampleSpecs = (): SampleRunSpec[] | null => {
    const slots = [
      { label: "Example Run 1", slot: run1Slot },
      { label: "Example Run 2", slot: run2Slot },
    ];
    const out: SampleRunSpec[] = [];
    for (const { label, slot } of slots) {
      if (slot.mode === "run_number") {
        const parsed = Number.parseInt(slot.runNumberText.trim(), 10);
        if (!Number.isFinite(parsed) || parsed < 1 || String(parsed) !== slot.runNumberText.trim()) {
          setErrorMessage(`Please enter a valid run number (1 or greater) for ${label}.`);
          return null;
        }
        out.push({ mode: "run_number", run_number: parsed });
      } else {
        out.push({ mode: slot.mode });
      }
    }
    return out;
  };

  const summaryQuery = useQuery({
    queryKey: ["upload-canvas-summary", jobId],
    queryFn: () => getUploadCanvasSummary(jobId),
    enabled: Boolean(jobId),
    refetchInterval: (query) => {
      if (!awaitingClaim) return false;
      const projectId = query.state.data?.summary?.project_id;
      return projectId ? false : CLAIM_POLL_MS;
    },
  });

  const configQuery = useQuery({
    queryKey: ["upload-canvas-config"],
    queryFn: () => getUploadCanvasConfig(),
    refetchInterval: awaitingSignIn ? 500 : false,
  });

  const signedIn = Boolean(configQuery.data?.signed_in);
  const hasAppKey = Boolean(configQuery.data?.has_app_key);
  const canUseUploadCanvas = signedIn || hasAppKey;
  const needsSignIn = configQuery.isSuccess && !canUseUploadCanvas;

  const signInInProgress = configQuery.data?.sign_in_in_progress;

  useEffect(() => {
    if (!awaitingSignIn) {
      sawSignInInProgressRef.current = false;
      return;
    }
    if (signInInProgress === true) {
      sawSignInInProgressRef.current = true;
    }
    const finishedViaSidecar =
      sawSignInInProgressRef.current && signInInProgress === false;
    const finishedViaSignedInTransition =
      signInInProgress === undefined && !wasSignedInOnStartRef.current && signedIn;

    if (finishedViaSidecar || finishedViaSignedInTransition) {
      setAwaitingSignIn(false);
      sawSignInInProgressRef.current = false;
      if (signedIn) {
        setErrorMessage(null);
        queryClient.invalidateQueries({ queryKey: ["upload-canvas-summary", jobId] });
        queryClient.invalidateQueries({ queryKey: ["upload-canvas-projects"] });
      }
    }
    const signInError = configQuery.data?.sign_in_error;
    if (signInError) {
      setAwaitingSignIn(false);
      sawSignInInProgressRef.current = false;
      setErrorMessage(signInError);
    }
  }, [
    signedIn,
    awaitingSignIn,
    signInInProgress,
    configQuery.data?.sign_in_error,
    jobId,
    queryClient,
  ]);

  useEffect(() => {
    if (!configQuery.data || urlsFromConfig) return;
    setBackendUrl(configQuery.data.backend_base_url || UPLOAD_CANVAS_PRODUCTION_BACKEND);
    setWebUrl(configQuery.data.upload_canvas_base_url || UPLOAD_CANVAS_PRODUCTION_WEB);
    setUrlsFromConfig(true);
  }, [configQuery.data, urlsFromConfig]);

  const searchProjectsQuery = useQuery({
    queryKey: ["upload-canvas-projects", searchQuery],
    queryFn: () => searchUploadCanvasProjects(searchQuery),
    enabled: showChooser && canUseUploadCanvas,
  });

  const saveConfig = useMutation({
    mutationFn: (body: UploadCanvasConfigUpdate) => putUploadCanvasConfig(body),
    onSuccess: () => {
      setSettingsNote("Settings saved.");
      setErrorMessage(null);
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-config"] });
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-projects"] });
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-summary", jobId] });
    },
    onError: (err: Error) => {
      setSettingsNote(err.message || "Could not save settings");
    },
  });

  const signInMutation = useMutation({
    mutationFn: () => startUploadCanvasSignIn(),
    onSuccess: async (data) => {
      wasSignedInOnStartRef.current = signedIn;
      sawSignInInProgressRef.current = false;
      setAwaitingSignIn(true);
      setErrorMessage(null);
      if (data?.auth_url) await safeOpenUrl(data.auth_url);
    },
    onError: (err: Error) => {
      setAwaitingSignIn(false);
      setErrorMessage(err.message || UPLOAD_CANVAS_SIGN_IN_MESSAGE);
    },
  });

  const signOutMutation = useMutation({
    mutationFn: () => signOutUploadCanvas(),
    onSuccess: () => {
      setAwaitingSignIn(false);
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-config"] });
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-projects"] });
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-summary", jobId] });
    },
  });

  const handoffMutation = useMutation({
    mutationFn: (sampleRuns: SampleRunSpec[]) => createUploadCanvasHandoff(jobId, sampleRuns),
    onSuccess: async (data) => {
      setShowChooser(false);
      setErrorMessage(null);
      setSyncedRuns(Array.isArray(data?.sample_runs) ? data.sample_runs : []);
      // The browser claims the handoff after this response. A null summary
      // until then is waiting, not a failure.
      setAwaitingClaim(true);
      if (data?.url) {
        setOpenedUrl(data.url);
        await safeOpenUrl(data.url);
      }
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-summary", jobId] });
    },
    onError: (err: Error) => {
      const message = uploadCanvasSearchMessage(err);
      setErrorMessage(message);
      if (message === UPLOAD_CANVAS_SIGN_IN_MESSAGE) setAwaitingSignIn(false);
    },
  });

  const linkMutation = useMutation({
    mutationFn: ({ projectId, sampleRuns }: { projectId: string; sampleRuns: SampleRunSpec[] }) =>
      linkUploadCanvasProject(jobId, projectId, sampleRuns),
    onSuccess: async (data) => {
      setShowChooser(false);
      setErrorMessage(null);
      setSyncedRuns(Array.isArray(data?.sample_runs) ? data.sample_runs : []);
      if (data?.url) {
        setOpenedUrl(data.url);
        await safeOpenUrl(data.url);
      }
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-summary", jobId] });
    },
    onError: (err: Error) => {
      setErrorMessage(err.message || "Failed to link project");
    },
  });

  const [syncSuccess, setSyncSuccess] = useState<string | null>(null);
  const [syncedRuns, setSyncedRuns] = useState<SampleRunSummary[]>([]);

  const pushMutation = useMutation({
    mutationFn: (opts: { openBrowser?: boolean; sampleRuns: SampleRunSpec[] }) =>
      pushUploadCanvasRun(jobId, opts.sampleRuns),
    onSuccess: async (data, opts) => {
      setErrorMessage(null);
      setSyncedRuns(Array.isArray(data?.sample_runs) ? data.sample_runs : []);
      setSyncSuccess(
        `Updated ${summary?.project_name || "linked project"} at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
      );
      if (opts?.openBrowser !== false && data?.url) {
        setOpenedUrl(data.url);
        await safeOpenUrl(data.url);
      }
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-summary", jobId] });
    },
    onError: (err: Error) => {
      setSyncSuccess(null);
      setErrorMessage(err.message || "Failed to push run to project");
    },
  });

  const unlinkMutation = useMutation({
    mutationFn: () => unlinkUploadCanvasProject(jobId),
    onSuccess: () => {
      setErrorMessage(null);
      queryClient.invalidateQueries({ queryKey: ["upload-canvas-summary", jobId] });
    },
    onError: (err: Error) => {
      setErrorMessage(err.message || "Failed to unlink project");
    },
  });

  const summary = summaryQuery.data?.summary;
  const isLinked = Boolean(summary?.project_id);

  useEffect(() => {
    if (isLinked) setAwaitingClaim(false);
  }, [isLinked]);

  const formatOutcome = (outcome: Record<string, unknown> | null) => {
    if (!outcome) return "No time-eq run yet";
    if (typeof outcome.reliabilityPercent === "number") {
      const fr = outcome.frPeriod
        ? ` (FR ${outcome.frPeriod} min)`
        : outcome.unprotected
          ? " (unprotected)"
          : "";
      return `${outcome.reliabilityPercent}% reliability${fr}`;
    }
    if (typeof outcome.reliability === "number") {
      const pct = Math.round(outcome.reliability * 100);
      const fr = outcome.frPeriod
        ? ` (FR ${outcome.frPeriod} min)`
        : outcome.unprotected
          ? " (unprotected)"
          : "";
      return `${pct}% reliability${fr}`;
    }
    if (outcome.teq !== undefined) {
      return `${outcome.teq} min`;
    }
    const status =
      outcome.status ||
      (outcome.overall_pass ? "Pass" : outcome.overall_pass === false ? "Fail" : null);
    if (status) return String(status);
    return "Completed";
  };

  const renderExampleRunSelectors = (idPrefix: string) => {
    const rows = [
      { id: `${idPrefix}-run1`, label: "Example Run 1", slot: run1Slot, setSlot: setRun1Slot },
      { id: `${idPrefix}-run2`, label: "Example Run 2", slot: run2Slot, setSlot: setRun2Slot },
    ];
    return (
      <div className="rounded border border-slate-200 bg-slate-50 p-2.5 space-y-2">
        <p className="text-xs font-medium text-slate-700">Example runs to send</p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {rows.map(({ id, label, slot, setSlot }) => (
            <div key={id} className="space-y-1">
              <label htmlFor={id} className="block text-[11px] font-medium text-slate-600">
                {label}
              </label>
              <div className="flex items-center gap-1.5">
                <select
                  id={id}
                  value={slot.mode}
                  onChange={(e) =>
                    setSlot((prev) => ({
                      ...prev,
                      mode: e.target.value as SampleRunSelectionMode,
                    }))
                  }
                  className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
                >
                  <option value="closest_to_1">Closest to 1 (&lt; 1.0)</option>
                  <option value="random">Random</option>
                  <option value="run_number">Specific run number</option>
                </select>
                {slot.mode === "run_number" && (
                  <input
                    type="number"
                    min={1}
                    step={1}
                    aria-label={`${label} number`}
                    placeholder="Run #"
                    value={slot.runNumberText}
                    onChange={(e) =>
                      setSlot((prev) => ({ ...prev, runNumberText: e.target.value }))
                    }
                    className="w-20 rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800"
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="mt-4 rounded-md border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
          Upload Canvas Link
        </h2>
        {isLinked && (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setShowChooser(true)}
              className="text-xs text-blue-600 hover:underline"
            >
              Relink
            </button>
            <span className="text-xs text-slate-300">|</span>
            <button
              type="button"
              onClick={() => {
                if (window.confirm("Unlink this job from the Upload Canvas project?")) {
                  unlinkMutation.mutate();
                }
              }}
              className="text-xs text-rose-600 hover:underline"
            >
              Unlink
            </button>
          </div>
        )}
      </div>

      {errorMessage && (
        <div className="mt-2 rounded bg-rose-50 p-2 text-xs text-rose-700 border border-rose-200 flex justify-between items-center">
          <span>{errorMessage}</span>
          <button type="button" onClick={() => setErrorMessage(null)} className="font-bold ml-2">
            ×
          </button>
        </div>
      )}

      {openedUrl && (
        <div className="mt-3 rounded border border-blue-200 bg-blue-50 p-3 text-xs text-blue-900 space-y-1.5">
          <div className="flex items-center justify-between">
            <div className="flex-1 mr-2">
              <span className="font-semibold">Opened in browser:</span>{" "}
              <a
                href={openedUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={async (e) => {
                  e.preventDefault();
                  await safeOpenUrl(openedUrl);
                }}
                className="text-blue-700 underline font-medium hover:text-blue-900 break-all"
              >
                {openedUrl}
              </a>
            </div>
            <button
              type="button"
              onClick={() => {
                if (navigator.clipboard) {
                  navigator.clipboard.writeText(openedUrl);
                }
              }}
              className="rounded bg-white px-2 py-1 text-xs border border-blue-300 text-blue-800 hover:bg-blue-100 whitespace-nowrap"
            >
              Copy link
            </button>
          </div>
          {awaitingClaim && (
            <div className="flex items-center justify-between gap-2 text-blue-800">
              <span>Waiting for you to finish creating the project in Upload Canvas…</span>
              <button
                type="button"
                onClick={() => setAwaitingClaim(false)}
                className="text-xs font-medium underline hover:text-blue-950 whitespace-nowrap"
              >
                Stop checking
              </button>
            </div>
          )}
          {!syncSuccess && syncedRuns.length > 0 && (
            <p className="text-slate-700">
              Example runs sent:{" "}
              {syncedRuns.map((sr, i) => (
                <span key={`${sr.run_number}-${sr.run_id ?? i}`}>
                  {i > 0 && ", "}
                  <span className="font-semibold text-slate-900">
                    Simulation {sr.run_number.toLocaleString()} of{" "}
                    {sr.total_runs.toLocaleString()}
                  </span>
                  {sr.run_id != null && (
                    <a
                      href={`#/runs/${sr.run_id}`}
                      className="ml-1 text-blue-700 underline hover:text-blue-900"
                    >
                      (Run #{sr.run_id})
                    </a>
                  )}
                </span>
              ))}
            </p>
          )}
        </div>
      )}

      {summaryQuery.isError ? (() => {
        const summarySearchMsg = uploadCanvasSearchMessage(summaryQuery.error);
        const summaryNeedsAuth =
          needsSignIn ||
          summarySearchMsg === UPLOAD_CANVAS_SIGN_IN_MESSAGE ||
          summarySearchMsg === UPLOAD_CANVAS_NOT_AUTHORISED_MESSAGE;
        return (
          <div className="mt-3 space-y-2">
            <p className="text-sm text-rose-700" role="alert">
              {(summaryQuery.error as Error).message}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {summaryNeedsAuth && (
                <button
                  type="button"
                  onClick={() => signInMutation.mutate()}
                  disabled={signInMutation.isPending}
                  className="rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-900 disabled:opacity-50"
                >
                  {signInMutation.isPending || awaitingSignIn
                    ? "Waiting for Microsoft…"
                    : "Sign in with Microsoft"}
                </button>
              )}
              {awaitingSignIn && (
                <button
                  type="button"
                  onClick={() => setAwaitingSignIn(false)}
                  className="rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  Cancel
                </button>
              )}
              {signedIn && summaryNeedsAuth && (
                <button
                  type="button"
                  onClick={() => signOutMutation.mutate()}
                  disabled={signOutMutation.isPending}
                  className="rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  Sign out
                </button>
              )}
              <button
                type="button"
                onClick={() => summaryQuery.refetch()}
                disabled={summaryQuery.isFetching}
                className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {summaryQuery.isFetching ? "Retrying…" : "Retry"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowSettings(true);
                  setShowChooser(true);
                }}
                className="rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Settings
              </button>
            </div>
          </div>
        );
      })() : isLinked ? (
        <div className="mt-3">
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-xs text-slate-500">Linked Project</p>
              <p className="font-medium text-slate-800">{summary?.project_name}</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Last Sent</p>
              <p className="text-slate-700">
                {summary?.last_sent_at
                  ? new Date(summary.last_sent_at).toLocaleString()
                  : "Never"}
              </p>
            </div>
            <div className="col-span-2">
              <p className="text-xs text-slate-500">Latest Time-Eq Outcome</p>
              <p className="text-slate-700">{formatOutcome(summary?.outcome ?? null)}</p>
            </div>
          </div>

          <div className="mt-3 space-y-2">
            {renderExampleRunSelectors("linked")}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const specs = buildSampleSpecs();
                  if (specs) pushMutation.mutate({ openBrowser: false, sampleRuns: specs });
                }}
                disabled={pushMutation.isPending}
                className="inline-flex items-center gap-2 rounded bg-emerald-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {pushMutation.isPending && (
                  <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
                )}
                {pushMutation.isPending ? "Updating linked project…" : "Update linked project"}
              </button>
              <button
                type="button"
                onClick={() => {
                  const specs = buildSampleSpecs();
                  if (specs) pushMutation.mutate({ openBrowser: true, sampleRuns: specs });
                }}
                disabled={pushMutation.isPending}
                className="inline-flex items-center gap-2 rounded bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {pushMutation.isPending ? "Uploading batch & opening…" : "Open project"}
              </button>
              {pushMutation.isPending && (
                <span className="text-xs text-slate-500">
                  Preparing batch charts & uploading to Upload Canvas…
                </span>
              )}
            </div>
            {syncSuccess && !pushMutation.isPending && (
              <div className="space-y-1 text-xs" role="status">
                <p className="font-medium text-emerald-700">{syncSuccess}</p>
                {syncedRuns.length > 0 && (
                  <p className="text-slate-600">
                    Example runs sent:{" "}
                    {syncedRuns.map((sr, i) => (
                      <span key={`${sr.run_number}-${sr.run_id ?? i}`}>
                        {i > 0 && ", "}
                        <span className="font-semibold text-slate-800">
                          Simulation {sr.run_number.toLocaleString()} of{" "}
                          {sr.total_runs.toLocaleString()}
                        </span>
                        {sr.run_id != null && (
                          <a
                            href={`#/runs/${sr.run_id}`}
                            className="ml-1 text-blue-600 underline hover:text-blue-800"
                          >
                            (Run #{sr.run_id})
                          </a>
                        )}
                      </span>
                    ))}
                  </p>
                )}
              </div>
            )}
            {pushMutation.isPending && (
              <div
                role="progressbar"
                aria-label="Uploading batch to Upload Canvas"
                className="h-1.5 w-full overflow-hidden rounded-full bg-blue-100"
              >
                <div className="h-full w-1/2 animate-pulse rounded-full bg-blue-600" />
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-3">
          <p className="text-xs text-slate-500 mb-2">
            Link this MACs job to an upload-canvas time-equivalence project to view full run history from any device.
          </p>
          <button
            type="button"
            onClick={() => setShowChooser(true)}
            className="inline-flex items-center rounded bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
          >
            Open in Upload Canvas
          </button>
        </div>
      )}

      {/* Chooser Modal */}
      {showChooser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg bg-white p-6 shadow-xl text-slate-800">
            <div className="flex items-center justify-between border-b pb-3">
              <h3 className="text-lg font-semibold">Open in Upload Canvas</h3>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setShowSettings((open) => !open)}
                  className="text-xs font-medium text-blue-700 hover:underline"
                >
                  Settings
                </button>
                <button
                  type="button"
                  onClick={() => setShowChooser(false)}
                  className="text-slate-400 hover:text-slate-600"
                >
                  ✕
                </button>
              </div>
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="mt-3 rounded bg-rose-50 p-2 text-xs text-rose-700 border border-rose-200 flex justify-between items-center"
              >
                <span>{errorMessage}</span>
                <button type="button" onClick={() => setErrorMessage(null)} className="font-bold ml-2">
                  ×
                </button>
              </div>
            )}

            <div className="mt-4 rounded border border-slate-200 p-3">
              {signedIn ? (
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-slate-700">
                    Signed in as {configQuery.data?.account_name || configQuery.data?.account_email}
                  </p>
                  <button
                    type="button"
                    onClick={() => signOutMutation.mutate()}
                    className="text-xs font-medium text-slate-600 hover:underline"
                  >
                    Sign out
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => signInMutation.mutate()}
                    disabled={signInMutation.isPending}
                    className="rounded bg-slate-800 px-3 py-1 text-xs font-medium text-white hover:bg-slate-900 disabled:opacity-50"
                  >
                    {signInMutation.isPending || awaitingSignIn
                      ? "Waiting for Microsoft…"
                      : "Sign in with Microsoft"}
                  </button>
                  {awaitingSignIn && (
                    <button
                      type="button"
                      onClick={() => setAwaitingSignIn(false)}
                      className="text-xs font-medium text-slate-600 hover:underline"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              )}
            </div>

            {showSettings && (
              <form
                className="mt-4 rounded border border-slate-200 p-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  const body: UploadCanvasConfigUpdate = {
                    backend_base_url: backendUrl.trim(),
                    upload_canvas_base_url: webUrl.trim(),
                  };
                  saveConfig.mutate(body);
                }}
              >
                <h4 className="font-medium text-sm text-slate-900">Upload Canvas settings</h4>
                <label htmlFor="uc-backend-url" className="mt-2 block text-xs text-slate-600">
                  Backend URL
                </label>
                <input
                  id="uc-backend-url"
                  type="url"
                  value={backendUrl}
                  onChange={(event) => setBackendUrl(event.target.value)}
                  className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-xs"
                />
                <label htmlFor="uc-web-url" className="mt-2 block text-xs text-slate-600">
                  Upload Canvas web URL
                </label>
                <input
                  id="uc-web-url"
                  type="url"
                  value={webUrl}
                  onChange={(event) => setWebUrl(event.target.value)}
                  className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-xs"
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <button
                    type="submit"
                    disabled={saveConfig.isPending}
                    className="rounded bg-slate-800 px-3 py-1 text-xs font-medium text-white hover:bg-slate-900 disabled:opacity-50"
                  >
                    {saveConfig.isPending ? "Saving…" : "Save settings"}
                  </button>
                  {settingsNote && (
                    <p className="text-xs text-slate-600">{settingsNote}</p>
                  )}
                </div>
              </form>
            )}

            <div className="mt-4 flex flex-col gap-4">
              {renderExampleRunSelectors("modal")}
              <div className="rounded border border-slate-200 p-3 hover:border-blue-400">
                <h4 className="font-medium text-sm text-slate-900">New project</h4>
                <p className="text-xs text-slate-500 mt-1">
                  Create a new time-equivalence project pre-filled with this job's critical temperature, section, and section factor.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    if (needsSignIn) {
                      setErrorMessage(UPLOAD_CANVAS_SIGN_IN_MESSAGE);
                      return;
                    }
                    const specs = buildSampleSpecs();
                    if (specs) handoffMutation.mutate(specs);
                  }}
                  disabled={handoffMutation.isPending || linkMutation.isPending}
                  className="mt-2 inline-flex items-center gap-2 rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {handoffMutation.isPending && (
                    <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
                  )}
                  {handoffMutation.isPending ? "Creating handoff…" : "Create new project"}
                </button>
                {(handoffMutation.isPending || linkMutation.isPending) && (
                  <div className="mt-2 space-y-1.5 rounded border border-blue-200 bg-blue-50 px-2.5 py-2">
                    <p className="text-xs text-blue-700">
                      Rendering batch charts & uploading handoff to Upload Canvas… This may take a few seconds for large batches.
                    </p>
                    <div
                      role="progressbar"
                      aria-label="Creating Upload Canvas handoff"
                      className="h-1.5 w-full overflow-hidden rounded-full bg-blue-200"
                    >
                      <div className="h-full w-1/2 animate-pulse rounded-full bg-blue-600" />
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded border border-slate-200 p-3">
                <h4 className="font-medium text-sm text-slate-900">Link to existing project</h4>
                <p className="text-xs text-slate-500 mt-1">
                  Search and link to an existing time-eq project in Upload Canvas.
                </p>

                <div className="mt-2 flex gap-2">
                  <input
                    type="text"
                    placeholder="Search projects..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="flex-1 rounded border border-slate-300 px-2 py-1 text-xs"
                  />
                </div>

                <div className="mt-2 max-h-40 overflow-y-auto divide-y divide-slate-100">
                  {searchProjectsQuery.isLoading && (
                    <p className="p-2 text-xs text-slate-500">Searching…</p>
                  )}
                  {needsSignIn && (
                    <p role="alert" className="p-2 text-xs text-rose-700">
                      {UPLOAD_CANVAS_SIGN_IN_MESSAGE}
                    </p>
                  )}
                  {searchProjectsQuery.isError && (
                    <p role="alert" className="p-2 text-xs text-rose-700">
                      {uploadCanvasSearchMessage(searchProjectsQuery.error)}
                    </p>
                  )}
                  {searchProjectsQuery.data?.projects?.map((proj: UploadCanvasProject) => (
                    <div
                      key={proj.id}
                      className="flex items-center justify-between p-2 hover:bg-slate-50"
                    >
                      <span className="text-xs font-medium text-slate-800 truncate mr-2">
                        {proj.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const specs = buildSampleSpecs();
                          if (specs) linkMutation.mutate({ projectId: proj.id, sampleRuns: specs });
                        }}
                        disabled={linkMutation.isPending}
                        className="rounded border border-slate-300 px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                      >
                        Link & Open
                      </button>
                    </div>
                  ))}
                  {!searchProjectsQuery.isError &&
                    !needsSignIn &&
                    searchProjectsQuery.data?.projects?.length === 0 && (
                    <p className="p-2 text-xs text-slate-400">No time-eq projects found.</p>
                  )}
                </div>
              </div>
            </div>

            <div className="mt-4 flex justify-end border-t pt-3">
              <button
                type="button"
                onClick={() => setShowChooser(false)}
                className="rounded border border-slate-300 px-3 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
