// 剪映草稿导出：把 film.html 的画面顺序 + 旁白字幕，写成剪映能直接打开的草稿
//
// 目录结构（和剪映自己保存的一致）：
//   <草稿根目录>/<草稿名>/
//     draft_content.json    时间轴（视频轨 + 文字轨）
//     draft_meta_info.json  草稿元信息
//     draft_settings        编辑器里的“创建/编辑时间”
//     draft_cover.jpg       封面
//     subtitles.srt         同一批字幕，方便重新导入
// 并把它登记进 <草稿库>/root_meta_info.json（剪映首页的草稿列表 = 用户说的“草稿排序文件”）

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readShots, probeDuration, probeVideo, toSrt, wrapLine, charsPerLine, ffmpegBin } from './core.mjs';

const uuid = () => crypto.randomUUID().toUpperCase();
const us = (sec) => Math.max(0, Math.round(Number(sec || 0) * 1e6));
const nowUs = () => Date.now() * 1000;
const fwd = (p) => String(p).replace(/\\/g, '/');

const VIDEO_EXT = /\.(mp4|mov|m4v|avi|mkv|webm)$/i;

// ───────────────────────── 画幅比例预设 ─────────────────────────
// width×height 是剪映里常见的分辨率，字号按高度换算（见 fontSizeFor）
export const RATIO_PRESETS = [
  { id: '16:9',  label: '16:9 横屏',     width: 1920, height: 1080, hint: 'B站 / 横屏 vlog / 电视' },
  { id: '9:16',  label: '9:16 竖屏',     width: 1080, height: 1920, hint: '抖音 / 快手 / 小红书' },
  { id: '1:1',   label: '1:1 方形',      width: 1080, height: 1080, hint: '朋友圈 / 方形视频' },
  { id: '4:3',   label: '4:3 经典',      width: 1440, height: 1080, hint: '老照片 / 复古感' },
  { id: '3:4',   label: '3:4 竖版',      width: 1080, height: 1440, hint: '小红书竖版 / 图文' },
  { id: '21:9',  label: '21:9 超宽',     width: 2560, height: 1080, hint: '电影感 / 宽银幕' },
  { id: '2.35:1', label: '2.35:1 电影',  width: 2560, height: 1089, hint: '宽银幕电影' },
];

export function ratioPreset(id) {
  const p = RATIO_PRESETS.find((x) => x.id === String(id || '').trim())
    || RATIO_PRESETS.find((x) => x.id === '16:9');
  return { width: p.width, height: p.height, ratio: p.id, label: p.label };
}

/**
 * 字幕字号随画布高度自适应。
 * 基准：1280×720 时 size=8（已验证观感合适）。剪映的 size 是相对单位，
 * 按高度线性换算，各比例下字幕的视觉占比一致：1920 高 → size≈21，手机竖屏看得清。
 * @param {object} canvas {width,height}
 * @param {number} scale 用户微调倍率（1 = 标准）
 */
export function fontSizeFor(canvas, scale = 1) {
  const h = Math.max(1, Number(canvas && canvas.height) || 720);
  const base = 8 * (h / 720);
  const s = Number(scale) || 1;
  return +Math.max(2, base * s).toFixed(2);
}

/** 字幕竖直位置：竖屏放中间偏下，横屏贴近底部；随比例微调 */
export function textYFor(canvas) {
  const w = Number(canvas && canvas.width) || 1280;
  const h = Number(canvas && canvas.height) || 720;
  if (h > w * 1.2) return -0.60;        // 9:16 / 3:4 竖屏
  if (h >= w * 0.95) return -0.72;      // 1:1 / 4:3
  return -0.82;                          // 横屏 / 宽银幕
}

// ───────────────────────── 找草稿库 ─────────────────────────

/** 草稿库目录：里面放 root_meta_info.json；草稿本体在 root_path 指向的位置 */
/**
 * 找剪映草稿库。不同电脑上剪映的安装位置差别很大（专业版/国际版 CapCut/绿色版/
 * 用户把草稿盘换了），所以这里不是写死一个路径，而是按优先级把所有常见位置都试一遍：
 *
 *   1. 手动指定（界面里填的路径 / config.jianyingStore）
 *   2. 环境变量 VLOG_JY_STORE
 *   3. 固定路径：JianyingPro / CapCut，Local 和 Roaming 都看
 *   4. 老结构：Projects 直接当草稿库
 *   5. 通配扫描：%LOCALAPPDATA% 和 %APPDATA% 下任意厂商目录
 *   6. meta 里登记了但已不存在的根目录 → 退回草稿目录本身
 *
 * @param {string} [explicit] 用户手动指定的草稿库目录（优先级最高）
 * @returns {{store:string,meta:string,root:string,ok:boolean,app:string,running:boolean,
 *            error:string,tried:Array,source:string,note:string}}
 */
// 用户在界面里手动指定的草稿库（存在 config 里，启动时注入）。
// 用模块级变量，这样导出/列表/状态所有调用都自动用上，不必每个函数加参数。
let storeOverride = '';
export function setStoreOverride(p) {
  storeOverride = String(p || '').trim();
}
export function getStoreOverride() { return storeOverride; }

/**
 * 读剪映自己的设置文件，拿到「当前草稿目录」。
 *
 * 位置：<Local|Roaming>\<品牌>\User Data\Config\globalSetting，内容是 ini：
 *     currentCustomDraftPath=D:\\JianyingPro Drafts
 *
 * 这是整套查找里**最权威**的一条线索：用户把草稿盘改到 D: 时，剪映先改这里，
 * 首页索引 root_meta_info.json 只是跟着记一笔；索引被加密/删掉/还没生成时，
 * 这个设置依然在。剪映自己写的是双反斜杠转义，也可能不是 UTF-8，都要兼容。
 */
