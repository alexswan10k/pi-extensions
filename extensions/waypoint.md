# Waypoint

Waypoint keeps long pi sessions inside a token budget without losing the thread. The agent writes its own checkpoints: a summary, plus durable KV notes and an optional session goal. When a checkpoint applies, every later request carries `[system + tools] + checkpoint + messages since the cut` instead of the whole history. The transcript file and the TUI are never rewritten; only the model's window shrinks.

The design is built around prompt caching, especially on local models, where a cold re-read of a large prefix costs minutes. A checkpoint is cheap to *take* and only applied when applying it saves work.

## Checkpoints at a glance

| What happens | Result |
| --- | --- |
| Agent calls `checkpoint(...)` | **Standby.** Nothing is cut; the full window stays and stays cached. |
| Agent calls `checkpoint` again | **Stacks** on the pending ones (`mode: "extend"`, the default). Each summary only covers what happened since the previous checkpoint. |
| Agent passes `mode: "supersede"` (opt-in, rare) | Drops the pending stack. Only for when an earlier pending checkpoint is wrong and must be discarded; never just because the new summary is bigger. |
| Agent passes `applyNow: true` | **Forced, not routine.** The stack applies at the end of this turn, and further tool calls this turn are blocked. Reserved for ending a phase of work; saves and the settle and pressure prompts leave it unset. |
| Next turn's first token is late (cache cold) | The stack applies, the request is aborted, and the same message is resent on the small prefix. |
| Two grace turns over budget | The stack applies before the next request goes out. With no standby, only `checkpoint` and `memory_store` are allowed. |
| `wake_defer` with a large prefix | A shrink checkpoint applies before the sleep. |
| The server rejects a request as over its context size (`Context size has been exceeded`, `context length exceeded`, …) | The standby stack applies and the same message is resent once on the smaller prefix. Another rejection stops there. With no standby, the model is told once, on its next turn, to checkpoint now. |

There is no policy setting. The user never has to approve anything; `/waypoint checkpoint apply|dismiss|show|now` exist as optional overrides.

When a stack applies, its summaries are rolled into one `<compaction_summary>`, oldest first, and the cut lands where the **latest** checkpoint was taken, so nothing said after it is lost.

## Scenarios

Each chart shows the requests sent to the model. One row is one request; the bars are the parts of that prompt, from token 0 on the left to the prompt size, in thousands of tokens. The bar style shows what each part costs:

| Bar style | Meaning |
| --- | --- |
| grey (Mermaid *done*) | Read from the prefix cache. Cheap. |
| plain (Mermaid default) | New this request: the turn being computed. |
| red (Mermaid *crit*) | Re-read cold from scratch, or wasted work. Expensive. |
| highlighted (Mermaid *active*) | The checkpoint summary, the first time it is sent. |

Token sizes are illustrative: system prompt and tools 14k, checkpoints 4–7k.

### 1. Standby checkpoint, cache stays warm

The agent takes checkpoint A at the end of turn 3. The next message gets a fast first token, so the cache is warm: nothing is cut, the history stays cached, and turn 4 computes only its own 8k.

```mermaid
---
displayMode: compact
config:
  gantt:
    leftPadding: 140
    barHeight: 22
    barGap: 6
    fontSize: 12
    sectionFontSize: 12
---
gantt
  dateFormat X
  axisFormat %s
  tickInterval 10second
  todayMarker off
  section T1
    system + tools :done, 0, 14
    turn 1 : 14, 24
  section T2
    system + tools :done, 0, 14
    history :done, 14, 24
    turn 2 : 24, 38
  section T3 · ckpt A
    system + tools :done, 0, 14
    history :done, 14, 38
    turn 3 → ckpt A : 38, 52
  section T4 · warm
    system + tools :done, 0, 14
    history, A on standby :done, 14, 52
    turn 4 : 52, 60
```

### 2. Cache goes cold: compact and retry

Twenty minutes pass and the cache is evicted. The next request starts re-reading 56k cold. The first token misses the TTFT budget (3× the smoothed warm TTFT, clamped to 10–60s), so waypoint applies A, aborts, waits for pi to go idle, and resends the same message. The retry re-reads 23k instead of 56k; the aborted partial read is the only waste. Turns after the last checkpoint are not compacted: the retry sends the checkpoint plus every turn since its boundary, verbatim, so recent work stays coherent. If the boundary no longer matches the transcript, the cut is dropped and the full history is sent.

```mermaid
---
displayMode: compact
config:
  gantt:
    leftPadding: 140
    barHeight: 22
    barGap: 6
    fontSize: 12
    sectionFontSize: 12
---
gantt
  dateFormat X
  axisFormat %s
  tickInterval 10second
  todayMarker off
  section T3 · ckpt A
    system + tools :done, 0, 14
    history :done, 14, 38
    turn 3 → ckpt A : 38, 52
  section T4 · cold
    system + tools :crit, 0, 14
    history, aborted at budget :crit, 14, 34
  section T4 · retry
    system + tools :crit, 0, 14
    ckpt A :active, 14, 19
    msg : 19, 23
  section T5
    system + tools :done, 0, 14
    ckpt A :done, 14, 19
    tail :done, 19, 23
    turn 5 : 23, 33
```

