#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Repeatable real-browser button self-check for magpie-aicoding-console.

Serves the real ui/ directory from a local ThreadingHTTPServer, stubs every
/api endpoint with in-memory fixtures, and drives the page inside an iframe
sandbox="allow-scripts allow-same-origin allow-downloads" (deliberately no
allow-modals) so native confirm/prompt failures are reproducible.

Usage:
  python scripts/test-ui-buttons.py            # full coverage
  python scripts/test-ui-buttons.py --baseline # quick red-evidence subset
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

from playwright.sync_api import expect, sync_playwright  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
UI_DIR = ROOT / "ui"
def find_chrome() -> Path | None:
    explicit = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if explicit:
        return Path(explicit)
    roots = [Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "")), Path.home() / "AppData/Local/ms-playwright", Path.home() / ".cache/ms-playwright"]
    candidates = []
    for root in roots:
        if str(root) and root.is_dir():
            candidates.extend(root.glob("chromium-*/chrome-win64/chrome.exe"))
            candidates.extend(root.glob("chromium-*/chrome-linux/chrome"))
            candidates.extend(root.glob("chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium"))
    return sorted(candidates, reverse=True)[0] if candidates else None

CHROME = find_chrome()
KEY = "e2e-fixture-key"
DEFAULT_TIMEOUT_MS = 5000
CLICK_TIMEOUT_MS = 2000
ALLOW_FORMS = False

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}


def iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat()


def day_of(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000 + 8 * 3600, tz=timezone.utc).strftime("%Y-%m-%d")