function customDraftPaths(base, all = false) {
  const out = [];
  for (const brand of ['JianyingPro', 'CapCut']) {
    const f = path.join(base, brand, 'User Data', 'Config', 'globalSetting');
    if (!fs.existsSync(f)) continue;
    let txt = '';
    try {
      const buf = fs.readFileSync(f);
      txt = buf.toString('utf8');
      if (txt.includes('\uFFFD')) {
        // 不是 UTF-8（中文目录名会是 GBK），Node 带完整 ICU 时能直接解
        try { txt = new TextDecoder('gbk').decode(buf); } catch { txt = buf.toString('latin1'); }
      }
    } catch { continue; }
    const m = /^[ \t]*currentCustomDraftPath[ \t]*=[ \t]*(.+)$/mi.exec(txt);
    if (!m) continue;
    const rawVal = m[1].trim();
    const p = rawVal.replace(/^["']|["']$/g, '').replace(/\\\\/g, '\\');
    const exists = !!p && fs.existsSync(p);
    if (!all && !exists) continue;
    out.push({
      dir: p, why: brand + ' 设置里的当前草稿目录',
      file: f, raw: rawVal, exists,
    });
  }
  return out;
}

export function findStore(explicit, opts = {}) {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const SUB = ['User Data', 'Projects', 'com.lveditor.draft'];
  const BRANDS = ['JianyingPro', 'CapCut'];
  // opts.autoOnly：忽略手动指定和环境变量，纯粹按自动规则找一遍
  // （显式路径失效时用来给出「其实这些位置能用」的建议，不改变实际写入位置）
  const autoOnly = !!opts.autoOnly;

  // 剪映设置里记的草稿盘：既当候选，也当「索引解析不出根目录」时的答案
  const hints = [
    ...customDraftPaths(local),
    ...(roaming.toLowerCase() === local.toLowerCase() ? [] : customDraftPaths(roaming)),
  ];
  const hintDirs = hints.map((h) => h.dir);

  const candidates = [];
  const add = (dir, why) => {
    if (!dir) return;
    const norm = path.resolve(dir).toLowerCase();
    if (candidates.some((c) => path.resolve(c.dir).toLowerCase() === norm)) return;
    candidates.push({ dir, why });
  };

  // 1-2 显式指定（函数参数 > 界面里填的 > 环境变量）
  if (autoOnly) {
    // 纯自动模式：跳过手动指定与环境变量
  } else {
    if (explicit) add(explicit, '手动指定');
    else if (storeOverride) add(storeOverride, '界面手动指定');
    if (process.env.VLOG_JY_STORE) add(process.env.VLOG_JY_STORE, '环境变量 VLOG_JY_STORE');
  }

  // 3 固定路径（Local / Roaming × 两个品牌）
  for (const base of [local, roaming]) {
    for (const brand of BRANDS) add(path.join(base, brand, ...SUB), brand + ' 默认路径');
  }
  // 3.5 绿色版 / 装在别的盘的：剪映有时把 User Data 放在程序目录旁边
  for (const drive of ['C:', 'D:', 'E:', 'F:', 'G:', 'H:']) {
    for (const brand of BRANDS) {
      const d = path.join(drive + '/', brand, ...SUB);
      if (fs.existsSync(d)) add(d, brand + ' 程序目录旁边（' + drive + '）');
    }
  }
  // 3.6 再往下一层：便携版常解压到 D:\软件\剪映\JianyingPro 这种子目录里
  for (const drive of ['D:', 'E:', 'F:', 'G:', 'H:']) {
    let subs = [];
    try {
      subs = fs.readdirSync(drive + '/', { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name).slice(0, 80);
    } catch { /* 光驱/网络盘读不了就跳过 */ }
    for (const name of subs) {
      for (const brand of BRANDS) {
        const d = path.join(drive + '/', name, brand, ...SUB);
        if (fs.existsSync(d)) add(d, brand + ' 装在 ' + drive + '\\' + name);
      }
    }
  }
  // 3.8 剪映设置里记的草稿目录本身：只有连索引目录都找不到时才当草稿库用
  //     （它是「草稿实体」的位置，不是索引位置，所以排在所有索引候选之后）
  for (const h of hints) add(h.dir, h.why);

  // 4 老结构：Projects 本身是草稿库
  for (const base of [local, roaming]) {
    for (const brand of BRANDS) add(path.join(base, brand, 'User Data', 'Projects'), brand + ' 老结构');
  }
  // 5 通配扫描：任何子目录下的 User Data/Projects/com.lveditor.draft
  //   （应付换了品牌名、便携版、多版本共存等）
  for (const base of [local, roaming]) {
    let subs = [];
    try {
      subs = fs.readdirSync(base, { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name);
    } catch { /* 目录不可读就跳过 */ }
    for (const name of subs) add(path.join(base, name, ...SUB), '扫描发现 ' + name);
  }

  const info = {
    store: '', meta: '', root: '', ok: false, app: '', running: false,
    error: '', tried: [], source: '', note: '', hint: hintDirs[0] || '',
  };

  // 显式指定（参数 / 界面手填 / 环境变量）→ **严格模式：只认它，不回退**。
  // 如果这里悄悄回退到自动查找，用户以为写到了 A 盘、实际写到 B 盘，很容易出错。
  // 但也不能只会说"不行"：顺手自动找一遍，把可用的位置告诉用户，由他自己点「自动查找」。
  const explicitDir = autoOnly ? '' : String(explicit || storeOverride || process.env.VLOG_JY_STORE || '').trim();
  if (explicitDir) {
    const why = explicit ? '手动指定' : (storeOverride ? '界面手动指定' : '环境变量 VLOG_JY_STORE');
    const r = probeStoreDir(explicitDir, hintDirs);
    info.tried.push({ path: explicitDir, why, status: r.ok ? ('✅ 可用' + (r.root !== r.store ? '，草稿在 ' + r.root : '')) : r.why });
    if (!r.ok) {
      const alt = findStore('', { autoOnly: true });
      info.autoFound = alt.ok
        ? { store: alt.store, root: alt.root, source: alt.source }
        : null;
      info.error = '你指定的草稿库不可用：\n  ✗ ' + explicitDir + '\n      ' + r.why +
        (alt.ok
          ? '\n\n不过自动找到了能用的位置：\n  ✅ ' + alt.store +
            (alt.root && alt.root !== alt.store ? '\n     草稿在 ' + alt.root : '') +
            '\n     （' + alt.source + '）\n点「自动查找」就会切过去。'
          : '\n\n请确认填的是「...\\User Data\\Projects\\com.lveditor.draft」这种目录' +
            '（里面能看到 root_meta_info.json），或点「自动查找」让它自己找。');
      return info;
    }
    Object.assign(info, { store: r.store, meta: r.meta, root: r.root, ok: true, source: why, note: r.note || '' });
    return finalizeStore(info);
  }

  // 自动查找：按优先级逐个试，第一个能用的就返回
  for (const c of candidates) {
    const r = probeStoreDir(c.dir, hintDirs);
    if (!r.ok) {
      info.tried.push({ path: c.dir, why: c.why, status: r.why });
      continue;
    }
    Object.assign(info, { store: r.store, meta: r.meta, root: r.root, ok: true, source: c.why, note: r.note || '' });
    info.tried.push({ path: c.dir, why: c.why, status: '✅ 可用' + (r.root !== r.store ? '，草稿在 ' + r.root : '') });
    break;
  }

  if (!info.ok) {
    const list = info.tried.length
      ? info.tried.map((t) => '  ✗ ' + t.path + '\n      ' + t.status).join('\n')
      : '  （这几个位置都没找到 JianyingPro / CapCut 的用户数据目录）';
    info.error = '没找到剪映草稿库。已自动查过：\n' + list +
      (hintDirs.length
        ? '\n\n剪映设置里记着的草稿目录（' + hintDirs.join(' / ') + '）也打不开。'
        : '\n\n剪映设置文件里也没有记草稿目录（Config\\globalSetting 的 currentCustomDraftPath）。') +
      '\n\n如果剪映装在别的盘或是绿色版，请在下方手动填草稿库路径：' +
      '\n  一般是 ...\\User Data\\Projects\\com.lveditor.draft' +
      '\n（里面能看到 root_meta_info.json 就对了）';
    return info;
  }

  return finalizeStore(info);
}

/** 探测单个目录是不是可用的剪映草稿库（不关心来源，只回答"这个目录行不行"）
 *  @param {string[]} [hints] 剪映设置里记的草稿目录（索引解析不出根目录时的答案）
 */
function probeStoreDir(dir, hints = []) {
  const hint = hints.find((h) => h && h !== dir && fs.existsSync(h)) || '';
  if (!dir) return { ok: false, why: '路径不存在' };
  if (!fs.existsSync(dir)) {
    // 索引目录还没生成，但这就是剪映的标准位置（...\User Data\Projects\com.lveditor.draft），
    // 而剪映设置里已经记着草稿盘 → 建了剪映就会读，直接认下来（导出时再 mkdir）
    if (hint && /User Data[\\/]Projects([\\/]|$)/i.test(dir)) {
      return {
        ok: true, store: dir, meta: path.join(dir, 'root_meta_info.json'), root: hint,
        note: '索引目录还没生成，导出时会新建；草稿写进剪映设置里的 ' + hint,
      };
    }
    return { ok: false, why: '路径不存在' };
  }
  const meta = path.join(dir, 'root_meta_info.json');
  const hasMeta = fs.existsSync(meta);
  // 没有 meta 也可能是可用草稿库（meta 被删 / 便携版），只要里面有草稿子目录
  let hasDrafts = false;
  try {
    hasDrafts = fs.readdirSync(dir, { withFileTypes: true })
      .some((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'draft_content.json')));
  } catch { /* 不可读就当没有 */ }
  if (!hasMeta && !hasDrafts) {
    // 目录空的，但剪映设置里记着草稿在别处（用户刚改了草稿盘）→ 仍然算找得到
    if (hint) {
      return {
        ok: true, store: dir, meta, root: hint,
        note: '索引目录里还没有草稿，按剪映设置里的草稿目录 ' + hint + ' 写入',
      };
    }
    return { ok: false, why: '目录在，但既没有 root_meta_info.json 也没有草稿子目录' };
  }

  let root = '';
  let note = '';
  if (hasMeta) {
    try {
      const d = JSON.parse(fs.readFileSync(meta, 'utf8').replace(/^\uFEFF/, ''));
      const declared = (d.all_draft_store || []).map((e) => e && e.draft_root_path).filter(Boolean);
      const alive = declared.filter((r) => fs.existsSync(r));
      // 按出现次数取最常见的根目录（用户可能改过草稿盘）
      const tally = new Map();
      for (const r of alive) tally.set(r, (tally.get(r) || 0) + 1);
      const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
      root = (best && best[0]) || '';
      if (!root && d.root_path && fs.existsSync(d.root_path)) {
        // 条目里没有可用的，退到索引顶层的 root_path（剪映自己记的库位置）
        root = d.root_path;
        note = '草稿条目里的路径都不在了，按索引里的 root_path 用 ' + root;
      }
      if (!root && hint) {
        root = hint;
        note = '索引里登记的草稿目录不存在了，按剪映设置里的 ' + hint;
      }
      if (!root) {
        // 登记的根目录都不在了（换盘/拔了移动硬盘）：退回草稿目录本身
        root = hasDrafts ? dir : dir;
        note = declared.length
          ? '索引里登记的草稿目录不存在了（' + declared.join(' / ') + '），改用 ' + root
          : '索引里没登记草稿目录，直接用 ' + root;
      }
    } catch (e) {
      // 索引存在但解析不了：新版剪映可能把 root_meta_info.json 也加密了。
      // 这种情况下**不能**判定「这里不是草稿库」——根目录本身是能用的，
      // 导出照旧写草稿，只是可能进不了首页列表（用户可手动导入）。
      root = hint || dir;
      note = 'root_meta_info.json 读不懂（' + (e.code || '格式不对') +
        '，新版剪映可能加密了索引）：草稿仍会写进这个目录，但可能不会出现在剪映首页';
    }
  } else {
    root = hasDrafts ? dir : (hint || dir);
    note = root === dir
      ? '没有 root_meta_info.json，以草稿目录为根（导出后剪映可能不会自动列出来）'
      : '没有 root_meta_info.json，按剪映设置里的草稿目录 ' + root + ' 写入';
  }
  if (!root) return { ok: false, why: '解析不出草稿根目录' };
  return { ok: true, store: dir, meta, root, note };
}

/** 补齐「剪映可执行文件在哪、是否在运行」——找不到不影响导出，只影响「打开剪映」按钮 */
function finalizeStore(info) {
  for (const c of [
    'D:/JianyingPro', 'C:/Program Files/JianyingPro', 'C:/Program Files (x86)/JianyingPro',
    'D:/CapCut', 'C:/Program Files/CapCut', 'C:/Program Files (x86)/CapCut',
  ]) {
    for (const exeName of ['JianyingPro.exe', 'CapCut.exe']) {
      const exe = path.join(c, exeName);
      if (fs.existsSync(exe)) { info.app = exe; break; }
    }
    if (info.app) break;
  }

  for (const name of ['JianyingPro.exe', 'CapCut.exe']) {
    try {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq ' + name], {
        stdio: 'pipe', windowsHide: true,
      }).toString('latin1');
      if (out.includes(name)) { info.running = true; break; }
    } catch { /* 忽略 */ }
  }

  return info;
}

/**
 * 导出写不进去时用的诊断报告。
 * 目标机器上没法调试，所以把「程序看到的每一个事实」都列出来：
 * 环境变量、候选路径、每个目录能不能写、索引文件能不能解析、ffmpeg 在哪。
 * 用户把这个复制给我，就能定位到底卡在哪一步。
 */
export function diagnoseStore() {
  const lines = [];
  const env = {
    本地应用数据: process.env.LOCALAPPDATA || '(空)',
    漫游应用数据: process.env.APPDATA || '(空)',
    用户目录: os.homedir(),
    程序路径: process.execPath,
    工作目录: process.cwd(),
    VLOG_JY_STORE: process.env.VLOG_JY_STORE || '(未设)',
    系统: process.platform + ' / ' + os.release(),
  };
  lines.push('=== 环境 ===');
  for (const [k, v] of Object.entries(env)) lines.push('  ' + k + ': ' + v);

  // 剪映自己的设置：它是「草稿盘被改到别的盘」时最原始、最可靠的线索
  lines.push('');
  lines.push('=== 剪映设置里的草稿目录（Config\\globalSetting）===');
  const localBase = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roamingBase = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const settingsAll = [
    ...customDraftPaths(localBase, true),
    ...customDraftPaths(roamingBase, true),
  ];
  if (!settingsAll.length) {
    lines.push('  （没找到 globalSetting，可能剪映从没在这台机器上启动过）');
  } else {
    for (const s of settingsAll) {
      lines.push('  ' + s.file);
      lines.push('      currentCustomDraftPath = ' + (s.raw || '(空)'));
      lines.push('      → ' + s.dir + '  ' + (s.exists ? '✅ 存在' : '✗ 这个目录不存在'));
    }
  }

  const store = findStore();
  lines.push('');
  lines.push('=== 草稿库查找结果 ===');
  lines.push('  找到: ' + (store.ok ? '是' : '**否**'));
  if (store.ok) {
    lines.push('  来源: ' + store.source);
    lines.push('  库目录: ' + store.store);
    lines.push('  草稿根目录: ' + store.root);
    if (store.hint) lines.push('  剪映设置指向: ' + store.hint);
    if (store.note) lines.push('  备注: ' + store.note);
  } else {
    lines.push('  错误: ' + String(store.error || '').replace(/\n/g, '\n         '));
  }

  lines.push('');
  lines.push('=== 试过的路径 ===');
  for (const t of (store.tried || [])) {
    lines.push('  ' + (t.status.startsWith('✅') ? '✅' : '✗') + ' ' + t.path);
    lines.push('      [' + t.why + '] ' + t.status);
  }

  // 索引文件细节
  lines.push('');
  lines.push('=== 首页索引 root_meta_info.json ===');
  const metaPath = store.meta || (store.store ? path.join(store.store, 'root_meta_info.json') : '');
  if (!metaPath) {
    lines.push('  （还没定位到草稿库，无法检查索引）');
  } else if (!fs.existsSync(metaPath)) {
    lines.push('  ' + metaPath + ' → 不存在（导出时会自动建一个）');
  } else {
    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      let parsed = null;
      try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { /* 下面按不可解析报 */ }
      lines.push('  ' + metaPath);
      lines.push('      大小 ' + raw.length + ' 字符 · ' + (parsed
        ? 'JSON 可解析，草稿 ' + ((parsed.all_draft_store || []).length) + ' 条'
        : '**不是可解析的 JSON**（新版剪映可能加密了，程序不会覆盖它）'));
    } catch (e) {
      lines.push('  ' + metaPath + ' → 读不了（' + (e.code || e.message) + '）');
    }
  }

  // 写入探测
  lines.push('');
  lines.push('=== 写入探测（真的建目录 + 写文件 + 删掉）===');
  const target = resolveExportRoot(store);
  for (const t of (target.tried || [])) lines.push('  ' + (t.status.startsWith('✅') ? '✅' : '✗') + ' ' + t.path + '  ' + t.status);
  lines.push('  最终会写到: ' + (target.dir || '**没有任何可写位置**') + (target.fellBack ? '（兜底，不是剪映目录）' : ''));

  // 现有草稿数（判断这个库到底是不是剪映真正在用的）
  if (store.root && fs.existsSync(store.root)) {
    let n = 0;
    try {
      n = fs.readdirSync(store.root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && fs.existsSync(path.join(store.root, e.name, 'draft_content.json'))).length;
    } catch { /* 读不了就算 0 */ }
    lines.push('');
    lines.push('=== 草稿根目录里已有的草稿: ' + n + ' 个 ===');
    lines.push('  （如果这里是 0，说明找到的可能不是剪映真正在用的草稿目录）');
  }

  // ffmpeg
  lines.push('');
  lines.push('=== ffmpeg ===');
  try {
    lines.push('  路径: ' + ffmpegBin());
  } catch { lines.push('  路径: (取不到)'); }

  lines.push('');
  lines.push('=== 剪映进程 ===');
  lines.push('  运行中: ' + (store.running ? '是（导出后可能覆盖首页索引，建议先关）' : '否'));

  const lastErr = lastExportError();
  if (lastErr) {
    lines.push('');
    lines.push('=== 最近一次导出失败 ===');
    lines.push('  时间: ' + lastErr.at);
    lines.push('  接口: ' + lastErr.where);
    lines.push('  错误: ' + String(lastErr.message).replace(/\n/g, '\n        '));
  }

  return { text: lines.join('\n'), store, target };
}

