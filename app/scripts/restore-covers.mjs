#!/usr/bin/env node
/**
 * 冷启动恢复已发布封面（完全离线，不发任何请求）。
 * 用法：node scripts/restore-covers.mjs <gh-pages 工作树根目录> [destDir]
 *   srcDir  = <根目录>/data/covers
 *   destDir = 默认 public/data/covers（相对当前工作目录）
 *
 * 只恢复 sha1 前缀 + 图片后缀的普通文件，拒绝软链 / 越界名字，不恢复 JSON 等其他产物。
 * 源目录不存在（首次建站 / 旧 gh-pages 还没有封面）→ 打印一句并以 0 退出，安全降级。
 */
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { restorePublishedCovers } from '../src/covers.ts';

const root = resolve(process.argv[2] || '.');
const dest = resolve(process.argv[3] || 'public/data/covers');
const src = join(root, 'data', 'covers');
if (!existsSync(src)) {
  console.log('封面恢复：没有已发布的 data/covers（' + src + '），按冷启动继续');
  process.exit(0);
}
const { copied, skipped } = restorePublishedCovers(src, dest);
console.log('封面恢复：复制 ' + copied + ' 张，跳过 ' + skipped + ' 项（来源 ' + src + '）');
