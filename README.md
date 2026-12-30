# opencode-hindsight

一个极简的 OpenCode v2 插件，把对话接入 Hindsight 记忆服务：每轮自动回忆相关记忆，对话结束后自动写回。

## 它做什么

装好并启用后，你不需要改写提示词，也不用手动调用任何工具，插件会在后台完成两件事：

- 每轮自动召回（recall）：发消息给模型前，用你这一轮的输入去 Hindsight 查相关记忆，把查到的条目包在 `<memory-context>` 里临时拼到本轮用户消息末尾，让模型带着上下文回答。
- 对话自动写入（retain）：一轮对话结束后，插件把新增的用户消息、助手回复（以及可选的精简工具动作记录）按增量发回 Hindsight，供之后的会话继续召回。

整个过程对你的聊天界面无感，也不往 OpenCode 的历史记录数据库里塞多余的召回文本。

## 和官方方案的差异

Hindsight 官方提供了 `@vectorize-io/hindsight-coding-agents`，它和本插件解决的问题侧重点不同：

| 对比维度 | opencode-hindsight（本插件） | @vectorize-io/hindsight-coding-agents（官方 0.10.1） |
| --- | --- | --- |
| 定位 | 极简跨会话记忆，纯被动召回与写入 | 按仓库的项目记忆体系 |
| 适配范围 | 仅 OpenCode v2 | 一份包适配二十多种 coding agent |
| 体积与依赖 | 构建后单文件约 28 KB，零运行时依赖 | npm 解包约 22 MB |
| 安装方式 | 一个软链接放进 `~/.config/opencode/plugins/`，不改宿主配置 | 通过 installer 改写各家 agent 配置 |
| 交互方式 | 纯被动，不注册工具、不带 skill、不改系统提示词 | 走 MCP / native 工具和 companion skill |
| 核心能力 | 仅做 recall（召回）和 retain（写入） | 注入 git 历史、维护 pages、首轮 reflect，提供 `hindsight_search_pages`、`hindsight_read_page`、`hindsight_reflect`、`hindsight_ingest_document`、`hindsight_capture_initiative` 等工具 |
| 分库方式 | 默认共用同一个 `bank_id`，可选 `{project}` 按目录拆分 | 按仓库分 bank |
| 配置文件 | 一份小 JSON（`~/.config/opencode/hindsight.json` 等）或 3 个环境变量 | `~/.hindsight/coding-agent.json` |

简单说：

- 如果你想要一个零依赖、不往上下文里塞一堆工具定义、装完就能用的个人跨会话记忆，选本插件。
- 如果你需要多款 agent 通用、按代码仓库维护文档页（pages）和 git 历史、让模型主动搜索和反思项目知识，选官方方案。

## 安装

环境要求：Node.js 22+、OpenCode v2、以及一个运行中的 Hindsight 服务（默认连 `http://127.0.0.1:8888`）。

1. 克隆并构建单文件产物：

```bash
git clone https://github.com/m4rsquake/opencode-hindsight.git
cd opencode-hindsight
npm install && npm run build
```

构建完成后会生成 `dist/index.js`（约 28 KB，无外部依赖）。

2. 把插件挂到 OpenCode（二选一）：

方式一：软链接到 OpenCode 插件目录（推荐，不用改 `opencode.json`）：

```bash
mkdir -p ~/.config/opencode/plugins
ln -s "$(pwd)/dist/index.js" ~/.config/opencode/plugins/opencode-hindsight.js
```

方式二：在 `opencode.json` 的插件列表中直接指向构建好的 `dist/index.js` 路径，并按需通过 OpenCode 插件选项传入配置字段。

## 最小可用配置

插件默认关闭。你只需要建一个 `~/.config/opencode/hindsight.json`，填上要用的记忆库名（`bank_id`）和允许启用的 agent 名称（`agents.include`）：

```json
{
  "bank_id": "my-memory",
  "agents": {
    "include": ["build"]
  }
}
```

如果 Hindsight 不在本机 `8888` 端口，或者开启了鉴权，再补上 `api_url` 和 `api_key` 即可。`bank_id` 支持 `{project}` 占位符（例如 `"opencode-{project}"`），会自动替换为当前项目目录名。

配置支持多层覆盖，优先级从低到高如下：