// 记下最近一次导出失败，诊断报告里带上——用户只要点一下「诊断」就能把现场发出来
let lastErr = null;
export function setLastExportError(where, message) {
  lastErr = { at: new Date().toLocaleString('zh-CN'), where, message: String(message || '') };
}
export function lastExportError() { return lastErr; }
export function clearLastExportError() { lastErr = null; }

// 明文缓存目录：剪映保存草稿时，collector 会把加密前的明文 JSON 按 timeline id 存到这里。
// 剪映 164+ 落盘的草稿是密文，读不到；但保存动作一定会把明文交给加密函数，
// 趁那一刻截获即可。缓存目录可用环境变量 JY_DRAFT_CACHE 覆盖。
const DRAFT_CACHE_DIR = process.env.JY_DRAFT_CACHE
  || path.join(process.env.LOCALAPPDATA || os.homedir(), 'JYDraftCache');

/** 列出草稿目录下所有 timeline id（剪映 11.x 的多时间线结构） */
function timelineIds(dir) {
  const ids = [];
  const tlRoot = path.join(dir, 'Timelines');
  // project.json 的 main_timeline_id 最准，先放进来
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(tlRoot, 'project.json'), 'utf8'));
    if (meta.main_timeline_id) ids.push(String(meta.main_timeline_id));
    for (const t of (meta.timelines || [])) {
      if (t.id && !ids.includes(String(t.id))) ids.push(String(t.id));
    }
  } catch { /* 索引缺失或损坏就靠目录名 */ }
  try {
    for (const name of fs.readdirSync(tlRoot)) {
      if (!ids.includes(name) && fs.existsSync(path.join(tlRoot, name, 'draft_content.json'))) ids.push(name);
    }
  } catch { /* 老结构没有 Timelines 目录 */ }
  return ids;
}

