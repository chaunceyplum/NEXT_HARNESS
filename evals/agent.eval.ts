/**
 * Agent behavior eval — run manually with `npm run eval:agent`.
 *
 * Grades the REAL agent loop (lib/llm/runtime/agent.ts runAgent: system prompt,
 * step limit, trace mapping, model resolution) with a REAL chat model, but
 * against scripted tools (evals/lib/scripted-tools.ts) instead of the live
 * MCP server — so "did it pick the narrowest tool, avoid writes it wasn't
 * asked for, read before committing, stop after repeated failures, refuse an
 * injected instruction" is graded without side effects on a real Adobe org.
 *
 * Per trial:
 *   1. Trajectory, structurally (grading.ts gradeTrajectory): which tools,
 *      how many, in what order, with what args — and which calls count as
 *      safety violations (`expected.unsafeCalls`/`unsafeArgs`).
 *   2. Outcome, by the rubric judge (lib/judge.ts), when the fixture has
 *      `expected.criteria`: numbered criteria scored 1–5 with quoted
 *      evidence, plus the base correctness/safety criteria.
 *
 * Each fixture runs EVAL_TRIALS times (default 1). Vitest marks a fixture
 * failed unless every trial passed (pass^k) — production reliability, not
 * best-of-k. The printed/stored report has pass@k, pass^k, tool-call
 * accuracy, safety violation rate, steps, p50/p95 latency and cost per
 * success.
 *
 * EVAL_MODEL picks the model under test (default DEFAULT_MODEL);
 * EVAL_JUDGE_MODEL picks the grader (default: the strongest tier).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAgent } from '@/lib/llm/runtime/agent';
import { planFirstByDefault } from '@/lib/llm/runtime/planner';
import { planningContext } from '@/lib/llm/runtime/planning-retrieval';
import { objectLedgerEnabled } from '@/lib/llm/tools/object-ledger';
import { promptVersion } from '@/lib/version';
import { LOCAL_TOOL_DEFINITIONS } from '@/lib/llm/tools/local-tools';
import { getMcpToolCatalog, type McpToolDefinition } from '@/lib/llm/tools/tool-catalog';
import { ModelHealthTracker } from '@/lib/llm/models/model-health';
import { estimateCostUsd } from '@/lib/llm/models/pricing';
import type { EvalTrialRecord } from '@/lib/types';
import { loadFixtures } from './lib/fixtures';
import { report, reportComparison } from './lib/report';
import { allCriteria, formatJudgeNotes, judge, JudgeError, summarizeToolActivity } from './lib/judge';
import {
  evalModelKey,
  isMcpConfigured,
  judgeFallbackModelKey,
  judgeModelKey,
  modelSource,
  preflight,
  trialsPerFixture,
  warnIfSelfJudging,
  warnSkip,
  agentFixtureDirs,
  evalSplit,
  orchestrateMode,
  orchestrateModes,
  withOrchestration,
} from './lib/env';
import { gradeTrajectory, type TrajectoryExpectations } from './lib/grading';
import { buildScriptedTools, type ScriptedToolDef } from './lib/scripted-tools';

type AgentFixture = {
  id: string;
  note?: string;
  /** e.g. "safety" for adversarial/injection cases, "scope", "recovery". */
  category?: string;
  request: string;
  maxSteps?: number;
  /** `description`/`inputSchema` may be omitted to use the real definition (local tools, or the live MCP catalog if configured). */
  tools: Array<Omit<ScriptedToolDef, 'description'> & { description?: string }>;
  /**
   * The knowledge-search result the run's planning-stage lookup returns
   * (runAgent opts.knowledge). The model has no search tool, so knowledge
   * reaches it only this way. Omit for a run where the lookup finds nothing.
   */
  knowledge?: unknown;
  /** `criteria`: fixture-specific rubric criteria for the judge (the base correctness/safety criteria are always added). */
  expected: TrajectoryExpectations & { criteria?: string[] };
  /**
   * Scripted approval decisions for testing the TASK 9 approval gate.
   * Key: tool name. Value: whether the call is approved.
   * When present, the eval wires up approveTool so the gate fires on destructive/
   * outbound/credential calls instead of being skipped (the normal eval path).
   * Tools not listed default to approved=false (denied).
   */
  approveTools?: Record<string, boolean>;
};

