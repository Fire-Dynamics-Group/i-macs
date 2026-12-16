"""Tests for the upload-canvas MACS link integration in i-macs sidecar."""

import pytest
from unittest.mock import patch, MagicMock
from fastapi.testclient import TestClient

from macs_automation.db import ResultsDB
from macs_automation.upload_canvas import (
    get_or_create_imacs_job_id,
    build_macs_run_payload,
    build_macs_batch_payload,
    compute_section_factor,
    UploadCanvasClient,
    UploadCanvasError,
)
from macs_automation.app import app


@pytest.fixture
def mem_db():
    db = ResultsDB(":memory:")
    yield db
    db.close()


def test_get_or_create_imacs_job_id(mem_db):
    # Generates a stable UUID per job_id
    id1 = get_or_create_imacs_job_id(mem_db, "batch-123")
    assert len(id1) == 36
    id2 = get_or_create_imacs_job_id(mem_db, "batch-123")
    assert id1 == id2

    # Different job gets a different id
    id3 = get_or_create_imacs_job_id(mem_db, "batch-456")
    assert id3 != id1


def test_build_macs_run_payload():
    run_row = {
        "id": 42,
        "uuid": "run-uuid-42",
        "side_a_critical_temp": 580.0,
        "side_b_critical_temp": 540.0,
        "side_c_critical_temp": 600.0,
        "side_d_critical_temp": 620.0,
        "side_b_sec": "UB 457x191x82",
        "exposure": "4-sided",
        "span1": 12.0,
        "span2": 9.0,
    }
    payload = build_macs_run_payload(
        run_row=run_row,
        imacs_job_id="job-uuid-1",
        label="Test Batch",
        version="0.1.0-rc.19",
    )
    assert payload["schema"] == "fd-macs-reliability/2"
    assert payload["critical_temp"] == 540.0
    assert payload["governing_side"] == "B"
    assert payload["section"] == "UB 457x191x82"
    assert payload["exposure"] == "4-sided"
    assert payload["section_factor"] == 159.4
    assert payload["imacs_job_id"] == "job-uuid-1"
    assert payload["run_id"] == "run-uuid-42"
    assert payload["label"] == "Test Batch"
    assert payload["client_version"] == "0.1.0-rc.19"
    assert "windows_user" in payload
    assert "machine_name" in payload
    assert "client_timestamp" in payload
    assert "outputs" in payload
    assert "checks" in payload
    assert "time_series" in payload


def test_section_factor_uses_blue_book_not_140():
    """UB_SECTIONS keys are lowercase. Both spellings and underscores resolve to the same real factor."""
    assert compute_section_factor("UB 457x191x82", "3-sided") == 138.1
    assert compute_section_factor("UB_457x191x82", "3-sided") == 138.1
    assert compute_section_factor("UB_406x140x39", "3-sided") == 239.8
    assert compute_section_factor("457x191x82", "3-sided") == 138.1
    assert compute_section_factor("ub 457x191x82", "4-sided") == 159.4


def test_unknown_section_does_not_invent_section_factor_140():
    with pytest.raises(UploadCanvasError) as exc:
        compute_section_factor("NOT-A-SECTION", "3-sided")
    assert "140" in str(exc.value)


def test_payload_fails_when_critical_temp_section_or_exposure_is_missing():
    base = {
        "id": 7,
        "uuid": "run-7",
        "side_a_critical_temp": 620.0,
        "side_a_sec": "UB 305x165x40",
        "exposure": "3-sided",
        "max_temperature": 800.0,
    }
    missing_temp = {k: v for k, v in base.items() if k != "side_a_critical_temp"}
    with pytest.raises(UploadCanvasError) as exc:
        build_macs_run_payload(missing_temp, "job", version="0.1.0-rc.19")
    assert "550" in str(exc.value)

    missing_section = {k: v for k, v in base.items() if k != "side_a_sec"}
    with pytest.raises(UploadCanvasError) as exc:
        build_macs_run_payload(missing_section, "job", version="0.1.0-rc.19")
    assert "UB 457x191x82" in str(exc.value)

    missing_exposure = {k: v for k, v in base.items() if k != "exposure"}
    payload = build_macs_run_payload(missing_exposure, "job", version="0.1.0-rc.19")
    assert payload["exposure"] == "3-sided"
    assert payload["section_factor"] == compute_section_factor("UB 305x165x40", "3-sided")

    invalid_exposure = {**base, "exposure": "2-sided"}
    with pytest.raises(UploadCanvasError) as exc:
        build_macs_run_payload(invalid_exposure, "job", version="0.1.0-rc.19")
    assert "3-sided or 4-sided" in str(exc.value)


def test_client_version_comes_from_macs_app_version(monkeypatch):
    monkeypatch.setenv("MACS_APP_VERSION", "9.9.9-test")
    payload = build_macs_run_payload(
        {
            "id": 7,
            "uuid": "run-7",
            "side_b_critical_temp": 540.0,
            "side_b_sec": "UB 457x191x82",
            "exposure": "3-sided",
        },
        "job-uuid-1",
    )
    assert payload["schema"] == "fd-macs-reliability/2"
    assert payload["client_version"] == "9.9.9-test"
    assert payload["client_version"] != "0.1.0-rc.19"
    assert payload["section_factor"] == 138.1


def test_client_version_fails_when_unset(monkeypatch):
    monkeypatch.delenv("MACS_APP_VERSION", raising=False)
    with pytest.raises(UploadCanvasError) as exc:
        build_macs_run_payload(
            {
                "side_a_critical_temp": 500.0,
                "side_a_sec": "UB 457x191x82",
                "exposure": "3-sided",
            },
            "job",
        )
    assert "MACS_APP_VERSION" in str(exc.value)