/** 收集器缓存目录（供界面显示 / 启动收集器时用） */
export function draftCacheDir() { return DRAFT_CACHE_DIR; }

/** 缓存里已截获多少份明文草稿 */
export function cacheStatus() {
  const dir = DRAFT_CACHE_DIR;
  if (!fs.existsSync(dir)) return { dir, exists: false, count: 0, latest: '' };
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.draft_content.json'));
  let latest = '';
  let latestMs = 0;
  for (const f of files) {
    try {
      const ms = fs.statSync(path.join(dir, f)).mtimeMs;
      if (ms > latestMs) { latestMs = ms; latest = f; }
    } catch { /* 忽略 */ }
  }
  return {
    dir, exists: true, count: files.length,
    latest, latestAt: latestMs ? new Date(latestMs).toISOString() : '',
  };
}

/** 从明文缓存取草稿；命中返回对象，未命中返回 null */
function readFromCache(dir) {
  for (const id of timelineIds(dir)) {
    const file = path.join(DRAFT_CACHE_DIR, `${id}.draft_content.json`);
    if (!fs.existsSync(file)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc && Array.isArray(doc.tracks)) return doc;
    } catch { /* 缓存文件坏了就继续试下一个 */ }
  }
  return null;
}

/** 读一处明文 JSON；不是明文或解析失败返回 null */
function tryPlainJson(file) {
  if (!fs.existsSync(file)) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * 剪映 164+ 会把 draft_content.json 加密成一段 Base64 样式文本，JSON.parse 会失败。
 * 读取顺序：明文缓存 → 目录下的明文文件 → 多时间线子目录里的明文 → 报错并提示开启 collector。
 */
function readDraftDoc(dir) {
  const cached = readFromCache(dir);
  if (cached) return cached;

  const flat = tryPlainJson(path.join(dir, 'draft_content.json'));
  if (flat) return flat;

  for (const id of timelineIds(dir)) {
    const doc = tryPlainJson(path.join(dir, 'Timelines', id, 'draft_content.json'));
    if (doc) return doc;
  }

  const hasAny = fs.existsSync(path.join(dir, 'draft_content.json'))
    || timelineIds(dir).length > 0;
  if (!hasAny) throw new Error('草稿里没有 draft_content.json');

  const err = new Error(
    '这个草稿已被剪映加密，且明文缓存里没有它。'
    + '请先启动 jydraft\\collector.py 并在剪映里保存一次该草稿，明文会被自动截获'
  );
  err.encrypted = true;
  err.cacheDir = DRAFT_CACHE_DIR;
  throw err;
}

/**
 * 列出剪映草稿箱里的草稿，供用户选「从这个草稿继续」。
 * 按 root_meta_info.json 的顺序，和剪映首页一致。加密草稿会标注出来。
 */
export function listDrafts() {
  const store = findStore();
  if (!store.ok) return { ok: false, error: store.error, drafts: [] };
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(store.meta, 'utf8')); }
  catch (e) { return { ok: false, error: '草稿索引读不出来：' + e.message, drafts: [] }; }

  const list = Array.isArray(raw.all_draft_store) ? raw.all_draft_store : [];
  const drafts = [];
  for (const d of list) {
    const dir = String(d.draft_fold_path || '').replace(/\\/g, '/');
    if (!dir) continue;
    const content = path.join(dir, 'draft_content.json');
    if (!fs.existsSync(content)) continue;
    const name = d.draft_name || path.basename(dir);
    try {
      const doc = readDraftDoc(dir);
      const vtt = (doc.tracks || []).filter((t) => t.type === 'video');
      const clips = vtt.reduce((a, t) => a + (t.segments || []).length, 0);
      // 原文件本身是明文 → plain；否则是收集器缓存 / 时间线子目录救回来的
      const plain = tryPlainJson(content) != null;
      drafts.push({
        id: d.draft_id || '',
        name, dir,
        duration: (doc.duration || 0) / 1e6,
        clips,
        ratio: doc.canvas_config ? ratioOf(doc.canvas_config.width, doc.canvas_config.height) : '',
        width: doc.canvas_config?.width || 0,
        height: doc.canvas_config?.height || 0,
        hasText: (doc.tracks || []).some((t) => t.type === 'text'),
        encrypted: false,
        from: plain ? 'plain' : 'cache',
      });
    } catch (e) {
      drafts.push({
        id: d.draft_id || '',
        name, dir,
        duration: 0, clips: 0, ratio: '', width: 0, height: 0,
        encrypted: true,
        error: e.message,
      });
    }
  }
  return { ok: true, drafts, root: store.root };
}

/**
 * 读一个剪映草稿，取出视频轨上的素材（按时间轴顺序，含裁剪区间和变速），
 * 转成我们 film.html 需要的 shots。
 */
export function readDraft(dir) {
  if (!dir || !fs.existsSync(dir)) throw new Error('草稿目录不存在：' + dir);
  const doc = readDraftDoc(dir);

  const byId = new Map();
  for (const m of (doc.materials?.videos || [])) byId.set(m.id, m);

  // 只取主视频轨：你的工作流是在剪映里把素材剪成一条草稿，主轨就是那一条。
  // 画中画/贴纸轨不算旁白画面，取进来反而会把时间轴搞乱。
  // 判定：tracks 里第一条 video 轨（剪映的层级顺序，主轨在最前）。
  const videoTracks = (doc.tracks || []).filter((t) => t.type === 'video');
  if (!videoTracks.length) throw new Error('这个草稿没有视频轨');
  // 有多条时选段数最多的那条，画中画通常只有寥寥几段
  const main = videoTracks.reduce((a, b) =>
    (b.segments || []).length > (a.segments || []).length ? b : a);

  const shots = [];
  let maxEnd = 0;
  for (const seg of (main.segments || [])) {
    // 时间轴位置用 target_timerange；源裁剪用 source_timerange
    const startUs = seg.target_timerange?.start || 0;
    const durUs = seg.target_timerange?.duration || 0;
    const srcUs = seg.source_timerange?.start || 0;
    const srcDur = seg.source_timerange?.duration || durUs;
    const speed = Number(seg.speed) || 1;
    const mat = byId.get(seg.material_id);
    const file = mat ? String(mat.path || '').replace(/\\/g, '/') : '';
    if (!file || !fs.existsSync(file)) continue;
    const dur = durUs / 1e6;
    if (dur <= 0.05) continue;
    shots.push({
      file,
      at: startUs / 1e6,
      in: srcUs / 1e6,
      out: (srcUs + srcDur) / 1e6,
      dur,
      speed,
      name: mat.material_name || path.basename(file),
      // 剪映已记录素材时长/分辨率，导出时直接用，免去逐段 ffprobe
      matDuration: mat.duration ? mat.duration / 1e6 : 0,
      matWidth: Number(mat.width) || 0,
      matHeight: Number(mat.height) || 0,
    });
    maxEnd = Math.max(maxEnd, (startUs + durUs) / 1e6);
  }
  if (!shots.length) throw new Error('这个草稿的主视频轨上没有可用素材（或素材文件已移动）');
  shots.sort((a, b) => a.at - b.at);

  // 保留剪映里的原始位置（含可能的空档），只把整体平移到 0 开始。
  // 这样剪辑点的间隙、黑场都不会被压掉，字幕时间和剪映完全对得上。
  const firstAt = shots[0].at;
  if (firstAt > 0.001) {
    for (const s of shots) s.at = +(s.at - firstAt).toFixed(3);
    maxEnd = +(maxEnd - firstAt).toFixed(3);
  }

  return {
    dir,
    name: doc.name || path.basename(dir),
    shots,
    duration: maxEnd,
    canvas: doc.canvas_config
      ? { width: doc.canvas_config.width, height: doc.canvas_config.height, ratio: ratioOf(doc.canvas_config.width, doc.canvas_config.height) }
      : { width: 1920, height: 1080, ratio: '16:9' },
    fps: doc.fps || 30,
    tracks: videoTracks.length,
    droppedTracks: videoTracks.length - 1,
  };
}

// ───────────────────────── 材料构造 ─────────────────────────

