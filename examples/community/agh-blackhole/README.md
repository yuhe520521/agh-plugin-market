# 黑洞 · 压缩即归档（AGH 社区包）

给长会话做「压缩即归档」的插件：被压掉的原文**逐字**落到本地归档区，同时生成可按会话 / 日期检索的索引；需要时能把原文找回来。

解决的问题很具体：长任务里压缩上下文一定会丢东西，丢了就再也找不回。大多数方案只保证「摘要还在」，黑洞还要保证「原文也在」。

## 这个包做什么

社区包只带能带走的那部分能力——**原文一定还在**：

| 能力 | 工具 |
|---|---|
| 压进来：原文逐字落盘，返回块 id 与摘要 | `bh_compress` |
| 取得回：按块 id 取原文，可分段 | `bh_restore` |
| 找得到：块库关键词检索 | `bh_search` |
| 找历史：折叠索引卡按相关性检索 | `bh_cards_search` |
| 取回分段：按会话 + seq 区间读冷库原文 | `bh_restore_span` |
| 看现状：块仓占用、归档台账 | `bh_status` |

自动压缩那一段依赖宿主自己的压缩引擎闸口，社区包碰不到，故不在本包里假装实现。

## 安装与配置

插件配置项（都可省略，省略时依次读环境变量、再用默认值）：

| 配置 | 环境变量 | 默认 |
|---|---|---|
| `stateRoot` | `AGH_BLACKHOLE_STATE_ROOT` | `<cwd>/.agh-blackhole` |
| `archiveRoot` | `AGH_BLACKHOLE_ARCHIVE_ROOT` | `<stateRoot>/archive` |
| `blocksRoot` | `AGH_BLACKHOLE_BLOCKS_ROOT` | `<stateRoot>/blocks` |
| `coldStoreRoot` | `AGH_BLACKHOLE_COLDSTORE_ROOT` | 空（不配则 `bh_restore_span` 返回说明文字） |
| `toolPrefix` | — | `bh` |

`blocksRoot` 是原文块的家，**建议放在你不想丢的盘上**；`stateRoot` 里的索引丢了可以重建。

外部服务（冷库）没启动或没配置时，`bh_restore_span` 只返回一段说明文字，不会因此改动宿主。

## 目录结构（blocksRoot 下）

```
blocksRoot/
├── index.jsonl        机器读索引：一行一块
├── <块 id>.md         原文（逐字）
└── <块 id>.json       元数据（标题 / 摘要 / 标签 / 来源）
```

## 边界

- 只在「压缩」发生时归档，不会主动扫描历史会话。
- 写盘是同步的：宁可慢一点，也不接受「摘要写了、原文没写」。
- 块 id 由内容 sha256 前 8 位 + 日期生成，同一内容不会重复落盘。
- 中文长词检索会自动补二元组，避免整词匹配不上就搜不到。
