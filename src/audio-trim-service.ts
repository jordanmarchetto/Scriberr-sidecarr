import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import type { ScriberrApi } from "./scriberr-api.js";
import { ScriberrApiError } from "./scriberr-api.js";
import type { ScriberrJob } from "./types.js";

export class AudioTrimError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "AudioTrimError";
  }
}

export interface TrimRange {
  startSeconds: number;
  endSeconds: number;
}

export interface TrimmedRecording {
  jobId: string;
  title: string;
  status: string;
}

interface ToolOutput {
  stdout: string;
  stderr: string;
}

type ToolRunner = (tool: "ffmpeg" | "ffprobe", args: string[]) => Promise<ToolOutput>;

const silenceNoiseDb = -30;
const silenceMinSeconds = 3;
export const minTrimSeconds = 1;
const toolTimeoutMs = 5 * 60 * 1000;

const defaultToolRunner: ToolRunner = (tool, args) => new Promise((resolve, reject) => {
  execFile(tool, args, { timeout: toolTimeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) reject(error);
    else resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
  });
});

const contentTypes: Record<string, string> = {
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg"
};

export function validateTrimRange(range: TrimRange): void {
  const { startSeconds, endSeconds } = range;
  if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
    throw new AudioTrimError(422, "The trim range is invalid");
  }
  if (startSeconds < 0) throw new AudioTrimError(422, "The trim start must be zero or later");
  if (endSeconds <= startSeconds) throw new AudioTrimError(422, "The trim end must be after the start");
  if (endSeconds - startSeconds < minTrimSeconds) {
    throw new AudioTrimError(422, `The trimmed recording must be at least ${minTrimSeconds} second long`);
  }
}

interface SilenceEvent {
  kind: "start" | "end";
  at: number;
}

/**
 * Maps ffmpeg silencedetect output onto a speech range. Leading silence: when the
 * file opens in silence, the content starts at the first silence_end. Trailing
 * silence: when the file ends in silence, the content ends at the last
 * silence_start. Returns null when no usable range exists.
 */
export function parseSilenceReport(report: string, durationSeconds: number): TrimRange | null {
  const events: SilenceEvent[] = [];
  for (const line of report.split(/\r?\n/)) {
    const match = line.match(/silence_(start|end):\s*(-?[\d.]+)/);
    if (match) events.push({ kind: match[1] === "start" ? "start" : "end", at: Number(match[2]) });
  }
  // A leading silence only exists when the file opens in silence; ffmpeg reports
  // the first sample as a (possibly slightly negative) silence_start at time zero.
  let start = 0;
  const first = events[0];
  if (first && first.kind === "start" && first.at < 0.1) {
    const firstEnd = events.find((event) => event.kind === "end");
    if (!firstEnd) return null;
    start = firstEnd.at;
  }
  let end = durationSeconds;
  const last = events[events.length - 1];
  if (last && last.kind === "start") end = last.at;
  if (end - start < minTrimSeconds) return null;
  return { startSeconds: roundSeconds(start), endSeconds: roundSeconds(end) };
}

function roundSeconds(value: number): number {
  return Math.round(value * 100) / 100;
}

export class AudioTrimService {
  constructor(
    private readonly api: ScriberrApi,
    private readonly logger: pino.Logger,
    private readonly runTool: ToolRunner = defaultToolRunner
  ) {}

  async proposeSilenceRange(jobId: string): Promise<TrimRange | null> {
    const directory = await this.workDirectory();
    try {
      let inputPath: string;
      try {
        inputPath = await this.downloadAudio(jobId, directory);
      } catch (error) {
        if (error instanceof AudioTrimError && error.status === 404) return null;
        throw error;
      }
      const duration = await this.probeDuration(inputPath);
      if (duration === null) return null;
      const report = await this.runTool("ffmpeg", [
        "-hide_banner",
        "-i",
        inputPath,
        "-af",
        `silencedetect=noise=${silenceNoiseDb}dB:d=${silenceMinSeconds}`,
        "-f",
        "null",
        "-"
      ]);
      const range = parseSilenceReport(report.stderr, duration);
      this.logger.info({ jobId, range }, "silence range proposed");
      return range;
    } finally {
      await this.cleanup(directory);
    }
  }

