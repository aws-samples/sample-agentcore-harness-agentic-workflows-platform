/**
 * extractUsage — token totals from invokeHarness results, including
 * prompt-cache input that Converse reports outside `inputTokens`.
 */
import { describe, expect, it } from 'vitest';
import { extractUsage } from '../handlers-src/lib/invocation';

describe('extractUsage', () => {
  it('derives cached input from TotalTokens when no cache fields are present', () => {
    // Shape and numbers from a live InvokeWorkerHarnessWithOverrides result.
    expect(
      extractUsage({ Usage: { InputTokens: 6, OutputTokens: 2317, TotalTokens: 50675 } }),
    ).toEqual({ inputTokens: 48358, outputTokens: 2317 });
  });

  it('adds cache read and write tokens to input', () => {
    expect(
      extractUsage({
        usage: {
          inputTokens: 4,
          outputTokens: 100,
          cacheReadInputTokens: 1000,
          cacheWriteInputTokens: 500,
          totalTokens: 1604,
        },
      }),
    ).toEqual({ inputTokens: 1504, outputTokens: 100 });
  });

  it('accepts PascalCase cache fields without TotalTokens', () => {
    expect(
      extractUsage({
        Usage: {
          InputTokens: 4,
          OutputTokens: 10,
          CacheReadInputTokens: 20,
          CacheWriteInputTokens: 30,
        },
      }),
    ).toEqual({ inputTokens: 54, outputTokens: 10 });
  });

  it('keeps uncached usage unchanged', () => {
    expect(
      extractUsage({ Usage: { InputTokens: 120, OutputTokens: 30, TotalTokens: 150 } }),
    ).toEqual({ inputTokens: 120, outputTokens: 30 });
  });

  it('returns zeros for missing or malformed usage', () => {
    expect(extractUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(
      extractUsage({ Usage: { InputTokens: 'x', OutputTokens: null, TotalTokens: -5 } }),
    ).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});