class Fixture:
    """In-memory API fixture. Never reads real credentials or touches port 3528."""

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.requests: list[dict] = []
        self.reset()

    def reset(self) -> None:
        with self.lock:
            now = int(time.time() * 1000)
            self.now = now
            self.today = day_of(now)
            self.requests = []
            self.selected_site = "alpha"
            self.settings = {
                "enabled": True,
                "time": "09:00",
                "locale": "zh-CN",
                "siteEnabled": {"alpha": True, "beta": True},
                "autoRetry": {"delaysMin": [5, 15]},
                "balanceReview": {"delaysMin": [20, 60]},
            }
            self.sites = [
                {
                    "id": "alpha", "name": "Alpha 站", "origin": "https://alpha.example",
                    "protocol": "newapi", "capability": "supported-server",
                    "balancePath": "/api/user/self", "checkinPath": "/checkin",
                    "resetHour": 0, "verified": True, "scheduleNote": "fixture schedule",
                    "authKinds": ["bearer", "refresh", "cookie", "userPassword", "browserOnly"],
                    "completed": {"acc-1": self.today},
                    "lastResult": {"outcome": "success", "timestamp": now - 3600000, "message": "签到成功"},
                    "nextAt": now + 3600000, "retryAt": None, "reviewAt": now + 1200000,
                },
                {
                    "id": "beta", "name": "Beta 站", "origin": "https://beta.example",
                    "protocol": "bearer", "capability": "experimental",
                    "balancePath": "/balance", "checkinPath": "/checkin",
                    "resetHour": 0, "verified": True, "scheduleNote": "fixture schedule",
                    "authKinds": ["bearer", "browserOnly"],
                    "completed": {},
                    "lastResult": {"outcome": "already", "timestamp": now - 1800000, "message": "已签到"},
                    "nextAt": now + 7200000, "retryAt": None, "reviewAt": None,
                },
            ]
            self.accounts = [
                {
                    "id": "acc-1", "label": "甲账号", "siteId": "alpha", "group": "生产",
                    "tags": ["vip", "auto"], "note": "主账号", "enabled": True, "hasSecret": True,
                    "credentialKind": "bearer", "source": "manual", "hostAccount": False,
                    "credentialExpiresAt": now + 3 * 86400000,
                    "createdAt": iso(now - 10 * 86400000), "updatedAt": iso(now - 3600000),
                    "credentialUpdatedAt": iso(now - 86400000), "metadata": {},
                },
                {
                    "id": "acc-2", "label": "乙账号", "siteId": "alpha", "group": "测试",
                    "tags": ["auto"], "note": "", "enabled": False, "hasSecret": False,
                    "credentialKind": "cookie", "source": "browser", "hostAccount": False,
                    "credentialExpiresAt": None,
                    "createdAt": iso(now - 9 * 86400000), "updatedAt": iso(now - 7200000),
                    "credentialUpdatedAt": None, "metadata": {},
                },
                {
                    "id": "acc-3", "label": "丙账号", "siteId": "beta", "group": "生产",
                    "tags": ["vip"], "note": "宿主引用", "enabled": True, "hasSecret": True,
                    "credentialKind": "bearer", "source": "host", "hostAccount": True,
                    "credentialExpiresAt": now + 30 * 86400000,
                    "createdAt": iso(now - 8 * 86400000), "updatedAt": iso(now - 1800000),
                    "credentialUpdatedAt": iso(now - 86400000), "metadata": {},
                },
                {
                    "id": "acc-fail", "label": "失败账号", "siteId": "beta", "group": "测试",
                    "tags": [], "note": "PATCH 强制失败", "enabled": True, "hasSecret": True,
                    "credentialKind": "bearer", "source": "manual", "hostAccount": False,
                    "credentialExpiresAt": None,
                    "createdAt": iso(now - 7 * 86400000), "updatedAt": iso(now - 600000),
                    "credentialUpdatedAt": None, "metadata": {},
                },
            ]
            self.history = [
                {"siteId": "alpha", "accountId": "acc-1", "outcome": "success", "message": "签到成功", "reason": "manual", "timestamp": now - 3600000, "day": self.today},
                {"siteId": "alpha", "accountId": "acc-2", "outcome": "failed", "message": "需要登录", "reason": "manual", "timestamp": now - 7200000, "day": self.today},
                {"siteId": "beta", "accountId": "acc-3", "outcome": "already", "message": "已签到", "reason": "manual", "timestamp": now - 1800000, "day": self.today},
            ]
            self.quota = [
                {"siteId": "alpha", "accountId": "acc-1", "account": {"id": "acc-1", "username": "alpha-user"}, "day": self.today, "beforeQuota": 1000000, "afterQuota": 1500000, "usedBeforeQuota": 0, "usedAfterQuota": 0, "apiStatus": "success", "timestamp": now - 3600000, "updatedAt": now - 3600000},
                {"siteId": "beta", "accountId": "acc-3", "account": {"id": "acc-3", "username": "beta-user"}, "day": self.today, "beforeQuota": 2000000, "afterQuota": 2500000, "usedBeforeQuota": 0, "usedAfterQuota": 0, "apiStatus": "already", "timestamp": now - 1800000, "updatedAt": now - 1800000},
                {"siteId": "alpha", "accountId": "acc-2", "account": {"id": "acc-2", "username": "alpha-two"}, "day": self.today, "beforeQuota": None, "afterQuota": 500000, "usedBeforeQuota": None, "usedAfterQuota": None, "apiStatus": "ok", "timestamp": now - 600000, "updatedAt": now - 600000},
                {"siteId": "beta", "accountId": "acc-fail", "account": {"id": "acc-fail", "username": "fail-user"}, "day": self.today, "beforeQuota": 0, "afterQuota": 0, "usedBeforeQuota": 0, "usedAfterQuota": 0, "apiStatus": "ok", "timestamp": now - 300000, "updatedAt": now - 300000},
            ]
            self.events = [
                {"at": iso(now - 3600000), "type": "checkin", "siteId": "alpha", "accountId": "acc-1", "outcome": "success", "message": "签到成功"},
                {"at": iso(now - 1800000), "type": "checkin", "siteId": "beta", "accountId": "acc-3", "outcome": "already", "message": "已签到"},
            ]
            self.extra_history = [
                {"siteId": "alpha", "accountId": "acc-1", "outcome": "success", "message": "扩展历史 1", "reason": "auto", "timestamp": now - 86400000, "day": day_of(now - 86400000)},
                {"siteId": "beta", "accountId": "acc-3", "outcome": "failed", "message": "扩展历史 2", "reason": "auto", "timestamp": now - 90000000, "day": day_of(now - 90000000)},
                {"siteId": "alpha", "accountId": "acc-2", "outcome": "already", "message": "扩展历史 3", "reason": "auto", "timestamp": now - 93600000, "day": day_of(now - 93600000)},
            ]
            self.import_counter = 0
            self.delay_ms = 0

    def account(self, aid: str) -> dict | None:
        return next((a for a in self.accounts if a["id"] == aid), None)

    def site(self, sid: str) -> dict | None:
        return next((s for s in self.sites if s["id"] == sid), None)

    def targets(self, body: dict) -> list[dict]:
        if body.get("accountId"):
            a = self.account(body["accountId"])
            return [a] if a else []
        if isinstance(body.get("accountIds"), list):
            return [a for a in (self.account(i) for i in body["accountIds"]) if a]
        if body.get("siteId"):
            return [a for a in self.accounts if a["siteId"] == body["siteId"] and a.get("enabled") is not False]
        return [a for a in self.accounts if a.get("enabled") is not False]

    def state_payload(self) -> dict:
        sites = []
        for s in self.sites:
            d = dict(s)
            d["accounts"] = sum(1 for a in self.accounts if a["siteId"] == s["id"])
            sites.append(d)
        return {
            "service": "aicoding-console-fixture", "version": "e2e", "instance": "e2e",
            "settings": self.settings, "selectedSiteId": self.selected_site,
            "today": self.today, "running": False, "sites": sites,
            "accounts": self.accounts, "quotaLedger": self.quota,
            "history": self.history, "events": self.events,
        }

    def handle(self, method: str, path: str, query: dict, body: dict) -> tuple[int, dict]:
        if path == "/api/ping" or path == "/api/health":
            return 200, {"ok": True, "service": "fixture"}
        if path == "/api/state" and method == "GET":
            return 200, self.state_payload()
        if path == "/api/issues" and method == "GET":
            return 200, {"issues": [], "counts": {"high": 0, "medium": 0, "low": 0, "total": 0}, "generatedAt": self.now}
        if path == "/api/report" and method == "GET":
            month = (query.get("month") or ["2026-12"])[0]
            return 200, {
                "month": month, "generatedAt": self.now, "currency": "USD",
                "totals": {"confirmedQuota": 250000, "confirmedUsd": 0.5, "reportedQuota": 0, "reportedUsd": 0,
                           "successCount": 1, "alreadyCount": 0, "failureCount": 0, "successRate": 100,
                           "activeDays": 1, "sitesActive": 1, "accountsActive": 1},
                "byDay": [{"day": "2026-12-20", "confirmedQuota": 250000, "confirmedUsd": 0.5, "reportedQuota": 0,
                           "reportedUsd": 0, "successCount": 1, "alreadyCount": 0, "failureCount": 0}],
                "bySite": [{"siteId": "alpha", "name": "Alpha 站", "confirmedQuota": 250000, "confirmedUsd": 0.5,
                            "reportedQuota": 0, "reportedUsd": 0, "successCount": 1, "alreadyCount": 0, "failureCount": 0}],
                "byAccount": [],
            }
        if path == "/api/accounts/relogin" and method == "POST":
            return 200, {"ok": True, "message": "已打开站点并读取登录态（mock）。", "accountId": body.get("accountId")}
        if path == "/api/sites" and method == "GET":
            return 200, {"sites": self.state_payload()["sites"]}
        if path == "/api/checkin" and method == "POST":
            if self.delay_ms:
                time.sleep(self.delay_ms / 1000)
            results = []
            for a in self.targets(body):
                site = self.site(a["siteId"])
                ts = int(time.time() * 1000)
                result = {"siteId": a["siteId"], "accountId": a["id"], "outcome": "success", "message": "签到成功", "timestamp": ts, "day": self.today, "account": {"id": a["id"], "username": a["label"]}}
                results.append(result)
                self.history.insert(0, dict(result, reason="manual"))
                if site:
                    site["completed"][a["id"]] = self.today
                    site["lastResult"] = result
                before = next((r["afterQuota"] for r in self.quota if r["accountId"] == a["id"]), 1000000)
                self.quota.insert(0, {"siteId": a["siteId"], "accountId": a["id"], "account": {"id": a["id"], "username": a["label"]}, "day": self.today, "beforeQuota": before, "afterQuota": (before or 0) + 500000, "usedBeforeQuota": 0, "usedAfterQuota": 0, "apiStatus": "success", "timestamp": ts, "updatedAt": ts})
            return 200, {"results": results, "summary": {"counts": {"success": len(results)}}}
        if path == "/api/balance" and method == "POST":
            results = []
            for a in self.targets(body):
                ts = int(time.time() * 1000)
                before = next((r["afterQuota"] for r in self.quota if r["accountId"] == a["id"]), 1000000)
                rec = {"siteId": a["siteId"], "accountId": a["id"], "account": {"id": a["id"], "username": a["label"]}, "day": self.today, "beforeQuota": before, "afterQuota": before, "usedBeforeQuota": 0, "usedAfterQuota": 0, "apiStatus": "ok", "timestamp": ts, "updatedAt": ts}
                self.quota.insert(0, rec)
                results.append({"siteId": a["siteId"], "accountId": a["id"], "outcome": "ready", "message": "余额正常", "timestamp": ts, "day": self.today})
            return 200, {"results": results, "summary": {"counts": {"ok": len(results)}}}
        if path.startswith("/api/accounts/") and method == "PATCH":
            aid = path.rsplit("/", 1)[-1]
            if aid == "acc-fail":
                return 500, {"error": "fixture forced edit failure"}
            a = self.account(aid)
            if not a:
                return 404, {"error": "unknown account"}
            for field in ("label", "group", "tags", "note", "enabled", "schedule", "retryDelaysMin"):
                if field in body:
                    a[field] = body[field]
            a["updatedAt"] = iso(int(time.time() * 1000))
            return 200, {"account": a}
        if path.startswith("/api/accounts/") and method == "DELETE":
            aid = path.rsplit("/", 1)[-1]
            before = len(self.accounts)
            self.accounts = [a for a in self.accounts if a["id"] != aid]
            return (200, {"ok": True}) if len(self.accounts) < before else (404, {"error": "unknown account"})
        if path == "/api/accounts/bulk" and method == "POST":
            action = body.get("action")
            ids = body.get("ids") or []
            if action == "delete":
                self.accounts = [a for a in self.accounts if a["id"] not in ids]
            elif action in ("enable", "disable"):
                for a in self.accounts:
                    if a["id"] in ids:
                        a["enabled"] = action == "enable"
            else:
                return 400, {"error": "unsupported bulk action"}
            return 200, {"ok": True, "processed": len(ids)}
        if path == "/api/accounts" and method == "POST":
            self.import_counter += 1
            cred = body.get("credential") or {}
            aid = f"acc-new-{self.import_counter}"
            a = {
                "id": aid, "label": body.get("label") or cred.get("username") or aid,
                "siteId": body.get("siteId") or "alpha", "group": "", "tags": [], "note": "",
                "enabled": True, "hasSecret": cred.get("kind") != "browserOnly",
                "credentialKind": cred.get("kind") or "bearer", "source": "manual", "hostAccount": False,
                "credentialExpiresAt": None, "createdAt": iso(int(time.time() * 1000)),
                "updatedAt": iso(int(time.time() * 1000)), "credentialUpdatedAt": None,
                "metadata": body.get("metadata") or {},
            }
            self.accounts.append(a)
            return 200, {"account": a}
        if path == "/api/export" and method == "GET":
            return 200, {"version": 1, "accounts": [
                {k: a.get(k) for k in ("id", "label", "siteId", "group", "tags", "note", "enabled", "credentialKind", "source", "hostAccount", "metadata")}
                for a in self.accounts
            ]}
        if path == "/api/history" and method == "GET":
            return 200, {"history": self.extra_history}
        if path == "/api/scheduler" and method == "GET":
            return 200, {"running": False, "sites": {s["id"]: {"nextAt": s.get("nextAt"), "retryAt": s.get("retryAt"), "reviewAt": s.get("reviewAt")} for s in self.sites}}
        if path == "/api/scheduler/run" and method == "POST":
            return 200, {"ok": True, "running": False}
        if path == "/api/host-accounts" and method == "GET":
            return 200, {"accounts": [{"id": "host-1", "account": {"label": "宿主 Alpha", "siteId": "alpha"}}], "skipped": [{"siteId": "beta", "message": "fixture skip"}]}
        if path == "/api/host-accounts/import" and method == "POST":
            if not self.account("acc-host-1"):
                self.accounts.append({
                    "id": "acc-host-1", "label": "宿主 Alpha", "siteId": "alpha", "group": "", "tags": [], "note": "",
                    "enabled": True, "hasSecret": True, "credentialKind": "bearer", "source": "host", "hostAccount": True,
                    "credentialExpiresAt": None, "createdAt": iso(int(time.time() * 1000)), "updatedAt": iso(int(time.time() * 1000)),
                    "credentialUpdatedAt": None, "metadata": {},
                })
                return 200, {"imported": 1, "existing": 0}
            return 200, {"imported": 0, "existing": 1}
        if path == "/api/browser-accounts" and method == "GET":
            return 200, {
                "scanId": "scan-e2e",
                "accounts": [
                    {"id": "br-1", "reason": "available", "account": {"label": "浏览器 Alpha", "siteId": "alpha"}, "preview": {"uid": "u1", "email": "a@example.test", "credentialKind": "cookie", "expiresAt": iso(self.now + 7 * 86400000), "source": {"browser": "Chrome", "profile": "Default", "file": "Cookies"}}},
                    {"id": "br-2", "reason": "missing", "account": {"label": "浏览器 Beta", "siteId": "beta"}, "preview": {}},
                ],
                "skipped": [],
            }
        if path == "/api/browser-accounts/launch" and method == "POST":
            return 200, {"ok": True, "message": "已启动调试浏览器（mock）。", "endpoint": "127.0.0.1:9222", "shortcut": True}
        if path == "/api/browser-accounts/takeover" and method == "POST":
            return 200, {"ok": True, "message": "已接管 Chrome 登录态（mock）。", "copied": ["Cookies", "Login Data"]}
        if path == "/api/browser-accounts/import" and method == "POST":
            ids = body.get("ids") or []
            imported = 0
            for bid in ids:
                aid = f"acc-{bid}"
                if not self.account(aid):
                    self.accounts.append({
                        "id": aid, "label": "浏览器 Alpha" if bid == "br-1" else "浏览器 Beta",
                        "siteId": "alpha" if bid == "br-1" else "beta", "group": "", "tags": [], "note": "",
                        "enabled": True, "hasSecret": True, "credentialKind": "cookie", "source": "browser", "hostAccount": False,
                        "credentialExpiresAt": None, "createdAt": iso(int(time.time() * 1000)), "updatedAt": iso(int(time.time() * 1000)),
                        "credentialUpdatedAt": None, "metadata": {},
                    })
                    imported += 1
            return 200, {"imported": imported, "updated": 0, "existing": len(ids) - imported}
        if path.startswith("/api/sites/") and path.endswith("/select") and method == "POST":
            sid = path.split("/")[3]
            if self.site(sid):
                self.selected_site = sid
                return 200, {"ok": True}
            return 404, {"error": "unknown site"}
        if path == "/api/settings" and method == "PATCH":
            self.settings.update(body or {})
            return 200, {"ok": True, "settings": self.settings}
        return 404, {"error": f"fixture route not implemented: {method} {path}"}