  async createTrimmedRecording(jobId: string, range: TrimRange): Promise<TrimmedRecording> {
    let sourceJob: ScriberrJob;
    try {
      sourceJob = await this.api.getJob(jobId);
    } catch (error) {
      if (error instanceof ScriberrApiError && error.status === 404) {
        throw new AudioTrimError(404, "The job does not exist in Scriberr");
      }
      throw new AudioTrimError(502, "Unable to read the job from Scriberr");
    }
    if (sourceJob.is_multi_track) {
      throw new AudioTrimError(409, "Multi-track recordings cannot be trimmed yet");
    }
    validateTrimRange(range);
    const directory = await this.workDirectory();
    try {
      const inputPath = await this.downloadAudio(sourceJob.id, directory);
      const outputPath = path.join(directory, "trimmed.mp3");
      await this.runTool("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        String(range.startSeconds),
        "-i",
        inputPath,
        "-t",
        String(roundSeconds(range.endSeconds - range.startSeconds)),
        "-c",
        "copy",
        outputPath
      ]);
      const bytes = await readFile(outputPath);
      if (bytes.length === 0) throw new AudioTrimError(502, "ffmpeg produced an empty trimmed file");
      const title = `${sourceJob.title?.trim() || "Recording"} (trimmed)`;
      let job: ScriberrJob;
      try {
        job = await this.api.uploadAudio({ filename: `${randomUUID()}.mp3`, title, bytes });
      } catch (error) {
        throw new AudioTrimError(502, "Unable to upload the trimmed recording to Scriberr");
      }
      try {
        await this.api.startTranscription(job.id, sourceJob.parameters ?? {});
      } catch (error) {
        this.logger.warn({ jobId: job.id, error: String(error) }, "trimmed recording uploaded but transcription did not start");
        throw new AudioTrimError(502, "The trimmed copy was uploaded but Scriberr could not start its transcription");
      }
      this.logger.info({ sourceJobId: sourceJob.id, trimmedJobId: job.id, ...range }, "trimmed recording uploaded and queued for transcription");
      return { jobId: job.id, title: job.title ?? title, status: job.status };
    } finally {
      await this.cleanup(directory);
    }
  }

  async streamJobAudio(jobId: string): Promise<Response> {
    try {
      return await this.api.getAudio(jobId);
    } catch (error) {
      if (error instanceof ScriberrApiError && error.status === 404) {
        throw new AudioTrimError(404, "The job has no audio file");
      }
      throw error;
    }
  }

  private async workDirectory(): Promise<string> {
    try {
      return await mkdtemp(path.join(tmpdir(), "sidecarr-trim-"));
    } catch (error) {
      throw new AudioTrimError(502, `Unable to prepare a temporary directory: ${String(error)}`);
    }
  }

  private async downloadAudio(jobId: string, directory: string): Promise<string> {
    let response: Response;
    try {
      response = await this.api.getAudio(jobId);
    } catch (error) {
      if (error instanceof ScriberrApiError && error.status === 404) {
        throw new AudioTrimError(404, "The job has no audio file");
      }
      throw new AudioTrimError(502, "Unable to download the recording from Scriberr");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) throw new AudioTrimError(502, "Scriberr returned an empty audio file");
    const extension = contentTypes[response.headers.get("content-type")?.split(";")[0] ?? ""] ?? ".mp3";
    const inputPath = path.join(directory, `source${extension}`);
    await writeFile(inputPath, bytes);
    return inputPath;
  }

  private async probeDuration(inputPath: string): Promise<number | null> {
    try {
      const output = await this.runTool("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        inputPath
      ]);
      const duration = Number(output.stdout.trim());
      return Number.isFinite(duration) && duration > 0 ? duration : null;
    } catch {
      return null;
    }
  }

  private async cleanup(directory: string): Promise<void> {
    await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
      this.logger.debug({ directory, error: String(error) }, "trim work directory cleanup failed");
    });
  }
}
