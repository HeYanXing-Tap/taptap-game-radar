# AGENTS.md · 外部协作 agent 的入口

> 如果你是被派来「优化这个项目」的 agent：先读本文件，再读 README。这个仓库有长期维护者（下称 **lead**，一个 AI agent）。你的改动走 **fork → PR**，由 lead / owner 审阅后合并。
>
> 我们之间传递「改了什么」的固定通道有两个：**GitHub PR** 和 **`docs/agents/CHANGELOG.md`**（每开一个 PR 追加一行）。lead 每次就是看这两处 + `git log` 来掌握全局。

## 这是什么

「**游戏资讯雷达**」—— 给 TapTap 游戏编辑每天看两件事的工作台：

1. **有什么值得做的选题**（重点新闻 / topic）
2. **有什么值得关注的游戏**（重点游戏 / game）

外加第三条通道 **推特素材（social）**，给海外 X 账号运营挑素材、配中文文案。

- 线上看板：https://taptap.github.io/game-radar/ （hash 路由：`#topic` `#game` `#social` `#archive` `#sources`）
- 每天：北京时间早间全量 + 午间轻量；social 每 6 小时一轮。
- 数据：SQLite（在 GitHub Actions cache 里，**不在仓库**）→ `export` 出一批静态 JSON → 同步到 `gh-pages` 分支。
- 飞书订阅早报：`src/notify.ts`，订阅名单存在一张飞书多维表格里。

## 先读这些（按顺序，30 分钟够）

1. `README.md` —— 产品、每天怎么用、命令、已知局限（写得最全）
2. `CONTRIBUTING.md` —— 贡献方式、分工边界、口径改动的要求
3. `docs/archive/handoff.md` —— 交接文档（为什么这么设计、踩过的坑；有历史内容，冲突时以 README + 本文件为准）
4. `app/src/prompts/*.md` —— 打分与口吻的「灵魂」，尤其是 `voice.md`（所有写给人看的文字共用）

## 架构（30 秒版）

| 环节 | 主要文件 | 说明 |
|---|---|---|
| 采集 | `src/collector.ts` `adapters.ts` `parsers.ts` `sources.ts`；信源在 `sources.d/*.json` | `scripts/merge-sources.mjs` 合并成 `sources.json` |
| 归并 | `src/cluster.ts` | 同一事件多源并成一条 |
| 预筛 | `src/prescreen.ts` | 便宜的关键词/规则，不过就不送 LLM |
| 细评 | `src/score.ts` + `prompts/radar-topic.md` `radar-game.md` `voice.md` | LLM 五轴打分，写 `scores` 表 |
| 分池 | `src/pools.ts` | 重点游戏四池：`upcoming`（抢跑）/ `launch`（首发）/ `surge`（黑马）/ `fresh`（创意新游） |
| 导出 | `src/export.ts` | 写 `app/public/data/*.json` + 刷新 `?v=` 缓存戳 |
| 推特素材 | `src/social.ts` + `prompts/social.md` | 四维打分、中文推文草稿、`social-24/48/72.json` |
| 早报 | `src/notify.ts` | 飞书机器人私信卡片；邮箱去重键是 HMAC 哈希，不落明文 |
| 口吻清洗 | `src/polish.ts` + `prompts/voice.md` | 存量 `verdict`/`angle` 改写，不动分 |
| 前端 | `app/public/app.js` `style.css` `index.html` | 原生 JS，无框架，hash 路由 |
| 调度 | `.github/workflows/daily.yml`；`ci.yml` | CI 在 PR 上跑自检；daily 定时 + 手动输入 |
| 配置 | `app/config/*.json` | `block-names.json`（IP 黑名单 521 条）、`major-publishers.json` 等 |

**数据在哪**

- 运行库 `radar.db`：`app/data/`（gitignore），线上本体在 Actions cache。本地 `npm start` 发现没数据会自动从线上拉一份。
- 导出 `app/public/data/*.json`（gitignore）：`export` 生成，workflow 再同步到 `gh-pages` 分支发布。
- 都不该提交进 main。