class Handler(BaseHTTPRequestHandler):
    server_version = "AICodingE2E/1.0"

    def log_message(self, fmt, *args):  # noqa: D102
        pass

    def _send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin") or "null")
        self.send_header("Vary", "Origin")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, obj: dict) -> None:
        self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), MIME[".json"])

    def _read_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def _static(self, rel: str) -> None:
        if not rel or ".." in rel or "\\" in rel or rel.startswith("/"):
            self._json(404, {"error": "not found"})
            return
        file = (UI_DIR / rel).resolve()
        if not str(file).startswith(str(UI_DIR.resolve())) or not file.is_file():
            self._json(404, {"error": "not found"})
            return
        ctype = MIME.get(file.suffix.lower(), "application/octet-stream")
        self._send(200, file.read_bytes(), ctype)

    def _index(self) -> None:
        html = (UI_DIR / "index.html").read_text(encoding="utf-8")
        if 'name="acb-key"' not in html:
            html = html.replace("<head>", '<head>\n  <meta name="acb-key" content="' + KEY + '">', 1)
        self._send(200, html.encode("utf-8"), MIME[".html"])

    def _shell(self) -> None:
        sandbox = "allow-scripts allow-same-origin allow-downloads" + (" allow-forms" if ALLOW_FORMS else "")
        html = (
            '<!doctype html><html><head><meta charset="utf-8"><title>E2E Shell</title></head>'
            '<body style="margin:0">'
            '<iframe id="app-frame" src="/" sandbox="' + sandbox + '" '
            'style="width:100vw;height:100vh;border:0"></iframe>'
            '</body></html>'
        )
        self._send(200, html.encode("utf-8"), MIME[".html"])

    def _route(self, method: str) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/__shell":
            self._shell()
            return
        if path in ("/", "/index.html", "/ui/index.html"):
            self._index()
            return
        if path.startswith("/ui/"):
            self._static(path[len("/ui/"):])
            return
        if path.startswith("/api/"):
            body = self._read_body()
            fixture: Fixture = self.server.fixture  # type: ignore[attr-defined]
            with fixture.lock:
                fixture.requests.append({"method": method, "path": path, "body": body, "ts": time.time()})
            if path not in ("/api/ping", "/api/health") and self.headers.get("x-acb-key") != KEY:
                self._json(401, {"error": "invalid console key"})
                return
            with fixture.lock:
                status, obj = fixture.handle(method, path, parse_qs(parsed.query), body)
            self._json(status, obj)
            return
        self._json(404, {"error": "not found"})

    def do_GET(self):  # noqa: D102
        self._route("GET")

    def do_POST(self):  # noqa: D102
        self._route("POST")

    def do_PATCH(self):  # noqa: D102
        self._route("PATCH")

    def do_DELETE(self):  # noqa: D102
        self._route("DELETE")

    def do_HEAD(self):  # noqa: D102
        self._route("GET")

    def do_OPTIONS(self):  # noqa: D102
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin") or "null")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type, x-acb-key")
        self.send_header("Content-Length", "0")
        self.end_headers()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, fixture: Fixture):
        super().__init__(addr, Handler)
        self.fixture = fixture


# ── Playwright helpers ──────────────────────────────────────────────────────
page = None
fl = None
fixture: Fixture | None = None
base_url = ""
downloads: list = []
dialogs: list[str] = []


def get_frame():
    for f in page.frames:
        if f != page.main_frame and f.url.rstrip("/") == base_url.rstrip("/"):
            return f
    raise AssertionError("app iframe not found")


def wait_ready(timeout: float = 5.0) -> None:
    loc = fl.locator("#refresh-note")
    loc.wait_for(state="visible", timeout=int(timeout * 1000))
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        last = loc.inner_text()
        if "已同步" in last:
            return
        time.sleep(0.05)
    raise AssertionError(f"app did not reach synced state: {last!r}")


def fresh() -> None:
    fixture.reset()
    downloads.clear()
    dialogs.clear()
    page.goto(base_url + "/__shell", wait_until="domcontentloaded", timeout=DEFAULT_TIMEOUT_MS)
    wait_ready()


def goto_panel(name: str) -> None:
    fl.locator(f'[data-panel="{name}"]').click(timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator(f"#panel-{name}")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)


