import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import pino from "pino";
import {
  AudioTrimError,
  AudioTrimService,
  parseSilenceReport,
  validateTrimRange,
  type TrimRange
} from "../src/audio-trim-service.ts";
import { loadConfig } from "../src/config.ts";
import { StateStore } from "../src/db.ts";
import { ScriberrApi, ScriberrApiError } from "../src/scriberr-api.ts";
import type { ScriberrJob } from "../src/types.ts";
import { Metrics } from "../src/metrics.ts";

const logger = pino({ level: "silent" });

test("parseSilenceReport trims leading and trailing silence", () => {
  const report = "silence_start: 0\nsilence_end: 12.5 | silence_duration: 12.5\nsilence_start: 87.25\n";
  assert.deepEqual(parseSilenceReport(report, 100), { startSeconds: 12.5, endSeconds: 87.25 });
});

test("parseSilenceReport keeps the full range when no silence was detected", () => {
  assert.deepEqual(parseSilenceReport("", 60), { startSeconds: 0, endSeconds: 60 });
});

test("parseSilenceReport ignores mid-file silence", () => {
  const report = "silence_start: 20\nsilence_end: 25 | silence_duration: 5";
  assert.deepEqual(parseSilenceReport(report, 60), { startSeconds: 0, endSeconds: 60 });
});

test("parseSilenceReport handles a file that ends in silence but starts in speech", () => {
  assert.deepEqual(parseSilenceReport("silence_start: 55\n", 60), { startSeconds: 0, endSeconds: 55 });
});

test("parseSilenceReport handles a file that starts in silence but ends in speech", () => {
  const report = "silence_start: -0.001\nsilence_end: 8.75 | silence_duration: 8.75";
  assert.deepEqual(parseSilenceReport(report, 60), { startSeconds: 8.75, endSeconds: 60 });
});

test("parseSilenceReport returns null for an all-silence file", () => {
  assert.equal(parseSilenceReport("silence_start: 0\n", 60), null);
});

test("parseSilenceReport returns null when the detected range is too short", () => {
  const report = "silence_start: 0\nsilence_end: 30 | silence_duration: 30\nsilence_start: 30.5\n";
  assert.equal(parseSilenceReport(report, 60), null);
});

test("validateTrimRange accepts a usable range", () => {
  assert.doesNotThrow(() => validateTrimRange({ startSeconds: 0, endSeconds: 5 }));
});

test("validateTrimRange rejects invalid ranges with 422", () => {
  const bad: TrimRange[] = [
    { startSeconds: 5, endSeconds: 5 },
    { startSeconds: 6, endSeconds: 5 },
    { startSeconds: 0, endSeconds: 0.5 },
    { startSeconds: -1, endSeconds: 5 },
    { startSeconds: Number.NaN, endSeconds: 5 },
    { startSeconds: 5, endSeconds: Number.POSITIVE_INFINITY }
  ];
  for (const range of bad) {
    assert.throws(() => validateTrimRange(range), (error: unknown) => error instanceof AudioTrimError && error.status === 422);
  }
});

interface FakeApi {
  api: ScriberrApi;
  getJobCalls: string[];
  uploadCalls: Array<{ filename: string; title: string; bytes: Buffer }>;
  startCalls: Array<{ jobId: string; parameters: Record<string, unknown> }>;
}

function fakeApi(
  job: Partial<ScriberrJob> = { id: "source-1", title: "My Recording", parameters: { model: "base" }, status: "completed" },
  overrides: Partial<Record<"getJob" | "getAudio" | "uploadAudio" | "startTranscription", (input: unknown) => unknown>> = {}
): FakeApi {
  const fake = {
    getJobCalls: [] as string[],
    uploadCalls: [] as FakeApi["uploadCalls"],
    startCalls: [] as FakeApi["startCalls"],
    getAudio: async (jobId: string) => {
      if (overrides.getAudio) return overrides.getAudio(jobId);
      return new Response("fake-audio-bytes", { headers: { "content-type": "audio/mpeg", "content-length": "17" } });
    },
    getJob: async (jobId: string) => {
      fake.getJobCalls.push(jobId);
      if (overrides.getJob) return overrides.getJob(jobId);
      return job;
    },
    uploadAudio: async (input: { filename: string; title: string; bytes: Buffer }) => {
      fake.uploadCalls.push(input);
      if (overrides.uploadAudio) return overrides.uploadAudio(input);
      return { id: "new-job-1", title: input.title, status: "uploaded" };
    },
    startTranscription: async (jobId: string, parameters: Record<string, unknown>) => {
      fake.startCalls.push({ jobId, parameters });
      if (overrides.startTranscription) return overrides.startTranscription({ jobId, parameters });
      return { id: jobId, status: "pending" };
    }
  };
  return { api: fake as unknown as ScriberrApi, getJobCalls: fake.getJobCalls, uploadCalls: fake.uploadCalls, startCalls: fake.startCalls };
}

