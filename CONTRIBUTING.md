# 一起维护这个看板

这是给 TapTap 游戏编辑用的内部工具：每天抓一轮信源，产出两份队列——**值得做的选题** 和 **值得关注的游戏**。目标只有一个：让编辑每天少花一小时翻信息，多花一小时写东西。

> **外部协作 agent**：先读根目录 [`AGENTS.md`](AGENTS.md)（项目速查 + 当前状态 + 双向协作协议）。

## 它长什么样

```
app/src/            采集、打分、分池、导出（Node 24 直跑 TS，零依赖零构建）
app/sources.d/      信源定义，一个源一个 json —— 加信源只需要改这里
app/src/prompts/    模型提示词 —— 口径调优的主战场
app/public/         看板前端（原生 JS，无框架）
docs/               归档文档与截图；线上页面从 gh-pages 分支发布（由 Actions 生成，不用手改）
.github/workflows/  每天两次自动跑
```

## 三种贡献方式，按门槛从低到高

### 1. 提 Issue（不需要任何环境）

看板上看到不对劲的，直接开 Issue：

- **信源**：想加的站、抓不到的站、只剩转载的站
- **评分**：某条分明显不对，附链接和理由
- **前端**：排版、手机端、抽屉、复制这类体验问题

模板在 `.github/ISSUE_TEMPLATE/`，按提示填就行。

### 2. 改配置（会一点 git，不用懂代码）

**加信源**：在 `app/sources.d/` 里新建 `xxx.json`，然后

```bash
cd app
npm run merge          # sources.d/*.json → sources.json
npm run sources        # 看这个源现在是什么状态
npm run run -- --limit=30   # 小样本试抓
```

字段说明见 `app/docs/sources.md`。三条硬要求：**有发布日期**（否则进不了「今日」）、**列表页能给标题+链接**、**不需要登录**。反爬严格的站（小黑盒那一类）要先单独评估，别直接加。

**改提示词**：`app/src/prompts/` 下四个文件——`radar-topic.md`（选题五轴）、`radar-game.md`（作品五轴与结论口径）、`prescreen-*.md`（粗筛）。改完必须跑对照，见下面「口径改动」。

### 3. 改代码（提 PR）

```bash
cd app
npm test        # 离线自检，不联网不花钱（基线 93 通过 / 0 失败）
npm start       # 本地看页面（:7318）；本地没数据时会自动从线上拉一份最新的
```

零依赖，不用 `npm install`，也不用配 key 就能先看页面。

前端只改 `app/public/`；抓取在 `app/src/{sources,collector,adapters,parsers}.ts`；打分在 `score.ts`，分池在 `pools.ts`，聚簇在 `cluster.ts`；
名单类口径（大厂黑名单、年货正则、创意新游否决名单）在 `app/config/*.json`，改 JSON 不用碰代码。

## 分工与边界

| 谁 | 只管这些 | 说明 |
|---|---|---|
| owner（项目作者） | `score.ts`、`pools.ts`、`prompts/` | 评分口径唯一拍板人 |
| 内容同学 | `sources.d/`、`prompts/` 的文案表述 | 加源、调口径描述，不需要写代码 |
| 技术同学 | `public/`、`workflows`、抓取适配器 | 前端与通道 |

`CODEOWNERS` 已经把口径文件锁给 owner：改这些文件的 PR 必须 owner approve。

## 口径改动怎么算「改对了」

评分权重、门槛、提示词，是这个项目唯一容易吵架的地方。规矩只有一条：**改完要拿样本对照**。

```bash
cd app
node src/cli.ts score --ids=17,488,1249,12015,1597 --radar=game   # 重打指定的几条
node src/cli.ts score --ids=12015                                  # 不加参数默认选题
```

PR 里附「改了哪根轴 / 哪 10–20 条 / 新旧分数差 / 你为什么认为新的更对」。没有对照的口径 PR 不合并。

## 不要做的事

- **不要把 key 提交进仓库**：`.env` 已在 `.gitignore` 里。每人本地跑 `npm run gateway` 填自己的，云端用 GitHub Secrets。
- **不要手改 `docs/`**：站点与数据现在只发布到 `gh-pages` 分支（Actions 生成），仓库里的 `docs/` 只留截图与归档文档。
- **不要提交 `app/data/radar.db`**：状态靠 Actions 缓存传递，库进仓库会让 `.git` 每天涨 15–20MB。
- **不要把抓来的正文成段复制到 Issue 里**：贴链接和标题就够。

## 每天它在干什么

GitHub Actions 每天两轮（北京时间 05:23 全量、12:17 增量），产出由 Actions 推到 `gh-pages`，Pages 从那条分支发布——机器人不再往 `main` 提交，所以你的 PR 不会被它顶掉。手动跑：

```bash
gh workflow run daily.yml -f mode=light    # 增量，约 11 分钟
gh workflow run daily.yml -f mode=full     # 全量，约 44 分钟
```

> 注意：`gh workflow run` 用的是**远端默认分支**的代码，本地没 push 的改动不会生效。

## 出问题了先看哪里

1. 看板上数据没更新 → 先看 Actions 最近一次 run 是不是绿的
2. 某个源没产出 → `npm run sources` 看它的 `last_status`
3. 分数奇怪 → 看 `scores.axes`，再看提示词是不是刚改过
4. 手机端排版 → 用 Chrome DevTools 切 390px 宽看
