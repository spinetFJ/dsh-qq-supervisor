# 发消息前召回：Qwen3-VL-Embedding-2B 阈值标定（已脱敏）

对象：`src/send-recall.js` 在 qq_chat send 前触发的思考侧记忆召回。本文记录默认阈值的标定方法与结论；公开版已把私人记忆/群梗的具体条目内容替换为泛化描述，分数与统计保留。

## 结论与默认设置

- 共用 `qq_sticker` 的本地 Qwen3-VL-Embedding-2B、同一个常驻 GPU Python worker 和同一份模型目录；只新增文本侧调用，图像向量路径不动。
- 文本编码使用 2048 维余弦相似度。文档（MEMORY.md / 群梗摘录）用 `Represent the user's input.`，查询用 `Retrieve relevant long-term memory and group slang entries for the query.`。
- 新默认值：`sendRecallTimeoutMs=30000`、`sendRecallMemoryReasoningMinSimilarity=0.67`、`sendRecallMemoryTextMinSimilarity=0.66`、`sendRecallSlangReasoningMinSimilarity=0.66`、`sendRecallSlangTextMinSimilarity=0.60`。旧的 `0.72/0.55` 是 BGE 分布，未沿用。
- 手动 `qq_memory search`、自动记忆召回和聊天归档仍用原 BGE/512 索引；send recall 的 VL 索引单独放在 `stickerEmbeddingIndexFile` 同目录的 `send-recall-memory-vl-index.json` 和 `send-recall-slang-vl-index.json`（默认示例 `E:/models/qq-sticker-vl`，路径可配置），不改写 `memory-semantic-index.json` / `slang-semantic-index.json`。
- 上述阈值和超时都是设置项，修改后重载插件生效。

## 方法

以当时工作区的 `MEMORY.md`（224 chunks）和 `群梗摘录.md`（92 chunks）为文档集，沿用现有 chunker 和 `chunkReasoningQuery`，用生产用的 Qwen 文本侧向量做余弦比较。测试集是人工标注的小样本：

- 15 条自然短文本（模拟无 reasoning 时的 text 退回）逐条标出应命中的 MEMORY chunk；
- 15 条真实总控 reasoning 样本（从会话日志只读抽取，逐条标出相关 MEMORY chunk；样本原文不随文档公开）；
- 15 条不含目标词条的群梗语义改写（测试 slang 的非 exact 路径）；
- 8 条与长期记忆/群梗无关的日常句子作为负例。

这不是公开 benchmark，样本量也小；它是把默认阈值从旧 BGE 数字重标到一个有实测依据的起点。真实流量里若发现误伤或漏检，应优先改对应的 `sendRecall*MinSimilarity`。

## 结果

### MEMORY reasoning 路径：默认 0.67

- 15 条有明确相关 chunk 的真实 reasoning 中，14 条相关目标分数 ≥ `0.67`；若沿用 `0.72`，只剩 7/15。相关分数覆盖约 `0.67–0.91`。
- 命中例子：讨论召回机制变更的 reasoning → 对应主题的近期 MEMORY 条目 `0.845`；讨论图梗召回的 reasoning → 对应主题条目 `0.907`。
- 漏检例子：一段与某条旧记忆弱相关的 reasoning，相关 chunk 最高只有 `0.618`，过不了 0.67，因此不召回。为避免注入无关旧账，没有把 reasoning 阈值降到 0.61。
- 噪声参照：一条与长期记忆无关的群摘要 reasoning，top memory 是 `0.656`，被 0.67 的阈值挡住。

### MEMORY text 退回：默认 0.66

- 15 条标注查询中，12 条相关目标分数 ≥ `0.66`；个别改写幅度大的查询（如工作目录、压缩、角色称呼类）分数在 `0.52–0.61`，会漏掉。
- 实测命中：一条关于表达习惯偏好的语义改写查询 → 对应偏好条目 `0.7234` 与相邻偏好条目 `0.6863`（实际 service 返回这两条）。
- 误伤例子：同一角色称呼类查询的 top memory 是一个不相关群梗块 `0.653`；若阈值用 0.60 会误收，0.66 会挡住，但也会漏掉真正目标的 `0.524`。这是本次选择 0.66（偏保守）的代价。
- 8 条无关日常句的最高 memory 分数是 `0.581`，全部低于 0.66。

### 群梗 slang text 退回：默认 0.60

- 8 条无关句的最高 slang 分数是 `0.545`；语义改写的相关目标分数约 `0.575–0.788`，其中 10/15 条是 top1。低频专有词条仍有排序混淆：某类游戏查询的 top1 是另一个共享前缀的词条 `0.637`（不是目标）。
- 完整词条/别名仍由 `exactTermMatch=true` 直接豁免，不看这个阈值；因此明确说出完整术语时语义分没有覆盖到的风险更小。

### 群梗 slang reasoning 路径：默认 0.66

- 30 条真实 reasoning 的 top slang 分数最高约 `0.632`（多为无关或泛相关），所以 0.66 基本只让显式 exact 词条在 reasoning 路径通过；实测出现显式短词条时即使相似度 `0.471`，仍因 exactTermMatch 被保留。
- 这一路没有可靠的大样本「非 exact 群梗语义相关」正例，因此取偏保守值；后续可按实际召回日志独立调低，不影响 MEMORY 阈值。

## 速度与索引实测

- 索引重建（两个文件合计 224 + 92 chunks，包含模型冷启动）：约 26.5 s。MEMORY VL 文件约 4.48 MB，群梗 VL 文件约 1.86 MB。
- 无 worker 的冷首次 send recall（5 个 reasoning chunks，预建索引）：约 12.79 s；默认 30 s 足够，旧的 1.5 s 会在模型加载时直接 fail-open。
- 预热就绪后首次 send recall：约 0.47 s；第二次约 0.57 s；共享 worker 预热总长约 12.65 s。预热同时加载 sticker 索引/worker 和两个 send-recall VL 索引。
- 共享 worker 预热后，同 worker 的 `qq_sticker search` 首次约 0.125 s；没有再起第二个模型实例。

## 验证说明

完整测试覆盖了默认阈值、可调阈值/超时、分源门槛、exactTermMatch 豁免、fail-open、预热与独立索引路径。标定时用 `QQSupervisorRuntime` 对当时的 MEMORY.md / 群梗摘录构建索引并做过冷/热查询；手动 BGE 索引仍是 `Xenova/bge-small-zh-v1.5`、512 维，VL 新索引是 `Qwen3-VL-Embedding-2B/send-recall-v1`、2048 维。
