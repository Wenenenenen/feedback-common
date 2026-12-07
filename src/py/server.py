#!/usr/bin/env python3
"""Minimal read-only static server for the page (standard library only).

Serves src/web/ and the sample JSON under samples/.  No uploads, no writes,
no outbound requests.  Path traversal is rejected.
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WEB = os.path.join(ROOT, "src", "web")
SAMPLES = os.path.join(ROOT, "samples")

# url prefix -> (base directory, strip prefix)
ROUTES = {
    "/samples/": SAMPLES,
}


class Handler(BaseHTTPRequestHandler):
    server_version = "opacity-microtree/1.0"

    def _resolve(self, path: str):
        path = path.split("?", 1)[0].split("#", 1)[0]
        for prefix, base in ROUTES.items():
            if path.startswith(prefix):
                rel = path[len(prefix):]
                base_dir = base
                break
        else:
            base_dir = WEB
            rel = path[1:] if path.startswith("/") else path
        if not rel:
            rel = "index.html"
        # Reject traversal and absolute escapes.
        rel = rel.replace("\x00", "")
        parts = [p for p in rel.split("/") if p]
        if any(p in ("..", ".") for p in parts):
            return None
        full = os.path.join(base_dir, *parts)
        return full

    def _send(self, status: int, body: bytes, content_type: str, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if extra:
            for key, value in extra.items():
                self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        self._serve()

    def do_HEAD(self):
        self._serve()

    def _serve(self):
        full = self._resolve(self.path or "/")
        if full is None:
            self._send(400, b"bad path", "text/plain; charset=utf-8")
            return
        if not os.path.isfile(full):
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        ctype, _ = mimetypes.guess_type(full)
        if full.endswith(".json"):
            ctype = "application/json; charset=utf-8"
        elif full.endswith(".js"):
            ctype = "text/javascript; charset=utf-8"
        elif full.endswith(".html"):
            ctype = "text/html; charset=utf-8"
        elif full.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        ctype = ctype or "application/octet-stream"
        try:
            with open(full, "rb") as handle:
                body = handle.read()
        except OSError:
            self._send(500, b"read error", "text/plain; charset=utf-8")
            return
        self._send(200, body, ctype)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="0.0.0.0")
    args = parser.parse_args(argv)
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(json.dumps({"url": f"http://localhost:{args.port}/", "root": ROOT}))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