### 3. Stacked standbys roll up

A is taken at turn 2 and B at turn 4. B extends A, so B only summarises turns 3–4. When the cache goes cold at turn 5, both are rolled into one summary and the cut lands at B. The last row shows the same retry had B superseded A: one summary that has to cover everything.

```mermaid
---
displayMode: compact
config:
  gantt:
    leftPadding: 140
    barHeight: 22
    barGap: 6
    fontSize: 12
    sectionFontSize: 12
---
gantt
  dateFormat X
  axisFormat %s
  tickInterval 10second
  todayMarker off
  section T2 · ckpt A
    system + tools :done, 0, 14
    history :done, 14, 24
    turn 2 → A : 24, 38
  section T4 · ckpt B
    system + tools :done, 0, 14
    history :done, 14, 52
    turn 4 → B : 52, 66
  section T5 · extend
    system + tools :crit, 0, 14
    A :active, 14, 18
    B :active, 18, 22
    msg : 22, 26
  section T5 · supersede
    system + tools :crit, 0, 14
    B, all :active, 14, 21
    msg : 21, 25
```

### 4. The agent forces it with `applyNow`

The agent finishes a phase and, only then, calls `checkpoint({ ..., applyNow: true })`. Routine saves never set it. The cut applies at turn end. The next request is one planned miss: system prompt and tools stay cached, and only the checkpoint and the new message are computed. There is no abort and no TTFT wait.

```mermaid
---
displayMode: compact
config:
  gantt:
    leftPadding: 140
    barHeight: 22
    barGap: 6
    fontSize: 12
    sectionFontSize: 12
---
gantt
  dateFormat X
  axisFormat %s
  tickInterval 10second
  todayMarker off
  section T3 · done
    system + tools :done, 0, 14
    history :done, 14, 38
    turn 3 → applyNow : 38, 52
  section T4 · new phase
    system + tools :done, 0, 14
    ckpt :active, 14, 19
    msg : 19, 24
  section T5
    system + tools :done, 0, 14
    ckpt :done, 14, 19
    tail :done, 19, 24
    turn 5 : 24, 34
```

### 5. Going to sleep on a small prefix

The agent calls `wake_defer` for 300 minutes on a 70k prefix. That is over the reclaim gate (25k, or 5k above the measured post-compact floor if that is larger), so a shrink checkpoint applies first. The cache is evicted during the sleep either way; what changes is how much the wake-up re-reads: 19k instead of 70k.

```mermaid
---
displayMode: compact
config:
  gantt:
    leftPadding: 140
    barHeight: 22
    barGap: 6
    fontSize: 12
    sectionFontSize: 12
---
gantt
  dateFormat X
  axisFormat %s
  tickInterval 10second
  todayMarker off
  section T6 · defer
    system + tools :done, 0, 14
    history :done, 14, 62
    turn 6 → shrink : 62, 70
  section wake, no shrink
    system + tools :crit, 0, 14
    history re-read cold :crit, 14, 70
  section wake, shrunk
    system + tools :crit, 0, 14
    ckpt :crit, 14, 19
    wake : 19, 22
```

### 6. Over budget: grace turns, then the lock

The budget ceiling is the session's window minus 10k of headroom (100k here; `/waypoint budget` overrides it). On a local LM Studio model the window is the **per-slot share** of the loaded context: LM Studio hands its context length to llama.cpp, which splits it across the PARALLEL slots. LM Studio's **unified KV cache** setting only changes how: on, the slots share one pool (a slot can grow past its share, but only by starving the others); off, each sequence gets a hard `n_ctx / n_seq` cap. The loaded context and slot count come from `GET {base}/api/v1/models` (`loaded_instances[].config`: `context_length`, `parallel`), where `{base}` is the provider's base URL from pi's model config with any trailing `/v1` removed. The v0 models endpoint gives only the loaded context, so there the slot count comes from `slots` in `.pi/waypoint.json`, and with neither the slot count is 1.

The unified flag is read in this order, first hit wins:

1. `kvUnified` in `.pi/waypoint.json` (boolean). It overrides detection whenever it is set.
2. The API, if a field for it is ever present in `loaded_instances[].config` (`use_unified_kv_cache`, `unified_kv_cache`, `kv_unified`, or the camelCase `useUnifiedKvCache`). Today LM Studio does not report it there.
3. LM Studio's own per-model file, `~/.lmstudio/.internal/user-concrete-model-default-config/<publisher>/<name>.json` (or the `.gguf.json` files of a `<publisher>/<repo>/` folder), field `llm.load.useUnifiedKvCache` under `load.fields`. Read only, and only when the server is on this machine (localhost, 127.x, `[::1]`). A file that is missing, lacks the field, or disagrees with its siblings counts as unknown.

The window is the same whatever the flag says:

- **On:** `loaded_context_length / parallel`, the fair share of the shared pool.
- **Off:** `loaded_context_length / parallel`, the hard per-slot cap.
- **Unknown:** `loaded_context_length / parallel`.

