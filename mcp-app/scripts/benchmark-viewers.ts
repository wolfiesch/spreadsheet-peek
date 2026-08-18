import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { cpus, freemem, homedir, platform, release, totalmem } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";

import { chromium, type Browser, type BrowserServer, type Page } from "playwright";
import { z } from "zod/v4";

import { loadWorkbookPreview } from "../src/workbook.js";
import type { WorkbookPreview } from "../src/types.js";

type Sample = {
  elapsedMs: number;
  backendMs?: number;
  processMs?: number;
  memoryBytes?: number;
  heapBytes?: number;
};

type Options = {
  nativeBin: string;
  nativeSourceRoot: string;
  wolfxlBin: string;
  rows: number;
  columns: number;
  coldRuns: number;
  warmRuns: number;
  warmups: number;
  timeoutMs: number;
  output: string;
  viewers: "both" | "native";
};

const NativeEventSchema = z.object({
  event: z.literal("first-frame"),
  phase: z.enum(["cold", "warm"]),
  sample: z.number().int().nonnegative(),
  elapsed_ms: z.number().nonnegative(),
});
type NativeEvent = z.infer<typeof NativeEventSchema>;
type TimedNativeEvent = NativeEvent & { wallMs: number };

const scriptPath = fileURLToPath(import.meta.url);
const appRoot = resolve(dirname(scriptPath), "..");
const repoRoot = resolve(appRoot, "..");
const options = parseOptions(process.argv.slice(2));
const runId = new Date().toISOString().replaceAll(":", "-");
// Generated fixtures are bulky and reproducible, so they stay in the ignored results directory.
// The three JSON evidence files are small and must survive a commit, so they go to a tracked directory.
const fixtureDir = resolve(join(repoRoot, "benchmarks", "results", `viewer-${runId}`));
const evidenceDir = resolve(options.output || join(repoRoot, "benchmarks", "evidence", `viewer-${runId}`));
const fixturePath = join(fixtureDir, `viewer-grid-${options.rows}x${options.columns}.csv`);
const viewerHtmlPath = join(appRoot, "dist", "viewer", "index.html");

await mkdir(fixtureDir, { recursive: true });
await mkdir(evidenceDir, { recursive: true });
await generateFixture(fixturePath, options.rows, options.columns);
const runDom = options.viewers === "both";

const domSourceFiles = await collectFiles([
  join(appRoot, "src"),
  join(appRoot, "package.json"),
  join(appRoot, "package-lock.json"),
  join(appRoot, "vite.config.ts"),
]);
const nativeSourceFiles = await collectFiles([
  join(options.nativeSourceRoot, "src"),
  join(options.nativeSourceRoot, "Cargo.toml"),
  join(options.nativeSourceRoot, "Cargo.lock"),
  join(options.nativeSourceRoot, "build.rs"),
]);
if (runDom) await assertFresh(viewerHtmlPath, domSourceFiles, "production DOM viewer");
await assertFresh(options.nativeBin, nativeSourceFiles, "release native viewer");

const fixtureHash = await sha256File(fixturePath);
const htmlHash = runDom ? await sha256File(viewerHtmlPath) : undefined;
const nativeBinaryHash = await sha256File(options.nativeBin);
const domSourceHash = runDom ? await sha256Files(domSourceFiles, appRoot) : undefined;
const nativeSourceHash = await sha256Files(nativeSourceFiles, options.nativeSourceRoot);
const domCommit = await gitHead(repoRoot);
const nativeCommit = await gitHead(options.nativeSourceRoot);
const nativeVersion = await assertNativeBuildIdentity(options.nativeBin, nativeCommit);

