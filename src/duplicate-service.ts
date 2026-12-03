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

export interface DuplicateResolutionApi {
  deleteJob(jobId: string): Promise<void>;
}

export interface DuplicateResolution {
  canonicalJobId: string;
  requestedAt: string;
  supersededJobIds: string[];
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
  constructor(private readonly db: StateStore, private readonly api?: DuplicateResolutionApi) {}

  duplicateGroup(jobId: string): DuplicateGroup {
    const anchor = this.db.getJob(jobId);
    if (!anchor) throw new Error("Job not found");
    const group = [anchor, ...this.db.likelyDuplicateJobs(jobId)].sort(rank);
    return { jobId, recommendedJobId: group[0].job_id, jobs: group.map(toView) };
  }

  // Only reachable from a user confirmation; there is no automatic caller.
  async confirmDuplicateResolution(jobId: string, candidateJobIds: string[]): Promise<DuplicateResolution> {
    if (!this.api) throw new Error("Scriberr API is unavailable");
    if (candidateJobIds.length === 0) throw new Error("No duplicate candidates to resolve");
    const anchor = this.db.getJob(jobId);
    if (!anchor) throw new Error("Job not found");
    const members = new Set([anchor.job_id, ...this.db.likelyDuplicateJobs(jobId).map((job) => job.job_id)]);
    for (const candidateJobId of candidateJobIds) {
      if (candidateJobId === jobId) throw new Error("The canonical job cannot supersede itself");
      if (!members.has(candidateJobId)) throw new Error(`Job ${candidateJobId} is not a duplicate candidate of ${jobId}`);
    }
    const requestedAt = new Date().toISOString();
    for (const candidateJobId of candidateJobIds) {
      const candidate = this.db.getJob(candidateJobId)!;
      // A candidate already marked was deleted by an earlier confirmation; skip re-deleting it.
      if (candidate.superseded_at === null) await this.api.deleteJob(candidateJobId);
      this.db.updateJob(candidateJobId, { superseded_at: candidate.superseded_at ?? requestedAt });
    }
    this.db.recordDuplicateResolution(jobId, candidateJobIds, requestedAt);
    const rows = this.db.latestDuplicateResolutions(jobId);
    return {
      canonicalJobId: jobId,
      requestedAt: rows[0]?.requested_at ?? requestedAt,
      supersededJobIds: rows.map((row) => row.candidate_job_id)
    };
  }
}
