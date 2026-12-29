import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runCli, type CliIo } from "../src/cli/index.js";
import { homeNetworkList } from "../src/cli/phoneCapture.js";
import { NO_PROXY_STATUS, describeProgress, type CapturePhase, type HomeCheck } from "../src/cli/phonePage.js";
import type { FetchLike } from "../src/http/client.js";
import { fakeFetch, json, makeJwt } from "./helpers.js";

const now = Math.floor(Date.now() / 1000);
const TOKEN = makeJwt({ userId: "invented-user", iat: now, exp: now + 60 * 86400 });
const work = mkdtempSync(join(tmpdir(), "bevel-phone-test-"));
process.env.TMPDIR = work; // other test files check the shared temp folder for leftovers
after(() => rmSync(work, { recursive: true, force: true }));

describe("phone page progress", () => {
  const waiting: CapturePhase = { kind: "waiting" };
  const say = (phase: CapturePhase, proxy: Partial<typeof NO_PROXY_STATUS>, via: boolean, home?: HomeCheck) =>
    describeProgress(phase, { ...NO_PROXY_STATUS, ...proxy }, via, home).text;

  it("names the step that needs attention", () => {
    assert.match(say(waiting, {}, false, "checking"), /Checking that your phone reaches/);
    assert.match(say(waiting, {}, false, "no"), /Don’t turn the proxy on yet/);
    assert.match(say(waiting, {}, false, "yes"), /do steps 1 and 2 now/);
    assert.match(say(waiting, { proxyUsed: true, certificateRejected: true }, true), /certificate isn’t trusted/);
    assert.match(say(waiting, { certificateRejected: true, certificateTrusted: true }, true), /Now open Bevel/);
    assert.match(say(waiting, { certificateTrusted: true, bevelRequests: 2 }, true), /isn’t signed in/);
    assert.match(say(waiting, { certificateTrusted: true, bevelRequests: 2, bevelRequestsSignedIn: 1 }, true), /sign in again/);
  });

  it("asks for the proxy to be turned off only while it is on", () => {
    assert.match(say({ kind: "saved" }, {}, true), /turn the proxy off/);
    assert.match(say({ kind: "saved" }, {}, false), /remove the certificate/);
    assert.match(say({ kind: "failed", reason: "Nope." }, {}, true), /Nope\. Turn the proxy off/);
  });
});

describe("home network", () => {
  it("accepts one private network and nothing wider or public", () => {
    const home = homeNetworkList("192.168.1.0/24");
    assert.equal(home.check("192.168.1.77"), true);
    assert.equal(home.check("192.168.2.77"), false);
    for (const bad of ["0.0.0.0/0", "8.8.8.0/24", "100.64.0.0/10", "10.0.0.0/8", "192.168.1.0", "home"]) {
      assert.throws(() => homeNetworkList(bad), /private home network/, bad);
    }
  });
});

/** The whole capture through a real mitmdump, with invented tokens and nothing sent to Bevel. */
const mitmdump = process.env.BEVEL_MITMDUMP ||
  (process.env.PATH ?? "").split(":").map((dir) => join(dir, "mitmdump")).find((path) => existsSync(path));