def ensure_open(sel: str) -> None:
    """折叠区（<details>）里的内容默认隐藏；按用户方式先展开再操作。"""
    fl.locator(sel).first.evaluate("el => { const d = el.closest('details'); if (d && !d.open) d.open = true }")


def click(sel: str) -> None:
    ensure_open(sel)
    fl.locator(sel).first.click(timeout=CLICK_TIMEOUT_MS)


def fill(sel: str, value: str) -> None:
    ensure_open(sel)
    fl.locator(sel).first.fill(value, timeout=DEFAULT_TIMEOUT_MS)


def select(sel: str, value: str) -> None:
    ensure_open(sel)
    fl.locator(sel).first.select_option(value, timeout=DEFAULT_TIMEOUT_MS)


def check(sel: str) -> None:
    ensure_open(sel)
    fl.locator(sel).first.check(timeout=DEFAULT_TIMEOUT_MS)


def uncheck(sel: str) -> None:
    ensure_open(sel)
    fl.locator(sel).first.uncheck(timeout=DEFAULT_TIMEOUT_MS)


def clear_toast() -> None:
    fl.locator("#toast").evaluate("el => { el.innerHTML = ''; el.hidden = true; }")


def wait_toast(substr: str, timeout: float = 3.0) -> None:
    expect(fl.locator("#toast")).to_contain_text(substr, timeout=int(timeout * 1000))


def wait_request(method: str, path_contains: str | None = None, body_pred=None, since: int = 0, timeout: float = 3.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        with fixture.lock:
            matches = [
                r for r in fixture.requests[since:]
                if r["method"] == method
                and (path_contains is None or path_contains in r["path"])
                and (body_pred is None or body_pred(r["body"]))
            ]
        if matches:
            return matches[-1]
        time.sleep(0.05)
    raise AssertionError(f"no {method} request matching {path_contains!r} within {timeout}s")


def assert_no_request(method: str, path_contains: str, since: int, wait: float = 0.4) -> None:
    time.sleep(wait)
    with fixture.lock:
        matches = [r for r in fixture.requests[since:] if r["method"] == method and path_contains in r["path"]]
    assert not matches, f"unexpected {method} {path_contains}: {matches}"


def action_dialog(input_value: str | None = None, confirm: bool = True, timeout: float = 2.0) -> None:
    dlg = fl.locator("#action-dialog")
    try:
        expect(dlg).to_be_visible(timeout=int(timeout * 1000))
    except Exception as exc:
        raise AssertionError("expected in-app #action-dialog; native confirm/prompt is blocked in this sandbox") from exc
    if input_value is not None:
        inp = dlg.locator("#action-input")
        expect(inp).to_be_visible(timeout=1500)
        inp.fill(input_value, timeout=1500)
    dlg.locator("#action-confirm" if confirm else "#action-cancel").click(timeout=2000)
    expect(dlg).to_be_hidden(timeout=2000)


def expect_one_download(click_fn, name_prefix: str | None = None, timeout: float = 6.0):
    downloads.clear()
    click_fn()
    deadline = time.time() + timeout
    while time.time() < deadline and not downloads:
        page.wait_for_timeout(50)
    page.wait_for_timeout(400)  # catch duplicate bindings firing a second download
    if len(downloads) != 1:
        try:
            toast_text = fl.locator("#toast").inner_text()
        except Exception:
            toast_text = "<no toast>"
        raise AssertionError(f"expected exactly 1 download, got {len(downloads)}; toast={toast_text!r}")
    d = downloads[0]
    if name_prefix:
        assert d.suggested_filename.startswith(name_prefix), f"unexpected filename {d.suggested_filename}"
    return d


def row_labels() -> list[str]:
    return fl.locator("#accounts tbody tr td:nth-child(2) b").all_inner_texts()


def select_filtered(label: str | None = None) -> None:
    if label is not None:
        fill("#account-search", label)
    check("#select-filtered")


# ── Checks ──────────────────────────────────────────────────────────────────
def t_sandbox_native_dialogs_blocked():
    fresh()
    frame = get_frame()
    dialogs.clear()
    res = frame.evaluate("() => ({ confirm: window.confirm('e2e-confirm-probe'), prompt: window.prompt('e2e-prompt-probe') })")
    assert res.get("confirm") is False, f"confirm should be blocked/false, got {res}"
    assert res.get("prompt") is None, f"prompt should be blocked/null, got {res}"


def t_sandbox_form_submit_blocked():
    fresh()
    frame = get_frame()
    fired = frame.evaluate(
        "() => new Promise(resolve => {"
        " const form = document.createElement('form');"
        " const btn = document.createElement('button'); btn.type = 'submit';"
        " let fired = false;"
        " form.addEventListener('submit', e => { e.preventDefault(); fired = true; });"
        " form.appendChild(btn); document.body.appendChild(form);"
        " btn.click();"
        " setTimeout(() => { form.remove(); resolve(fired); }, 120);"
        "})"
    )
    if ALLOW_FORMS:
        assert fired is True, f"allow-forms diagnostic mode should permit submit, fired={fired}"
    else:
        assert fired is False, f"form submit should be blocked without allow-forms, fired={fired}"


def t_row_delete_confirm():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests); clear_toast()
    click('[data-del="acc-1"]')
    action_dialog(confirm=True)
    wait_request("DELETE", "/api/accounts/acc-1", since=mark)
    wait_toast("账号已删除")
    expect(fl.locator('[data-del="acc-1"]')).to_have_count(0, timeout=DEFAULT_TIMEOUT_MS)


def t_row_delete_cancel():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests)
    click('[data-del="acc-1"]')
    action_dialog(confirm=False)
    assert_no_request("DELETE", "/api/accounts/acc-1", mark)
    expect(fl.locator('[data-del="acc-1"]')).to_have_count(1)


def t_bulk_group_dialog():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="group"]')
    action_dialog(input_value="E2E分组", confirm=True)
    wait_request("PATCH", "/api/accounts/acc-1", body_pred=lambda b: b.get("group") == "E2E分组", since=mark)
    wait_toast("已更新")
    expect(fl.locator("#accounts")).to_contain_text("E2E分组", timeout=DEFAULT_TIMEOUT_MS)


def t_bulk_group_cancel():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests)
    click('[data-bulk="group"]')
    action_dialog(input_value="不应保存", confirm=False)
    assert_no_request("PATCH", "/api/accounts/acc-1", mark)


def t_bulk_tag_dialog():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="tag"]')
    action_dialog(input_value="e2e-tag", confirm=True)
    wait_request("PATCH", "/api/accounts/acc-1", body_pred=lambda b: "e2e-tag" in (b.get("tags") or []), since=mark)
    wait_toast("已更新")


def t_overview_export_single_download():
    fresh(); goto_panel("overview")
    d = expect_one_download(lambda: click("#overview-export"), "aicoding-ledger-")
    text = d.path().read_text(encoding="utf-8")
    assert "周期" in text, "ledger CSV header missing"
    d2 = expect_one_download(lambda: click("#overview-export"), "aicoding-ledger-")
    assert "周期" in d2.path().read_text(encoding="utf-8")


def t_edit_failure_keeps_editor():
    fresh(); goto_panel("accounts")
    click('[data-account-edit="acc-fail"]')
    expect(fl.locator("#edit-panel")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    fill("#edit-label", "失败后仍应保留")
    mark = len(fixture.requests); clear_toast()
    click("#save-edit")
    wait_request("PATCH", "/api/accounts/acc-fail", since=mark)
    wait_toast("fixture forced edit failure")
    expect(fl.locator("#edit-panel")).to_be_visible(timeout=2000)
    expect(fl.locator("#edit-label")).to_have_value("失败后仍应保留", timeout=2000)


def t_navigation_six_panels():
    fresh()
    titles = {"overview": "工作空间概览", "accounts": "账号管理", "sites": "站点", "ledger": "额度账本", "history": "任务历史", "settings": "自动化设置"}
    for name, title in titles.items():
        goto_panel(name)
        expect(fl.locator("#page-title")).to_have_text(title, timeout=DEFAULT_TIMEOUT_MS)


def t_drawer_open_close_scrim():
    fresh(); goto_panel("accounts")
    click('[data-drawer-account="acc-1"]')
    expect(fl.locator("#account-drawer")).to_be_visible()
    expect(fl.locator("#drawer-scrim")).to_be_visible()
    click("#drawer-close")
    expect(fl.locator("#account-drawer")).to_be_hidden()
    expect(fl.locator("#drawer-scrim")).to_be_hidden()
    click('[data-drawer-account="acc-1"]')
    expect(fl.locator("#account-drawer")).to_be_visible()
    click("#drawer-scrim")
    expect(fl.locator("#account-drawer")).to_be_hidden()


def t_row_balance():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests); clear_toast()
    click('[data-account-balance="acc-1"]')
    wait_request("POST", "/api/balance", body_pred=lambda b: b.get("accountIds") == ["acc-1"], since=mark)
    wait_toast("刷新额度")


