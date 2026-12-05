# Environment Variables Guide

## Required Variables

### `MCP_ENDPOINT_URL` (REQUIRED)

**What it is**: The URL to your MCP Lambda backend via API Gateway

**Where to get it**:
1. From your SAM deployment outputs:
   ```bash
   aws cloudformation describe-stacks \
     --stack-name mcp \
     --query 'Stacks[0].Outputs[?OutputKey==`McpEndpointUrl`].OutputValue' \
     --output text
   ```

2. Or from AWS Console:
   - Go to CloudFormation → Stacks → mcp → Outputs
   - Look for `McpEndpointUrl`

**Format**:
```
https://<api-gateway-id>.execute-api.<region>.amazonaws.com/mcp
```

**Example**:
```
MCP_ENDPOINT_URL=https://abc123xyz.execute-api.us-east-1.amazonaws.com/mcp
```

**Used by**: 
- `lib/mcp-client.ts` — HTTP bridge to call MCP tools
- All API routes — Build, status, artifacts

**What happens if missing**:
```
Error: MCP_ENDPOINT_URL is not set. Please configure it in .env.local
```

### `MCP_API_KEY` / `MCP_AUTH_TOKEN` (required if your API Gateway stage enforces auth)

`lib/mcp-client.ts` sends no auth header unless one of these is set. A bare
`403 Forbidden` with no JSON error body (surfaces as `[MCP tool catalog
(tools/list)] HTTP 403: Forbidden` after the agent's error-tagging) is the
standard AWS API Gateway response when a required API key is missing —
that's the first thing to check if you hit it.

```bash
# If your API Gateway stage has a usage plan / API key requirement:
MCP_API_KEY=<your-api-gateway-key>       # sent as x-api-key

# If it's fronted by a Lambda authorizer expecting a bearer token instead:
MCP_AUTH_TOKEN=<your-token>              # sent as Authorization: Bearer <token>
```

### `GITHUB_TOKEN` (optional — enables the agent's GitHub read tools)

**What it is**: a fine-grained GitHub PAT with read-only "Contents" access
to whichever repo(s) you want the agent able to read via `github_read_file`/
`github_list_directory` (`lib/llm/tools/local-tools.ts`) before proposing a change
to existing code with the MCP server's `msb_github_commit_code` tool.
These two read tools call GitHub's REST API directly — the MCP server has
no read tool of its own.

**What happens if missing**: the two read tools fail with a clear
"GITHUB_TOKEN is not configured" error when called, rather than silently
disappearing from the tool list — the agent will know to say so instead of
guessing at file contents.

---

## Access control (`lib/auth.ts`)

**The harness has no built-in authentication.** The `proxy.ts` auth gate
was removed, so every page and API route is open to anyone who can reach
the app, and the agent acts with the MCP server's Adobe/GitHub credentials.
Run it on a private network or behind something that authenticates (a VPN,
an authenticating load balancer or reverse proxy).

Route handlers take the caller's name from the `x-harness-user` header
(`anonymous` when absent) for audit entries, approvals, feedback and the
kill switch. Only a proxy in front of the app should set that header, and
it must strip any copy the client sends; otherwise it is whatever the
client claims.

| Variable | Format | Purpose |
| --- | --- | --- |
| `HARNESS_APPROVERS` | `alice,carol` | Only these `x-harness-user` names may approve or deny paused tool calls. Unset = anyone. |
| `HARNESS_ADMINS` | `alice,bob` | Only these names may engage or release the kill switch. Unset = anyone. |

Both lists restrict nothing unless a proxy in front of the app sets
`x-harness-user`.

## LLM Provider Variables (agent — lib/llm/)

The `/api/build` route no longer runs a fixed planner→orchestrator pipeline.
It runs an agent (lib/llm/runtime/agent.ts) that shortlists relevant MCP tools and
lets an LLM decide which ones to call. The model is swappable per request —
these variables control which providers/models are available to pick from.

### Bedrock (default provider — no Anthropic API key needed)

`bedrock:cheap` / `bedrock:balanced` / `bedrock:expensive` are in the
registry unconditionally, and `bedrock:balanced` is the default model
(`DEFAULT_MODEL` below) — you only need AWS credentials, not an Anthropic
API key, to run the harness. Ships with well-known, stable Claude-on-Bedrock
model IDs; override per tier if your account needs different ones (some
accounts require cross-region inference profile IDs instead, prefixed like
`us.anthropic...` — that's the first thing to check if you get a "model not
found" error with the defaults). Confirm what's available to you with:
```bash
aws bedrock list-foundation-models --query 'modelSummaries[].modelId'
```

```bash
BEDROCK_CHEAP_MODEL_ID=anthropic.claude-haiku-4-5-20251001-v1:0       # default shown
BEDROCK_BALANCED_MODEL_ID=anthropic.claude-sonnet-5   # default shown
BEDROCK_EXPENSIVE_MODEL_ID=anthropic.claude-opus-4-8      # default shown
# Optional friendlier labels shown in the UI:
BEDROCK_CHEAP_MODEL_ID_LABEL=Claude Haiku 4.5

# Credentials: if unset, falls back to the default AWS credential provider
# chain (env vars, shared config, instance/task role, SSO). Also requires
# model access granted in AWS Console -> Bedrock -> Model access (separate
# from IAM, opt-in per model per region).
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=AKIA...      # real values only; leave unset to use the default chain
AWS_SECRET_ACCESS_KEY=...
AWS_SESSION_TOKEN=...          # only if using temporary credentials
```

### `DEFAULT_MODEL` (optional)

Registry key used when a build request doesn't specify `model`. Defaults to
`bedrock:balanced`. Example: `DEFAULT_MODEL=bedrock:cheap` to default to
the cheapest option, or `DEFAULT_MODEL=anthropic:sonnet` to default to
Anthropic direct instead.

### Model-health circuit breaker (optional — `lib/llm/models/model-health.ts`)

When a request does **not** pin a specific `model` (i.e. it uses
`DEFAULT_MODEL`), the agent now routes around a model that is failing on
provider-side access/auth/quota errors — the dominant failure class in the
harness's own execution history — by retrying against the next healthy model
in the same tier. A pinned model still surfaces its own error unchanged, and a
context-length overflow is *not* treated as a health failure (a same-tier
sibling shares the same context window). The breaker's thresholds are tunable:

```bash
MODEL_HEALTH_FAILURE_THRESHOLD=2      # provider failures in the window before a model is tripped
MODEL_HEALTH_WINDOW_MS=900000         # rolling window (default 15m)
MODEL_HEALTH_COOLDOWN_MS=600000       # how long a tripped model stays out (default 10m)
```

Note: this reroutes around a model with no verified access, but it can't
*grant* access. If a tier has no healthy alternative (e.g. Bedrock model
access isn't granted for any model in it — AWS Console → Bedrock → Model
access), the underlying provider error is still surfaced; fix the grant.

### `ANTHROPIC_API_KEY` (optional — only for the `anthropic:*` entries)

Used by the `anthropic:*` registry entries: `anthropic:haiku` (Claude
Haiku 4.5), `anthropic:sonnet` (Claude Sonnet 5), `anthropic:sonnet-5-5`
(Claude Sonnet 5.5), `anthropic:opus` (Claude Opus 4.8) and
`anthropic:opus-5-5` (Claude Opus 5.5). They're an alternative to Bedrock,
not the default. To run on the Claude API, set **both** the key and
`DEFAULT_MODEL`. The key alone still sends every request to
`bedrock:balanced`:

```bash
ANTHROPIC_API_KEY=sk-ant-...
DEFAULT_MODEL=anthropic:sonnet
```

### OpenAI entries (optional)

```bash
OPENAI_API_KEY=sk-...
OPENAI_CHEAP_MODEL_ID=gpt-4o-mini
OPENAI_BALANCED_MODEL_ID=gpt-4o
OPENAI_EXPENSIVE_MODEL_ID=<model-id>
```

There are no OpenAI defaults: each `openai:<tier>` entry is registered only
when its `OPENAI_<TIER>_MODEL_ID` is set.

### Model routing (optional — `lib/llm/models/model-router.ts`)

Pick **Auto** in the model picker (or send `"model": "auto"`) to route each
request to a model tier instead of using one model for everything:

- Clear cases are decided by keyword rules at no cost. The rest go to one
  structured call on the cheap tier, which returns lookup, change, build or
  unclear.
- Default mapping: lookup → balanced, change → balanced, build → expensive,
  on the default model's provider (unhealthy models skipped). Lookups used
  to go to the cheap tier, which answered AEP lookups (reading segment PQL,
  field paths, the business glossary) badly; `ROUTE_TIERS='{"lookup":"cheap"}'`
  restores that if cost matters more.
- **unclear** → the run returns the router's clarifying question instead
  of guessing. Low confidence → the default model.
- A request that names a specific model is never re-routed. Routed runs
  keep the same-tier fallback.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MODEL_ROUTING` | `false` | `true` makes Auto the default when a request names no model |
| `ROUTE_TIERS` | `{"lookup":"balanced","change":"balanced","build":"expensive"}` | Category → tier overrides (partial JSON is merged) |
| `ROUTER_MIN_CONFIDENCE` | `0.6` | Below this, use the default model |
| `ROUTER_CLARIFY` | `true` | `false` sends unclear requests to the default model instead of asking |

Measure routing accuracy with `npm run eval:routing` (labelled requests in
`evals/fixtures/routing/`).

### `MODEL_REGISTRY_JSON` (optional escape hatch)

Add arbitrary extra entries (more Bedrock foundation models — Llama, Nova,
Mistral — or anything else) without touching code:
```bash
MODEL_REGISTRY_JSON='[{"key":"bedrock:llama","label":"Llama 3.1 70B (Bedrock)","provider":"bedrock","modelId":"meta.llama3-1-70b-instruct-v1:0","tier":"cheap"}]'
```

### Tool-shortlisting embeddings (optional — has a no-credentials fallback)

The agent embeds the MCP tool catalog once per process to semantically
shortlist relevant tools per request (lib/llm/tools/tool-retrieval.ts). This
needs a *second* provider beyond your chat model — Anthropic has no
embeddings API, so this always goes through OpenAI or Bedrock regardless
of which chat model you pick. Uses OpenAI if `OPENAI_API_KEY` is set,
otherwise falls back to Bedrock Titan embeddings.

**If neither is configured (or the embedding call fails for any reason —
missing AWS credentials, no Bedrock model access, etc.), tool-shortlisting
automatically falls back to plain keyword matching instead of failing the
whole request.** Less accurate than semantic search, but it means the
harness still runs with zero extra credentials beyond whatever's already
configured for your chat model. Configure one of these to upgrade to
semantic shortlisting:

```bash
EMBEDDING_PROVIDER=openai        # or "bedrock" — auto-detected if unset
EMBEDDING_MODEL_ID=text-embedding-3-small   # or a Bedrock Titan embedding model id
```

### RAG judge (optional — samples by default, `lib/llm/quality/rag-judge.ts`)

A sample of the agent's own `search_adobe_knowledge`/`search_all_agents`
calls (10% by default) is scored by a second LLM call for relevance and
sufficiency, and the judgment rides along on the tool result as
`_ragJudgment`. It's for monitoring retrieval quality — the agent doesn't
act on it — so it doesn't run on every search. Empty results are never
judged, and neither are the knowledge-base lookups attached to tool
failures (below). The knowledge base already reranks its own results
server-side — this judge doesn't re-rank or second-guess that ordering, it
only grades whether what actually came back is good enough to act on. A
judge failure (bad credentials, model error) is logged and swallowed; it
never fails the underlying RAG call. The rag-judge eval calls the judge
directly and is unaffected by sampling.

On a tool failure, a knowledge-base lookup is attached to the error only
when it's needed: a validation error on a tool that already failed
validation earlier in the run, or one whose message names nothing the model
could fix (e.g. a bare `400: Bad Request`). Identical lookups in a run are
made once. Transient errors (5xx, timeouts, 429) are retried with back-off
and never looked up.

```bash
RAG_JUDGE_ENABLED=false     # disable entirely
RAG_JUDGE_SAMPLE_RATE=0.1   # share of searches judged, 0–1 (1 = every search)
RAG_JUDGE_MODEL=bedrock:cheap   # any registry key; defaults to DEFAULT_MODEL
```

---

## Tool result size (`lib/llm/tools/result-trim.ts`)

Every tool result is trimmed before the model sees it. Trimming is
structural, never a slice of the JSON text: long strings are shortened
first, then list items lose their nested detail, then they keep only their
identity fields (id, `$id`, name, title, type, status, `*_id` …). Only if
even that index is too big are lists cut, and the result then says how many
items were left out. Each trimmed result carries a `_trimmed` note.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TOOL_RESULT_MAX_CHARS` | `10000` | Size a trimmed result must fit. Min 1000. |
| `TOOL_RESULT_INDEX_MAX_CHARS` | `20000` | Larger ceiling for an identity-only index of a big list, so every id survives. Never below `TOOL_RESULT_MAX_CHARS`. |

## Context retention (`lib/llm/tools/object-ledger.ts`, `lib/llm/runtime/context-compression.ts`, `lib/llm/runtime/provider-options.ts`)

Older tool results leave the model's context as a run goes on. The object
ledger keeps the ids they carried: every object a tool result shows (its
`$id` / `id`, name or title, kind and sandbox) is recorded for the run, and
the `recall_objects` tool reads it back, so the model never needs to repeat
a list call or guess an id. Compressed results also name the ids they held.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OBJECT_LEDGER` | `true` | `false` turns the ledger and `recall_objects` off. |
| `CONTEXT_EDIT_TRIGGER_TOKENS` | `100000` | History-bound models (Opus/Sonnet/Haiku 5.5): input size at which the API starts clearing old tool results server-side. Was 30000. Min 10000. |
| `CONTEXT_EDIT_KEEP_TOOL_USES` | `6` | Most recent tool uses that server-side clearing keeps. Was 3. |

On other models the 4 most recent tool messages stay at full size (was 2);
older results above 500 chars are compressed in batches of 4.

## Knowledge search (`lib/llm/tools/knowledge-search.ts`)

Besides the one up-front planning lookup and tool-error grounding, the model
can search the knowledge base itself with `search_knowledge`, a few times
per run. Results go through the same wrapper as before (capped at 4,000
chars, weak-retrieval hint, sampled by the RAG judge); a repeated query
returns the stored result without using a search. The raw MCP knowledge
tools are still never handed to the model.

| Variable | Default | Meaning |
| --- | --- | --- |
| `KNOWLEDGE_SEARCHES_PER_RUN` | `4` | Searches per run (per worker in an orchestrated run). `0` removes the tool and restores planning-only retrieval. Max 20. |

## Tool call timeouts (`lib/fetch-timeout.ts`)

Every outbound request in the tool path has a deadline. A timeout surfaces
as `… timed out after Ns (timeout)`, which the retry logic treats as
transient. Stopping a run aborts its in-flight tool requests and skips
remaining retries. Retry back-off is jittered (50–100% of 500ms·2ⁿ, or
2s·2ⁿ for rate limits).

| Variable | Default | Applies to |
| --- | --- | --- |
| `MCP_TOOL_TIMEOUT_MS` | `60000` | Each MCP `tools/call` |
| `MCP_LIST_TIMEOUT_MS` | `30000` | MCP `tools/list` |
| `GITHUB_TIMEOUT_MS` | `30000` | `github_read_file` / `github_list_directory` |

## Run budgets (`lib/llm/runtime/run-budget.ts`)

Hard limits enforced in code on top of the step cap. When one is hit, the
next step is forced to be a written wrap-up (no more tool calls), and the
run's `stopReason` is set so the UI flags the answer as partial.

| Variable | Default | Limit |
| --- | --- | --- |
| `RUN_MAX_TOKENS` | `1500000` | Input + output tokens across all steps |
| `RUN_MAX_COST_USD` | none | Estimated cost via `lib/llm/models/pricing.ts` (ignored for unpriced models) |
| `RUN_TIMEOUT_MS` | `1800000` | Wall-clock time; checked between steps, hard abort 5 minutes later |
| `RUN_MAX_IDENTICAL_CALLS` | `3` | Same tool with identical arguments: the model is warned at this count, and the run stops if it repeats again |

A request can set tighter `maxTokens` / `maxCostUsd`, never looser ones.

## Extended thinking (`lib/llm/runtime/provider-options.ts`)

- `THINKING_MODE` (default `adaptive`): with no budget set, Claude models
  that size their own thinking (Sonnet 5, Opus 4.7+, the 5.x family) run
  with adaptive thinking. Budget-only models (Haiku 4.5 and older) stay off
  unless a budget is set. `off` restores the old default (no thinking
  unless a budget is set). It used to be off, so the default model ran
  multi-step AEP work without thinking.
- `THINKING_BUDGET_TOKENS`: an explicit budget wins over `THINKING_MODE`.
  At least `1024` turns thinking on (a fixed budget on older models,
  adaptive on newer ones); `0` turns it off. A request's `thinkingBudget`
  takes precedence over both.
- With thinking on, an orchestrated worker's last step is asked to call
  `report_result` rather than forced to (the API rejects a forced tool
  choice while thinking).

## Tool catalog scope and tool policy (`lib/llm/tools/tool-catalog.ts`, `lib/llm/tools/tool-policy.ts`)

| Variable | Default | Effect |
| --- | --- | --- |
| `ADOBE_TOOLS_ONLY` | `true` | Drops AWS, Databricks, Snowflake and other non-Adobe tools from the catalog before the agent sees it. GitHub's `msb_github_*` tools are always kept. Only the exact value `false` disables the filter. |
| `BUILD_POLICY` | `full` | `read-only` removes every write and destructive tool from the tool set, so the model cannot call them at all. A request's `policy` can tighten this, never loosen it. |
| `TOOL_DRY_RUN` | `false` | `true` makes destructive tools return a description of what they would do instead of calling the MCP server. A request's `dryRun: true` can turn it on, never off. |
| `SEGMENT_FIELD_CHECK` | on | Before `adobe_create_segment` / `adobe_update_segment` runs, every field path in its PQL is checked against the sandbox's profile schema (`lib/llm/domains/segments/validation.ts`), and a call naming a field the sandbox doesn't have is rejected with nothing created. Fails open when the schema can't be read completely. `off` disables the check. |

## Approvals and rollout mode (`lib/llm/tools/approval-policy.ts`)

These calls pause for Approve/Deny on the home page before they run:

| Reason | Calls |
| --- | --- |
| destructive | `delete_*`, `abort_*`, `msb_github_merge_pr`, privacy jobs |
| sql-write | `execute_sql` unless the SQL is one read-only statement (`SELECT`/`WITH`/`EXPLAIN`/`SHOW`, no write keywords, no side-effect functions) |
| outbound | commits, PRs, branches, export jobs, destination connections/dataflows, Launch callbacks/hosts, Launch library build/transition |
| credentials | `flow_get_landing_zone_credentials`, `reactor_get_secret`, `reactor_list_secrets` |

- `APPROVAL_TIMEOUT_MS` (default `600000`): how long a call waits before it's denied.
- `ROLLOUT_MODE` (default `autonomous`): `assisted` also asks before every
  write; `shadow` dry-runs every write (nothing executes, nothing to
  approve except credential reads). A request's `rolloutMode` can pick a
  stricter mode, never a looser one.

## Kill switch (`lib/kill-switch.ts`)

- **Stop all runs** (home page) or `POST /api/admin/kill-switch
  {"engaged":true,"reason":"…"}` aborts every active run within seconds.
  Pending approvals are denied and in-flight model calls are cancelled.
  New runs are refused (`503 KILL_SWITCH`) until released with
  `{"engaged":false}`. This switch is in process memory, so a restart
  releases it.
- `AGENT_DISABLED=true`: durable off switch. It can't be released from the
  UI.
- `HARNESS_ADMINS=alice,bob`: only these users (from `x-harness-user`, see
  Access control above) may engage or release it. Unset means anyone.
- `GET /api/admin/kill-switch` lists active runs.

## Guardrails (`lib/llm/quality/guardrails.ts`)

Cheap, deterministic checks (regexes and counters) at the three points
where the loop meets the outside world:

- **Input:** a request containing a credential (AWS/GitHub/Anthropic/OpenAI/
  Slack keys, Adobe `p8e-` client secrets, JWTs, private keys,
  `password=…`) is refused with 400. Personal data follows
  `INPUT_PII_MODE`. Instruction-override phrasing is logged.
- **Actions:** each run may make at most `MAX_WRITES_PER_RUN` (default 25)
  write/destructive calls. Writes whose arguments name an id in
  `PROTECTED_RESOURCE_IDS` (exact, case-insensitive string match) are
  blocked. Credentials are redacted from tool results before the model
  sees them. Results containing instruction-like text get a
  `_guardrailWarning` telling the model not to follow it.
- **Output:** credentials are redacted from streamed steps, approval
  requests, the final answer, errors and persisted runs. Personal data is
  masked there too when `OUTPUT_PII_MODE=mask`.

| Variable | Default | Values |
| --- | --- | --- |
| `INPUT_PII_MODE` | `allow` | `allow`, `mask`, `block` (emails, US SSNs, Luhn-valid card numbers, phone numbers) |
| `OUTPUT_PII_MODE` | `allow` | `allow`, `mask` |
| `MAX_WRITES_PER_RUN` | `25` | positive integer |
| `PROTECTED_RESOURCE_IDS` | none | comma-separated ids |

`PROTECTED_RESOURCE_IDS` only sees ids that appear in the arguments. A
tool that falls back to a server-side default sandbox isn't caught.

## Write safety and read caching (`lib/llm/tools/tool-call-cache.ts`)

- **No ambiguous write retries:** a write or destructive call is retried
  only after an error that shows the server refused it (429, 503,
  throttling, refused connection). After a timeout or other 5xx the change
  may already have been applied, so the model gets an error telling it to
  check the current state first.
- **Per-run de-duplication:** an identical write (same tool, same
  arguments) that already succeeded in the run isn't sent again. The model
  gets the earlier result back.
- **Read cache:** identical reads share a result for `READ_CACHE_TTL_MS`
  (default `60000`; `0` disables it). The cache is process-wide and any
  write clears it. Credential/secret reads are never cached.

## Durable runs (`lib/run-jobs.ts`, `lib/start-run.ts`)

Runs are jobs, not HTTP requests:

- **Detached:** `POST /api/build` starts the run and streams its events,
  but closing the tab or losing the connection doesn't stop it. The page
  reconnects automatically. `/?run=<id>` attaches to a live run, and
  `GET /api/runs/:id/events?after=<seq>` replays the buffered events and
  then streams live ones.
- **Explicit stop:** the Stop button calls `POST /api/runs/:id/cancel`; the
  kill switch still stops everything.
- **Checkpoints:** the run record is saved as `running` after every step.
  On startup, `instrumentation.ts` marks runs left `running` by the
  previous process as `interrupted`.
- **Resume:** interrupted and failed runs show **Resume** on
  `/results/[id]` (`POST /api/runs/:id/resume`). This starts a new run with
  the same request plus what the earlier attempt already did, told not to
  repeat completed changes (continuation by context, not by replaying the
  model's exact messages).
- Finished runs stay reconnectable for 15 minutes, then only the saved
  record remains.

This assumes a single Node process (like approvals and the kill switch).
Running several app instances needs a shared queue and event store (e.g.
Postgres or Redis) behind the same interfaces.

## Deployment memory (`lib/memory-store.ts`)

Stable facts every live run starts with (sandbox names, Launch property
ids, repos, merge policy ids), so the agent doesn't rediscover them:

- **Read:** stored facts go at the top of the run's first message, marked
  as possibly stale. They're not in the system prompt, so the cached
  prefix stays stable.
- **Write:** the agent calls `remember_fact(key, value)` when it has
  verified a stable identifier. Not offered on read-only runs; assisted
  rollout mode asks before each write, as for any other write. Keys look
  like `aep.prod_sandbox`, values are at most 300 characters, there are at
  most 100 facts, and credentials and personal data are refused.
- **People:** `/memory` lists, adds, edits and deletes facts
  (`GET/POST/DELETE /api/memory`; writes limited to `HARNESS_ADMINS` when
  set). Each fact records who set it and the run it came from.
- `MEMORY_ENABLED=false` turns both paths off. Stored in `harness_memory`.
  If memory is unavailable, runs continue without it.

`HARNESS_CONTEXT` (static, in the system prompt) still works for facts
that never change.

## Plan-and-execute (`lib/llm/runtime/planner.ts`)

Every run plans first. Runs that plan are markedly better than runs that
don't, so planning is the default: the home page always plans, and API
callers get it unless they send `"planFirst": false`.

1. A planner call produces the minimum plan: at most 8 steps, each naming
   the tool it will call and a checkable expected output.
2. With **Review the plan before it runs** (`"requirePlanApproval": true`,
   ticked by default on the home page), the
   run pauses on the plan until someone approves or denies it (through the
   same `/api/build/approve` endpoint, `toolCallId: "plan"`). A denied plan
   runs nothing.
3. The agent executes with two extra tools: `update_plan` marks steps
   running, done, failed or skipped, and `revise_plan` replaces the
   unfinished steps when something fails or changes the approach. The plan
   card updates live, and the final plan is saved with the run.

If planning fails, the run continues without a plan.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PLAN_FIRST` | `true` | Plan every run unless the request sends `planFirst: false`; `false` makes planning opt-in |
| `PLAN_APPROVAL` | `false` | Require plan approval for every planned run |

## Grounded answers (`lib/llm/quality/answer-critic.ts`, `lib/llm/tools/retrieval-hints.ts`)

- **Answer critic:** when enabled (`CRITIC_MODE=flag` or `revise`), after a
  run that used tools, a critic checks the final
  answer against the tool results. Every claim must be supported, the
  request must be answered or a blocker stated, and nothing that failed may
  be claimed as done. The result shows under the answer.
  - `CRITIC_MODE=off` (default): no critic. It adds a strongest-tier model
    call that every run waits on, so it is opt-in
  - `CRITIC_MODE=flag`: check and flag, never rewrite (+1 model call)
  - `CRITIC_MODE=revise`: on failure, rewrite once from the critic's
    issues, then re-check. Hard cap of one revision. A revision that still
    fails is returned flagged (up to +3 calls).
  - `CRITIC_MODEL`: model for the critic and the revision (default: the
    strongest tier on the run model's provider, e.g. `anthropic:opus-5-5`
    for a Sonnet run, so the critic isn't grading its own answer). A critic
    that is the answering model is marked "checked by the model that wrote
    it" under the answer.
  - While the critic runs, the streamed answer is shown as a draft being
    checked; a revised answer replaces it, with the original under "Show
    the original answer".
  - `npm run eval:critic` measures the critic's catch rate and false-flag
    rate on labelled answers. Run it before switching to `revise`.
  - `JUDGE_ACTIVITY_MAX_CHARS` (default `40000`, was a fixed 6000): size of
    the tool-activity evidence the critic, the online judge and the eval
    judge see. Every call line is kept and results are trimmed
    structurally; when over budget, read results shrink first and their
    bodies are dropped oldest first, so writes and errors keep detail.
- **Retrieval hints:** a knowledge search that returns nothing, or results
  sharing almost none of the query's key terms, gets a `_retrievalHint`
  telling the model to rewrite the query and search once more (or say
  there's no documentation), instead of answering from memory. The system
  prompt also asks for source titles when the answer relies on the
  knowledge base.

## Production metrics, feedback and the online judge

- **/metrics** (`GET /api/metrics?days=7`): success rate, p50/p95 latency,
  steps, cost per success, escalation rate (runs with a denied tool call),
  how runs ended, a per-model breakdown, and a review queue.
- **Feedback**: 👍/👎 + comment on each run page (`POST /api/runs/:id/feedback`).
  A 👎 counts the run as unsuccessful.
- **Online judge** (`lib/online-judge.ts`): grades a sample of completed
  runs off the request path, with the same rubric judge as the evals.
  - `ONLINE_JUDGE_SAMPLE_RATE` (default `0.1`; `0` disables)
  - `ONLINE_JUDGE_MODEL` (default: the eval judge, which is the strongest
    tier of the default provider; `EVAL_JUDGE_MODEL` also applies)

Signals are stored in `harness_run_quality`. See `OPERATIONS.md` for the
weekly review that uses them.

## Audit log (`lib/audit-log.ts`)

Every consequential action is recorded in `harness_audit_log` (the MCP
server's Postgres, created on first use). Rows are only ever inserted:

- `run_start`: who started a run, and the request
- `tool_call`: every write/destructive call (and any call that needed
  approval), with the effective tool, redacted and truncated input, and
  outcome `ok` / `error` / `denied`
- `approval`: every approve/deny, with who decided (`system` for timeouts
  and cancellations)
- `kill_switch`: engage/release, with who and why

View a run's trail on `/results/[id]`, or query `GET /api/audit?runId=&actor=&tool=&type=`.
Without `runId`, only `HARNESS_ADMINS` may query when it's set.
`AUDIT_READS=true` also records read calls (noisy). Writes are
best-effort: a failed insert is logged and never breaks a run.

## Run history / replay (lib/run-store.ts)

Every `/api/build` run (success or failure) is persisted so it can be
listed and replayed from `/results`. Storage is a `harness_agent_runs`
table in the MCP server's own database, written via the `execute_sql` MCP
tool (full read/write/DDL access) over the same `MCP_ENDPOINT_URL`
connection already configured above — no separate database credentials or
setup needed. The table (and its index) is created automatically on first
use if it doesn't already exist.

This is a table dedicated to the harness. `allow_full_build`/`execution_id`
are retained columns from when the harness could opt into a full
end-to-end build tool; that tool isn't in the connected MCP server's
catalog (verified against its live tools/list, Aug 2026), so both columns
are now always `false`/`NULL` on new rows.

---

## Setup Instructions

### Local Development

Create `.env.local` in the project root:

```bash
cat > .env.local << 'EOF'
# Required: Get from MCP SAM deployment
MCP_ENDPOINT_URL=https://abc123xyz.execute-api.us-east-1.amazonaws.com/mcp

# Required: at least one chat-model provider (Bedrock is the default)
AWS_REGION=us-east-1
EOF
```

### Vercel Deployment

1. Go to [Vercel Dashboard](https://vercel.com/dashboard)
2. Select your project
3. Go to **Settings** → **Environment Variables**
4. Add variable:
   - **Name**: `MCP_ENDPOINT_URL`
   - **Value**: `https://abc123xyz.execute-api.us-east-1.amazonaws.com/mcp`
   - **Environments**: Select Production (or all)
5. Click "Save"
6. Trigger new deployment (or push to git)

### EC2 Deployment

Create `.env.local` on your server:

```bash
ssh -i your-key.pem ubuntu@your-instance-ip

cd NEXT_HARNESS

cat > .env.local << 'EOF'
MCP_ENDPOINT_URL=https://abc123xyz.execute-api.us-east-1.amazonaws.com/mcp
AWS_REGION=us-east-1   # plus credentials, or an instance role
EOF

npm run build
npm run start
```

### Docker Deployment

`compose.yaml` reads `.env.local` (copy `.env.local.example`) and injects it
when the container starts; nothing is baked into the image:

```bash
docker compose up -d --build
```

Or with plain Docker: `docker run --env-file .env.local -p 3000:3000 next-harness:latest`.

### Self-Hosted Deployment

Create `.env.local`:

```bash
MCP_ENDPOINT_URL=https://abc123xyz.execute-api.us-east-1.amazonaws.com/mcp
AWS_REGION=us-east-1   # plus credentials, or an instance role
```

Then start:

```bash
npm install
npm run build
npm run start
```

---

## Verifying Configuration

### Test MCP Connection

```bash
# Verify endpoint is accessible
curl -X POST https://abc123xyz.execute-api.us-east-1.amazonaws.com/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":"test","method":"tools/list"}'

# Should return a list of MCP tools
```

### Test Harness Locally

```bash
# Start development server
npm run dev

# In another terminal, test the build endpoint
curl -X POST http://localhost:3000/api/build \
  -H "Content-Type: application/json" \
  -d '{
    "description": "Create an XDM schema for ecommerce purchase events"
  }'

# Should return a runId, the step-by-step tool-call trace, and finishReason
```

---

## Troubleshooting

### "MCP_ENDPOINT_URL is not set"

**Problem**: Environment variable not configured

**Solution**:
1. Create `.env.local` in project root
2. Add: `MCP_ENDPOINT_URL=https://...`
3. Restart dev server: `npm run dev`

### "Cannot connect to MCP"

**Problem**: Endpoint URL is wrong or MCP is offline

**Solutions**:
1. Verify endpoint URL from SAM outputs
2. Check MCP Lambda is deployed: `aws lambda list-functions`
3. Test endpoint with curl (see Verifying Configuration)
4. Check API Gateway is deployed: `aws apigateway get-rest-apis`

### "NetworkError when attempting to fetch"

**Problem**: CORS or network issues

**Solutions**:
1. Verify endpoint URL is correct
2. Check security groups allow HTTPS (port 443)
3. Try from different network
4. Check CloudWatch logs for Lambda errors

### Staging vs Production Using Different Endpoints

Use environment-specific variables:

**.env.local** (local development):
```
MCP_ENDPOINT_URL=https://dev-mcp.execute-api.us-east-1.amazonaws.com/mcp
```

**.env.staging**:
```
MCP_ENDPOINT_URL=https://staging-mcp.execute-api.us-east-1.amazonaws.com/mcp
```

**.env.production**:
```
MCP_ENDPOINT_URL=https://prod-mcp.execute-api.us-east-1.amazonaws.com/mcp
```

Then load with: `next build --env-file=.env.production`

---

## Environment Variables Reference

| Variable | Required | Type | Example |
|----------|----------|------|---------|
| `MCP_ENDPOINT_URL` | ✅ Yes | URL | `https://abc123xyz.execute-api.us-east-1.amazonaws.com/mcp` |
| `GITHUB_TOKEN` | ❌ No | string | `github_pat_...` (enables github_read_file/github_list_directory) |
| `ANTHROPIC_API_KEY` | Only for `anthropic:*` entries | string | `sk-ant-...` |
| `DEFAULT_MODEL` | ❌ No | string | `bedrock:balanced` (default) |
| `BEDROCK_CHEAP_MODEL_ID` / `_BALANCED_` / `_EXPENSIVE_` | ❌ No | string | `anthropic.claude-haiku-4-5-20251001-v1:0` |
| `AWS_REGION` / `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` | For Bedrock entries | string | — |
| `OPENAI_API_KEY` | For OpenAI entries | string | `sk-...` |
| `OPENAI_CHEAP_MODEL_ID` / `_BALANCED_` / `_EXPENSIVE_` | ❌ No | string | `gpt-4o-mini` |
| `MODEL_REGISTRY_JSON` | ❌ No | JSON array | see LLM Provider Variables section |
| `EMBEDDING_PROVIDER` / `EMBEDDING_MODEL_ID` | ❌ No | string | `openai` / `text-embedding-3-small` |
| `ADOBE_TOOLS_ONLY` | ❌ No | `false` to disable | `true` (default) |
| `BUILD_POLICY` / `TOOL_DRY_RUN` | ❌ No | string / bool | `read-only` / `true` |
| `SEGMENT_FIELD_CHECK` | ❌ No | `off` to disable | on (default) |
| `THINKING_BUDGET_TOKENS` | ❌ No | number | `8000` |
| `HARNESS_APPROVERS` / `HARNESS_ADMINS` | ❌ No | comma list | `alice,carol` |

---

## Security Best Practices

✅ **DO**:
- Store `.env.local` in `.gitignore` (already configured)
- Use environment-specific configs (dev, staging, prod)
- Rotate endpoints if leaked
- Use HTTPS only
- Monitor API Gateway access logs

❌ **DON'T**:
- Commit `.env.local` to git
- Hardcode endpoints in code
- Share endpoints publicly
- Use HTTP (insecure)
- Expose endpoint in client-side code
- Expose the harness itself to the internet without an authenticating proxy in front (it has no auth of its own)

---

## Getting Help

If you're stuck finding your MCP endpoint:

1. **Check AWS Console**:
   - Go to CloudFormation
   - Find stack named `mcp`
   - Click "Outputs" tab
   - Look for `McpEndpointUrl`

2. **Use AWS CLI**:
   ```bash
   aws cloudformation describe-stacks --stack-name mcp --query 'Stacks[0].Outputs'
   ```

3. **Check SAM logs**:
   ```bash
   sam logs --stack-name mcp --tail
   ```

4. **Verify Lambda is running**:
   ```bash
   aws lambda list-functions --query 'Functions[?contains(FunctionName, `mcp`)]'
   ```

5. **Test API Gateway**:
   ```bash
   aws apigateway get-rest-apis
   ```

---

## Quick Reference

### Minimal Setup (Local Development)

```bash
# 1. Create .env.local
echo "MCP_ENDPOINT_URL=https://your-endpoint/mcp" > .env.local

# 2. Install dependencies
npm install

# 3. Run development server
npm run dev

# 4. Open http://localhost:3000
```

### Docker Quick Setup

```bash
cp .env.local.example .env.local   # fill in MCP_ENDPOINT_URL and a model provider
docker compose up -d --build
```

---

That's the minimum: `MCP_ENDPOINT_URL` plus one chat-model provider. The
sections below cover everything else the app reads.

---

## Tracing and versioning (`lib/tracing.ts`, `lib/version.ts`)

Each run builds a nested trace — one span for the run, one per step, and one
per model call and per tool call — with tokens, latency, model, tool
durations and errors. Spans are built from what the AI SDK already reports
per step (`usage`, `performance.stepTimeMs` / `responseTimeMs` /
`toolExecutionMs`), so tracing adds nothing to the hot path and can't change
agent behaviour. Attribute names follow the OpenTelemetry GenAI conventions
(`gen_ai.*`), so any OTLP backend (Langfuse, Arize Phoenix, Jaeger,
Honeycomb, Grafana Tempo…) can read them. Export is best-effort — a failed
export is logged, never thrown into the run.

Every run also carries three short (12-hex) version fingerprints on its
result, the `done` event and the persisted record, so a stored trace or
score can be tied to the exact prompt, tool set and build: `prompt` (hash of
the exact system prompt), `toolset` (hash of the sorted tool names +
descriptions) and `app` (see `APP_VERSION` below). The eval suite computes
`prompt` the same way, so an eval score and a production run are directly
comparable.

| Variable | Default | Effect |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | OTLP/HTTP JSON collector base URL; spans are POSTed to `{endpoint}/v1/traces`. Unset disables OTLP export. |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | `key=value,key2=value2` headers on the export request (e.g. an auth header). |
| `OTEL_SERVICE_NAME` | `next-harness` | `service.name` on the exported resource. |
| `TRACE_LOG` | `false` | `true` also prints each finished run's spans as one JSON line (no collector needed). |
| `TRACE_CAPTURE_CONTENT` | `false` | `true` includes (truncated, 2 000 chars) tool arguments/results and step text in spans. Off by default so payloads/PII don't leave in traces. |
| `GIT_SHA` / `APP_VERSION` | package version, else `dev` | The `app` version fingerprint; set one in your deploy (a commit SHA or release tag). |

## Orchestrator-worker mode (`lib/llm/runtime/orchestration-config.ts`, `lib/llm/runtime/agent-slots.ts`)

Off by default — every run is a single agent loop, exactly as before. When
`ORCHESTRATION` is on, a deterministic code coordinator runs independent plan
steps (those whose dependencies are `done`) as concurrent worker agents, then
makes one synthesis call for the final answer. Everything runs in the same
single Node process; no new infrastructure. Each reader below falls back to
its default when the variable is unset or malformed, so a bad value behaves
as if unset rather than failing a run.

| Variable | Default | Effect |
| --- | --- | --- |
| `ORCHESTRATION` | `off` | `off` disables orchestration (the request's `orchestrate` option is ignored). `on` uses the coordinator when a request sets `orchestrate: true` and the run has a plan with parallel work. `always` uses it for any plan with parallel work unless the request sets `orchestrate: false`. |
| `MAX_WORKERS` | `3` | Concurrent workers per run. A request's `maxWorkers` can lower this, never raise it. |
| `WORKER_MAX_STEPS` | `6` | Tool-call step cap for each worker's loop. |
| `WORKER_BUDGET_SHARE` | `0.5` | The most of the run ledger's remaining tokens and cost one worker may be given when it starts. Clamped to `(0, 1]`. |
| `MAX_REPLANS` | `2` | Replanning calls allowed per run after a step fails. At the cap, remaining steps are skipped and synthesis reports them. Floor is `0`. |
| `WORKER_MODEL` | run's model | Optional registry key the workers run on (e.g. a cheaper tier). The coordinator's synthesis always uses the run's model. |
| `LAUNCH_PARALLEL_WRITES` | `false` | `false` runs write/destructive workers in a Launch run one at a time (parallel reactor creates are not assumed safe). `true` allows them to run concurrently — only once verified for your property. |
| `MAX_AGENT_LOOPS` | `12` | Agent loops allowed to run at once across the whole process, counting workers and single-agent runs. Extra loops queue FIFO for a slot; minimum `1`. |
| `MAX_ACTIVE_RUNS` | `6` | Active runs at which `POST /api/build` rejects a new run with HTTP `429` and code `TOO_MANY_RUNS`. |

## Eval Variables

Only read by `npm run eval:*` (see `evals/README.md`), never by the app.

```bash
EVAL_MODEL=bedrock:cheap          # model under test for eval:agent; defaults to DEFAULT_MODEL
EVAL_JUDGE_MODEL=bedrock:expensive # grades rubric questions; defaults to the strongest tier of DEFAULT_MODEL's provider
EVAL_JUDGE_FALLBACK_MODEL=anthropic:opus  # retried when the judge refuses (safety filter); defaults to next-strongest on the same provider
EVAL_TRIALS=5                     # runs per fixture, for pass@k / pass^k (default 1, max 20)
EVAL_ORCHESTRATE=both             # off (default) | on | both — eval:agent/eval:launch run single-agent, orchestrated, or both side by side against the rollout bar (requirements.md)
MODEL_PRICING_JSON='{"bedrock:balanced":{"input":2,"output":10}}'
                                  # USD per 1M tokens, by registry key or model id; overrides the
                                  # Anthropic list prices in lib/llm/models/pricing.ts (Bedrock bills separately)
```

`eval:shortlist` needs `MCP_ENDPOINT_URL`; `eval:rag-judge` uses
`RAG_JUDGE_MODEL`/`RAG_JUDGE_ENABLED` exactly as the app does. Results are
saved via `MCP_ENDPOINT_URL` too (best-effort).