interface ToolCall { tool: "ffmpeg" | "ffprobe"; args: string[] }

function fakeTool(behavior: (tool: string, args: string[]) => { stdout?: string; stderr?: string; error?: Error }) {
  const invocations: ToolCall[] = [];
  const runTool = async (tool: "ffmpeg" | "ffprobe", args: string[]) => {
    invocations.push({ tool, args });
    const result = behavior(tool, args);
    if (result.error) throw result.error;
    // Emulate the cut: create the trimmed file so the service can read it.
    const outputPath = args.find((arg) => arg.endsWith("trimmed.mp3"));
    if (outputPath) await writeFile(outputPath, "trimmed-bytes");
    return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  return { runTool, invocations };
}

const silenceReport = "silence_start: 0\nsilence_end: 10 | silence_duration: 10\nsilence_start: 50\n";

test("proposeSilenceRange parses ffprobe duration and the silencedetect report", async () => {
  const fake = fakeApi();
  const tool = fakeTool((tool) => tool === "ffprobe"
    ? { stdout: "60.0\n" }
    : { stderr: silenceReport });
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  const range = await service.proposeSilenceRange("source-1");
  assert.deepEqual(range, { startSeconds: 10, endSeconds: 50 });
  assert.equal(tool.invocations.filter((call) => call.tool === "ffprobe").length, 1);
  assert.match(tool.invocations.find((call) => call.tool === "ffmpeg")?.args.join(" ") ?? "", /silencedetect=noise=-30dB:d=3/);
});

test("proposeSilenceRange returns null when the duration is unreadable", async () => {
  const fake = fakeApi();
  const tool = fakeTool(() => ({ stdout: "not-a-number" }));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  assert.equal(await service.proposeSilenceRange("source-1"), null);
});

test("proposeSilenceRange returns null when the job has no audio", async () => {
  const fake = fakeApi({}, {
    getAudio: async () => { throw new ScriberrApiError(404, "Scriberr API 404"); }
  });
  const tool = fakeTool(() => ({}));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  assert.equal(await service.proposeSilenceRange("source-1"), null);
});

test("createTrimmedRecording uploads a UUID file with the trimmed title and reuses the source parameters", async () => {
  const fake = fakeApi();
  const tool = fakeTool(() => ({}));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  const created = await service.createTrimmedRecording("source-1", { startSeconds: 10, endSeconds: 50 });
  assert.deepEqual(created, { jobId: "new-job-1", title: "My Recording (trimmed)", status: "uploaded" });
  assert.equal(fake.uploadCalls.length, 1);
  assert.match(fake.uploadCalls[0]!.filename, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp3$/);
  assert.equal(fake.uploadCalls[0]!.title, "My Recording (trimmed)");
  assert.equal(fake.startCalls.length, 1);
  assert.deepEqual(fake.startCalls[0], { jobId: "new-job-1", parameters: { model: "base" } });
  const cut = tool.invocations.find((call) => call.args.some((arg) => arg.endsWith("trimmed.mp3")));
  assert.equal(cut?.args.slice(cut.args.indexOf("-ss") + 1, cut.args.indexOf("-ss") + 2)[0], "10");
  assert.equal(cut?.args.slice(cut.args.indexOf("-t") + 1, cut.args.indexOf("-t") + 2)[0], "40");
  assert.ok(cut?.args.includes("copy"));
});

test("createTrimmedRecording falls back to a generic title when the job has none", async () => {
  const fake = fakeApi({ id: "source-1", title: null, status: "completed" });
  const tool = fakeTool(() => ({}));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  await service.createTrimmedRecording("source-1", { startSeconds: 0, endSeconds: 5 });
  assert.equal(fake.uploadCalls[0]!.title, "Recording (trimmed)");
});

test("createTrimmedRecording rejects multi-track jobs with 409", async () => {
  const fake = fakeApi({ id: "source-1", title: "Multi", is_multi_track: true, status: "completed" });
  const tool = fakeTool(() => ({}));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  await assert.rejects(service.createTrimmedRecording("source-1", { startSeconds: 0, endSeconds: 5 }), (error: unknown) => error instanceof AudioTrimError && error.status === 409);
});

test("createTrimmedRecording rejects invalid ranges with 422 before touching Scriberr", async () => {
  const fake = fakeApi();
  const tool = fakeTool(() => ({}));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  await assert.rejects(service.createTrimmedRecording("source-1", { startSeconds: 5, endSeconds: 5 }), (error: unknown) => error instanceof AudioTrimError && error.status === 422);
  assert.equal(fake.uploadCalls.length, 0);
  assert.equal(tool.invocations.length, 0);
});

test("createTrimmedRecording maps a missing Scriberr job to 404", async () => {
  const fake = fakeApi({}, {
    getJob: async () => { throw new ScriberrApiError(404, "Scriberr API 404"); }
  });
  const tool = fakeTool(() => ({}));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  await assert.rejects(service.createTrimmedRecording("source-1", { startSeconds: 0, endSeconds: 5 }), (error: unknown) => error instanceof AudioTrimError && error.status === 404);
});

test("createTrimmedRecording reports an upload failure as 502", async () => {
  const fake = fakeApi({}, {
    uploadAudio: async () => { throw new ScriberrApiError(500, "Scriberr API 500"); }
  });
  const tool = fakeTool(() => ({}));
  const service = new AudioTrimService(fake.api, logger, tool.runTool);
  await assert.rejects(service.createTrimmedRecording("source-1", { startSeconds: 0, endSeconds: 5 }), (error: unknown) => error instanceof AudioTrimError && error.status === 502);
  assert.equal(fake.startCalls.length, 0);
});

test("streamJobAudio maps an upstream 404 to a 404 AudioTrimError", async () => {
  const fake = fakeApi({}, {
    getAudio: async () => { throw new ScriberrApiError(404, "Scriberr API 404"); }
  });
  const service = new AudioTrimService(fake.api, logger, fakeTool(() => ({})).runTool);
  await assert.rejects(service.streamJobAudio("source-1"), (error: unknown) => error instanceof AudioTrimError && error.status === 404);
});

test("streamJobAudio passes other upstream failures through", async () => {
  const fake = fakeApi({}, {
    getAudio: async () => { throw new ScriberrApiError(500, "Scriberr API 500"); }
  });
  const service = new AudioTrimService(fake.api, logger, fakeTool(() => ({})).runTool);
  await assert.rejects(service.streamJobAudio("source-1"), ScriberrApiError);
});

function uiScenario() {
  const directory = mkdtempSync(path.join(tmpdir(), "sidecarr-trim-ui-"));
  const config = loadConfig({
    SIDECARR_SCRIBERR_URL: "http://scriberr.test",
    SIDECARR_SCRIBERR_API_KEY: "worker-key",
    SIDECARR_DB_PATH: path.join(directory, "state.db")
  });
  const db = new StateStore(config.dbPath);
  db.discover("job-1", "", new Date().toISOString(), "filesystem");
  return { config, db, directory };
}

function stubActions(overrides: Record<string, unknown> = {}) {
  const calls: Record<string, unknown[]> = {};
  const record = (name: string) => (...args: unknown[]) => {
    calls[name] ??= [];
    calls[name].push(...args);
    return (overrides[name] as (...args: unknown[]) => unknown)?.(...args);
  };
  return {
    calls,
    actions: {
      requestRetranscription: record("requestRetranscription"),
      cancelRetranscription: record("cancelRetranscription"),
      dismissNotionWarning: record("dismissNotionWarning"),
      recreateNotionPage: record("recreateNotionPage"),
      proposeSilenceRange: record("proposeSilenceRange"),
      createTrimmedRecording: record("createTrimmedRecording"),
      streamJobAudio: record("streamJobAudio")
    }
  };
}

async function withUi(
  scenario: ReturnType<typeof uiScenario>,
  work: (origin: string, stub: ReturnType<typeof stubActions>) => Promise<void>,
  overrides: Record<string, unknown> = {}
): Promise<void> {
  const { UiServer } = await import("../src/ui-server.ts");
  const { ScriberrBrowserAuth } = await import("../src/browser-auth.ts");
  const { WebhookReceiver } = await import("../src/webhook-receiver.ts");
  const stub = stubActions(overrides);
  const fetchImpl: typeof fetch = async (input) => {
    void input;
    return Response.json({ ok: true });
  };
  const auth = new ScriberrBrowserAuth(() => scenario.config, fetchImpl);
  const ui = new UiServer(
    () => scenario.config,
    { current: { config: scenario.config, issues: [] }, revision: "r1" } as never,
    auth,
    logger,
    scenario.db,
    () => ({ scriberr: "ready", discoveryMode: "webhook" }),
    path.resolve("ui-dist"),
    stub.actions as never
  );
  const receiver = new WebhookReceiver(scenario.config, scenario.db, () => undefined, logger, new Metrics(), () => "ready", ui);
  try {
    await receiver.listen(0, "127.0.0.1");
    await work(`http://127.0.0.1:${receiver.port()}`, stub);
  } finally {
    await receiver.close();
    scenario.db.close();
    rmSync(scenario.directory, { recursive: true, force: true });
  }
}

test("UI: trim endpoint creates a trimmed recording with origin and auth", async () => {
  const scenario = uiScenario();
  await withUi(scenario, async (origin, stub) => {
    const response = await fetch(`${origin}/sidecarr/api/jobs/job-1/actions/trim`, {
      method: "POST",
      headers: {
        Authorization: "Bearer browser-token",
        "Content-Type": "application/json",
        Origin: origin,
        "X-Sidecarr-Request": "1"
      },
      body: JSON.stringify({ startSeconds: 10, endSeconds: 50 })
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { jobId: "new-job-1", title: "T (trimmed)", status: "pending" });
    assert.deepEqual(stub.calls.createTrimmedRecording, ["job-1", { startSeconds: 10, endSeconds: 50 }]);
  }, { createTrimmedRecording: () => ({ jobId: "new-job-1", title: "T (trimmed)", status: "pending" }) });
});

test("UI: trim endpoint rejects invalid bodies with 422", async () => {
  const scenario = uiScenario();
  await withUi(scenario, async (origin, stub) => {
    const response = await fetch(`${origin}/sidecarr/api/jobs/job-1/actions/trim`, {
      method: "POST",
      headers: {
        Authorization: "Bearer browser-token",
        "Content-Type": "application/json",
        Origin: origin,
        "X-Sidecarr-Request": "1"
      },
      body: JSON.stringify({ startSeconds: "10", endSeconds: 50 })
    });
    assert.equal(response.status, 422);
    assert.equal(stub.calls.createTrimmedRecording, undefined);
  });
});

test("UI: trim endpoint rejects mutations without a matching origin", async () => {
  const scenario = uiScenario();
  await withUi(scenario, async (origin, stub) => {
    const response = await fetch(`${origin}/sidecarr/api/jobs/job-1/actions/trim`, {
      method: "POST",
      headers: {
        Authorization: "Bearer browser-token",
        "Content-Type": "application/json",
        "X-Sidecarr-Request": "1"
      },
      body: JSON.stringify({ startSeconds: 10, endSeconds: 50 })
    });
    assert.equal(response.status, 403);
    assert.equal(stub.calls.createTrimmedRecording, undefined);
  });
});

test("UI: silence endpoint returns a null range by default", async () => {
  const scenario = uiScenario();
  await withUi(scenario, async (origin) => {
    const response = await fetch(`${origin}/sidecarr/api/jobs/job-1/actions/silence`, { headers: { Authorization: "Bearer browser-token" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { range: null });
  }, { proposeSilenceRange: () => null });
});

test("UI: silence endpoint returns 404 for unknown jobs", async () => {
  const scenario = uiScenario();
  await withUi(scenario, async (origin) => {
    const response = await fetch(`${origin}/sidecarr/api/jobs/unknown/actions/silence`, { headers: { Authorization: "Bearer browser-token" } });
    assert.equal(response.status, 404);
  });
});

test("UI: audio endpoint streams the upstream body", async () => {
  const scenario = uiScenario();
  await withUi(scenario, async (origin) => {
    const response = await fetch(`${origin}/sidecarr/api/jobs/job-1/audio`, { headers: { Authorization: "Bearer browser-token" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "audio/mpeg");
    assert.equal(await response.text(), "streamed-audio");
  }, { streamJobAudio: () => new Response("streamed-audio", { headers: { "content-type": "audio/mpeg", "content-length": "14" } }) });
});

test("UI: audio endpoint maps a missing upstream audio to 404", async () => {
  const scenario = uiScenario();
  await withUi(scenario, async (origin) => {
    const response = await fetch(`${origin}/sidecarr/api/jobs/job-1/audio`, { headers: { Authorization: "Bearer browser-token" } });
    assert.equal(response.status, 404);
    const body = await response.json() as { error: string };
    assert.match(body.error, /no audio file/);
  }, { streamJobAudio: () => { throw new AudioTrimError(404, "The job has no audio file"); } });
});
