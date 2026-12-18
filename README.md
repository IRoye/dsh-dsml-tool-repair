# dsh-dsml-tool-repair

[中文](README.zh.md) | English

A local DeepSeek Harness plugin that repairs DeepSeek V4.1 Flash / V4.1 Flash Fast responses which write their **planned tool call as DeepSeek's native DSML markup inside the reasoning text** instead of emitting real `tool-call` blocks.

## The problem

When using `opencode-go/deepseek-v4.1-flash` through the OpenCode Go route (`anthropic-messages` API), the model occasionally (observed on ~14% of model steps in long multi-turn sessions) ends its turn after writing the tool call into thinking text:

- `stopReason = "stop"` with **no** `tool-call` blocks in content;
- the reasoning text ends with `<｜DSML｜ calls>…</｜DSML｜ calls>`;
- Harness treats it as a normal completion, the turn ends early, and long tasks silently stall until a human sends "continue".

A direct API probe shows the same model returns proper `tool_use` on simple requests, so this is an intermittent long-context behavior. GLM models (`glm-5.3-flash`, 47+ steps observed) do not show it.

## The fix

The plugin registers an `llm/stream` waterfall middleware that wraps one model call:

1. Normal content streams through chunk by chunk (real-time output unchanged);
2. Only when the reasoning text reaches a DSML marker, the tail from the marker onward is held back;
3. At the terminal chunk, if the stream is `stop` + no tool calls + the tail is a complete DSML `calls` block, the tail is parsed into real `tool-call` chunks, the DSML text is stripped from the reasoning block, and `finish` becomes `tool-calls` — the agent loop executes the tools and continues the same turn, with no extra model call;
4. If the markup looks like a tool call but cannot be parsed, the finish is downgraded to a retryable `EMPTY_RESPONSE` error so Harness's built-in `llm-retry` policy re-issues the request.

The gate is strict (the whole tail must be exactly a DSML block, no visible reply, no tool calls already emitted), so replies that merely quote or discuss DSML syntax are not touched.

## Install

1. Put [`dsml-tool-repair.mjs`](dsml-tool-repair.mjs) **inside the profile directory** (so HMR file comparison can cover it), e.g. `~/.dsh/profiles/desktop/plugins/`:
   ```bash
   mkdir -p ~/.dsh/profiles/desktop/plugins
   curl -Lo ~/.dsh/profiles/desktop/plugins/dsml-tool-repair.mjs \
     https://raw.githubusercontent.com/IRoye/dsh-dsml-tool-repair/main/dsml-tool-repair.mjs
   ```
2. Append an insert entry to `~/.dsh/profiles/desktop/cordis.patch.yml`:
   ```yaml
   - insert:
       - id: dsml-tool-repair
         name: /Users/<you>/.dsh/profiles/desktop/plugins/dsml-tool-repair.mjs
   ```
   (`name` must be the absolute path on your machine.)
3. Restart DeepSeek Harness.

> In testing, the desktop profile's HMR did not hot-recompose on patch-file changes, so a restart is required after edits.

## Verify

- Mount check: the plugin directory gets a `dsml-tool-repair.state.json`; `stage: "applied"` means the hook is registered.
- Repair log: every repair appends one JSONL line to `dsml-repair.log` (time / provider / model / call count / tool names).

## Known limits

- It only handles this one shape ("tool call written as DSML text"). If DeepSeek changes the markup format, parsing fails into the retry fallback (no silent early completion), but the regex needs updating to restore no-cost repair.
- The real DSML tags carry a space after the marker (`<｜DSML｜ invoke …>`, `</｜DSML｜ calls>`, U+FF5C); the regexes tolerate it via `\s*`.
- Offline replay (chunk streams reconstructed from DSH session logs): all 15 recorded failures were repaired (23 tool calls); normal streams pass through unchanged.

## License

[MIT](LICENSE)