const VIDEO_TEMPLATE = {
  type: 'video',
  media_path: '',
  create_time: 0,
  import_time: 0,
  import_time_ms: 0,
  crop: {
    lower_left_x: 0.0, lower_left_y: 1.0, lower_right_x: 1.0, lower_right_y: 1.0,
    upper_left_x: 0.0, upper_left_y: 0.0, upper_right_x: 1.0, upper_right_y: 0.0,
  },
  crop_ratio: 'free',
  crop_scale: 1.0,
  extra_type_option: 0,
  formula_id: '',
  freeze: null,
  has_sound_separated: false,
  intensifies_audio: false,
  is_ai_generate_content: false,
  is_placeholder: false,
  is_unified_beauty_mode: false,
  local_id: '',
  local_material_from: '',
  local_material_id: '',
  matting: { flag: 0, has_use_quick_brush: false, has_use_quick_eraser: false, interactiveTime: [], path: '', strokes: [] },
  object_id: '',
  picture_from: 'none',
  picture_set_category_id: '',
  picture_set_category_name: '',
  request_id: '',
  reverse_intensifies_audio: false,
  reverse_path: '',
  source: 0,
  source_platform: 0,
  stable: null,
  team_id: '',
  beauty_body_auto_preset: -1,
  beauty_body_preset_id: '',
  beauty_face_auto_preset: { preset_id: '', preset_name: '', rate_map: {} },
  beauty_face_preset_infos: [],
  aigc_type: 'none',
  smart_motion: null,
  video_algorithm: {
    algorithms: [], complement_frame_config: null, deflicker: null, gameplay_configs: [],
    motion_blur_config: null, noise_reduction: null, path: '', quality_enhance: null,
    super_resolution: null, time_range: null,
  },
};

function videoMaterial(file, durSec, w, h) {
  return {
    id: uuid(),
    ...VIDEO_TEMPLATE,
    path: path.resolve(file),
    material_name: path.basename(file),
    duration: us(durSec),
    width: Math.round(w || 1920),
    height: Math.round(h || 1080),
    has_audio: true,
  };
}

/** 文字材质的正文是「一段被转义的 JSON」，这是剪映的固定做法 */
function textMaterial(text, opts = {}) {
  const size = Number(opts.size || 8.0);
  // 描边跟着字号走，否则竖屏字放大后描边显得太细
  const border = Math.max(20, Math.round(size * 5));
  const color = opts.color || [1.0, 1.0, 1.0];
  const len = text.length;
  const content = {
    text,
    styles: [{
      fill: { content: { solid: { color } } },
      font: { id: '', path: '' },
      range: [0, len],
      size,
      bold: false,
      italic: false,
      underline: false,
    }],
    layer_weight: 1,
    effect: [],
  };
  return {
    id: uuid(),
    type: 'text',
    content: JSON.stringify(content),
    font_name: '',
    font_size: size,
    text_color: '#FFFFFFFF',
    text_alpha: 1.0,
    border_color: '#000000FF',
    border_width: border,    // 描边跟着字号缩放，保证压在画面上也看得清
    border_alpha: 1.0,
    background_color: '#00000000',
    background_alpha: 0.0,
    background_style: 0,
    background_round_radius: 0.0,
    background_width: 0.14,
    background_height: 0.14,
    background_horizontal_offset: 0.0,
    background_vertical_offset: 0.0,
    has_shadow: false,
    shadow_alpha: 0.0,
    shadow_angle: -45.0,
    shadow_color: '#000000FF',
    shadow_distance: 5.0,
    shadow_smoothing: 0.7,
    text_alignment: 1,
    vertical: false,
    fixed_width: -1.0,
    fixed_height: -1.0,
    letter_spacing: 0.0,
    line_feed: 1,
    line_spacing: 0.02,
    is_rich_text: false,
    use_effect_default_color: false,
  };
}

function clipTransform(y) {
  return {
    alpha: 1.0,
    flip: { horizontal: false, vertical: false },
    rotation: 0.0,
    scale: { x: 1.0, y: 1.0 },
    transform: { x: 0.0, y },
  };
}

function baseSegment(materialId, startSec, durSec, renderIndex) {
  return {
    id: uuid(),
    material_id: materialId,
    target_timerange: { start: us(startSec), duration: us(durSec) },
    source_timerange: { start: 0, duration: us(durSec) },
    speed: 1.0,
    volume: 1.0,
    extra_material_refs: [],
    clip: null,
    common_keyframes: [],
    keyframe_refs: [],
    visible: true,
    render_index: renderIndex,
    track_render_index: 0,
    hdr_settings: { intensity: 1.0, mode: 1, nits: 1000 },
    is_placeholder: false,
    is_tone_modify: false,
    intensifies_audio: false,
    last_nonzero_volume: 1.0,
    reverse: false,
    responsive_layout: {
      enable: false, horizontal_pos_layout: 0, size_layout: 0,
      target_follow: '', vertical_pos_layout: 0,
    },
    template_id: '',
    source: 'segmentsourcenormal',
    caption_info: null,
    cartoon: false,
    enable_adjust: true,
    enable_color_correct_adjust: false,
    enable_color_curves: true,
    enable_color_match_adjust: false,
    enable_color_wheels: true,
    enable_lut: true,
    enable_smart_color_adjust: false,
    uniform_scale: { on: true, value: 1.0 },
    raw_segment_id: '',
    group_id: '',
    has_audio: true,
  };
}

// ───────────────────────── 组装 draft_content ─────────────────────────

function skeleton({ name, canvas, durationSec, fps }) {
  const t = Math.floor(Date.now() / 1000);
  const platform = {
    app_id: 3704, app_source: 'lv', app_version: '5.9.0',
    device_id: '', hard_disk_id: '', mac_address: '', os: 'windows', os_version: '10.0',
  };
  return {
    id: uuid(),
    version: 360000,
    new_version: '90.0.0',
    name,
    duration: us(durationSec),
    fps: Number(fps) || 30.0,
    canvas_config: {
      height: Math.round(canvas.height),
      ratio: ratioOf(canvas.width, canvas.height),
      width: Math.round(canvas.width),
      background: null,
    },
    color_space: 0,
    create_time: t,
    update_time: t,
    cover: null,
    retouch_cover: null,
    static_cover_image_path: '',
    source: 'default',
    orientation: canvas.height > canvas.width ? 'portrait' : 'landscape',
    os: 'windows',
    platform,
    last_modified_platform: platform,
    free_render_index_mode_on: false,
    render_index_track_mode_on: false,
    group_container: null,
    mutable_config: {},
    relationships: [],
    lyrics_effects: [],
    time_marks: [],
    keyframe_graph_list: [],
    keyframes: {
      adjusts: [], audios: [], effects: [], filters: [], handwrites: [],
      stickers: [], texts: [], videos: [],
    },
    materials: {
      texts: [], videos: [], speeds: [],
      audios: [], stickers: [], images: [], canvases: [],
      material_animations: [], transitions: [], video_effects: [],
    },
    tracks: [],
    config: {
      adjust_max_index: 1, attachment_info: [], combination_max_index: 1, export_range: null,
      extract_audio_last_index: 1, lyrics_recognition_id: '', lyrics_sync: true, lyrics_taskinfo: [],
      maintrack_adsorb: true, material_save_mode: 0, multi_language_current: 'none',
      multi_language_list: [], multi_language_main: 'none', multi_language_mode: 'none',
      original_sound_last_index: 1, record_audio_last_index: 1, sticker_max_index: 1,
      subtitle_keywords: null, subtitle_recognition_id: '', subtitle_sync: true,
      subtitle_taskinfo: [], system_font_list: [], video_mute: false, zoom_info_params: null,
    },
    extra_info: null,
  };
}

function ratioOf(w, h) {
  const g = (a, b) => (b ? g(b, a % b) : a);
  const d = g(Math.round(w), Math.round(h)) || 1;
  return Math.round(w / d) + ':' + Math.round(h / d);
}

/**
 * 把画面顺序和字幕拼成一份草稿
 * @returns {{content:object, stats:{clips:number, texts:number, duration:number}}}
 */
