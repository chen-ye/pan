import http.client
import json
import struct
import subprocess
import sys
import threading
import time
from collections.abc import Generator
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import thumbnail.server as thumb_srv


@pytest.fixture
def mock_data_dir(tmp_path: Path) -> Path:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    video_dir = data_dir / "Backyard" / "2025" / "08" / "11"
    video_dir.mkdir(parents=True)
    video_file = video_dir / "test.mp4"
    video_file.write_bytes(b"dummy mp4 content")
    return data_dir


@pytest.fixture
def running_server(mock_data_dir: Path) -> Generator[str, None, None]:
    orig_dir = thumb_srv.DATA_DIR
    orig_port = thumb_srv.PORT
    thumb_srv.DATA_DIR = mock_data_dir.resolve()
    thumb_srv.PORT = 0  # Ephemeral port
    thumb_srv.reset_activity_state()

    httpd = thumb_srv.ThreadingHTTPServer(("127.0.0.1", 0), thumb_srv.ThumbnailHandler)
    port = httpd.server_address[1]

    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    yield f"127.0.0.1:{port}"

    httpd.shutdown()
    httpd.server_close()
    thumb_srv.reset_activity_state()
    thumb_srv.DATA_DIR = orig_dir
    thumb_srv.PORT = orig_port


def test_health_check(running_server: str) -> None:
    conn = http.client.HTTPConnection(running_server)
    conn.request("GET", "/health")
    resp = conn.getresponse()
    assert resp.status == 200
    payload = json.loads(resp.read().decode("utf-8"))
    assert payload == {
        "status": "ok",
        "active_decodes": 0,
        "active_summaries": 0,
        "idle_seconds": None,
    }
    conn.close()


def test_health_tracks_user_activity_and_ignores_seed_requests(
    running_server: str,
) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10FRAME"
    mock_proc = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", return_value=mock_proc):
        conn = http.client.HTTPConnection(running_server)
        conn.request(
            "GET",
            "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=frame&size=320",
            headers={"X-Pan-Purpose": "seed"},
        )
        seed_resp = conn.getresponse()
        assert seed_resp.status == 200
        seed_resp.read()

        conn.request("GET", "/health")
        health_after_seed = json.loads(conn.getresponse().read().decode("utf-8"))
        assert health_after_seed["active_decodes"] == 0
        assert health_after_seed["idle_seconds"] is None

        conn.request(
            "GET",
            "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=frame&size=320",
        )
        user_resp = conn.getresponse()
        assert user_resp.status == 200
        user_resp.read()

        conn.request("GET", "/health")
        health_after_user = json.loads(conn.getresponse().read().decode("utf-8"))
        assert health_after_user["active_decodes"] == 0
        assert isinstance(health_after_user["idle_seconds"], float)
        assert health_after_user["idle_seconds"] >= 0.0
        conn.close()


def test_health_reports_active_summaries_while_in_flight(
    running_server: str,
) -> None:
    started_evt = threading.Event()
    release_evt = threading.Event()
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10BUSY"

    def blocking_run(cmd: list[str], **_kwargs: object) -> MagicMock:
        if cmd and "ffprobe" in str(cmd[0]):
            return MagicMock(returncode=0, stdout=b"120.0\n", stderr=b"")
        started_evt.set()
        release_evt.wait(timeout=5)
        return MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    worker_errors: list[Exception] = []
    worker_status: list[int] = []

    def fire_chrono() -> None:
        try:
            conn = http.client.HTTPConnection(running_server)
            conn.request(
                "GET",
                "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320",
            )
            resp = conn.getresponse()
            resp.read()
            worker_status.append(resp.status)
            conn.close()
        except Exception as exc:  # noqa: BLE001
            worker_errors.append(exc)

    with patch.object(thumb_srv, "_run_subprocess", side_effect=blocking_run):
        thread = threading.Thread(target=fire_chrono, daemon=True)
        thread.start()
        assert started_evt.wait(timeout=3)

        health_conn = http.client.HTTPConnection(running_server)
        health_conn.request("GET", "/health")
        in_flight = json.loads(health_conn.getresponse().read().decode("utf-8"))
        assert in_flight["active_summaries"] == 1
        assert isinstance(in_flight["idle_seconds"], float)

        release_evt.set()
        thread.join(timeout=3)
        assert not worker_errors
        assert worker_status == [200]

        health_conn.request("GET", "/health")
        after_done = json.loads(health_conn.getresponse().read().decode("utf-8"))
        assert after_done["active_summaries"] == 0
        health_conn.close()


