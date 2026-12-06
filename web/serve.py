#!/usr/bin/env python3
"""本地开发服务器：为文本资源显式声明 UTF-8。
python3 -I serve.py [port]  （默认 8923）
发布到 Artifact 时骨架会自动注入 <meta charset>，此脚本仅用于本地核对。"""
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8923

UTF8_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8',
}


class Handler(SimpleHTTPRequestHandler):
    def guess_type(self, path):
        # 重写 guess_type 而非 end_headers，避免产生重复 Content-Type 头
        clean = path.split('?', 1)[0]
        for ext, ctype in UTF8_TYPES.items():
            if clean.endswith(ext):
                return ctype
        return super().guess_type(path)


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', PORT), Handler) as httpd:
        print(f'serving at http://127.0.0.1:{PORT}/index.html')
        httpd.serve_forever()
