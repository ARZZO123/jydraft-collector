// node examples/inject-subtitles.mjs <源草稿目录> <segments.json> [新草稿名]
//
// segments.json 格式：
//   [{"text":"第一句","start":0.5,"end":3.2}, ...]
import fs from 'node:fs';
import path from 'node:path';
import { exportFromDraft } from '../index.mjs';

const [sourceDir, segFile, name] = process.argv.slice(2);
if (!sourceDir || !segFile) {
  console.error('用法: node inject-subtitles.mjs <源草稿目录> <segments.json> [新草稿名]');
  process.exit(1);
}

const segments = JSON.parse(fs.readFileSync(segFile, 'utf8'));
const r = exportFromDraft({
  sourceDir: path.resolve(sourceDir),
  segments,
  name: name || (path.basename(sourceDir) + ' · 加字幕'),
});

console.log('新草稿:', r.draftDir);
console.log('写入位置:', r.root, r.fellBack ? '(兜底目录)' : '');
console.log('片段数:', r.stats.clips, '| 字幕条数:', r.stats.texts, '| 时长:', r.stats.duration, '秒');
console.log('进首页:', r.registered ? '是' : '否');
if (r.warning) console.log('注意:', r.warning);
