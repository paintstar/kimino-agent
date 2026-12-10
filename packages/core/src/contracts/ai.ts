import type { JsonObject } from './common.js';

/**
 * Model routing slots disciplined by `AGENTS.md` Section 3:
 * - `chat`: Interactive persona turns & high-value structured reasoning
 * - `fast`: High-frequency RSS/ACG/mail Stage-1 pre-filtering
 * - `dream`: Nightly episodic consolidation (`Nightly Dream`)
 */
export const LLM_SLOTS = ['chat', 'fast', 'dream'] as const;
export type LLMSlot = (typeof LLM_SLOTS)[number];

export type LLMMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: JsonObject;
  thoughtSignature?: string;
}

export interface LLMMessage {
  role: LLMMessageRole;
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: LLMToolCall[];
  providerMessageMeta?: JsonObject;
}

export interface LLMToolDefinition {
  name: string;
  description: string;
  parametersJsonSchema: JsonObject;
}

export interface LLMGenerateRequest {
  slot: LLMSlot;
  messages: LLMMessage[];
  tools?: LLMToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  abortSignal?: AbortSignal;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface LLMGenerateResponse {
  slot: LLMSlot;
  provider: string;
  model: string;
  text: string;
  toolCalls: LLMToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
  usage?: LLMUsage;
  providerMessageMeta?: JsonObject;
}

export type LLMStreamChunk =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call'; toolCall: LLMToolCall }
  | { type: 'done'; response: LLMGenerateResponse };

/**
 * `kimino.llm` — 3-slot (`chat`, `fast`, `dream`) unified inference service backed by `@mariozechner/pi-ai`.
 */
export interface LLMRouterService {
  generate(request: LLMGenerateRequest): Promise<LLMGenerateResponse>;
  stream(request: LLMGenerateRequest): AsyncIterable<LLMStreamChunk>;
  getSlotModelInfo(slot: LLMSlot): { provider: string; model: string };
}

/**
 * `kimino.embedding` — Local Apple Silicon ONNX/CoreML vector embedding with Cloud API fallback.
 */
export interface EmbeddingService {
  readonly dimensions: number;
  embed(text: string): Promise<Float32Array>;
  embedBatch(texts: string[]): Promise<Float32Array[]>;
}

export interface TranscribeOptions {
  language?: string;
  mimeType?: string;
  promptHint?: string;
}

export interface TranscriptionResult {
  text: string;
  language?: string;
  durationMs?: number;
  provider: 'local' | 'cloud';
}

/**
 * `kimino.speech` — Audio transcoding (`ffmpeg`) + Speech-to-Text (`whisper.cpp` / Cloud fallback).
 */
export interface SpeechService {
  transcribeFile(filePath: string, options?: TranscribeOptions): Promise<TranscriptionResult>;
  transcribeBuffer(audio: Uint8Array, options?: TranscribeOptions): Promise<TranscriptionResult>;
}