let httpServer: Server | undefined;
let viewerUrl = "";
if (runDom) {
  const viewerHtml = await readFile(viewerHtmlPath, "utf8");
  httpServer = createServer((request, response) => {
    if (request.url === "/viewer") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(viewerHtml);
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  const listen = Promise.withResolvers<void>();
  httpServer.once("error", listen.reject);
  httpServer.listen(0, "127.0.0.1", listen.resolve);
  await listen.promise;
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("benchmark HTTP server did not expose a TCP port");
  viewerUrl = `http://127.0.0.1:${address.port}/viewer`;
}

let browserServer: BrowserServer | undefined;
let browser: Browser | undefined;
let domCold: Sample[] | undefined;
let domWarm: Sample[] | undefined;
try {
  if (runDom) {
    browserServer = await chromium.launchServer({ headless: true });
    const browserPid = browserServer.process().pid;
    browser = await chromium.connect(browserServer.wsEndpoint());
    domCold = await measureDomCold(browser, browserPid, viewerUrl, fixturePath, options);
    domWarm = await measureDomWarm(browser, browserPid, viewerUrl, fixturePath, options);
  }
  const nativeCold = await measureNativeCold(fixturePath, options);
  const nativeWarm = await measureNativeWarm(fixturePath, options);

  const raw = {
    runId,
    samples: {
      dom: domCold && domWarm ? { cold: domCold, warm: domWarm } : undefined,
      native: { cold: nativeCold, warm: nativeWarm },
    },
  };
  const summary = {
    runId,
    scenario: {
      fixture: portablePath(fixturePath),
      fixtureSha256: fixtureHash,
      sheet: basename(fixturePath, ".csv"),
      rows: options.rows + 1,
      columns: options.columns,
      visibleCells: (options.rows + 1) * options.columns,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      viewers: options.viewers,
      meaning:
        "End-to-end local file load through first useful grid frame. DOM runs reuse a resident Chromium host; native cold runs launch a process and warm runs reopen in one retained process.",
      metricDefinitions: {
        "dom.elapsedMs":
          "Harness wall clock: wolfxl subprocess parse, host postMessage, viewer render, last expected cell attached, two animation frames.",
        "dom.backendMs": "Portion of dom.elapsedMs spent in the wolfxl CLI subprocess producing the preview payload.",
        "dom.memoryBytes": "Resident set size of the Chromium browser process tree at sample time.",
        "dom.heapBytes": "Quantized performance.memory.usedJSHeapSize inside the viewer iframe.",
        "native.cold.elapsedMs": "Harness wall clock from spawn() to the viewer's first composited frame event, including exec and dyld.",
        "native.cold.processMs": "In-process interval from viewer start to the same first frame, excluding exec and dyld.",
        "native.warm.elapsedMs":
          "In-process interval covering workbook reparse plus a synchronous Window::draw (layout, text shaping, glyph rasterization, scene build). GPU present is excluded because macOS suspends the display link for occluded windows.",
        "native.memoryBytes": "Resident set size of the viewer process tree once all expected frame events were observed.",
      },
    },
    metrics: {
      dom: domCold && domWarm ? { cold: summarize(domCold), warm: summarize(domWarm) } : undefined,
      native: { cold: summarize(nativeCold), warm: summarize(nativeWarm) },
    },
    claimWording:
      "Candidate product-path comparison only. DOM and native runtime boundaries differ: dom.elapsedMs includes compositor frames while native.warm.elapsedMs stops at scene build, and DOM parsing crosses a subprocess boundary the native viewer does not pay. Report absolutes and ratios with those caveats.",
  };
  const manifest = {
    runId,
    source: {
      dom: runDom ? { commit: domCommit, componentSha256: domSourceHash } : undefined,
      native: { commit: nativeCommit, componentSha256: nativeSourceHash, root: portablePath(options.nativeSourceRoot) },
    },
    built: {
      dom: runDom ? { path: relative(repoRoot, viewerHtmlPath), sha256: htmlHash, mode: "production" } : undefined,
      native: {
        path: portablePath(options.nativeBin),
        sha256: nativeBinaryHash,
        mode: "release",
        version: nativeVersion,
      },
    },
    fixture: { path: portablePath(fixturePath), sha256: fixtureHash, regenerable: true },
    iterations: { measuredCold: options.coldRuns, discardedWarmups: options.warmups, measuredWarm: options.warmRuns },
    timeout: { perRunMs: options.timeoutMs, overallMs: options.timeoutMs * (options.coldRuns + options.warmRuns + options.warmups + 4) },
    buildReuse: {
      reused: true,
      mechanism:
        "Benchmark consumes prebuilt artifacts after source-mtime freshness checks, verifies the native binary's embedded clean Git commit against source.native.commit, and records artifact hashes.",
    },
    cacheState: {
      ...(runDom
        ? {
            domCold: "New page and iframe in a retained Chromium process; OS file cache uncontrolled.",
            domWarm: "Same page, iframe, browser process, and OS cache retained; workbook subprocesses rerun.",
          }
        : {}),
      nativeCold: "New native process per sample; OS file cache uncontrolled.",
      nativeWarm: "Same native process retained; workbook reopened and the scene rebuilt via Window::draw; OS cache warm.",
    },
    machine: {
      platform: platform(),
      release: release(),
      cpu: cpus()[0]?.model ?? "unknown",
      logicalCpuCount: cpus().length,
      totalMemoryBytes: totalmem(),
      freeMemoryBytesAtStart: freemem(),
      node: process.version,
    },
    artifactPaths: {
      manifest: portablePath(join(evidenceDir, "manifest.json")),
      raw: portablePath(join(evidenceDir, "raw.json")),
      summary: portablePath(join(evidenceDir, "summary.json")),
    },
  };

  await writeJson(join(evidenceDir, "raw.json"), raw);
  await writeJson(join(evidenceDir, "summary.json"), summary);
  await writeJson(join(evidenceDir, "manifest.json"), manifest);
  process.stdout.write(`${JSON.stringify({ evidence: portablePath(evidenceDir), summary: summary.metrics })}\n`);
} finally {
  await browser?.close();
  await browserServer?.close();
  if (httpServer) {
    const closed = Promise.withResolvers<void>();
    httpServer.close(() => closed.resolve());
    await closed.promise;
  }
}

async function measureDomCold(
  activeBrowser: Browser,
  browserPid: number | undefined,
  viewerUrl: string,
  fixture: string,
  config: Options,
): Promise<Sample[]> {
  const samples: Sample[] = [];
  for (let index = 0; index < config.coldRuns; index += 1) {
    const started = performance.now();
    const backendStarted = performance.now();
    const preview = await loadWorkbookPreview({
      path: fixture,
      maxRows: config.rows,
      maxColumns: config.columns,
      wolfxlBin: config.wolfxlBin,
    });
    const backendMs = performance.now() - backendStarted;
    const page = await activeBrowser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await initializeHost(page, viewerUrl, preview, config.timeoutMs);
      samples.push({
        elapsedMs: performance.now() - started,
        backendMs,
        memoryBytes: await residentTreeBytes(browserPid),
        heapBytes: await domHeapBytes(page),
      });
    } finally {
      await page.close();
    }
  }
  return samples;
}

async function measureDomWarm(
  activeBrowser: Browser,
  browserPid: number | undefined,
  viewerUrl: string,
  fixture: string,
  config: Options,
): Promise<Sample[]> {
  const initialPreview = await loadWorkbookPreview({
    path: fixture,
    maxRows: config.rows,
    maxColumns: config.columns,
    wolfxlBin: config.wolfxlBin,
  });
  const page = await activeBrowser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await initializeHost(page, viewerUrl, initialPreview, config.timeoutMs);
    const samples: Sample[] = [];
    const totalRuns = config.warmups + config.warmRuns;
    for (let index = 0; index < totalRuns; index += 1) {
      const started = performance.now();
      const backendStarted = performance.now();
      const preview = await loadWorkbookPreview({
        path: fixture,
        maxRows: config.rows,
        maxColumns: config.columns,
        wolfxlBin: config.wolfxlBin,
      });
      const backendMs = performance.now() - backendStarted;
      await sendPreview(page, preview, config.timeoutMs);
      const sample = {
        elapsedMs: performance.now() - started,
        backendMs,
        memoryBytes: await residentTreeBytes(browserPid),
        heapBytes: await domHeapBytes(page),
      };
      if (index >= config.warmups) samples.push(sample);
    }
    return samples;
  } finally {
    await page.close();
  }
}

