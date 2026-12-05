"""Local web service for the RF64 marker reel.

Stdlib-only HTTP layer. Heavy work (scan, waveform, export) runs in fresh
worker processes via workers.py; this process only streams headers and
forwards bytes, so its resident memory stays flat regardless of file size.

Endpoints:
  GET  /                      single-page UI
  GET  /api/browse?path=      directory listing under REEL_ROOT
  POST /api/scan              {"path": ...}                  -> scan report
  GET  /api/peaks?path&n      waveform peak buckets
  GET  /api/preview?path      virtual RIFF/WAVE (Range aware)
  POST /api/export            start export job
  GET  /api/job?id=           job status / manifest
  GET  /api/download?path     fetch an exported file or manifest
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import rf64  # noqa: E402

APP_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.realpath(os.environ.get("REEL_ROOT", os.path.expanduser("~")))
EXPORT_ROOT = os.environ.get(
    "REEL_EXPORT", os.path.join(APP_DIR, os.pardir, "exports")
)
EXPORT_ROOT = os.path.realpath(EXPORT_ROOT)
WORK_DIR = os.path.realpath(
    os.path.join(APP_DIR, os.pardir, ".cache", "jobs")
)
MAX_INPUT = 8 * 2 ** 30
AUDIO_EXTS = (".wav", ".rf64", ".wave")
COPY_CHUNK = 1 << 20

_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()
_header_cache: dict[str, tuple[bytes, int, int]] = {}
_header_lock = threading.Lock()


def _under_root(path: str) -> bool:
    real = os.path.realpath(path)
    return real == ROOT or real.startswith(ROOT + os.sep)


def _resolve(path: str) -> str:
    if not path:
        return ROOT
    path = os.path.realpath(path)
    if not _under_root(path):
        raise PermissionError(f"路径 {path} 超出允许根目录 {ROOT}")
    return path


def _virtual_header(path: str) -> tuple[bytes, int, int]:
    """Return (wav header bytes, header length, data payload offset in
    source file). Cached; scanning is the only non-trivial cost."""
    with _header_lock:
        cached = _header_cache.get(path)
    if cached is not None:
        return cached
    res = rf64.scan(path)
    if not res.ok:
        raise rf64.RiffError(res.error or "无法生成预览头",
                             res.bad_chunk_offset or 0)
    header = rf64.virtual_wav_header(res)
    item = (header, len(header), res.data_offset)
    with _header_lock:
        _header_cache[path] = item
    return item


class Handler(BaseHTTPRequestHandler):
    server_version = "RF64Reel/1.0"

    # ------------------------------------------------------------ helpers
    def _json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _error(self, message: str, status: int = 400,
               extra: dict | None = None) -> None:
        payload = {"ok": False, "error": message}
        if extra:
            payload.update(extra)
        self._json(payload, status)

    def log_message(self, fmt: str, *args) -> None:  # quiet by default
        if os.environ.get("REEL_DEBUG"):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # ------------------------------------------------------------ routing
    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        route = parsed.path
        try:
            if route == "/":
                self._serve_index()
            elif route == "/api/browse":
                self._browse(parse_qs(parsed.query))
            elif route == "/api/peaks":
                self._peaks(parse_qs(parsed.query))
            elif route == "/api/preview":
                self._preview(parse_qs(parsed.query))
            elif route == "/api/job":
                self._job(parse_qs(parsed.query))
            elif route == "/api/download":
                self._download(parse_qs(parsed.query))
            else:
                self._error("未知路由", HTTPStatus.NOT_FOUND)
        except PermissionError as exc:
            self._error(str(exc), HTTPStatus.FORBIDDEN)
        except FileNotFoundError as exc:
            self._error(str(exc), HTTPStatus.NOT_FOUND)
        except rf64.RiffError as exc:
            self._error(str(exc), HTTPStatus.BAD_REQUEST,
                        {"bad_chunk_offset": exc.offset})
        except (ValueError, OSError) as exc:
            self._error(str(exc), HTTPStatus.BAD_REQUEST)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length else b"{}"
            payload = json.loads(raw.decode("utf-8"))
            if parsed.path == "/api/scan":
                self._scan(payload)
            elif parsed.path == "/api/export":
                self._start_export(payload)
            else:
                self._error("未知路由", HTTPStatus.NOT_FOUND)
        except json.JSONDecodeError:
            self._error("请求体不是合法 JSON")
        except PermissionError as exc:
            self._error(str(exc), HTTPStatus.FORBIDDEN)
        except rf64.RiffError as exc:
            self._error(str(exc), HTTPStatus.BAD_REQUEST,
                        {"bad_chunk_offset": exc.offset})
        except (ValueError, OSError) as exc:
            self._error(str(exc), HTTPStatus.BAD_REQUEST)

    # ------------------------------------------------------------ pages
    def _serve_index(self) -> None:
        with open(os.path.join(APP_DIR, "index.html"), "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    # ------------------------------------------------------------ browse
    def _browse(self, query: dict) -> None:
        raw = unquote(query.get("path", [""])[0])
        path = _resolve(raw or ROOT)
        if not os.path.isdir(path):
            raise FileNotFoundError(f"不是目录：{path}")
        entries = []
        with os.scandir(path) as it:
            for e in it:
                try:
                    is_dir = e.is_dir()
                    size = 0 if is_dir else e.stat().st_size
                except OSError:
                    continue
                name = e.name
                if not is_dir and not name.lower().endswith(AUDIO_EXTS):
                    continue
                if not is_dir and size > MAX_INPUT:
                    note = "超过 8GiB 上限"
                else:
                    note = ""
                entries.append({
                    "name": name,
                    "path": e.path,
                    "dir": is_dir,
                    "size": size,
                    "disabled_note": note,
                })
        entries.sort(key=lambda x: (not x["dir"], x["name"].lower()))
        self._json({
            "ok": True,
            "root": ROOT,
            "path": path,
            "parent": os.path.dirname(path) if path != ROOT else None,
            "entries": entries,
        })

    # ------------------------------------------------------------ worker
    def _run_worker(self, args: list[str], timeout: float) -> dict:
        proc = subprocess.run(
            [sys.executable, "-I", os.path.join(APP_DIR, "workers.py"), *args],
            capture_output=True, text=True, timeout=timeout,
        )
        try:
            payload = json.loads(proc.stdout.strip().splitlines()[-1])
        except (json.JSONDecodeError, IndexError):
            raise RuntimeError(
                f"worker 输出异常: {proc.stdout!r} / {proc.stderr!r}"
            )
        return payload

    def _scan(self, payload: dict) -> None:
        path = _resolve(payload["path"])
        st = os.stat(path)
        if st.st_size > MAX_INPUT:
            raise ValueError(f"文件 {st.st_size} 字节超过 8GiB 上限")
        result = self._run_worker(["scan", path], timeout=60)
        self._json(result, 200 if result.get("ok") else 422)

    def _peaks(self, query: dict) -> None:
        path = _resolve(unquote(query["path"][0]))
        buckets = int(query.get("n", ["1200"])[0])
        result = self._run_worker(["peaks", path, str(buckets)], timeout=120)
        self._json(result, 200 if result.get("ok") else 422)

    # ------------------------------------------------------------ preview
    def _preview(self, query: dict) -> None:
        path = _resolve(unquote(query["path"][0]))
        header, header_len, data_off = _virtual_header(path)
        source_size = os.path.getsize(path)
        # virtual file = replacement header + source data payload
        virtual_size = header_len + source_size - data_off

        def send_range(start: int, end: int) -> None:
            self.send_response(HTTPStatus.PARTIAL_CONTENT)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header(
                "Content-Range",
                f"bytes {start}-{end}/{virtual_size}",
            )
            self.send_header("Content-Length", str(end - start + 1))
            self.end_headers()
            remaining = end - start + 1
            with open(path, "rb") as fh:
                if start < header_len:
                    piece = header[start:min(end + 1, header_len)]
                    self.wfile.write(piece)
                    remaining -= len(piece)
                    src_pos = data_off
                else:
                    src_pos = data_off + (start - header_len)
                while remaining > 0:
                    chunk = min(COPY_CHUNK, remaining)
                    buf = os.pread(fh.fileno(), chunk, src_pos)
                    if not buf:
                        break
                    self.wfile.write(buf)
                    src_pos += len(buf)
                    remaining -= len(buf)

        range_header = self.headers.get("Range")
        if range_header:
            unit, _, spec = range_header.partition("=")
            if unit.strip() != "bytes":
                self._error("仅支持 bytes 范围", HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                return
            start_s, _, end_s = spec.partition("-")
            if start_s:
                start = int(start_s)
                end = int(end_s) if end_s else virtual_size - 1
            else:  # suffix range
                suffix = int(end_s)
                start = max(0, virtual_size - suffix)
                end = virtual_size - 1
            end = min(end, virtual_size - 1)
            if start > end or start >= virtual_size:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self.send_header("Content-Range", f"bytes */{virtual_size}")
                self.end_headers()
                return
            send_range(start, end)
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(virtual_size))
        self.end_headers()
        with open(path, "rb") as fh:
            self.wfile.write(header)
            remaining = source_size - data_off
            src_pos = data_off
            while remaining > 0:
                chunk = min(COPY_CHUNK, remaining)
                buf = os.pread(fh.fileno(), chunk, src_pos)
                if not buf:
                    break
                self.wfile.write(buf)
                src_pos += len(buf)
                remaining -= len(buf)

    # ------------------------------------------------------------ export
    def _start_export(self, payload: dict) -> None:
        path = _resolve(payload["path"])
        segments = payload.get("segments", [])
        if not 1 <= len(segments) <= 64:
            raise ValueError("拼接区间数量须在 1..64")
        norm = []
        for s in segments:
            a, b = int(s[0]), int(s[1])
            if a >= b:
                raise ValueError(f"非法半开区间 [{a}, {b})")
            norm.append([a, b])
        os.makedirs(EXPORT_ROOT, exist_ok=True)
        os.makedirs(WORK_DIR, exist_ok=True)
        job_id = uuid.uuid4().hex[:12]
        base = os.path.splitext(os.path.basename(path))[0]
        stamp = time.strftime("%Y%m%d-%H%M%S")
        out_path = os.path.join(EXPORT_ROOT, f"{base}-reel-{stamp}-{job_id}.rf64")
        manifest_path = out_path + ".manifest.json"
        scan_path = os.path.join(WORK_DIR, f"{job_id}-scan.json")
        plan_path = os.path.join(WORK_DIR, f"{job_id}-plan.json")
        log_path = os.path.join(WORK_DIR, f"{job_id}.log")
        result_path = os.path.join(WORK_DIR, f"{job_id}.result.json")

        # worker re-scans the source itself; persist only the plan context
        with open(scan_path, "w", encoding="utf-8") as fh:
            json.dump({"path": path}, fh)
        with open(plan_path, "w", encoding="utf-8") as fh:
            json.dump({"segments": norm}, fh)

        job = {
            "id": job_id,
            "source": path,
            "out_path": out_path,
            "manifest_path": manifest_path,
            "log_path": log_path,
            "result_path": result_path,
            "started": time.time(),
            "progress": 0.0,
            "status": "running",
            "error": None,
            "manifest": None,
        }
        with _jobs_lock:
            _jobs[job_id] = job

        log_fh = open(log_path, "w", encoding="utf-8")
        proc = subprocess.Popen(
            [sys.executable, "-I", os.path.join(APP_DIR, "workers.py"),
             "export", scan_path, plan_path, out_path, manifest_path],
            stdout=open(result_path, "wb"), stderr=log_fh,
            start_new_session=True,
        )
        job["proc"] = proc
        job["log_fh"] = log_fh
        threading.Thread(
            target=self._watch_job, args=(job_id,), daemon=True
        ).start()
        self._json({"ok": True, "job_id": job_id})

    def _watch_job(self, job_id: str) -> None:
        with _jobs_lock:
            job = _jobs[job_id]
            proc = job["proc"]
        rc = proc.wait()
        job["log_fh"].close()
        try:
            with open(job["result_path"], "r", encoding="utf-8") as fh:
                result = json.loads(fh.read().strip().splitlines()[-1])
        except (OSError, json.JSONDecodeError, IndexError):
            result = {"ok": False, "error": f"worker 退出码 {rc}，无结果"}
        # latest progress line (if any)
        try:
            with open(job["log_path"], "r", encoding="utf-8") as fh:
                lines = fh.readlines()
            for line in reversed(lines):
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if "progress" in rec:
                    job["progress"] = rec["progress"]
                    break
        except OSError:
            pass
        if result.get("ok"):
            job["status"] = "done"
            job["progress"] = 1.0
            job["manifest"] = result["manifest"]
        else:
            job["status"] = "failed"
            job["error"] = result.get("error", "导出失败")
            job["bad_chunk_offset"] = result.get("bad_chunk_offset", 0)
            job["partial"] = result.get("partial", False)

    def _job(self, query: dict) -> None:
        job_id = query["id"][0]
        with _jobs_lock:
            job = _jobs.get(job_id)
            if job is None:
                raise FileNotFoundError("任务不存在")
            if job["status"] == "running" and job["log_path"]:
                # live progress without touching worker memory
                try:
                    with open(job["log_path"], "r", encoding="utf-8") as fh:
                        for line in fh:
                            try:
                                rec = json.loads(line)
                            except json.JSONDecodeError:
                                continue
                            if "progress" in rec:
                                job["progress"] = rec["progress"]
                except OSError:
                    pass
            snap = {k: v for k, v in job.items()
                    if k not in ("proc", "log_fh")}
        self._json({"ok": True, "job": snap})

    def _download(self, query: dict) -> None:
        raw = unquote(query["path"][0])
        path = os.path.realpath(raw)
        if not (path == EXPORT_ROOT or path.startswith(EXPORT_ROOT + os.sep)):
            raise PermissionError("只允许下载导出目录中的文件")
        if not os.path.isfile(path):
            raise FileNotFoundError(path)
        self.send_response(200)
        ctype = ("application/json; charset=utf-8"
                 if path.endswith(".json") else "audio/x-rf64")
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(os.path.getsize(path)))
        self.send_header(
            "Content-Disposition",
            f"attachment; filename*=UTF-8''{quote(os.path.basename(path))}",
        )
        self.end_headers()
        with open(path, "rb") as fh:
            while True:
                buf = fh.read(COPY_CHUNK)
                if not buf:
                    break
                self.wfile.write(buf)


def main() -> int:
    host = os.environ.get("REEL_HOST", "127.0.0.1")
    port = int(os.environ.get("REEL_PORT", "8765"))
    os.makedirs(EXPORT_ROOT, exist_ok=True)
    os.makedirs(WORK_DIR, exist_ok=True)
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"RF64 Reel 服务已启动: http://{host}:{port}")
    print(f"浏览根目录: {ROOT}")
    print(f"导出目录:   {EXPORT_ROOT}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