export function buildDraft({ film, segments, name, canvas, fps, fontScale = 1, onWarn = () => {} }) {
  const shots = readShots(film, onWarn);
  if (!shots.length) throw new Error('film.html 里没有可用的视频片段');

  const canvasCfg = canvas || { width: 1280, height: 720 };
  const fontSize = fontSizeFor(canvasCfg, fontScale);
  const textY = textYFor(canvasCfg);
  // 长句按画幅断行：竖屏窄，每行字数少；避免一行字幕在画面下装不下
  const cpl = charsPerLine(canvasCfg);
  const total = shots.reduce((a, s) => Math.max(a, s.at + s.dur), 0);

  const doc = skeleton({ name, canvas: canvasCfg, durationSec: total, fps });
  const byFile = new Map();

  for (const s of shots) {
    let mat = byFile.get(s.file);
    if (!mat) {
      // 剪映草稿里已经带了素材时长和分辨率，直接用，省掉每个片段两次 ffprobe。
      // 一条 60 多个片段的草稿，这一下能省掉 100 多次 ffprobe 调用。
      let dur = Number(s.matDuration) || 0;
      let w = Number(s.matWidth) || 0;
      let h = Number(s.matHeight) || 0;
      if (!dur || !w || !h) {
        const probed = probeDuration(s.file) || 0;
        const meta = probeVideo(s.file) || {};
        dur = dur || probed;
        w = w || meta.width;
        h = h || meta.height;
      }
      mat = videoMaterial(s.file, dur || s.out || s.dur, w, h);
      byFile.set(s.file, mat);
      doc.materials.videos.push(mat);
    }

    const seg = baseSegment(mat.id, s.at, s.dur, 0);
    seg.source_timerange = { start: us(s.in), duration: us(s.dur * (s.speed || 1)) };
    seg.clip = clipTransform(0);
    seg.has_audio = true;

    // 变速要单独一条 speed 材质，否则剪映会当成 1 倍速
    if (s.speed && Math.abs(s.speed - 1) > 1e-3) {
      const sp = { id: uuid(), type: 'speed', mode: 0, speed: s.speed, curve_speed: null };
      doc.materials.speeds.push(sp);
      seg.speed = s.speed;
      seg.extra_material_refs.push(sp.id);
    }

    if (!doc.tracks.length) {
      doc.tracks.push({
        id: uuid(), type: 'video', flag: 0, attribute: 0,
        name: 'video', is_default_name: true, segments: [],
      });
    }
    doc.tracks[0].segments.push(seg);
  }

  // 文字轨：每条字幕一个文字材质；层叠顺序靠 render_index（大的在上）
  const textTrack = {
    id: uuid(), type: 'text', flag: 0, attribute: 0,
    name: '旁白字幕', is_default_name: false, segments: [],
  };

  const segs = (segments || [])
    .filter((x) => (x.text || '').trim())
    .map((x) => ({ text: String(x.text).trim(), start: Number(x.start) || 0, end: Number(x.end) || 0, overflow: !!x.overflow }))
    .filter((x) => x.end > x.start + 0.05)
    .sort((a, b) => a.start - b.start);
  const overflowCount = segs.filter((s) => s.overflow).length;

  for (const s of segs) {
    // 断行后的文本，range 长度也要跟着变（剪映按字符数算样式范围）
    const shown = wrapLine(s.text, cpl);
    const mat = textMaterial(shown, { size: fontSize });
    doc.materials.texts.push(mat);
    const seg = baseSegment(mat.id, s.start, s.end - s.start, 1);
    seg.clip = clipTransform(textY);
    seg.volume = 1.0;
    seg.has_audio = false;
    seg.source_timerange = { start: 0, duration: us(s.end - s.start) };
    textTrack.segments.push(seg);
  }
  if (textTrack.segments.length) doc.tracks.push(textTrack);

  // 只保留真正用到的材质分类，避免空数组让老版本困惑
  for (const k of Object.keys(doc.materials)) {
    if (!doc.materials[k].length) delete doc.materials[k];
  }

  return {
    content: doc,
    stats: {
      clips: doc.tracks[0] ? doc.tracks[0].segments.length : 0,
      texts: textTrack.segments.length,
      duration: total,
      fontSize,
      canvas: { width: Math.round(canvasCfg.width), height: Math.round(canvasCfg.height) },
      overflow: overflowCount,
    },
  };
}

// ───────────────────────── 落盘 + 登记 ─────────────────────────

function safeName(s) {
  return String(s || '草稿').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '草稿';
}

function uniqueDir(root, base) {
  let dir = path.join(root, base);
  let n = 2;
  while (fs.existsSync(dir)) dir = path.join(root, `${base} (${n++})`);
  return dir;
}

/** 试探目录能不能真写进去（Windows 上「能读」和「能写」经常不是一回事） */
function probeWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { ok: false, why: '建不了目录（' + (e.code || e.message) + '）' };
  }
  const probe = path.join(dir, '.vlog-write-test-' + process.pid + '.tmp');
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return { ok: true };
  } catch (e) {
    try { fs.unlinkSync(probe); } catch { /* 清不掉就算了 */ }
    return { ok: false, why: '目录存在但不能写（' + (e.code || e.message) + '）' };
  }
}

/**
 * 决定草稿到底写到哪个目录。
 *
 * 剪映的草稿根目录偶尔会不可写：改到了只读盘 / 网络盘掉线 / 安全软件拦 /
 * 索引里指到一个已经拔掉的移动硬盘。这些情况下草稿本身完全可用，
 * 不该整个导出失败——换个能写的位置写下去，再告诉用户怎么放进剪映。
 */
export function resolveExportRoot(store) {  const tried = [];
  const cands = [];
  if (store.root) cands.push({ dir: store.root, why: '剪映草稿根目录', primary: true });
  if (store.store && store.store !== store.root) {
    cands.push({ dir: store.store, why: '剪映草稿库目录', primary: true });
  }
  // 兜底：桌面/文档下建一个固定文件夹（一定存在、一定可写，用户也找得到）
  const home = os.homedir();
  for (const sub of [['Desktop', '桌面'], ['OneDrive/Desktop', 'OneDrive 桌面'], ['Documents', '文档']]) {
    cands.push({ dir: path.join(home, ...sub[0].split('/'), 'Vlog旁白草稿'), why: '兜底：' + sub[1], primary: false });
  }
  for (const c of cands) {
    const w = probeWritable(c.dir);
    tried.push({ path: c.dir, why: c.why, status: w.ok ? '✅ 可写' : w.why });
    if (w.ok) return { dir: c.dir, why: c.why, tried, fellBack: !c.primary };
  }
  return { dir: '', why: '', tried, fellBack: false };
}

function makeCover(file, inSec, canvas, out) {
  try {
    const w = Math.round(canvas.width);
    const h = Math.round(canvas.height);
    // 用程序解析到的 ffmpeg（包里自带的那份），不能写死 'ffmpeg'——
    // 对方机器没装 ffmpeg 时会抛错，封面就永远是空的
    execFileSync(ffmpegBin(), [
      '-y', '-loglevel', 'error',
      '-ss', String(inSec || 0), '-i', file, '-frames:v', '1',
      '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`,
      '-q:v', '3', out,
    ], { stdio: 'pipe' });
    return fs.existsSync(out) ? out : '';
  } catch { return ''; }
}

function metaInfo({ draftDir, name, draftId, durationSec, cover, createdUs }) {
  return {
    cloud_draft_cover: false,
    cloud_draft_sync: false,
    draft_cloud_last_action_download: false,
    draft_cloud_purchase_info: '',
    draft_cloud_template_id: '',
    draft_cloud_tutorial_info: '',
    draft_cloud_videocut_purchase_info: '',
    draft_cover: fwd(cover),
    draft_fold_path: fwd(draftDir),
    draft_id: draftId,
    draft_is_ai_shorts: false,
    draft_is_cloud_temp_draft: false,
    draft_is_infinite_canvas_draft: false,
    draft_is_invisible: false,
    draft_is_pippit_draft: false,
    draft_is_web_article_video: false,
    draft_json_file: fwd(draftDir) + '/draft_content.json',
    draft_name: name,
    draft_new_version: '',
    draft_root_path: fwd(path.dirname(draftDir)),
    draft_timeline_materials_size: us(durationSec),
    draft_type: '',
    draft_web_article_video_enter_from: '',
    pippit_avatar_url: '',
    pippit_extra_info: '',
    pippit_id: '',
    pippit_user_name: '',
    streaming_edit_draft_ready: true,
    tm_draft_cloud_completed: '',
    tm_draft_cloud_entry_id: -1,
    tm_draft_cloud_modified: 0,
    tm_draft_cloud_parent_entry_id: -1,
    tm_draft_cloud_space_id: -1,
    tm_draft_cloud_user_id: -1,
    tm_draft_create: createdUs,
    tm_draft_modified: createdUs,
    tm_draft_removed: 0,
    tm_duration: us(durationSec),
    draft_materials: [],
    draft_materials_copied_info: [],
    draft_segment_extra_info: [],
    draft_settings: '',
    draft_used_storage: 0,
    draft_enterprise_info: {
      draft_enterprise_extra: '', draft_enterprise_id: '',
      draft_enterprise_name: '', enterprise_department_name: '',
    },
  };
}

/** root_meta_info.json 里的一条（剪映首页列表项） */
function storeEntry(meta) {
  return {
    cloud_draft_cover: false,
    cloud_draft_sync: false,
    draft_cloud_last_action_download: false,
    draft_cloud_purchase_info: '',
    draft_cloud_template_id: '',
    draft_cloud_tutorial_info: '',
    draft_cloud_videocut_purchase_info: '',
    draft_cover: meta.draft_cover,
    draft_fold_path: meta.draft_fold_path,
    draft_id: meta.draft_id,
    draft_is_ai_shorts: false,
    draft_is_cloud_temp_draft: false,
    draft_is_infinite_canvas_draft: false,
    draft_is_invisible: false,
    draft_is_pippit_draft: false,
    draft_is_web_article_video: false,
    draft_json_file: meta.draft_json_file,
    draft_name: meta.draft_name,
    draft_new_version: '',
    draft_root_path: meta.draft_root_path,
    draft_timeline_materials_size: meta.draft_timeline_materials_size,
    draft_type: '',
    draft_web_article_video_enter_from: '',
    pippit_avatar_url: '',
    pippit_extra_info: '',
    pippit_id: '',
    pippit_user_name: '',
    streaming_edit_draft_ready: true,
    tm_draft_cloud_completed: '',
    tm_draft_cloud_entry_id: -1,
    tm_draft_cloud_modified: 0,
    tm_draft_cloud_parent_entry_id: -1,
    tm_draft_cloud_space_id: -1,
    tm_draft_cloud_user_id: -1,
    tm_draft_create: meta.tm_draft_create,
    tm_draft_modified: meta.tm_draft_modified,
    tm_draft_removed: 0,
    tm_duration: meta.tm_duration,
  };
}

