# Free Code 反代（magpie-freecode-relay）

参考 `dsh-freecode`（DSH 的 freecode 反代）重写的 **Magpie provider 插件**，替换原来不好用的 `freecode-bridge`。
图标取自 FreeCode 桌面端安装目录的 `resources/freecode.ico`（256×256）。

- GitHub：<https://github.com/qxzs2021/magpie-freecode-relay>
- npm：<https://www.npmjs.com/package/magpie-freecode-relay>

请求链路：`Magpie 网关 / AI SDK (@ai-sdk/anthropic)` → **本插件自带的本地 Anthropic shim** → `FreeCode 桌面端自带的本地 relay` → FreeCode 云端。

> 不走 MCP、不走假域名、不需要任何云端服务；插件只和本机 FreeCode 桌面端说话。

## 功能

- **本机直连**：自动读取 `~/.freecode/native/desktop/config/opencode/opencode.json` 里的 relay 地址、relayKey、账号与模型目录，端口 / 密钥变了自动跟随（按 mtime 刷新，1 秒缓存）。
- **和 FreeCode 自己的 TUI 引擎对齐请求**：只读借用 FreeCode 原生数据库里已登记的 `ses_freecode_chat_<32hex>` 会话（`x-freecode-conversation` 与 `x-freecode-engine-session` 同值，`created-at` 用原生会话创建时间），每次请求带新的 `x-freecode-account-turn`；不伪造云端不认的会话 ID 和 `x-freecode-engine-prompt`。`user-agent: opencode/latest/2.5.1/desktop`，不带 `Origin`；标题生成这类小请求走 `x-freecode-utility-model-request` 通道。长回答期间每 45s 给当前 account-turn 续期，结束（或客户端断开）时 release。
- **流式原样透传**：SSE 逐块转发，不缓存、不攒包；`/health`、`/models`、`/count_tokens` 辅助端点齐全。
- **模型**：账号目录里的 `free`（DeepSeek 4.1 Flash 12-14）与 `muse-ember`（Muse Ember 1.1）。`muse-ember` 被地区限制（403 `model_gateway_region_blocked`）时自动改用 `free` 重发并缓存 10 分钟（可在界面开关）。
- **1M 上下文**：上游 DeepSeek 4.1 Flash 的模型元数据是 1,000,000 token；FreeCode 本地只是保守地写了 200k。插件对外按 **1,000,000** 声明（`free` 与 `muse-ember`），Magpie 里看到的就是 1M。
- **自动拉起 FreeCode**：请求时若发现 relay 连不上（FreeCode 桌面端没开 / 被关掉），插件自动启动 `freecode.exe`（清掉 `ELECTRON_RUN_AS_NODE`），每 700ms 探测直到 relay 就绪（最多 45 秒）再重试同一轮请求。
- **稳定性**：瞬态错误（连接失败、5xx、429 其他错误、空响应）自动换新的 account-turn 重试；云端把会话记坏（403 `invalid_request_error`）时换用下一个官方原生会话、剥掉旧 thinking 签名重试一次；限速 429 按 `retry-after` 保活等待后重试。本地并发闸门默认 1 路串行（账号大约只允许 2 路，超了直接 429 `All runs are busy`），主对话会抢占后台小请求的槽位并给后台 503。
- **零依赖**：只用 Node 内置模块（`node:http` / `fetch` / `node-*`）。

## 安装

从 npm 安装：

```powershell
magpie plugin add magpie-freecode-relay
```

也可以在 Magpie 插件页填 npm 包名 `magpie-freecode-relay`；本地开发时可直接指向本目录（`magpie plugin add <本目录路径>`）。装好后到 FreeCode 供应商里点 **连接本机 FreeCode**。

- 不再需要旧的 `freecode-bridge`，装好后应把它移除/停用，避免同 id `freecode` 打架。
- 插件改文件后 Magpie 会自动重启插件宿主（shim 端口会变），不需要手动重启 Magpie。

## 界面开关（`auth.options`，实时生效）

| key | 默认 | 说明 |
| --- | --- | --- |
| `autoStartFreeCode` | 开 | FreeCode 没开时自动拉起并等 relay 就绪 |
| `emberAutoFallback` | 开 | `muse-ember` 地区受限时自动回退 `free` |

## 高级参数（工厂 options 或环境变量）

| 参数 | 默认 | 环境变量 | 说明 |
| --- | --- | --- | --- |
| `maxConcurrency` | `1` | `MAGPIE_FREECODE_MAX_CONCURRENCY` | 本地同时打给 relay 的最大请求数，排队执行 |
| `contextWindow` | `1000000` | `MAGPIE_FREECODE_CONTEXT_WINDOW` | 对外声明的最小上下文窗口（不会低于账号目录里的值） |

其它环境变量：`MAGPIE_FREECODE_AUTOSTART=0` 关闭自动拉起；`FREECODE_OPENCODE_CONFIG=<路径>` 指定自定义 opencode.json（此时不自动拉起，测试用）。

## 为什么需要 FreeCode 进程活着

relay 端口、relayKey、登录态，以及 `/account-turn`（每个回合的 renew/release）都在 FreeCode 桌面进程里；进程一关，这几样全没了，裸调云端也不行。所以插件不可能脱离它独立跑——现在的做法是：**没开就自动帮你开起来**。

## 目录结构

```
index.mjs            Magpie 插件入口（config / auth.options / auth.methods / auth.loader / provider.models）
lib/shim.mjs         本地 Anthropic shim：请求清洗、引擎头对齐、SSE 透传、重试、回退、并发闸门
lib/relay-config.mjs 解析 opencode.json、找 freecode.exe、模型目录、relay TCP 探测
icon.png             FreeCode 官方图标（256×256，取自 freecode.ico）
lib/icon.mjs         由 scripts/make-icon.mjs 从 icon.png 生成的 PNG data URI 模块
scripts/make-icon.mjs 读 icon.png，重写 lib/icon.mjs 与 package.json 的 magpie.icon
test/                node:test 单元/集成测试 + live.mjs（直连真机）+ magpie-gateway.mjs（经网关）+ long-context.mjs（>200k token 实测）
```

## 测试

```powershell
cd magpie-freecode-relay
node --test test/unit.test.mjs test/shim.test.mjs test/plugin.test.mjs   # 39 项，全离线
node test/magpie-gateway.mjs      # 经正在运行的 Magpie 网关发一条真实请求（注意 FreeCode 约 20s 一次的频率限制）
node test/long-context.mjs        # 约 60 万汉字的超长上下文请求，验证 >200k token 可用
```

## 已知限制

- **需要官方 FreeCode 先登录并至少聊过一句**：FreeCode 云端只认官方引擎创建并登记的会话 ID，随机新造的 ID 一律 403。本插件只读 `~/.freecode/native/data/opencode/opencode.db` 里已有的原生会话轮流借用；一份原生会话同一时间只能跑一路，所以请保持默认并发 1，并先在官方窗口建立至少一个会话（可用 `FREECODE_SESSION_DB` 指定其他数据库路径）。
- FreeCode 云端对同一账号有频率限制（短时间连发会 429，提示等 20 秒）与并发限制（约 2 路，`All runs are busy`），插件侧用并发 1 + 重试 + 明确中文报错兜着，但不绕过账号限制。
- 首字延迟主要取决于 FreeCode 云端和账号状态（实测同一句话 2～45 秒都出现过）；插件本地转发开销约 29ms，SSE 逐块直通。
- 输出上限（max_tokens）跟随 FreeCode 本地模型目录（`free` 32768；`muse-ember` 以目录里的值为准，旧目录写 16384）。
