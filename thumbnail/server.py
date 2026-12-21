import concurrent.futures
import contextlib
import json
import logging
import os
import shutil
import socket
import statistics
import struct
import subprocess
import tempfile
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import NamedTuple
from urllib.parse import parse_qs, urlparse

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("thumbnail-service")

DATA_DIR = Path(os.environ.get("DATA_DIR", "/data")).resolve()
FFMPEG_BIN = os.environ.get("FFMPEG_BIN", "/usr/lib/jellyfin-ffmpeg/ffmpeg")
FFPROBE_BIN = os.environ.get("FFPROBE_BIN", "/usr/lib/jellyfin-ffmpeg/ffprobe")
PORT = int(os.environ.get("PORT", "8080"))

MAX_CONCURRENT_DECODES = int(os.environ.get("MAX_CONCURRENT_DECODES", "4"))
DECODE_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_DECODES)
DECODE_TIMEOUT = int(os.environ.get("DECODE_TIMEOUT", "5"))

MAX_CONCURRENT_CPU_DECODES = int(os.environ.get("MAX_CONCURRENT_CPU_DECODES", "4"))
CPU_DECODE_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_CPU_DECODES)
CPU_DECODE_TIMEOUT = int(os.environ.get("CPU_DECODE_TIMEOUT", "15"))

MAX_CONCURRENT_SUMMARIES = int(os.environ.get("MAX_CONCURRENT_SUMMARIES", "2"))
SUMMARY_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_SUMMARIES)
SUMMARY_TIMEOUT = int(os.environ.get("SUMMARY_TIMEOUT", "120"))

FMP4_MIN_SLICE_BYTES = int(os.environ.get("FMP4_MIN_SLICE_BYTES", str(8 * 1024 * 1024)))
FMP4_SLICE_WINDOW_BYTES = int(os.environ.get("FMP4_SLICE_WINDOW_BYTES", str(int(4.5 * 1024 * 1024))))
FMP4_READ_WORKERS = int(os.environ.get("FMP4_READ_WORKERS", "4"))

ACTIVITY_LOCK = threading.Lock()
ACTIVE_DECODES = 0
ACTIVE_SUMMARIES = 0
LAST_USER_REQUEST_MONO: float | None = None

PATH_OPS_COND = threading.Condition(threading.Lock())
ACTIVE_PATH_OPS: dict[str, int] = {}
ACTIVE_PATH_PROCS: dict[str, set[subprocess.Popen[bytes]]] = {}
CANCELLED_PATHS: dict[str, float] = {}


class _PathCancelledError(Exception):
    """Raised when in-flight thumbnail work for a video path is cancelled."""


def _normalize_rel_path(rel_path: str) -> str:
    return rel_path.lstrip("/")


def reset_activity_state() -> None:
    global ACTIVE_DECODES, ACTIVE_SUMMARIES, LAST_USER_REQUEST_MONO
    with ACTIVITY_LOCK:
        ACTIVE_DECODES = 0
        ACTIVE_SUMMARIES = 0
        LAST_USER_REQUEST_MONO = None
    with PATH_OPS_COND:
        ACTIVE_PATH_OPS.clear()
        ACTIVE_PATH_PROCS.clear()
        CANCELLED_PATHS.clear()


def _is_path_cancelled_locked(norm_path: str) -> bool:
    expiry = CANCELLED_PATHS.get(norm_path)
    if expiry is None:
        return False
    if time.monotonic() >= expiry:
        CANCELLED_PATHS.pop(norm_path, None)
        return False
    return True


def _is_path_cancelled(rel_path: str) -> bool:
    norm_path = _normalize_rel_path(rel_path)
    with PATH_OPS_COND:
        return _is_path_cancelled_locked(norm_path)


@contextlib.contextmanager
def _track_path_operation(rel_path: str) -> Iterator[None]:
    norm_path = _normalize_rel_path(rel_path)
    with PATH_OPS_COND:
        ACTIVE_PATH_OPS[norm_path] = ACTIVE_PATH_OPS.get(norm_path, 0) + 1
    try:
        yield
    finally:
        with PATH_OPS_COND:
            remaining = ACTIVE_PATH_OPS.get(norm_path, 1) - 1
            if remaining <= 0:
                ACTIVE_PATH_OPS.pop(norm_path, None)
            else:
                ACTIVE_PATH_OPS[norm_path] = remaining
            PATH_OPS_COND.notify_all()


def cancel_path_operations(
    rel_path: str,
    hold_seconds: float = 10.0,
    drain_timeout: float = 2.0,
) -> dict[str, object]:
    norm_path = _normalize_rel_path(rel_path)
    clamped_hold = max(0.0, min(60.0, hold_seconds))
    clamped_drain = max(0.0, min(10.0, drain_timeout))
    deadline = time.monotonic() + clamped_drain
    term_deadline = min(deadline, time.monotonic() + 0.5)
    signaled_pids: set[int] = set()

    with PATH_OPS_COND:
        if clamped_hold > 0.0:
            CANCELLED_PATHS[norm_path] = time.monotonic() + clamped_hold
        initial_procs = list(ACTIVE_PATH_PROCS.get(norm_path, ()))

    for proc in initial_procs:
        if proc.poll() is None:
            try:
                proc.terminate()
                signaled_pids.add(id(proc))
            except OSError:
                pass

    with PATH_OPS_COND:
        while ACTIVE_PATH_OPS.get(norm_path, 0) > 0:
            wait_remaining = term_deadline - time.monotonic()
            if wait_remaining <= 0.0:
                break
            PATH_OPS_COND.wait(timeout=wait_remaining)
        kill_candidates = list(set(initial_procs) | set(ACTIVE_PATH_PROCS.get(norm_path, ())))

    for proc in kill_candidates:
        if proc.poll() is None:
            try:
                proc.kill()
                signaled_pids.add(id(proc))
            except OSError:
                pass

    with PATH_OPS_COND:
        while ACTIVE_PATH_OPS.get(norm_path, 0) > 0:
            wait_remaining = deadline - time.monotonic()
            if wait_remaining <= 0.0:
                break
            PATH_OPS_COND.wait(timeout=wait_remaining)
        remaining_ops = ACTIVE_PATH_OPS.get(norm_path, 0)

    return {
        "cancelled": len(signaled_pids),
        "drained": remaining_ops == 0,
        "remaining_ops": remaining_ops,
    }


def release_path_cancellation(rel_path: str) -> None:
    norm_path = _normalize_rel_path(rel_path)
    with PATH_OPS_COND:
        CANCELLED_PATHS.pop(norm_path, None)


