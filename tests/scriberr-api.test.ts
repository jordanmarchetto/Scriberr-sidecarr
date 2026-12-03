import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { Writable } from "node:stream";
import pino from "pino";
import { loadConfig } from "../src/config.ts";
import { Metrics } from "../src/metrics.ts";
import { ScriberrApi, ScriberrApiError } from "../src/scriberr-api.ts";

function captureLogger(): { logger: pino.Logger; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      records.push(JSON.parse(chunk.toString()));
      callback();
    }
  });
  return { logger: pino({ level: "debug" }, stream), records };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("retries transient Scriberr GET failures with bounded backoff", async () => {
  let attempts = 0;
  const server = createServer((_request, response) => {
    attempts += 1;
    if (attempts < 3) {
      response.writeHead(503);
      response.end("temporarily unavailable");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id: "job-1", status: "completed" }));
  });

  try {
    const url = await listen(server);
    const captured = captureLogger();
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key",
      SIDECARR_MQTT_URL: "mqtt://mqtt",
      SIDECARR_API_MAX_ATTEMPTS: "3",
      SIDECARR_API_RETRY_BASE_MILLISECONDS: "1"
    }), new Metrics(), captured.logger);

    const job = await api.getJob("job-1");
    assert.equal(job.status, "completed");
    assert.equal(attempts, 3);
    const retryLogs = captured.records.filter((record) => record.msg === "Scriberr API request failed; retrying");
    assert.equal(retryLogs.length, 2);
    assert.equal(retryLogs[0].status, 503);
    assert.equal(retryLogs[0].attempt, 1);
    assert.equal(retryLogs[0].maxAttempts, 3);
    assert.equal(captured.records.at(-1)?.msg, "Scriberr API request recovered after retry");
    assert.doesNotMatch(JSON.stringify(captured.records), /api-key/);
  } finally {
    await close(server);
  }
});

test("does not retry permanent Scriberr client errors", async () => {
  let attempts = 0;
  const server = createServer((_request, response) => {
    attempts += 1;
    response.writeHead(400);
    response.end("invalid request");
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key",
      SIDECARR_MQTT_URL: "mqtt://mqtt",
      SIDECARR_API_MAX_ATTEMPTS: "3",
      SIDECARR_API_RETRY_BASE_MILLISECONDS: "1"
    }));

    await assert.rejects(() => api.getJob("job-1"), ScriberrApiError);
    assert.equal(attempts, 1);
  } finally {
    await close(server);
  }
});

test("availability check treats a missing health route as reachable Scriberr", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key"
    }));
    assert.equal(await api.isAvailable(), true);
  } finally {
    await close(server);
  }
});

test("availability check reports an unreachable Scriberr without API retries", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(503);
    response.end();
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key"
    }));
    assert.equal(await api.isAvailable(), false);
  } finally {
    await close(server);
  }
});

test("lists recently updated jobs through the reconciliation endpoint", async () => {
  let requestUrl = "";
  const server = createServer((request, response) => {
    requestUrl = request.url ?? "";
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      jobs: [{ id: "job-1", status: "completed", updated_at: "2026-09-14T12:01:00Z" }],
      pagination: { page: 1, limit: 20, total: 1, pages: 1 }
    }));
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key"
    }));
    const result = await api.listJobsUpdatedAfter("2026-09-14T12:00:00Z");
    assert.equal(result.jobs[0]?.id, "job-1");
    assert.match(requestUrl, /updated_after=2026-09-14T12%3A00%3A00Z/);
    assert.match(requestUrl, /limit=20/);
    assert.match(requestUrl, /sort_by=updated_at/);
  } finally {
    await close(server);
  }
});

test("reads audio size with a one-byte range request", async () => {
  let range = "";
  let apiKey = "";
  const server = createServer((request, response) => {
    range = request.headers.range ?? "";
    apiKey = String(request.headers["x-api-key"] ?? "");
    response.writeHead(206, {
      "Content-Type": "audio/mpeg",
      "Content-Length": "1",
      "Content-Range": "bytes 0-0/43133720"
    });
    response.end(new Uint8Array([1]));
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key"
    }));
    assert.deepEqual(await api.getAudioMetadata("job-1"), { sizeBytes: 43_133_720 });
    assert.equal(range, "bytes=0-0");
    assert.equal(apiKey, "api-key");
  } finally {
    await close(server);
  }
});

