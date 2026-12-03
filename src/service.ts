import { readdir } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import type { Config } from "./config.js";
import { StateStore } from "./db.js";
import { sanitizeError } from "./errors.js";
import { Metrics } from "./metrics.js";
import { MqttPublisher } from "./mqtt-publisher.js";
import type { JobReconciliation } from "./job-reconciliation.js";
import { NotebookService } from "./notebook-service.js";
import { NotificationService, type JobReadyOutcome, type JobReadyPayload } from "./notification-service.js";
import { ScriberrApi, ScriberrApiError } from "./scriberr-api.js";
import type { JobTitleGenerator } from "./job-title.js";
import type { JobRow, ScriberrJob, ScriberrSummarySettings, SidecarState, WebhookSignalRow } from "./types.js";

const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const failedPollBackoffMs = 5 * 60 * 1000;
const backgroundPollLimit = 5;
const terminalStates = new Set<SidecarState>(["summary_complete", "summary_failed", "job_ready", "job_missing", "transcription_failed"]);

export class SidecarService {
  private cycleRunning = false;
  private cycleQueued = false;
  private readonly summaryCheckedAt = new Map<string, number>();
  private readonly activeSummaryRequests = new Set<string>();
  private filesystemDiscoveryEnabled = true;

  constructor(
    private readonly config: Config,
    private readonly db: StateStore,
    private readonly api: ScriberrApi,
    private readonly mqtt: MqttPublisher,
    private readonly logger: pino.Logger,
    private readonly metrics = new Metrics(),
    private readonly notebook?: NotebookService,
    private readonly notifications?: NotificationService,
    private readonly jobReconciliation?: JobReconciliation,
    private readonly jobTitleGenerator?: JobTitleGenerator
  ) {}

  setFilesystemDiscoveryEnabled(enabled: boolean): void {
    if (this.filesystemDiscoveryEnabled !== enabled) {
      this.logger.info({
        configuredDiscoveryMode: this.config.discoveryMode,
        effectiveDiscoveryMode: enabled ? "filesystem" : "webhook"
      }, "discovery mode changed");
    }
    this.filesystemDiscoveryEnabled = enabled;
  }

  get effectiveDiscoveryMode(): "webhook" | "filesystem" {
    return this.filesystemDiscoveryEnabled ? "filesystem" : "webhook";
  }

  async runCycle(): Promise<void> {
    if (this.cycleRunning) {
      this.cycleQueued = true;
      return;
    }
    this.cycleRunning = true;
    try {
      do {
        this.cycleQueued = false;
        const reconciledJobs = await this.jobReconciliation?.reconcile() ?? [];
        const reconciledJobIds = new Set(reconciledJobs.map((job) => job.id));
        const reconciledAt = new Date().toISOString();
        for (const job of reconciledJobs) {
          this.discoverJob(job.id, "", reconciledAt, "scriberr_api", job.title ?? null);
        }
        if (this.filesystemDiscoveryEnabled) await this.scan();
        const signals = this.db.pendingWebhookSignals();
        const signalsByJob = new Map<string, WebhookSignalRow[]>();
        for (const signal of signals) {
          const jobSignals = signalsByJob.get(signal.job_id) ?? [];
          jobSignals.push(signal);
          signalsByJob.set(signal.job_id, jobSignals);
          this.discoverJob(signal.job_id, "", signal.received_at, "webhook");
        }
        const jobs = this.db.listJobs();
        const signaled = jobs.filter((job) => {
          const jobSignals = signalsByJob.get(job.job_id) ?? [];
          return reconciledJobIds.has(job.job_id)
            || (jobSignals.length > 0 && this.shouldPoll(job, jobSignals));
        });
        const background = jobs
          .filter((job) => !signalsByJob.has(job.job_id) && !reconciledJobIds.has(job.job_id) && this.shouldPoll(job))
          .sort((left, right) => this.pollPriority(left) - this.pollPriority(right))
          .slice(0, backgroundPollLimit);
        this.logger.debug({
          trackedJobs: jobs.length,
          signaledJobs: signaled.length,
          backgroundJobs: background.length,
          deferredJobs: jobs.length - signaled.length - background.length
        }, "poll candidates selected");
        for (const job of [...signaled, ...background]) {
          const jobSignals = signalsByJob.get(job.job_id) ?? [];
          if (await this.poll(job, jobSignals)) {
            this.db.markWebhookSignalsProcessed(
              jobSignals.map((signal) => signal.delivery_id),
              new Date().toISOString()
            );
          }
        }
        await this.mqtt.flush();
        await this.notifications?.flush();
      } while (this.cycleQueued);
    } finally {
      this.cycleRunning = false;
    }
  }

