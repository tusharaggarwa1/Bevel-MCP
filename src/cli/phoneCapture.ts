/**
 * `bevel-mcp token capture --phone`: capture for a phone on the same home network. The proxy
 * has to be reachable on the Wi-Fi itself: an iPhone with Tailscale on never reached one at a Tailscale
 * address, though it loaded a page there. Both ports answer only this computer and the given home network.
 * scripts/phone-capture.sh also publishes the page, not the proxy, on Tailscale.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { BlockList, isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactString } from "../log.js";
import { captureToken, type CaptureResult } from "./capture.js";
import { prepareIphoneProfile } from "./iphoneProfile.js";
import { lanAddresses } from "./network.js";
import { NO_PROXY_STATUS, startPhonePage, type CapturePhase, type ProxyStatus } from "./phonePage.js";

export interface PhoneCaptureOptions {
  mitmdump: string;
  tokenAddon: string;
  phoneAddon: string;
  /** Holds this capture's own certificate. Deleted once a token is saved, so it can't be reused. */
  configDir: string;
  /** The home network, such as 192.168.1.0/24. */
  homeNetwork: string;
  port: number;
  pagePort: number;
  /** The page's port when it is reached another way, such as Tailscale. */
  phonePagePort: number;
  addresses?: () => string[];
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

/** Parses a private IPv4 network. Anything wider or public is refused: this proxy is for one home. */
export function homeNetworkList(network: string): BlockList {
  const [address = "", bits = ""] = network.split("/");
  const prefix = Number(bits);
  const privateRanges = new BlockList();
  privateRanges.addSubnet("10.0.0.0", 8);
  privateRanges.addSubnet("172.16.0.0", 12);
  privateRanges.addSubnet("192.168.0.0", 16);
  if (!isIPv4(address) || !Number.isInteger(prefix) || prefix < 16 || prefix > 32 || !privateRanges.check(address)) {
    throw new Error("--phone-network must be a private home network such as 192.168.1.0/24.");
  }
  const list = new BlockList();
  list.addSubnet(address, prefix);
  return list;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function capturePhoneToken(options: PhoneCaptureOptions): Promise<void> {
  const { configDir, log } = options;
  const homeNetwork = homeNetworkList(options.homeNetwork);
  const dir = await mkdtemp(join(tmpdir(), "bevel-phone-"));
  const statusFile = join(dir, "status");
  let phase: CapturePhase = { kind: "waiting" };
  let proxy: ProxyStatus = NO_PROXY_STATUS;
  let proxyOffSeen = false;
  let failure: unknown;
  let lastHome: string | undefined;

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
      homeAddress: () => (options.addresses ?? lanAddresses)().find((address) => homeNetwork.check(address)),
      proxyPort: options.port,
      allowClient: (address) => address === "127.0.0.1" || homeNetwork.check(address),
      onOpen: () => log("Phone: the page was opened."),
      onProfile: () => log("Phone: the certificate was downloaded."),
      profile: async () => readFile(await prepareIphoneProfile(configDir)),
      state: () => ({ phase, proxy }),
      onPoll: (viaProxy, home) => {
        if (home !== lastHome && home !== "checking") {
          log(home === "yes" ? "Phone: it reaches this computer over the home network." : "Phone: it can't reach this computer over the home network.");
          lastHome = home;
        }
        if (!viaProxy && (phase.kind === "saved" || phase.kind === "failed")) proxyOffSeen = true;
      },
    });
    await captureToken({
      mitmdump: options.mitmdump,
      addonPath: options.tokenAddon,
      extraArgs: [
        // Lazy: the certificate check, which the addon answers itself, opens no connection to Bevel.
        "--set", "connection_strategy=lazy", "-s", options.phoneAddon, "--set", `bevel_status_out=${statusFile}`,
        "--set", `bevel_client_network=${options.homeNetwork}`,
        "--set", `bevel_page_public_port=${options.phonePagePort}`, "--set", `bevel_page_port=${options.pagePort}`,
      ],
      configDir,
      host: "0.0.0.0", // the addon refuses clients outside the home network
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