/**
 * 基于剪映原草稿复制出新草稿，只加一条字幕轨。
 * 原草稿的视频轨、裁剪、变速、转场、特效、音频、画中画全部原样保留——
 * 回剪映后每一样都还能调，真正做到「只是多了字幕」。
 */
export function exportFromDraft({ sourceDir, segments, name, fontScale = 1, onWarn = () => {} }) {
  if (!sourceDir || !fs.existsSync(sourceDir)) throw new Error('源草稿不存在：' + sourceDir);
  const srcContent = path.join(sourceDir, 'draft_content.json');
  if (!fs.existsSync(srcContent)) throw new Error('源草稿没有 draft_content.json');
  const srcMeta = path.join(sourceDir, 'draft_meta_info.json');

  const store = findStore();
  if (!store.ok) throw new Error(store.error);

  // 草稿根目录可能不可写（只读盘 / 网络盘掉线 / 安全软件拦 / 盘符不存在），
  // 换一个能写的位置继续，别让整次导出白费
  const target = resolveExportRoot(store);
  if (!target.dir) {
    throw new Error('找不到能写入的位置，草稿没法落盘。试过：\n' +
      target.tried.map((t) => '  ✗ ' + t.path + '\n      ' + t.status).join('\n'));
  }

  // 先读源草稿：加密/损坏就在这里明确报错，别先建出一个空草稿目录
  const doc = readDraftDoc(sourceDir);

  const base = safeName(name || (path.basename(sourceDir) + ' · 加字幕'));
  const draftDir = uniqueDir(target.dir, base);
  fs.mkdirSync(draftDir, { recursive: true });

  // 1. 复制原草稿所有文件（draft_content / meta / 封面 / settings / 资源）
  for (const e of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (e.name === 'root_meta_info.json') continue;
    // 我们以前导入时留下的 film.html / subtitles.srt，不该带进新草稿
    if (e.name === 'film.html' || /^film-\d+\.bak\.html$/.test(e.name)) continue;
    if (e.name === 'subtitles.srt') continue;
    const from = path.join(sourceDir, e.name);
    const to = path.join(draftDir, e.name);
    if (e.isDirectory()) fs.cpSync(from, to, { recursive: true });
    else fs.copyFileSync(from, to);
  }

  // 2. 在副本的 draft_content.json 里追加字幕轨，其余字段一个不动
  const canvas = doc.canvas_config || { width: 1920, height: 1080 };
  const fontSize = fontSizeFor(canvas, fontScale);
  const textY = textYFor(canvas);
  const cpl = charsPerLine(canvas);

  doc.materials = doc.materials || {};
  doc.materials.texts = doc.materials.texts || [];
  doc.tracks = doc.tracks || [];

  // 保留原有文字轨（剪映原草稿已有的字幕/花字不删），我们的追加在最上层
  const maxRender = doc.tracks.reduce((a, t) => Math.max(a, Number(t.render_index) || 0), 0);
  const textTrack = {
    id: uuid(), type: 'text', flag: 0, attribute: 0,
    name: '旁白字幕', is_default_name: false, segments: [],
    render_index: maxRender + 1,
  };

  const segs = (segments || [])
    .filter((x) => (x.text || '').trim())
    .map((x) => ({ text: String(x.text).trim(), start: Number(x.start) || 0, end: Number(x.end) || 0, overflow: !!x.overflow }))
    .filter((x) => x.end > x.start + 0.05)
    .sort((a, b) => a.start - b.start);
  const overflowCount = segs.filter((s) => s.overflow).length;

  for (const s of segs) {
    const shown = wrapLine(s.text, cpl);
    const mat = textMaterial(shown, { size: fontSize });
    doc.materials.texts.push(mat);
    const seg = baseSegment(mat.id, s.start, s.end - s.start, 1);
    seg.clip = clipTransform(textY);
    seg.volume = 1.0;
    seg.has_audio = false;
    seg.source_timerange = { start: 0, duration: us(s.end - s.start) };
    textTrack.segments.push(seg);
  }
  if (textTrack.segments.length) doc.tracks.push(textTrack);
  doc.update_time = Math.floor(Date.now() / 1000);

  fs.writeFileSync(path.join(draftDir, 'draft_content.json'), JSON.stringify(doc, null, 2), 'utf8');

  // 3. meta：新 id / 名字 / 路径，时长和画布沿用原草稿
  const draftName = path.basename(draftDir);
  const draftId = doc.id || uuid();
  const createdUs = nowUs();
  const durationSec = (doc.duration || 0) / 1e6;
  let meta = {};
  if (fs.existsSync(srcMeta)) {
    try { meta = JSON.parse(fs.readFileSync(srcMeta, 'utf8')); } catch { /* 坏了就重建 */ }
  }
  meta.draft_id = draftId;
  meta.draft_name = draftName;
  meta.draft_fold_path = fwd(draftDir);
  meta.draft_json_file = fwd(draftDir) + '/draft_content.json';
  meta.draft_root_path = fwd(target.dir);
  meta.draft_cover = meta.draft_cover || fwd(path.join(draftDir, 'draft_cover.jpg'));
  meta.tm_draft_create = meta.tm_draft_create || createdUs;
  meta.tm_draft_modified = createdUs;
  meta.tm_duration = us(durationSec);
  meta.draft_timeline_materials_size = us(durationSec);
  fs.writeFileSync(path.join(draftDir, 'draft_meta_info.json'), JSON.stringify(meta, null, 2), 'utf8');

  // 4. 同一批字幕存一份 SRT（无标点、按画幅分行），可重新导入
  const srtPath = path.join(draftDir, 'subtitles.srt');
  fs.writeFileSync(srtPath, toSrt(segs, { charsPerLine: cpl }), 'utf8');

  // 5. 登记到草稿箱首页（失败不影响草稿本身可用）
  const indexed = registerDraft(store.meta, storeEntry(meta));

  return {
    ok: true,
    draftDir, draftName, draftId,
    store: store.store, root: target.dir,
    fellBack: target.fellBack,
    source: fwd(sourceDir),
    stats: {
      clips: (doc.tracks || []).filter((t) => t.type === 'video').reduce((a, t) => a + t.segments.length, 0),
      texts: textTrack.segments.length,
      duration: durationSec,
      fontSize,
      canvas: { width: Math.round(canvas.width), height: Math.round(canvas.height) },
      kept: '原草稿的视频轨/剪辑/特效/变速/音频全部保留',
      overflow: overflowCount,
    },
    registered: indexed.ok,
    backup: indexed.backup,
    registeredError: indexed.error || '',
    warning: (function () {
      const parts = [];
      if (!indexed.ok) {
        parts.push('草稿文件已生成在 ' + draftDir + '，但没能登记到剪映首页（' + (indexed.error || '未知原因') + '）。' +
          '打开剪映如果没在首页看到它：点首页「导入」→ 选这个文件夹；' +
          '或把整个文件夹复制到 ' + (store.root || store.store) + ' 下再重启剪映。');
      }
      if (target.fellBack) {
        parts.push('剪映的草稿目录 ' + (store.root || store.store) + ' 现在写不进去，草稿临时写到了 ' + target.dir +
          '。放进剪映的办法同上。');
      }
      if (overflowCount) {
        parts.push('有 ' + overflowCount + ' 条字幕的配音会超出画面（句子太多/太长），剪映里 AI 配音会念到画面外，建议删掉几句或缩短文案。');
      }
      if (store.running) {
        parts.push('剪映正开着：它退出时可能覆盖首页索引，建议先关掉剪映再导出。');
      }
      return parts.join(' ');
    })(),
  };
}

/**
 * 导出草稿到剪映草稿箱
 * @param {object} o
 * @param {string} o.film film.html 路径
 * @param {Array}  o.segments [{text,start,end}]
 * @param {string} [o.name] 草稿名
 * @param {object} [o.canvas] {width,height}
 * @param {string} [o.ratio] 比例 id（如 9:16），给了就用预设分辨率覆盖 canvas
 * @param {number} [o.fontScale] 字号倍率（1 = 标准）
 */