def t_row_checkin():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests); clear_toast()
    click('[data-account-checkin="acc-1"]')
    wait_request("POST", "/api/checkin", body_pred=lambda b: b.get("accountId") == "acc-1", since=mark)
    wait_toast("签到完成")


def t_row_toggle():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests)
    click('[data-account-toggle="acc-1"]')
    wait_request("PATCH", "/api/accounts/acc-1", body_pred=lambda b: b.get("enabled") is False, since=mark)
    expect(fl.locator('[data-account-toggle="acc-1"]')).to_have_text("启用", timeout=DEFAULT_TIMEOUT_MS)


def t_edit_save():
    fresh(); goto_panel("accounts")
    click('[data-account-edit="acc-1"]')
    expect(fl.locator("#edit-panel")).to_be_visible()
    fill("#edit-label", "甲账号改")
    fill("#edit-group", "E2E")
    fill("#edit-tags", "vip, e2e")
    fill("#edit-note", "编辑备注")
    mark = len(fixture.requests); clear_toast()
    click("#save-edit")
    wait_request("PATCH", "/api/accounts/acc-1", body_pred=lambda b: b.get("label") == "甲账号改", since=mark)
    wait_toast("账号资料已更新")
    expect(fl.locator("#edit-panel")).to_be_hidden(timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).to_contain_text("甲账号改")


def t_edit_cancel():
    fresh(); goto_panel("accounts")
    click('[data-account-edit="acc-1"]')
    expect(fl.locator("#edit-panel")).to_be_visible()
    fill("#edit-label", "不应保存")
    mark = len(fixture.requests)
    click("#edit-cancel")
    action_dialog(confirm=True)
    expect(fl.locator("#edit-panel")).to_be_hidden()
    assert_no_request("PATCH", "/api/accounts/acc-1", mark)
    expect(fl.locator("#accounts")).to_contain_text("甲账号")


def t_bulk_enable():
    fresh(); goto_panel("accounts")
    select_filtered("乙账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="enable"]')
    wait_request("POST", "/api/accounts/bulk", body_pred=lambda b: b.get("action") == "enable" and b.get("ids") == ["acc-2"], since=mark)
    wait_toast("已处理")
    expect(fl.locator("#accounts")).to_contain_text("启用")


def t_bulk_disable():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="disable"]')
    wait_request("POST", "/api/accounts/bulk", body_pred=lambda b: b.get("action") == "disable" and b.get("ids") == ["acc-1"], since=mark)
    wait_toast("已处理")
    expect(fl.locator("#accounts")).to_contain_text("停用")


def t_bulk_balance():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="balance"]')
    wait_request("POST", "/api/balance", body_pred=lambda b: b.get("accountIds") == ["acc-1"], since=mark)
    wait_toast("刷新额度")


def t_bulk_checkin():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="checkin"]')
    wait_request("POST", "/api/checkin", body_pred=lambda b: b.get("accountIds") == ["acc-1"], since=mark)
    wait_toast("签到完成")


def t_bulk_delete_dialog():
    fresh(); goto_panel("accounts")
    select_filtered("丙账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="delete"]')
    action_dialog(confirm=True)
    wait_request("POST", "/api/accounts/bulk", body_pred=lambda b: b.get("action") == "delete" and b.get("ids") == ["acc-3"], since=mark)
    wait_toast("已处理")
    expect(fl.locator('[data-del="acc-3"]')).to_have_count(0, timeout=DEFAULT_TIMEOUT_MS)


def t_ledger_export_single():
    fresh(); goto_panel("ledger")
    d = expect_one_download(lambda: click("#export-ledger"), "aicoding-ledger-")
    assert "周期" in d.path().read_text(encoding="utf-8")


def t_history_export_single():
    fresh(); goto_panel("history")
    d = expect_one_download(lambda: click("#export-history"), "aicoding-history-")
    assert "时间" in d.path().read_text(encoding="utf-8")


def t_config_export():
    fresh(); goto_panel("accounts")
    d = expect_one_download(lambda: click("#export-accounts"), "aicoding-accounts-")
    data = json.loads(d.path().read_text(encoding="utf-8"))
    assert data.get("version") == 1 and isinstance(data.get("accounts"), list)
    assert "secret" not in json.dumps(data) and "refreshToken" not in json.dumps(data)


def t_host_preview_import():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests); clear_toast()
    click("#host-preview")
    wait_request("GET", "/api/host-accounts", since=mark)
    expect(fl.locator("#host-import")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#host-preview-list")).to_contain_text("宿主 Alpha")
    mark = len(fixture.requests)
    click("#host-import")
    wait_request("POST", "/api/host-accounts/import", since=mark)
    wait_toast("宿主导入完成")
    expect(fl.locator("#accounts")).to_contain_text("宿主 Alpha", timeout=DEFAULT_TIMEOUT_MS)


def t_browser_preview_import():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests); clear_toast()
    click("#browser-preview")
    wait_request("GET", "/api/browser-accounts", since=mark)
    wait_request("POST", "/api/browser-accounts/import", body_pred=lambda b: b.get("scanId") == "scan-e2e" and "br-1" in (b.get("ids") or []), since=mark)
    wait_toast("已读取并导入")
    expect(fl.locator("#accounts")).to_contain_text("浏览器 Alpha", timeout=DEFAULT_TIMEOUT_MS)


def t_browser_launch_takeover():
    fresh(); goto_panel("accounts")
    mark = len(fixture.requests); clear_toast()
    click("#browser-launch")
    wait_request("POST", "/api/browser-accounts/launch", since=mark)
    expect(fl.locator("#browser-preview-list")).to_contain_text("已启动调试浏览器", timeout=DEFAULT_TIMEOUT_MS)
    mark = len(fixture.requests)
    click("#browser-takeover")
    wait_request("POST", "/api/browser-accounts/takeover", since=mark)
    expect(fl.locator("#browser-preview-list")).to_contain_text("已复制", timeout=DEFAULT_TIMEOUT_MS)


def t_account_search_filter():
    fresh(); goto_panel("accounts")
    fill("#account-search", "甲")
    expect(fl.locator("#accounts tbody tr")).to_have_count(1, timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).to_contain_text("甲账号")
    fill("#account-search", "")
    expect(fl.locator("#accounts tbody tr")).to_have_count(4, timeout=DEFAULT_TIMEOUT_MS)


def t_account_site_source_enabled_filters():
    fresh(); goto_panel("accounts")
    select("#account-site", "alpha")
    expect(fl.locator("#accounts tbody tr")).to_have_count(2, timeout=DEFAULT_TIMEOUT_MS)
    select("#account-site", "")
    select("#account-source", "host")
    expect(fl.locator("#accounts tbody tr")).to_have_count(1, timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).to_contain_text("丙账号")
    select("#account-source", "")
    select("#account-enabled", "false")
    expect(fl.locator("#accounts tbody tr")).to_have_count(1, timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).to_contain_text("乙账号")


def t_account_sort_select_and_header():
    fresh(); goto_panel("accounts")
    select("#account-sort", "balance")
    labels = row_labels()
    assert labels[0] == "丙账号", f"balance desc first row should be 丙账号, got {labels}"
    click('[data-sort="balance"]')
    labels = row_labels()
    assert labels[0] == "失败账号", f"balance asc first row should be 失败账号, got {labels}"


