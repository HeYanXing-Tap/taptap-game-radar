#!/usr/bin/env node
/**
 * 离线用量统计测试：只连本机 127.0.0.1 mock，不联网、不调真实模型、不读密钥。
 * 用法：node --disable-warning=ExperimentalWarning scripts/test-usage.mjs
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const API_KEY = 'offline-test-key-do-not-leak';

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name} ${detail}`);
  }
}

const queue = [];
const requests = [];
function enqueue(status, body, headers = {}) {
  queue.push({ status, body, headers });
}
function success(content, usage, finishReason = 'stop') {
  const body = { choices: [{ message: { content }, finish_reason: finishReason }] };
  if (usage !== undefined) body.usage = usage;
  return body;
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => {
    raw += c;
  });
  req.on('end', () => {
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization ?? '',
      body: raw,
    });
    const item = queue.shift();
    if (!item) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'no queued mock response' } }));
      return;
    }
    res.writeHead(item.status, { 'content-type': 'application/json', ...item.headers });
    res.end(JSON.stringify(item.body));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// 在 import config/llm 之前设置本地假配置；清掉 Actions 摘要环境变量，避免测试写进真实 job summary。
delete process.env.GITHUB_STEP_SUMMARY;
process.env.LLM_API_KEY = API_KEY;
process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
process.env.LLM_MODEL = 'offline-model';
process.env.LLM_MAX_CALLS_PER_RUN = '1000';
process.env.LLM_CONCURRENCY = '2';
process.env.LLM_TIMEOUT_MS = '5000';

const llm = await import('../src/llm.ts');

console.log('\n[1] 正常调用 + 服务端 prompt cache（DeepSeek / OpenAI 两种 usage 字段）');
{
  enqueue(
    200,
    success('```json\n{"ok":"RESPONSE_SECRET_A"}\n```', {
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_cache_hit_tokens: 60,
      prompt_cache_miss_tokens: 40,
    })
  );
  const a = await llm.chatJson('PROMPT_SECRET_A', {
    system: 'SYSTEM_SECRET_A',
    category: '预筛',
    temperature: 0.1,
    maxTokens: 100,
  });
  ok('chatJson 解析 JSON 不变', a?.ok === 'RESPONSE_SECRET_A');
  const sent = JSON.parse(requests.at(-1).body);
  ok(
    '请求体不变（带模型/消息/温度/json 格式，不泄漏统计分类）',
    sent.model === 'offline-model' &&
      sent.messages.length === 2 &&
      sent.temperature === 0.1 &&
      sent.max_tokens === 100 &&
      sent.response_format?.type === 'json_object' &&
      !('category' in sent)
  );
  ok('请求走本机 /v1/chat/completions 且带测试鉴权头', requests.at(-1).url === '/v1/chat/completions' && requests.at(-1).authorization === `Bearer ${API_KEY}`);

  enqueue(
    200,
    success('{"ok":"openai"}', {
      prompt_tokens: 50,
      completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 30 },
    })
  );
  const b = await llm.chatJson('PROMPT_SECRET_B', { category: '翻译', maxTokens: 50 });
  ok('第二次正常调用返回', b?.ok === 'openai');

  const snap = llm.usageSnapshot();
  const pre = snap.categories['预筛'];
  const tr = snap.categories['翻译'];
  ok(
    '正常调用实际 usage 入账',
    pre.calls === 1 && pre.promptTokens === 100 && pre.completionTokens === 20 && pre.missingUsage === 0 && pre.truncated === 0
  );
  ok('DeepSeek prompt_cache_hit_tokens 命中', pre.cachedCalls === 1 && pre.cacheHitTokens === 60);
  ok('OpenAI prompt_tokens_details.cached_tokens 命中', tr.calls === 1 && tr.promptTokens === 50 && tr.completionTokens === 5 && tr.cachedCalls === 1 && tr.cacheHitTokens === 30);
  ok('stats 兼容字段仍累计', llm.stats.calls === 2 && llm.stats.promptTokens === 150 && llm.stats.completionTokens === 25);
}

console.log('\n[2] HTTP 重试（429 → 200）：尝试/重试分别计数，最终成功不算失败');
{
  enqueue(429, { error: { message: 'rate limited' } }, { 'retry-after': '0' });
  enqueue(200, success('{"ok":"retry"}', { prompt_tokens: 80, completion_tokens: 10 }));
  const beforeRequests = requests.length;
  const c = await llm.chatJson('PROMPT_SECRET_C', { category: '聚簇判重', temperature: 0, maxTokens: 70 });
  ok('重试后返回成功', c?.ok === 'retry');
  ok('重试确实发出两次相同请求', requests.length - beforeRequests === 2 && requests.at(-1).body === requests.at(-2).body);
  const row = llm.usageSnapshot().categories['聚簇判重'];
  ok(
    '重试按尝试计数：calls=2 / retries=1 / errorAttempts=1 / failures=0',
    row.calls === 2 && row.retries === 1 && row.errorAttempts === 1 && row.failures === 0 && row.missingUsage === 0
  );
  ok('重试成功那次的 usage 入账且标在重试维度', row.promptTokens === 80 && row.completionTokens === 10 && row.retryPromptTokens === 80 && row.retryCompletionTokens === 10);
}

console.log('\n[3] usage 缺失单列（无 usage / 不完整 usage 不估算 token）');
{
  enqueue(200, success('{"ok":"no-usage"}'));
  const d1 = await llm.chatJson('PROMPT_SECRET_D1', { category: '日报导读', maxTokens: 30 });
  ok('无 usage 响应仍返回内容', d1?.ok === 'no-usage');
  enqueue(200, success('{"ok":"partial"}', { prompt_tokens: 12 }));
  const d2 = await llm.chatJson('PROMPT_SECRET_D2', { category: '口吻清洗', maxTokens: 20 });
  ok('不完整 usage 响应仍返回内容', d2?.ok === 'partial');

  const snap = llm.usageSnapshot();
  const diary = snap.categories['日报导读'];
  const voice = snap.categories['口吻清洗'];
  ok('无 usage 调用的 token 为 0，missingUsage=1', diary.calls === 1 && diary.promptTokens === 0 && diary.completionTokens === 0 && diary.missingUsage === 1);
  ok('不完整 usage 只记上报的字段并列入缺失', voice.calls === 1 && voice.promptTokens === 12 && voice.completionTokens === 0 && voice.missingUsage === 1);
  ok('缺失 usage 合计单列', snap.totals.missingUsage === 2);
}

console.log('\n[4] 截断（finish_reason=length）+ 调用方同提示补考');
{
  enqueue(200, success('{"axes":[', { prompt_tokens: 200, completion_tokens: 1600 }, 'length'));
  const e1 = await llm.chatJson('PROMPT_SECRET_E', {
    system: 'SYSTEM_SECRET_E',
    category: '细评',
    temperature: 0.2,
    maxTokens: 1600,
  });
  ok('被截断的 JSON 解析为 null', e1 === null);
  let row = llm.usageSnapshot().categories['细评'];
  ok('截断调用次数与 token 单独记录', row.truncated === 1 && row.truncatedPromptTokens === 200 && row.truncatedCompletionTokens === 1600 && row.calls === 1);

  enqueue(200, success('{"axes":[]}', { prompt_tokens: 210, completion_tokens: 30 }));
  const e2 = await llm.chatJson('PROMPT_SECRET_E', {
    system: 'SYSTEM_SECRET_E',
    category: '细评',
    temperature: 0.2,
    maxTokens: 3200,
  });
  ok('补考返回有效 JSON', Array.isArray(e2?.axes));
  row = llm.usageSnapshot().categories['细评'];
  ok(
    '同提示改 max_tokens 记为补考，不算复检/重复',
    row.calls === 2 && row.callerRetries === 1 && row.rechecks === 0 && row.duplicateRequests === 0 && row.callerRetryPromptTokens === 210 && row.callerRetryCompletionTokens === 30
  );
  ok('两次调用 token 合计完整', row.promptTokens === 410 && row.completionTokens === 1630);
}

console.log('\n[5] 复检（同提示不同 temperature）：独立分类并记录 token');
{
  enqueue(200, success('{"axes":[]}', { prompt_tokens: 300, completion_tokens: 250 }));
  await llm.chatJson('PROMPT_SECRET_F', {
    system: 'SYSTEM_SECRET_F',
    category: '细评',
    temperature: 0.2,
    maxTokens: 1600,
  });
  enqueue(200, success('{"axes":[]}', { prompt_tokens: 310, completion_tokens: 260 }));
  await llm.chatJson('PROMPT_SECRET_F', {
    system: 'SYSTEM_SECRET_F',
    category: '细评',
    temperature: 0.6,
    maxTokens: 1600,
  });
  const snap = llm.usageSnapshot();
  const recheck = snap.categories['复检'];
  ok(
    '第二次不同温度归入复检',
    recheck?.calls === 1 && recheck.promptTokens === 310 && recheck.completionTokens === 260 && recheck.rechecks === 1
  );
  ok('首评仍在细评，复检不稀释首评统计', snap.categories['细评'].calls === 3 && snap.categories['细评'].rechecks === 0);
  ok('复检合计 1 次、token 310+260', snap.totals.rechecks === 1 && snap.totals.recheckPromptTokens === 310 && snap.totals.recheckCompletionTokens === 260);
}

console.log('\n[5b] 初评 0.2 → 复检 0.6/1600 → 补考 0.6/3200：补考不得再算复检');
{
  const before = llm.usageSnapshot();
  enqueue(200, success('{"axes":[]}', { prompt_tokens: 100, completion_tokens: 50 }));
  await llm.chatJson('PROMPT_SECRET_R', { system: 'SYSTEM_SECRET_R', category: '细评', temperature: 0.2, maxTokens: 1600 });
  enqueue(200, success('{"axes":[]}', { prompt_tokens: 110, completion_tokens: 60 }));
  await llm.chatJson('PROMPT_SECRET_R', { system: 'SYSTEM_SECRET_R', category: '细评', temperature: 0.6, maxTokens: 1600 });
  enqueue(200, success('{"axes":[]}', { prompt_tokens: 120, completion_tokens: 70 }));
  await llm.chatJson('PROMPT_SECRET_R', { system: 'SYSTEM_SECRET_R', category: '细评', temperature: 0.6, maxTokens: 3200 });
  const after = llm.usageSnapshot();
  const row = after.categories['细评'];
  const beforeCatRetries = before.categories['细评']?.callerRetries ?? 0;
  ok('整条链条：复检只记 1 次', after.totals.rechecks === before.totals.rechecks + 1, JSON.stringify({ b: before.totals.rechecks, a: after.totals.rechecks }));
  ok('整条链条：补考记 1 次（0.6/3200）', after.totals.callerRetries === before.totals.callerRetries + 1, JSON.stringify({ b: before.totals.callerRetries, a: after.totals.callerRetries }));
  ok('细评类别：复检 0 次、补考 +1', row.rechecks === 0 && row.callerRetries === beforeCatRetries + 1, JSON.stringify({ row, beforeCatRetries }));
  ok('复检 token 只算 0.6/1600 那次', after.totals.recheckPromptTokens === before.totals.recheckPromptTokens + 110 && after.totals.recheckCompletionTokens === before.totals.recheckCompletionTokens + 60);
  ok('补考 token 只算 0.6/3200 那次', after.totals.callerRetryPromptTokens === before.totals.callerRetryPromptTokens + 120 && after.totals.callerRetryCompletionTokens === before.totals.callerRetryCompletionTokens + 70);
}

console.log('\n[6] 社交打分式补考（同提示改温度+预算）与完全重复请求识别');
{
  enqueue(200, success('{"bucket":"x"}', { prompt_tokens: 40, completion_tokens: 20 }));
  await llm.chatJson('PROMPT_SECRET_G', {
    system: 'SYSTEM_SECRET_G',
    category: '社交打分',
    temperature: 0.4,
    maxTokens: 1200,
  });
  enqueue(200, success('{"bucket":"x"}', { prompt_tokens: 45, completion_tokens: 25 }));
  await llm.chatJson('PROMPT_SECRET_G', {
    system: 'SYSTEM_SECRET_G',
    category: '社交打分',
    temperature: 0.3,
    maxTokens: 3000,
  });
  const social = llm.usageSnapshot().categories['社交打分'];
  ok(
    '社交打分第二次属于补考而非复检',
    social.calls === 2 && social.callerRetries === 1 && social.rechecks === 0 && social.duplicateRequests === 0 && social.callerRetryPromptTokens === 45
  );

  enqueue(200, success('{"ok":1}', { prompt_tokens: 15, completion_tokens: 5 }));
  enqueue(200, success('{"ok":2}', { prompt_tokens: 16, completion_tokens: 6 }));
  await llm.chatJson('PROMPT_SECRET_H', { category: '翻译', temperature: 0.2, maxTokens: 3000 });
  await llm.chatJson('PROMPT_SECRET_H', { category: '翻译', temperature: 0.2, maxTokens: 3000 });
  const tr = llm.usageSnapshot().categories['翻译'];
  ok(
    '同提示同参数重复发起会被标记为完全重复请求（生产调用点应为 0）',
    tr.calls === 3 && tr.duplicateRequests === 1 && tr.callerRetries === 0 && tr.promptTokens === 81 && tr.completionTokens === 16
  );
}

console.log('\n[7] 最终失败（400 不可重试）');
{
  enqueue(400, { error: { message: 'bad request' } });
  let threw = false;
  try {
    await llm.chat('PROMPT_SECRET_I', { category: '预筛', maxTokens: 10 });
  } catch {
    threw = true;
  }
  ok('400 直接抛错', threw);
  const snap = llm.usageSnapshot();
  const pre = snap.categories['预筛'];
  ok(
    '失败按最终失败/失败尝试分别记，且不计入缺失 usage',
    pre.calls === 2 && pre.failures === 1 && pre.errorAttempts === 1 && pre.missingUsage === 0 && snap.totals.errorAttempts === 2 && snap.totals.failures === 1
  );
}

console.log('\n[8] 调用栈自动归类纯函数');
{
  const stackOf = (file, fn) =>
    `Error\n    at chatJson (file:///repo/My%20Repo/app/src/llm.ts:170:10)\n    at ${fn} (file:///repo/My%20Repo/app/src/${file}:12:3)\n`;
  const cat = (file, fn) => llm.classifyCallerStack(stackOf(file, fn))?.category;
  ok('prescreen -> 预筛', cat('prescreen.ts', 'runBatch') === '预筛');
  ok('score.ts scoreItem -> 细评', cat('score.ts', 'scoreItem') === '细评');
  ok('score.ts fixVoice -> 口吻清洗', cat('score.ts', 'fixVoice') === '口吻清洗');
  ok('score.ts fixGameVoice -> 口吻清洗', cat('score.ts', 'fixGameVoice') === '口吻清洗');
  const nested = llm.classifyCallerStack(
    'Error\n    at chatJson (file:///repo/app/src/llm.ts:170:10)\n    at ask (file:///repo/app/src/score.ts:138:7)\n    at fixVoice (file:///repo/app/src/score.ts:145:15)\n    at file:///repo/app/src/polish.ts:35:20'
  );
  ok('嵌套箭头函数 ask 继续上溯到 fixVoice -> 口吻清洗', nested?.file === 'score.ts' && nested?.fn === 'fixVoice' && nested?.category === '口吻清洗');
  ok('cluster processOne -> 聚簇判重', cat('cluster.ts', 'processOne') === '聚簇判重');
  ok('cluster mergeCrossLanguage -> 跨语言判重', cat('cluster.ts', 'mergeCrossLanguage') === '跨语言判重');
  ok('cluster mergeTopTopicEvents -> 前排归并', cat('cluster.ts', 'mergeTopTopicEvents') === '前排归并');
  ok('social scoreOne -> 社交打分', cat('social.ts', 'scoreOne') === '社交打分');
  ok('translate oneBatch -> 翻译', cat('translate.ts', 'oneBatch') === '翻译');
  ok('digest buildDigestAt -> 日报导读', cat('digest.ts', 'buildDigestAt') === '日报导读');
  ok('steam searchByModel -> Steam匹配', cat('steam.ts', 'searchByModel') === 'Steam匹配');
  ok('bili-import guessNames -> B站猜名', cat('bili-import.ts', 'guessNames') === 'B站猜名');
  ok('未知调用方 -> 其他', cat('mystery.ts', 'mystery') === '其他');
  const asyncFrame = llm.classifyCallerStack('Error\n    at async scoreItem (file:///repo/app/src/score.ts:183:22)');
  ok('async 栈帧与 URL 编码空格路径可解析', asyncFrame?.file === 'score.ts' && asyncFrame?.fn === 'scoreItem' && asyncFrame?.category === '细评');
  ok('北京时间跨日换算正确（与进程 TZ 无关）', llm.formatBeijingTime(new Date('2026-12-18T16:30:05Z')) === '2026-12-19 00:30:05');
}

console.log('\n[9] 汇总格式与无内容/无密钥');
{
  const snap = llm.usageSnapshot();
  const t = snap.totals;
  const summary = llm.formatUsageSummary();
  ok('合计调用 18 次（按 HTTP 尝试）', t.calls === 18, `got ${t.calls}`);
  ok('stats 与汇总一致', llm.stats.calls === t.calls && llm.stats.promptTokens === t.promptTokens && llm.stats.completionTokens === t.completionTokens && llm.stats.failures === t.failures);
  ok('汇总带北京时间窗口（Asia/Shanghai）', /^### 模型用量汇总（北京时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ~ \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}，Asia\/Shanghai）/.test(summary));
  ok('汇总含缺失 usage 单列说明', summary.includes('缺失 usage（单列）: 2 次成功响应未返回完整 usage，token 未估算/未计入合计'));
  ok('汇总含重试/复检/截断/缓存命中/补考/重复请求维度', summary.includes('- 重试（HTTP 重发，按尝试计）: 1 次') && summary.includes('- 复检（复检独立第二判，按逻辑调用计）: 2 次') && summary.includes('- 截断（finish_reason=length/max_tokens）: 1 次') && summary.includes('- 缓存命中（服务端 prompt cache）: 2 次，缓存 tokens 90') && summary.includes('- 补考（调用方同提示重发，参数有变化）: 3 次') && summary.includes('- 完全重复请求（同提示/参数由调用方重复发起）: 1 次'));
  ok('汇总按类别列出实际 usage', summary.includes('| 预筛 | 2 | 100 | 20 | 60 | 0 | 0 | 0 | 0 | 0 | 1 |') && summary.includes('| 复检 | 2 | 420 | 320 | 0 | 0 | 2 | 0 | 0 | 0 | 0 |'));
  const leaked = [API_KEY, 'PROMPT_SECRET', 'SYSTEM_SECRET', 'RESPONSE_SECRET', '127.0.0.1', 'offline-model'].filter((s) => summary.includes(s));
  ok('汇总没有内容/密钥/地址/模型名', leaked.length === 0, leaked.join(','));
}

console.log('\n[10] 退出时自动输出：stderr（Actions 日志）+ GITHUB_STEP_SUMMARY（job summary）');
{
  const dir = mkdtempSync(join(tmpdir(), 'usage-summary-'));
  const summaryFile = join(dir, 'summary.md');
  enqueue(200, success('CHILD_RESPONSE_SECRET_文本', undefined));
  const script = `
    const { chat } = await import('./src/llm.ts');
    const out = await chat('CHILD_PROMPT_SECRET_文本', { system: 'CHILD_SYSTEM_SECRET_文本', category: '预筛', maxTokens: 5 });
    process.stdout.write('CHILD_OK:' + (out.includes('CHILD_RESPONSE_SECRET') ? '1' : '0'));
  `;
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script],
    {
      cwd: APP_ROOT,
      env: {
        ...process.env,
        LLM_API_KEY: API_KEY,
        LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
        LLM_MODEL: 'offline-model',
        GITHUB_STEP_SUMMARY: summaryFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c;
  });
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const code = await new Promise((resolve) => child.on('close', resolve));
  try {
    ok('子进程成功退出', code === 0, `code=${code}`);
    ok('用量汇总走 stderr，不污染 stdout', stdout === 'CHILD_OK:1' && stderr.includes('### 模型用量汇总（北京时间') && stderr.includes('Asia/Shanghai'));
    const file = readFileSync(summaryFile, 'utf8');
    ok('Actions job summary 已追加标记与缺失 usage 单列', file.includes('### 模型用量汇总（北京时间') && file.includes('缺失 usage（单列）: 1 次') && file.includes('| 预筛 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 |'));
    ok('stderr 与 job summary 各只写一次', stderr.split('### 模型用量汇总').length - 1 === 1 && file.split('### 模型用量汇总').length - 1 === 1);
    const leaked = [API_KEY, 'CHILD_PROMPT_SECRET', 'CHILD_SYSTEM_SECRET', 'CHILD_RESPONSE_SECRET', '127.0.0.1'].filter(
      (s) => stderr.includes(s) || file.includes(s)
    );
    ok('退出汇总无内容/密钥/地址', leaked.length === 0, leaked.join(','));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

ok('mock 队列全部消费完', queue.length === 0, `remaining=${queue.length}`);
await new Promise((resolve) => server.close(resolve));

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