def test_missing_path(running_server: str) -> None:
    conn = http.client.HTTPConnection(running_server)
    conn.request("GET", "/thumbnail")
    resp = conn.getresponse()
    assert resp.status == 400
    conn.close()


def test_path_traversal_denied(running_server: str) -> None:
    conn = http.client.HTTPConnection(running_server)
    conn.request("GET", "/thumbnail?path=../../etc/passwd")
    resp = conn.getresponse()
    assert resp.status in (400, 403, 404)
    conn.close()


def test_file_not_found(running_server: str) -> None:
    conn = http.client.HTTPConnection(running_server)
    conn.request("GET", "/thumbnail?path=Backyard/nonexistent.mp4")
    resp = conn.getresponse()
    assert resp.status == 404
    conn.close()


def test_successful_thumbnail_generation(running_server: str) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF"
    mock_proc = MagicMock()
    mock_proc.returncode = 0
    mock_proc.stdout = fake_jpeg

    with patch.object(thumb_srv, "_run_subprocess", return_value=mock_proc) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&time=12.5&bbox=0.1,0.2,0.3,0.4&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.getheader("Content-Type") == "image/jpeg"
        assert resp.getheader("Cache-Control") == "public, max-age=86400, immutable"
        body = resp.read()
        assert body == fake_jpeg

        # Verify command flags
        mock_run.assert_called_once()
        cmd = mock_run.call_args[0][0]
        assert cmd[1] == "-hwaccel"
        assert cmd[2] == "cuda"
        assert "-threads" in cmd
        assert cmd[cmd.index("-threads") + 1] == "1"
        assert "-nostdin" in cmd
        assert "-ss" in cmd
        assert "12.500" in cmd
        assert "-vf" in cmd
        assert "crop=" in cmd[cmd.index("-vf") + 1]
        assert "scale='min(320,iw)':-1" in cmd[cmd.index("-vf") + 1]
        conn.close()


