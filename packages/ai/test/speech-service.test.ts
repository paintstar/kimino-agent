import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KIMINO_SERVICES, KiminoHost } from '@kimino/core';
import {
  AiPlugin,
  SpeechError,
  inferAudioExtension,
  parseWavMetadata,
  type ExecFileRunner,
  type FetchLike,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

/**
 * Builds a minimal valid 16kHz 16-bit mono PCM RIFF WAV buffer of `durationMs` milliseconds.
 */
function buildSynthetic16kMonoWav(durationMs: number = 200): Buffer {
  const sampleRate = 16_000;
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12_000);
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  return buffer;
}

describe('SpeechService (kimino.speech)', () => {
  let tempSandboxRoot: string;
  const activeHosts: KiminoHost[] = [];

  beforeEach(async () => {
    tempSandboxRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'kimino-speech-suite-'),
    );
  });

  afterEach(async () => {
    for (const host of activeHosts.splice(0)) {
      await host.stop();
    }
    await fs.promises.rm(tempSandboxRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('infers audio extensions accurately from MIME types and container magic bytes', () => {
    expect(inferAudioExtension(new Uint8Array([0, 1]), 'audio/ogg; codecs=opus')).toBe('.ogg');
    expect(inferAudioExtension(new Uint8Array([0, 1]), 'audio/mp4')).toBe('.m4a');
    expect(inferAudioExtension(Buffer.from('OggS\x00\x02', 'binary'))).toBe('.ogg');
    expect(inferAudioExtension(Buffer.from('#!AMR\n', 'binary'))).toBe('.amr');
    expect(inferAudioExtension(Buffer.from('ID3\x04\x00', 'binary'))).toBe('.mp3');
    expect(inferAudioExtension(buildSynthetic16kMonoWav(20))).toBe('.wav');
  });

  it('transcodes real stereo 44.1kHz audio via system ffmpeg into 16kHz mono WAV and cleans up all temp files', async () => {
    // Generate a 250ms stereo 44.1kHz Ogg audio fixture using local ffmpeg
    const fixtureDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kimino-ffmpeg-fix-'));
    const stereoOggPath = path.join(fixtureDir, 'voice-message.ogg');

    try {
      await execFileAsync('ffmpeg', [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100:duration=0.25',
        '-ac',
        '2',
        stereoOggPath,
      ]);

      let uploadedWavMeta: ReturnType<typeof parseWavMetadata>;
      let uploadedModel = '';
      let uploadedLanguage = '';

      const mockCloudFetch: FetchLike = async (_url, init) => {
        const form = init?.body as FormData;
        uploadedModel = String(form.get('model') ?? '');
        uploadedLanguage = String(form.get('language') ?? '');
        const fileBlob = form.get('file') as Blob;
        const wavBytes = new Uint8Array(await fileBlob.arrayBuffer());
        uploadedWavMeta = parseWavMetadata(wavBytes);

        return new Response(
          JSON.stringify({
            text: 'Kimino 帮我看一下下午四点的日程有没有冲突',
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      };

      const host = new KiminoHost({
        configOptions: {
          configObject: {
            speech: {
              mode: 'local_first',
              ffmpegBin: 'ffmpeg',
              local: {
                // Intentionally point to a missing binary/model to exercise real ffmpeg -> ENOENT fallback -> Cloud Multipart STT
                whisperBin: 'nonexistent-whisper-cli-binary',
                modelPath: path.join(fixtureDir, 'missing-ggml-model.bin'),
                language: 'zh',
              },
              cloudFallback: {
                enabled: true,
                provider: 'openai',
                model: 'gpt-4o-mini-transcribe',
                apiKeyEnv: 'OPENAI_API_KEY',
                baseUrl: 'https://stt.example.com/v1',
              },
            },
          },
          env: {},
        },
      });
      activeHosts.push(host);

      await host.registerPlugin(AiPlugin, {
        env: { OPENAI_API_KEY: 'sk-stt-test' },
        fetchFn: mockCloudFetch,
        speech: {
          tempDir: tempSandboxRoot,
        },
      });

      const speech = host.ctx.get(KIMINO_SERVICES.SPEECH)!;
      const oggBytes = await fs.promises.readFile(stereoOggPath);
      const result = await speech.transcribeBuffer(oggBytes, {
        mimeType: 'audio/ogg',
        promptHint: 'Kimino, 鸣潮, 日程',
      });

      expect(result.provider).toBe('cloud');
      expect(result.text).toBe('Kimino 帮我看一下下午四点的日程有没有冲突');
      expect(result.language).toBe('zh');
      expect(result.durationMs).toBeGreaterThanOrEqual(200);
      expect(result.durationMs).toBeLessThanOrEqual(350);

      // Verify ffmpeg actually produced 16kHz 1-channel 16-bit PCM WAV!
      expect(uploadedModel).toBe('gpt-4o-mini-transcribe');
      expect(uploadedLanguage).toBe('zh');
      expect(uploadedWavMeta).toBeDefined();
      expect(uploadedWavMeta?.sampleRate).toBe(16_000);
      expect(uploadedWavMeta?.channels).toBe(1);
      expect(uploadedWavMeta?.bitsPerSample).toBe(16);

      // Verify zero leftover temp directories in tempSandboxRoot
      const remainingEntries = await fs.promises.readdir(tempSandboxRoot);
      expect(remainingEntries).toEqual([]);
    } finally {
      await fs.promises.rm(fixtureDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('prioritizes local whisper-cli when installed and cleans timestamp prefixes', async () => {
    const fakeModelPath = path.join(tempSandboxRoot, 'ggml-large-v3-turbo.bin');
    await fs.promises.writeFile(fakeModelPath, 'dummy-ggml-weights');

    const spawnedCommands: Array<{ cmd: string; args: readonly string[] }> = [];

    const mockExecFile: ExecFileRunner = async (cmd, args) => {
      spawnedCommands.push({ cmd, args });
      if (cmd === 'ffmpeg') {
        const outWavPath = args[args.length - 1]!;
        await fs.promises.writeFile(outWavPath, buildSynthetic16kMonoWav(400));
        return { stdout: '', stderr: '' };
      }
      if (cmd === 'custom-whisper-cli') {
        return {
          stdout:
            '[00:00:00.000 --> 00:00:02.000]   今晚记得帮我跑一下 Nightly Dream   \n[00:00:02.000 --> 00:00:03.500] 整理今日笔记\n',
          stderr: '',
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    let cloudCalled = false;
    const mockFetch: FetchLike = async () => {
      cloudCalled = true;
      return new Response('{}', { status: 200 });
    };

    const speechWorkRoot = path.join(tempSandboxRoot, 'work');
    const host = new KiminoHost({
      configOptions: {
        configObject: {
          speech: {
            mode: 'local_first',
            ffmpegBin: 'ffmpeg',
            local: {
              whisperBin: 'custom-whisper-cli',
              modelPath: fakeModelPath,
              language: 'zh',
            },
          },
        },
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      execFileFn: mockExecFile,
      fetchFn: mockFetch,
      speech: {
        tempDir: speechWorkRoot,
      },
    });

    const speech = host.ctx.get(KIMINO_SERVICES.SPEECH)!;
    const res = await speech.transcribeBuffer(Buffer.from('#!AMR\nfake-amr-payload', 'binary'), {
      mimeType: 'audio/amr',
      promptHint: 'Nightly Dream',
    });

    expect(cloudCalled).toBe(false);
    expect(res.provider).toBe('local');
    expect(res.language).toBe('zh');
    expect(res.durationMs).toBe(400);
    expect(res.text).toBe('今晚记得帮我跑一下 Nightly Dream 整理今日笔记');

    expect(spawnedCommands).toHaveLength(2);
    expect(spawnedCommands[0]?.cmd).toBe('ffmpeg');
    expect(spawnedCommands[0]?.args).toContain('16000');
    expect(spawnedCommands[1]?.cmd).toBe('custom-whisper-cli');
    expect(spawnedCommands[1]?.args).toContain(fakeModelPath);
    expect(spawnedCommands[1]?.args).toContain('--prompt');

    const leftover = await fs.promises.readdir(speechWorkRoot);
    expect(leftover).toEqual([]);
  });

  it('reports degraded health and cleans up temp files when both local whisper and cloud STT fail', async () => {
    const speechWorkRoot = path.join(tempSandboxRoot, 'fail-work');

    const mockExecFile: ExecFileRunner = async (cmd, args) => {
      if (cmd === 'ffmpeg') {
        const outWavPath = args[args.length - 1]!;
        await fs.promises.writeFile(outWavPath, buildSynthetic16kMonoWav(100));
        return { stdout: '', stderr: '' };
      }
      const err = new Error('spawn whisper-cli ENOENT') as Error & { code?: string };
      err.code = 'ENOENT';
      throw err;
    };

    const host = new KiminoHost({
      configOptions: {
        configObject: {
          speech: {
            mode: 'local_first',
            local: {
              whisperBin: 'whisper-cli',
              modelPath: path.join(tempSandboxRoot, 'nonexistent.bin'),
            },
            cloudFallback: {
              enabled: true,
              provider: 'openai',
              model: 'gpt-4o-mini-transcribe',
              apiKeyEnv: 'OPENAI_API_KEY',
              baseUrl: 'https://stt.example.com/v1',
            },
          },
        },
        env: {},
      },
    });
    activeHosts.push(host);

    await host.registerPlugin(AiPlugin, {
      env: { OPENAI_API_KEY: 'sk-bad' },
      execFileFn: mockExecFile,
      fetchFn: async () => new Response('Bad Gateway', { status: 502 }),
      speech: {
        tempDir: speechWorkRoot,
      },
    });

    const speech = host.ctx.get(KIMINO_SERVICES.SPEECH)!;
    await expect(
      speech.transcribeBuffer(Buffer.from('ID3\x04\x00mp3bytes', 'binary')),
    ).rejects.toThrowError(SpeechError);

    expect(host.health.getHealth(KIMINO_SERVICES.SPEECH)?.state).toBe('degraded');
    const leftover = await fs.promises.readdir(speechWorkRoot);
    expect(leftover).toEqual([]);
  });
});
