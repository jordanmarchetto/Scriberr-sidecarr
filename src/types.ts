export type ScriberrStatus = "uploaded" | "pending" | "processing" | "completed" | "failed" | string;

export type ScriberrJob = {
  id: string;
  status: ScriberrStatus;
  title?: string | null;
  transcript?: string | null;
  summary?: string | null;
  error_message?: string | null;
  created_at?: string;
  updated_at?: string;
  audio_path?: string | null;
  merged_audio_path?: string | null;
  is_multi_track?: boolean;
  parameters?: Record<string, unknown>;
};

export type ScriberrAudioMetadata = {
  sizeBytes: number | null;
};

export type ScriberrJobListResponse = {
  jobs: ScriberrJob[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    pages: number;
  };
};

export type ScriberrSummary = {
  id?: string;
  transcription_id?: string;
  content?: string | null;
  created_at?: string;
};

export type SidecarState =
  | "discovered"
  | "pending_transcription"
  | "processing_transcription"
  | "transcription_complete"
  | "summary_pending"
  | "summary_processing"
  | "summary_complete"
  | "job_ready"
  | "job_missing"
  | "transcription_failed"
  | "summary_failed";

export type JobRow = {
  job_id: string;
  title: string | null;
  display_title: string | null;
  display_title_attempt: number | null;
  source: string;
  transcript_folder: string;
  first_seen_at: string;
  last_seen_at: string | null;
  last_checked_at: string | null;
  scriberr_status: string | null;
  sidecar_state: SidecarState;
  attempt: number;
  transcription_event_at: string | null;
  summary_event_at: string | null;
  summary_requested_at: string | null;
  summary_started_at: string | null;
  summary_deadline_at: string | null;
  summary_expected: number | null;
  summary_baseline_id: string | null;
  job_ready_at: string | null;
  job_ready_outcome: "ready" | "ready_with_warnings" | null;
  job_ready_suppressed: number;
  recording_filename: string | null;
  recording_size_bytes: number | null;
  recording_duration_seconds: number | null;
  recording_metadata_checked_at: string | null;
  last_error: string | null;
  superseded_at: string | null;
  created_at: string;
  updated_at: string;
};

export type JobActionStatus = "queued" | "starting" | "started" | "cancelled" | "failed";

export type JobActionRow = {
  id: number;
  job_id: string;
  action: "retranscribe";
  status: JobActionStatus;
  requested_at: string;
  updated_at: string;
  started_at: string | null;
  cancelled_at: string | null;
  error: string | null;
};

export type JobStateHistoryRow = {
  id: number;
  job_id: string;
  attempt: number;
  sidecar_state: SidecarState;
  scriberr_status: string | null;
  error: string | null;
  occurred_at: string;
};

export type DuplicateResolutionRow = {
  canonical_job_id: string;
  candidate_job_id: string;
  requested_at: string;
};

export type ScriberrSummaryTemplate = {
  id: string;
  name: string;
  model?: string | null;
  prompt: string;
  include_speaker_info?: boolean;
};

export type ScriberrSummarySettings = {
  default_model?: string;
  auto_summarize?: boolean;
  default_template_id?: string | null;
};

export type ScriberrWebhookEvent =
  | "recording.uploaded"
  | "transcription.completed"
  | "transcription.failed"
  | "summary.completed"
  | "summary.failed";

export type ScriberrWebhookPayload = {
  schema_version: "1";
  event: ScriberrWebhookEvent;
  job_id: string;
  title?: string;
  status: string;
  audio_path?: string;
  transcript?: string;
  summary?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  occurred_at: string;
};

export type ScriberrWebhook = {
  id: string;
  name: string;
  url: string;
  events: ScriberrWebhookEvent[];
  enabled: boolean;
  has_secret: boolean;
};

export type ScriberrWebhookInput = {
  name: string;
  url: string;
  events: ScriberrWebhookEvent[];
  enabled: boolean;
  secret: string;
};

export type WebhookSignalRow = {
  delivery_id: string;
  job_id: string;
  event_type: ScriberrWebhookEvent;
  occurred_at: string;
  received_at: string;
  error_message: string | null;
};