def test_gpu_decode_failure_falls_back_to_cpu(running_server: str) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF"
    gpu_fail = MagicMock(returncode=1, stdout=b"", stderr=b"CUDA driver error: out of memory")
    cpu_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[gpu_fail, cpu_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&time=12.5&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 2
        conn.close()


def test_gpu_timeout_and_cpu_failure_returns_500(running_server: str) -> None:
    cpu_fail = MagicMock(returncode=1, stdout=b"", stderr=b"Invalid data")
    with patch.object(
        thumb_srv,
        "_run_subprocess",
        side_effect=[subprocess.TimeoutExpired(cmd="ffmpeg", timeout=5), cpu_fail],
    ) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&time=12.5&size=320")
        resp = conn.getresponse()
        assert resp.status == 500
        assert mock_run.call_count == 2
        conn.close()


def test_invalid_mode_returns_400(running_server: str) -> None:
    conn = http.client.HTTPConnection(running_server)
    conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=bogus")
    resp = conn.getresponse()
    assert resp.status == 400
    conn.close()


def test_chrono_mode_builds_11_input_tmedian_maskedmerge_pipeline(running_server: str) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10CHRONO"
    probe_ok = MagicMock(returncode=0, stdout=b"300.0\n", stderr=b"")
    ffmpeg_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 2

        ffmpeg_cmd = mock_run.call_args_list[1][0][0]
        assert ffmpeg_cmd.count("-i") == 11
        assert ffmpeg_cmd.count("-noaccurate_seek") == 11
        assert ffmpeg_cmd.count("nokey") == 11
        filter_complex = ffmpeg_cmd[ffmpeg_cmd.index("-filter_complex") + 1]
        assert "tmedian=radius=5" in filter_complex
        assert "blend=all_mode=grainextract" in filter_complex
        assert "drawbox=x=0:y=ih*0.93:w=iw*0.24:h=ih*0.07" in filter_complex
        assert "maskedmerge" in filter_complex
        assert "scale=320:180:flags=lanczos" in filter_complex
        conn.close()


def test_chrono_mode_short_video_falls_back_to_midpoint_frame(running_server: str) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10SHORT"
    probe_ok = MagicMock(returncode=0, stdout=b"4.0\n", stderr=b"")
    ffmpeg_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 2

        ffmpeg_cmd = mock_run.call_args_list[1][0][0]
        assert ffmpeg_cmd.count("-i") == 1
        assert "2.000" in ffmpeg_cmd
        assert "-filter_complex" not in ffmpeg_cmd
        conn.close()


def test_filmstrip_mode_builds_10x1_zero_padding_ribbon(running_server: str) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10STRIP"
    probe_ok = MagicMock(returncode=0, stdout=b"100.0\n", stderr=b"")
    ffmpeg_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=filmstrip")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 2

        ffmpeg_cmd = mock_run.call_args_list[1][0][0]
        assert ffmpeg_cmd.count("-i") == 10
        filter_complex = ffmpeg_cmd[ffmpeg_cmd.index("-filter_complex") + 1]
        assert "scale=128:72" in filter_complex
        assert "tile=10x1:padding=0:margin=0" in filter_complex
        conn.close()


def test_summary_aborts_when_client_socket_disconnected(running_server: str) -> None:
    with (
        patch.object(thumb_srv.ThumbnailHandler, "_is_client_disconnected", return_value=True),
        patch.object(thumb_srv, "_run_subprocess") as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono")
        try:
            conn.getresponse()
        except http.client.RemoteDisconnected:
            pass
        assert mock_run.call_count == 0
        conn.close()


def _make_box(tag: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), tag) + payload


def _build_synthetic_fmp4(fragment_count: int = 12) -> bytes:
    ftyp = _make_box(b"ftyp", b"iso4\x00\x00\x00\x01iso4hvc1")
    moov = _make_box(b"moov", _make_box(b"mvhd", b"\x00" * 96))
    stream = bytearray(ftyp + moov)

    for seq in range(1, fragment_count + 1):
        moof_offset = len(stream)
        mfhd = _make_box(b"mfhd", struct.pack(">II", 0, seq))
        # Placeholder base_data_offset patched once moof size is known
        tfhd_payload = struct.pack(">IIQ", 0x000001, 1, 0)
        tfhd = _make_box(b"tfhd", tfhd_payload)
        traf = _make_box(b"traf", tfhd)
        moof_len = 8 + len(mfhd) + len(traf)
        mdat_data_offset = moof_offset + moof_len + 8

        tfhd = _make_box(b"tfhd", struct.pack(">IIQ", 0x000001, 1, mdat_data_offset))
        traf = _make_box(b"traf", tfhd)
        moof = _make_box(b"moof", mfhd + traf)
        mdat = _make_box(b"mdat", bytes([seq % 251]) * 4096)
        stream.extend(moof)
        stream.extend(mdat)

    return bytes(stream)


def test_chrono_mode_fmp4_scans_full_clip_and_slices_winning_gops_without_ffprobe(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    fmp4_rel = "Backyard/2025/08/11/fragmented.mp4"
    fmp4_file = mock_data_dir / fmp4_rel
    fmp4_file.write_bytes(_build_synthetic_fmp4(24))

    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10FMP4CHRONO"
    pass2_streams: list[bytes] = []
    recorded_cmds: list[list[str]] = []

    def fake_ffmpeg_run(cmd: list[str], **_kwargs: object) -> MagicMock:
        recorded_cmds.append(cmd)
        filter_graph = cmd[cmd.index("-filter_complex") + 1] if "-filter_complex" in cmd else ""
        if "signalstats" in filter_graph:
            # Pass 1: score all 24 keyframes directly on the clip (peaks at frames 5 and 18)
            lines: list[str] = []
            for frame_idx in range(24):
                score = 9.5 if frame_idx == 5 else (4.2 if frame_idx == 18 else 0.25)
                lines.append(f"frame:{frame_idx} pts:{frame_idx} pts_time:{float(frame_idx):.3f}")
                lines.append(f"lavfi.signalstats.YAVG={score:.4f}")
            return MagicMock(returncode=0, stdout="\n".join(lines) + "\n", stderr="")

        if "-i" in cmd:
            in_path = Path(cmd[cmd.index("-i") + 1])
            if in_path.is_file():
                pass2_streams.append(in_path.read_bytes())
        return MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(thumb_srv, "_run_subprocess", side_effect=fake_ffmpeg_run) as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        # Pass 1 (full-clip GPU motion scan) + Pass 2 (11-GOP GPU composite); ffprobe bypassed!
        assert mock_run.call_count == 2

        pass1_cmd, pass2_cmd = recorded_cmds[0], recorded_cmds[1]
        assert pass1_cmd.count("-i") == 1
        assert Path(pass1_cmd[pass1_cmd.index("-i") + 1]) == fmp4_file.resolve()
        assert "-skip_frame" in pass1_cmd and "nokey" in pass1_cmd
        assert "-hwaccel" in pass1_cmd and "cuda" in pass1_cmd
        pass1_filter = pass1_cmd[pass1_cmd.index("-filter_complex") + 1]
        assert "scale_cuda=320:180" in pass1_filter
        assert "tmedian=radius=" in pass1_filter
        assert "signalstats" in pass1_filter

        assert pass2_cmd.count("-i") == 1
        assert "-hwaccel" in pass2_cmd and "cuda" in pass2_cmd
        pass2_filter = pass2_cmd[pass2_cmd.index("-filter_complex") + 1]
        assert "scale_cuda=" in pass2_filter
        assert "tmedian=radius=5" in pass2_filter
        assert "maskedmerge" in pass2_filter
        # Only the 2 active motion peaks should be maskedmerged, not all 11 frames
        assert pass2_filter.count("maskedmerge") == 2

        # Verify patched tfhd base_data_offset and monotonic mfhd sequence inside Pass-2 selected.mp4
        concat_stream = pass2_streams[0]
        assert concat_stream.count(b"moof") == 11
        ftyp_sz = struct.unpack_from(">I", concat_stream, 0)[0]
        moov_sz = struct.unpack_from(">I", concat_stream, ftyp_sz)[0]
        init_end = ftyp_sz + moov_sz
        moof_sz, moof_tag = struct.unpack_from(">I4s", concat_stream, init_end)
        assert moof_tag == b"moof"
        seq_one = struct.unpack_from(">I", concat_stream, init_end + 8 + 12)[0]
        assert seq_one == 1
        tfhd_idx = concat_stream.index(b"tfhd", init_end) - 4
        relocated_base = struct.unpack_from(">Q", concat_stream, tfhd_idx + 16)[0]
        assert relocated_base == init_end + moof_sz + 8
        conn.close()


def test_compute_scan_radius_scales_with_clip_size() -> None:
    assert thumb_srv._compute_scan_radius(8 * 1024 * 1024) == 2
    assert thumb_srv._compute_scan_radius(28 * 1024 * 1024) == 7
    assert thumb_srv._compute_scan_radius(60 * 1024 * 1024) == 15
    assert thumb_srv._compute_scan_radius(977 * 1024 * 1024) == 15


def test_extract_fmp4_fragments_by_index_and_sidecar_pinning(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    fmp4_rel = "Backyard/2025/08/11/pinned_fmp4.mp4"
    fmp4_file = mock_data_dir / fmp4_rel
    fmp4_file.write_bytes(_build_synthetic_fmp4(20))
    sidecar = mock_data_dir / f"{fmp4_rel}.json"
    sidecar.write_text(
        json.dumps(
            {
                "images": [
                    {
                        "frame_rate": 12.0,
                        "total_frames": 240,
                        "detections": [
                            {"category": "1", "conf": 0.95, "timestamp": 17.0, "bbox": [0.1, 0.2, 0.2, 0.2]},
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    with patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True):
        bundle = thumb_srv._extract_fmp4_fragments_by_index(fmp4_file, [2, 17], expected_total=20)
    assert bundle is not None
    assert len(bundle.fragments) == 2
    assert bundle.fragments[0].orig_moof_offset < bundle.fragments[1].orig_moof_offset

    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10PINFMP4"
    pass2_payloads: list[bytes] = []

    def fake_run(cmd: list[str], **_kwargs: object) -> MagicMock:
        fg = cmd[cmd.index("-filter_complex") + 1] if "-filter_complex" in cmd else ""
        if "signalstats" in fg:
            lines = "\n".join(
                f"frame:{idx} pts:{idx} pts_time:{float(idx):.3f}\nlavfi.signalstats.YAVG=0.2000"
                for idx in range(20)
            )
            return MagicMock(returncode=0, stdout=lines + "\n", stderr="")
        if "-i" in cmd:
            in_path = Path(cmd[cmd.index("-i") + 1])
            if in_path.is_file():
                pass2_payloads.append(in_path.read_bytes())
        return MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(thumb_srv, "_run_subprocess", side_effect=fake_run),
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        # Fragment 18 (1-based fill byte 18 inside synthetic mdat for 0-based index 17) must be included
        assert bytes([18]) * 64 in pass2_payloads[0]
        conn.close()


def test_select_chrono_frames_preserves_majority_background_and_orders_peaks() -> None:
    scores = [0.25] * 64
    scores[14] = 3.8   # smaller crisp animal
    scores[15] = 3.1   # adjacent sample from same burst (suppressed first if wider peaks exist)
    scores[42] = 18.4  # larger close-to-camera person
    pinned = [False] * 64
    pinned[55] = True  # known sidecar detection with subtle pixel delta

    selected, peak_positions = thumb_srv._select_chrono_frames(scores, pinned, target_count=11, max_peaks=5)
    assert len(selected) == 11
    assert selected == sorted(selected)
    assert 14 in selected
    assert 42 in selected
    assert 55 in selected
    assert 1 <= len(peak_positions) <= 5

    # Pinned/largest motion frame 42 should be composited before smaller frame 14
    peak_source_indices = [selected[pos] for pos in peak_positions]
    assert 42 in peak_source_indices and 14 in peak_source_indices

    # Blank clip with uniform scores produces 0 maskedmerge peaks
    blank_selected, blank_peaks = thumb_srv._select_chrono_frames([0.25] * 32, [False] * 32)
    assert len(blank_selected) == 11
    assert blank_peaks == []


def test_chrono_mode_fmp4_gpu_failure_falls_back_to_cpu(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    fmp4_rel = "Backyard/2025/08/11/gpu_fallback.mp4"
    (mock_data_dir / fmp4_rel).write_bytes(_build_synthetic_fmp4(20))
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10CPUFALLBACK"

    gpu_err = MagicMock(returncode=1, stdout="", stderr="CUDA initialization failed")
    pass1_cpu_out = "\n".join(
        f"frame:{idx} pts:{idx} pts_time:{float(idx):.3f}\nlavfi.signalstats.YAVG={5.0 if idx == 4 else 0.25}"
        for idx in range(20)
    )
    pass1_cpu_ok = MagicMock(returncode=0, stdout=pass1_cpu_out, stderr="")
    pass2_gpu_err = MagicMock(returncode=1, stdout=b"", stderr=b"CUDA error")
    pass2_cpu_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(
            thumb_srv,
            "_run_subprocess",
            side_effect=[gpu_err, pass1_cpu_ok, pass2_gpu_err, pass2_cpu_ok],
        ) as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 4
        final_cmd = mock_run.call_args_list[3][0][0]
        assert "-hwaccel" not in final_cmd
        conn.close()


def test_chrono_mode_pins_sidecar_detection_timestamps(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    sidecar = mock_data_dir / "Backyard" / "2025" / "08" / "11" / "test.mp4.json"
    sidecar.write_text(
        json.dumps(
            {
                "images": [
                    {
                        "frame_rate": 25.0,
                        "total_frames": 24000,
                        "detections": [
                            {"category": "1", "conf": 0.91, "timestamp": 412.5, "bbox": [0.2, 0.3, 0.1, 0.1]},
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10PINNED"
    probe_ok = MagicMock(returncode=0, stdout=b"960.0\n", stderr=b"")
    ffmpeg_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        ffmpeg_cmd = mock_run.call_args_list[1][0][0]
        assert "412.500" in ffmpeg_cmd
        conn.close()


def test_filmstrip_mode_fmp4_uses_single_concatenated_gpu_stream(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    fmp4_rel = "Backyard/2025/08/11/strip_frag.mp4"
    (mock_data_dir / fmp4_rel).write_bytes(_build_synthetic_fmp4(20))
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10FMP4STRIP"
    ffmpeg_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(thumb_srv, "FMP4_SLICE_WINDOW_BYTES", 16384, create=True),
        patch.object(thumb_srv, "_run_subprocess", return_value=ffmpeg_ok) as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=filmstrip")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 1
        cmd = mock_run.call_args[0][0]
        assert cmd.count("-i") == 1
        assert "-hwaccel" in cmd and "cuda" in cmd
        filter_complex = cmd[cmd.index("-filter_complex") + 1]
        assert "scale_cuda=128:72" in filter_complex
        assert "tile=10x1:padding=0:margin=0" in filter_complex
        conn.close()


def test_probe_duration_reads_shared_metadata_json_before_ffprobe(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    meta_path = mock_data_dir / "metadata.json"
    meta_path.write_text(
        json.dumps({"Backyard/2025/08/11/test.mp4": {"duration": 240.0}}),
        encoding="utf-8",
    )
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10META"
    ffmpeg_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", return_value=ffmpeg_ok) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        # metadata.json satisfied duration lookup so ffprobe was not spawned
        assert mock_run.call_count == 1
        conn.close()


def test_chrono_mode_fmp4_pass2_empty_falls_back_to_indexed_chrono(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    fmp4_rel = "Backyard/2025/08/11/corrupt_slice.mp4"
    (mock_data_dir / fmp4_rel).write_bytes(_build_synthetic_fmp4(20))
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10INDEXEDFALLBACK"

    pass1_out = "\n".join(
        f"frame:{idx} pts:{idx}\nlavfi.signalstats.YAVG=0.2500"
        for idx in range(20)
    )
    pass1_ok = MagicMock(returncode=0, stdout=pass1_out, stderr="")
    pass2_gpu_empty = MagicMock(returncode=0, stdout=b"", stderr=b"")
    pass2_cpu_empty = MagicMock(returncode=0, stdout=b"", stderr=b"")
    probe_ok = MagicMock(returncode=0, stdout=b"120.0\n", stderr=b"")
    indexed_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(
            thumb_srv,
            "_run_subprocess",
            side_effect=[pass1_ok, pass2_gpu_empty, pass2_cpu_empty, probe_ok, indexed_ok],
        ) as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 5
        indexed_cmd = mock_run.call_args_list[4][0][0]
        assert indexed_cmd.count("-i") == 11
        conn.close()


def test_chrono_mode_uses_15_frames_for_detail_and_11_for_sidebar(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    fmp4_rel = "Backyard/2025/08/11/detail_budget.mp4"
    (mock_data_dir / fmp4_rel).write_bytes(_build_synthetic_fmp4(30))
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10BUDGET"

    # 7 distinct separated peaks inside 30 frames
    peak_indices = {2, 6, 10, 14, 18, 22, 26}
    pass1_out = "\n".join(
        f"frame:{idx} pts:{idx}\nlavfi.signalstats.YAVG={12.0 if idx in peak_indices else 0.25}"
        for idx in range(30)
    )
    pass1_ok = MagicMock(returncode=0, stdout=pass1_out, stderr="")
    pass2_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(
            thumb_srv,
            "_run_subprocess",
            side_effect=[pass1_ok, pass2_ok, pass1_ok, pass2_ok],
        ) as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=chrono&size=1280")
        resp_detail = conn.getresponse()
        assert resp_detail.status == 200
        assert resp_detail.read() == fake_jpeg

        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=chrono&size=320")
        resp_sidebar = conn.getresponse()
        assert resp_sidebar.status == 200
        assert resp_sidebar.read() == fake_jpeg
        conn.close()

        assert mock_run.call_count == 4
        detail_cmd = mock_run.call_args_list[1][0][0]
        detail_fg = detail_cmd[detail_cmd.index("-filter_complex") + 1]
        assert "trim=end_frame=15" in detail_fg
        assert "tmedian=radius=7" in detail_fg

        sidebar_cmd = mock_run.call_args_list[3][0][0]
        sidebar_fg = sidebar_cmd[sidebar_cmd.index("-filter_complex") + 1]
        assert "trim=end_frame=11" in sidebar_fg
        assert "tmedian=radius=5" in sidebar_fg


def test_chrono_mode_short_clip_clamps_sample_count_and_tail_span(running_server: str) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10SHORTCLAMP"
    probe_ok = MagicMock(returncode=0, stdout=b"9.984\n", stderr=b"")
    ffmpeg_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=1280")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        conn.close()

        ffmpeg_cmd = mock_run.call_args_list[1][0][0]
        assert ffmpeg_cmd.count("-i") == 9
        filter_complex = ffmpeg_cmd[ffmpeg_cmd.index("-filter_complex") + 1]
        assert "tmedian=radius=4" in filter_complex

        seek_times = [
            float(ffmpeg_cmd[idx + 1])
            for idx, token in enumerate(ffmpeg_cmd)
            if token == "-ss"
        ]
        assert len(seek_times) == 9
        assert all(ts < 8.0 for ts in seek_times)


def test_chrono_mode_falls_back_to_frame_zero_when_midpoint_or_indexed_fails(
    running_server: str,
) -> None:
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10FRAMEZERO"
    probe_ok = MagicMock(returncode=0, stdout=b"1.024\n", stderr=b"")
    midpoint_empty = MagicMock(returncode=69, stdout=b"", stderr=b"Nothing was written into output file")
    frame_zero_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, midpoint_empty, frame_zero_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        conn.close()

        assert mock_run.call_count == 3
        fallback_cmd = mock_run.call_args_list[2][0][0]
        assert "-ss" not in fallback_cmd


def test_chrono_mode_unplayable_media_returns_422(running_server: str) -> None:
    probe_ok = MagicMock(returncode=0, stdout=b"1.024\n", stderr=b"")
    midpoint_fail = MagicMock(
        returncode=69,
        stdout=b"",
        stderr=b"Nothing was written into output file",
    )
    # Include --enable-cuda-llvm in banner to guard against matching bare "cuda" build flags
    frame_zero_corrupt = MagicMock(
        returncode=69,
        stdout=b"",
        stderr=(
            b"ffmpeg version 7.1.1 configuration: --enable-cuda-llvm\n"
            b"[hevc] Invalid NAL unit size (93290 > 44584). Error splitting the input into NAL units.\n"
            b"Could not open encoder before EOF\n"
        ),
    )

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, midpoint_fail, frame_zero_corrupt]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 422
        resp.read()
        conn.close()
        assert mock_run.call_count == 3


def test_chrono_mode_transient_io_error_returns_500(running_server: str) -> None:
    probe_ok = MagicMock(returncode=0, stdout=b"1.024\n", stderr=b"")
    midpoint_fail = MagicMock(returncode=1, stdout=b"", stderr=b"Input/output error")
    frame_zero_io_err = MagicMock(
        returncode=1,
        stdout=b"",
        stderr=b"Input/output error while decoding stream (Invalid NAL unit size)",
    )

    with patch.object(thumb_srv, "_run_subprocess", side_effect=[probe_ok, midpoint_fail, frame_zero_io_err]):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 500
        resp.read()
        conn.close()


def test_cancel_terminates_real_in_flight_subprocess_and_drains(
    running_server: str,
) -> None:
    rel_path = "Backyard/2025/08/11/test.mp4"
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10AFTERRELEASE"
    status_holder: list[int] = []
    errors: list[Exception] = []
    cpu_called = threading.Event()
    orig_run = thumb_srv._run_subprocess

    def sleep_on_gpu_only(
        cmd: list[str],
        *,
        rel_path: str,
        timeout: float,
    ) -> subprocess.CompletedProcess[bytes]:
        if "-hwaccel" in cmd:
            return orig_run(
                [sys.executable, "-c", "import time; time.sleep(30)"],
                rel_path=rel_path,
                timeout=timeout,
            )
        cpu_called.set()
        return subprocess.CompletedProcess(cmd, 0, fake_jpeg, b"")

    def fire_thumbnail() -> None:
        try:
            conn = http.client.HTTPConnection(running_server)
            conn.request("GET", f"/thumbnail?path={rel_path}&mode=frame&time=1.0&size=320")
            resp = conn.getresponse()
            resp.read()
            status_holder.append(resp.status)
            conn.close()
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    with patch.object(thumb_srv, "_run_subprocess", side_effect=sleep_on_gpu_only):
        worker = threading.Thread(target=fire_thumbnail, daemon=True)
        worker.start()

        wait_deadline = time.monotonic() + 3.0
        while time.monotonic() < wait_deadline:
            with thumb_srv.PATH_OPS_COND:
                if thumb_srv.ACTIVE_PATH_PROCS.get(rel_path):
                    break
            time.sleep(0.02)
        else:
            pytest.fail("Timed out waiting for active subprocess to register")

        start = time.monotonic()
        cancel_conn = http.client.HTTPConnection(running_server)
        cancel_body = json.dumps({"path": rel_path, "hold_seconds": 10.0, "drain_timeout": 2.0})
        cancel_conn.request(
            "POST",
            "/cancel",
            body=cancel_body,
            headers={"Content-Type": "application/json"},
        )
        cancel_resp = cancel_conn.getresponse()
        cancel_payload = json.loads(cancel_resp.read().decode("utf-8"))
        elapsed = time.monotonic() - start
        cancel_conn.close()

        assert cancel_resp.status == 200
        assert cancel_payload["cancelled"] >= 1
        assert cancel_payload["drained"] is True
        assert cancel_payload["remaining_ops"] == 0
        assert elapsed < 2.0

        worker.join(timeout=3.0)
        assert not errors
        assert status_holder == [503]
        assert not cpu_called.is_set()

    # Subsequent request during hold returns 503 immediately without spawning a subprocess
    with patch.object(thumb_srv, "_run_subprocess") as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={rel_path}&mode=frame&time=1.0&size=320")
        held_resp = conn.getresponse()
        held_resp.read()
        conn.close()
        assert held_resp.status == 503
        assert mock_run.call_count == 0

    # Release clears hold so subsequent requests succeed
    release_conn = http.client.HTTPConnection(running_server)
    release_conn.request(
        "POST",
        "/cancel/release",
        body=json.dumps({"path": rel_path}),
        headers={"Content-Type": "application/json"},
    )
    release_resp = release_conn.getresponse()
    release_payload = json.loads(release_resp.read().decode("utf-8"))
    release_conn.close()
    assert release_resp.status == 200
    assert release_payload == {"released": True}

    ok_proc = subprocess.CompletedProcess(["ffmpeg"], 0, fake_jpeg, b"")
    with patch.object(thumb_srv, "_run_subprocess", return_value=ok_proc) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={rel_path}&mode=frame&time=1.0&size=320")
        ok_resp = conn.getresponse()
        assert ok_resp.status == 200
        assert ok_resp.read() == fake_jpeg
        conn.close()
        assert mock_run.call_count == 1


def test_cpu_fallback_decode_is_bounded_by_semaphore(running_server: str) -> None:
    rel_path = "Backyard/2025/08/11/test.mp4"
    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10CPUONLY"
    busy_gpu_sem = threading.BoundedSemaphore(1)
    assert busy_gpu_sem.acquire(blocking=False)
    cpu_sem = threading.BoundedSemaphore(2)

    lock = threading.Lock()
    active = 0
    max_active = 0
    two_running = threading.Event()
    release_cpu = threading.Event()
    statuses: list[int] = []

    def blocking_cpu(
        cmd: list[str],
        *,
        rel_path: str,
        timeout: float,
    ) -> subprocess.CompletedProcess[bytes]:
        nonlocal active, max_active
        with lock:
            active += 1
            max_active = max(max_active, active)
            if active >= 2:
                two_running.set()
        try:
            release_cpu.wait(timeout=3.0)
            return subprocess.CompletedProcess(cmd, 0, fake_jpeg, b"")
        finally:
            with lock:
                active -= 1

    def fire_request() -> None:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={rel_path}&mode=frame&time=1.0&size=320")
        resp = conn.getresponse()
        resp.read()
        with lock:
            statuses.append(resp.status)
        conn.close()

    with (
        patch.object(thumb_srv, "DECODE_SEMAPHORE", busy_gpu_sem),
        patch.object(thumb_srv, "DECODE_TIMEOUT", 0.01),
        patch.object(thumb_srv, "CPU_DECODE_SEMAPHORE", cpu_sem),
        patch.object(thumb_srv, "CPU_DECODE_TIMEOUT", 0.1),
        patch.object(thumb_srv, "_run_subprocess", side_effect=blocking_cpu),
    ):
        threads = [threading.Thread(target=fire_request, daemon=True) for _ in range(4)]
        for thread in threads:
            thread.start()
        assert two_running.wait(timeout=2.0)
        wait_deadline = time.monotonic() + 2.0
        while time.monotonic() < wait_deadline:
            with lock:
                if len(statuses) >= 2:
                    break
            time.sleep(0.02)
        release_cpu.set()
        for thread in threads:
            thread.join(timeout=3.0)

    assert max_active == 2
    assert sorted(statuses) == [200, 200, 503, 503]


def test_frame_decode_aborts_before_cpu_fallback_when_client_disconnected(
    running_server: str,
) -> None:
    with (
        patch.object(thumb_srv.ThumbnailHandler, "_is_client_disconnected", return_value=True),
        patch.object(thumb_srv, "_run_subprocess") as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=frame&time=1.0&size=320")
        try:
            conn.getresponse()
        except http.client.RemoteDisconnected:
            pass
        assert mock_run.call_count == 0
        conn.close()