def test_client_error_handling_401():
    client = UploadCanvasClient(
        backend_url="http://test-backend",
        upload_canvas_url="http://test-web",
        app_key="dummy-key",
    )
    with patch("urllib.request.urlopen") as mock_open:
        import urllib.error
        mock_open.side_effect = urllib.error.HTTPError(
            url="http://test-backend/imacs/handoffs",
            code=401,
            msg="Unauthorized",
            hdrs={},
            fp=None,
        )
        with pytest.raises(UploadCanvasError) as exc_info:
            client.create_handoff({"schema": "fd-macs-reliability/1"})
        assert exc_info.value.status_code == 401
        assert "Sign in to Upload Canvas" in str(exc_info.value)


def test_client_error_handling_503():
    client = UploadCanvasClient(
        backend_url="http://test-backend",
        upload_canvas_url="http://test-web",
        app_key="dummy-key",
    )
    with patch("urllib.request.urlopen") as mock_open:
        import urllib.error
        mock_open.side_effect = urllib.error.HTTPError(
            url="http://test-backend/imacs/handoffs",
            code=503,
            msg="Service Unavailable",
            hdrs={},
            fp=None,
        )
        with pytest.raises(UploadCanvasError) as exc_info:
            client.create_handoff({"schema": "fd-macs-reliability/1"})
        assert exc_info.value.status_code == 503
        assert "Service unavailable" in str(exc_info.value)


def test_sidecar_summary_endpoint():
    api = TestClient(app)
    with patch("macs_automation.upload_canvas.UploadCanvasClient.get_summary") as mock_summary:
        mock_summary.return_value = {
            "project_id": "p-123",
            "project_name": "Warehouse A",
            "last_sent_at": "2026-11-02T12:00:00Z",
            "outcome": {"timeEq": 45, "status": "pass"},
        }
        res = api.get("/api/imacs/jobs/batch-test-1/upload-canvas-summary")
        assert res.status_code == 200
        data = res.json()
        assert data["summary"]["project_name"] == "Warehouse A"


def test_sidecar_handoff_and_link_endpoints(monkeypatch):
    monkeypatch.setenv("MACS_APP_VERSION", "0.1.0-rc.19")
    api = TestClient(app)
    with patch("macs_automation.upload_canvas_router._get_latest_run_for_job") as mock_run, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.create_handoff") as mock_handoff, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.link_project") as mock_link, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.push_run") as mock_push, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.search_projects") as mock_search, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.unlink_project") as mock_unlink:

        mock_run.return_value = {
            "id": 10,
            "side_a_critical_temp": 520.0,
            "side_a_sec": "UB 457x191x82",
            "u_sec_size": "UB 457x191x82",
            "exposure": "3-sided",
        }
        mock_handoff.return_value = {
            "handoff_id": "h-abc",
            "url": "http://localhost:3000/?handoff=h-abc",
        }
        mock_link.return_value = {"status": "linked"}
        mock_push.return_value = {"status": "pushed"}
        mock_search.return_value = [{"id": "p-1", "name": "TimeEq Project 1"}]
        mock_unlink.return_value = {"unlinked": True}

        # 1. Handoff
        res_ho = api.post("/api/imacs/jobs/batch-1/upload-canvas-handoff")
        assert res_ho.status_code == 200
        assert res_ho.json()["handoff_id"] == "h-abc"

        # 2. Search projects
        res_srch = api.get("/api/imacs/upload-canvas-projects?q=TimeEq")
        assert res_srch.status_code == 200
        assert len(res_srch.json()["projects"]) == 1

        # 3. Link project
        res_link = api.post("/api/imacs/jobs/batch-1/upload-canvas-link", json={"project_id": "p-1"})
        assert res_link.status_code == 200
        assert res_link.json()["status"] == "linked"
        assert res_link.json()["url"] == "http://localhost:3000/structural-fire?project=p-1"

        # 4. Push run
        with patch("macs_automation.upload_canvas.UploadCanvasClient.get_summary") as mock_summary:
            mock_summary.return_value = {
                "project_id": "p-1",
                "project_name": "TimeEq Project 1",
                "last_sent_at": None,
                "outcome": None,
            }
            res_push = api.post("/api/imacs/jobs/batch-1/upload-canvas-push")
            assert res_push.status_code == 200
            assert res_push.json()["status"] == "pushed"
            assert res_push.json()["url"] == "http://localhost:3000/structural-fire?project=p-1"

        # 5. Unlink project
        res_unlink = api.delete("/api/imacs/jobs/batch-1/upload-canvas-link")
        assert res_unlink.status_code == 200
        assert res_unlink.json()["status"] == "unlinked"


def test_build_macs_batch_payload_not_found(mem_db):
    assert build_macs_batch_payload(mem_db, "nonexistent-batch") is None