async function initializeHost(page: Page, viewerUrl: string, preview: WorkbookPreview, timeoutMs: number): Promise<void> {
  await page.setContent(hostHtml());
  await page.evaluate((value) => {
    window.__spreadsheetPeekBenchmark.preview = value;
  }, preview);
  await page.locator("#viewer").evaluate((element, src) => {
    const iframe = element as HTMLIFrameElement;
    iframe.src = src;
  }, viewerUrl);
  await waitForPreview(page, preview, timeoutMs);
}

async function sendPreview(page: Page, preview: WorkbookPreview, timeoutMs: number): Promise<void> {
  const previousCalls = await page.evaluate(() => window.__spreadsheetPeekBenchmark.toolCalls);
  await page.evaluate((value) => {
    window.__spreadsheetPeekBenchmark.preview = value;
    const iframe = document.querySelector<HTMLIFrameElement>("#viewer");
    iframe?.contentWindow?.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: {
          arguments: {
            path: value.filePath,
            sheet: value.activeSheet,
            maxRows: value.rowLimit,
            maxColumns: value.columnLimit,
          },
        },
      },
      "*",
    );
  }, preview);
  await page.waitForFunction(
    (expected) => window.__spreadsheetPeekBenchmark.toolCalls > expected,
    previousCalls,
    { timeout: timeoutMs },
  );
  await waitForPreview(page, preview, timeoutMs);
}

