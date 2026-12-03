import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { StateStore } from "../src/db.ts";
import { DuplicateService, type DuplicateResolutionApi } from "../src/duplicate-service.ts";

const openDb = (): { db: StateStore; close: () => void } => {
  const directory = mkdtempSync(path.join(tmpdir(), "scriberr-sidecarr-duplicate-service-"));
  const db = new StateStore(path.join(directory, "state.db"));
  return { db, close: () => { db.close(); rmSync(directory, { recursive: true, force: true }); } };
};

test("the group lists the queried job plus same-filename candidates and recommends the longest", () => {
  const { db, close } = openDb();
  try {
    const base = "2026-09-29T14:";
    db.discover("job-1026", "", `${base}26:00Z`, "webhook", "Standard recording 31.mp3");
    db.discover("job-1027", "", `${base}27:00Z`, "webhook", "Standard recording 31.mp3");
    db.discover("job-1030", "", `${base}30:00Z`, "webhook", "Standard recording 31.mp3");
    db.discover("job-1045", "", `${base}45:00Z`, "webhook", "Standard recording 31.mp3");
    db.discover("too-late", "", "2026-09-29T15:27:00Z", "webhook", "Standard recording 31.mp3");
    db.discover("other-name", "", `${base}28:00Z`, "webhook", "Standard recording 32.mp3");

    db.updateJob("job-1026", { recording_duration_seconds: 81, recording_size_bytes: 3_400_000 });
    db.updateJob("job-1027", { recording_duration_seconds: 151, recording_size_bytes: 6_300_000 });
    db.updateJob("job-1030", { recording_duration_seconds: 304, recording_size_bytes: 12_700_000 });
    db.updateJob("job-1045", { recording_duration_seconds: 1078, recording_size_bytes: 45_100_000 });

    const group = new DuplicateService(db).duplicateGroup("job-1026");
    assert.equal(group.recommendedJobId, "job-1045");
    assert.deepEqual(group.jobs.map((job) => job.jobId), ["job-1045", "job-1030", "job-1027", "job-1026"]);
    assert.equal(group.jobs[0].durationSeconds, 1078);
    assert.equal(group.jobs[0].sizeBytes, 45_100_000);
  } finally {
    close();
  }
});

test("a duration tie is broken by the larger recording", () => {
  const { db, close } = openDb();
  try {
    db.discover("shorter", "", "2026-09-29T14:00:00Z", "webhook", "Take 5.mp3");
    db.discover("larger", "", "2026-09-29T14:10:00Z", "webhook", "Take 5.mp3");
    db.updateJob("shorter", { recording_duration_seconds: 100, recording_size_bytes: 1_000 });
    db.updateJob("larger", { recording_duration_seconds: 100, recording_size_bytes: 2_000 });

    const group = new DuplicateService(db).duplicateGroup("shorter");
    assert.equal(group.recommendedJobId, "larger");
    assert.deepEqual(group.jobs.map((job) => job.jobId), ["larger", "shorter"]);
  } finally {
    close();
  }
});

test("a duration and size tie is broken by the most recent discovery", () => {
  const { db, close } = openDb();
  try {
    db.discover("earlier", "", "2026-09-29T14:00:00Z", "webhook", "Take 6.mp3");
    db.discover("later", "", "2026-09-29T14:10:00Z", "webhook", "Take 6.mp3");
    db.updateJob("earlier", { recording_duration_seconds: 100, recording_size_bytes: 1_000 });
    db.updateJob("later", { recording_duration_seconds: 100, recording_size_bytes: 1_000 });

    const group = new DuplicateService(db).duplicateGroup("earlier");
    assert.equal(group.recommendedJobId, "later");
  } finally {
    close();
  }
});

test("a group without any metadata is recommended by recency and never crashes", () => {
  const { db, close } = openDb();
  try {
    db.discover("first", "", "2026-09-29T14:00:00Z", "webhook", "Take 7.mp3");
    db.discover("second", "", "2026-09-29T14:10:00Z", "webhook", "Take 7.mp3");
    db.discover("third", "", "2026-09-29T14:20:00Z", "webhook", "Take 7.mp3");

    const group = new DuplicateService(db).duplicateGroup("first");
    assert.equal(group.recommendedJobId, "third");
    assert.equal(group.jobs.length, 3);
    assert.equal(group.jobs[0].durationSeconds, null);
  } finally {
    close();
  }
});