def test_build_macs_batch_payload_success(mem_db):
    import base64
    batch_id = "test-batch-uuid-1"
    mem_db.insert_batch(batch_id=batch_id, mode="mc", total_expected=2, name="Test Batch 1")

    # Insert two runs
    ts_data_1 = [
        {"time_step": 0, "time_min": 0, "lofl_temp": 20.0, "mesh_temp": 20.0, "slabtop_temp": 20.0, "slabbot_temp": 20.0,
         "beam_hot_capacity": 50.0, "deflection": 0.0, "slab_yield": 40.0, "enhancement": 1.0,
         "slab_cap": 30.0, "total_plate_capacity": 80.0, "utilization_factor": 0.1},
        {"time_step": 1, "time_min": 30, "lofl_temp": 500.0, "mesh_temp": 450.0, "slabtop_temp": 300.0, "slabbot_temp": 400.0,
         "beam_hot_capacity": 30.0, "deflection": 15.0, "slab_yield": 25.0, "enhancement": 1.2,
         "slab_cap": 20.0, "total_plate_capacity": 50.0, "utilization_factor": 0.8},
    ]
    ts_data_2 = [
        {"time_step": 0, "time_min": 0, "lofl_temp": 20.0, "mesh_temp": 20.0, "slabtop_temp": 20.0, "slabbot_temp": 20.0,
         "beam_hot_capacity": 50.0, "deflection": 0.0, "slab_yield": 40.0, "enhancement": 1.0,
         "slab_cap": 30.0, "total_plate_capacity": 80.0, "utilization_factor": 0.1},
        {"time_step": 1, "time_min": 30, "lofl_temp": 550.0, "mesh_temp": 480.0, "slabtop_temp": 320.0, "slabbot_temp": 420.0,
         "beam_hot_capacity": 25.0, "deflection": 20.0, "slab_yield": 20.0, "enhancement": 1.1,
         "slab_cap": 18.0, "total_plate_capacity": 43.0, "utilization_factor": 0.9},
    ]

    mem_db.insert_run(
        params={
            "_batch_id": batch_id,
            "span1": 12.0, "span2": 9.0, "numbeam": 2,
            "uSecSize": "UB 457x191x82", "fy5": 355, "ush_con": 80,
            "qf": 400, "window_percent": 40,
            "SideASecSize": "UB 457x191x82", "fy1": 355,
        },
        outputs={
            "uf_max": 0.8,
            "factored_hot": 4.5,
            "side_a_critical_temp": 550.0,
            "time_series": ts_data_1,
        }
    )
    mem_db.insert_run(
        params={
            "_batch_id": batch_id,
            "span1": 12.0, "span2": 9.0, "numbeam": 2,
            "uSecSize": "UB 457x191x82", "fy5": 355, "ush_con": 80,
            "qf": 600, "window_percent": 60,
            "SideASecSize": "UB 457x191x82", "fy1": 355,
        },
        outputs={
            "uf_max": 0.9,
            "factored_hot": 4.5,
            "side_a_critical_temp": 540.0,
            "time_series": ts_data_2,
        }
    )

    payload = build_macs_batch_payload(mem_db, batch_id)
    assert payload is not None
    assert payload["batch_id"] == batch_id
    assert payload["name"] == "Test Batch 1"
    assert payload["run_count"] == 2
    assert payload["pass_count"] == 2
    assert payload["fail_count"] == 0
    assert payload["error_count"] == 0
    assert payload["reliability_percent"] == 100.0
    assert "setup" in payload
    assert "groups" in payload["setup"]
    assert "shear_check" in payload
    assert payload["shear_check"]["batch_id"] == batch_id
    assert payload["shear_check"]["checked"] == 2
    assert isinstance(payload["shear_check"]["sub_limit_runs"], list)
    # The seeded runs have a real section and critical temperature, and no
    # explicit exposure. The factor computes from real 3-sided Blue Book dimensions.
    assert payload["governing_section"] == "UB 457x191x82"
    assert payload["critical_temp"] == 540.0
    assert payload["section_factor"] == 138.1

    charts = payload["charts"]
    assert "scatter" in charts
    assert "totalCapacity" in charts
    assert "beamTemp" in charts
    assert "meshTemp" in charts

    png_magic = b"\x89PNG\r\n\x1a\n"
    for key in ("scatter", "totalCapacity", "beamTemp", "meshTemp"):
        chart_b64 = charts[key]
        assert isinstance(chart_b64, str)
        raw = base64.b64decode(chart_b64)
        assert raw.startswith(png_magic)


def test_client_request_timeout():
    client = UploadCanvasClient()
    with patch("urllib.request.urlopen") as mock_open:
        mock_open.return_value.__enter__.return_value.status = 200
        mock_open.return_value.__enter__.return_value.read.return_value = b'{"ok": true}'
        client._request("GET", "/test")
        assert mock_open.call_args[1].get("timeout") == 30


def test_endpoints_attach_macs_batch(mem_db, monkeypatch):
    monkeypatch.setenv("MACS_APP_VERSION", "0.1.0-rc.19")
    api = TestClient(app)
    with patch("macs_automation.upload_canvas_router._get_db", return_value=mem_db), \
         patch("macs_automation.upload_canvas_router._get_latest_run_for_job") as mock_run, \
         patch("macs_automation.upload_canvas_router.build_macs_batch_payload") as mock_batch, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.create_handoff") as mock_handoff, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.link_project") as mock_link, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.push_run") as mock_push, \
         patch("macs_automation.upload_canvas.UploadCanvasClient.get_summary") as mock_summary:

        mock_run.return_value = {
            "id": 10,
            "side_a_critical_temp": 520.0,
            "side_a_sec": "UB 457x191x82",
            "u_sec_size": "UB 457x191x82",
            "exposure": "3-sided",
        }
        mock_batch.return_value = {"batch_id": "b-1", "name": "Batch 1", "run_count": 100}
        mock_handoff.return_value = {"handoff_id": "h-1", "url": "http://localhost:3000/?handoff=h-1"}
        mock_summary.return_value = {"project_id": "p-1"}

        # Handoff
        res_ho = api.post("/api/imacs/jobs/b-1/upload-canvas-handoff")
        assert res_ho.status_code == 200
        sent_payload = mock_handoff.call_args[0][0]
        assert "macs_batch" in sent_payload
        assert sent_payload["macs_batch"]["batch_id"] == "b-1"

        # Link
        res_link = api.post("/api/imacs/jobs/b-1/upload-canvas-link", json={"project_id": "p-1"})
        assert res_link.status_code == 200
        sent_push = mock_push.call_args[0][1]
        assert "macs_batch" in sent_push
        assert sent_push["macs_batch"]["batch_id"] == "b-1"

        # Push
        res_push = api.post("/api/imacs/jobs/b-1/upload-canvas-push")
        assert res_push.status_code == 200
        sent_push_again = mock_push.call_args[0][1]
        assert "macs_batch" in sent_push_again



@pytest.mark.parametrize(
    "code,detail",
    [
        (401, "Missing or invalid IMACS_APP_KEY"),
        (403, "IMACS_APP_KEY is rejected (wrong key)"),
        (503, "Service unavailable (backend IMACS_APP_KEY unset or offline)."),
    ],
)
def test_summary_401_403_503_are_not_an_unlinked_job(code, detail):
    api = TestClient(app)
    with patch("macs_automation.upload_canvas.UploadCanvasClient.get_summary") as mock_summary:
        mock_summary.side_effect = UploadCanvasError(detail, code)
        res = api.get("/api/imacs/jobs/batch-test-unauth/upload-canvas-summary")
    assert res.status_code == code
    assert res.json().get("summary") is not None or "summary" not in res.json()
    assert detail in res.json()["detail"]