async function waitForPreview(page: Page, preview: WorkbookPreview, timeoutMs: number): Promise<void> {
  const expectedCells = preview.rows.reduce((sum, row) => sum + row.length, 0);
  const frame = page.frameLocator("#viewer");
  await frame.locator("h1").filter({ hasText: preview.fileName }).waitFor({ timeout: timeoutMs });
  await frame.locator(".grid td").nth(expectedCells - 1).waitFor({ timeout: timeoutMs });
  await frame.locator("body").evaluate(
    () => {
      const frame = Promise.withResolvers<void>();
      requestAnimationFrame(() => requestAnimationFrame(frame.resolve));
      return frame.promise;
    },
  );
}

async function domHeapBytes(page: Page): Promise<number | undefined> {
  return page.frameLocator("#viewer").locator("body").evaluate(() => {
    const memory = performance.memory;
    return memory && Number.isFinite(memory.usedJSHeapSize) ? memory.usedJSHeapSize : undefined;
  });
}

async function measureNativeCold(fixture: string, config: Options): Promise<Sample[]> {
  const samples: Sample[] = [];
  for (let index = 0; index < config.coldRuns; index += 1) {
    const result = await runNative(fixture, config, 0);
    const cold = result.events.find((event) => event.phase === "cold");
    if (!cold) throw new Error(`native cold run ${index + 1} did not report a cold frame`);
    samples.push({ elapsedMs: cold.wallMs, processMs: cold.elapsed_ms, memoryBytes: result.memoryBytes });
  }
  return samples;
}

async function measureNativeWarm(fixture: string, config: Options): Promise<Sample[]> {
  const warmRunCount = config.warmups + config.warmRuns;
  const result = await runNative(fixture, config, warmRunCount);
  const warm = result.events.filter((event) => event.phase === "warm");
  if (warm.length !== warmRunCount) {
    throw new Error(`native warm run reported ${warm.length} samples; expected ${warmRunCount}`);
  }
  return warm.slice(config.warmups).map((event) => ({
    elapsedMs: event.elapsed_ms,
    memoryBytes: result.memoryBytes,
  }));
}


