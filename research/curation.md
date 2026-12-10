# 策展清单信源实测（2026-12-01）

配置：`app/sources.d/curation.json`（role=media / region=global / tier=3 / intervalMin=1440），三条均通过
`node src/cli.ts probe --file=sources.d/curation.json --only=<id>`。

## 1. IGF 入围与获奖名单
- URL: https://igf.com/finalists-and-winners/ （`/finalists` 已 404，会落到 404 壳页）
- 实测 **40 条**（49 张提名卡按 /entry 链接去重）｜摘要 38｜时间 0
- 更新：一年 1 次。1 月公布入围，3 月 GDC 颁奖后补获奖标记，日更足够
- 值得信：GDC 主办、独立游戏界规格最高的竞赛，国际评委按奖项逐项评审；入围本身即完成度/原创性的门槛
- 时间 0：名单页没有逐条发布日期，这是名单不是新闻；摘要为括号里的「开发/发行商」，2 条没写括号所以为空

## 2. Day of the Devs 参展作品库
- URL: https://www.dayofthedevs.org/data/games.json （官方数据接口，页面同源）
- 实测 **751 条**｜摘要 712｜时间 0
- 更新：随新一届 showcase，一年 2–3 次（SGF 夏季场 + TGA 前 12 月场）
- 值得信：Double Fine + iam8bit 主办，作品由团队邀约/筛选，入选即获官方展示位；长期是「值得关注独立游戏」的行业参照
- 注意：**历史累积**（2013 至今全量），不是当期名单。当期阵容由 showcase 页 JS 从同一 JSON 过滤，服务端无单独接口（`/data/showcases.json`、`/data/showcases/<slug>.json` 实测 404）；showcases 字段写进 summary，可按批次筛
- 时间 0：JSON 条目没有发布时间字段

## 3. Wholesome Games Presents 名单
- URL: https://wholesomegames.com/
- 实测 **8 条**｜摘要 8｜时间 0
- 更新：随签约与发售，约一年数次
- 值得信：Wholesome Games Presents 是策展型发行厂牌，只签 hope/joy/introspection 调性的小团队作品，名单即其已签约项目
- 注意：是**发行/签约名单**，不是 Wholesome Direct 参展阵容——Direct 阵容只出现在视频与新闻稿，站内没有清单页；8 条为首页当前全部游戏，已接近 ≥5 条下限
- 时间 0：作品目录没有发布时间

## 做不了的源
- Steam 新品节/特卖：`/sale/nextfest` 当前是 "Coming Soon" 占位页（0 个 data-ds-appid）；且特卖卡片是纯图片 capsule，HTML 里没有游戏名文本，`data-ds-appid` 只能拿到 appid，适配器产不出标题。
- The Game Awards 提名：Cloudflare 403（"Just a moment..."），需浏览器执行 JS。
- BAFTA 游戏奖：`bafta.org/games/awards/` 返回 403，同上。
- indiegameawards.com / themix.gg：域名无法解析（NXDOMAIN），没有可抓站点。

## 时间/摘要为 0 的说明
策展名单本质是「名单型」页面，没有逐条时间戳；按项目约定不拿抓取时间冒充发布时间，因此 `时间 0`。三条源的 note 均已写明更新频率与「当期/历史」属性。
