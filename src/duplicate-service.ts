import type { StateStore } from "./db.js";
import type { JobRow } from "./types.js";

export interface DuplicateJobView {
  jobId: string;
  title: string | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  firstSeenAt: string;
}

export interface DuplicateGroup {
  jobId: string;
  recommendedJobId: string;
  jobs: DuplicateJobView[];
}

const toView = (row: JobRow): DuplicateJobView => ({
  jobId: row.job_id,
  title: row.title,
  durationSeconds: row.recording_duration_seconds,
  sizeBytes: row.recording_size_bytes,
  firstSeenAt: row.first_seen_at
});

// Longest recording first; nulls sort last so an unknown value never beats a real one.
const rank = (a: JobRow, b: JobRow): number =>
  (b.recording_duration_seconds ?? -1) - (a.recording_duration_seconds ?? -1) ||
  (b.recording_size_bytes ?? -1) - (a.recording_size_bytes ?? -1) ||
  Date.parse(b.first_seen_at) - Date.parse(a.first_seen_at) ||
  (a.job_id < b.job_id ? -1 : a.job_id > b.job_id ? 1 : 0);

export class DuplicateService {
  constructor(private readonly db: StateStore) {}

  duplicateGroup(jobId: string): DuplicateGroup {
    const anchor = this.db.getJob(jobId);
    if (!anchor) throw new Error("Job not found");
    const group = [anchor, ...this.db.likelyDuplicateJobs(jobId)].sort(rank);
    return { jobId, recommendedJobId: group[0].job_id, jobs: group.map(toView) };
  }
}