async function runNative(
  fixture: string,
  config: Options,
  warmRuns: number,
): Promise<{ events: TimedNativeEvent[]; memoryBytes?: number }> {
  const run = Promise.withResolvers<{ events: TimedNativeEvent[]; memoryBytes?: number }>();
  const viewerArgs = [fixture, "--benchmark", "--benchmark-warm-runs", String(warmRuns)];
  const command = process.platform === "darwin" ? "script" : config.nativeBin;
  const commandArgs = process.platform === "darwin" ? ["-q", "/dev/null", config.nativeBin, ...viewerArgs] : viewerArgs;
  const spawnedAt = performance.now();
  const child = spawn(command, commandArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const events: TimedNativeEvent[] = [];
  let stderr = "";
  let stdout = "";
  let settled = false;
  const expectedEvents = warmRuns + 1;
  const timer = setTimeout(() => {
    terminateNativeProcess(child.pid, "SIGKILL");
    run.reject(new Error(`native viewer exceeded ${config.timeoutMs}ms timeout; stdout: ${stdout}; stderr: ${stderr}`));
  }, config.timeoutMs);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    try {
      const jsonStart = line.indexOf("{");
      if (jsonStart < 0) return;
      const value = NativeEventSchema.parse(JSON.parse(line.slice(jsonStart)));
      if (value.event !== "first-frame") return;
      events.push({ ...value, wallMs: performance.now() - spawnedAt });
      if (events.length !== expectedEvents || settled) return;
      settled = true;
      clearTimeout(timer);
      void residentTreeBytes(child.pid)
        .then((memoryBytes) => {
          terminateNativeProcess(child.pid, "SIGTERM");
          run.resolve({ events, memoryBytes });
        })
        .catch((error) => {
          terminateNativeProcess(child.pid, "SIGKILL");
          run.reject(error);
        });
    } catch (error) {
      stderr += `benchmark event parse error: ${error instanceof Error ? error.message : String(error)}; `;
    }
  });
  child.once("error", (error) => {
    clearTimeout(timer);
    if (!settled) run.reject(error);
  });
  child.once("exit", (code) => {
    clearTimeout(timer);
    if (!settled) {
      run.reject(new Error(`native viewer exited ${code ?? "without code"}; stdout: ${stdout}; stderr: ${stderr}`));
    }
  });
  return run.promise;
}

async function residentTreeBytes(rootPid: number | undefined): Promise<number | undefined> {
  if (!rootPid || process.platform === "win32") return undefined;
  const rss = Promise.withResolvers<number | undefined>();
  const processInfo = spawn("ps", ["-axo", "pid=,ppid=,rss="], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  processInfo.stdout.setEncoding("utf8");
  processInfo.stderr.setEncoding("utf8");
  processInfo.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  processInfo.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  processInfo.once("exit", (code) => {
    if (code !== 0) {
      rss.reject(new Error(`ps exited ${code}: ${stderr}`));
      return;
    }
    const rows = stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter((fields) => fields.length === 3 && fields.every(Number.isFinite));
    const children = new Map<number, number[]>();
    const rssByPid = new Map<number, number>();
    for (const [pid, parentPid, rssKilobytes] of rows) {
      rssByPid.set(pid, rssKilobytes);
      const siblings = children.get(parentPid) ?? [];
      siblings.push(pid);
      children.set(parentPid, siblings);
    }
    const queue = [rootPid];
    const visited = new Set<number>();
    let totalKilobytes = 0;
    while (queue.length) {
      const pid = queue.shift();
      if (pid === undefined || visited.has(pid)) continue;
      visited.add(pid);
      totalKilobytes += rssByPid.get(pid) ?? 0;
      queue.push(...(children.get(pid) ?? []));
    }
    rss.resolve(totalKilobytes * 1024);
  });
  return rss.promise;
}

function terminateNativeProcess(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(pid, signal);
  } catch {
    // The viewer may have already exited after its window closed.
  }
}