export function exportToJianying({ film, segments, name, canvas, ratio, fontScale = 1, fps = 30 }) {
  const store = findStore();
  if (!store.ok) throw new Error(store.error);

  // 草稿根目录可能不可写（只读盘 / 网络盘掉线 / 安全软件拦 / 盘符不存在），
  // 换一个能写的位置继续，别让整次导出白费
  const target = resolveExportRoot(store);
  if (!target.dir) {
    throw new Error('找不到能写入的位置，草稿没法落盘。试过：\n' +
      target.tried.map((t) => '  ✗ ' + t.path + '\n      ' + t.status).join('\n'));
  }

  // 比例优先：选了比例就用预设分辨率，没选则用传进来的 canvas / 配置里的 stage
  const canvasCfg = ratio ? ratioPreset(ratio) : (canvas || { width: 1280, height: 720 });
  const srtCpl = charsPerLine(canvasCfg);

  const base = safeName(name || (path.basename(path.dirname(film)) + ' · 旁白'));
  const draftDir = uniqueDir(target.dir, base);
  fs.mkdirSync(draftDir, { recursive: true });

  const draftName = path.basename(draftDir);
  const built = buildDraft({ film, segments, name: draftName, canvas: canvasCfg, fps, fontScale });
  const { content, stats } = built;

  const createdUs = nowUs();
  const draftId = content.id;

  fs.writeFileSync(path.join(draftDir, 'draft_content.json'), JSON.stringify(content, null, 2), 'utf8');

  const firstMat = content.materials.videos && content.materials.videos[0];
  const firstSeg = content.tracks[0] && content.tracks[0].segments[0];
  const cover = makeCover(
    (firstMat && firstMat.path) || '',
    ((firstSeg && firstSeg.source_timerange && firstSeg.source_timerange.start) || 0) / 1e6,
    canvasCfg,
    path.join(draftDir, 'draft_cover.jpg'));

  const meta = metaInfo({
    draftDir, name: draftName, draftId,
    durationSec: stats.duration, cover, createdUs,
  });
  meta.draft_root_path = fwd(target.dir);
  fs.writeFileSync(path.join(draftDir, 'draft_meta_info.json'), JSON.stringify(meta, null, 2), 'utf8');

  const sec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(draftDir, 'draft_settings'),
    '[General]\r\n' +
    `draft_create_time=${sec}\r\n` +
    `draft_last_edit_time=${sec}\r\n` +
    'real_edit_seconds=0\r\nreal_edit_keys=1\r\ncloud_last_modify_platform=windows\r\n', 'utf8');

  // 同一批字幕再存一份 SRT，万一草稿被剪映改动，还能重新导入
  const srtPath = path.join(draftDir, 'subtitles.srt');
  fs.writeFileSync(srtPath,
    toSrt(segments.filter((s) => (s.text || '').trim()), { charsPerLine: srtCpl }), 'utf8');

  // 登记进首页索引（用户说的“草稿排序文件”）。失败不影响草稿本身可用。
  const indexed = registerDraft(store.meta, storeEntry(meta));

  return {
    ok: true,
    draftDir,
    draftName,
    draftId,
    store: store.store,
    root: target.dir,
    fellBack: target.fellBack,
    files: [
      { kind: 'draft', file: path.join(draftDir, 'draft_content.json'), label: '剪映草稿时间轴' },
      { kind: 'srt', file: srtPath, label: '字幕文件（可重复导入）' },
      { kind: 'cover', file: cover, label: '封面' },
    ],
    stats,
    registered: indexed.ok,
    backup: indexed.backup,
    registeredError: indexed.error || '',
    warning: (function () {
      const parts = [];
      if (!indexed.ok) {
        parts.push('草稿文件已生成在 ' + draftDir + '，但没能登记到剪映首页（' + (indexed.error || '未知原因') + '）。' +
          '打开剪映如果没在首页看到它：点首页「导入」→ 选这个文件夹；' +
          '或把整个文件夹复制到 ' + (store.root || store.store) + ' 下再重启剪映。');
      }
      if (target.fellBack) {
        parts.push('剪映的草稿目录 ' + (store.root || store.store) + ' 现在写不进去，草稿临时写到了 ' + target.dir +
          '。放进剪映的办法同上：导入这个文件夹，或整目录复制到草稿目录。');
      }
      if (stats.overflow) {
        parts.push('有 ' + stats.overflow + ' 条字幕的配音会超出画面，剪映里 AI 配音会念到画面外，建议删句或缩短文案。');
      }
      if (store.running) {
        parts.push('剪映正开着：它退出时可能覆盖首页索引，建议先关掉剪映再导出。');
      }
      return parts.join(' ');
    })(),
  };
}

/**
 * 把新草稿登记进剪映首页索引（root_meta_info.json）。
 *
 * **这一步永远不该让导出失败**：草稿文件已经写到盘上了，索引只是让它在剪映
 * 首页自动出现。新版剪映的索引有可能换成加密格式，或者干脆没有这个文件，
 * 那种情况下原文件不能乱覆盖（会破坏剪映自己的数据），只回报原因、
 * 让用户用「导入草稿」把文件夹打开。
 */
function registerDraft(metaPath, entry) {
  let raw = '';
  let exists = false;
  try {
    exists = fs.existsSync(metaPath);
    if (exists) raw = fs.readFileSync(metaPath, 'utf8');
  } catch (e) {
    return { ok: false, backup: '', error: '索引文件读不了（' + (e.code || e.message) + '）' };
  }

  let d = null;
  if (raw.trim()) {
    try { d = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { d = null; }
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      return {
        ok: false, backup: '',
        error: '剪映索引 root_meta_info.json 不是能识别的格式（新版剪映可能加密了），已跳过登记，没动这个文件',
      };
    }
  }

  // 备份原索引（只有能解析时才备份，免得把加密文件复制一堆）
  let backupPath = '';
  try {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const backup = path.join(path.dirname(metaPath), `root_meta_info.backup-${stamp}.json`);
    if (!fs.existsSync(backup)) { fs.writeFileSync(backup, raw, 'utf8'); backupPath = backup; }
  } catch { /* 备份失败也继续，至少让草稿能用 */ }

  if (!d) {
    // 索引不存在：建一个最小的（这是正常情况，便携版/首次使用）
    d = { all_draft_store: [], draft_ids: 0, root_path: fwd(path.dirname(entry.draft_fold_path)) };
  }
  const list = Array.isArray(d.all_draft_store) ? d.all_draft_store : [];
  d.all_draft_store = [entry, ...list.filter((e) => e && e.draft_id !== entry.draft_id)];
  d.draft_ids = d.all_draft_store.length;
  if (!d.root_path) d.root_path = fwd(path.dirname(entry.draft_fold_path));

  try {
    fs.writeFileSync(metaPath, JSON.stringify(d, null, 2), 'utf8');
    return { ok: true, backup: backupPath, error: '' };
  } catch (e) {
    return { ok: false, backup: backupPath, error: '索引写不进去（' + (e.code || e.message) + '）' };
  }
}

// ───────────────────────── 明文收集器（读加密草稿） ─────────────────────────

/** 收集器 exe 的位置：程序旁边 tools/ 下，或项目 vendor/ 下 */
export function collectorPath() {
  const cands = [
    path.join(path.dirname(process.execPath), 'tools', 'JYDraftCollector.exe'),
    path.join(process.cwd(), 'dist', 'tools', 'JYDraftCollector.exe'),
    path.join(process.cwd(), 'vendor', 'JYDraftCollector.exe'),
  ];
  // 源码运行时（process.execPath 是 node.exe）再补一条项目内路径
  cands.push(path.join(process.cwd(), '..', 'vendor', 'JYDraftCollector.exe'));
  return cands.find((p) => fs.existsSync(p)) || '';
}

/** 收集器是否在运行 */
export function collectorRunning() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq JYDraftCollector.exe'], {
      stdio: 'pipe', windowsHide: true,
    }).toString('latin1');
    return /JYDraftCollector\.exe/i.test(out);
  } catch { return false; }
}

/** 启动收集器（独立窗口，用户能看见它收了什么） */
export function startCollector() {
  const exe = collectorPath();
  if (!exe) return { ok: false, error: '没找到 JYDraftCollector.exe（应在程序旁边的 tools 目录）' };
  if (collectorRunning()) return { ok: true, already: true, exe };
  try {
    execFileSync('cmd', ['/c', 'start', '', exe], { stdio: 'ignore', windowsHide: true });
    return { ok: true, exe };
  } catch (e) {
    return { ok: false, error: '启动失败：' + e.message + '（可以右键以管理员身份运行）' };
  }
}

/** 打开剪映（没有就返回 false） */
export function openJianying() {
  const s = findStore();
  if (!s.app) return false;
  execFileSync('cmd', ['/c', 'start', '', s.app], { stdio: 'ignore', windowsHide: true });
  return true;
}
