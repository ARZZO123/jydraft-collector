/**
 * 读取剪映草稿内容的参考实现（零依赖，只用 Node 内置模块）。
 *
 * 剪映 164+ 会把 draft_content.json 加密成一段 base64 样式文本，JSON.parse 会失败。
 * 这里的读取顺序是：
 *   1. 收集器截获的明文缓存  %LOCALAPPDATA%\JYDraftCache\<timeline_id>.draft_content.json
 *   2. <草稿目录>/draft_content.json                        （若本身就是明文）
 *   3. <草稿目录>/Timelines/<timeline_id>/draft_content.json （若本身就是明文）
 *   4. 都没有 → 抛错，提示用户启动 JYDraftCollector 并在剪映里保存一次
 *
 * 用法：
 *   import { readDraftDoc } from './readDraftDoc.mjs';
 *   const doc = readDraftDoc('D:/JianyingPro Drafts/我的草稿');
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 收集器缓存目录，与 collector.py 的 JY_DRAFT_CACHE 保持一致 */
export const DRAFT_CACHE_DIR = process.env.JY_DRAFT_CACHE
  || path.join(process.env.LOCALAPPDATA || os.homedir(), 'JYDraftCache');

/** 列出草稿目录下所有 timeline id（剪映 11.x 的多时间线结构） */
export function timelineIds(dir) {
  const ids = [];
  const tlRoot = path.join(dir, 'Timelines');

  // project.json 的 main_timeline_id 最准，优先
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(tlRoot, 'project.json'), 'utf8'));
    if (meta.main_timeline_id) ids.push(String(meta.main_timeline_id));
    for (const t of meta.timelines || []) {
      if (t.id && !ids.includes(String(t.id))) ids.push(String(t.id));
    }
  } catch { /* 索引缺失或损坏，退回目录名 */ }

  // 老结构没有 Timelines 目录；新结构里子目录名就是 timeline id
  try {
    for (const name of fs.readdirSync(tlRoot)) {
      if (ids.includes(name)) continue;
      if (fs.existsSync(path.join(tlRoot, name, 'draft_content.json'))) ids.push(name);
    }
  } catch { /* 忽略 */ }

  return ids;
}

/** 读一处明文 JSON；不是明文或解析失败则返回 null */
export function tryPlainJson(file) {
  if (!fs.existsSync(file)) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** 从收集器缓存里找这个草稿的明文 */
export function readFromCache(dir) {
  for (const id of timelineIds(dir)) {
    const file = path.join(DRAFT_CACHE_DIR, `${id}.draft_content.json`);
    if (!fs.existsSync(file)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc && Array.isArray(doc.tracks)) return doc;
    } catch { /* 缓存文件损坏，继续试下一个 */ }
  }
  return null;
}

/** 主入口：返回剪映草稿的明文对象 */
export function readDraftDoc(dir) {
  const cached = readFromCache(dir);
  if (cached) return cached;

  const flat = tryPlainJson(path.join(dir, 'draft_content.json'));
  if (flat) return flat;

  const ids = timelineIds(dir);
  for (const id of ids) {
    const doc = tryPlainJson(path.join(dir, 'Timelines', id, 'draft_content.json'));
    if (doc) return doc;
  }

  if (!fs.existsSync(path.join(dir, 'draft_content.json')) && ids.length === 0) {
    throw new Error('这个目录里没有 draft_content.json，可能不是剪映草稿目录');
  }

  const err = new Error(
    '这个草稿已被剪映加密，且明文缓存里没有它。'
    + '请先启动 JYDraftCollector，然后在剪映里打开该草稿并按 Ctrl+S 保存一次，'
    + `明文会自动写入 ${DRAFT_CACHE_DIR}`,
  );
  err.encrypted = true;
  err.cacheDir = DRAFT_CACHE_DIR;
  throw err;
}

// 直接命令行运行时，做个自检：node readDraftDoc.mjs "D:/JianyingPro Drafts/某草稿"
if (process.argv[1] && process.argv[1].endsWith('readDraftDoc.mjs')) {
  const dir = process.argv[2];
  if (!dir) {
    console.log('用法: node readDraftDoc.mjs <草稿目录>');
    process.exit(1);
  }
  try {
    const doc = readDraftDoc(dir);
    const m = doc.materials || {};
    const clips = (doc.tracks || [])
      .filter((t) => t.type === 'video')
      .reduce((a, t) => a + (t.segments || []).length, 0);
    console.log('读取成功');
    console.log('  timeline id :', doc.id);
    console.log('  版本        :', doc.new_version);
    console.log('  时长        :', ((doc.duration || 0) / 1e6).toFixed(2), 's');
    console.log('  画布        :', doc.canvas_config?.width, 'x', doc.canvas_config?.height);
    console.log('  轨道 / 片段 :', (doc.tracks || []).length, '/', clips);
    console.log('  素材        :', Object.entries(m)
      .filter(([, v]) => Array.isArray(v) && v.length)
      .map(([k, v]) => `${k}=${v.length}`).join(' '));
  } catch (e) {
    console.error('读取失败:', e.message);
    process.exit(2);
  }
}