function hostHtml(): string {
  return `<!doctype html>
<html><body style="margin:0;background:#181818">
<iframe id="viewer" style="display:block;width:1280px;height:800px;border:0"></iframe>
<script>
window.__spreadsheetPeekBenchmark = { preview: null, toolCalls: 0 };
window.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.jsonrpc !== "2.0") return;
  if (message.method === "ui/initialize") {
    event.source.postMessage({
      jsonrpc: "2.0", id: message.id,
      result: {
        protocolVersion: message.params.protocolVersion,
        hostInfo: { name: "viewer-benchmark", version: "1.0.0" },
        hostCapabilities: { serverTools: {} },
        hostContext: { displayMode: "inline", platform: "desktop", containerDimensions: { width: 1280, height: 800 } }
      }
    }, "*");
    event.source.postMessage({
      jsonrpc: "2.0", method: "ui/notifications/tool-input",
      params: { arguments: {
        path: window.__spreadsheetPeekBenchmark.preview.filePath,
        sheet: window.__spreadsheetPeekBenchmark.preview.activeSheet,
        maxRows: window.__spreadsheetPeekBenchmark.preview.rowLimit,
        maxColumns: window.__spreadsheetPeekBenchmark.preview.columnLimit
      } }
    }, "*");
  }
  if (message.method === "tools/call") {
    window.__spreadsheetPeekBenchmark.toolCalls += 1;
    event.source.postMessage({
      jsonrpc: "2.0", id: message.id,
      result: { content: [{ type: "text", text: "preview loaded" }], structuredContent: window.__spreadsheetPeekBenchmark.preview }
    }, "*");
  }
});
</script></body></html>`;
}

function summarize(samples: Sample[]) {
  return {
    count: samples.length,
    elapsedMs: distribution(samples, "elapsedMs") ?? { median: Number.NaN, p95: Number.NaN },
    backendMs: distribution(samples, "backendMs"),
    processMs: distribution(samples, "processMs"),
    memoryBytes: distribution(samples, "memoryBytes"),
    heapBytes: distribution(samples, "heapBytes"),
  };
}

function distribution(samples: Sample[], field: keyof Sample): { median: number; p95: number } | undefined {
  const values = samples
    .flatMap((sample) => (sample[field] === undefined ? [] : [sample[field]]))
    .sort((left, right) => left - right);
  if (!values.length) return undefined;
  return { median: percentile(values, 0.5), p95: percentile(values, 0.95) };
}

function percentile(sorted: number[], fraction: number): number {
  if (!sorted.length) throw new Error("cannot summarize an empty sample set");
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

async function generateFixture(path: string, rows: number, columns: number): Promise<void> {
  const lines = [Array.from({ length: columns }, (_, column) => `Column ${column + 1}`).join(",")];
  for (let row = 1; row <= rows; row += 1) {
    lines.push(
      Array.from({ length: columns }, (_, column) =>
        column % 8 === 0 ? `Record ${row}-${column + 1}` : String(row * 1000 + column),
      ).join(","),
    );
  }
  await writeFile(path, `${lines.join("\n")}\n`);
}

// Collects build inputs only. Documentation and snapshot fixtures are excluded because they
// cannot change a compiled artifact, and treating them as inputs makes freshness checks lie.
async function collectFiles(paths: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const path of paths) {
    const info = await stat(path);
    if (info.isFile()) {
      if (!isBuildInput(path)) continue;
      files.push(path);
      continue;
    }
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name === "target" || entry.name === "node_modules" || entry.name === "dist") continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) files.push(...(await collectFiles([child])));
      else if (entry.isFile() && isBuildInput(child)) files.push(child);
    }
  }
  return files.sort();
}