The flag only changes what `/waypoint status` reports. The decision rests on LM Studio's 0.4.0 notes (unified means resources "will not be hard-partitioned per concurrent request", so off means partitioned) and on llama.cpp (`n_ctx_seq = n_ctx / n_seq_max` without a unified cache; `n_ctx is not divisible by n_seq_max - rounding down` in the bundled 2.86.0 libllama).

The lookup is cached for 10 minutes, bounded by a 1.5s timeout, and fails open to pi's window. A change to `kvUnified` in the file takes effect at the next lookup (a model switch or the cache expiry). It never leaves the machine for a cloud provider. `/waypoint status` says where the window came from and whether the flag was known. Each turn that starts over the ceiling uses a grace turn. The model is told once: the critical alert rides the first grace turn (or a tool result, if the run crossed 100% mid-turn), and the lock is announced once when it engages. After two grace turns, the lock engages: the standby left at turn 9 applies before the next request goes out, so the provider never sees an overflowing prompt. Independently of the turn-based grace, the outgoing request is checked against the physical window on every provider call: a standby checkpoint is applied as soon as the projected request reaches that edge, and if no usable checkpoint exists, an emergency checkpoint is built from the goal, working memory and latest messages so the request is still sendable. A provider overflow that slips past the estimate (e.g. an undercount) triggers the same emergency compaction at agent end and resends the prompt once; only when there is no history to cut does the model get the next-turn `<waypoint_overflow>` notice.

```mermaid
---
displayMode: compact
config:
  gantt:
    leftPadding: 140
    barHeight: 22
    barGap: 6
    fontSize: 12
    sectionFontSize: 12
---
gantt
  dateFormat X
  axisFormat %s
  tickInterval 10second
  todayMarker off
  section budget
    ceiling :milestone, 100, 0s
  section T9 · ckpt
    system + tools :done, 0, 14
    history :done, 14, 88
    turn 9 → standby : 88, 101
  section T10 · grace 1/2
    system + tools :done, 0, 14
    history :done, 14, 101
    turn 10 : 101, 105
  section T11 · grace 2/2
    system + tools :done, 0, 14
    history :done, 14, 105
    turn 11 : 105, 108
  section T12 · locked
    system + tools :done, 0, 14
    ckpt :active, 14, 20
    msg : 20, 24
```

## Reference

### Architecture & Mechanics

1. **Default-On Compaction, Opt-In Goal & Wake**
   - On `session_start` (and on `/tree`, see §6), the extension loads its state from the current branch; a fresh session starts with compaction **enabled**. `checkpoint` and `memory_store` are declared by default; `goal_set` and `wake_defer` are stripped from active tools until their owner opts in (saving schema tokens for the common case). `/waypoint off` is the escape hatch: all hooks no-op and every tool is hidden until `on`.
   - Compaction survives `/reload` and `--resume` via the persisted `enabled` flag. Legacy files that explicitly set `enabled: false` stay off; files without the flag get the new default.
   - **DX:** bare `/waypoint` (or `/waypoint help`) prints full usage plus the current state. Plain `on` only re-enables after `off` — it never creates a goal. `on here` is the explicit goal opt-in: it seeds from the latest user message and (interactively) offers keep / edit / skip. `/waypoint status` renders a budget progress bar, the goal, the anchor, KV usage and timers. Subcommands and their arguments tab-complete; unknown subcommands fail with a pointer to `help`.
