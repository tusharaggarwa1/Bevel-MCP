/**
 * `bevel-mcp token capture --phone`: capture for a phone that reaches this computer over a private
 * network such as Tailscale. Nothing listens beyond loopback here; publishing the two ports privately
 * is up to the caller (scripts/phone-capture.sh does it with Tailscale Serve).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactString } from "../log.js";
import { captureToken, type CaptureResult } from "./capture.js";
import { prepareIphoneProfile } from "./iphoneProfile.js";
import { NO_PROXY_STATUS, startPhonePage, type CapturePhase, type ProxyStatus } from "./phonePage.js";

export interface PhoneCaptureOptions {
  mitmdump: string;
  tokenAddon: string;
  phoneAddon: string;
  /** Holds this capture's own certificate. Deleted once a token is saved, so it can't be reused. */
  configDir: string;
  /** Loopback ports. */
  port: number;
  pagePort: number;
  /** What the phone uses to reach them. */
  phoneProxy: { host: string; port: number };
  phonePagePort: number;
  timeoutMs: number;
  settleMs?: number;
  /** How long the proxy may keep passing traffic after capture while the phone's proxy is still on. */
  lingerMs?: number;
  /** Stop lingering after this long without any connection. */
  idleMs?: number;
  signal?: AbortSignal;
  log: (line: string) => void;
  /** Checks and saves the token; throws if it can't be used. */
  accept: (captured: CaptureResult) => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function capturePhoneToken(options: PhoneCaptureOptions): Promise<void> {
  const { configDir, log } = options;
  const dir = await mkdtemp(join(tmpdir(), "bevel-phone-"));
  const statusFile = join(dir, "status");
  let phase: CapturePhase = { kind: "waiting" };
  let proxy: ProxyStatus = NO_PROXY_STATUS;
  let proxyOffSeen = false;
  let failure: unknown;

  const refresh = async () => {
    const text = await readFile(statusFile, "utf8").catch(() => undefined);
    if (text === undefined) return;
    const next = JSON.parse(text) as ProxyStatus;
    if (next.proxyUsed && !proxy.proxyUsed) log("Phone: the proxy setting works.");
    if (next.certificateRejected && !proxy.certificateRejected) log("Phone: the certificate is not trusted yet.");
    if (next.certificateTrusted && !proxy.certificateTrusted) log("Phone: the certificate is trusted.");
    if (next.bevelRequests && !proxy.bevelRequests) log("Phone: the Bevel app connected.");
    proxy = next;
  };
  const watcher = setInterval(() => void refresh(), 500);

  /** Keeps the phone online until its proxy is off: the page loads directly, or everything goes quiet. */
  const waitForProxyOff = async () => {
    const deadline = Date.now() + (options.lingerMs ?? 15 * 60_000);
    let quietSince = Date.now();
    while (Date.now() < deadline && !options.signal?.aborted && !proxyOffSeen) {
      if (proxy.openConnections > 0) quietSince = Date.now();
      if (Date.now() - quietSince >= (options.idleMs ?? 60_000)) return;
      await sleep(200);
    }
    if (proxyOffSeen) await sleep(Math.min(5000, options.idleMs ?? 5000)); // let the page show the last step
  };

  let page;
  try {
    page = await startPhonePage({
      port: options.pagePort,
      proxy: options.phoneProxy,
      profile: async () => readFile(await prepareIphoneProfile(configDir)),
      state: () => ({ phase, proxy }),
      onPoll: (viaProxy) => {
        if (!viaProxy && (phase.kind === "saved" || phase.kind === "failed")) proxyOffSeen = true;
      },
    });
    await captureToken({
      mitmdump: options.mitmdump,
      addonPath: options.tokenAddon,
      extraArgs: [
        // Lazy: the certificate check, which the addon answers itself, opens no connection to Bevel.
        "--set", "connection_strategy=lazy", "-s", options.phoneAddon, "--set", `bevel_status_out=${statusFile}`,
        "--set", `bevel_page_public_port=${options.phonePagePort}`, "--set", `bevel_page_port=${options.pagePort}`,
      ],
      configDir,
      port: options.port,
      timeoutMs: options.timeoutMs,
      settleMs: options.settleMs,
      signal: options.signal,
      onReady: async () => log("The proxy and the phone page are ready. Waiting for the phone."),
      onCaptured: async (captured) => {
        phase = { kind: "checking" };
        log("Phone: a Bevel token arrived.");
        try {
          await options.accept(captured);
          phase = { kind: "saved" };
        } catch (error) {
          failure = error;
          const reason = redactString(error instanceof Error ? error.message : "The token could not be used.");
          phase = { kind: "failed", reason };
          log(reason);
        }
        await waitForProxyOff();
      },
    });
    if (failure) throw failure;
    await rm(configDir, { recursive: true, force: true });
    log("Capture finished. The proxy is stopped and its certificate key is deleted.");
  } finally {
    clearInterval(watcher);
    page?.close();
    page?.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  }
}
