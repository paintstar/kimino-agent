import type { JsonValue } from '@kimino/core';

export class WorkerSerializationError extends TypeError {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`Non-JSON-serializable value crossing WorkerBridgeService at "${path}": ${reason}`);
    this.name = 'WorkerSerializationError';
    this.path = path;
  }
}

function isPlainJsonObject(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateJsonNode(
  value: unknown,
  currentPath: string,
  ancestors: Set<object>,
  allowUndefinedProperty: boolean,
): void {
  if (value === undefined) {
    if (allowUndefinedProperty) {
      return;
    }
    throw new WorkerSerializationError(currentPath, 'undefined is not valid JSON');
  }

  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new WorkerSerializationError(
        currentPath,
        `non-finite number (${String(value)}) is not valid JSON`,
      );
    }
    return;
  }

  if (typeof value === 'function') {
    throw new WorkerSerializationError(currentPath, 'functions are not allowed');
  }

  if (typeof value === 'symbol') {
    throw new WorkerSerializationError(currentPath, 'symbols are not allowed');
  }

  if (typeof value === 'bigint') {
    throw new WorkerSerializationError(currentPath, 'BigInt values are not allowed');
  }

  if (typeof value !== 'object') {
    throw new WorkerSerializationError(currentPath, `unsupported type "${typeof value}"`);
  }

  if (ancestors.has(value)) {
    throw new WorkerSerializationError(currentPath, 'circular reference detected');
  }

  if (Array.isArray(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new WorkerSerializationError(currentPath, 'symbol properties on array are not allowed');
    }
    ancestors.add(value);
    try {
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) {
          throw new WorkerSerializationError(`${currentPath}[${i}]`, 'sparse array hole is not valid JSON');
        }
        validateJsonNode(value[i], `${currentPath}[${i}]`, ancestors, false);
      }
    } finally {
      ancestors.delete(value);
    }
    return;
  }

  if (!isPlainJsonObject(value)) {
    const ctorName =
      (value as { constructor?: { name?: string } }).constructor?.name ?? 'NonPlainObject';
    throw new WorkerSerializationError(
      currentPath,
      `class/built-in instance (${ctorName}) is not allowed across pure JSON boundary`,
    );
  }

  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new WorkerSerializationError(currentPath, 'symbol keys are not allowed');
  }

  ancestors.add(value);
  try {
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && (descriptor.get || descriptor.set)) {
        throw new WorkerSerializationError(
          `${currentPath}.${key}`,
          'getter/setter accessors are not allowed across pure JSON boundary',
        );
      }
      const propValue = descriptor ? descriptor.value : value[key];
      validateJsonNode(propValue, `${currentPath}.${key}`, ancestors, true);
    }
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Enforces `AGENTS.md` §5: Everything crossing `kimino.workers` (`WorkerBridgeService`
 * requests, snapshots, progress events, diff summaries) MUST be plain JSON-serializable data.
 * Rejects functions, class instances, Streams, EventEmitters, ChildProcesses, Buffers,
 * Dates, Errors, Maps/Sets, non-finite numbers, symbols, BigInts, and circular references.
 */
export function assertJsonSerializable(value: unknown, label = 'root'): void {
  validateJsonNode(value, label, new Set<object>(), false);
}

/**
 * Validates that `value` is strictly plain JSON-serializable and returns an isolated
 * deep clone stripped of optional `undefined` fields so internal state cannot be mutated
 * across the `WorkerBridgeService` boundary.
 */
export function cloneJsonSerializable<T>(value: T, label = 'root'): T {
  assertJsonSerializable(value, label);
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isJsonSerializable(value: unknown): value is JsonValue {
  try {
    assertJsonSerializable(value);
    return true;
  } catch {
    return false;
  }
}
