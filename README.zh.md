# dsh-dsml-tool-repair

[English](README.md) | 中文

DeepSeek Harness 本地插件：修复 DeepSeek V4.1 Flash / V4.1 Flash Fast 把**准备执行的工具调用写进 reasoning 文本**（DeepSeek 原生 DSML 标记）而不是输出真实 tool-call 块的问题。

## 问题

通过 OpenCode Go 路由（`anthropic-messages` 协议）使用 `opencode-go/deepseek-v4.1-flash` 时，模型偶发（实测约 14% 的模型步骤）在长多轮会话中把工具调用以 DSML 标记写在思考文本里就停止：

- 响应 `stopReason = "stop"`，content 里没有任何 `tool-call` 块；
- reasoning 文本末尾是 `<｜DSML｜ calls>…</｜DSML｜ calls>`；
- Harness 把它当正常回复，回合被标记 `completed`，任务静默中断，只能人工发"继续"。

正常请求下同一模型直接调 API 能正确返回 `tool_use`（已实测），属于长上下文下的间歇性行为。`glm-5.3-flash` 等 GLM 模型未观察到该问题。

## 修复方式

插件注册 `llm/stream` waterfall 中间件包装一次模型调用：

1. 正常内容逐 chunk 流式透传（不改变实时输出体验）；
2. 仅当 reasoning 中出现 DSML 标记时，暂存标记之后的尾部；
3. 回合结束前若满足「`stop` + 无 tool-call + 尾部是完整 DSML `calls` 块」，把尾部解析成真实 `tool-call` chunks、剥掉 reasoning 里的 DSML 文本、`finish` 改为 `tool-calls`——agent loop 会照常执行工具并继续同一回合，用户无感、不额外消耗模型调用；
4. 结构像工具调用但解析失败时，finish 降级为 `EMPTY_RESPONSE` 错误，交给 Harness 内置 `llm-retry` 自动重发（默认策略含该 code）。

判定条件严格（整个尾部就是 DSML 块 + 无可见回复 + 无已发出的工具调用），正常讨论/引用 DSML 语法的回复不会被误改。

## 安装

1. 把 [`dsml-tool-repair.mjs`](dsml-tool-repair.mjs) 放进 profile 目录（放 profile 目录内才能被 HMR 文件比对覆盖，例如 `~/.dsh/profiles/desktop/plugins/`）：
   ```bash
   mkdir -p ~/.dsh/profiles/desktop/plugins
   curl -Lo ~/.dsh/profiles/desktop/plugins/dsml-tool-repair.mjs \
     https://raw.githubusercontent.com/IRoye/dsh-dsml-tool-repair/main/dsml-tool-repair.mjs
   ```
2. 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾追加一条 insert：
   ```yaml
   - insert:
       - id: dsml-tool-repair
         name: /Users/<你>/.dsh/profiles/desktop/plugins/dsml-tool-repair.mjs
   ```
   （`name` 写你机器上的绝对路径。）
3. 重启 DeepSeek Harness。

> 实测 desktop profile 的 HMR 对 patch 文件变更不触发热重组，修改后需重启生效。

## 验证

- 挂载确认：插件目录会生成 `dsml-tool-repair.state.json`，`stage: "applied"` 表示已加载并注册了 hook；
- 修复记录：每次修复在 `dsml-repair.log` 追加一行 JSONL（时间 / provider / model / 调用数 / 工具名）。

## 已知边界

- 只处理「工具调用被写成 DSML 文本」这一种形态；若 DeepSeek 未来改变标记格式，解析失败会走重试兜底（不会静默提前结束），但需要更新正则才能恢复免重试修复；
- DSML 标签实际形态带空格（`<｜DSML｜ invoke …>`、`</｜DSML｜ calls>`，U+FF5C），正则已按 `\s*` 容忍；
- 离线回放验证基于 DSH session 日志重构的 chunk 流：15 例真实失败样本全部修复（23 个 tool call），正常流不变。

## License

[MIT](LICENSE)