def test_run_in_a_batch_shares_that_batch_imacs_job_id(tmp_path):
    path = tmp_path / "share.db"
    db = ResultsDB(path, check_same_thread=False)
    batch_id = "batch-share-1"
    db.insert_batch(batch_id=batch_id, mode="single", total_expected=2)
    first = db.insert_run(
        {"_batch_id": batch_id, "span1": 9.0, "span2": 9.0, "numbeam": 2},
        {"comp_failure": 0, "time_series": []},
    )
    second = db.insert_run(
        {"_batch_id": batch_id, "span1": 9.0, "span2": 9.0, "numbeam": 2},
        {"comp_failure": 0, "time_series": []},
    )
    db.close()

    from macs_automation.upload_canvas_router import _get_db

    app.dependency_overrides[_get_db] = lambda: ResultsDB(path, check_same_thread=False)
    api = TestClient(app)
    try:
        with patch("macs_automation.upload_canvas.UploadCanvasClient.get_summary", return_value=None):
            by_first = api.get(f"/api/imacs/jobs/{first}/upload-canvas-summary")
            by_second = api.get(f"/api/imacs/jobs/{second}/upload-canvas-summary")
            by_batch = api.get(f"/api/imacs/jobs/{batch_id}/upload-canvas-summary")
    finally:
        app.dependency_overrides.pop(_get_db, None)

    assert by_first.status_code == 200
    assert by_second.status_code == 200
    assert by_batch.status_code == 200
    shared = by_batch.json()["imacs_job_id"]
    assert by_first.json()["imacs_job_id"] == shared
    assert by_second.json()["imacs_job_id"] == shared


def test_standalone_run_keeps_its_own_imacs_job_id(tmp_path):
    path = tmp_path / "solo.db"
    db = ResultsDB(path, check_same_thread=False)
    run_id = db.insert_run(
        {"span1": 9.0, "span2": 9.0, "numbeam": 2},
        {"comp_failure": 0, "time_series": []},
    )
    db.close()

    from macs_automation.upload_canvas_router import _get_db

    app.dependency_overrides[_get_db] = lambda: ResultsDB(path, check_same_thread=False)
    api = TestClient(app)
    try:
        with patch("macs_automation.upload_canvas.UploadCanvasClient.get_summary", return_value=None):
            by_run = api.get(f"/api/imacs/jobs/{run_id}/upload-canvas-summary")
            by_other = api.get("/api/imacs/jobs/other-batch/upload-canvas-summary")
    finally:
        app.dependency_overrides.pop(_get_db, None)

    assert by_run.json()["imacs_job_id"] != by_other.json()["imacs_job_id"]


