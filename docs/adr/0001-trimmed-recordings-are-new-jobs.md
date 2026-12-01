# A Trimmed Recording is a new Scriberr Job

Sidecarr's trim action cuts a time range out of a job's audio. The motivating incident: a phone recording that ran on because the user forgot to hit stop, producing a 40-minute file whose transcript and summary were already correct but whose audio is mostly trailing silence.

We considered three destinations for the trimmed file:

1. **Replace only the Notion page's copy of the audio** — the smallest change, but the Scriberr job keeps the full-length file, the next re-transcription re-attaches it (the page "un-trims"), and the Scriberr app itself still plays the long file.
2. **Replace the job's audio in place** — requires a new API endpoint in the Scriberr fork (its upload endpoint derives the job ID from the filename, so it cannot replace an existing job) plus a re-transcription of audio whose transcript was largely unchanged.
3. **Upload the trimmed file as a brand-new job** — chosen. Scriberr's existing `POST /api/v1/transcription/upload` needs no changes, the new job flows through Sidecarr's existing webhook discovery, transcription, summary, and Notion pipeline unmodified, and the original recording is never touched.

The cost is a second Notion page and a redundant transcription; the benefit is that a trim behaves exactly like a fresh upload and no other system is modified.