describe("phone capture with real mitmproxy", { skip: mitmdump ? false : "mitmdump is not installed", concurrency: true }, () => {
  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  const curl = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile("curl", ["-sS", "-m", "10", ...args], (error, stdout) =>
        resolve({ code: error ? Number(error.code ?? 1) : 0, out: stdout }));
    });

  async function until<T>(what: string, check: () => Promise<T | undefined>): Promise<T> {
    for (let i = 0; i < 100; i++) {
      const value = await check();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${what}`);
  }

  async function startCapture(name: string, fetch: FetchLike, signal?: AbortSignal) {
    const port = await freePort();
    const pagePort = await freePort();
    const configDir = join(work, name, "proxy");
    const tokenFile = join(work, name, "store", "token");
    const lines: string[] = [];
    const io: CliIo = {
      out: (line) => lines.push(line), err: (line) => lines.push(line),
      lan: () => ["100.64.0.5", "192.168.1.23"], captureConfigDir: configDir, settleMs: 300, fetch, signal,
    };
    process.env.BEVEL_MITMDUMP = mitmdump;
    const finished = runCli(["token", "capture", "--phone", "--phone-network", "192.168.1.0/24", "--phone-page-port", "8791",
      "--port", String(port), "--page-port", String(pagePort), "--timeout", "30", "--file", tokenFile], io);
    const direct = `http://127.0.0.1:${pagePort}`;
    const proxy = ["-x", `http://127.0.0.1:${port}`];
    const status = async (...via: string[]) => {
      const { code, out } = await curl(...via, via.length ? "http://pc.example:8791/status" : `${direct}/status`);
      return code === 0 ? JSON.parse(out) as { text: string; tone: string; probe: boolean } : undefined;
    };
    await until("the proxy", async () => lines.some((line) => line.includes("are ready")) || undefined);
    return { port, pagePort, configDir, tokenFile, lines, finished, direct, proxy, status, ca: join(configDir, "mitmproxy-ca-cert.pem") };
  }

  const CHECK = "https://api.supersethealth.com/?bevel-mcp-check=1";
  const accepts = () => fakeFetch(() => json({ moreAvailable: false, offset: 1, customJournalTypes: [] }));

  it("guides each step, saves the token, waits for the proxy to go off, then deletes its certificate", async () => {
    const bevel = accepts();
    const run = await startCapture("good", bevel.fetch);

    const page = await curl(`${run.direct}/`);
    assert.match(page.out, /value="192\.168\.1\.23"/);
    assert.ok(page.out.includes(`value="${run.port}"`));
    assert.ok(page.out.includes(`"http://192.168.1.23:${run.pagePort}"`), "the page tests the home address itself");
    assert.equal((await curl("-w", "%{http_code}", `${run.direct}/reach`)).out, "204");
    assert.match((await curl("-D", "-", `${run.direct}/bevel.mobileconfig`)).out, /application\/x-apple-aspen-config[\s\S]*com\.apple\.security\.root/);
    assert.match((await run.status())!.text, /Checking that your phone/);

    // The proxy is set, but the certificate isn't trusted.
    const before = await run.status(...run.proxy);
    assert.equal(before!.probe, true);
    assert.notEqual((await curl(...run.proxy, CHECK)).code, 0);
    await until("the certificate warning", async () => (await run.status(...run.proxy))!.tone === "bad" || undefined);

    // Trusted: the check is answered locally. Loopback services stay out of reach.
    assert.equal((await curl(...run.proxy, "--cacert", run.ca, "-w", "%{http_code}", CHECK)).out, "204");
    await until("the go-ahead", async () => /open Bevel/.test((await run.status(...run.proxy))!.text) || undefined);
    const other = createHttpServer((_req, res) => res.end("private")).listen(0, "127.0.0.1");
    await once(other, "listening");
    const relayed = await curl(...run.proxy, "-w", "%{http_code}", "-o", "/dev/null", `http://127.0.0.1:${(other.address() as AddressInfo).port}/`);
    other.close();
    assert.equal(relayed.out, "502", "the proxy does not relay to this computer's own services");

    // The app's request, carrying an invented token.
    await curl(...run.proxy, "--cacert", run.ca, "-H", `Authorization: Bearer ${TOKEN}`, CHECK);
    await until("the saved message", async () => /turn the proxy off/.test((await run.status(...run.proxy))!.text) || undefined);
    assert.equal(readFileSync(run.tokenFile, "utf8"), TOKEN);
    assert.equal(statSync(run.tokenFile).mode & 0o777, 0o600);
    assert.equal(bevel.calls[0]!.headers["Authorization"] ?? bevel.calls[0]!.headers["authorization"], `Bearer ${TOKEN}`);

    // Loading the page without the proxy ends the capture.
    assert.match((await run.status())!.text, /proxy is off/);
    assert.equal(await run.finished, 0, run.lines.join("\n"));
    assert.ok(!existsSync(run.configDir), "the certificate key is gone");
    assert.notEqual((await curl(`${run.direct}/`)).code, 0, "the page is stopped");
    assert.notEqual((await curl(...run.proxy, "http://example.com/")).code, 0, "the proxy is stopped");
    assert.ok(!run.lines.join("\n").includes(TOKEN.split(".")[1]!), "the token is never printed");
  });

  it("saves nothing and keeps the certificate when Bevel rejects the token", async () => {
    const run = await startCapture("rejected", fakeFetch(() => json({ error: "no" }, 401)).fetch);
    await curl(...run.proxy, "--cacert", run.ca, "-H", `Authorization: Bearer ${TOKEN}`, CHECK);
    await until("the failure", async () => /didn’t work/.test((await run.status(...run.proxy))!.text) || undefined);
    await run.status();
    assert.equal(await run.finished, 1);
    assert.ok(!existsSync(run.tokenFile));
    assert.ok(existsSync(run.configDir), "a retry can reuse the certificate the phone already trusts");
  });

  it("cleans up when it is stopped early", async () => {
    const controller = new AbortController();
    const run = await startCapture("stopped", accepts().fetch, controller.signal);
    controller.abort();
    assert.equal(await run.finished, 1);
    assert.notEqual((await curl(`${run.direct}/`)).code, 0);
    assert.deepEqual(readdirSync(join(work, "stopped")), ["proxy"], "no token was stored");
  });
});