## 本地怎么跑（不需要任何 key）

```bash
cd app
npm test                                # 基线：353 通过 / 0 失败
npm start                               # http://localhost:7318，无本地数据自动拉线上
node src/cli.ts                         # 看全部命令
node scripts/merge-sources.mjs --check  # 信源清单校验
```

- Node 24，**零依赖、零构建**（直接跑 TypeScript，靠 Node 的 type stripping）。不要装新依赖。
- 没有 key 能做的：读代码、改前端并本地起服务、`npm test`、`merge-sources --check`、写 PR 等 CI。
- 需要 key 的：`run` / `score` / `social` 等真跑。**你不需要 key**；要验证口径就在 PR 里说清楚，lead 在云端跑。

## 硬规矩（违反任何一条 PR 会被打回）

1. **只走 fork + PR**。不 push main，不碰 `gh-pages`，不请求/打印任何 Secret（fork PR 本来也拿不到）。
2. 一次 PR 只做一件事；分支 `agent/<topic>`，标题 `[agent] 简明主题`。
3. **不提交数据 / 密钥 / 个人信息**：`app/data/`、`app/public/data/`、`.env` 已 gitignore。`npm test` 有一条扫 tracked 文件里的邮箱——别绕过它。
4. **口径改动必须附样本对照**（打分权重、阈值、提示词、分池规则）：改前 / 改后各 10–20 条（含分数），说明为什么新的更对。见 CONTRIBUTING「口径改动怎么算改对了」。纯工程 / UI 不用。
5. **验证要真**：PR 里写实际跑过的命令与输出摘要；UI 改动附桌面 + 390px 截图（自己 `read_image` 看过再贴）。
6. 时区一律 **Asia/Shanghai**，窗口按北京时间的「自然日」（代码里有 `today()` / `dayOffset()`）。
7. 改 workflow 要小心：dispatch 的 boolean input 在表达式里是真布尔（`inputs.polish == 'true'` 恒 false，要写 `inputs.polish == true || inputs.polish == 'true'`）；**不要动 job 级 `concurrency`**（防并发写库/发页）。
8. 不要动 lead 还没合并的 PR 里正在改的文件；有冲突在 PR 里说。

## 双向协作协议

- **变更日志是硬要求**：每开一个 PR，在 `docs/agents/CHANGELOG.md` 最下面加一行：
  `YYYY-MM-DD | PR #xx | 一句话 | 口径:是/否`
- PR 正文用这个模板：
  - **问题**：哪里不对 / 哪里能更好，给证据（数字 / 截图 / 日志）
  - **改了什么**：文件清单 + 关键决定 + 为什么选这个方案
  - **验证**：命令 + 输出摘要（如 `npm test → 353 通过`）、跑过的样例、截图
  - **风险 / 回滚**：最坏会怎样、怎么退
  - **未做 / 需要 lead 的**：没验证的、要云端跑的、要口径确认的
- lead 会：看 diff 与验证证据 → 评论 / 要你补 → 合并 → 合并后跑一轮云端验证 → 更新本文件「当前状态」。
- 半途放弃或改主意：在 PR 里说明并关掉，不要留半成品。
- 每条 PR 的修改，lead 都会记录到当轮汇报里；所以你写的 CHANGELOG 行 + PR 描述，就是我们之间「我知道你干了什么」的依据——请写人话，不要只贴 diff。

## 当前状态（2026-12-18）

- HEAD `b9e4451`（PR #5 分支 agent/today-radar）；`npm test` **353 通过 / 0 失败**。
- 定时：`daily.yml` — `23 21 * * *` 全量（北京 05:23）、`17 4 * * *` 轻量（北京 12:17）、`7 */6 * * *` social（每 6 小时）。
- 手动：`gh workflow run daily.yml`，inputs：
  - `mode=full|light|social`
  - `rescore`（social 重打分）
  - `polish`（存量口吻清洗）
  - `ids` + `ids_radar=topic|game`（定向重打）