def t_quick_chips():
    fresh(); goto_panel("accounts")
    click('[data-quick="pending"]')
    expect(fl.locator("#accounts tbody tr")).to_have_count(2, timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).not_to_contain_text("甲账号")
    click('[data-quick="disabled"]')
    expect(fl.locator("#accounts tbody tr")).to_have_count(1, timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).to_contain_text("乙账号")
    click('[data-quick="all"]')
    expect(fl.locator("#accounts tbody tr")).to_have_count(4, timeout=DEFAULT_TIMEOUT_MS)


def t_facets():
    fresh(); goto_panel("accounts")
    click('[data-facet="group"][data-facet-value="生产"]')
    expect(fl.locator("#accounts tbody tr")).to_have_count(2, timeout=DEFAULT_TIMEOUT_MS)
    click('[data-facet="tag"][data-facet-value="vip"]')
    expect(fl.locator("#accounts tbody tr")).to_have_count(2, timeout=DEFAULT_TIMEOUT_MS)
    click('[data-facet="clear"]')
    expect(fl.locator("#accounts tbody tr")).to_have_count(4, timeout=DEFAULT_TIMEOUT_MS)


def t_settings_save():
    fresh(); goto_panel("settings")
    fill("#auto-time", "10:30")
    fill("#auto-retry", "5, 15")
    fill("#balance-review", "20, 60")
    select("#locale", "en")
    check("#auto-enabled")
    uncheck('[data-toggle-site="alpha"]')
    mark = len(fixture.requests); clear_toast()
    click("#save-settings")
    wait_request("PATCH", "/api/settings", body_pred=lambda b: b.get("time") == "10:30" and b.get("locale") == "en" and b.get("siteEnabled", {}).get("alpha") is False, since=mark)
    wait_toast("设置已保存")
    expect(fl.locator("#schedule-note")).to_contain_text("10:30", timeout=DEFAULT_TIMEOUT_MS)


def t_scheduler_run():
    fresh(); goto_panel("settings")
    mark = len(fixture.requests); clear_toast()
    click("#scheduler-run")
    wait_request("POST", "/api/scheduler/run", since=mark)
    wait_request("GET", "/api/scheduler", since=mark)
    wait_toast("调度已")


