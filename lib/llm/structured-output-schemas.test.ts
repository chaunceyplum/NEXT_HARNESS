/**
 * Guard for every schema the model fills through generateObject.
 *
 * Anthropic's native structured output can't enforce length, count or range
 * bounds (maxLength, maxItems, minimum, maximum, ...): @ai-sdk/anthropic
 * strips them from the schema it sends, so the model never sees them. zod
 * still enforces them on the way back, so an otherwise good answer that runs
 * one character over is thrown away as "No object generated: response did
 * not match schema". That silently disabled the planner, the router, the RAG
 * judge and the eval judge on real runs. Put such limits in the description
 * and trim or clamp after parsing instead.
 *
 * (The coordinator's replan schema follows the same rule; its caller isn't
 * exported, so it isn't captured here.)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const captured: Array<{ schema: z.ZodType }> = [];

vi.mock('ai', async (orig) => ({
  ...(await orig<typeof import('ai')>()),
  generateObject: vi.fn(async ({ schema }: { schema: z.ZodType }) => {
    captured.push({ schema });
    // Fail the call: these tests only need the schema that was passed.
    throw new Error('captured');
  }),
}));

const registry = [
  { key: 'cheap', provider: 'anthropic', tier: 'cheap' },
  { key: 'm', provider: 'anthropic', tier: 'balanced' },
  { key: 'strong', provider: 'anthropic', tier: 'expensive' },
];
vi.mock('./models/model-registry', () => ({
  resolveModel: () => ({}),
  getModelRegistry: () => registry,
  getDefaultModelKey: () => 'm',
  getModelEntry: (key: string) => registry.find((r) => r.key === key) ?? registry[1],
}));

/** JSON Schema keywords Anthropic structured output strips (see @ai-sdk/anthropic sanitizeSchema). */
const UNENFORCED = ['maxLength', 'minLength', 'maxItems', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern'];

function unenforcedKeywords(schema: z.ZodType): string[] {
  const found: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      // z.number().int() adds the safe-integer range, which nothing can violate.
      const safeIntBound = (k === 'minimum' || k === 'maximum') && Math.abs(Number(v)) === Number.MAX_SAFE_INTEGER;
      if (UNENFORCED.includes(k) && !safeIntBound) found.push(`${path}.${k}=${JSON.stringify(v)}`);
      walk(v, `${path}.${k}`);
    }
  };
  walk(z.toJSONSchema(schema, { unrepresentable: 'any' }), '$');
  return found;
}

async function schemaFrom(call: () => Promise<unknown>): Promise<z.ZodType> {
  captured.length = 0;
  await call().catch(() => undefined);
  expect(captured.length, 'generateObject was not called').toBeGreaterThan(0);
  return captured[0].schema;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('structured-output schemas carry no bounds the model cannot see', () => {
  it('planner', async () => {
    const { makePlan } = await import('./runtime/planner');
    expect(unenforcedKeywords(await schemaFrom(() => makePlan('list segments', ['adobe_list_segments'], 'm')))).toEqual([]);
  });

  it('model router', async () => {
    const { routeRequest } = await import('./models/model-router');
    // Something the keyword rules don't classify, so it reaches the model.
    expect(unenforcedKeywords(await schemaFrom(() => routeRequest('hmm, about that thing from before', { registry: registry as never })))).toEqual([]);
  });

  it('RAG judge', async () => {
    vi.stubEnv('RAG_JUDGE_ENABLED', 'true');
    vi.stubEnv('RAG_JUDGE_MODEL', 'cheap');
    const { judgeRagResult } = await import('./quality/rag-judge');
    expect(unenforcedKeywords(await schemaFrom(() => judgeRagResult('merge policies', { results: [{ title: 'x' }] })))).toEqual([]);
  });

  it('answer critic', async () => {
    const { checkAnswer } = await import('./quality/answer-critic');
    expect(unenforcedKeywords(await schemaFrom(() => checkAnswer('m', 'task', 'activity', 'answer')))).toEqual([]);
  });

  it('Launch brief parser', async () => {
    const { parseLaunchBrief } = await import('./domains/launch/brief');
    expect(unenforcedKeywords(await schemaFrom(() => parseLaunchBrief('add a click rule', 'm')))).toEqual([]);
  });

  it('eval judge', async () => {
    const { judge } = await import('@/evals/lib/judge');
    expect(unenforcedKeywords(await schemaFrom(() => judge('m', { task: 't', criteria: ['c'], answer: 'a' })))).toEqual([]);
  });
});
