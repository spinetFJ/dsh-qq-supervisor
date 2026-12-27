# Q-dsh 开发规范

本插件是长程维护项目。本规范的目的：**任何一个子系统坏掉/升级，不拖垮整体；任何人（包括后来的代理）接手时，知道东西在哪、规矩是什么。**

## 1. 分层架构（新代码必须对号入座）

```
index.js                  Host 入口：apply/effect/cleanup，声明硬注入 inject
src/runtime.js            核心：装配、生命周期(start/stop)、pump/digest 调度、
                          OneBot 事件分发、persona。只做编排，不做具体业务。
src/*-service.js          业务服务：群管/工作区/附件/回应/召回/发送等。
                          每个服务独占自己的资源与状态，失败自我降级。
src/tools/*.js            工具面：参数校验 + 调 runtime 公开方法 + 回执。
                          不写业务逻辑，不直接摸 DSH 服务。
src/lib/、src/onebot/ 等  纯逻辑/协议层：无宿主依赖，可单测。
src/dsh/                  DSH 适配层：宿主 API 的唯一接触点（见 §2）。
src/prompts/*.md|json     冻结提示词/工具原文的数据文件；同名 .js 只是加载器。
client.js                 Web GUI 客户端插件（设置面板等），与宿主侧分离。
test/helpers/harness.js   共享测试脚手架（fakeDomain/makeFakeCtx/makeFakeAgent…）。
```

## 2. DSH 宿主 API 纪律（版本适配的生死线）

- **所有可选服务探测**走 `src/dsh/services.js`：
  - `optionalService(ctx, name)`：try/catch、无回退（工具层用）。
  - `lookupService(ctx, name)`：get 结果 ?? 属性回退、无 try/catch（runtime 用）。
  - 两种语义不可混用；新代码禁止裸写 `ctx.get?.('…')`。
- **所有宿主事件订阅**走 `src/dsh/events.js` 的 `subscribe(ctx, DSH_EVENTS.xxx, …)`；新事件名先加进 DSH_EVENTS 冻结表。
- **workspace 读取**走 `src/dsh/workspace.js`；目录读取只用 `workspaceMainDirectory()`（0.4 移除 `Workspace.path` 时只改这里）。
- **sessionController.fork** 走 `src/dsh/sessions.js` 的 `forkSession()`（0.4 移除 `origin` 时只改这里）。
- 硬注入（`storageDomain/sessionController/agents/tools/systemPrompt`）在 index.js `inject` 声明，允许直连；**增删硬注入必须同步评审**。
- 升级 DSH 前：先读目标版本升级指南，把差异落进 src/dsh/，在目标版本验证后才改 `engines.dsh`。已知 0.4 适配点清单见 §7。

## 3. 服务解耦规则（小米式：坏一个不塌全屋）

- 服务构造接收 `runtime`（或显式依赖对象 `{ client, historyStore, config, log }`），**不 import 其他服务**。
- 跨服务调用一律经 runtime 的公开委托方法；禁止摸别的服务的内部字段。
- runtime 保留与被提取方法同名的公开委托方法 → 工具层与测试零改动。
- **失败隔离**：服务内部错误只降级自己（记日志、返回错误回执），绝不向发送主链路抛未捕获异常；后台任务（预热/索引/回填）必须 catch 到底。
- **资源自治**：谁 spawn 谁负责杀。子进程清理必须杀整棵进程树并 await 退出（Windows `taskkill /T /F`），见 sticker-semantic.js `stop()` 的注释——这是显存撞车崩宿主事故的教训。
- stop() 清理逐服务 try/catch，一个失败不阻塞其余；定时器/订阅 off 全部解绑。
- 共享状态（ingestChain、stickerComboQueue 等 Promise 链）归属明确，随所属服务迁移，不留无主字段。

## 4. 测试纪律