2. **Model-Relative Context Budget & 2-Turn Grace Lock**
    - Uses `ctx.getContextUsage()` to read the active model's native `contextWindow` and authoritative token count (including system prompt and tool schemas).
    - **Cache-clean by construction:** the system prompt only ever gets the static `## Waypoint & Context Protocol` block — byte-identical every turn and across compactions (pi's forced prompt is re-sent every request; any byte that differs costs the whole prompt). The one model-dependent byte is the numeric ceiling line (e.g. `100k tokens (50% of the 200k-token window)`, which also tells the agent that pi's own context bar uses the full window, not the budget), and it changes only on a model switch or `/waypoint budget` — both already rebuild the prompt. The volatile budget alert is delivered as a `<waypoint_budget level="notice|warning|critical|lock">` custom message in the run's starting messages — it re-reads nothing before it, and appears only when there is something new to say (below).
     - **Headroom Buffer:** Because hitting 100% of the *physical* model window would cause the LLM provider to reject the grace turns with `context_length_exceeded`, the extension defines your **Effective Budget Ceiling** as the model window minus a 10k headroom by default (`/waypoint budget <tokens|off>` overrides it). The 50/75/100% tiers below are fractions of that ceiling.
    - **Tiered escalation against Effective Budget — each level told once.** A level is announced only when it is above everything the model has already been told since the context last shrank (the latest waypoint cut or pi compaction). Context only grows in between, so nothing needs repeating; a cut re-arms all levels. "Already told" is read back from the branch (the `level` in each `waypoint_budget` message's details, and the tag on tool results), never kept in memory, so a restart, `/fork` or `/tree` gives the same answer.
      - **50%:** one `<waypoint_budget level="notice">` at turn start.
      - **75%:** one `<waypoint_budget level="warning">` at turn start. No tool-result tag.
      - **100%:** every turn that starts over budget increments `overBudgetTurns` (durable). The model is told once: a `<waypoint_budget level="critical"> [CRITICAL CONTEXT ALERT — ... GRACE TURN X/2]` at turn start, or — when a run crosses 100% between turn starts — one `[CRITICAL 100% context …]` tag on the next tool result. Whichever comes first counts; the other stays quiet.
       - **Lock (grace exceeded):** one `<waypoint_budget level="lock">` when it engages; `tool_call` then hard-blocks every tool except `checkpoint` and `memory_store`, and each block carries its own reason.
     - **Window-edge safety net:** on every outgoing request (`context_with_system`) the extension estimates system+tools head plus the projected messages. At or over the physical window, a standby checkpoint is applied immediately (even before grace turns run out); with no usable standby, an emergency checkpoint is rendered from the goal, working memory and the latest user/assistant messages and applied as a cut, so a long single run with large tool output cannot send an oversized prompt. On a provider overflow error, `agent_end` does the same if the standby path did not apply, then resends once; the `<waypoint_overflow>` notice remains only for the empty-history case.
3. **Full-Wipe Compaction + Pinned Context + Continuation**
     - When the agent calls `checkpoint({ summary, keepFirstTurns, continueAfter, nextObjective, memoryUpserts })`:
       - Any further tool calls in the same turn are blocked so the turn settles cleanly.
       - A checkpoint is a **proposal** until it is applied. `checkpoint` takes `mode: "extend"|"supersede"` (default `extend`): `extend` stacks the new checkpoint on the still-pending ones (each summary only covers what happened since the previous checkpoint), `supersede` (opt-in) discards them. When applied, pending checkpoints are rolled into one `<compaction_summary>` (oldest first) and the **latest** checkpoint snapshot defines the cut boundary. The agent can **force** compaction with `applyNow: true` — for when it is done with a phase of work: the stack applies at the end of that turn, and further tool calls in the turn are blocked (the same path as `/waypoint checkpoint now`). Without it, a checkpoint is a standby: TTFT is watched on the next real user turn and, if the first token is late (cache likely cold/reloaded), the stack is applied, the request aborted and the turn retried compacted (see §6). There is **no policy setting** — the old `checkpoint policy ask|cold|always` is gone (a stored or `.pi/waypoint.json` `policy` is silently ignored): standby-until-cold plus agent-forced `applyNow` covers what `always` did, and `/waypoint checkpoint apply|dismiss` remain as optional manual overrides. Applying makes a **cut**: the extension computes the visible-message count and anchor of the current branch, stopping at the last point where no tool call is unanswered (a tool call and its result are never separated), persists `{ checkpoint, prefixCount, anchorRole, anchorSample, createdAt }` in the waypoint state, and appends a custom `waypoint_checkpoint` entry (an audit record that also marks where the context last shrank). Applying is one synchronous step from proposals to cut; there is no queued in-between state. When the cut is applied on an outgoing request (forced or hard lock), its boundary is checked against that request first: if it does not line up, only the proposals are dropped — the existing cut, grace count and floor measurement stay as they were. **No pi compaction entry is ever written — `ctx.compact()` is not called.** From then on the `context` hook (fired before every provider request) returns `[checkpoint as a compactionSummary] + messages since the cut`, verbatim. The transcript file and the TUI are untouched; only the model's window shrinks.
        - The **session goal is optional**. When set, it is baked into the checkpoint at the top (`<pinned_context source="..." updated="...">`), followed by `<working_memory>` and `<compaction_summary>`. With no goal, the checkpoint starts at `<working_memory>` — no empty marker, no mandate. Each goal is capped at **12,000 chars** (~3k tokens).
        - **The goal is a persisted document, not a re-extraction, and it is opt-in.** It lives in the waypoint state (`pinnedContext: { text, source, updatedAt }` plus a `goalSeedRequested` flag). Fresh sessions have neither: no goal, no nudge, no `goal_set` tool. You opt in with `/waypoint on here` (seed from the latest user message, interactively kept/edited/skipped), `goal set <text>`, `goal here`, `goal reset` (seed from the session root or the stored `anchorEntryId` at the next checkpoint), or `goal draft`. Only then does seeding happen; `skip` and `goal clear` leave no goal at all and never re-seed lazily. The seed keeps between `minPinnedTurns` (default **1**) and `MAX_PINNED_TURNS` (**4**) turns of history, clamped per turn at 12,000 chars. If the anchor no longer resolves on the branch (e.g. after tree navigation), the seed falls back to the session root and a warning is shown. Once set, the goal is re-injected **verbatim**; `keepFirstTurns` only steers the seed, it does not re-extract. There is no per-turn "propose a goal" nudge.
               - **Changing the goal requires the user, always.** Once a goal is opted into, the agent may *propose* a change via the `goal_set` tool (`text`, `reason`) — the proposal goes through `ctx.ui.confirm(...)` (2000-char-truncated preview in the dialog, 12,000-char hard cap on the goal) and applies only with user approval. The user can also change the goal directly: `/waypoint goal show|set|clear|reset|here|draft`. `goal clear` renders `<pinned_context status="empty" source="..." />` (deliberately no mandate); `goal reset` discards the custom goal and re-seeds from the branch at the next checkpoint; `goal here` pins the latest user message as the goal; `goal draft` asks the agent to propose a change via `goal_set` (blocked while a compaction is queued or in flight). There is no agent-side path around the gate.
       - **Goal changes take effect at the next compaction** — rendered live from the stored goal at compaction time, so a goal set seconds before `agent_end` (even during a queued compaction) is what gets baked in. `goal_set` is blocked while a compaction is queued or the hard lock is engaged; the user-facing `goal set` is not.
        - **Pi-native compactions lose the mandate.** The extension cancels pi's `threshold` compactions unconditionally — its own checkpoint path no longer goes through pi at all. Pi's default `/compact` (manual) and `overflow` (API `context_length_exceeded`) paths still fall through to pi's built-in summarizer, which knows nothing of the goal — no `<pinned_context>`, no `<working_memory>`, no agent summary re-injected. A pi CompactionEntry also breaks the cut's anchor verification (the added summary message shifts `prefixCount`), so elision drops conservative-style: the checkpoint is prepended, the full history flows, and the cut is cleared — the window-edge check plus emergency compaction exist to make the overflow case improbable, and overflow recovery rebuilds a waypoint cut at agent end if pi's path still fires.
       - **Cache semantics:** writing the goal to the file never enters context and never busts the cache. Goal edits take effect at the *next* compaction — piggybacking on the full-prefix miss compaction already causes. To apply a goal change immediately, run `/waypoint checkpoint now`, which asks the agent to `checkpoint` right away. A manual compaction costs exactly the same full-prefix cache miss as any trigger — never cheaper, but at low budgets it is nearly free in dollars, and at high budgets you would compact soon anyway.
       - If `continueAfter: true`, the agent_end cut dispatches `pi.sendUserMessage(..., { deliverAs: "steer" })` to immediately resume work on `nextObjective`.
       - **The cut is verified on every request, not trusted.** Before eliding, the `context` hook checks that `messages[prefixCount - 1]` still matches the stored anchor (role + trailing 200 chars, mirroring pi's projection rules: `message`/`custom_message`/`branch_summary`/`compaction` entries each produce one visible non-system message). If the branch no longer lines up — a `context_edit`, a pi compaction — nothing is dropped: the checkpoint still rides the head of the request, the cut record is **dropped** (a fresh `checkpoint` re-establishes elision), and the user gets a one-time warning. Dropping live messages is never the failure mode; at worst the elision is lost and the full history flows again.
4. **Capped Title + Body KV Store (in the waypoint state)**
   - Each entry stores `{ key, title, body, updatedAt }` with strict caps: max **25 entries**, `key <= 48` chars, `title <= 100` chars, `body <= 1,200` chars, and **16,000 chars total store size**.
   - Exposed via a single `memory_store` tool (`upsert`, `delete`, `search`, `list`) and inline `memoryUpserts` inside `checkpoint`.
5. **Idle Nudge (default) vs Opt-In Keep-Awake**
    - A `globalThis` singleton timer (preventing duplicate loops on `/reload`) is installed only when `enabled` and a wake mode is configured. It fires only when `!isBusy`.
    - `/waypoint wake once <minutes>` is the **default at 45 minutes** (the old `idle` command). Once until the user writes again (read from the branch: an ignored nudge is not repeated every interval), and only when the prefix is over the reclaim gate (25k tokens, or 5k above the measured post-compact floor), it wakes the agent with a `<keep_awake_tick pressure="1">` steer to persist notes and run `checkpoint({ continueAfter: false })`. A session already at the floor is left alone — sleeping there is cheap. `0` disables the nudge.
    - `/waypoint wake every <minutes>` is the **opt-in repeating cron**: every $X$ minutes idle the agent receives a keep-awake tick and keeps working (with the same pressure check). When set, it takes precedence over `once`. The cron is deliberately opt-in so Orca bots keep their own wake events in charge of ordinary idle activity.
    - `/waypoint wake off` clears both modes and any active deferral; `wake` with no subcommand shows both plus the deferral.
   - `wake_defer` (tool, agent-side): silences **all** wake modes for N minutes — **any duration is allowed** (`wake_defer({ minutes: 300 })` is fine), or `0` to clear early. The local-model cache rule is enforced *at deferral time*: the local KV cache has **no TTL** — other local sessions evict it via memory pressure within ~10-15m of silence, and a bust re-reads the whole prefix. So when the prefix is **25k+ tokens — or 5k+ above the post-compact floor, if that is larger** (the smallest prefix the session can have: system + tools + checkpoint; self-measured from the first response after each checkpoint is applied (see §6), bootstrapped 20k, measured ~20.7k in the live session, reset on model switch), the tool **auto-queues a shrink checkpoint first** — applying the same cut the agent's own `checkpoint` would, one planned, controlled cache bust at a known moment, then the session sleeps on a minimal prefix. At the floor, no compaction — sleeping is cheap. If the agent already called `checkpoint` this turn, its summary wins and nothing is queued. The deferral is persisted (survives restarts), shown in the footer as `⏸Nm` and in `status`, is respected by both wake modes, and is cleared by any explicit `wake …` configuration from the user.
   - `/waypoint checkpoint now` sends a `<force_compact>` steer on demand: the agent persists critical notes and calls `checkpoint`, which applies at the end of that turn (same discipline as the once-mode path). The steer on the branch *is* the request — the next `checkpoint` call after it applies at once, across a restart too; a checkpoint result or a new user message after it retires it. It is a full-prefix cache miss like any compaction; there is no way around that, but it makes goal pivots effective now rather than at the next natural compaction.
6. **Durability Across Restarts**
    - **State lives in the session file and follows the branch.** Every change appends a `waypoint_state` custom entry (unchanged saves append nothing); the newest one on the current branch wins. Durable: `enabled` (default `true`), `budgetTokens` (default `null`: window minus headroom), `keepAwakeMinutes` (default `0`), `idleCompactMinutes` (default `45`), `settleCompact`, `minPinnedTurns`, `anchorEntryId`, `goalSeedRequested`, `pinnedContext`, the KV store, `proposals`, `cut`, the grace counter `overBudgetTurns` (so a restart cannot escape the lock), `wakeDeferredUntil`, the floor measurement, and the settle-poke latches. Pre-session-file state in `.pi/memory/<sessionId>.json` (and the old `self_propagate_state` entry type) is read once and migrated.
       - Legacy files without `graceTurns` / `idleCompactMinutes` keep the old values (**5** grace turns, **15m** idle nudge); every newly written file pins the new defaults (2 / 45m). Run `/waypoint reset` to upgrade an old session in place — it restores the shipped budget/grace/wake defaults without touching the goal, KV or checkpoint. A checkpoint that old state held as queued (`pendingCompaction`) loads as a forced proposal: tool calls stay blocked and it applies at the next turn end.
    - **Every way of landing on a branch reloads it.** pi replaces the extension runtime on `/fork`, `/new`, `/resume` and `/reload` (`session_start`), but `/tree` keeps the runtime and only moves the leaf (`session_tree`). Both reload the branch's state and drop the timing of the branch left behind, so a branch's cut, proposals, settings and notes never leak onto another. A `.pi/waypoint.json` settings file is re-applied on both (silently on `/tree`).
    - **Derived from the branch, never stored:** what the model has already been told — budget levels (§2), the idle pressure nudge, the cold-cache notice — and a pending `/waypoint checkpoint now` request. A restart, fork or tree move therefore always resolves them the same way, and each directive reaches the model once rather than every turn.
   - Never persisted: `isBusy`, request/replay timers, warm-TTFT samples, the in-flight guard against tagging several parallel tool results of one batch, and the idle watchdog clock (reset whenever a branch is adopted).
   - **Cold is detected by TTFT on real user turns, not a synthetic probe.** When a checkpoint is on standby the next real user `before_agent_start` (or a `wake every` keep-awake tick — it carries the full prefix too) arms a TTFT watchdog. The budget is relative to **warm** TTFT: `clamp(3 × smoothed warm TTFT, 10s, 60s)`, 10s until a sample exists. A warm sample is a first token that beat the current budget; anything slower is never learned, so a cold turn cannot inflate the budget.
   - **Fast first token / stream delta:** watchdog clears, checkpoint stays proposed, prefix cache stays warm, and the TTFT is folded into the warm average. `message_update` text/thinking/toolcall deltas count as first token; if no deltas arrive, assistant `message_end` clears the watch.
   - **Late first token:** waypoint rolls the pending checkpoints up and **applies the cut immediately** (recorded before the abort, so every request from here on is elided), aborts the in-flight request, notifies the user, then waits until pi reports idle (`ctx.isIdle()`, polled every 50ms, up to 5s) and resends the original prompt as a fresh turn. A steer sent while the aborted run is still winding down would be queued into the dying run and lost; if pi is still busy at the deadline the resend is queued as a `followUp` instead. The retried request runs on `[system + checkpoint + post-cut tail]`.
   - **No duplicate prompt.** The transcript keeps the first attempt: `[user X, waypoint telemetry, assistant(aborted), user X]`. pi drops the aborted reply on its own; the `context` hook also drops the first copy of the prompt, so the model sees it once and strict chat templates never see two user turns in a row. The collapse is narrow: identical text, and only aborted/errored replies or `waypoint_*` telemetry in between, with at least one aborted/errored reply. It runs after the cut is sliced, so the cut's `prefixCount` still indexes the raw transcript.
   - **Idle wakes respect a staged checkpoint.** The 45m `wake once` nudge does not fire while a checkpoint is pending — it would re-read the whole uncompacted (likely cold) prefix only to ask for another checkpoint. The opt-in `wake every` cron still fires (the user asked for it), sends the plain tick rather than the pressure one, and that tick is TTFT-watched like a user turn.
   - **Context size right after a cut is estimated, not read from pi.** pi's `getContextUsage()` is the last successful response's usage plus an estimate of newer messages, and a waypoint cut is invisible to it — so from the moment a cut is applied until a response to an *elided* request arrives, pi still reports the pre-cut size. Waypoint persists `usageStaleSinceCut` and, while it is set, uses `floor + estimated post-cut tail` (pi's chars/4 rule, aborted/errored replies excluded), never above pi's figure. Without this the compacted retry would get a CRITICAL budget alert and burn a grace turn, tools could be hard-locked, and the idle nudge / `wake_defer` auto-shrink would fire off a stale reading. Legacy state with a cut and no flag loads as stale (the safe side).
   - **The floor is measured from the first real post-cut response.** The `context` hook records which cut elided each outgoing request and the estimated size of its post-cut tail. The first successful assistant `message_end` for a request elided by the current cut gives the real prompt size (`input + cacheRead + cacheWrite`); `floor = prompt − tail` (never below the checkpoint's own estimate), stored with the checkpoint's share (`floorCheckpointTokens`) so later cuts use `head + new checkpoint`. Responses to unelided requests, aborted or errored responses, and responses with no usage never measure. A model switch resets the floor to the 20k bootstrap.
   - **Failed attempts are not first tokens.** An assistant `message_end` with `stopReason` `error`/`aborted` (e.g. a 500 that pi auto-retries with backoff) neither clears the watch nor counts as a warm sample; if the retries are still slow at the deadline the turn is compacted.
   - **Timeout hardening:** the abort happens only if the timeout actually produced a new cut (empty history → let the request run); images on the prompt are resent with it; `session_shutdown` (reload, switch, exit) cancels the watch and any pending resend so a stale instance never aborts or resends into another session.
   - **Scope/limits:** real user turns and `keep_awake_tick`s only; settle/force-compact/resume pokes are not watched. This is a TTFT heuristic, not proof of KV-cache state; the resend is a new request and can lose in-flight non-idempotent side effects. Neither the timer nor the warm average is persisted; a resumed session re-arms on the next eligible turn at the 10s floor.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant W as waypoint
    participant P as pi
    participant M as Model server

    Note over W: Agent called checkpoint → standby stored, nothing cut
    Note over M: Idle… model may be unloaded / KV evicted
    U->>P: next message X
    P->>W: before_agent_start (user)
    W->>W: arm TTFT timer = clamp(3 × warm TTFT, 10s, 60s)
    P->>M: full uncompacted prefix + X
    alt first token before timer (cache warm)
        M-->>P: token delta
        P->>W: message_update
        W->>W: clear timer, learn warm TTFT, keep proposal
    else timer fires (cache cold)
        W->>W: roll up proposals, apply cut now
        W->>P: ctx.abort()
        P--xM: cancel request
        loop every 50ms until ctx.isIdle() (≤5s)
            W->>P: idle?
        end
        W->>P: sendUserMessage(X)
        P->>W: context hook
        W->>W: elide pre-cut history, collapse duplicate X + aborted reply
        P->>M: system + checkpoint + tail + X (small prefix)
        M-->>P: response
    end
```
    - A corrupt state entry degrades to safe defaults (compaction on, no goal, no repeating cron, 45m idle nudge), never to a crash or a half-loaded state.
   - Covered by `extensions/waypoint.test.mjs` (boot → kill → reboot against the same workspace, plus the goal lifecycle: seed → user override → agent rewrite approve/reject → clear → reset, and the interactive enable-time flow (keep/edit/skip)), wired into `npm test`.

### Tooling Surface

- **Commands:** a single entry point, `/waypoint` (bare = help + current state): `on [here]` · `off` · `reset` · `status` · `budget <64k|tokens|off>` · `wake <once|every> <minutes>` · `wake off` · `settle <on|off|show>` · `goal [show|set|clear|reset|here|draft]` · `checkpoint <show|apply|dismiss|now>` · `settings <init|show>` · `help`. `reset` restores the shipped budget/grace/wake defaults (useful for pre-upgrade sessions) while keeping the goal, KV notes and checkpoint state. Subcommands and arguments tab-complete. One wake concept, two strengths: `once` (default 45m) fires a shrink steer once until the user writes again when the prefix is over the reclaim gate, `every` is the opt-in repeating cron (same pressure check); `wake every` takes precedence.
- **Settle poke:** off by default (on for Orca bots); `settle on` enables it. When a run settles with nothing pending, the agent is asked once to save its state with `checkpoint(continueAfter: false)` if nothing is running in the background and it is not already saved. `applyNow` is left unset, so the checkpoint stays on standby. If it declines, the 45m idle nudge is the second chance.
- **Settings file:** `/waypoint settings init` writes `.pi/waypoint.json` (`settle`, `budget`, `idleMinutes`) from the current session; when present it applies at every session start. `slots` (integer 1–64) is written by hand, only as the fallback parallel count for a local server whose API does not report it. `kvUnified` (boolean) is written by hand, and overrides the detected LM Studio unified KV cache setting, which only changes what status reports (see the budget section above). There is no global settings file. Bad values are reported and ignored; an old `policy` key is ignored silently.
- **Cache economics (local models).** Every byte of the request head (system prompt + tool schemas) that changes busts the prefix cache — on local Apple-Silicon inference a cold re-read of the current prefix is minutes of compute, so the design minimizes head churn: the protocol block is static apart from the ceiling line (model/budget switches only), volatile budget telemetry rides per-turn appended messages, compaction is a full-wipe whose only new bytes are the agent's own checkpoint, and any sleep happens on a prefix at or below floor+5k (wake_defer auto-shrinks otherwise), so an eviction mid-sleep is a cheap re-read. The remaining intentional busts: tool set on enable/disable/goal-wake-opt-in, each compaction's new summary, and the one *planned* bust a long deferral triggers when the prefix is fat. Telemetry stays lean on purpose: messages exist only at tick-fires and tool calls (1-2 lines each) — never per-turn bloat.
- **Tools:** `checkpoint`, `memory_store` — declared by default with compaction. `goal_set` appears only after a goal opt-in; `wake_defer` appears whenever a wake mode is configured (including the 45m default nudge). `goal_set` is hard-blocked like the other tools while a compaction is queued or the grace lock is engaged, and every applied goal change requires explicit user confirmation. `wake_defer` is the one tool the agent can use on the wake watchdog; it never changes the user's configured cadence, only silences it until the deferral expires or the user re-configures.
- **Renaming:** the extension used to ship `/propagate`, `/keep-awake`, `idle` and the `pin` subcommand; they are now subcommands of `/waypoint` (`wake every` / `wake once` / `goal` respectively). Old command names no longer resolve. The internal checkpoint tag remains `<pinned_context>` (an internal wire format, renamed concept only).

### Why Pi's own system prompt needs no pinning (and where the cache really goes)

**How pi handles the prompt across compaction.** Pi rebuilds the system prompt from *current* resources on every run and diffs it against the sections recorded in the transcript; changed or removed sections are patched in as system messages, and system messages before any kept range are dropped at compaction (a fresh snapshot is replayed via the compaction entry). Extension/tool changes flow through the same diff (`toolsAdded`/`toolsRemoved`), and the loadout is restored from the branch on resume. Reloading an old session therefore picks up the new pi prompt, new extensions and new tools automatically.

**What the cut costs in the cache — exactly.** The cut is implemented as a per-request elision, not as a session rewrite: pi sends system prompt + tools + messages, and the `context` hook replaces the pre-cut body with one `compactionSummary` message carrying the checkpoint. Prompt caches are prefix-based, so the parts of the request *before* the first differing byte survive: with a stable head, the tool schemas + system prompt stay cached across the cut, and the cache diverges at the checkpoint summary. The unavoidable loss: the entire pre-checkpoint conversation body is replaced, so everything after the system block is a fresh read — true of *any* compaction, including pi's built-in one (which is actually *luckier*: it keeps the most recent ~20k tokens verbatim, pushing the divergence point further right and preserving more prefix). A full-wipe cut can never do better by construction; the only honest levers are keeping the head byte-stable — that is why the extension protocol block is a constant and all volatile budget telemetry is delivered as per-run custom messages — and keeping the anchor verification cheap (a single endsWith over the anchor message per request).

**Things the agent should know, verified against pi 1.5.2 source:**

- Pi's built-in summarizer is bypassed for `checkpoint` checkpoints (`fromExtension: true`); it is also separately cache-safe when it does run: the summary request uses its own `SUMMARIZATION_SYSTEM_PROMPT`, the conversation as a single serialized user message, and `cacheRetention: "none"` (one-off prompts never write prompt cache). The session prompt is never touched by it.
- The summarization call uses the session's own model (`this.model` via the same auth chain), not a separate utility model — unless you configure pi's virtual-model routing, in which case it resolves a physical model from the virtual selection.
- Pi's `/compact` and overflow recovery use the same machinery; the extension cancels `threshold` compactions with no pending checkpoint but cannot intercept a manual `/compact` or an `overflow` — both lose the goal, KV and agent summary (documented in §3).
- Reloading a session against a *different* pi version or extension set: the head changes once (sections diff), everything re-caches, and it is stable again thereafter. Sections-diff patches keep mid-conversation-system-message models' cached prefix; models without that get one replay miss per *change* (not per turn).

**What the session file keeps.** Everything: `messages`, `compaction`, `context_edit`, model/thinking-level changes. Diffing/review tooling on the raw file sees the pre-compaction history forever; the checkpoint is additive metadata, not a splice.

**What waypoint freezes, and what it scrubs.** Waypoint checkpoints freeze up to three things: the session goal (when opted into), the KV working memory and the agent's summary — all agent- or user-authored, all explicit. Pi's system prompt is never frozen. Agent/user content that enters the checkpoint is scrubbed of checkpoint- and steering-shaped tags (`<pinned_context>`, `<working_memory>`, `<compaction_summary>`, `<note>`, `<waypoint_compaction_failed>`, etc.) on the write paths (goal set/seed/`goal_set`) and again at render time (KV bodies/titles, summary), so forging a checkpoint or a fake failure notice from inside the session means getting the user to approve literally that text. The remaining soft spots are cosmetic at worst: `budgetRatio` and other hand-edited scalars are not range-validated on load, and there is no append-only audit log of mandate rewrites yet.
