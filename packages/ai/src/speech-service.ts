import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Context,
  KIMINO_SERVICES,
  Service,
  type KiminoConfig,
  type PluginHealthService,
  type SpeechService,
  type TranscribeOptions,
  type TranscriptionResult,
} from '@kimino/core';
import type { FetchLike } from './embedding-service.js';
import { LiveAiEnvResolver } from './env-resolver.js';
import {
  ResourceTracker,
  createAbortError,
  createTimeoutError,
  isAbortError,
  type ExecFileOptions,
  type ExecFileRunner,
} from './lifecycle.js';

const SPEECH_PROVIDER_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  groq: 'https://api.groq.com/openai/v1',
};

const MIME_EXTENSION_MAP: Record<string, string> = {
  'audio/ogg': '.ogg',
  'application/ogg': '.ogg',
  'audio/opus': '.ogg',
  'audio/oga': '.oga',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/amr': '.amr',
  'audio/amr-wb': '.amr',
  'audio/wav': '.wav',
  'audio/wave': '.wav',
  'audio/x-wav': '.wav',
  'audio/webm': '.webm',
  'audio/flac': '.flac',
};

const WHISPER_TIMESTAMP_PREFIX_REGEX =
  /^\s*\[\d{2,}:?\d{2}:\d{2}(?:[.,]\d+)?\s*-->\s*\d{2,}:?\d{2}:\d{2}(?:[.,]\d+)?\]\s*/;

export class SpeechError extends Error {
  readonly statusCode?: number;