def _run_subprocess(
    cmd: list[str],
    *,
    rel_path: str,
    timeout: float,
) -> subprocess.CompletedProcess[bytes]:
    norm_path = _normalize_rel_path(rel_path)
    with PATH_OPS_COND:
        if _is_path_cancelled_locked(norm_path):
            raise _PathCancelledError(norm_path)

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    cancelled_before_register = False
    with PATH_OPS_COND:
        if _is_path_cancelled_locked(norm_path):
            cancelled_before_register = True
        else:
            ACTIVE_PATH_PROCS.setdefault(norm_path, set()).add(proc)

    if cancelled_before_register:
        try:
            proc.terminate()
            proc.communicate(timeout=0.5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
        except OSError:
            pass
        raise _PathCancelledError(norm_path)

    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise
    finally:
        with PATH_OPS_COND:
            proc_set = ACTIVE_PATH_PROCS.get(norm_path)
            if proc_set is not None:
                proc_set.discard(proc)
                if not proc_set:
                    ACTIVE_PATH_PROCS.pop(norm_path, None)
            PATH_OPS_COND.notify_all()

    if _is_path_cancelled(norm_path):
        raise _PathCancelledError(norm_path)

    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _begin_work(kind: str, is_seed: bool) -> None:
    global ACTIVE_DECODES, ACTIVE_SUMMARIES, LAST_USER_REQUEST_MONO
    with ACTIVITY_LOCK:
        if kind == "summary":
            ACTIVE_SUMMARIES += 1
        else:
            ACTIVE_DECODES += 1
        if not is_seed:
            LAST_USER_REQUEST_MONO = time.monotonic()


def _end_work(kind: str, is_seed: bool) -> None:
    global ACTIVE_DECODES, ACTIVE_SUMMARIES, LAST_USER_REQUEST_MONO
    with ACTIVITY_LOCK:
        if kind == "summary":
            ACTIVE_SUMMARIES = max(0, ACTIVE_SUMMARIES - 1)
        else:
            ACTIVE_DECODES = max(0, ACTIVE_DECODES - 1)
        if not is_seed:
            LAST_USER_REQUEST_MONO = time.monotonic()


def get_health_snapshot() -> dict[str, object]:
    with ACTIVITY_LOCK:
        idle_seconds = (
            None
            if LAST_USER_REQUEST_MONO is None
            else round(max(0.0, time.monotonic() - LAST_USER_REQUEST_MONO), 3)
        )
        return {
            "status": "ok",
            "active_decodes": ACTIVE_DECODES,
            "active_summaries": ACTIVE_SUMMARIES,
            "idle_seconds": idle_seconds,
        }


class Fmp4Fragment(NamedTuple):
    orig_moof_offset: int
    moof_size: int
    raw_bytes: bytes
    is_pinned: bool = False


class Fmp4SliceBundle(NamedTuple):
    init_bytes: bytes
    fragments: list[Fmp4Fragment]


def _resolve_temp_dir() -> str | None:
    shm_path = Path("/dev/shm")
    if shm_path.is_dir():
        try:
            if shutil.disk_usage(shm_path).free >= 256 * 1024 * 1024:
                return "/dev/shm"
        except OSError:
            pass
    return None


TRANSIENT_FFMPEG_MARKERS = (
    "input/output error",
    "no such file",
    "permission denied",
    "resource temporarily unavailable",
    "timed out",
    "connection",
    "cannot allocate memory",
    "out of memory",
    "cuda error",
    "cuda driver",
    "cuda initialization",
    "cannot load libcuda",
    "no cuda-capable device",
)

UNPLAYABLE_FFMPEG_MARKERS = (
    "invalid data found when processing input",
    "invalid nal unit size",
    "error splitting the input into nal units",
    "moov atom not found",
    "partial file",
    "nothing was written into output file",
    "output file is empty",
    "could not open encoder before eof",
    "does not contain any stream",
    "received no packets",
    "end of file",
)


def _is_unplayable_ffmpeg_error(stderr_text: str) -> bool:
    """Return True only when stderr indicates definitively corrupt/unplayable media (never transient I/O)."""
    lowered = stderr_text.lower()
    if any(marker in lowered for marker in TRANSIENT_FFMPEG_MARKERS):
        return False
    return any(marker in lowered for marker in UNPLAYABLE_FFMPEG_MARKERS)


def _compute_scan_radius(file_size: int) -> int:
    """Scale sliding tmedian radius (2..15) so >=60 MB clips get a 31s background window."""
    return max(2, min(15, int(file_size / (4 * 1024 * 1024))))


def _read_fmp4_init_bytes(target_path: Path) -> tuple[bytes, int, int] | None:
    """Validate an unindexed fMP4 header and return (ftyp+moov bytes, init_end, file_size)."""
    try:
        file_size = target_path.stat().st_size
        if file_size < FMP4_MIN_SLICE_BYTES:
            return None

        with target_path.open("rb") as handle:
            header = handle.read(131072)
            if len(header) < 32:
                return None

            ftyp_size, ftyp_tag = struct.unpack_from(">I4s", header, 0)
            if ftyp_tag != b"ftyp" or ftyp_size < 8 or ftyp_size > len(header):
                return None
            box_pos = ftyp_size

            init_end = 0
            init_bytes = b""
            while box_pos + 8 <= len(header):
                box_size, box_tag = struct.unpack_from(">I4s", header, box_pos)
                if box_size == 1 and box_pos + 16 <= len(header):
                    box_size = struct.unpack_from(">Q", header, box_pos + 8)[0]
                if box_size < 8:
                    return None
                if box_tag == b"moov":
                    if box_size > 2 * 1024 * 1024:
                        return None
                    init_end = box_pos + box_size
                    if init_end + 8 <= len(header):
                        next_tag = header[init_end + 4 : init_end + 8]
                        init_bytes = header[:init_end]
                    else:
                        handle.seek(0)
                        extended = handle.read(init_end + 8)
                        if len(extended) < init_end + 8:
                            return None
                        next_tag = extended[init_end + 4 : init_end + 8]
                        init_bytes = extended[:init_end]
                    if next_tag != b"moof":
                        return None
                    break
                box_pos += box_size

        if not init_bytes or init_end <= 0 or init_end >= file_size:
            return None
        return init_bytes, init_end, file_size
    except (OSError, struct.error):
        return None


def _extract_fmp4_fragments_by_index(
    target_path: Path,
    selected_indices: list[int],
    expected_total: int,
    rel_path: str | None = None,
) -> Fmp4SliceBundle | None:
    """Walk top-level fMP4 moof+mdat headers and read only the selected GOP byte ranges."""
    init_info = _read_fmp4_init_bytes(target_path)
    if init_info is None:
        return None
    init_bytes, init_end, file_size = init_info

    try:
        pairs: list[tuple[int, int, int]] = []
        with target_path.open("rb") as handle:
            pos = init_end
            while pos + 8 <= file_size:
                if rel_path is not None and _is_path_cancelled(rel_path):
                    raise _PathCancelledError(_normalize_rel_path(rel_path))
                handle.seek(pos)
                box_hdr = handle.read(8)
                if len(box_hdr) < 8:
                    break
                box_size, box_tag = struct.unpack(">I4s", box_hdr)
                if box_size == 1:
                    ext_hdr = handle.read(8)
                    if len(ext_hdr) < 8:
                        break
                    box_size = struct.unpack(">Q", ext_hdr)[0]
                elif box_size == 0:
                    box_size = file_size - pos
                if box_size < 8 or pos + box_size > file_size:
                    break

                if box_tag == b"moof":
                    mdat_pos = pos + box_size
                    if mdat_pos + 8 <= file_size:
                        handle.seek(mdat_pos)
                        mdat_hdr = handle.read(8)
                        if len(mdat_hdr) == 8:
                            mdat_size, mdat_tag = struct.unpack(">I4s", mdat_hdr)
                            if mdat_size == 1:
                                ext_mdat = handle.read(8)
                                if len(ext_mdat) == 8:
                                    mdat_size = struct.unpack(">Q", ext_mdat)[0]
                            elif mdat_size == 0:
                                mdat_size = file_size - mdat_pos
                            if mdat_tag == b"mdat" and mdat_size >= 8 and mdat_pos + mdat_size <= file_size:
                                pairs.append((pos, box_size, box_size + mdat_size))
                                pos += box_size + mdat_size
                                continue
                pos += box_size

        if not pairs:
            return None

        mapped_pairs: list[tuple[int, int, int]] = []
        seen_pair_indices: set[int] = set()
        if len(pairs) == expected_total:
            for raw_idx in selected_indices:
                if 0 <= raw_idx < len(pairs) and raw_idx not in seen_pair_indices:
                    seen_pair_indices.add(raw_idx)
                    mapped_pairs.append(pairs[raw_idx])
        elif expected_total > 1:
            for raw_idx in selected_indices:
                pair_idx = min(len(pairs) - 1, max(0, round(raw_idx * (len(pairs) - 1) / (expected_total - 1))))
                if pair_idx not in seen_pair_indices:
                    seen_pair_indices.add(pair_idx)
                    mapped_pairs.append(pairs[pair_idx])

        if len(mapped_pairs) != len(selected_indices) or not mapped_pairs:
            return None

        fragments: list[Fmp4Fragment] = []
        with target_path.open("rb") as handle:
            for moof_off, moof_sz, pair_total in mapped_pairs:
                if rel_path is not None and _is_path_cancelled(rel_path):
                    raise _PathCancelledError(_normalize_rel_path(rel_path))
                handle.seek(moof_off)
                raw_bytes = handle.read(pair_total)
                if len(raw_bytes) != pair_total:
                    return None
                fragments.append(
                    Fmp4Fragment(
                        orig_moof_offset=moof_off,
                        moof_size=moof_sz,
                        raw_bytes=raw_bytes,
                        is_pinned=False,
                    )
                )
        return Fmp4SliceBundle(init_bytes=init_bytes, fragments=fragments)
    except (OSError, struct.error):
        return None


def _patch_moof_base_offsets(
    moof_mdat: bytearray,
    moof_size: int,
    delta: int,
    sequence_number: int | None = None,
) -> None:
    """Relocate tfhd base_data_offset and optional mfhd sequence number in-place."""
    cursor = 8
    while cursor + 8 <= moof_size:
        child_size, child_tag = struct.unpack_from(">I4s", moof_mdat, cursor)
        if child_size < 8 or cursor + child_size > moof_size:
            break
        if child_tag == b"mfhd" and sequence_number is not None and child_size >= 16:
            struct.pack_into(">I", moof_mdat, cursor + 12, sequence_number)
        elif child_tag == b"traf":
            sub_pos = cursor + 8
            traf_end = cursor + child_size
            while sub_pos + 8 <= traf_end:
                sub_size, sub_tag = struct.unpack_from(">I4s", moof_mdat, sub_pos)
                if sub_size < 8 or sub_pos + sub_size > traf_end:
                    break
                if sub_tag == b"tfhd" and sub_size >= 24:
                    flags = int.from_bytes(moof_mdat[sub_pos + 9 : sub_pos + 12], "big")
                    if flags & 0x000001:
                        old_base = struct.unpack_from(">Q", moof_mdat, sub_pos + 16)[0]
                        if old_base >= delta:
                            struct.pack_into(">Q", moof_mdat, sub_pos + 16, old_base - delta)
                sub_pos += sub_size
        cursor += child_size


def _write_concat_fmp4(
    init_bytes: bytes,
    fragments: list[Fmp4Fragment],
    output_path: Path,
) -> Path:
    """Pack multiple fMP4 GOP fragments behind one ftyp+moov header for single-decoder streaming."""
    stream_buf = bytearray(init_bytes)
    for seq_num, frag in enumerate(fragments, start=1):
        new_moof_offset = len(stream_buf)
        pair_mut = bytearray(frag.raw_bytes)
        _patch_moof_base_offsets(
            pair_mut,
            frag.moof_size,
            frag.orig_moof_offset - new_moof_offset,
            sequence_number=seq_num,
        )
        stream_buf.extend(pair_mut)
    output_path.write_bytes(stream_buf)
    return output_path


def _select_chrono_frames(
    scores: list[float],
    pinned_flags: list[bool],
    target_count: int = 11,
    max_peaks: int = 5,
) -> tuple[list[int], list[int]]:
    """Select an odd-sized frame subset preserving >=50%+1 quiet background frames plus top motion peaks."""
    total = len(scores)
    if total == 0:
        return [], []
    if total < 3:
        return [total // 2], []

    final_count = min(target_count, total)
    if final_count % 2 == 0:
        final_count -= 1

    allowed_peaks = min(max_peaks, final_count // 2)
    peak_indices: list[int] = []

    pinned_candidates = sorted(
        [idx for idx in range(min(total, len(pinned_flags))) if pinned_flags[idx]],
        key=lambda idx: scores[idx],
        reverse=True,
    )
    for idx in pinned_candidates:
        if len(peak_indices) >= allowed_peaks:
            break
        peak_indices.append(idx)

    baseline = statistics.median(scores)
    threshold = baseline + 0.25
    motion_candidates = sorted(
        [idx for idx, val in enumerate(scores) if val > threshold and idx not in peak_indices],
        key=lambda idx: scores[idx],
        reverse=True,
    )

    wide_gap = max(2, total // 18)
    for idx in motion_candidates:
        if len(peak_indices) >= allowed_peaks:
            break
        if all(abs(idx - existing) >= wide_gap for existing in peak_indices):
            peak_indices.append(idx)

    if len(peak_indices) < allowed_peaks:
        for idx in motion_candidates:
            if len(peak_indices) >= allowed_peaks:
                break
            if idx not in peak_indices and all(abs(idx - existing) >= 2 for existing in peak_indices):
                peak_indices.append(idx)

    if len(peak_indices) < min(2, allowed_peaks):
        for idx in motion_candidates:
            if len(peak_indices) >= min(2, allowed_peaks):
                break
            if idx not in peak_indices:
                peak_indices.append(idx)

    needed_bg = final_count - len(peak_indices)
    quiet_pool = [idx for idx in range(total) if idx not in peak_indices]
    bg_indices: list[int] = []
    for bucket_idx in range(needed_bg):
        lo = int(len(quiet_pool) * bucket_idx / needed_bg)
        hi = max(lo + 1, int(len(quiet_pool) * (bucket_idx + 1) / needed_bg))
        bucket = quiet_pool[lo:hi]
        bg_indices.append(min(bucket, key=lambda idx: scores[idx]))

    selected = sorted(peak_indices + bg_indices)
    ordered_peaks = sorted(peak_indices, key=lambda idx: scores[idx], reverse=True)
    peak_positions = [selected.index(idx) for idx in ordered_peaks]
    return selected, peak_positions


class ThumbnailHandler(BaseHTTPRequestHandler):
    def do_HEAD(self) -> None:
        self.handle_request(send_body=False)

    def do_GET(self) -> None:
        self.handle_request(send_body=True)

    def do_POST(self) -> None:
        parsed_url = urlparse(self.path)
        path = parsed_url.path.rstrip("/")

        if path not in ("/cancel", "/cancel/release"):
            self.send_error(404, "Endpoint not found")
            return

        payload = self._read_json_body()
        if payload is None:
            self.send_error(400, "Invalid JSON body")
            return

        raw_path = payload.get("path")
        if not isinstance(raw_path, str) or not raw_path.strip():
            self.send_error(400, "Missing required field: path")
            return
        rel_path = _normalize_rel_path(raw_path.strip())

        if path == "/cancel/release":
            release_path_cancellation(rel_path)
            self._send_json_response(200, {"released": True})
            return

        raw_hold = payload.get("hold_seconds", 10.0)
        raw_drain = payload.get("drain_timeout", 2.0)
        if (
            isinstance(raw_hold, bool)
            or not isinstance(raw_hold, (int, float))
            or isinstance(raw_drain, bool)
            or not isinstance(raw_drain, (int, float))
        ):
            self.send_error(400, "hold_seconds and drain_timeout must be numbers")
            return

        result = cancel_path_operations(
            rel_path,
            hold_seconds=float(raw_hold),
            drain_timeout=float(raw_drain),
        )
        self._send_json_response(200, result)

    def _read_json_body(self, max_bytes: int = 16384) -> dict[str, object] | None:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return None
        try:
            content_length = int(raw_len)
        except ValueError:
            return None
        if content_length < 0 or content_length > max_bytes:
            return None
        raw_body = self.rfile.read(content_length) if content_length > 0 else b""
        if not raw_body:
            return None
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None
        return parsed if isinstance(parsed, dict) else None

    def _send_json_response(
        self,
        status: int,
        payload: dict[str, object],
        send_body: bool = True,
    ) -> None:
        encoded = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        if send_body:
            try:
                self.wfile.write(encoded)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _send_cancelled_response(self, rel_path: str) -> None:
        logger.info("Thumbnail request cancelled for %s", rel_path)
        try:
            self.send_error(503, "Thumbnail request cancelled")
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def _is_seed_request(self) -> bool:
        purpose = self.headers.get("X-Pan-Purpose") or ""
        return purpose.strip().lower() == "seed"

    def handle_request(self, send_body: bool = True) -> None:
        parsed_url = urlparse(self.path)
        path = parsed_url.path.rstrip("/")

        if path in ("", "/health"):
            self._send_json_response(200, get_health_snapshot(), send_body=send_body)
            return

        if path != "/thumbnail":
            self.send_error(404, "Endpoint not found")
            return

        params = parse_qs(parsed_url.query)
        rel_path = params.get("path", [""])[0]
        if not rel_path:
            self.send_error(400, "Missing required query parameter: path")
            return
        rel_path = _normalize_rel_path(rel_path)

        try:
            # Prevent directory traversal
            target_path = (DATA_DIR / rel_path).resolve()
            if not target_path.is_relative_to(DATA_DIR):
                self.send_error(403, "Access denied")
                return
            if not target_path.is_file():
                self.send_error(404, f"File not found: {rel_path}")
                return
        except (OSError, ValueError) as exc:
            logger.warning("Error resolving path '%s': %s", rel_path, exc)
            self.send_error(400, "Invalid path")
            return

        mode = params.get("mode", ["frame"])[0].strip().lower() or "frame"
        if mode not in ("frame", "chrono", "filmstrip"):
            self.send_error(400, f"Invalid mode parameter: {mode}")
            return

        if _is_path_cancelled(rel_path):
            self._send_cancelled_response(rel_path)
            return

        if self._is_client_disconnected():
            logger.info("Client disconnected before %s decode started for %s", mode, rel_path)
            return

        if mode in ("chrono", "filmstrip"):
            self._handle_summary_request(mode, params, target_path, rel_path, send_body=send_body)
            return

        # Parse timestamp
        timestamp_str = params.get("time", ["0"])[0]
        try:
            timestamp = max(0.0, float(timestamp_str))
        except ValueError:
            self.send_error(400, "Invalid timestamp parameter: time")
            return

        # Parse max size
        size_str = params.get("size", ["320"])[0]
        try:
            size = max(32, min(1920, int(size_str)))
        except ValueError:
            size = 320

        # Build video filter for cropping and scaling
        vf_filters: list[str] = []
        bbox_str = params.get("bbox", [""])[0]
        if bbox_str:
            try:
                coords = [float(val.strip()) for val in bbox_str.split(",")]
                if len(coords) == 4:
                    box_x, box_y, box_w, box_h = coords
                    # Check if normalized [0, 1]
                    if max(box_x, box_y, box_w, box_h) <= 1.0:
                        w_clamped = max(0.01, min(1.0, box_w))
                        h_clamped = max(0.01, min(1.0, box_h))
                        x_clamped = max(0.0, min(1.0 - w_clamped, box_x))
                        y_clamped = max(0.0, min(1.0 - h_clamped, box_y))
                        vf_filters.append(
                            f"crop=w=iw*{w_clamped:.4f}:h=ih*{h_clamped:.4f}:x=iw*{x_clamped:.4f}:y=ih*{y_clamped:.4f}"
                        )
                    else:
                        vf_filters.append(f"crop=w={int(box_w)}:h={int(box_h)}:x={int(box_x)}:y={int(box_y)}")
            except ValueError:
                logger.debug("Failed to parse bbox '%s', falling back to uncropped", bbox_str)

        vf_filters.append(f"scale='min({size},iw)':-1")
        vf = ",".join(vf_filters)

        # Acquire concurrency semaphores to stay strictly within NVDEC and CPU fallback limits
        is_seed = self._is_seed_request()
        _begin_work("decode", is_seed=is_seed)
        try:
            with _track_path_operation(rel_path):
                try:
                    jpeg_bytes: bytes | None = None
                    acquired_gpu = DECODE_SEMAPHORE.acquire(timeout=DECODE_TIMEOUT)
                    if acquired_gpu:
                        try:
                            if _is_path_cancelled(rel_path):
                                self._send_cancelled_response(rel_path)
                                return
                            if self._is_client_disconnected():
                                logger.info("Client disconnected before GPU decode for %s", rel_path)
                                return
                            jpeg_bytes = self._decode_frame_gpu(target_path, rel_path, timestamp, vf)
                        finally:
                            DECODE_SEMAPHORE.release()
                    else:
                        logger.info("GPU decode queue busy for %s, falling back to CPU decode", rel_path)

                    if jpeg_bytes is None:
                        if self._is_client_disconnected():
                            logger.info("Client disconnected before CPU fallback for %s", rel_path)
                            return
                        if _is_path_cancelled(rel_path):
                            self._send_cancelled_response(rel_path)
                            return
                        acquired_cpu = CPU_DECODE_SEMAPHORE.acquire(timeout=CPU_DECODE_TIMEOUT)
                        if not acquired_cpu:
                            logger.warning("CPU fallback decode queue saturated for %s", rel_path)
                            self.send_error(503, "Decode queue busy")
                            return
                        try:
                            if _is_path_cancelled(rel_path):
                                self._send_cancelled_response(rel_path)
                                return
                            if self._is_client_disconnected():
                                logger.info("Client disconnected before CPU decode for %s", rel_path)
                                return
                            if acquired_gpu:
                                logger.info("Retrying frame decode via CPU for %s at %.3fs", rel_path, timestamp)
                            jpeg_bytes = self._decode_frame_cpu(target_path, rel_path, timestamp, vf)
                        finally:
                            CPU_DECODE_SEMAPHORE.release()

                    if jpeg_bytes is None:
                        self.send_error(500, "Frame decode failed")
                        return

                    self._send_image_response(jpeg_bytes, send_body=send_body)
                except _PathCancelledError:
                    self._send_cancelled_response(rel_path)
                    return
        finally:
            _end_work("decode", is_seed=is_seed)

    def _decode_frame_gpu(self, target_path: Path, rel_path: str, timestamp: float, vf: str) -> bytes | None:
        """Hardware-accelerated decode via NVDEC (cuda)."""
        cmd = [
            FFMPEG_BIN,
            "-hwaccel",
            "cuda",
            "-threads",
            "1",
            "-nostdin",
            "-ss",
            f"{timestamp:.3f}",
            "-i",
            str(target_path),
            "-an",
            "-sn",
            "-dn",
            "-vf",
            vf,
            "-vframes",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "3",
            "pipe:1",
        ]

        try:
            proc = _run_subprocess(
                cmd,
                rel_path=rel_path,
                timeout=DECODE_TIMEOUT,
            )
            if proc.returncode == 0 and proc.stdout:
                return proc.stdout if isinstance(proc.stdout, bytes) else proc.stdout.encode("latin1")

            err_text = self._decode_text(proc.stderr)
            logger.error(
                "GPU NVDEC decode failed for %s at %.3fs (exit code %d): %s",
                rel_path,
                timestamp,
                proc.returncode,
                err_text[-500:].strip(),
            )
            return None
        except subprocess.TimeoutExpired:
            logger.error(
                "GPU NVDEC decode timed out after %ds for %s at %.3fs",
                DECODE_TIMEOUT,
                rel_path,
                timestamp,
            )
            return None
        except (subprocess.SubprocessError, OSError) as exc:
            logger.error("GPU decode process error for %s at %.3fs: %s", rel_path, timestamp, exc)
            return None

    def _decode_frame_cpu(self, target_path: Path, rel_path: str, timestamp: float, vf: str) -> bytes | None:
        """Fallback CPU decode in case GPU decode or CUDA lock times out."""
        cmd = [
            FFMPEG_BIN,
            "-hide_banner",
            "-threads",
            "2",
            "-nostdin",
            "-an",
            "-sn",
            "-dn",
            "-ss",
            f"{timestamp:.3f}",
            "-i",
            str(target_path),
            "-vf",
            vf,
            "-vframes",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "3",
            "pipe:1",
        ]
        try:
            proc = _run_subprocess(
                cmd,
                rel_path=rel_path,
                timeout=30,
            )
            if proc.returncode == 0 and proc.stdout:
                return proc.stdout if isinstance(proc.stdout, bytes) else proc.stdout.encode("latin1")
            err_text = self._decode_text(proc.stderr)
            logger.error(
                "CPU fallback decode failed for %s at %.3fs (exit code %d): %s",
                rel_path,
                timestamp,
                proc.returncode,
                err_text[-500:].strip(),
            )
            return None
        except (subprocess.SubprocessError, OSError) as exc:
            logger.error("CPU fallback decode process error for %s at %.3fs: %s", rel_path, timestamp, exc)
            return None

    def _decode_first_frame_fallback(
        self,
        target_path: Path,
        rel_path: str,
        out_width: int,
        out_height: int,
    ) -> tuple[bytes | None, bool]:
        """Last-resort CPU decode from packet 0 without -ss; returns (jpeg_bytes, is_unplayable)."""
        cmd = [
            FFMPEG_BIN,
            "-hide_banner",
            "-threads",
            "2",
            "-nostdin",
            "-an",
            "-sn",
            "-dn",
            "-i",
            str(target_path),
            "-vf",
            f"scale={out_width}:{out_height}",
            "-vframes",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "3",
            "pipe:1",
        ]
        try:
            proc = _run_subprocess(
                cmd,
                rel_path=rel_path,
                timeout=30,
            )
            if proc.returncode == 0 and proc.stdout:
                jpeg_bytes = proc.stdout if isinstance(proc.stdout, bytes) else proc.stdout.encode("latin1")
                return jpeg_bytes, False

            err_text = self._decode_text(proc.stderr)
            is_unplayable = _is_unplayable_ffmpeg_error(err_text)
            log_fn = logger.warning if is_unplayable else logger.error
            log_fn(
                "First-frame fallback failed for %s (exit code %d, unplayable=%s): %s",
                rel_path,
                proc.returncode,
                is_unplayable,
                err_text[-500:].strip(),
            )
            return None, is_unplayable
        except subprocess.TimeoutExpired:
            logger.error("First-frame fallback timed out for %s", rel_path)
            return None, False
        except (subprocess.SubprocessError, OSError) as exc:
            logger.error("First-frame fallback process error for %s: %s", rel_path, exc)
            return None, False

    @staticmethod
    def _decode_text(payload: bytes | str | None) -> str:
        if payload is None:
            return ""
        if isinstance(payload, bytes):
            return payload.decode("utf-8", errors="replace")
        return str(payload)

    def _handle_summary_request(
        self,
        mode: str,
        params: dict[str, list[str]],
        target_path: Path,
        rel_path: str,
        send_body: bool = True,
    ) -> None:
        if mode == "chrono":
            size_str = params.get("size", ["320"])[0]
            try:
                raw_size = int(size_str)
            except ValueError:
                raw_size = 320
            out_width = max(160, min(1920, raw_size))
            out_width -= out_width % 2
            out_height = max(90, round(out_width * 9 / 16))
            out_height -= out_height % 2
            tile_count = 0
            tile_width = 0
            tile_height = 0
        else:
            tiles_str = params.get("tiles", ["10"])[0]
            try:
                tile_count = max(4, min(20, int(tiles_str)))
            except ValueError:
                tile_count = 10

            height_str = params.get("height", ["72"])[0]
            try:
                raw_height = int(height_str)
            except ValueError:
                raw_height = 72
            tile_height = max(36, min(180, raw_height))
            tile_height -= tile_height % 2
            tile_width = max(64, round(tile_height * 16 / 9))
            tile_width -= tile_width % 2
            out_width = 0
            out_height = 0

        is_seed = self._is_seed_request()
        _begin_work("summary", is_seed=is_seed)
        try:
            with _track_path_operation(rel_path):
                try:
                    acquired = SUMMARY_SEMAPHORE.acquire(timeout=SUMMARY_TIMEOUT)
                    if not acquired:
                        logger.warning("Summary queue saturated for %s (mode=%s)", rel_path, mode)
                        self.send_error(503, "Summary generation queue busy")
                        return

                    try:
                        if _is_path_cancelled(rel_path):
                            self._send_cancelled_response(rel_path)
                            return
                        if self._is_client_disconnected():
                            logger.info("Client disconnected before %s summary started for %s", mode, rel_path)
                            return

                        with tempfile.TemporaryDirectory(dir=_resolve_temp_dir()) as temp_dir_str:
                            temp_dir = Path(temp_dir_str)
                            if mode == "chrono":
                                jpeg_bytes, error_msg, status_code = self._render_chrono_summary(
                                    target_path,
                                    rel_path,
                                    out_width,
                                    out_height,
                                    temp_dir,
                                )
                                if jpeg_bytes is None:
                                    self.send_error(status_code, error_msg or "Chrono summary generation failed")
                                    return
                            else:
                                bundle = self._slice_fmp4_bundle(
                                    target_path,
                                    seek_count=tile_count,
                                    max_pairs_per_seek=1,
                                    rel_path=rel_path,
                                )
                                duration_val = 0.0
                                if bundle is None:
                                    probed = self._probe_duration(target_path, rel_path)
                                    if probed is None or probed <= 0.0:
                                        self.send_error(500, "Failed to probe video duration")
                                        return
                                    duration_val = probed

                                jpeg_bytes = self._render_filmstrip(
                                    target_path,
                                    rel_path,
                                    duration_val,
                                    tile_count,
                                    tile_width,
                                    tile_height,
                                    bundle=bundle,
                                    temp_dir=temp_dir,
                                )

                        if jpeg_bytes is None:
                            self.send_error(500, f"{mode.capitalize()} summary generation failed")
                            return

                        self._send_image_response(jpeg_bytes, send_body=send_body)
                    finally:
                        SUMMARY_SEMAPHORE.release()
                except _PathCancelledError:
                    self._send_cancelled_response(rel_path)
                    return
        finally:
            _end_work("summary", is_seed=is_seed)

    def _finish_with_first_frame_fallback(
        self,
        target_path: Path,
        rel_path: str,
        out_width: int,
        out_height: int,
        default_error: str,
    ) -> tuple[bytes | None, str | None, int]:
        fb_bytes, is_unplayable = self._decode_first_frame_fallback(
            target_path, rel_path, out_width, out_height
        )
        if fb_bytes is not None:
            return fb_bytes, None, 200
        if is_unplayable:
            return None, "Unplayable or corrupt video media", 422
        return None, default_error, 500

    def _render_chrono_summary(
        self,
        target_path: Path,
        rel_path: str,
        out_width: int,
        out_height: int,
        temp_dir: Path,
    ) -> tuple[bytes | None, str | None, int]:
        target_count = 15 if out_width > 640 else 11
        max_peaks = 7 if out_width > 640 else 5

        init_info = _read_fmp4_init_bytes(target_path)
        if init_info is not None:
            _init_bytes, _init_end, file_size = init_info
            scan_radius = _compute_scan_radius(file_size)
            scores = self._score_clip_motion(target_path, rel_path, scan_radius, use_gpu=True)
            if scores is None:
                scores = self._score_clip_motion(target_path, rel_path, scan_radius, use_gpu=False)

            if scores:
                if len(scores) < 3:
                    mid_ts = 0.0
                    probed_dur = self._probe_duration(target_path, rel_path)
                    if probed_dur is not None and probed_dur > 0.0:
                        mid_ts = probed_dur * 0.5
                    scale_vf = f"scale={out_width}:{out_height}"
                    single_bytes = self._decode_frame_gpu(
                        target_path, rel_path, mid_ts, scale_vf
                    ) or self._decode_frame_cpu(target_path, rel_path, mid_ts, scale_vf)
                    if single_bytes is not None:
                        return single_bytes, None, 200
                    return self._finish_with_first_frame_fallback(
                        target_path, rel_path, out_width, out_height, "Chrono summary generation failed"
                    )

                pinned_ratios = self._load_sidecar_detection_ratios(
                    target_path,
                    duration_hint=self._lookup_metadata_duration(rel_path),
                    max_ratios=max_peaks,
                )
                pinned_flags = [False] * len(scores)
                for ratio in pinned_ratios:
                    pinned_idx = min(len(scores) - 1, max(0, int(ratio * len(scores))))
                    pinned_flags[pinned_idx] = True

                selected_indices, peak_positions = _select_chrono_frames(
                    scores,
                    pinned_flags,
                    target_count=target_count,
                    max_peaks=max_peaks,
                )
                bundle = _extract_fmp4_fragments_by_index(
                    target_path,
                    selected_indices,
                    expected_total=len(scores),
                    rel_path=rel_path,
                )
                if bundle is not None:
                    selected_mp4 = _write_concat_fmp4(
                        bundle.init_bytes,
                        bundle.fragments,
                        temp_dir / "selected.mp4",
                    )
                    gpu_bytes = self._execute_single_stream_chrono(
                        selected_mp4,
                        len(bundle.fragments),
                        peak_positions,
                        out_width,
                        out_height,
                        rel_path,
                        use_gpu=True,
                    )
                    if gpu_bytes is not None:
                        return gpu_bytes, None, 200
                    cpu_bytes = self._execute_single_stream_chrono(
                        selected_mp4,
                        len(bundle.fragments),
                        peak_positions,
                        out_width,
                        out_height,
                        rel_path,
                        use_gpu=False,
                    )
                    if cpu_bytes is not None:
                        return cpu_bytes, None, 200
                    logger.warning(
                        "Single-stream fMP4 chrono failed for %s; falling back to indexed chrono",
                        rel_path,
                    )

                duration = self._probe_duration(target_path, rel_path)
                if duration is None or duration <= 0.0:
                    return self._finish_with_first_frame_fallback(
                        target_path, rel_path, out_width, out_height, "Failed to probe video duration"
                    )
                explicit_timestamps = (
                    [duration * idx / max(1, len(scores) - 1) for idx in selected_indices]
                    if bundle is None
                    else None
                )
                rendered = self._render_indexed_chronophotograph(
                    target_path,
                    rel_path,
                    duration,
                    out_width,
                    out_height,
                    explicit_timestamps=explicit_timestamps,
                    target_count=target_count,
                    max_peaks=max_peaks,
                )
                if rendered is not None:
                    return rendered, None, 200
                return self._finish_with_first_frame_fallback(
                    target_path, rel_path, out_width, out_height, "Chrono summary generation failed"
                )

        duration = self._probe_duration(target_path, rel_path)
        if duration is None or duration <= 0.0:
            return self._finish_with_first_frame_fallback(
                target_path, rel_path, out_width, out_height, "Failed to probe video duration"
            )
        rendered = self._render_indexed_chronophotograph(
            target_path,
            rel_path,
            duration,
            out_width,
            out_height,
            target_count=target_count,
            max_peaks=max_peaks,
        )
        if rendered is not None:
            return rendered, None, 200
        return self._finish_with_first_frame_fallback(
            target_path, rel_path, out_width, out_height, "Chrono summary generation failed"
        )

    def _load_sidecar_detection_ratios(
        self,
        target_path: Path,
        duration_hint: float | None = None,
        max_ratios: int = 5,
    ) -> list[float]:
        """Extract up to max_ratios temporally spaced peak detection ratios [0..1] from <video>.json."""
        sidecar_path = Path(f"{target_path}.json")
        try:
            if not sidecar_path.is_file():
                return []
            data = json.loads(sidecar_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return []

            frame_rate = 0.0
            clip_duration = duration_hint if (duration_hint and duration_hint > 0.0) else 0.0
            raw_detections: list[dict[str, object]] = []

            images = data.get("images")
            if isinstance(images, list) and images and isinstance(images[0], dict):
                first_img = images[0]
                frame_rate = float(first_img.get("frame_rate") or 0.0)
                total_frames = float(first_img.get("total_frames") or 0.0)
                if clip_duration <= 0.0 and frame_rate > 0.0 and total_frames > 0.0:
                    clip_duration = total_frames / frame_rate
                dets = first_img.get("detections")
                if isinstance(dets, list):
                    raw_detections = [item for item in dets if isinstance(item, dict)]
            elif isinstance(data.get("detections"), list):
                meta = data.get("metadata")
                if isinstance(meta, dict):
                    frame_rate = float(meta.get("fps") or 0.0)
                    total_frames = float(meta.get("total_frames") or 0.0)
                    if clip_duration <= 0.0 and frame_rate > 0.0 and total_frames > 0.0:
                        clip_duration = total_frames / frame_rate
                raw_detections = [item for item in data["detections"] if isinstance(item, dict)]

            if not raw_detections or clip_duration <= 0.0:
                return []

            scored_ratios: list[tuple[float, float]] = []
            for det in raw_detections:
                conf = float(det.get("conf") or 0.0)
                if conf < 0.2:
                    continue
                if det.get("timestamp") is not None:
                    ts = float(det["timestamp"])  # type: ignore[arg-type]
                elif frame_rate > 0.0 and det.get("frame_number") is not None:
                    ts = float(det["frame_number"]) / frame_rate  # type: ignore[arg-type]
                elif frame_rate > 0.0 and det.get("frame") is not None:
                    ts = float(det["frame"]) / frame_rate  # type: ignore[arg-type]
                else:
                    continue
                if 0.0 <= ts <= clip_duration:
                    scored_ratios.append((conf, max(0.005, min(0.995, ts / clip_duration))))

            scored_ratios.sort(key=lambda item: item[0], reverse=True)
            chosen_ratios: list[float] = []
            for _conf, ratio in scored_ratios:
                if len(chosen_ratios) >= max_ratios:
                    break
                if all(abs(ratio - existing) >= 0.04 for existing in chosen_ratios):
                    chosen_ratios.append(ratio)

            return sorted(chosen_ratios)
        except (OSError, ValueError, TypeError, KeyError):
            return []

    def _slice_fmp4_bundle(
        self,
        target_path: Path,
        seek_count: int,
        max_pairs_per_seek: int = 2,
        pinned_ratios: list[float] | None = None,
        rel_path: str | None = None,
    ) -> Fmp4SliceBundle | None:
        """Directly slice GOP fragments out of unindexed fMP4 files in parallel O(1) seeks."""
        try:
            init_info = _read_fmp4_init_bytes(target_path)
            if init_info is None:
                return None
            init_bytes, init_end, file_size = init_info

            body_bytes = file_size - init_end
            if body_bytes <= 0:
                return None

            window_size = min(FMP4_SLICE_WINDOW_BYTES, body_bytes)
            read_tasks: list[tuple[int, int, bool]] = []

            for ratio in pinned_ratios or []:
                pinned_offset = init_end + int(body_bytes * ratio)
                clamped_pos = max(init_end, min(pinned_offset, file_size - window_size))
                read_tasks.append((pinned_offset, clamped_pos, True))

            for idx in range(seek_count):
                raw_offset = init_end + int(body_bytes * (idx + 0.4) / seek_count)
                clamped_pos = max(init_end, min(raw_offset, file_size - window_size))
                read_tasks.append((raw_offset, clamped_pos, False))

            def read_one_window(task: tuple[int, int, bool]) -> list[Fmp4Fragment]:
                if rel_path is not None and _is_path_cancelled(rel_path):
                    raise _PathCancelledError(_normalize_rel_path(rel_path))
                target_offset, read_pos, is_pinned = task
                with target_path.open("rb") as reader:
                    reader.seek(read_pos)
                    chunk = reader.read(window_size)
                return self._extract_fragments_from_chunk(
                    read_pos,
                    target_offset,
                    chunk,
                    max_pairs=1 if is_pinned else max_pairs_per_seek,
                    is_pinned=is_pinned,
                )

            worker_count = min(FMP4_READ_WORKERS, max(1, len(read_tasks)))
            if worker_count <= 1:
                nested_fragments = [read_one_window(task) for task in read_tasks]
            else:
                with concurrent.futures.ThreadPoolExecutor(max_workers=worker_count) as pool:
                    nested_fragments = list(pool.map(read_one_window, read_tasks))

            if max_pairs_per_seek == 1 and not pinned_ratios:
                tile_fragments = [group[0] for group in nested_fragments if group]
                if len(tile_fragments) < seek_count:
                    return None
                return Fmp4SliceBundle(init_bytes=init_bytes, fragments=tile_fragments[:seek_count])

            dedup_map: dict[int, Fmp4Fragment] = {}
            for group in nested_fragments:
                for frag in group:
                    existing = dedup_map.get(frag.orig_moof_offset)
                    if existing is None or (frag.is_pinned and not existing.is_pinned):
                        dedup_map[frag.orig_moof_offset] = frag

            ordered_fragments = sorted(dedup_map.values(), key=lambda item: item.orig_moof_offset)
            if not ordered_fragments:
                return None

            return Fmp4SliceBundle(init_bytes=init_bytes, fragments=ordered_fragments)
        except (OSError, struct.error) as exc:
            logger.debug("fMP4 fast slicing skipped for %s: %s", target_path, exc)
            return None

    @staticmethod
    def _extract_fragments_from_chunk(
        read_pos: int,
        target_offset: int,
        chunk: bytes,
        max_pairs: int,
        is_pinned: bool,
    ) -> list[Fmp4Fragment]:
        found: list[Fmp4Fragment] = []
        search_from = 0
        while True:
            mfhd_idx = chunk.find(b"moof\x00\x00\x00\x10mfhd", search_from)
            if mfhd_idx < 4:
                break
            cursor = mfhd_idx - 4
            if cursor + 8 > len(chunk):
                break
            moof_size, moof_tag = struct.unpack_from(">I4s", chunk, cursor)
            if moof_tag != b"moof" or moof_size < 16 or cursor + moof_size + 8 > len(chunk):
                search_from = mfhd_idx + 12
                continue
            mdat_size, mdat_tag = struct.unpack_from(">I4s", chunk, cursor + moof_size)
            pair_total = moof_size + mdat_size
            if mdat_tag != b"mdat" or mdat_size < 8 or cursor + pair_total > len(chunk):
                break
            found.append(
                Fmp4Fragment(
                    orig_moof_offset=read_pos + cursor,
                    moof_size=moof_size,
                    raw_bytes=chunk[cursor : cursor + pair_total],
                    is_pinned=is_pinned,
                )
            )
            search_from = cursor + pair_total

        if not found:
            return []
        if max_pairs == 1:
            return [min(found, key=lambda frag: abs(frag.orig_moof_offset - target_offset))]
        if len(found) <= max_pairs:
            return found
        return [found[0], found[-1]]

    def _score_clip_motion(
        self,
        target_path: Path,
        rel_path: str,
        scan_radius: int,
        use_gpu: bool,
    ) -> list[float] | None:
        """Pass 1: Single-decoder GPU/CPU full-clip 1s keyframe scan with sliding tmedian + signalstats."""
        if use_gpu:
            hw_args = [
                "-hwaccel",
                "cuda",
                "-hwaccel_output_format",
                "cuda",
                "-extra_hw_frames",
                "2",
            ]
            scale_expr = "scale_cuda=320:180:format=nv12,hwdownload,format=nv12,format=gray"
        else:
            hw_args = ["-threads", "2"]
            scale_expr = "scale=320:180,format=gray"

        filter_graph = (
            f"{scale_expr},setpts=N,"
            "gblur=sigma=1.0,split=2[gr][gb];"
            "[gb]gblur=sigma=24.0[gl];"
            "[gr][gl]blend=all_mode=grainextract,split=2[fhp][bgsrc];"
            f"[bgsrc]tpad=start={scan_radius}:start_mode=clone:stop={scan_radius}:stop_mode=clone,"
            f"tmedian=radius={scan_radius},setpts=N[ref];"
            "[fhp][ref]blend=all_mode=difference,"
            r"lut='if(gt(val\,13)\,255\,0)',"
            "erosion,"
            "drawbox=x=0:y=ih*0.93:w=iw*0.24:h=ih*0.07:color=black:t=fill,"
            "signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG:file=-"
        )
        cmd = [
            FFMPEG_BIN,
            "-nostdin",
            *hw_args,
            "-skip_frame",
            "nokey",
            "-i",
            str(target_path),
            "-an",
            "-sn",
            "-dn",
            "-filter_complex",
            filter_graph,
            "-f",
            "null",
            "-",
        ]
        try:
            proc = _run_subprocess(
                cmd,
                rel_path=rel_path,
                timeout=SUMMARY_TIMEOUT,
            )
            if proc.returncode != 0:
                err_text = self._decode_text(proc.stderr)
                logger.warning(
                    "Chrono motion scan (%s) failed for %s (exit %d): %s",
                    "GPU" if use_gpu else "CPU",
                    rel_path,
                    proc.returncode,
                    err_text[-400:].strip(),
                )
                return None

            stdout_text = self._decode_text(proc.stdout)
            scores: list[float] = []
            for line in stdout_text.splitlines():
                if "lavfi.signalstats.YAVG=" in line:
                    try:
                        scores.append(float(line.split("=", 1)[1].strip()))
                    except ValueError:
                        continue
            return scores if scores else None
        except (subprocess.SubprocessError, OSError) as exc:
            logger.warning("Chrono motion scan error (%s) for %s: %s", "GPU" if use_gpu else "CPU", rel_path, exc)
            return None

    def _execute_single_stream_chrono(
        self,
        selected_mp4: Path,
        frame_count: int,
        peak_positions: list[int],
        out_width: int,
        out_height: int,
        rel_path: str,
        use_gpu: bool,
    ) -> bytes | None:
        work_width = max(640, out_width)
        work_height = max(360, out_height)
        median_radius = frame_count // 2

        if use_gpu:
            hw_args = [
                "-hwaccel",
                "cuda",
                "-hwaccel_output_format",
                "cuda",
                "-extra_hw_frames",
                "2",
            ]
            scale_prefix = f"scale_cuda={work_width}:{work_height}:format=nv12,hwdownload,format=nv12,format=gbrp"
        else:
            hw_args = ["-threads", "2"]
            scale_prefix = f"scale={work_width}:{work_height},format=gbrp"

        if not peak_positions:
            filter_graph = (
                f"[0:v]{scale_prefix},trim=end_frame={frame_count},setpts=N,"
                f"tmedian=radius={median_radius},"
                f"scale={out_width}:{out_height}:flags=lanczos,format=yuvj420p[out_final]"
            )
        else:
            mask_width, mask_height = 480, 270
            mask_sigma = 42
            peak_count = len(peak_positions)
            ref_split = (
                f",split={peak_count}" + "".join(f"[ref{j}]" for j in range(peak_count))
                if peak_count > 1
                else "[ref0]"
            )
            fg_split = (
                f"[fg_all]split={peak_count}" + "".join(f"[fgs{j}]" for j in range(peak_count))
                if peak_count > 1
                else "[fg_all]null[fgs0]"
            )
            hp_split = (
                f",split={peak_count}" + "".join(f"[hps{j}]" for j in range(peak_count))
                if peak_count > 1
                else "[hps0]"
            )

            parts: list[str] = [
                f"[0:v]{scale_prefix},trim=end_frame={frame_count},setpts=N,split=3[fg_all][bg_all][hp_src]",
                f"[bg_all]tmedian=radius={median_radius},setpts=0,split=2[canvas0][bg_for_hp]",
                f"[bg_for_hp]scale={mask_width}:{mask_height}:flags=area,format=gbrp,gblur=sigma=1.0,split=2[bgr][bgb]",
                f"[bgb]gblur=sigma={mask_sigma}[bgl]",
                f"[bgr][bgl]blend=all_mode=grainextract{ref_split}",
                fg_split,
                f"[hp_src]scale={mask_width}:{mask_height}:flags=area,format=gbrp,gblur=sigma=1.0,split=2[hpr][hpb]",
                f"[hpb]gblur=sigma={mask_sigma}[hpl]",
                f"[hpr][hpl]blend=all_mode=grainextract{hp_split}",
            ]

            for j, pos in enumerate(peak_positions):
                parts.extend(
                    [
                        f"[fgs{j}]select='eq(n\\,{pos})',setpts=0[fg{j}]",
                        f"[hps{j}]select='eq(n\\,{pos})',setpts=0[fhp{j}]",
                        (
                            f"[fhp{j}][ref{j}]blend=all_mode=difference,"
                            r"lut='if(gt(val\,14)\,255\,0)',"
                            r"format=gray,lut='if(gt(val\,24)\,255\,0)',"
                            "erosion,dilation,dilation,dilation,dilation,"
                            "drawbox=x=0:y=ih*0.93:w=iw*0.24:h=ih*0.07:color=black:t=fill,"
                            f"gblur=sigma=2.0,scale={work_width}:{work_height}:flags=bilinear,format=gbrp[mask{j}]"
                        ),
                        f"[canvas{j}][fg{j}][mask{j}]maskedmerge[canvas{j + 1}]",
                    ]
                )

            parts.append(
                f"[canvas{peak_count}]scale={out_width}:{out_height}:flags=lanczos,format=yuvj420p[out_final]"
            )
            filter_graph = ";".join(parts)

        cmd = [
            FFMPEG_BIN,
            "-nostdin",
            *hw_args,
            "-skip_frame",
            "nokey",
            "-i",
            str(selected_mp4),
            "-an",
            "-sn",
            "-dn",
            "-filter_complex",
            filter_graph,
            "-map",
            "[out_final]",
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "3",
            "pipe:1",
        ]
        return self._run_summary_ffmpeg(cmd, rel_path, f"chrono-{'gpu' if use_gpu else 'cpu'}")

    def _is_client_disconnected(self) -> bool:
        """Non-blocking socket peek to detect if the client aborted while queued."""
        try:
            peek_bytes = self.connection.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
            return peek_bytes == b""
        except BlockingIOError:
            return False
        except (BrokenPipeError, ConnectionResetError, OSError):
            return True
        except (AttributeError, ValueError):
            return False

    def _lookup_metadata_duration(self, rel_path: str) -> float | None:
        meta_file = DATA_DIR / "metadata.json"
        try:
            if not meta_file.is_file():
                return None
            entries = json.loads(meta_file.read_text(encoding="utf-8"))
            normalized_key = rel_path.lstrip("/")
            record = entries.get(normalized_key)
            if isinstance(record, dict):
                dur = float(record.get("duration", 0))
                if dur > 0.0:
                    return dur
        except (OSError, ValueError, TypeError):
            pass
        return None

    def _probe_duration(self, target_path: Path, rel_path: str) -> float | None:
        cached_duration = self._lookup_metadata_duration(rel_path)
        if cached_duration is not None:
            return cached_duration

        cmd = [
            FFPROBE_BIN,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(target_path),
        ]
        try:
            proc = _run_subprocess(
                cmd,
                rel_path=rel_path,
                timeout=30,
            )
            if proc.returncode != 0 or not proc.stdout:
                err_text = self._decode_text(proc.stderr).strip()
                logger.error("ffprobe failed for %s (exit %d): %s", rel_path, proc.returncode, err_text[-300:])
                return None
            return float(self._decode_text(proc.stdout).strip())
        except (subprocess.SubprocessError, OSError, ValueError) as exc:
            logger.error("ffprobe duration error for %s: %s", rel_path, exc)
            return None

    def _build_indexed_chrono_timestamps(
        self,
        target_path: Path,
        duration: float,
        sample_count: int = 11,
        max_peaks: int = 5,
    ) -> list[float]:
        # Keep short clips clear of truncated trailing GOPs while preserving full range on normal clips.
        span = max(1.0, duration * 0.80) if duration <= 30.0 else duration
        pinned_ratios = self._load_sidecar_detection_ratios(
            target_path,
            duration_hint=duration,
            max_ratios=max_peaks,
        )
        if not pinned_ratios:
            return [span * (idx + 0.5) / sample_count for idx in range(sample_count)]

        if duration <= 30.0:
            pinned_timestamps = [min(span, duration * ratio) for ratio in pinned_ratios[:max_peaks]]
        else:
            pinned_timestamps = [duration * ratio for ratio in pinned_ratios[:max_peaks]]
        needed_bg = sample_count - len(pinned_timestamps)
        candidate_grid = max(23, sample_count * 2 + 1)
        uniform_candidates = [span * (idx + 0.5) / candidate_grid for idx in range(candidate_grid)]
        far_candidates = [
            cand
            for cand in uniform_candidates
            if all(abs(cand - pinned_ts) >= span * 0.03 for pinned_ts in pinned_timestamps)
        ]
        pool = far_candidates if len(far_candidates) >= needed_bg else uniform_candidates
        bg_timestamps = [pool[int(len(pool) * idx / needed_bg)] for idx in range(needed_bg)]
        return sorted(pinned_timestamps + bg_timestamps)

    def _render_indexed_chronophotograph(
        self,
        target_path: Path,
        rel_path: str,
        duration: float,
        out_width: int,
        out_height: int,
        explicit_timestamps: list[float] | None = None,
        target_count: int = 11,
        max_peaks: int = 5,
    ) -> bytes | None:
        if not explicit_timestamps and duration < 6.0:
            midpoint = duration * 0.5
            return self._decode_frame_cpu(
                target_path,
                rel_path,
                midpoint,
                f"scale={out_width}:{out_height}",
            )

        if explicit_timestamps:
            timestamps = explicit_timestamps
        else:
            effective_count = min(target_count, max(3, int(duration)))
            if effective_count % 2 == 0:
                effective_count -= 1
            effective_count = max(3, effective_count)
            effective_peaks = min(max_peaks, effective_count // 2)
            timestamps = self._build_indexed_chrono_timestamps(
                target_path,
                duration,
                sample_count=effective_count,
                max_peaks=effective_peaks,
            )
        sample_count = len(timestamps)
        if sample_count < 3:
            midpoint = timestamps[sample_count // 2] if timestamps else duration * 0.5
            return self._decode_frame_cpu(
                target_path,
                rel_path,
                midpoint,
                f"scale={out_width}:{out_height}",
            )

        median_radius = sample_count // 2
        work_width = max(640, out_width)
        work_height = max(360, out_height)
        mask_width, mask_height = 480, 270
        mask_sigma = 42

        input_args: list[str] = []
        filter_parts: list[str] = []
        bg_concat_inputs: list[str] = []

        for idx, sample_ts in enumerate(timestamps):
            input_args.extend(
                [
                    "-noaccurate_seek",
                    "-skip_frame",
                    "nokey",
                    "-ss",
                    f"{sample_ts:.3f}",
                    "-i",
                    str(target_path),
                ]
            )
            filter_parts.append(
                f"[{idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,"
                f"scale={work_width}:{work_height},format=gbrp,"
                f"split=3[fg{idx}][bg_in{idx}][hp_in{idx}]"
            )
            bg_concat_inputs.append(f"[bg_in{idx}]")

        filter_parts.append(
            f"{''.join(bg_concat_inputs)}concat=n={sample_count}:v=1:a=0,"
            f"tmedian=radius={median_radius},setpts=PTS-STARTPTS,"
            "split=2[canvas0][bg_for_hp]"
        )

        ref_outputs = "".join(f"[ref{idx}]" for idx in range(sample_count))
        filter_parts.extend(
            [
                f"[bg_for_hp]scale={mask_width}:{mask_height}:flags=area,format=gbrp,gblur=sigma=1.0,split=2[bgr][bgb]",
                f"[bgb]gblur=sigma={mask_sigma}[bgl]",
                f"[bgr][bgl]blend=all_mode=grainextract,split={sample_count}{ref_outputs}",
            ]
        )

        for idx in range(sample_count):
            filter_parts.extend(
                [
                    f"[hp_in{idx}]scale={mask_width}:{mask_height}:flags=area,format=gbrp,gblur=sigma=1.0,split=2[fr{idx}][fb{idx}]",
                    f"[fb{idx}]gblur=sigma={mask_sigma}[fl{idx}]",
                    f"[fr{idx}][fl{idx}]blend=all_mode=grainextract[fhp{idx}]",
                    (
                        f"[fhp{idx}][ref{idx}]blend=all_mode=difference,"
                        r"lut='if(gt(val\,14)\,255\,0)',"
                        r"format=gray,lut='if(gt(val\,24)\,255\,0)',"
                        "erosion,dilation,dilation,dilation,dilation,"
                        "drawbox=x=0:y=ih*0.93:w=iw*0.24:h=ih*0.07:color=black:t=fill,"
                        f"gblur=sigma=2.0,scale={work_width}:{work_height}:flags=bilinear,format=gbrp[mask{idx}]"
                    ),
                    f"[canvas{idx}][fg{idx}][mask{idx}]maskedmerge[canvas{idx + 1}]",
                ]
            )

        filter_parts.append(
            f"[canvas{sample_count}]scale={out_width}:{out_height}:flags=lanczos,format=yuvj420p[out_final]"
        )

        cmd = [
            FFMPEG_BIN,
            "-hide_banner",
            "-threads",
            "2",
            "-nostdin",
            *input_args,
            "-an",
            "-sn",
            "-dn",
            "-filter_complex",
            ";".join(filter_parts),
            "-map",
            "[out_final]",
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "3",
            "pipe:1",
        ]
        return self._run_summary_ffmpeg(cmd, rel_path, "chrono")

    def _render_filmstrip(
        self,
        target_path: Path,
        rel_path: str,
        duration: float,
        tile_count: int,
        tile_width: int,
        tile_height: int,
        bundle: Fmp4SliceBundle | None = None,
        temp_dir: Path | None = None,
    ) -> bytes | None:
        if bundle is not None and temp_dir is not None and len(bundle.fragments) >= tile_count:
            strip_mp4 = _write_concat_fmp4(
                bundle.init_bytes,
                bundle.fragments[:tile_count],
                temp_dir / "filmstrip.mp4",
            )
            gpu_bytes = self._execute_single_stream_filmstrip(
                strip_mp4,
                tile_count,
                tile_width,
                tile_height,
                rel_path,
                use_gpu=True,
            )
            if gpu_bytes is not None:
                return gpu_bytes
            return self._execute_single_stream_filmstrip(
                strip_mp4,
                tile_count,
                tile_width,
                tile_height,
                rel_path,
                use_gpu=False,
            )

        input_args: list[str] = []
        filter_parts: list[str] = []
        concat_inputs: list[str] = []

        for idx in range(tile_count):
            sample_ts = 0.0 if duration < 1.0 else duration * (idx + 0.5) / tile_count
            input_args.extend(
                [
                    "-noaccurate_seek",
                    "-skip_frame",
                    "nokey",
                    "-ss",
                    f"{sample_ts:.3f}",
                    "-i",
                    str(target_path),
                ]
            )
            filter_parts.append(
                f"[{idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale={tile_width}:{tile_height}[v{idx}]"
            )
            concat_inputs.append(f"[v{idx}]")

        filter_parts.append(
            f"{''.join(concat_inputs)}concat=n={tile_count}:v=1:a=0,tile={tile_count}x1:padding=0:margin=0[out]"
        )

        cmd = [
            FFMPEG_BIN,
            "-hide_banner",
            "-threads",
            "2",
            "-nostdin",
            *input_args,
            "-an",
            "-sn",
            "-dn",
            "-filter_complex",
            ";".join(filter_parts),
            "-map",
            "[out]",
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "4",
            "pipe:1",
        ]
        return self._run_summary_ffmpeg(cmd, rel_path, "filmstrip")

    def _execute_single_stream_filmstrip(
        self,
        strip_mp4: Path,
        tile_count: int,
        tile_width: int,
        tile_height: int,
        rel_path: str,
        use_gpu: bool,
    ) -> bytes | None:
        if use_gpu:
            hw_args = [
                "-hwaccel",
                "cuda",
                "-hwaccel_output_format",
                "cuda",
                "-extra_hw_frames",
                "2",
            ]
            scale_expr = f"scale_cuda={tile_width}:{tile_height}:format=nv12,hwdownload,format=nv12"
        else:
            hw_args = ["-threads", "2"]
            scale_expr = f"scale={tile_width}:{tile_height}"

        filter_graph = (
            f"[0:v]{scale_expr},trim=end_frame={tile_count},setpts=N,"
            f"tile={tile_count}x1:padding=0:margin=0,format=yuvj420p[out]"
        )
        cmd = [
            FFMPEG_BIN,
            "-nostdin",
            *hw_args,
            "-skip_frame",
            "nokey",
            "-i",
            str(strip_mp4),
            "-an",
            "-sn",
            "-dn",
            "-filter_complex",
            filter_graph,
            "-map",
            "[out]",
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "4",
            "pipe:1",
        ]
        return self._run_summary_ffmpeg(cmd, rel_path, f"filmstrip-{'gpu' if use_gpu else 'cpu'}")

    def _run_summary_ffmpeg(self, cmd: list[str], rel_path: str, mode: str) -> bytes | None:
        try:
            proc = _run_subprocess(
                cmd,
                rel_path=rel_path,
                timeout=SUMMARY_TIMEOUT,
            )
            if proc.returncode == 0 and proc.stdout:
                return proc.stdout if isinstance(proc.stdout, bytes) else proc.stdout.encode("latin1")

            err_text = self._decode_text(proc.stderr)
            logger.error(
                "FFmpeg %s summary failed for %s (exit code %d): %s",
                mode,
                rel_path,
                proc.returncode,
                err_text[-500:].strip(),
            )
            return None
        except subprocess.TimeoutExpired:
            logger.error(
                "FFmpeg %s summary timed out after %ds for %s",
                mode,
                SUMMARY_TIMEOUT,
                rel_path,
            )
            return None
        except (subprocess.SubprocessError, OSError) as exc:
            logger.error("FFmpeg %s summary process error for %s: %s", mode, rel_path, exc)
            return None

    def _send_image_response(self, jpeg_bytes: bytes, send_body: bool = True) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Content-Length", str(len(jpeg_bytes)))
        self.send_header("Cache-Control", "public, max-age=86400, immutable")
        self.end_headers()

        if send_body:
            try:
                self.wfile.write(jpeg_bytes)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def log_message(self, format: str, *args: object) -> None:
        # Suppress noisy standard HTTP access logs
        if logger.isEnabledFor(logging.DEBUG):
            logger.debug("%s - " + format, self.address_string(), *args)


def run() -> None:
    server_address = ("0.0.0.0", PORT)
    httpd = ThreadingHTTPServer(server_address, ThumbnailHandler)
    logger.info(
        "Thumbnail service listening on port %d (data: %s, ffmpeg: %s, max_concurrent_gpu: %d, max_concurrent_cpu: %d)",
        PORT,
        DATA_DIR,
        FFMPEG_BIN,
        MAX_CONCURRENT_DECODES,
        MAX_CONCURRENT_CPU_DECODES,
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    run()