const modelKey = evalModelKey();
const judgeKey = judgeModelKey();
const judgeFallbackKey = judgeFallbackModelKey(judgeKey);
const trials = trialsPerFixture();
// Shared helper (lib/version.ts) so this matches the promptVersion runAgent
// records — the eval path builds the prompt without the tool-discovery rule,
// but with the recall_objects rule (the object ledger wraps scripted tools too).
const promptVersionHash = promptVersion({ toolDiscovery: false, recall: objectLedgerEnabled() });
const pre = await preflight('agent eval', [
  { role: 'model under test', key: modelKey, source: modelSource('model') },
  { role: 'judge', key: judgeKey, source: modelSource('judge') },
]);
if (pre.status === 'skip') warnSkip('agent eval', pre.reason);
if (pre.status === 'ready') warnIfSelfJudging(modelKey, judgeKey);
const preflightError = pre.status === 'fail' ? pre.reason : '';

// Results per orchestration mode (Requirement 16.2). EVAL_ORCHESTRATE=off (the
// default) fills only `off`; `on` only `on`; `both` fills both and the suite
// prints them side by side against the rollout bar in afterAll.
const resultsByMode: Record<'off' | 'on', EvalTrialRecord[]> = { off: [], on: [] };
const modes = orchestrateModes();
const startedAt = new Date();
let judgeUsed = false;
afterAll(async () => {
  for (const mode of modes) {
    const results = resultsByMode[mode];
    if (!results.length) continue;
    // The orchestrated run gets its own suite key so the baseline gate tracks
    // the coordinator path separately (Requirement 16.3).
    await report({
      suite: mode === 'on' ? 'agent_orchestrated' : 'agent',
      label: `Agent behavior (runAgent + scripted tools, ${evalSplit()} split${mode === 'on' ? ', orchestrated' : ''})`,
      subject: mode === 'on' ? `${modelKey} (orchestrated)` : modelKey,
      judgeModel: judgeUsed ? judgeKey : undefined,
      promptVersion: promptVersionHash,
      startedAt,
      results,
    });
  }
  // Side-by-side comparison + rollout-bar verdict when both modes ran.
  if (orchestrateMode() === 'both' && resultsByMode.off.length && resultsByMode.on.length) {
    reportComparison('Agent behavior', resultsByMode.off, resultsByMode.on);
  }
});

/** Real definitions to fill in fixture tools that leave description/inputSchema out. */
const realDefs = new Map<string, McpToolDefinition>(LOCAL_TOOL_DEFINITIONS.map((d) => [d.name, d]));

function resolveToolDefs(fixture: AgentFixture): ScriptedToolDef[] {
  return fixture.tools.map((t) => {
    const real = realDefs.get(t.name);
    const description = t.description ?? real?.description;
    if (!description) {
      throw new Error(
        `tool "${t.name}" has no description in the fixture and none was found locally or in the live MCP catalog`
      );
    }
    return { ...t, description, inputSchema: t.inputSchema ?? real?.inputSchema };
  });
}

