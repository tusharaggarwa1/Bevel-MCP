/** The web page the phone uses during `token capture --phone`: certificate, proxy values and live progress. */
import { createServer, type Server } from "node:http";

/** Written by capture/phone_capture.py. */
export interface ProxyStatus {
  openConnections: number;
  proxyUsed: boolean;
  certificateRejected: boolean;
  certificateTrusted: boolean;
  bevelRequests: number;
  bevelRequestsSignedIn: number;
}

export const NO_PROXY_STATUS: ProxyStatus = {
  openConnections: 0, proxyUsed: false, certificateRejected: false, certificateTrusted: false,
  bevelRequests: 0, bevelRequestsSignedIn: 0,
};

export type CapturePhase =
  | { kind: "waiting" }
  | { kind: "checking" }
  | { kind: "saved" }
  | { kind: "failed"; reason: string };

/** Set by capture/phone_capture.py on page requests that came through the capture proxy. */
export const VIA_HEADER = "x-bevel-capture-proxy";

export interface Progress { tone: "wait" | "good" | "bad"; text: string }

/** What to tell the person holding the phone. `viaProxy`: this page load came through the proxy. */
export function describeProgress(phase: CapturePhase, proxy: ProxyStatus, viaProxy: boolean): Progress {
  switch (phase.kind) {
    case "checking":
      return { tone: "good", text: "Got it. Checking with Bevel. Keep the proxy on for a few seconds." };
    case "failed":
      return { tone: "bad", text: `That didn’t work: ${phase.reason} ${viaProxy ? "Turn the proxy off (step 4) for now." : "The proxy is off."}` };
    case "saved":
      return viaProxy
        ? { tone: "good", text: "Bevel is connected. Now turn the proxy off (step 4)." }
        : { tone: "good", text: "All done and the proxy is off. Last thing: remove the certificate (step 5)." };
  }
  if (!viaProxy) {
    return proxy.proxyUsed
      ? { tone: "wait", text: "This page isn’t using the proxy right now. Check step 2." }
      : { tone: "wait", text: "Waiting for steps 1 and 2. This updates by itself." };
  }
  if (!proxy.certificateTrusted) {
    return proxy.certificateRejected
      ? { tone: "bad", text: "The proxy works, but the certificate isn’t trusted yet. Check both parts of step 1." }
      : { tone: "wait", text: "The proxy works. Checking the certificate…" };
  }
  if (proxy.bevelRequests === 0) return { tone: "good", text: "The proxy and certificate both work. Now open Bevel (step 3)." };
  return proxy.bevelRequestsSignedIn === 0
    ? { tone: "bad", text: "Bevel opened but isn’t signed in. Sign in to Bevel, then pull down to refresh." }
    : { tone: "wait", text: "Bevel opened, but its sign-in has run out or wasn’t recognised. Sign out of Bevel, sign in again, then open Home." };
}

export interface PhonePageOptions {
  port: number;
  /** What to type into the phone's proxy setting. */
  proxy: { host: string; port: number };
  profile: () => Promise<Buffer>;
  state: () => { phase: CapturePhase; proxy: ProxyStatus };
  /** Called whenever the page checks its progress. */
  onPoll?: (viaProxy: boolean) => void;
}

export async function startPhonePage(options: PhonePageOptions): Promise<Server> {
  const server = createServer((req, res) => {
    const send = (status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...headers });
      res.end(body);
    };
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/") return send(200, "text/html; charset=utf-8", pageHtml(options.proxy));
    if (path === "/status") {
      const viaProxy = req.headers[VIA_HEADER] !== undefined;
      options.onPoll?.(viaProxy);
      const { phase, proxy } = options.state();
      const probe = phase.kind === "waiting" && viaProxy && !proxy.certificateTrusted;
      return send(200, "application/json", JSON.stringify({ ...describeProgress(phase, proxy, viaProxy), probe }));
    }
    if (path === "/bevel.mobileconfig") {
      options.profile().then(
        (profile) => send(200, "application/x-apple-aspen-config", profile),
        () => send(503, "text/plain", "The certificate isn't ready. Reload in a moment."),
      );
      return;
    }
    send(404, "text/plain", "Not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => reject(new Error(error.code === "EADDRINUSE"
      ? "The phone page's port is in use. Choose another with --page-port."
      : "Could not start the phone page.")));
    server.listen(options.port, "127.0.0.1", resolve);
  });
  return server;
}

