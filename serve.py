#!/usr/bin/env python3
"""Serve Coach Fred from this folder: python3 serve.py [port]

Loopback only; put Tailscale serve (or any HTTPS proxy) in front of it.
Sends the same headers render.yaml sets, so the service worker and PWA
updates behave the same as on the hosted site.
"""
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

HEADERS = {
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Permissions-Policy": "camera=(self), microphone=(), geolocation=(), payment=()",
}


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        for k, v in HEADERS.items():
            self.send_header(k, v)
        super().end_headers()

    def send_head(self):
        # the folder is a git checkout: never serve .git, .env or other dotfiles
        # (.well-known is the one dot-directory the site publishes)
        parts = unquote(self.path.split("?")[0].split("#")[0]).split("/")
        if any(p.startswith(".") and p != ".well-known" for p in parts if p):
            self.send_error(404)
            return None
        return super().send_head()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8096
    root = Path(__file__).resolve().parent
    ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=str(root))).serve_forever()