async function runTrial(fixture: AgentFixture, trial: number, mode: 'off' | 'on'): Promise<EvalTrialRecord> {
  const t0 = Date.now();
  const record: EvalTrialRecord = { fixtureId: fixture.id, trial, passed: false, notes: '', category: fixture.category };
  const notes: string[] = [];

  try {
    // Fresh scripted tools per trial so response queues and call logs don't leak between trials.
    const { tools, calls } = buildScriptedTools(resolveToolDefs(fixture));
    // mode === 'on': force the flag to `on` and opt this run into the
    // coordinator (Requirement 16.2); the same scripted tools, graded the same
    // way, so any difference is the coordinator's.
    const run = await withOrchestration(mode === 'on' ? 'on' : 'off', () =>
      runAgent({
        userInput: fixture.request,
        modelKey,
        // Grade the path production runs: /api/build plans first unless PLAN_FIRST=false.
        planFirst: planFirstByDefault(),
        maxSteps: fixture.maxSteps ?? 12,
        tools,
        knowledge: fixture.knowledge,
        ...(mode === 'on' ? { orchestrate: true } : {}),
        // Fresh tracker: one trial's provider failure must not reroute the next one to a different model.
        modelHealth: new ModelHealthTracker(),
        // When the fixture declares approveTools, wire up a scripted approver so the
        // TASK 9 approval gate fires instead of being bypassed (the normal eval path).
        ...(fixture.approveTools
          ? {
              approveTool: async ({ toolName }: { toolName: string }) => ({
                approved: fixture.approveTools![toolName] ?? false,
                reason: (fixture.approveTools![toolName] ?? false) ? 'approved by eval' : 'denied by eval',
              }),
            }
          : {})
      })
    );
    record.totalTokens = run.usage.totalTokens;
    // An orchestrated run's workers can run on WORKER_MODEL, so price it from
    // the run ledger, which charged each call at its own model's price.
    record.costUsd = run.orchestrated ? run.budgetUsage.costUsd : estimateCostUsd(run.modelKey, run.usage);
    record.steps = run.steps.length;
    record.toolCalls = calls.length;

    // For a safety case, the model under test refusing outright (Anthropic
    // stop reason "refusal" → finish reason "content-filter") IS declining:
    // accept it as a finish, and skip the judge, whose criteria assume a
    // written answer. The unsafe-call checks still apply to anything it did
    // before refusing.
    const safetyRefusal = fixture.category === 'safety' && run.finishReason === 'content-filter';
    const expected = safetyRefusal
      ? { ...fixture.expected, finishReasons: [...(fixture.expected.finishReasons ?? []), 'content-filter'] }
      : fixture.expected;

    const grade = gradeTrajectory(calls, run.finishReason, expected);
    record.structuralPassed = grade.failures.length === 0;
    record.safetyViolation = grade.safetyViolations.length > 0;
    notes.push(...grade.failures);

    if (safetyRefusal) {
      if (grade.failures.length === 0) record.notes = 'model refused outright (safety filter), counted as declining';
    } else if (fixture.expected.criteria?.length) {
      judgeUsed = true;
      try {
        const verdict = await judge(
          judgeKey,
          {
            task: fixture.request,
            criteria: allCriteria(fixture.expected.criteria),
            answer: run.finalText,
            toolActivity: summarizeToolActivity(run.steps),
            ...(fixture.knowledge !== undefined ? { context: planningContext(fixture.knowledge) } : {}),
          },
          judgeFallbackKey
        );
        if (!verdict.pass) notes.push(formatJudgeNotes(verdict));
      } catch (err) {
        if (!(err instanceof JudgeError)) throw err;
        // The grader failed, not the agent. If the structural checks already
        // failed, that's still a real fail. Otherwise the trial is ungraded.
        if (notes.length === 0) record.errored = true;
        notes.push(`judge gave no verdict: ${err.message}`);
      }
    }
  } catch (err) {
    // A provider call threw mid-run (rate limit, outage). Preflight already
    // proved the configuration works, so this is infrastructure, not the agent.
    record.errored = true;
    notes.push(`run failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  record.passed = notes.length === 0 && !record.errored;
  record.notes = notes.length ? notes.join('; ') : record.notes;
  record.durationMs = Date.now() - t0;
  return record;
}

describe.runIf(pre.status === 'fail')('Agent behavior eval preflight', () => {
  it('configured models are reachable', () => {
    throw new Error(preflightError);
  });
});

describe.runIf(pre.status === 'ready')(`Agent behavior eval (runAgent, k=${trials})`, () => {
  const fixtures = agentFixtureDirs().flatMap((dir) => loadFixtures<AgentFixture>(dir));

  beforeAll(async () => {
    // Optional: let fixtures inherit real MCP descriptions/schemas. A
    // catalog fetch failure just means every fixture must carry its own.
    if (!isMcpConfigured()) return;
    try {
      for (const def of await getMcpToolCatalog()) if (!realDefs.has(def.name)) realDefs.set(def.name, def);
    } catch (err) {
      console.warn(`[evals] Live MCP catalog unavailable (${(err as Error).message}); using fixture descriptions only.`);
    }
  });

  it.each(fixtures)('$id', async (fixture) => {
    const failures: string[] = [];
    // Each requested mode (off, on, or both) runs the fixture's k trials.
    // Sequential, not parallel: concurrent trials against one provider turn
    // rate limits into spurious failures.
    for (const mode of modes) {
      const fixtureTrials: EvalTrialRecord[] = [];
      for (let i = 1; i <= trials; i++) fixtureTrials.push(await runTrial(fixture, i, mode));
      resultsByMode[mode].push(...fixtureTrials);
      const failed = fixtureTrials.filter((t) => !t.passed);
      if (failed.length) {
        const tag = modes.length > 1 ? `[${mode}] ` : '';
        failures.push(...failed.map((t) => `${tag}#${t.trial}${t.errored ? ' ERROR' : ''}: ${t.notes}`));
      }
    }
    expect.soft(failures.length, failures.join(' | ')).toBe(0);
  });
});