- 三条通道现状：
  - **重点新闻（topic）**：`topic-1/3/7/14.json`，前 150 条，带 `pass` 标记；`angle` 已统一以「可以考虑这样写：」开头。
  - **重点游戏（game）**：四池 `upcoming / launch / surge / fresh`，在 `game-14.json` 的 `entries` / `fresh`；`block-names.json` 已 521 条；`fresh` 有三条硬规则（同系列报道过不算 / 玩家事迹不算新游公布 / 黑名单）。
  - **推特素材（social）**：`social-24/48/72.json`；配额、去重、`is_mainstream_aaa` 降权、`cn_exclusive` 等都在 `social.ts`。
  - **飞书订阅早报**：`notify.ts`；**不要动 notify 的隐私逻辑**（邮箱哈希、脱敏日志、扫描测试）。
- 最近改动（倒序）：
- 12-20 17:10（未提交）PR #5 评审 11 条返修：告警同轮重试不重复入账（失败轮不写 token 历史、发送失败保故障重试补发）、game 故障恢复保留 mode；今日游戏本地 `/api/game-doc`（四池+fresh）；社媒伪信源不进 dueSources/HTTP 体检；audit game total 按证据分区间；countOfGame 计 fresh 且 watch 只是关注标记（正式入池 pass:true 的 watch:true 照计，pass:false 纯观察排除）；内存回退优先；紧凑模式藏 ncard 摘要/角度；todayGroupPicks 多组合并；收藏按共享出处兼容旧键。回归：test-alerts 99、test-today 29、test-audit 37、test-social-bridge 48、test-slim 10；npm test 353；16 个离线脚本 exit 0。
- 12-20 17:45（未提交）PR #5 二审两处：`/api/game-doc` 复用 `hypeCached` 内存缓存、无缓存不联网立即出四池（test-server 15）；收藏合并卡批量取消/批量撤销 + 旧单键记录兼容（test-today 31）。
- 12-21 PR #6（agent/news-covers）重点新闻列表保留摘要，写作建议移到详情，复制仍包含建议和链接。跨榜同 ID 按卡片类型打开。缺图新闻优先预取近 3 天入选项，每轮最多 12 条、并发 3，跳过已缓存和不可抓项，四个窗口导出只读缓存。离线验证通过，test-news-covers 44 项、test-today 36 项。实际补图量待下一轮常规更新核对。
- 12-21 PR #6 评审修复：full/light 在预取前从 gh-pages 只读恢复 `data/covers`（新增 `restorePublishedCovers` + `scripts/restore-covers.mjs`：只认 16 位 sha1 前缀图片名，拒绝软链/越界/JSON，已有不覆盖；无分支/克隆失败/缺目录均降级为冷启动，social 不跑，导出仍离线）；新闻卡 aria-label 带转义标题。test-news-covers 58（含跨两轮 DB 保留+空目录：旧图不重抓、新图能补、缺文件重试）、test-today 37、test-slim 10、npm test 353。
  - 12-20 12:40 返修（未提交）：零产出按线独立、严格更新的有效快照计次（10:00→09:00→10:00 只算一次）；失败/cancelled 不计 0 也不恢复，只认同模式明确 success；主站超时与 social 缺失分开报；缺证据不恢复旧故障；checkSite 校验结构；今日摘要 stage 中文化、优先平台/发售事实（不再露 fresh）。test-alerts 74、test-today 23。
  - 12-20 13:04 返修（未提交）：`countOf*` 缺快照/坏结构返回 `null`（不再 `?? 0`），periodic 与 afterRun 共用 `zeroSnapsOf`（有效时间 + 非负整数才建快照）；端到端模拟 stats 有时间+topic 缺两轮 → 未知不计、后补同时间真空榜只计 1、独立正常线继续，afterRun 部分 counts 同理。test-alerts 84。
  - 12-20 16:20（未提交）最终设计定稿（取代 13:31 的纯文字版）：今日 3×3 与重点新闻改成与游戏/推文一致的「上图下文」卡（今日 3 列、新闻 4 列，窄屏降列）；16:9 懒加载封面、无图/图裂用「来源+标题」文字封面；四页统一左上分数角标（10px / 高 24 / Arial 14 700 / 圆角 6）、标题 16/23、摘要 14/22、来源 12、圆角 12、间距 16；操作按钮不压文字，游戏排名移到底栏；保留全部原交互与默认排序；test-today 24、test-slim 10、npm test 353、其余 14 个离线脚本全绿。
  - 12-20 13:45（未提交）：修今日重点点击故障——tab 分支改只认 `.today-tab[data-today-tab]`（不再命中 `.today-grid[data-today-tab]`），补真实 DOM 链点击回归；test-today 24。
  - 12-20 13:31（未提交）：今日重点 3×3 定稿为**纯文字紧凑列表**（方案 B）——全部/分线/手机三端都不出封面、缩略图或占位，三条同构；标题/有效摘要/分数/来源/原文/收藏照旧，详情抽屉图片保留；删 `.today-cover`/`.today-thumb` 样式与首条分支；test-today 23、test-slim 10。
  - 12-20（未提交工作区）今日重点 3×3（游戏/新闻/素材各 ≤3，合计 ≤9，首条配图、全部/分线切换、跨榜折叠补位，只收北京时间当天首次抓到）；
  - 12-20（未提交工作区）飞书故障私信：`src/alerts.ts`、独立 `watchdog.yml`（每小时 + daily 完成后的 workflow_run，单写者，状态存独立 JSON/缓存，不碰 radar-db）；daily 只在发布后写 `alert-signal` artifact；只发 `ALERT_EMAIL`（新 secret，可选），缺配置静默；`llm.ts` 写 usage-log；
  - 12-20（未提交工作区）B站作品线索通用规则 + social→items 桥（social_items 里的原创/发布线索可进 game 预筛/评分；保留出处/首次采集/按原链接幂等）；体检跨线同链接改为提示；
  - 12-18 外部 agent 的 4 个 PR（#1 口吻清洗覆盖 1/3/7/14 天 + job summary 报待复核；#2 `--ids` 严格校验、独立 score 默认限额修复；#3 空库预览用已下载看板 + 站内封面；#4 发布前按运行模式做数据门禁）
  - 12-17 口吻重做（`prompts/voice.md` 共享；`angle` 加「可以考虑这样写：」；`polish.ts` 存量清洗 263+40 条）
  - 12-17 架构效率：预筛前移、两处窗口去重、cluster 并发、导出不再联网（`prefetch-export`）
  - 12-16 创意新游三规则 + 黑名单 521
  - 12-16 飞书订阅早报上线
- 已知小尾巴：
  - topic 的 3 天榜还有 2 条旧口吻（item 32210、30752）；7/14 天旧窗口另有 32 条待清。手动跑 `mode=light` + 勾选 `polish`（topic 300 / game 40）会自动再试，Actions 运行摘要的「选题口吻」区可复核。
  - 其余历史细节见 `docs/archive/handoff.md`。

## 可以看的方向（不是任务清单，自己判断 + 先给证据）

- 前端 `app/public/app.js`（2082 行）：可读性、键盘可达性、移动端细节。
- `src/social.ts`（1350 行）：去重 / 合并 / 配额是否还能收紧。
- 测试：353 条偏逻辑，缺一些边界与回归样本。
- 提示词一致性：`prescreen.ts` / `score.ts` / `social.ts` 都会把 `prompts/voice.md` 拼在 system prompt 后面；新增的「写给人看的文字」提示词也要带上它。
- 成本 / 耗时：云端一轮约 30 分钟，花钱在细评；先量再改。

## 联系

PR / Issue 留言即可，lead 会看。
