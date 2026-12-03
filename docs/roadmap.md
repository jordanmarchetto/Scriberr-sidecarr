# Roadmap and Current Status

> Last audited: 2026-12-03, through `1b33226`. This is the canonical source for shipped capabilities and planned work. “Shipped” means merged to `main` and published in its image; a particular Docker stack may still need to pull and recreate its container. Local phase documents under `scratch/completed/` preserve design rationale and historical delivery plans.

## Shipped

- Signed Scriberr webhook discovery with automatic filesystem/API fallback and missed-job reconciliation.
- Durable lifecycle state, bounded retries, terminal-job polling suppression, health checks, metrics, and optional MQTT events.
- Progressive Notion pages with audio or a fallback link, recording metadata, summary, transcript, user-owned Notes, classification scaffolding, and archived processing attempts.
- Durable `job_ready` notifications through optional MQTT, webhook, and SMTP destinations.
- Responsive authenticated Sidecarr UI for setup, settings, health, recent jobs, warnings, attempt history, and delivery outcomes.
- Likely-duplicate warnings for the same filename (case-insensitive, ignoring outer whitespace) discovered within one hour.
- Duplicate-resolution workflow in the job UI: the candidate group is presented together with the longest recording recommended (ties broken by size, then recency), a per-candidate preview of the Scriberr job, managed Notion page, and Sidecarr record, an explicit confirmation gate, and a minimal audit. Confirming permanently deletes the superseded jobs in Scriberr and marks them superseded in Sidecarr; nothing is ever cleaned up automatically.
- Re-transcription from Sidecarr or a managed Notion page, including queued cancellation during summary work and preservation of prior Notion content.
- Recovery actions for dismissed Notion warnings and missing managed pages.
- Sidecarr-owned dated titles generated through the summary template's model (falling back to Scriberr's default; the summary model is never used because titles see the full transcript and a small model may lack the context window), while preserving the original Scriberr filename.
- Stable deep links from Notion to Sidecarr job details.
- Trimming long recordings from the job page: a silence-detection or manual range is cut with ffmpeg and uploaded to Scriberr as a **new job** (a Trimmed Recording); the original is untouched. See [ADR 0001](adr/0001-trimmed-recordings-are-new-jobs.md).

## Later product work

### Split and merge recordings

Trimming stores a single [start, end] range per action. Splitting a recording into several new jobs and merging several recordings into one are natural extensions of the same primitive (a segment list, or several source jobs). Define ordering, titles, and page identity before implementation.

### Combine related recordings into one appointment

Several intentional recordings from one appointment—such as separate conversations with a nurse, nurse practitioner, and doctor—should be able to contribute to one appointment-level Notion page. This is aggregation, not duplicate cleanup: every source recording remains valid. Define appointment identity, ordering, combined summaries, notifications, and the fate of existing per-recording pages before implementation.

### Classification and correction

- Use the authenticated Sidecarr job page as the primary correction surface; managed Notion pages link to it.
- Infer person, appointment type, and tags with confidence and human review.
- Keep user-confirmed values authoritative; never silently overwrite them.
- Preserve raw Scriberr output and represent corrections as versioned overlays.
- Keep speaker mappings recording-specific.
- Allow one active content revision per job initially and produce a new readiness transition when it settles.
- Reuse Scriberr's supported contextual LLM APIs where practical; add a provider-independent Sidecarr AI boundary only if the required interactions exceed what Scriberr supports.
- Decide the classification taxonomy, how direct Notion edits participate, and summary regeneration rules in a focused design checkpoint before implementation.

### Notifications and follow-up

- Add failure-specific alerts if operational experience shows they are needed.
- Consider interactive clarification for ambiguous classifications only after authentication, privacy, retry, and reply-routing behavior are defined.

## Operational backlog

- Shared logging/observability utilities if current structured logs become difficult to evolve consistently.
- Adaptive polling intervals.
- Uptime Kuma monitors, alerting, and a small metrics dashboard.
- Configurable job-ID matching for nonstandard Scriberr directory layouts.
- Multi-architecture images if deployment expands beyond the current host architecture.
- Configuration audit history.
- Notebook-provider migration or continued synchronization across providers.
- Separate-host authentication and finer-grained authorization.
- Stronger notification-delivery recovery and manual resend/resync actions.
- Retention and privacy controls for audio, transcripts, and summaries.

## Documentation map

- `docs/*.md` describes supported operation and configuration.
- `scratch/completed/phase-1-architecture.md` and `scratch/completed/phase-2-architecture.md` preserve discovery and lifecycle design history.
- `scratch/completed/phase-3-*` records the implemented Notion design.
- `scratch/completed/phase-4-*` records the implemented readiness/notification design.
- `scratch/completed/phase-5-*` records the implemented UI design and its deferred correction model.
- `scratch/todos/` holds workable implementation todos; this roadmap is the canonical source for all planned work.