function isBuildInput(path: string): boolean {
  return !path.endsWith(".md");
}

// Evidence files are committed, so recorded paths must not carry the operator's home directory.
function portablePath(path: string): string {
  const inRepo = relative(repoRoot, path);
  if (!inRepo.startsWith("..")) return inRepo;
  const home = homedir();
  const inHome = home ? relative(home, path) : "..";
  return inHome.startsWith("..") ? path : join("~", inHome);
}

async function assertFresh(artifact: string, sourceFiles: string[], label: string): Promise<void> {
  const artifactStat = await stat(artifact);
  let newestSource = 0;
  for (const sourceFile of sourceFiles) {
    newestSource = Math.max(newestSource, (await stat(sourceFile)).mtimeMs);
  }
  if (artifactStat.mtimeMs < newestSource) {
    throw new Error(`${label} artifact is stale; rebuild before benchmarking`);
  }
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function sha256Files(files: string[], root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(relative(root, file));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function gitHead(root: string): Promise<string> {
  const head = Promise.withResolvers<string>();
    const git = spawn("git", ["-C", root, "rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    git.stdout.setEncoding("utf8");
    git.stderr.setEncoding("utf8");
    git.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    git.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    git.once("exit", (code) => {
      if (code === 0) head.resolve(stdout.trim());
      else head.reject(new Error(`git rev-parse failed: ${stderr}`));
    });
  return head.promise;
}

async function assertNativeBuildIdentity(nativeBin: string, sourceCommit: string): Promise<string> {
  const result = Promise.withResolvers<string>();
  const process = spawn(nativeBin, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  process.stdout.setEncoding("utf8");
  process.stderr.setEncoding("utf8");
  process.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  process.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  process.once("exit", (code) => {
    if (code !== 0) {
      result.reject(new Error(`native viewer --version failed: ${stderr}`));
      return;
    }
    result.resolve(stdout.trim());
  });
  const version = await result.promise;
  const expected = sourceCommit.slice(0, 12);
  if (version.includes("-dirty") || !version.endsWith(`+${expected}`)) {
    throw new Error(
      `native viewer build identity mismatch: expected clean commit ${expected}, received ${JSON.stringify(version)}`,
    );
  }
  return version;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function parseOptions(argv: string[]): Options {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`expected --name value arguments, received ${argv.join(" ")}`);
    }
    values.set(key.slice(2), value);
  }
  const nativeBin = values.get("native-bin");
  const nativeSourceRoot = values.get("native-source-root");
  if (!nativeBin || !nativeSourceRoot) {
    throw new Error("--native-bin and --native-source-root are required");
  }
  const integer = (name: string, fallback: number) => {
    const raw = values.get(name);
    const parsed = raw === undefined ? fallback : Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`--${name} must be a non-negative integer`);
    return parsed;
  };
  const viewers = values.get("viewers") ?? "both";
  if (viewers !== "both" && viewers !== "native") {
    throw new Error("--viewers must be both or native");
  }
  return {
    nativeBin: resolve(nativeBin),
    nativeSourceRoot: resolve(nativeSourceRoot),
    wolfxlBin: values.get("wolfxl-bin") ?? "wolfxl",
    rows: integer("rows", 500),
    columns: integer("columns", 120),
    coldRuns: integer("cold-runs", 7),
    warmRuns: integer("warm-runs", 15),
    warmups: integer("warmups", 3),
    timeoutMs: integer("timeout-ms", 120_000),
    output: values.get("output") ?? "",
    viewers,
  };
}

declare global {
  interface Performance {
    memory?: {
      usedJSHeapSize: number;
    };
  }

  interface Window {
    __spreadsheetPeekBenchmark: {
      preview: WorkbookPreview;
      toolCalls: number;
    };
  }
}
