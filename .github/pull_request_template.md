## 改了什么

<!-- 一句话。涉及抓取/打分/分池的，写清影响面。 -->

## 影响面

- [ ] 只改前端（`app/public/`）
- [ ] 只改信源配置（`app/sources.d/`）
- [ ] 只改提示词（`app/src/prompts/`）
- [ ] 改了打分 / 分池 / 聚簇（`score.ts` `pools.ts` `cluster.ts`）——需要 owner 批准
- [ ] 改了 workflow / 部署

## 验证

- [ ] `cd app && node scripts/selftest.mjs` 全绿（当前基线 93 通过 / 0 失败）
- [ ] 本地 `npm run dev` 看过页面（前端改动）
- [ ] 抓取改动跑过 `npm run run -- --limit=30`，日志里目标源有产出

## 备注

<!-- 口径改动请附：改了哪根轴、拿哪 10–20 条做对照、新旧分数差异 -->