function pageHtml(proxy: { host: string; port: number }): string {
  const value = (label: string, text: string) =>
    `<p class="value">${label} <input readonly value="${text}" aria-label="${label}"><button type="button">Copy</button></p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Bevel</title>
<style>
:root{color-scheme:light dark}
body{font:17px/1.45 -apple-system,system-ui,sans-serif;max-width:34rem;margin:0 auto;padding:1rem 1rem 4rem}
h1{font-size:1.5rem;margin:.5rem 0}
h2{font-size:1.1rem;margin:1.75rem 0 .4rem}
#progress{position:sticky;top:0;padding:.8rem 1rem;border-radius:12px;background:#dfe7f5;color:#12233f;font-weight:600}
#progress.good{background:#d3f0da;color:#0c3b1a}
#progress.bad{background:#fbdcd6;color:#5a1408}
ul{padding-left:1.2rem;margin:.3rem 0}
li{margin:.35rem 0}
.button,button{font:inherit;font-weight:600;border:0;border-radius:10px;background:#1f5fd6;color:#fff;padding:.7rem 1rem;min-height:44px}
.button{display:inline-block;text-decoration:none;margin:.3rem 0}
.value{display:flex;align-items:center;gap:.6rem;margin:.4rem 0}
.value input{flex:1;min-width:0;font:600 1.1rem ui-monospace,monospace;padding:.6rem;border:1px solid #8886;border-radius:10px;background:transparent;color:inherit}
</style></head><body>
<h1>Connect Bevel</h1>
<div id="progress" role="status">Starting…</div>
<h2>1. Install the certificate</h2>
<ul>
<li><a class="button" href="/bevel.mobileconfig">Download certificate</a><br>Tap <b>Allow</b>.</li>
<li>Open <b>Settings</b>, tap <b>Profile Downloaded</b> near the top, then <b>Install</b>.</li>
<li>In <b>Settings › General › About › Certificate Trust Settings</b>, turn on <b>mitmproxy</b>.</li>
</ul>
<h2>2. Turn the proxy on</h2>
<ul>
<li>Stay on Wi-Fi with Tailscale on.</li>
<li>In <b>Settings › Wi-Fi</b>, tap the <b>ⓘ</b> beside your network.</li>
<li>Tap <b>Configure Proxy › Manual</b>, enter these, leave Authentication off, then tap <b>Save</b>.</li>
</ul>
${value("Server", proxy.host)}
${value("Port", String(proxy.port))}
<p>Come back here. The box at the top says if it worked.</p>
<h2>3. Open Bevel</h2>
<ul><li>Swipe Bevel closed, open it again and pull down to refresh. Then come back here.</li></ul>
<h2>4. Turn the proxy off</h2>
<ul><li>In <b>Settings › Wi-Fi › ⓘ › Configure Proxy</b>, choose <b>Off</b>, then <b>Save</b>.</li></ul>
<h2>5. Remove the certificate</h2>
<ul><li>In <b>Settings › General › VPN &amp; Device Management</b>, tap <b>Bevel Capture Certificate</b>, then <b>Remove Profile</b>.</li></ul>
<script>
const box = document.getElementById("progress");
document.querySelectorAll(".value").forEach((row) => {
  const input = row.querySelector("input"), button = row.querySelector("button");
  button.onclick = () => {
    input.focus(); input.setSelectionRange(0, input.value.length);
    button.textContent = document.execCommand("copy") ? "Copied" : "Hold to copy";
  };
});
let done = false;
async function poll() {
  try {
    const status = await (await fetch("/status", { cache: "no-store" })).json();
    box.textContent = status.text; box.className = status.tone;
    done = status.text.startsWith("All done");
    // Answered by the capture proxy itself; it only shows whether this phone trusts the certificate.
    if (status.probe) fetch("https://api.supersethealth.com/?bevel-mcp-check=1", { mode: "no-cors", cache: "no-store" }).catch(() => {});
  } catch {
    if (!done) { box.textContent = "Can’t reach your PC. Check that Tailscale is on. If the proxy is on, turn it off and check its values."; box.className = "bad"; }
  }
  setTimeout(poll, 3000);
}
poll();
</script></body></html>
`;
}
