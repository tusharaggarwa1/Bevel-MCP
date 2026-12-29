"""Tests for capture/phone_capture.py (needs mitmproxy). Run: python test/python/test_phone_capture.py"""
import asyncio
import json
import os
import stat
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "capture"))
from mitmproxy.test import taddons, tflow  # noqa: E402

import phone_capture as pc  # noqa: E402

out = os.path.join(tempfile.mkdtemp(), "status")
addon = pc.PhoneCapture()


def status():
    return json.load(open(out))


def request(host, path="/", scheme="https", port=443, headers=()):
    flow = tflow.tflow()
    flow.request.scheme, flow.request.host, flow.request.port, flow.request.path = scheme, host, port, path
    for name, value in headers:
        flow.request.headers[name] = value
    addon.request(flow)
    return flow


def connect(host, port):
    data = SimpleNamespace(server=SimpleNamespace(address=(host, port), error=None))
    asyncio.run(addon.server_connect(data))
    return data.server


with taddons.context(addon) as tctx:
    tctx.configure(addon, bevel_status_out=out, bevel_page_public_port=8791, bevel_page_port=18791, bevel_client_network="192.168.1.0/24")

    def client(address):
        return SimpleNamespace(id=address, peername=(address, 5000), error=None)

    for outside in ("192.168.2.7", "100.64.0.9", "8.8.8.8", "172.17.0.2"):
        stranger = client(outside)
        addon.client_connected(stranger)
        assert stranger.error, f"{outside} is not on the home network"
        addon.client_disconnected(stranger)
    phone = client("192.168.1.50")
    addon.client_connected(phone)
    assert phone.error is None
    assert status()["openConnections"] == 1 and not status()["proxyUsed"]

    addon.tls_failed_client(SimpleNamespace(conn=SimpleNamespace(sni="example.com")))
    assert not status()["certificateRejected"], "other hosts say nothing about our certificate"
    addon.tls_failed_client(SimpleNamespace(conn=SimpleNamespace(sni=pc.BEVEL_HOST)))
    assert status()["certificateRejected"]

    flow = request(pc.BEVEL_HOST, "/?bevel-mcp-check=1")
    assert flow.response.status_code == 204, "the check is answered here and never reaches Bevel"
    assert status()["certificateTrusted"] and status()["bevelRequests"] == 0

    assert request(pc.BEVEL_HOST, "/api/x").response is None
    request(pc.BEVEL_HOST, "/api/x", headers=[("Authorization", "Bearer invented")])
    assert (status()["bevelRequests"], status()["bevelRequestsSignedIn"]) == (2, 1)
    assert "invented" not in open(out).read()

    page = request("pc.example", scheme="http", port=8791)
    assert page.request.headers[pc.VIA_HEADER] == "1"
    assert pc.VIA_HEADER not in request("example.com", scheme="http", port=80).request.headers
    assert status()["proxyUsed"]

    assert connect("pc.example", 8791).address == ("127.0.0.1", 18791), "the page is served from this computer"
    assert connect("192.168.1.23", 18791).address == ("127.0.0.1", 18791)
    for private in ("127.0.0.1", "localhost", "192.168.1.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "::1"):
        assert connect(private, 22).error, f"{private} must not be relayed"
    assert connect("93.184.215.14", 443).error is None

    addon.client_disconnected(phone)
    assert status()["openConnections"] == 0

assert stat.S_IMODE(os.stat(out).st_mode) == 0o600, "owner-only file"
print("phone_capture addon: OK")
