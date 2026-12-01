# Trim long recordings

When a recording runs on — for example, because you forgot to hit stop — you can cut out a time range and publish it as a new recording. The original is never modified.

## Using it

Open a job in the Sidecarr UI and scroll to **Trim recording**.

1. Set a range:
   - **Trim silence** — proposes the speech range automatically. Leading and trailing silence are cut; a stretch counts as silence when it stays below −30 dB for at least 3 seconds.
   - **Start at playhead** / **End at playhead** — set either end to the current playback position.
   - Or enter the seconds directly.
2. **Create trimmed copy** — uploads the cut to Scriberr as a new job.

The trimmed copy is transcribed with the source recording's settings and gets its own LLM title, Notion page, and job-ready notification, exactly like any other recording. The original job and its results are unaffected.

## Limits

- Multi-track recordings cannot be trimmed yet.
- The trimmed range must be at least 1 second long.
- A trimmed copy over 20 MiB is linked in Notion instead of embedded, the same rule that applies to all audio.