  private async scan(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.config.watchFolder, { withFileTypes: true });
    } catch (error) {
      this.logger.warn({ folder: this.config.watchFolder, error: this.safeError(error) }, "transcript scan failed");
      return;
    }
    const now = new Date().toISOString();
    for (const entry of entries) {
      if (!entry.isDirectory() || !jobIdPattern.test(entry.name)) continue;
      const folder = path.join(this.config.watchFolder, entry.name);
      this.discoverJob(entry.name, folder, now, "filesystem");
    }
  }

  private discoverJob(jobId: string, folder: string, now: string, source: string, title: string | null = null): void {
    const result = this.db.discover(jobId, folder, now, source, title);
    if (!result.inserted) return;
    this.emit(result.job, "job_found", "discovered", "discovered", title);
    this.logger.info({ jobId, source }, "job discovered");
    this.metrics.incrementDiscovered(source);
  }

  private async poll(previous: JobRow, signals: WebhookSignalRow[] = []): Promise<boolean> {
    const checkedAt = new Date().toISOString();
    let job: ScriberrJob;
    try {
      job = await this.api.getJob(previous.job_id);
    } catch (error) {
      const missing = error instanceof ScriberrApiError && error.status === 404;
      const wasMissing = previous.sidecar_state === "job_missing";
      const superseded = previous.superseded_at !== null;
      this.db.updateJob(previous.job_id, {
        last_checked_at: checkedAt,
        // A superseded job was deleted by the duplicate resolution, so a 404 is expected and not an error.
        ...(superseded ? {} : { last_error: this.safeError(error) }),
        ...(missing && !superseded ? { scriberr_status: "not_found", sidecar_state: "job_missing" } : {})
      });
      if (missing && superseded) {
        this.logger.info({ jobId: previous.job_id }, "Scriberr job confirmed gone after supersession; record left untouched");
        return true;
      }
      if (missing) {
        if (!wasMissing) this.db.recordJobState(this.db.getJob(previous.job_id)!, checkedAt);
        this.logger.info({ jobId: previous.job_id }, "Scriberr job no longer exists; marked terminal until a new signal arrives");
        return true;
      }
      this.logger.warn({ jobId: previous.job_id, error: this.safeError(error) }, "Scriberr job lookup failed");
      return false;
    }

    let current = this.db.getJob(previous.job_id)!;
    if (terminalStates.has(current.sidecar_state) && ["uploaded", "pending", "processing"].includes(job.status)) {
      current = this.db.startNewAttempt(previous.job_id, checkedAt);
      this.logger.info({ jobId: previous.job_id, attempt: current.attempt }, "Scriberr job rerun detected");
    }
    this.db.updateJob(previous.job_id, {
      title: job.title?.trim() || current.title,
      scriberr_status: job.status,
      last_checked_at: checkedAt,
      last_error: job.error_message ?? null
    });
    current = this.db.getJob(previous.job_id)!;
    await this.captureRecordingMetadata(job, current);
    current = this.db.getJob(previous.job_id)!;

    if (job.status === "uploaded" || job.status === "pending") {
      this.transition(current, "pending_transcription", "pending_transcription", job.status, job.title);
      await this.syncNotebook(job);
      return true;
    }
    if (job.status === "processing") {
      this.transition(current, "processing_transcription", "transcription_processing", job.status, job.title);
      await this.syncNotebook(job);
      return true;
    }
    if (job.status === "failed") {
      if (!current.last_error) {
        this.db.updateJob(previous.job_id, { last_error: "Scriberr reported transcription failure" });
      }
      this.transition(this.db.getJob(previous.job_id)!, "transcription_failed", "transcription_failed", job.status, job.title);
      await this.syncNotebook(job);
      return true;
    }
    if (job.status === "completed") {
      await this.handleCompleted(
        current,
        job,
        signals.some((signal) => signal.event_type.startsWith("summary."))
      );
      await this.mqtt.flush();
      const summaryFailure = signals.find((signal) => signal.event_type === "summary.failed");
      if (summaryFailure) {
        this.db.updateJob(previous.job_id, {
          last_error: summaryFailure.error_message ?? "Scriberr reported summary failure"
        });
        current = this.db.getJob(previous.job_id)!;
        this.transition(current, "summary_failed", "summary_failed", job.status, job.title);
      }
      await this.syncNotebook(job);
      await this.markReady(job);
    }
    return true;
  }

  private async handleCompleted(row: JobRow, job: ScriberrJob, forceSummaryCheck = false): Promise<void> {
    const nowMs = Date.now();
    const summaryCheckKey = `${job.id}:${row.attempt}`;
    const lastSummaryCheck = this.summaryCheckedAt.get(summaryCheckKey) ?? 0;
    if (!forceSummaryCheck && nowMs - lastSummaryCheck < this.config.summaryPollIntervalMs) return;
    this.summaryCheckedAt.set(summaryCheckKey, nowMs);
    let current = this.db.getJob(row.job_id)!;
    if (!["transcription_complete", "summary_pending", "summary_processing", "summary_complete", "summary_failed", "job_ready"].includes(current.sidecar_state)) {
      this.transition(current, "transcription_complete", "transcription_complete", job.status, job.title);
      current = this.db.getJob(row.job_id)!;
    }

    await this.captureDisplayTitle(job, current);
    current = this.db.getJob(row.job_id)!;

    let summaryContent = current.summary_baseline_id ? "" : job.summary?.trim() ?? "";
    if (!summaryContent || current.summary_baseline_id) {
      try {
        const summary = await this.api.getSummary(job.id);
        const isPreviousAttempt = current.summary_baseline_id && (!summary.id || summary.id === current.summary_baseline_id);
        summaryContent = isPreviousAttempt ? "" : summary.content?.trim() || "";
      } catch (error) {
        this.logger.debug({ jobId: job.id, error: this.safeError(error) }, "summary lookup failed");
      }
    }

    if (summaryContent) {
      this.db.updateJob(row.job_id, { summary_expected: 1, summary_baseline_id: null });
      // A terminal job may be polled once to backfill recording metadata. Keep its
      // ready state even when the notebook can no longer be synchronized.
      if (current.sidecar_state !== "job_ready") {
        this.transition(current, "summary_complete", "summary_complete", job.status, job.title);
      }
      return;
    }

    current = this.db.getJob(row.job_id)!;
    if (current.sidecar_state === "job_ready" && current.job_ready_outcome === "ready_with_warnings" && current.summary_expected === 1) {
      return;
    }
    if (current.summary_expected === 0) return;
    let settings: ScriberrSummarySettings;
    try {
      settings = await this.api.getSummarySettings();
    } catch (error) {
      const unsupported = error instanceof ScriberrApiError && error.status === 404;
      if (unsupported && !this.config.autogenerateSummary) {
        this.db.updateJob(row.job_id, { summary_expected: 0 });
        this.logger.info({ jobId: job.id }, "summary settings unavailable and sidecar generation disabled; transcription is terminal");
        return;
      }
      if (this.config.autogenerateSummary) this.db.updateJob(row.job_id, { summary_expected: 1 });
      this.transition(this.db.getJob(row.job_id)!, "summary_pending", "summary_pending", job.status, job.title);
      this.logger.warn(
        { jobId: job.id, error: this.safeError(error) },
        "Scriberr auto-summary settings lookup failed; deferring sidecar summary request"
      );
      return;
    }

    const summaryExpected = Boolean(settings.auto_summarize || this.config.autogenerateSummary);
    this.db.updateJob(row.job_id, { summary_expected: summaryExpected ? 1 : 0 });
    if (!summaryExpected) {
      this.logger.info({ jobId: job.id }, "summary generation disabled; transcription is terminal");
      return;
    }

    current = this.db.getJob(row.job_id)!;
    const now = Date.now();
    const deadline = current.summary_deadline_at ? Date.parse(current.summary_deadline_at) : now + this.config.summaryTimeoutMs;
    if (!current.summary_deadline_at) {
      this.db.updateJob(row.job_id, { summary_deadline_at: new Date(deadline).toISOString() });
      current = this.db.getJob(row.job_id)!;
    }
    if (now >= deadline) {
      this.db.updateJob(row.job_id, { last_error: "Summary generation timed out" });
      current = this.db.getJob(row.job_id)!;
      this.transition(current, "summary_failed", "summary_failed", job.status, job.title);
      return;
    }

    this.transition(current, "summary_pending", "summary_pending", job.status, job.title);
    current = this.db.getJob(row.job_id)!;
    if (settings.auto_summarize) {
      this.logger.debug({ jobId: job.id }, "waiting for Scriberr automatic summary");
      return;
    }
    if (!this.config.autogenerateSummary || current.summary_requested_at) return;

    this.startSummaryRequest(current, job);
  }

  private async captureDisplayTitle(job: ScriberrJob, row: JobRow): Promise<void> {
    if (!this.jobTitleGenerator || row.display_title_attempt === row.attempt) return;
    try {
      const displayTitle = await this.jobTitleGenerator.generate(job, row.first_seen_at);
      this.db.updateJob(row.job_id, { display_title: displayTitle, display_title_attempt: row.attempt });
      this.logger.info({ jobId: job.id }, "job display title generated");
    } catch (error) {
      this.db.updateJob(row.job_id, { display_title_attempt: row.attempt });
      this.logger.warn({ jobId: job.id, error: this.safeError(error) }, "job display title generation failed; using source title");
    }
  }


  private startSummaryRequest(row: JobRow, job: ScriberrJob): void {
    if (this.activeSummaryRequests.has(job.id)) return;

    const startedAt = new Date().toISOString();
    this.db.updateJob(row.job_id, { summary_requested_at: startedAt, summary_started_at: startedAt });
    this.transition(this.db.getJob(row.job_id)!, "summary_processing", "summary_processing", job.status, job.title);
    this.activeSummaryRequests.add(job.id);

    void this.api.requestSummary(job)
      .then(() => {
        void this.runCycle().catch((error: unknown) => {
          this.logger.error({ jobId: job.id, error: this.safeError(error) }, "post-summary cycle failed");
        });
      })
      .catch(async (error: unknown) => {
        const message = this.safeError(error);
        this.db.updateJob(row.job_id, { summary_requested_at: null, last_error: message });
        const failed = this.db.getJob(row.job_id)!;
        this.transition(failed, "summary_failed", "summary_failed", job.status, job.title);
        this.logger.warn({ jobId: job.id, error: message }, "summary request failed");
        await this.mqtt.flush();
        await this.syncNotebook(job);
        await this.markReady(job);
      })
      .finally(() => {
        this.activeSummaryRequests.delete(job.id);
      });
  }

  private transition(row: JobRow, state: SidecarState, eventType: string, status: string, title?: string | null): void {
    if (row.sidecar_state === state) return;
    const previousState = row.sidecar_state;
    this.db.updateJob(row.job_id, { sidecar_state: state });
    const updated = this.db.getJob(row.job_id)!;
    this.db.recordJobState(updated);
    this.emit(updated, eventType, state, status, title);
    this.logger.info({
      jobId: row.job_id,
      attempt: updated.attempt,
      source: updated.source,
      previousState,
      state,
      scriberrStatus: status,
      eventType
    }, "job state changed");
    if (eventType.startsWith("transcription_")) this.db.updateJob(row.job_id, { transcription_event_at: new Date().toISOString() });
    if (eventType.startsWith("summary_")) this.db.updateJob(row.job_id, { summary_event_at: new Date().toISOString() });
  }

  private emit(row: JobRow, eventType: string, _state: SidecarState, status: string, title?: string | null): void {
    const completedAt = Date.now();
    if (eventType === "transcription_complete") {
      this.metrics.observeDuration("transcription", (completedAt - Date.parse(row.first_seen_at)) / 1000);
    }
    if (eventType === "summary_complete") {
      const startedAt = row.summary_started_at ?? row.transcription_event_at;
      if (startedAt) this.metrics.observeDuration("summary", (completedAt - Date.parse(startedAt)) / 1000);
    }

    const inserted = Boolean(this.config.mqttUrl) && this.db.ensureEvent(row, eventType, {
      event: eventType,
      job_id: row.job_id,
      title: row.display_title ?? title ?? null,
      status,
      source: row.source,
      attempt: row.attempt,
      occurred_at: new Date().toISOString(),
      scriberr_url: this.config.scriberrPublicUrl,
      ...(eventType.endsWith("_failed") && row.last_error ? { error: this.safeError(row.last_error) } : {})
    });
    this.logger.debug({
      jobId: row.job_id,
      attempt: row.attempt,
      eventType,
      queued: inserted,
      mqttEnabled: Boolean(this.config.mqttUrl)
    }, !this.config.mqttUrl
      ? "MQTT event skipped because MQTT is disabled"
      : inserted ? "MQTT event queued" : "MQTT event already queued");
  }

  private safeError(error: unknown): string {
    return sanitizeError(error instanceof ScriberrApiError ? error.message : error);
  }

  private shouldPoll(job: JobRow, signals: WebhookSignalRow[] = []): boolean {
    // Superseded jobs are intentionally deleted from Scriberr; never poll them again.
    if (job.superseded_at !== null) return false;
    const elapsed = job.last_checked_at ? Date.now() - Date.parse(job.last_checked_at) : Number.POSITIVE_INFINITY;
    const hasNewSignal = signals.some((signal) => !job.last_checked_at || Date.parse(signal.received_at) > Date.parse(job.last_checked_at));
    if (hasNewSignal) return true;
    if (this.notebook?.needsReconciliation(job.job_id)) return true;
    if (job.scriberr_status === "not_found") return false;
    if (terminalStates.has(job.sidecar_state)) {
      return job.recording_metadata_checked_at === null
        || (Boolean(this.jobTitleGenerator) && job.display_title_attempt !== job.attempt);
    }
    if (job.last_error && elapsed < failedPollBackoffMs) return false;
    return true;
  }

  private async captureRecordingMetadata(job: ScriberrJob, row: JobRow): Promise<void> {
    const filename = row.recording_filename ?? recordingFilename(job);
    const durationSeconds = row.recording_duration_seconds ?? transcriptDurationSeconds(job.transcript);
    let sizeBytes = row.recording_size_bytes;
    if (sizeBytes === null) {
      try {
        sizeBytes = (await this.api.getAudioMetadata(job.id)).sizeBytes;
      } catch (error) {
        this.logger.debug({ jobId: job.id, error: this.safeError(error) }, "recording metadata lookup failed");
      }
    }
    this.db.updateJob(row.job_id, {
      recording_filename: filename,
      recording_size_bytes: sizeBytes,
      recording_duration_seconds: durationSeconds,
      recording_metadata_checked_at: new Date().toISOString()
    });
  }

  private pollPriority(job: JobRow): number {
    if (this.notebook?.needsReconciliation(job.job_id)) return -1;
    if (["pending_transcription", "processing_transcription", "summary_pending", "summary_processing"].includes(job.sidecar_state)) return 0;
    if (job.sidecar_state === "discovered" && !job.last_error) return 1;
    if (terminalStates.has(job.sidecar_state)) return 3;
    return 2;
  }

  private async syncNotebook(job: ScriberrJob): Promise<void> {
    if (!this.notebook) return;
    // Core MQTT events should not wait for a slower notebook API.
    await this.mqtt.flush();
    const current = this.db.getJob(job.id);
    if (current) await this.notebook.sync(job, current);
  }

  private async markReady(job: ScriberrJob): Promise<void> {
    const row = this.db.getJob(job.id);
    if (!row || row.job_ready_suppressed === 1 || row.sidecar_state === "transcription_failed" || row.summary_expected === null) return;
    const summaryExpected = row.summary_expected === 1;
    if (summaryExpected && !["summary_complete", "summary_failed", "job_ready"].includes(row.sidecar_state)) return;
    if (!summaryExpected && !job.transcript?.trim()) return;

    const notebookReadiness = this.notebook?.readiness(job, row, summaryExpected);
    if (notebookReadiness && !notebookReadiness.ready) return;
    const outcome: JobReadyOutcome = notebookReadiness?.warning || row.sidecar_state === "summary_failed"
      ? "ready_with_warnings"
      : "ready";
    const occurredAt = row.job_ready_at ?? new Date().toISOString();
    const payload: JobReadyPayload = {
      event: "job_ready",
      job_id: row.job_id,
      title: row.display_title ?? (job.title?.trim() || `Scriberr recording ${row.job_id}`),
      outcome,
      attempt: row.attempt,
      notion_url: notebookReadiness?.pageUrl ?? null,
      scriberr_url: `${this.config.scriberrPublicUrl}/audio/${encodeURIComponent(row.job_id)}`,
      occurred_at: occurredAt
    };

    if (this.config.mqttUrl) this.db.ensureEvent(row, "job_ready", payload);
    this.notifications?.enqueue(row, payload);
    if (row.sidecar_state !== "job_ready") {
      this.db.updateJob(row.job_id, {
        sidecar_state: "job_ready",
        job_ready_at: occurredAt,
        job_ready_outcome: outcome
      });
      this.db.recordJobState(this.db.getJob(row.job_id)!, occurredAt);
      this.logger.info({ jobId: row.job_id, attempt: row.attempt, outcome }, "job is ready");
    }
  }
}

function recordingFilename(job: ScriberrJob): string | null {
  const title = job.title?.trim();
  if (title) return title;
  const source = job.merged_audio_path || job.audio_path;
  return source ? path.basename(source) : null;
}

function transcriptDurationSeconds(transcript: string | null | undefined): number | null {
  if (!transcript?.trim()) return null;
  try {
    const parsed = JSON.parse(transcript) as { segments?: Array<{ end?: unknown }> };
    const ends = parsed.segments?.map((segment) => segment.end).filter((end): end is number => typeof end === "number" && Number.isFinite(end) && end >= 0) ?? [];
    return ends.length > 0 ? Math.max(...ends) : null;
  } catch {
    return null;
  }
}
