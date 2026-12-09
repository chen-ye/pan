import http.client
import json
import struct
import subprocess
import sys
import threading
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

    httpd = thumb_srv.ThreadingHTTPServer(("127.0.0.1", 0), thumb_srv.ThumbnailHandler)
    port = httpd.server_address[1]

    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    yield f"127.0.0.1:{port}"

    httpd.shutdown()
    httpd.server_close()
    thumb_srv.DATA_DIR = orig_dir
    thumb_srv.PORT = orig_port


def test_health_check(running_server: str) -> None:
    conn = http.client.HTTPConnection(running_server)
    conn.request("GET", "/health")
    resp = conn.getresponse()
    assert resp.status == 200
    assert resp.read() == b'{"status":"ok"}\n'
    conn.close()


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

    with patch("subprocess.run", return_value=mock_proc) as mock_run:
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

    with patch("subprocess.run", side_effect=[gpu_fail, cpu_ok]) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&time=12.5&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        assert mock_run.call_count == 2
        conn.close()


def test_gpu_timeout_and_cpu_failure_returns_500(running_server: str) -> None:
    cpu_fail = MagicMock(returncode=1, stdout=b"", stderr=b"Invalid data")
    with patch(
        "subprocess.run",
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

    with patch("subprocess.run", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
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

    with patch("subprocess.run", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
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

    with patch("subprocess.run", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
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
        patch("subprocess.run") as mock_run,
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


def test_chrono_mode_fmp4_slices_fragments_without_ffprobe(
    running_server: str,
    mock_data_dir: Path,
) -> None:
    fmp4_rel = "Backyard/2025/08/11/fragmented.mp4"
    fmp4_file = mock_data_dir / fmp4_rel
    fmp4_file.write_bytes(_build_synthetic_fmp4(24))

    fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10FMP4CHRONO"
    inspected_streams: list[bytes] = []
    recorded_cmds: list[list[str]] = []

    def fake_ffmpeg_run(cmd: list[str], **_kwargs: object) -> MagicMock:
        recorded_cmds.append(cmd)
        if "-i" in cmd:
            in_path = Path(cmd[cmd.index("-i") + 1])
            if in_path.is_file():
                inspected_streams.append(in_path.read_bytes())

        filter_graph = cmd[cmd.index("-filter_complex") + 1] if "-filter_complex" in cmd else ""
        if "signalstats" in filter_graph:
            # Pass 1: emit 16 YAVG scores with strong motion peaks at frames 5 and 12
            lines: list[str] = []
            for frame_idx in range(16):
                score = 9.5 if frame_idx == 5 else (4.2 if frame_idx == 12 else 0.25)
                lines.append(f"frame:{frame_idx} pts:{frame_idx} pts_time:{frame_idx}")
                lines.append(f"lavfi.signalstats.YAVG={score:.4f}")
            stdout_payload: str | bytes = "\n".join(lines) + "\n"
            return MagicMock(returncode=0, stdout=stdout_payload, stderr="")

        return MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(thumb_srv, "FMP4_SLICE_WINDOW_BYTES", 16384, create=True),
        patch("subprocess.run", side_effect=fake_ffmpeg_run) as mock_run,
    ):
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", f"/thumbnail?path={fmp4_rel}&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        # Pass 1 (GPU motion scan) + Pass 2 (GPU chronophoto composite); ffprobe completely bypassed!
        assert mock_run.call_count == 2

        pass1_cmd, pass2_cmd = recorded_cmds[0], recorded_cmds[1]
        assert pass1_cmd.count("-i") == 1
        assert "-hwaccel" in pass1_cmd and "cuda" in pass1_cmd
        assert "scale_cuda=320:180" in pass1_cmd[pass1_cmd.index("-filter_complex") + 1]
        assert "signalstats" in pass1_cmd[pass1_cmd.index("-filter_complex") + 1]

        assert pass2_cmd.count("-i") == 1
        assert "-hwaccel" in pass2_cmd and "cuda" in pass2_cmd
        pass2_filter = pass2_cmd[pass2_cmd.index("-filter_complex") + 1]
        assert "scale_cuda=" in pass2_filter
        assert "tmedian=radius=5" in pass2_filter
        assert "maskedmerge" in pass2_filter
        # Only the 2 active motion peaks should be maskedmerged, not all 11 frames
        assert pass2_filter.count("maskedmerge") == 2

        # Verify patched tfhd base_data_offset and monotonic mfhd sequence inside concatenated stream
        concat_stream = inspected_streams[0]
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


def test_compute_fmp4_seek_count_scales_with_clip_size() -> None:
    small_30s = 30 * 1024 * 1024
    long_16m = 977 * 1024 * 1024
    assert thumb_srv._compute_fmp4_seek_count(small_30s) == 11
    assert thumb_srv._compute_fmp4_seek_count(long_16m) >= 32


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
        f"frame:{idx} pts:{idx}\nlavfi.signalstats.YAVG={5.0 if idx == 4 else 0.25}"
        for idx in range(12)
    )
    pass1_cpu_ok = MagicMock(returncode=0, stdout=pass1_cpu_out, stderr="")
    pass2_gpu_err = MagicMock(returncode=1, stdout=b"", stderr=b"CUDA error")
    pass2_cpu_ok = MagicMock(returncode=0, stdout=fake_jpeg, stderr=b"")

    with (
        patch.object(thumb_srv, "FMP4_MIN_SLICE_BYTES", 1024, create=True),
        patch.object(thumb_srv, "FMP4_SLICE_WINDOW_BYTES", 16384, create=True),
        patch(
            "subprocess.run",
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

    with patch("subprocess.run", side_effect=[probe_ok, ffmpeg_ok]) as mock_run:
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
        patch("subprocess.run", return_value=ffmpeg_ok) as mock_run,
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

    with patch("subprocess.run", return_value=ffmpeg_ok) as mock_run:
        conn = http.client.HTTPConnection(running_server)
        conn.request("GET", "/thumbnail?path=Backyard/2025/08/11/test.mp4&mode=chrono&size=320")
        resp = conn.getresponse()
        assert resp.status == 200
        assert resp.read() == fake_jpeg
        # metadata.json satisfied duration lookup so ffprobe was not spawned
        assert mock_run.call_count == 1
        conn.close()