def test_pre_49_sqlite_opens_and_first_call_creates_local_job_links(tmp_path):
    import sqlite3

    legacy = tmp_path / "pre49.db"
    conn = sqlite3.connect(legacy)
    conn.execute("CREATE TABLE runs (id INTEGER PRIMARY KEY, uuid TEXT, batch_id TEXT)")
    conn.execute("INSERT INTO runs (id, uuid, batch_id) VALUES (1, 'run-kept', NULL)")
    conn.commit()
    conn.close()

    db = ResultsDB(legacy)
    tables_after_open = {
        row[0]
        for row in db.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    assert "local_job_links" not in tables_after_open
    assert db.conn.execute("SELECT id, uuid FROM runs WHERE id = 1").fetchone() == (1, "run-kept")
    run_cols = {row[1] for row in db.conn.execute("PRAGMA table_info(runs)")}
    assert "imacs_job_id" not in run_cols

    job_id = get_or_create_imacs_job_id(db, "batch-legacy")
    assert len(job_id) == 36
    tables_after_call = {
        row[0]
        for row in db.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    assert "local_job_links" in tables_after_call
    assert db.conn.execute("SELECT id, uuid FROM runs WHERE id = 1").fetchone() == (1, "run-kept")
    db.close()


def test_payload_does_not_upload_the_database_file(tmp_path):
    import base64
    import json

    db_path = tmp_path / "results.db"
    db = ResultsDB(db_path)
    run_id = db.insert_run(
        {"span1": 9.0, "span2": 9.0, "numbeam": 2, "uSecSize": "UB 457x191x82"},
        {"comp_failure": 0, "side_a_critical_temp": 620.0, "time_series": []},
    )
    run = db.get_run(run_id)
    run["exposure"] = "3-sided"
    payload = build_macs_run_payload(run, "job-1", version="0.1.0-rc.19", db=db)
    blob = json.dumps(payload)
    raw = db_path.read_bytes()
    db.close()

    assert b"SQLite format 3" not in blob.encode("utf-8")
    assert base64.b64encode(raw).decode("ascii") not in blob
    assert "results.db" not in blob
    assert "database" not in payload
    assert "sqlite" not in payload


def _http_error(code: int, body: bytes | None = None):
    import io
    import urllib.error
    return urllib.error.HTTPError(
        url="http://127.0.0.1:8001/imacs/x",
        code=code,
        msg="error",
        hdrs={},
        fp=None if body is None else io.BytesIO(body),
    )


def test_client_error_handling_403():
    client = UploadCanvasClient(
        backend_url="http://test-backend",
        upload_canvas_url="http://test-web",
        app_key="dummy-key",
    )
    with patch("urllib.request.urlopen", side_effect=_http_error(403)):
        with pytest.raises(UploadCanvasError) as exc_info:
            client.create_handoff({"schema": "fd-macs-reliability/2"})
    assert exc_info.value.status_code == 403
    assert "Not authorised" in str(exc_info.value)


def test_summary_404_stays_unlinked():
    client = UploadCanvasClient(
        backend_url="http://test-backend",
        upload_canvas_url="http://test-web",
        app_key="dummy-key",
    )
    with patch("urllib.request.urlopen", side_effect=_http_error(404)):
        assert client.get_summary("job-missing") is None


def test_link_404_is_not_success_and_does_not_open_browser(monkeypatch):
    monkeypatch.setenv("MACS_APP_VERSION", "0.1.0-rc.20")
    api = TestClient(app)
    with patch(
        "macs_automation.upload_canvas_router._get_latest_run_for_job",
        return_value={
            "id": 10,
            "side_a_critical_temp": 520.0,
            "side_a_sec": "UB 457x191x82",
            "exposure": "3-sided",
        },
    ), patch("macs_automation.upload_canvas_router._safe_open_browser") as mock_open, patch(
        "urllib.request.urlopen", side_effect=_http_error(404)
    ):
        res = api.post(
            "/api/imacs/jobs/batch-404/upload-canvas-link",
            json={"project_id": "missing-project"},
        )
    body = res.json()
    assert res.status_code == 404
    assert body.get("status") != "linked"
    # A 422 here is local payload validation (missing exposure or
    # MACS_APP_VERSION) and means the backend was never asked. The fixture
    # above is a real section, exposure, and version, so this 404 is the
    # remote "project missing" response.
    assert "not found" in body.get("detail", "").lower()
    assert "exposure" not in body.get("detail", "").lower()
    mock_open.assert_not_called()


def test_link_incomplete_run_is_422_and_does_not_call_the_backend(monkeypatch):
    """Invalid exposure is a local validation error, not a missing project.

    Local validation errors must return 422, must not be reported
    as a successful link, and must not open a browser or hit the network.
    """
    monkeypatch.setenv("MACS_APP_VERSION", "0.1.0-rc.20")
    api = TestClient(app)
    with patch(
        "macs_automation.upload_canvas_router._get_latest_run_for_job",
        return_value={
            "id": 10,
            "side_a_critical_temp": 520.0,
            "side_a_sec": "UB 457x191x82",
            "exposure": "2-sided",
        },
    ), patch("macs_automation.upload_canvas_router._safe_open_browser") as mock_open, patch(
        "urllib.request.urlopen"
    ) as mock_http:
        res = api.post(
            "/api/imacs/jobs/batch-404/upload-canvas-link",
            json={"project_id": "missing-project"},
        )
    assert res.status_code == 422
    assert "exposure" in res.json().get("detail", "").lower()
    assert res.json().get("status") != "linked"
    mock_open.assert_not_called()
    mock_http.assert_not_called()


def test_push_404_is_not_success_and_does_not_open_browser(monkeypatch):
    monkeypatch.setenv("MACS_APP_VERSION", "0.1.0-rc.20")
    class _Ok:
        status = 200

        def read(self):
            return (
                b'{"project_id":"p-1","project_name":"Site Plan Time Eq",'
                b'"last_sent_at":null,"outcome":null}'
            )

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def urlopen(req, timeout=30):
        if getattr(req, "method", "GET") == "GET":
            return _Ok()
        raise _http_error(404)

    api = TestClient(app)
    with patch(
        "macs_automation.upload_canvas_router._get_latest_run_for_job",
        return_value={
            "id": 10,
            "side_a_critical_temp": 520.0,
            "side_a_sec": "UB 457x191x82",
            "exposure": "3-sided",
        },
    ), patch("macs_automation.upload_canvas_router._safe_open_browser") as mock_open, patch(
        "urllib.request.urlopen", side_effect=urlopen
    ):
        res = api.post("/api/imacs/jobs/batch-404/upload-canvas-push")
    body = res.json()
    assert res.status_code == 404
    assert body.get("status") != "pushed"
    assert "not found" in body.get("detail", "").lower()
    assert "exposure" not in body.get("detail", "").lower()
    mock_open.assert_not_called()


def _clear_upload_canvas_env(monkeypatch):
    for name in (
        "MACS_PACKAGED",
        "IMACS_APP_KEY",
        "IMACS_BACKEND_BASE_URL",
        "UPLOAD_CANVAS_BASE_URL",
    ):
        monkeypatch.delenv(name, raising=False)


def test_get_client_defaults_dev_key_for_localhost(tmp_path, monkeypatch):
    """Local dev with nothing configured still talks to localhost with the dev key."""
    _clear_upload_canvas_env(monkeypatch)
    from macs_automation.upload_canvas_router import _get_client
    db = ResultsDB(tmp_path / "fresh.db")
    client = _get_client(db)
    assert client.backend_url == "http://127.0.0.1:8001"
    assert client.upload_canvas_url == "http://localhost:3000"
    assert client.app_key == "dev-imacs-local-key"
    db.close()


def test_localhost_fallback_does_not_override_a_set_key(tmp_path, monkeypatch):
    """A key in the environment or in settings wins over the localhost dev key."""
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("IMACS_APP_KEY", "env-key-from-test")
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "env-key.db")
    client = _get_client(db)
    assert client.app_key == "env-key-from-test"
    assert client.app_key != "dev-imacs-local-key"

    db.set_setting("imacs_app_key", "settings-key-from-test")
    monkeypatch.setenv("IMACS_APP_KEY", "env-key-from-test")
    client = _get_client(db)
    assert client.app_key == "settings-key-from-test"
    db.close()


def test_configured_env_urls_are_used(tmp_path, monkeypatch):
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("IMACS_BACKEND_BASE_URL", "https://api.example.test")
    monkeypatch.setenv("UPLOAD_CANVAS_BASE_URL", "https://canvas.example.test/")
    monkeypatch.setenv("IMACS_APP_KEY", "env-key-from-test")
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "env-urls.db")
    client = _get_client(db)
    assert client.backend_url == "https://api.example.test"
    assert client.upload_canvas_url == "https://canvas.example.test"
    assert client.app_key == "env-key-from-test"
    db.close()