  constructor(message: string, options?: { statusCode?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SpeechError';
    if (options?.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
  }
}

export interface WavMetadata {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  byteRate: number;
  dataBytes: number;
  durationMs: number;
}

export interface SpeechServiceOptions {
  /** Optional static config override (defaults to `kimino.config` from Cordis context). */
  config?: KiminoConfig;
  /** Optional health service override (defaults to `kimino.health` from Cordis context). */
  health?: PluginHealthService;
  /** Environment dictionary for resolving `apiKeyEnv` (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Custom child-process runner for deterministic `ffmpeg` / `whisper-cli` unit tests. */
  execFileFn?: ExecFileRunner;
  /** Custom `fetch` implementation for deterministic Cloud STT unit tests. */
  fetchFn?: FetchLike;
  /** Temporary directory root for isolated transcoding sandboxes (defaults to `os.tmpdir()`). */
  tempDir?: string;
  /** Subprocess & HTTP request timeout in milliseconds (default: `60_000`). */
  timeoutMs?: number;
  /** Skip checking `modelPath` existence on disk before invoking custom `execFileFn` (default: `false`). */
  skipModelFileCheck?: boolean;
  /** Optional shared `ResourceTracker` owned by `AiPlugin`. */
  tracker?: ResourceTracker;
}

/**
 * Infers a safe temporary filename extension from `mimeType` or audio magic bytes.
 */
export function inferAudioExtension(audio: Uint8Array, mimeType?: string): string {
  if (mimeType) {
    const cleanMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    const mapped = MIME_EXTENSION_MAP[cleanMime];
    if (mapped) {
      return mapped;
    }
  }

  if (audio.length >= 12) {
    // RIFF....WAVE
    if (
      audio[0] === 0x52 &&
      audio[1] === 0x49 &&
      audio[2] === 0x46 &&
      audio[3] === 0x46 &&
      audio[8] === 0x57 &&
      audio[9] === 0x41 &&
      audio[10] === 0x56 &&
      audio[11] === 0x45
    ) {
      return '.wav';
    }
    // ISO BMFF ....ftyp (m4a / mp4)
    if (
      audio[4] === 0x66 &&
      audio[5] === 0x74 &&
      audio[6] === 0x79 &&
      audio[7] === 0x70
    ) {
      return '.m4a';
    }
  }

  if (audio.length >= 5) {
    // #!AMR
    if (
      audio[0] === 0x23 &&
      audio[1] === 0x21 &&
      audio[2] === 0x41 &&
      audio[3] === 0x4d &&
      audio[4] === 0x52
    ) {
      return '.amr';
    }
  }

  if (audio.length >= 4) {
    // OggS
    if (
      audio[0] === 0x4f &&
      audio[1] === 0x67 &&
      audio[2] === 0x67 &&
      audio[3] === 0x53
    ) {
      return '.ogg';
    }
    // fLaC
    if (
      audio[0] === 0x66 &&
      audio[1] === 0x4c &&
      audio[2] === 0x61 &&
      audio[3] === 0x43
    ) {
      return '.flac';
    }
  }

  if (audio.length >= 3) {
    // ID3 or MPEG sync word
    if (
      (audio[0] === 0x49 && audio[1] === 0x44 && audio[2] === 0x33) ||
      (audio[0] === 0xff && ((audio[1] ?? 0) & 0xe0) === 0xe0)
    ) {
      return '.mp3';
    }
  }

  return '.audio';
}

/**
 * Parses RIFF PCM WAV chunk headers to inspect sample rate, channels, bit depth, and exact duration.
 */
export function parseWavMetadata(wavBytes: Uint8Array): WavMetadata | undefined {
  if (wavBytes.byteLength < 44) {
    return undefined;
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const riff =
    String.fromCharCode(
      wavBytes[0] ?? 0,
      wavBytes[1] ?? 0,
      wavBytes[2] ?? 0,
      wavBytes[3] ?? 0,
    ) === 'RIFF';
  const wave =
    String.fromCharCode(
      wavBytes[8] ?? 0,
      wavBytes[9] ?? 0,
      wavBytes[10] ?? 0,
      wavBytes[11] ?? 0,
    ) === 'WAVE';

  if (!riff || !wave) {
    return undefined;
  }

  let sampleRate = 16_000;
  let channels = 1;
  let bitsPerSample = 16;
  let byteRate = 32_000;
  let dataBytes: number | undefined;

  let offset = 12;
  while (offset + 8 <= wavBytes.byteLength) {
    const chunkId = String.fromCharCode(
      wavBytes[offset] ?? 0,
      wavBytes[offset + 1] ?? 0,
      wavBytes[offset + 2] ?? 0,
      wavBytes[offset + 3] ?? 0,
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataStart = offset + 8;

    if (chunkId === 'fmt ' && chunkDataStart + 16 <= wavBytes.byteLength) {
      channels = view.getUint16(chunkDataStart + 2, true);
      sampleRate = view.getUint32(chunkDataStart + 4, true);
      byteRate = view.getUint32(chunkDataStart + 8, true);
      bitsPerSample = view.getUint16(chunkDataStart + 14, true);
    } else if (chunkId === 'data') {
      dataBytes = Math.min(chunkSize, wavBytes.byteLength - chunkDataStart);
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    offset = chunkDataStart + paddedSize;
  }

  if (dataBytes === undefined) {
    dataBytes = Math.max(0, wavBytes.byteLength - 44);
  }

  const safeByteRate =
    byteRate > 0 ? byteRate : Math.max(1, sampleRate * channels * (bitsPerSample / 8));
  const durationMs = Math.round((dataBytes / safeByteRate) * 1000);

  return {
    sampleRate,
    channels,
    bitsPerSample,
    byteRate: safeByteRate,
    dataBytes,
    durationMs,
  };
}

export function cleanWhisperStdout(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.replace(WHISPER_TIMESTAMP_PREFIX_REGEX, '').trim())
    .filter((line) => line.length > 0)
    .join(' ')
    .trim();
}

export function buildTranscriptionsEndpointUrl(
  baseUrl: string,
  provider: string = 'openai',
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const base =
    trimmed.length > 0
      ? trimmed
      : (SPEECH_PROVIDER_BASE_URLS[provider.toLowerCase()] ?? 'https://api.openai.com/v1');

  if (base.endsWith('/audio/transcriptions')) {
    return base;
  }
  if (base.endsWith('/v1')) {
    return `${base}/audio/transcriptions`;
  }
  return `${base}/v1/audio/transcriptions`;
}

interface CloudTranscriptionPayload {
  text?: string;
  language?: string;
  duration?: number;
}

/**
 * Cordis `Service` implementing `kimino.speech` — transcodes IM voice formats
 * (`.ogg`, `.oga`, `.mp3`, `.m4a`, `.amr`, `.wav`, etc.) to 16kHz mono PCM WAV via `ffmpeg`,
 * prioritizes local `whisper-cli` (`whisper.cpp`), and falls back cleanly to OpenAI-compatible
 * `/v1/audio/transcriptions` Multipart HTTP endpoints.
 */
export class SpeechServiceImpl extends Service implements SpeechService {
  static inject = [KIMINO_SERVICES.CONFIG, KIMINO_SERVICES.HEALTH];

  private readonly options: SpeechServiceOptions;
  private readonly envResolver: LiveAiEnvResolver;
  private readonly tracker: ResourceTracker;
  private readonly ownsTracker: boolean;

  constructor(ctx: Context, options: SpeechServiceOptions = {}) {
    super(ctx, KIMINO_SERVICES.SPEECH);
    this.options = options;
    this.envResolver = new LiveAiEnvResolver(ctx, options.env);
    this.tracker = options.tracker ?? new ResourceTracker();
    this.ownsTracker = options.tracker === undefined;

    this.getHealthService()?.reportHealthy(
      KIMINO_SERVICES.SPEECH,
      `SpeechService initialized (mode=${this.getConfig().speech.mode})`,
    );

    ctx.effect(() => {
      return () => {
        if (this.ownsTracker) {
          this.tracker.dispose();
        }
        this.getHealthService()?.reportStopped(
          KIMINO_SERVICES.SPEECH,
          'SpeechService stopped',
        );
      };
    }, 'kimino.speech:cleanup');
  }

  async transcribeFile(
    filePath: string,
    options?: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    this.tracker.assertActive('SpeechService');

    try {
      await fs.promises.access(filePath, fs.constants.R_OK);
    } catch (error) {
      const err = new SpeechError(`Input audio file is not readable: ${filePath}`, {
        cause: error,
      });
      this.getHealthService()?.reportDegraded(KIMINO_SERVICES.SPEECH, err);
      throw err;
    }

    const workDir = await this.createIsolatedTempDir();
    try {
      return await this.transcribeInSandbox(filePath, workDir, options);
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async transcribeBuffer(
    audio: Uint8Array,
    options?: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    this.tracker.assertActive('SpeechService');
    if (audio.byteLength === 0) {
      throw new SpeechError('Cannot transcribe empty audio buffer (0 bytes)');
    }

    const workDir = await this.createIsolatedTempDir();
    try {
      const ext = inferAudioExtension(audio, options?.mimeType);
      const tempInputPath = path.join(workDir, `input${ext}`);
      await fs.promises.writeFile(tempInputPath, audio);
      return await this.transcribeInSandbox(tempInputPath, workDir, options);
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async transcribeInSandbox(
    inputPath: string,
    workDir: string,
    options: TranscribeOptions | undefined,
  ): Promise<TranscriptionResult> {
    const cfg = this.getConfig().speech;
    const transcodedWavPath = path.join(workDir, 'normalized-16k-mono.wav');

    // Step 1: Normalize any IM audio container/codec into 16kHz 16-bit mono PCM WAV via ffmpeg
    try {
      await this.transcodeTo16kMonoWav(cfg.ffmpegBin, inputPath, transcodedWavPath);
    } catch (error) {
      this.rethrowIfDisposed(error);
      const err =
        error instanceof SpeechError
          ? error
          : new SpeechError(
              `ffmpeg audio transcoding failed: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
      this.getHealthService()?.reportDegraded(KIMINO_SERVICES.SPEECH, err);
      throw err;
    }

    const wavBuffer = await fs.promises.readFile(transcodedWavPath);
    const wavMeta = parseWavMetadata(wavBuffer);
    const durationMs = wavMeta?.durationMs;

    // Step 2: Route to local whisper-cli and/or Cloud Multipart STT according to `speech.mode`
    if (cfg.mode === 'cloud_only') {
      try {
        const result = await this.transcribeWithCloud(cfg, wavBuffer, durationMs, options);
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.SPEECH,
          `Transcribed via cloud provider (${cfg.cloudFallback.provider}/${cfg.cloudFallback.model})`,
        );
        return result;
      } catch (error) {
        this.rethrowIfDisposed(error);
        const err =
          error instanceof SpeechError
            ? error
            : new SpeechError(error instanceof Error ? error.message : String(error), {
                cause: error,
              });
        this.getHealthService()?.reportDegraded(KIMINO_SERVICES.SPEECH, err);
        throw err;
      }
    }

    if (cfg.mode === 'local_only') {
      try {
        const result = await this.transcribeWithLocalWhisper(
          cfg,
          transcodedWavPath,
          durationMs,
          options,
        );
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.SPEECH,
          'Transcribed via local whisper-cli',
        );
        return result;
      } catch (error) {
        this.rethrowIfDisposed(error);
        const err =
          error instanceof SpeechError
            ? error
            : new SpeechError(error instanceof Error ? error.message : String(error), {
                cause: error,
              });
        this.getHealthService()?.reportDegraded(KIMINO_SERVICES.SPEECH, err);
        throw err;
      }
    }

    // Default `mode === 'local_first'`:
    try {
      const localResult = await this.transcribeWithLocalWhisper(
        cfg,
        transcodedWavPath,
        durationMs,
        options,
      );
      this.getHealthService()?.reportHealthy(
        KIMINO_SERVICES.SPEECH,
        'Transcribed via local whisper-cli',
      );
      return localResult;
    } catch (localError) {
      this.rethrowIfDisposed(localError);

      if (!cfg.cloudFallback.enabled) {
        const err =
          localError instanceof SpeechError
            ? localError
            : new SpeechError(
                `Local whisper failed and cloudFallback is disabled: ${localError instanceof Error ? localError.message : String(localError)}`,
                { cause: localError },
              );
        this.getHealthService()?.reportDegraded(KIMINO_SERVICES.SPEECH, err);
        throw err;
      }

      try {
        const cloudResult = await this.transcribeWithCloud(
          cfg,
          wavBuffer,
          durationMs,
          options,
        );
        this.getHealthService()?.reportHealthy(
          KIMINO_SERVICES.SPEECH,
          `Transcribed via cloud fallback (${cfg.cloudFallback.provider}/${cfg.cloudFallback.model})`,
        );
        return cloudResult;
      } catch (cloudError) {
        this.rethrowIfDisposed(cloudError);
        const combined = new SpeechError(
          `Both local whisper and cloud STT fallback failed (local: ${localError instanceof Error ? localError.message : String(localError)}; cloud: ${cloudError instanceof Error ? cloudError.message : String(cloudError)})`,
          { cause: cloudError },
        );
        this.getHealthService()?.reportDegraded(KIMINO_SERVICES.SPEECH, combined);
        throw combined;
      }
    }
  }

  private async transcodeTo16kMonoWav(
    ffmpegBin: string,
    inputPath: string,
    outputWavPath: string,
  ): Promise<void> {
    const args = [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-acodec',
      'pcm_s16le',
      '-ar',
      '16000',
      '-ac',
      '1',
      outputWavPath,
    ];

    await this.runExecFile(ffmpegBin, args, {
      timeoutMs: this.options.timeoutMs ?? 60_000,
    });
  }

  private async transcribeWithLocalWhisper(
    cfg: KiminoConfig['speech'],
    wavPath: string,
    durationMs: number | undefined,
    options: TranscribeOptions | undefined,
  ): Promise<TranscriptionResult> {
    const whisperBin = cfg.local.whisperBin.trim();
    const modelPath = cfg.local.modelPath.trim();

    if (!whisperBin) {
      throw new SpeechError('Local whisperBin path is empty in speech.local configuration');
    }
    if (!modelPath) {
      throw new SpeechError('Local whisper modelPath is empty in speech.local configuration');
    }

    if (!this.options.skipModelFileCheck) {
      try {
        await fs.promises.access(modelPath, fs.constants.R_OK);
      } catch (accessErr) {
        const missingErr = new SpeechError(
          `Local whisper model weights not found at ${modelPath}`,
          { cause: accessErr },
        ) as SpeechError & { code?: string };
        missingErr.code = 'ENOENT';
        throw missingErr;
      }
    }

    const resolvedLanguage =
      options?.language?.trim() || cfg.local.language.trim() || 'auto';

    const args: string[] = [
      '-m',
      modelPath,
      '-f',
      wavPath,
      '-l',
      resolvedLanguage,
      '-nt',
      '-np',
    ];
    if (options?.promptHint && options.promptHint.trim().length > 0) {
      args.push('--prompt', options.promptHint.trim());
    }

    const { stdout } = await this.runExecFile(whisperBin, args, {
      timeoutMs: this.options.timeoutMs ?? 60_000,
    });

    const text = cleanWhisperStdout(stdout);
    return {
      text,
      ...(resolvedLanguage !== 'auto' ? { language: resolvedLanguage } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      provider: 'local',
    };
  }

  private async transcribeWithCloud(
    cfg: KiminoConfig['speech'],
    wavBytes: Uint8Array,
    fallbackDurationMs: number | undefined,
    options: TranscribeOptions | undefined,
  ): Promise<TranscriptionResult> {
    const sourceEnv = this.envResolver.getEnv();
    const apiKeyEnv = cfg.cloudFallback.apiKeyEnv.trim();
    const apiKey = apiKeyEnv.length > 0 ? sourceEnv[apiKeyEnv]?.trim() : undefined;
    const hasExplicitBaseUrl = cfg.cloudFallback.baseUrl.trim().length > 0;

    if (!apiKey && !hasExplicitBaseUrl) {
      throw new SpeechError(
        `Cloud STT credentials missing (${apiKeyEnv || 'apiKeyEnv'} unset and baseUrl empty)`,
      );
    }

    const endpointUrl = buildTranscriptionsEndpointUrl(
      cfg.cloudFallback.baseUrl,
      cfg.cloudFallback.provider,
    );
    const resolvedLanguage =
      options?.language?.trim() || cfg.local.language.trim() || 'auto';

    const wavSlice = wavBytes.buffer.slice(
      wavBytes.byteOffset,
      wavBytes.byteOffset + wavBytes.byteLength,
    ) as ArrayBuffer;

    const formData = new FormData();
    formData.set('file', new Blob([wavSlice], { type: 'audio/wav' }), 'audio.wav');
    formData.set('model', cfg.cloudFallback.model);
    formData.set('response_format', 'json');
    if (resolvedLanguage && resolvedLanguage !== 'auto') {
      formData.set('language', resolvedLanguage);
    }
    if (options?.promptHint && options.promptHint.trim().length > 0) {
      formData.set('prompt', options.promptHint.trim());
    }

    const fetchImpl: FetchLike = this.options.fetchFn ?? globalThis.fetch;
    const timeoutMs = this.options.timeoutMs ?? 60_000;
    const scope = this.tracker.createAbortScope({
      timeoutMs,
      timeoutLabel: 'kimino.speech:cloud-http',
    });

    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      const response = await fetchImpl(endpointUrl, {
        method: 'POST',
        headers,
        body: formData,
        signal: scope.signal,
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new SpeechError(
          `Cloud STT HTTP ${response.status} from ${endpointUrl}: ${errBody.slice(0, 300) || response.statusText}`,
          { statusCode: response.status },
        );
      }

      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      let text = '';
      let responseLanguage: string | undefined;
      let responseDurationMs: number | undefined;

      if (contentType.includes('application/json') || !contentType.includes('text/plain')) {
        const rawBody = await response.text();
        try {
          const parsed = JSON.parse(rawBody) as CloudTranscriptionPayload;
          text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
          if (typeof parsed.language === 'string' && parsed.language.trim().length > 0) {
            responseLanguage = parsed.language.trim();
          }
          if (typeof parsed.duration === 'number' && Number.isFinite(parsed.duration)) {
            responseDurationMs = Math.round(parsed.duration * 1000);
          }
        } catch {
          text = rawBody.trim();
        }
      } else {
        text = (await response.text()).trim();
      }

      const finalLang =
        responseLanguage ?? (resolvedLanguage !== 'auto' ? resolvedLanguage : undefined);
      const finalDurationMs = responseDurationMs ?? fallbackDurationMs;

      return {
        text,
        ...(finalLang !== undefined ? { language: finalLang } : {}),
        ...(finalDurationMs !== undefined ? { durationMs: finalDurationMs } : {}),
        provider: 'cloud',
      };
    } catch (error) {
      if (scope.isTimedOut()) {
        throw new SpeechError(
          `Cloud STT request timed out after ${timeoutMs}ms (${endpointUrl})`,
          { cause: createTimeoutError(timeoutMs, 'kimino.speech:cloud-http') },
        );
      }
      if (this.tracker.isDisposed || isAbortError(error)) {
        throw isAbortError(error) ? error : createAbortError('Cloud STT request aborted');
      }
      throw error instanceof SpeechError
        ? error
        : new SpeechError(error instanceof Error ? error.message : String(error), {
            cause: error,
          });
    } finally {
      scope.release();
    }
  }

  private async runExecFile(
    command: string,
    args: readonly string[],
    execOptions: ExecFileOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    if (!this.options.execFileFn) {
      return this.tracker.execFile(command, args, execOptions);
    }

    const customExec = this.options.execFileFn;
    const scope = this.tracker.createAbortScope({
      ...(execOptions.signal ? { parentSignal: execOptions.signal } : {}),
      ...(execOptions.timeoutMs !== undefined ? { timeoutMs: execOptions.timeoutMs } : {}),
      timeoutLabel: command,
    });

    try {
      return await customExec(command, args, {
        ...execOptions,
        signal: scope.signal,
      });
    } catch (error) {
      if (scope.isTimedOut()) {
        throw createTimeoutError(execOptions.timeoutMs ?? 0, command);
      }
      if (this.tracker.isDisposed || scope.signal.aborted || isAbortError(error)) {
        throw isAbortError(error) ? error : createAbortError(`${command} aborted`);
      }
      throw error;
    } finally {
      scope.release();
    }
  }

  private async createIsolatedTempDir(): Promise<string> {
    const baseDir = this.options.tempDir ?? os.tmpdir();
    await fs.promises.mkdir(baseDir, { recursive: true });
    return fs.promises.mkdtemp(path.join(baseDir, 'kimino-speech-'));
  }

  private rethrowIfDisposed(error: unknown): void {
    if (this.tracker.isDisposed || isAbortError(error)) {
      throw isAbortError(error) ? error : createAbortError('SpeechService disposed');
    }
  }

  private getConfig(): KiminoConfig {
    if (this.options.config) {
      return this.options.config;
    }
    const cfgService = this.ctx.get(KIMINO_SERVICES.CONFIG);
    if (!cfgService) {
      throw new Error('kimino.config service is unavailable for SpeechService');
    }
    return cfgService.get();
  }

  private getHealthService(): PluginHealthService | undefined {
    return this.options.health ?? this.ctx.get(KIMINO_SERVICES.HEALTH);
  }
}