def t_command_palette():
    fresh()
    click("#cmd-open")
    expect(fl.locator("#cmd-layer")).to_be_visible()
    fill("#cmd-input", "账号管理")
    expect(fl.locator("#cmd-list")).to_contain_text("前往账号管理", timeout=DEFAULT_TIMEOUT_MS)
    fl.locator("#cmd-input").press("Enter")
    expect(fl.locator("#panel-accounts")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#cmd-layer")).to_be_hidden()
    fl.locator("body").press("Control+k")
    expect(fl.locator("#cmd-layer")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    fl.locator("#cmd-input").press("Escape")
    expect(fl.locator("#cmd-layer")).to_be_hidden()


def t_theme_density():
    fresh()
    select("#theme", "dark")
    assert get_frame().evaluate("() => document.documentElement.dataset.theme") == "dark"
    assert get_frame().evaluate("() => localStorage.getItem('aicoding-console.theme')") == "dark"
    select("#density", "compact")
    assert get_frame().evaluate("() => document.body.dataset.density") == "compact"
    assert get_frame().evaluate("() => localStorage.getItem('aicoding-console.density')") == "compact"


def t_topbar_refresh_checkin_balance():
    fresh()
    mark = len(fixture.requests)
    click("#refresh")
    wait_request("GET", "/api/state", since=mark)
    expect(fl.locator("#refresh-note")).to_contain_text("已同步", timeout=DEFAULT_TIMEOUT_MS)
    mark = len(fixture.requests); clear_toast()
    click("#checkin")
    wait_request("POST", "/api/checkin", body_pred=lambda b: not b.get("accountId") and not b.get("accountIds"), since=mark)
    wait_toast("签到完成")
    mark = len(fixture.requests); clear_toast()
    click("#balance")
    wait_request("POST", "/api/balance", body_pred=lambda b: not b.get("accountId") and not b.get("accountIds"), since=mark)
    wait_toast("刷新额度")


def t_menu_toggle_and_go():
    page.set_viewport_size({"width": 700, "height": 1000})
    try:
        fresh()
        click("#menu-toggle")
        expect(fl.locator("#sidebar")).to_have_class(re.compile(r"\bopen\b"), timeout=DEFAULT_TIMEOUT_MS)
        expect(fl.locator("#menu-toggle")).to_have_attribute("aria-expanded", "true")
        click('[data-panel="accounts"]')
        expect(fl.locator("#sidebar")).not_to_have_class(re.compile(r"\bopen\b"), timeout=DEFAULT_TIMEOUT_MS)
        expect(fl.locator("#menu-toggle")).to_have_attribute("aria-expanded", "false")
        expect(fl.locator("#panel-accounts")).to_be_visible()
    finally:
        page.set_viewport_size({"width": 1440, "height": 1000})
    fresh()
    click('[data-go="accounts"]')
    expect(fl.locator("#panel-accounts")).to_be_visible()


def t_site_select_and_detail_actions():
    fresh(); goto_panel("sites")
    mark = len(fixture.requests)
    click('[data-site="beta"]')
    wait_request("POST", "/api/sites/beta/select", since=mark)
    expect(fl.locator("#detail")).to_contain_text("Beta 站", timeout=DEFAULT_TIMEOUT_MS)
    mark = len(fixture.requests); clear_toast()
    click('[data-act="site-checkin"][data-site-id="beta"]')
    wait_request("POST", "/api/checkin", body_pred=lambda b: b.get("siteId") == "beta", since=mark)
    wait_toast("签到完成")
    mark = len(fixture.requests); clear_toast()
    click('[data-act="site-balance"][data-site-id="beta"]')
    wait_request("POST", "/api/balance", body_pred=lambda b: b.get("siteId") == "beta", since=mark)
    wait_toast("刷新额度")


def t_history_more():
    fresh(); goto_panel("history")
    before = fl.locator("#history-count").inner_text()
    mark = len(fixture.requests); clear_toast()
    click("#history-more")
    wait_request("GET", "/api/history", since=mark)
    wait_toast("已加载")
    expect(fl.locator("#history-count")).to_contain_text("扩展记录", timeout=DEFAULT_TIMEOUT_MS)
    assert fl.locator("#history-count").inner_text() != before


def t_overview_quick_checkin_and_expiry_banner():
    fresh(); goto_panel("overview")
    mark = len(fixture.requests); clear_toast()
    click('[data-quick-checkin="acc-3"]')
    wait_request("POST", "/api/checkin", body_pred=lambda b: b.get("accountId") == "acc-3", since=mark)
    wait_toast("签到完成")
    click('#expiry-banner [data-quick="expiring"]')
    expect(fl.locator("#panel-accounts")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator('#quick-filters [data-quick="expiring"]')).to_have_class(re.compile(r"\bactive\b"), timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).to_contain_text("甲账号")


def t_add_account_form():
    fresh(); goto_panel("accounts")
    select("#site", "alpha")
    select("#kind", "bearer")
    fill("#label", "新增账号")
    fill("#secret", "fixture-token")
    mark = len(fixture.requests); clear_toast()
    click("#save-account")
    wait_request("POST", "/api/accounts", body_pred=lambda b: b.get("label") == "新增账号", since=mark)
    expect(fl.locator("#account-status")).to_contain_text("账号已保存", timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#accounts")).to_contain_text("新增账号", timeout=DEFAULT_TIMEOUT_MS)


def t_auto_refresh_toggle():
    fresh()
    check("#auto-refresh")
    assert get_frame().evaluate("() => localStorage.getItem('aicoding-console.autoRefresh')") == "true"
    wait_toast("自动刷新")
    uncheck("#auto-refresh")
    assert get_frame().evaluate("() => localStorage.getItem('aicoding-console.autoRefresh')") == "false"


def t_keyboard_shortcuts():
    fresh()
    fl.locator("body").click()
    page.keyboard.press("/")
    expect(fl.locator("#panel-accounts")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#account-search")).to_be_focused(timeout=DEFAULT_TIMEOUT_MS)
    mark = len(fixture.requests)
    fl.locator("body").click()
    page.keyboard.press("r")
    wait_request("GET", "/api/state", since=mark)
    click('[data-drawer-account="acc-1"]')
    expect(fl.locator("#account-drawer")).to_be_visible()
    page.keyboard.press("Escape")
    expect(fl.locator("#account-drawer")).to_be_hidden()


def t_drawer_five_actions():
    fresh(); goto_panel("accounts")
    click('[data-drawer-account="acc-1"]')
    expect(fl.locator("#account-drawer")).to_be_visible()
    mark = len(fixture.requests); clear_toast()
    click('[data-drawer-act="checkin"]')
    wait_request("POST", "/api/checkin", body_pred=lambda b: b.get("accountId") == "acc-1", since=mark)
    wait_toast("签到完成")
    mark = len(fixture.requests); clear_toast()
    click('[data-drawer-act="balance"]')
    wait_request("POST", "/api/balance", body_pred=lambda b: b.get("accountIds") == ["acc-1"], since=mark)
    wait_toast("刷新额度")
    click('[data-drawer-act="edit"]')
    expect(fl.locator("#account-drawer")).to_be_hidden(timeout=DEFAULT_TIMEOUT_MS)
    expect(fl.locator("#edit-panel")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    click("#edit-cancel")
    click('[data-drawer-account="acc-1"]')
    mark = len(fixture.requests)
    click('[data-drawer-act="toggle"]')
    wait_request("PATCH", "/api/accounts/acc-1", body_pred=lambda b: b.get("enabled") is False, since=mark)
    mark = len(fixture.requests); clear_toast()
    click('[data-drawer-act="delete"]')
    action_dialog(confirm=True)
    wait_request("DELETE", "/api/accounts/acc-1", since=mark)
    wait_toast("账号已删除")
    expect(fl.locator("#account-drawer")).to_be_hidden(timeout=DEFAULT_TIMEOUT_MS)


def t_action_dialog_escape_scrim_empty():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests)
    click('[data-bulk="tag"]')
    expect(fl.locator("#action-dialog")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    page.keyboard.press("Escape")
    expect(fl.locator("#action-dialog")).to_be_hidden(timeout=DEFAULT_TIMEOUT_MS)
    assert_no_request("PATCH", "/api/accounts/acc-1", mark)
    click('[data-bulk="tag"]')
    expect(fl.locator("#action-dialog")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    fl.locator("#action-dialog").click(position={"x": 5, "y": 5})
    expect(fl.locator("#action-dialog")).to_be_hidden(timeout=DEFAULT_TIMEOUT_MS)
    assert_no_request("PATCH", "/api/accounts/acc-1", mark)
    click('[data-bulk="tag"]')
    expect(fl.locator("#action-dialog")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    fl.locator("#action-input").fill("")
    fl.locator("#action-confirm").click(timeout=CLICK_TIMEOUT_MS)
    expect(fl.locator("#action-dialog")).to_be_visible(timeout=1000)
    assert_no_request("PATCH", "/api/accounts/acc-1", mark)
    click("#action-cancel")
    expect(fl.locator("#action-dialog")).to_be_hidden(timeout=DEFAULT_TIMEOUT_MS)


def t_busy_disables_delete_launch_takeover():
    fresh(); goto_panel("accounts")
    fixture.delay_ms = 800
    try:
        clear_toast()
        click('[data-account-checkin="acc-1"]')
        expect(fl.locator('[data-del="acc-2"]')).to_be_disabled(timeout=DEFAULT_TIMEOUT_MS)
        expect(fl.locator("#browser-launch")).to_be_disabled(timeout=DEFAULT_TIMEOUT_MS)
        expect(fl.locator("#browser-takeover")).to_be_disabled(timeout=DEFAULT_TIMEOUT_MS)
        wait_toast("签到完成", timeout=5.0)
    finally:
        fixture.delay_ms = 0
    expect(fl.locator('[data-del="acc-2"]')).to_be_enabled(timeout=DEFAULT_TIMEOUT_MS)


def t_all_quick_chips():
    fresh(); goto_panel("accounts")
    expected = {"all": 4, "pending": 2, "expiring": 1, "nosecret": 1, "disabled": 1, "anomaly": 1}
    for chip, count in expected.items():
        click(f'#quick-filters [data-quick="{chip}"]')
        expect(fl.locator(f'#quick-filters [data-quick="{chip}"]')).to_have_class(re.compile(r"\bactive\b"), timeout=DEFAULT_TIMEOUT_MS)
        expect(fl.locator("#accounts tbody tr")).to_have_count(count, timeout=DEFAULT_TIMEOUT_MS)


def t_all_sort_fields():
    fresh(); goto_panel("accounts")
    for field in ("label", "site", "group", "balance", "expiry", "updated"):
        select("#account-sort", field)
        expect(fl.locator("#accounts tbody tr")).to_have_count(4, timeout=DEFAULT_TIMEOUT_MS)
        header = fl.locator(f'[data-sort="{field}"]')
        if header.count():
            expect(header).to_have_class(re.compile(r"\bactive\b"), timeout=DEFAULT_TIMEOUT_MS)


def t_empty_export_warn():
    fresh(); goto_panel("ledger")
    fill("#ledger-search", "不存在的记录")
    downloads.clear(); clear_toast()
    click("#export-ledger")
    wait_toast("当前筛选没有可导出的额度记录")
    page.wait_for_timeout(300)
    assert len(downloads) == 0, f"empty ledger export should not download, got {len(downloads)}"
    goto_panel("history")
    fill("#history-search", "不存在的记录")
    downloads.clear(); clear_toast()
    click("#export-history")
    wait_toast("当前筛选没有可导出的执行历史")
    page.wait_for_timeout(300)
    assert len(downloads) == 0, f"empty history export should not download, got {len(downloads)}"


def t_action_dialog_inert_focus_trap():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    click('[data-bulk="tag"]')
    expect(fl.locator("#action-dialog")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    assert get_frame().evaluate("() => document.querySelector('.workspace').inert === true"), "background should be inert while action dialog open"
    for _ in range(6):
        page.keyboard.press("Tab")
        inside = get_frame().evaluate("() => Boolean(document.activeElement && document.activeElement.closest('#action-dialog'))")
        assert inside, "Tab focus escaped the action dialog"
    page.keyboard.press("Escape")
    expect(fl.locator("#action-dialog")).to_be_hidden(timeout=DEFAULT_TIMEOUT_MS)
    assert get_frame().evaluate("() => document.querySelector('.workspace').inert === false"), "background inert should be cleared"


def t_runBulk_inert_preserves_selection():
    fresh(); goto_panel("accounts")
    select_filtered("甲账号")
    mark = len(fixture.requests); clear_toast()
    click('[data-bulk="delete"]')
    expect(fl.locator("#action-dialog")).to_be_visible(timeout=DEFAULT_TIMEOUT_MS)
    fl.locator('[data-select-account="acc-1"]').evaluate(
        "el => { el.checked = false; el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }"
    )
    expect(fl.locator("#selection-note")).to_contain_text("已选 1 个", timeout=1000)
    fl.locator("#action-confirm").click(timeout=CLICK_TIMEOUT_MS)
    wait_request("POST", "/api/accounts/bulk", body_pred=lambda b: b.get("action") == "delete" and b.get("ids") == ["acc-1"], since=mark)
    wait_toast("已处理 1 个账号")


def t_report_panel_export():
    fresh(); goto_panel("report")
    expect(fl.locator("#report-summary")).to_contain_text("确认奖励")
    expect(fl.locator("#report-by-day")).to_contain_text("2026-12-20")
    expect(fl.locator("#report-by-site")).to_contain_text("Alpha 站")
    expect_one_download(lambda: click("#report-export"), "aicoding-report-")


def t_settings_multi_times():
    fresh(); goto_panel("settings")
    fill("#auto-extra-times", "12:10, 20:10")
    fill("#auto-days", "1,2,3,4,5")
    uncheck("#auto-catchup")
    mark = len(fixture.requests); clear_toast()
    click("#save-settings")
    wait_request("PATCH", "/api/settings", body_pred=lambda b: b.get("times") == ["09:00", "12:10", "20:10"]
                 and b.get("days") == [1, 2, 3, 4, 5] and b.get("catchUp", {}).get("enabled") is False, since=mark)
    wait_toast("设置已保存")


def t_edit_schedule_fields():
    fresh(); goto_panel("accounts")
    click('[data-account-edit="acc-1"]')
    select("#edit-schedule-mode", "custom")
    fill("#edit-schedule-times", "12:10")
    fill("#edit-retry-delays", "5, 15")
    mark = len(fixture.requests); clear_toast()
    click("#save-edit")
    wait_request("PATCH", "/api/accounts/acc-1", body_pred=lambda b: b.get("schedule", {}).get("mode") == "custom"
                 and "12:10" in (b.get("schedule", {}).get("times") or []) and b.get("retryDelaysMin") == [5, 15], since=mark)
    wait_toast("账号资料已更新")


CHECKS = [
    ("sandbox_native_dialogs_blocked", t_sandbox_native_dialogs_blocked, {"baseline"}),
    ("sandbox_form_submit_blocked", t_sandbox_form_submit_blocked, {"baseline"}),
    ("row_delete_confirm", t_row_delete_confirm, {"baseline"}),
    ("bulk_group_dialog", t_bulk_group_dialog, {"baseline"}),
    ("overview_export_single_download", t_overview_export_single_download, {"baseline"}),
    ("edit_failure_keeps_editor", t_edit_failure_keeps_editor, {"baseline"}),
    ("navigation_six_panels", t_navigation_six_panels, set()),
    ("drawer_open_close_scrim", t_drawer_open_close_scrim, set()),
    ("row_balance", t_row_balance, set()),
    ("row_checkin", t_row_checkin, set()),
    ("row_toggle", t_row_toggle, set()),
    ("edit_save", t_edit_save, set()),
    ("edit_cancel", t_edit_cancel, set()),
    ("row_delete_cancel", t_row_delete_cancel, set()),
    ("bulk_enable", t_bulk_enable, set()),
    ("bulk_disable", t_bulk_disable, set()),
    ("bulk_tag_dialog", t_bulk_tag_dialog, set()),
    ("bulk_group_cancel", t_bulk_group_cancel, set()),
    ("bulk_balance", t_bulk_balance, set()),
    ("bulk_checkin", t_bulk_checkin, set()),
    ("bulk_delete_dialog", t_bulk_delete_dialog, set()),
    ("ledger_export_single", t_ledger_export_single, set()),
    ("history_export_single", t_history_export_single, set()),
    ("config_export", t_config_export, set()),
    ("host_preview_import", t_host_preview_import, set()),
    ("browser_preview_import", t_browser_preview_import, set()),
    ("browser_launch_takeover", t_browser_launch_takeover, set()),
    ("account_search_filter", t_account_search_filter, set()),
    ("account_site_source_enabled_filters", t_account_site_source_enabled_filters, set()),
    ("account_sort_select_and_header", t_account_sort_select_and_header, set()),
    ("quick_chips", t_quick_chips, set()),
    ("facets", t_facets, set()),
    ("settings_save", t_settings_save, set()),
    ("settings_multi_times", t_settings_multi_times, set()),
    ("report_panel_export", t_report_panel_export, set()),
    ("edit_schedule_fields", t_edit_schedule_fields, set()),
    ("scheduler_run", t_scheduler_run, set()),
    ("command_palette", t_command_palette, set()),
    ("theme_density", t_theme_density, set()),
    ("topbar_refresh_checkin_balance", t_topbar_refresh_checkin_balance, set()),
    ("menu_toggle_and_go", t_menu_toggle_and_go, set()),
    ("site_select_and_detail_actions", t_site_select_and_detail_actions, set()),
    ("history_more", t_history_more, set()),
    ("overview_quick_checkin_and_expiry_banner", t_overview_quick_checkin_and_expiry_banner, set()),
    ("add_account_form", t_add_account_form, set()),
    ("auto_refresh_toggle", t_auto_refresh_toggle, set()),
    ("keyboard_shortcuts", t_keyboard_shortcuts, set()),
    ("drawer_five_actions", t_drawer_five_actions, set()),
    ("action_dialog_escape_scrim_empty", t_action_dialog_escape_scrim_empty, set()),
    ("busy_disables_delete_launch_takeover", t_busy_disables_delete_launch_takeover, set()),
    ("all_quick_chips", t_all_quick_chips, set()),
    ("all_sort_fields", t_all_sort_fields, set()),
    ("empty_export_warn", t_empty_export_warn, set()),
    ("action_dialog_inert_focus_trap", t_action_dialog_inert_focus_trap, set()),
    ("runBulk_inert_preserves_selection", t_runBulk_inert_preserves_selection, set()),
]


def main() -> int:
    global page, fl, fixture, base_url, downloads, dialogs, ALLOW_FORMS
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", action="store_true", help="run only the quick red-evidence subset")
    parser.add_argument("--filter", default="", help="only run checks whose name contains this substring")
    parser.add_argument("--headed", action="store_true", help="run browser headed (debugging)")
    parser.add_argument("--allow-forms", action="store_true", help="diagnostic only: add allow-forms to the iframe sandbox")
    args = parser.parse_args()
    ALLOW_FORMS = args.allow_forms

    selected = [(n, f) for n, f, tags in CHECKS if (not args.baseline or "baseline" in tags) and (not args.filter or args.filter in n)]
    if not selected:
        print("no checks selected", flush=True)
        return 2

    fixture = Fixture()
    server = Server(("127.0.0.1", 0), fixture)
    port = server.server_address[1]
    base_url = f"http://127.0.0.1:{port}"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    results = []
    pw = None
    browser = None
    context = None
    try:
        pw = sync_playwright().start()
        browser = pw.chromium.launch(executable_path=str(CHROME) if CHROME else None, headless=not args.headed, args=["--disable-gpu"])
        context = browser.new_context(accept_downloads=True, viewport={"width": 1440, "height": 1000})
        context.set_default_timeout(DEFAULT_TIMEOUT_MS)
        page = context.new_page()
        page.set_default_timeout(DEFAULT_TIMEOUT_MS)
        fl = page.frame_locator("#app-frame")

        def on_dialog(d):
            dialogs.append(d.type)
            try:
                d.dismiss()
            except Exception:
                pass

        page.on("dialog", on_dialog)
        page.on("download", lambda d: downloads.append(d))

        for name, fn in selected:
            start = time.time()
            try:
                fn()
                status, detail = "PASS", ""
            except Exception as exc:
                status, detail = "FAIL", f"{type(exc).__name__}: {exc}"
            elapsed = time.time() - start
            results.append((name, status, detail, elapsed))
            line = f"[{status}] {name} ({elapsed:.2f}s)"
            if detail:
                line += f" :: {detail}"
            print(line, flush=True)
    finally:
        try:
            if context:
                context.close()
        except Exception:
            pass
        try:
            if browser:
                browser.close()
        except Exception:
            pass
        try:
            if pw:
                pw.stop()
        except Exception:
            pass
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass

    passed = sum(1 for _, s, _, _ in results if s == "PASS")
    failed = sum(1 for _, s, _, _ in results if s == "FAIL")
    print(f"\nSUMMARY: {passed}/{len(results)} PASS, {failed} FAIL", flush=True)
    if failed:
        print("FAILURES:", flush=True)
        for name, status, detail, _ in results:
            if status == "FAIL":
                print(f"  - {name}: {detail}", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