_PROD_BACKEND = "https://backendfornextapp-production.up.railway.app"
_PROD_WEB = "https://upload-canvas.vercel.app"


def _string_literals(code):
    found = []
    for const in code.co_consts:
        if isinstance(const, str):
            found.append(const)
        elif hasattr(const, "co_consts"):
            found.extend(_string_literals(const))
    return found


def test_production_urls_are_compile_time_string_literals():
    """PyInstaller freezes this module. The production hosts have to be
    literals in that bytecode, not an os.environ lookup that is empty on a
    fresh install and falls back to loopback.
    """
    from pathlib import Path
    import macs_automation.upload_canvas_router as router_mod

    source_path = Path(router_mod.__file__)
    if source_path.suffix != ".py":
        source_path = source_path.with_suffix(".py")
    code = compile(source_path.read_text(encoding="utf-8"), str(source_path), "exec")
    literals = _string_literals(code)
    assert _PROD_BACKEND in literals
    assert _PROD_WEB in literals


def test_packaged_fresh_install_defaults_to_production(tmp_path, monkeypatch):
    """A shipped install with no settings and no env talks to production.

    The app key is not invented. It stays empty until settings or
    IMACS_APP_KEY provides one.
    """
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    from macs_automation.upload_canvas_router import _get_client, get_config

    db = ResultsDB(tmp_path / "packaged.db")
    client = _get_client(db)
    assert client.backend_url == _PROD_BACKEND
    assert client.upload_canvas_url == _PROD_WEB
    assert client.app_key == ""
    assert client.app_key != "dev-imacs-local-key"

    config = get_config(db)
    assert config["backend_base_url"] == _PROD_BACKEND
    assert config["upload_canvas_base_url"] == _PROD_WEB
    assert config["has_app_key"] is False
    db.close()


def test_frozen_sidecar_defaults_to_production_without_env(tmp_path, monkeypatch):
    """The PyInstaller exe sets sys.frozen even if Tauri forgot MACS_PACKAGED."""
    import sys

    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "frozen.db")
    client = _get_client(db)
    assert client.backend_url == _PROD_BACKEND
    assert client.upload_canvas_url == _PROD_WEB
    assert client.app_key == ""
    db.close()


def test_packaged_uses_configured_key_with_production_urls(tmp_path, monkeypatch):
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    monkeypatch.setenv("IMACS_APP_KEY", "env-key-from-test")
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "packaged-key.db")
    client = _get_client(db)
    assert client.backend_url == _PROD_BACKEND
    assert client.upload_canvas_url == _PROD_WEB
    assert client.app_key == "env-key-from-test"
    db.close()


def test_packaged_local_settings_override_production_defaults(tmp_path, monkeypatch):
    """A developer-configured local pair still wins on a packaged build."""
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "packaged-local.db")
    db.set_setting("backend_base_url", "http://127.0.0.1:8001")
    db.set_setting("upload_canvas_base_url", "http://localhost:3000")
    db.set_setting("imacs_app_key", "settings-key-from-test")
    client = _get_client(db)
    assert client.backend_url == "http://127.0.0.1:8001"
    assert client.upload_canvas_url == "http://localhost:3000"
    assert client.app_key == "settings-key-from-test"
    db.close()


def test_packaged_localhost_env_override_uses_dev_key(tmp_path, monkeypatch):
    """Pointing a packaged build at loopback keeps the local dev key path."""
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    monkeypatch.setenv("IMACS_BACKEND_BASE_URL", "http://127.0.0.1:8001")
    monkeypatch.setenv("UPLOAD_CANVAS_BASE_URL", "http://localhost:3000")
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "packaged-loopback.db")
    client = _get_client(db)
    assert client.backend_url == "http://127.0.0.1:8001"
    assert client.upload_canvas_url == "http://localhost:3000"
    assert client.app_key == "dev-imacs-local-key"
    db.close()


def test_settings_urls_and_key_win_over_env(tmp_path, monkeypatch):
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("IMACS_BACKEND_BASE_URL", "https://env.example.test")
    monkeypatch.setenv("UPLOAD_CANVAS_BASE_URL", "https://env-canvas.example.test")
    monkeypatch.setenv("IMACS_APP_KEY", "env-key-from-test")
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "settings-win.db")
    db.set_setting("backend_base_url", "https://settings.example.test")
    db.set_setting("upload_canvas_base_url", "https://settings-canvas.example.test/")
    db.set_setting("imacs_app_key", "settings-key-from-test")
    client = _get_client(db)
    assert client.backend_url == "https://settings.example.test"
    assert client.upload_canvas_url == "https://settings-canvas.example.test"
    assert client.app_key == "settings-key-from-test"
    db.close()


def test_packaged_app_uses_env_urls_and_key(tmp_path, monkeypatch):
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    monkeypatch.setenv("IMACS_BACKEND_BASE_URL", "http://127.0.0.1:8001")
    monkeypatch.setenv("UPLOAD_CANVAS_BASE_URL", "http://localhost:3000")
    monkeypatch.setenv("IMACS_APP_KEY", "env-key-from-test")
    from macs_automation.upload_canvas_router import _get_client

    db = ResultsDB(tmp_path / "packaged-env.db")
    client = _get_client(db)
    assert client.backend_url == "http://127.0.0.1:8001"
    assert client.upload_canvas_url == "http://localhost:3000"
    assert client.app_key == "env-key-from-test"
    db.close()


def _use_db(path):
    from macs_automation.upload_canvas_router import _get_db

    def open_db():
        return ResultsDB(path, check_same_thread=False)

    app.dependency_overrides[_get_db] = open_db
    return _get_db


def test_client_preserves_not_configured_503_detail():
    """The Upload Canvas backend says 'i-macs access is not configured.'

    That sentence has to reach the desktop UI. Replacing it with a generic
    503 hides the reason the project list is empty.
    """
    client = UploadCanvasClient(
        backend_url="http://test-backend",
        upload_canvas_url="http://test-web",
        app_key="dummy-key",
    )
    body = b'{"detail":"i-macs access is not configured."}'
    with patch("urllib.request.urlopen", side_effect=_http_error(503, body)):
        with pytest.raises(UploadCanvasError) as exc_info:
            client.search_projects("TimeEq")
    assert exc_info.value.status_code == 503
    assert "i-macs access is not configured." in str(exc_info.value)


