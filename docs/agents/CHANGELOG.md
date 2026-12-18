# 外部协作变更日志

> 协议见仓库根目录 `AGENTS.md`。**每开一个 PR，在最下面追加一行**，lead 就靠这份清单核对「最近改了什么」。
> 格式：`YYYY-MM-DD | PR #xx | 一句话说清改了什么 | 口径:是/否`（PR 还没编号时先写 `待定`，开完补上）

| 日期 | PR | 改了什么 | 口径 |
|---|---|---|---|
| 2026-12-18 | — | 建立外部协作入口 `AGENTS.md` + 本变更日志（无业务改动） | 否 |
| 2026-12-18 | [PR #1](https://github.com/taptap/game-radar/pull/1) | 选题清洗与看板共用四个窗口，按稿件去重、过线优先，运行摘要自动列出仍需复核的数量和 ID | 否 |
| 2026-12-18 | [PR #2](https://github.com/taptap/game-radar/pull/2) | 修复独立 score 命令没有传 limit 时的启动错误，并阻止无效的定向 ID 触发常规队列 | 否 |
| 2026-12-18 | [PR #3](https://github.com/taptap/game-radar/pull/3) | 首次 npm start 在空库时展示已下载的看板并补齐游戏榜站内封面，有本地条目时继续用实时 API | 否 |
| 2026-12-18 | [PR #4](https://github.com/taptap/game-radar/pull/4) | 先按运行模式检查本轮产物，再验整站，避免旧文件掩盖缺榜，并检查样式、统计、信源和窗口标记 | 否 |