1. 内置默认值
2. 全局文件：`$XDG_CONFIG_HOME/opencode/hindsight.json`（默认 `~/.config/opencode/hindsight.json`）
3. 项目文件：`<项目目录>/.opencode/hindsight.json`
4. OpenCode 传入的插件选项
5. 环境变量：`HINDSIGHT_API_URL`、`HINDSIGHT_API_KEY`、`HINDSIGHT_BANK_ID`

## 配置参考

除 `agents.include` 外，其余项都有默认值，没特殊需求可以全部省略：

| 配置项 | 默认值 | 说明与何时需要修改 |
| --- | --- | --- |
| `api_url` | `"http://127.0.0.1:8888"` | Hindsight 服务地址；服务不在本机或端口不同时修改 |
| `api_key` | `""` | Bearer 鉴权密钥；服务端开启鉴权时填写 |
| `bank_id` | `"hermes"` | 记忆库名称；支持 `{project}` 占位符，建议改成自己的库名 |
| `agents.include` | `[]` | 允许启用的顶层 agent 白名单；留空表示完全关闭，必填 |
| `recall.budget` | `"mid"` | 召回预算，可选 `"low"`、`"mid"`、`"high"`；想省耗时改 `"low"` |
| `recall.max_tokens` | `2000` | 单次召回允许返回的最大 token 数；记忆过多占上下文时调小 |
| `recall.query_max_chars` | `800` | 发给 Hindsight 查询的用户文本截断长度；一般不用改 |
| `recall.timeout_ms` | `5000` | 召回请求超时（毫秒）；网络较慢时调大，超时会自动跳过 |
| `retain.enabled` | `true` | 是否把对话写回 Hindsight；只想读记忆不写入时设为 `false` |
| `retain.every_n_turns` | `0` | 每隔几轮写回一次；`0` 表示交给空闲超时兜底，`1` 表示每轮立刻写回 |
| `retain.idle_timeout_ms` | `3600000` | 会话空闲多久后自动写回（默认 1 小时）；设 `0` 关闭空闲定时（若同时 `every_n_turns` 为 `0` 则每轮写回） |
| `retain.actions` | `true` | 写回时是否附带精简工具动作摘要（如 `[Action] read ...`）；只想存纯对话时设为 `false` |
| `retain.observation_scopes` | `"shared"` | 写入的观察范围，可选 `"shared"`、`"combined"`、`"per_tag"`；一般保持默认 |

## 工作方式

- 召回时机：挂在 OpenCode v2 的 `context` 钩子上，每次把消息发给模型前，将 `<memory-context>` 临时追加到最后一条用户消息里，不改动 `system` 提示词（保留 prompt cache），也不会落盘到 OpenCode 会话记录。
- 同一轮只查一次：按 `(sessionID, turnKey)` 缓存当轮召回结果。模型在一轮里连续调用多次工具时，复用同一份记忆块，不会重复请求 Hindsight。
- 增量写入：监听会话结束事件（成功、失败、中断），剔除注入过的 `<memory-context>`，用内容指纹追踪已发送位置，只把新增消息发给 Hindsight。如果服务端版本 >= 0.5.0，使用 `update_mode: "append"` 追加到同一 `document_id`；旧版本自动拆批避免覆盖。
- 写回兜底：默认按 `every_n_turns` 和 `idle_timeout_ms` 批量写入；当会话触发压缩（`session.compaction.ended`）或插件退出时，会先把还没发出的对话立刻刷写出去，避免丢记忆。
- 出错不阻塞：配置文件格式错误、Hindsight 断连、请求超时或返回非 2xx 状态时，只在日志里打印 `[opencode-hindsight]` 警告，不会打断正常对话。

## 已知边界

- 只支持 OpenCode v2，不兼容其他 agent 或旧版 OpenCode 插件接口。
- 只做召回（recall）和写入（retain），不做 reflect，也不维护按仓库的 pages、git 历史等项目记忆。
- `agents.include` 默认为空，此时插件不会注册任何钩子或事件监听，必须显式写入允许的 agent 名。
- 子 agent（带 `parentID` 的会话）永远不参与召回和写入，避免中间探索过程污染记忆库。
- 召回类型固定查询 `observation`。

## 开发与测试

```bash
npm test        # 运行 Node 内置单元测试（src/**/*.test.ts）
npm run build   # 用 esbuild 打包单文件到 dist/index.js
npm run check   # 依次执行类型检查（tsc）、单元测试和构建
```