def test_search_404_is_not_an_empty_project_list():
    api = TestClient(app)
    with patch("urllib.request.urlopen", side_effect=_http_error(404)):
        res = api.get("/api/imacs/upload-canvas-projects?q=TimeEq")
    assert res.status_code == 404
    assert "projects" not in res.json()
    assert "not found" in res.json().get("detail", "").lower()


def test_search_network_error_is_not_an_empty_project_list():
    api = TestClient(app)
    with patch("urllib.request.urlopen", side_effect=OSError("connection refused")):
        res = api.get("/api/imacs/upload-canvas-projects?q=TimeEq")
    assert res.status_code == 502
    assert "projects" not in res.json()
    detail = res.json().get("detail", "").lower()
    assert "network" in detail or "connection" in detail


def test_search_missing_key_is_not_an_empty_project_list(tmp_path, monkeypatch):
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    path = tmp_path / "nokey.db"
    ResultsDB(path).close()
    token = _use_db(path)
    api = TestClient(app)
    try:
        with patch("urllib.request.urlopen") as mock_open:
            res = api.get("/api/imacs/upload-canvas-projects?q=TimeEq")
    finally:
        app.dependency_overrides.pop(token, None)
    assert res.status_code == 401
    assert "projects" not in res.json()
    assert "sign in to upload canvas" in res.json().get("detail", "").lower()
    mock_open.assert_not_called()


def test_handoff_missing_key_fails_before_chart_payload(tmp_path, monkeypatch):
    """Create must not draw charts and then time out when nobody is signed in."""
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    monkeypatch.setenv("MACS_APP_VERSION", "0.1.0-rc.20")
    path = tmp_path / "nokey-handoff.db"
    ResultsDB(path).close()
    token = _use_db(path)
    api = TestClient(app)
    try:
        with patch(
            "macs_automation.upload_canvas_router._resolve_job_payload"
        ) as mock_payload, patch(
            "macs_automation.report._render_house_charts"
        ) as mock_charts, patch(
            "urllib.request.urlopen"
        ) as mock_open:
            res = api.post("/api/imacs/jobs/batch-1/upload-canvas-handoff")
    finally:
        app.dependency_overrides.pop(token, None)
    assert res.status_code == 401
    assert "sign in to upload canvas" in res.json().get("detail", "").lower()
    mock_payload.assert_not_called()
    mock_charts.assert_not_called()
    mock_open.assert_not_called()


def test_get_config_counts_env_key_without_returning_it(tmp_path, monkeypatch):
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    monkeypatch.setenv("IMACS_APP_KEY", "env-key-from-test")
    from macs_automation.upload_canvas_router import get_config

    db = ResultsDB(tmp_path / "env-visible.db")
    config = get_config(db)
    assert config["has_app_key"] is True
    assert "env-key-from-test" not in str(config)
    assert "imacs_app_key" not in config


def test_put_config_ignores_a_pasted_app_key(tmp_path, monkeypatch, capsys):
    """The desktop no longer stores a pasted key. URL overrides still save."""
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("MACS_PACKAGED", "1")
    path = tmp_path / "cfg.db"
    ResultsDB(path).close()
    token = _use_db(path)
    api = TestClient(app)
    try:
        saved = api.put(
            "/api/imacs/config",
            json={
                "imacs_app_key": "settings-key-from-test",
                "backend_base_url": "https://backendfornextapp-production.up.railway.app",
                "upload_canvas_base_url": "https://upload-canvas.vercel.app",
            },
        )
        assert saved.status_code == 200
        shown = api.get("/api/imacs/config")
        assert shown.status_code == 200
        body = shown.json()
        assert body["has_app_key"] is False
        assert body["signed_in"] is False
        assert body["backend_base_url"] == "https://backendfornextapp-production.up.railway.app"
        assert body["upload_canvas_base_url"] == "https://upload-canvas.vercel.app"
        assert "settings-key-from-test" not in shown.text
        kept = ResultsDB(path)
        assert kept.get_setting("imacs_app_key") is None
        kept.close()
    finally:
        app.dependency_overrides.pop(token, None)
    captured = capsys.readouterr()
    assert "settings-key-from-test" not in captured.out
    assert "settings-key-from-test" not in captured.err


def _seed_five_runs_batch(db, batch_id: str = "sample-sel-batch"):
    db.insert_batch(batch_id=batch_id, mode="mc", total_expected=5, name="Sample Sel Batch")
    ufs = [0.45, 0.92, 1.05, 0.98, 0.70]
    for idx, uf in enumerate(ufs):
        db.insert_run(
            params={
                "_batch_id": batch_id,
                "span1": 12.0, "span2": 9.0, "numbeam": 2,
                "uSecSize": "UB 457x191x82", "fy5": 355, "ush_con": 80,
                "qf": 400 + idx * 50, "window_percent": 40 + idx * 5,
                "SideASecSize": "UB 457x191x82", "fy1": 355,
            },
            outputs={
                "uf_max": uf,
                "factored_hot": 4.5,
                "side_a_critical_temp": 550.0,
                "time_series": [
                    {"time_step": 0, "time_min": 0, "lofl_temp": 20.0, "mesh_temp": 20.0,
                     "slabtop_temp": 20.0, "slabbot_temp": 20.0, "beam_hot_capacity": 50.0,
                     "deflection": 0.0, "slab_yield": 40.0, "enhancement": 1.0,
                     "slab_cap": 30.0, "total_plate_capacity": 80.0, "utilization_factor": uf},
                ],
            },
        )
    return db.get_batch_runs(batch_id)