test("rate limits repeated connection retry warnings while preserving failures", async () => {
  const captured = captureLogger();
  const api = new ScriberrApi(loadConfig({
    SIDECARR_SCRIBERR_URL: "http://127.0.0.1:1",
    SIDECARR_SCRIBERR_API_KEY: "api-key",
    SIDECARR_API_MAX_ATTEMPTS: "2",
    SIDECARR_API_RETRY_BASE_MILLISECONDS: "0"
  }), new Metrics(), captured.logger);

  await assert.rejects(() => api.getJob("job-1"));
  await assert.rejects(() => api.getJob("job-2"));

  const retryLogs = captured.records.filter((record) => record.msg === "Scriberr API request failed; retrying");
  assert.equal(retryLogs.length, 1);
});

test("generates a title through a temporary Scriberr chat session and deletes it", async () => {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const body = await new Promise<string>((resolve) => {
      let value = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { value += chunk; });
      request.on("end", () => resolve(value));
    });
    requests.push({ method: request.method ?? "GET", url: request.url ?? "", body });
    if (request.url === "/api/v1/summaries/") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify([{ id: "t-0", name: "Default", model: "" }]));
    } else if (request.url === "/api/v1/summaries/settings") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ default_model: "title-model" }));
    } else if (request.url === "/api/v1/chat/sessions" && request.method === "POST") {
      response.writeHead(201, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "temporary-session" }));
    } else if (request.url?.endsWith("/messages")) {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("ENT Appointment");
    } else if (request.url === "/api/v1/chat/sessions/temporary-session" && request.method === "DELETE") {
      response.writeHead(204);
      response.end();
    } else {
      response.writeHead(404);
      response.end();
    }
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key"
    }));

    assert.equal(await api.generateTitleSubject("job-1"), "ENT Appointment");
    assert.deepEqual(requests.map(({ method, url: requestUrl }) => `${method} ${requestUrl}`), [
      "GET /api/v1/summaries/",
      "GET /api/v1/summaries/settings",
      "POST /api/v1/chat/sessions",
      "POST /api/v1/chat/sessions/temporary-session/messages",
      "DELETE /api/v1/chat/sessions/temporary-session"
    ]);
    assert.deepEqual(JSON.parse(requests[2]!.body), {
      transcription_id: "job-1",
      model: "title-model",
      title: "Sidecarr temporary title generation"
    });
  } finally {
    await close(server);
  }
});

test("title generation prefers the summary template's model over SIDECARR_SUMMARY_MODEL", async () => {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const body = await new Promise<string>((resolve) => {
      let value = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { value += chunk; });
      request.on("end", () => resolve(value));
    });
    requests.push({ method: request.method ?? "GET", url: request.url ?? "", body });
    if (request.url === "/api/v1/summaries/") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify([{ id: "t-1", name: "Default", model: "big-model" }]));
    } else if (request.url === "/api/v1/chat/sessions" && request.method === "POST") {
      response.writeHead(201, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "temporary-session" }));
    } else if (request.url?.endsWith("/messages")) {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("ENT Appointment");
    } else if (request.url === "/api/v1/chat/sessions/temporary-session" && request.method === "DELETE") {
      response.writeHead(204);
      response.end();
    } else {
      response.writeHead(404);
      response.end();
    }
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key",
      SIDECARR_SUMMARY_MODEL: "small-model",
      SIDECARR_SUMMARY_TEMPLATE: "Default"
    }));

    assert.equal(await api.generateTitleSubject("job-1"), "ENT Appointment");
    const session = requests.find((request) => request.url === "/api/v1/chat/sessions");
    assert.deepEqual(JSON.parse(session!.body), {
      transcription_id: "job-1",
      model: "big-model",
      title: "Sidecarr temporary title generation"
    });
  } finally {
    await close(server);
  }
});

test("deleteJob resolves on 200 and 404 and fails without retries on 500", async () => {
  let failures = 0;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push(path);
    if (path.endsWith("/gone")) {
      response.writeHead(404);
      response.end();
    } else if (path.endsWith("/broken")) {
      failures += 1;
      response.writeHead(500);
      response.end("server error");
    } else {
      response.writeHead(204);
      response.end();
    }
  });

  try {
    const url = await listen(server);
    const api = new ScriberrApi(loadConfig({
      SIDECARR_SCRIBERR_URL: url,
      SIDECARR_SCRIBERR_API_KEY: "api-key",
      SIDECARR_API_MAX_ATTEMPTS: "3"
    }));
    await api.deleteJob("ok-job");
    await api.deleteJob("gone");
    await assert.rejects(() => api.deleteJob("broken"), ScriberrApiError);
    assert.deepEqual(requests, ["/api/v1/transcription/ok-job", "/api/v1/transcription/gone", "/api/v1/transcription/broken"]);
    assert.equal(failures, 1);
  } finally {
    await close(server);
  }
});