- 全量必须串行：`node --test --test-concurrency=1`（npm test 已配置）。**禁止并行全量**——多 worker 曾撑爆显存崩宿主。
- **内存闸门（2026-12-27 21:36 崩溃教训）**：本机 16GB 物理内存、~26GB 提交上限。跑测试前必查空闲虚拟内存（`Get-CimInstance Win32_OperatingSystem` 的 FreeVirtualMemory）：**定向测试 ≥3GB，全量 ≥6GB**；不足就等空闲再跑，严禁与大型游戏/应用叠加硬跑。当日全量测试 + Cookie Clicker + 宿主 + 模型 worker 耗尽提交内存，Resource-Exhaustion-Detector 事件 2004，宿主退出码 4294930435——此前同码崩溃（双 worker 并存）本质也是提交内存耗尽。
- 测试环境（NODE_TEST_CONTEXT）下 StickerEmbeddingWorker 拒绝真实 spawn；需要真实 spawn/kill 路径的测试用 Node 可执行文件当替身并显式 `QQ_TEST_ALLOW_GPU=1`。
- 新测试用 `test/helpers/harness.js`，不再手写 ctx/domain stub；不改既有断言来"让测试过"。
- **客户端测试不渲染**：test/client.test.js 的 fakeReact.createElement 返回 null，只验证注册/字典/纯函数，**抓不到渲染期错误**（曾发生 tabs 切换引用未定义变量导致整页白屏）。client.js 的 UI 改动必须在浏览器刷新后逐标签点验，或补真实渲染冒烟测试。
- 每个改动提交前：定向测试全过；阶段性合并后跑一次全量（跑前查显存余量与宿主 PID，跑后复核）。
- test-state-isolation.test.js 会内嵌重跑全量验证不污染默认 DSH 状态，勿删勿并行化。

## 5. 内容与人格

- 冻结提示词/工具原文在 `src/prompts/`，JS 只留加载器；改数据文件即改内容，**内容变更需主人/铃确认**（人格文案归铃所有）。
- 工具描述三处同步：tools/*.js 定义、tools/concise-descriptions.js（简洁面）、toolkit-content.js（原文挂载）。

## 6. 变更与重载纪律

- **下载须主人批准（2026-12-28 主人立规）**：不许擅自下载任何东西到磁盘，尤其是 DSH 安装包/更新包；要下先问主人。在线读取文档/源码（web_fetch）属正常侦察，不在此限。DSH 桌面应用本体由主人自己更新，代理只做插件侧适配。Downloads 里 hash 不符的 0.4 安装包（deepseek-harness-0.4.0-rc.1-win-x64.exe）未经主人发话不得动用或删除。
- git：一个阶段/提取步骤一个 commit；message 用 `phase N: …` / `extract: …`；LF 行尾；不提交 owner-qq.txt（已 gitignore）。
- 重载只用受控法：先杀 worker 进程树释放显存 → `plugin_manager set_plugin` 重载 → 复核宿主 PID 不变、显存回落、铃收发正常。**禁止冒进重载。**
- 多代理并行开发：写域不相交才可并行；runtime.js 单写者；合并由 lead 审 diff + 跑全量。

## 7. 已知债务 / Backlog

- [x] runtime.js 拆分（阶段 2 完成：8 步提取出 11 个服务到 src/services/，runtime.js 6863→2651 行，只剩编排/生命周期/入站分发/回合记账/persona/历史查询面；每步定向+金丝雀测试背书）。
- [ ] DSH 0.4 升级适配：engines 范围、workspaceMainDirectory 多环境、forkSession origin、compaction minSummaryTokens 预算复查（升级决策后才做）。
- [ ] 设置前端改造（client.js 设置面板）：可设置项少、操作不便；待排期。
- [ ] agents.createFromData 的 `mode:"create"` 在 0.4 被忽略（低风险清理）。
- [ ] schedule_create target 文案按 0.4 的 workspaceId 语义同步。

## 8. 新功能落位速查

| 要加什么 | 放哪 |
|---|---|
| 纯函数/格式化/解析 | src/lib/ 或对应纯逻辑模块 |
| OneBot 协议/事件规范化 | src/onebot/ |
| 新 DSH 服务/事件依赖 | 先加 src/dsh/，再在用方引 |
| 新业务子系统 | src/xxx-service.js + runtime 委托 |
| 新工具 | src/tools/xxx.js + tools/index.js 注册 + 预设 allow 列表（cordis.patch.yml）+ 描述三处同步 |
| 新配置项 | src/config.js schema + client.js 设置面板 + README |
| 新测试 | test/xxx.test.js，用 harness |
