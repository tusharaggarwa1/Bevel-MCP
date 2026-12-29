"""
Second mitmproxy addon for `bevel-mcp token capture --phone`, loaded after token_capture.py.

The phone reaches this proxy over the home network, and nobody may be at the computer to see what went
wrong. Only clients in `--set bevel_client_network` (and this computer) are accepted. This addon records which setup steps have worked in the file given by `--set bevel_status_out`:
connection counts and yes/no facts only, never hosts, headers, bodies or tokens.

It also answers the phone page's certificate check itself (nothing is sent to Bevel), routes the
phone page to this computer, and refuses to relay to loopback or private addresses, so the proxy
can't be used to reach other services on this computer or its network.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import os
import socket

from mitmproxy import ctx, http

BEVEL_HOST = "api.supersethealth.com"
CHECK_QUERY = "bevel-mcp-check"
VIA_HEADER = "x-bevel-capture-proxy"


def is_public(address: str) -> bool:
    ip = ipaddress.ip_address(address.split("%")[0])
    return ip.is_global and not ip.is_multicast


class PhoneCapture:
    def __init__(self) -> None:
        self.accepted: set[str] = set()
        self.status = {
            "openConnections": 0,
            "proxyUsed": False,
            "certificateRejected": False,
            "certificateTrusted": False,
            "bevelRequests": 0,
            "bevelRequestsSignedIn": 0,
        }

    def load(self, loader) -> None:
        loader.add_option("bevel_status_out", str, "", "File to write setup progress to")
        loader.add_option("bevel_client_network", str, "", "Only accept clients in this network, such as 192.168.1.0/24")
        loader.add_option("bevel_page_public_port", int, 0, "Port the phone uses for the setup page")
        loader.add_option("bevel_page_port", int, 0, "Loopback port the setup page listens on")

    def update(self, **changes) -> None:
        before = dict(self.status)
        self.status.update(changes)
        out = ctx.options.bevel_status_out
        if not out or self.status == before:
            return
        tmp = f"{out}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump(self.status, fh)
        os.replace(tmp, out)

    def is_page(self, port: int) -> bool:
        return port != 0 and port in (ctx.options.bevel_page_public_port, ctx.options.bevel_page_port)

    def client_connected(self, client) -> None:
        address = ipaddress.ip_address(client.peername[0].split("%")[0])
        if not address.is_loopback and address not in ipaddress.ip_network(ctx.options.bevel_client_network):
            client.error = "Not on the home network."  # mitmproxy closes the connection
            return
        self.accepted.add(client.id)
        self.update(openConnections=self.status["openConnections"] + 1)

    def client_disconnected(self, client) -> None:
        if client.id not in self.accepted:
            return
        self.accepted.remove(client.id)
        self.update(openConnections=self.status["openConnections"] - 1)

    def http_connect(self, flow: http.HTTPFlow) -> None:
        self.update(proxyUsed=True)

    def tls_failed_client(self, data) -> None:
        if data.conn.sni == BEVEL_HOST:
            self.update(certificateRejected=True)

    def request(self, flow: http.HTTPFlow) -> None:
        request = flow.request
        if request.pretty_host == BEVEL_HOST and request.scheme == "https":
            self.update(certificateTrusted=True)
            if CHECK_QUERY in request.query:
                flow.response = http.Response.make(204, b"", {"Cache-Control": "no-store"})
                return
            signed_in = "authorization" in request.headers
            self.update(
                bevelRequests=self.status["bevelRequests"] + 1,
                bevelRequestsSignedIn=self.status["bevelRequestsSignedIn"] + int(signed_in),
            )
            return
        self.update(proxyUsed=True)
        if self.is_page(request.port):
            request.headers[VIA_HEADER] = "1"

    async def server_connect(self, data) -> None:
        host, port = data.server.address[:2]
        if self.is_page(port):
            data.server.address = ("127.0.0.1", ctx.options.bevel_page_port)
            return
        try:
            found = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError:
            return  # mitmproxy reports the lookup failure itself
        if not all(is_public(entry[4][0]) for entry in found):
            data.server.error = "Private addresses are not relayed."


addons = [PhoneCapture()]