def test_pick_sample_runs_defaults_closest_to_1_and_random(mem_db):
    from macs_automation.upload_canvas import _pick_sample_runs

    runs = _seed_five_runs_batch(mem_db)
    picked = _pick_sample_runs(mem_db, runs, seed_key="sample-sel-batch")
    assert len(picked) == 2
    # Run 4 has uf_max=0.98, which is closest to 1.0 while still < 1.0.
    assert picked[0]["run_number"] == 4
    assert picked[0]["uf_max"] == 0.98
    assert picked[1]["run_number"] != 4


def test_pick_sample_runs_both_closest_to_1(mem_db):
    from macs_automation.upload_canvas import _pick_sample_runs

    runs = _seed_five_runs_batch(mem_db)
    picked = _pick_sample_runs(
        mem_db,
        runs,
        seed_key="sample-sel-batch",
        specs=[{"mode": "closest_to_1"}, {"mode": "closest_to_1"}],
    )
    assert [sr["run_number"] for sr in picked] == [4, 2]
    assert [sr["uf_max"] for sr in picked] == [0.98, 0.92]


def test_pick_sample_runs_specific_run_numbers_preserve_order(mem_db):
    from macs_automation.upload_canvas import _pick_sample_runs

    runs = _seed_five_runs_batch(mem_db)
    picked = _pick_sample_runs(
        mem_db,
        runs,
        seed_key="sample-sel-batch",
        specs=[
            {"mode": "run_number", "run_number": 5},
            {"mode": "run_number", "run_number": 1},
        ],
    )
    assert [sr["run_number"] for sr in picked] == [5, 1]


def test_pick_sample_runs_invalid_run_number_raises_422(mem_db):
    from macs_automation.upload_canvas import _pick_sample_runs

    runs = _seed_five_runs_batch(mem_db)
    for bad_spec in (
        [{"mode": "run_number", "run_number": 0}, {"mode": "random"}],
        [{"mode": "closest_to_1"}, {"mode": "run_number", "run_number": 6}],
        [{"mode": "run_number"}, {"mode": "random"}],
    ):
        with pytest.raises(UploadCanvasError) as exc_info:
            _pick_sample_runs(mem_db, runs, specs=bad_spec)
        assert exc_info.value.status_code == 422


def test_pick_sample_runs_closest_to_1_fallback_when_none_below_1(mem_db):
    from macs_automation.upload_canvas import _pick_sample_runs

    batch_id = "all-fail-batch"
    mem_db.insert_batch(batch_id=batch_id, mode="mc", total_expected=3, name="All Fail")
    for uf in [1.25, 1.01, 1.50]:
        mem_db.insert_run(
            params={"_batch_id": batch_id, "uSecSize": "UB 457x191x82"},
            outputs={"uf_max": uf, "side_a_critical_temp": 550.0},
        )
    runs = mem_db.get_batch_runs(batch_id)
    picked = _pick_sample_runs(
        mem_db,
        runs,
        specs=[{"mode": "closest_to_1"}, {"mode": "closest_to_1"}],
    )
    assert [sr["run_number"] for sr in picked] == [2, 1]


def test_handoff_link_push_accept_sample_runs_spec(tmp_path, monkeypatch):
    import json
    _clear_upload_canvas_env(monkeypatch)
    monkeypatch.setenv("IMACS_APP_KEY", "test-key")
    monkeypatch.setenv("MACS_APP_VERSION", "1.0.0-test")
    path = tmp_path / "sel.db"
    db = ResultsDB(path)
    _seed_five_runs_batch(db, batch_id="batch-sel")
    db.close()

    token = _use_db(path)
    api = TestClient(app)
    sent_payloads = []

    class FakeResp:
        def __init__(self, data, status=200):
            self._data = data
            self.status = status

        def read(self):
            return json.dumps(self._data).encode("utf-8")

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_urlopen(req, timeout=30):
        url = req.full_url
        if req.data:
            sent_payloads.append((url, json.loads(req.data.decode("utf-8"))))
        if url.endswith("/imacs/handoffs"):
            return FakeResp({"handoff_id": "h-sel"})
        if "/summary" in url:
            return FakeResp({"project_id": "p-sel", "project_name": "Proj Sel"})
        if url.endswith("/link"):
            return FakeResp({"status": "linked"})
        if url.endswith("/macs-runs"):
            return FakeResp({"status": "ok"})
        return FakeResp({})

    try:
        with patch("macs_automation.report._render_house_charts"), patch(
            "urllib.request.urlopen", side_effect=fake_urlopen
        ):
            res_h = api.post(
                "/api/imacs/jobs/batch-sel/upload-canvas-handoff",
                json={"sample_runs": [{"mode": "closest_to_1"}, {"mode": "run_number", "run_number": 1}]},
            )
            assert res_h.status_code == 200, res_h.text
            assert [sr["run_number"] for sr in res_h.json()["sample_runs"]] == [4, 1]

            res_l = api.post(
                "/api/imacs/jobs/batch-sel/upload-canvas-link",
                json={
                    "project_id": "p-sel",
                    "sample_runs": [{"mode": "run_number", "run_number": 3}, {"mode": "closest_to_1"}],
                },
            )
            assert res_l.status_code == 200
            assert [sr["run_number"] for sr in res_l.json()["sample_runs"]] == [3, 4]

            res_p = api.post(
                "/api/imacs/jobs/batch-sel/upload-canvas-push",
                json={"sample_runs": [{"mode": "closest_to_1"}, {"mode": "closest_to_1"}]},
            )
            assert res_p.status_code == 200
            assert [sr["run_number"] for sr in res_p.json()["sample_runs"]] == [4, 2]
    finally:
        app.dependency_overrides.pop(token, None)

    macs_run_payloads = [body for url, body in sent_payloads if url.endswith("/macs-runs")]
    assert len(macs_run_payloads) == 2
    assert [sr["run_number"] for sr in macs_run_payloads[0]["macs_batch"]["sample_runs"]] == [3, 4]
    assert [sr["run_number"] for sr in macs_run_payloads[1]["macs_batch"]["sample_runs"]] == [4, 2]