test("a job with no candidates is a group of one and is its own recommendation", () => {
  const { db, close } = openDb();
  try {
    db.discover("solo", "", "2026-09-29T14:00:00Z", "webhook", "Take 8.mp3");
    const group = new DuplicateService(db).duplicateGroup("solo");
    assert.equal(group.recommendedJobId, "solo");
    assert.deepEqual(group.jobs.map((job) => job.jobId), ["solo"]);
  } finally {
    close();
  }
});

test("an unknown job is refused", () => {
  const { db, close } = openDb();
  try {
    assert.throws(() => new DuplicateService(db).duplicateGroup("missing"), /Job not found/);
  } finally {
    close();
  }
});

const mockApi = (): { api: DuplicateResolutionApi; deleted: string[] } => {
  const deleted: string[] = [];
  return { deleted, api: { deleteJob: async (jobId: string) => { deleted.push(jobId); } } };
};

test("confirmation deletes each candidate, marks them superseded, and records the audit", async () => {
  const { db, close } = openDb();
  try {
    const base = "2026-09-29T14:";
    db.discover("job-1026", "", `${base}26:00Z`, "webhook", "Standard recording 31.mp3");
    db.discover("job-1027", "", `${base}27:00Z`, "webhook", "Standard recording 31.mp3");
    db.discover("job-1030", "", `${base}30:00Z`, "webhook", "Standard recording 31.mp3");
    const { api, deleted } = mockApi();
    const result = await new DuplicateService(db, api).confirmDuplicateResolution("job-1026", ["job-1027", "job-1030"]);

    assert.deepEqual(deleted, ["job-1027", "job-1030"]);
    assert.equal(db.getJob("job-1027")!.superseded_at, result.requestedAt);
    assert.equal(db.getJob("job-1030")!.superseded_at, result.requestedAt);
    assert.equal(db.getJob("job-1026")!.superseded_at, null);
    assert.equal(result.canonicalJobId, "job-1026");
    assert.deepEqual(result.supersededJobIds, ["job-1027", "job-1030"]);
    assert.deepEqual(db.latestDuplicateResolutions("job-1026").map((row) => row.candidate_job_id), ["job-1027", "job-1030"]);
  } finally {
    close();
  }
});

test("re-running the same confirmation succeeds without double work", async () => {
  const { db, close } = openDb();
  try {
    db.discover("job-a", "", "2026-09-29T14:00:00Z", "webhook", "Take 9.mp3");
    db.discover("job-b", "", "2026-09-29T14:10:00Z", "webhook", "Take 9.mp3");
    const { api, deleted } = mockApi();
    const service = new DuplicateService(db, api);
    const first = await service.confirmDuplicateResolution("job-a", ["job-b"]);
    const second = await service.confirmDuplicateResolution("job-a", ["job-b"]);

    assert.deepEqual(deleted, ["job-b"]);
    assert.equal(second.requestedAt, first.requestedAt);
    assert.equal(db.latestDuplicateResolutions("job-a").length, 1);
  } finally {
    close();
  }
});

test("a job with no candidates is refused", async () => {
  const { db, close } = openDb();
  try {
    db.discover("solo", "", "2026-09-29T14:00:00Z", "webhook", "Take 10.mp3");
    const { api, deleted } = mockApi();
    await assert.rejects(new DuplicateService(db, api).confirmDuplicateResolution("solo", []), /No duplicate candidates/);
    assert.deepEqual(deleted, []);
    assert.equal(db.getJob("solo")!.superseded_at, null);
    assert.equal(db.latestDuplicateResolutions("solo").length, 0);
  } finally {
    close();
  }
});

test("a non-group job id is refused without partial work", async () => {
  const { db, close } = openDb();
  try {
    db.discover("job-a", "", "2026-09-29T14:00:00Z", "webhook", "Take 11.mp3");
    db.discover("job-b", "", "2026-09-29T14:10:00Z", "webhook", "Take 11.mp3");
    db.discover("other", "", "2026-09-29T14:20:00Z", "webhook", "Take 12.mp3");
    const { api, deleted } = mockApi();
    await assert.rejects(new DuplicateService(db, api).confirmDuplicateResolution("job-a", ["other"]), /not a duplicate candidate/);
    assert.deepEqual(deleted, []);
    assert.equal(db.getJob("job-b")!.superseded_at, null);
    assert.equal(db.getJob("other")!.superseded_at, null);
    assert.equal(db.latestDuplicateResolutions("job-a").length, 0);
  } finally {
    close();
  }
});
