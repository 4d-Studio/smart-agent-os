#!/usr/bin/env python3
"""Read-only dashboard over the Smart Agent OS control plane. Stdlib only.

Serves the MANIFEST, per-agent status, and recent reports as a simple page.
Run: python3 serve.py  ->  http://localhost:8770
"""
from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

PORT = int(os.environ.get("SMART_OS_DASHBOARD_PORT", "8770"))


def home() -> Path:
    return Path(os.path.expanduser(os.environ.get("SMART_OS_HOME", "~/.smart-os"))).resolve()


def _read_json(p: Path, default):
    try:
        return json.loads(p.read_text())
    except Exception:
        return default


def _recent_reports(limit=30):
    root = home() / "reports"
    rows = []
    if root.exists():
        for f in root.rglob("*.jsonl"):
            for line in f.read_text().splitlines():
                line = line.strip()
                if line:
                    try:
                        rows.append(json.loads(line))
                    except Exception:
                        pass
    rows.sort(key=lambda r: r.get("at", ""))
    return rows[-limit:]


def render() -> str:
    manifest = _read_json(home() / "MANIFEST.json", {"agents": {}})
    agents = manifest.get("agents", {})
    parts = ["<html><head><title>Smart Agent OS</title>",
             "<style>body{font:14px system-ui;margin:2rem;background:#0d0d0f;color:#e6e6e6}"
             "h1{font-size:18px}table{border-collapse:collapse;width:100%;margin:1rem 0}"
             "td,th{border:1px solid #2a2a30;padding:6px 10px;text-align:left}"
             ".ok{color:#5cd67a}.bad{color:#ff6b6b}.dim{color:#888}</style></head><body>"]
    parts.append(f"<h1>Smart Agent OS &middot; {len(agents)} agent(s)</h1>")
    parts.append("<table><tr><th>agent</th><th>goal</th><th>workflows</th><th>state</th><th>pass</th></tr>")
    for aid, view in agents.items():
        st = _read_json(home() / "agents" / aid / "status.json", {})
        runs, passes = st.get("runs", 0), st.get("passes", 0)
        rate = f"{100*passes//runs}%" if runs else "—"
        state = st.get("state", "?")
        cls = "bad" if state == "invalid" else "ok"
        wfs = ", ".join(w["id"] for w in view.get("workflows", []))
        goal = view.get("goal", {}).get("statement", "")
        parts.append(f"<tr><td>{aid}</td><td class=dim>{goal}</td><td>{wfs}</td>"
                     f"<td class={cls}>{state}</td><td>{rate}</td></tr>")
    parts.append("</table>")

    parts.append("<h1>Recent reports</h1><table><tr><th>at</th><th>agent</th><th>workflow</th><th>type</th><th>status</th><th>text</th></tr>")
    for r in reversed(_recent_reports()):
        cls = "ok" if r.get("status") == "success" else "bad"
        txt = (r.get("text", "") or "").splitlines()
        first = txt[0][:120] if txt else ""
        parts.append(f"<tr><td class=dim>{r.get('at','')}</td><td>{r.get('agent','')}</td>"
                     f"<td>{r.get('workflow','')}</td><td>{r.get('type','')}</td>"
                     f"<td class={cls}>{r.get('status','')}</td><td class=dim>{first}</td></tr>")
    parts.append("</table></body></html>")
    return "".join(parts)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path == "/api/manifest":
            body = json.dumps(_read_json(home() / "MANIFEST.json", {})).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.end_headers(); self.wfile.write(body); return
        body = render().encode()
        self.send_response(200); self.send_header("Content-Type", "text/html")
        self.end_headers(); self.wfile.write(body)

    def log_message(self, format, *args):  # noqa: A002 — quiet
        pass


if __name__ == "__main__":
    print(f"Smart Agent OS dashboard -> http://localhost:{PORT}  (home={home()})")
    HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
