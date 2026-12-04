/**
 * core — 旁白生成的全部逻辑（不含界面、不含命令行）
 *
 * 命令行 narrate.mjs 和界面 server.mjs 都调这里，所以两边行为永远一致。
 * 想改提示词、抽帧策略、时间轴算法，都在这一个文件里改。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildSystem, normalizeStyle } from './style.mjs';

// ffmpeg 位置在运行时解析，方便 exe 旁边放一份、或用环境变量指定
let ffmpegPath = '';
let ffprobePath = '';

export function setFfmpeg(ffmpeg, ffprobe) {
  if (ffmpeg) ffmpegPath = ffmpeg;
  if (ffprobe) ffprobePath = ffprobe;
}

const FFMPEG = () => ffmpegPath || process.env.FFMPEG || 'ffmpeg';

/** 给别的模块用：当前解析到的 ffmpeg 可执行文件 */
export function ffmpegBin() { return FFMPEG(); }
const FFPROBE = () => ffprobePath || process.env.FFPROBE || 'ffprobe';

// ───────────────────────── film.html 解析 ─────────────────────────

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export function parseClips(html) {
  const clips = [];
  const tagRe = /<(video|iframe|audio)\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(html))) {
    const tag = m[1].toLowerCase();
    const attrs = {};
    const aRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let a;
    while ((a = aRe.exec(m[2]))) {
      attrs[a[1].toLowerCase()] = decode(a[3] !== undefined ? a[3] : a[4]);
    }
    if (attrs.src) clips.push({ tag, ...attrs });
  }
  return clips;
}

export function checkFfmpeg() {
  // ffmpeg 和 ffprobe 必须成套：只有 ffmpeg 时抽帧能用、但时长/分辨率会静默变成 0，
  // 字幕时间就全错了。所以两个都验，缺一个就明确报不可用。
  try {
    execFileSync(FFMPEG(), ['-version'], { stdio: 'pipe' });
  } catch { return false; }
  try {
    execFileSync(FFPROBE(), ['-version'], { stdio: 'pipe' });
  } catch { return false; }
  return true;
}

export function probeDuration(file) {
  try {
    const out = execFileSync(FFPROBE(), ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
    return parseFloat(out.trim()) || 0;
  } catch { return 0; }
}

export function probeVideo(file) {
  try {
    const out = execFileSync(FFPROBE(), ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', file],
    { encoding: 'utf8' });
    const s = (JSON.parse(out).streams || [])[0] || {};
    const [n, d] = String(s.r_frame_rate || '30/1').split('/').map(Number);
    return { width: s.width || 0, height: s.height || 0, fps: d ? n / d : 30 };
  } catch { return { width: 0, height: 0, fps: 30 }; }
}

/** 读出 film.html 里所有 <video> 片段 */
export function readShots(filmPath, onWarn = () => {}) {
  const html = fs.readFileSync(filmPath, 'utf8');
  const shots = [];
  const dir = path.dirname(filmPath);

  for (const c of parseClips(html)) {
    if (c.tag !== 'video') continue;
    if (c.disabled !== undefined) continue;

    const [rel, frag] = c.src.split('#');
    const file = path.resolve(dir, rel);
    if (!fs.existsSync(file)) { onWarn(`跳过不存在的文件：${rel}`); continue; }

    let inS = 0, outS = 0;
    const mt = /t=([\d.]+)(?:,([\d.]+))?/.exec(frag || '');
    if (mt) {
      inS = parseFloat(mt[1]);
      outS = mt[2] ? parseFloat(mt[2]) : 0;
    }
    const total = probeDuration(file);
    if (!outS) outS = total;
    if (!total && !mt) { onWarn(`读不出时长：${rel}`); continue; }

    const speed = parseFloat(c.speed || '1') || 1;
    const dur = Math.max(0, (outS - inS) / speed);
    if (dur <= 0.1) continue;

    shots.push({ file, rel, in: inS, out: outS, dur, at: parseFloat(c.at || '0'), speed });
  }
  return shots.sort((a, b) => a.at - b.at);
}

/** 首尾相接的片段串成「连续段」：字幕可跨段内剪切点，不跨段间空档 */
export function buildSequences(shots, gapTol = 0.08) {
  const seqs = [];
  let cur = null;
  for (const s of shots) {
    const end = s.at + s.dur;
    if (cur && Math.abs(s.at - cur.end) <= gapTol) {
      cur.segs.push(s);
      cur.end = Math.max(cur.end, end);
    } else {
      cur = { start: s.at, end, segs: [s] };
      seqs.push(cur);
    }
  }
  return seqs;
}

/** 窗口按连续段切，完全不管素材文件边界 */
export function windowsOf(seq, winSec) {
  const total = seq.end - seq.start;
  const n = Math.max(1, Math.ceil(total / winSec - 1e-6));
  const w = total / n;
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = seq.start + i * w;
    const b = i === n - 1 ? seq.end : a + w;
    out.push({ start: a, end: b, dur: b - a, segs: seq.segs });
  }
  return out;
}

export function segmentAt(win, t) {
  for (const s of win.segs) {
    if (t >= s.at - 1e-6 && t < s.at + s.dur - 1e-6) return s;
  }
  return win.segs[win.segs.length - 1];
}

export function cutsInside(win) {
  return win.segs.filter((s) => s.at > win.start + 0.001 && s.at < win.end - 0.001).length;
}

/** 帧数按各镜头时长分配，每镜至少 1 帧——跨剪切点时两侧都看得到 */
export function sampleTimes(win, count) {
  const parts = [];
  for (const s of win.segs) {
    const t0 = Math.max(win.start, s.at);
    const t1 = Math.min(win.end, s.at + s.dur);
    if (t1 - t0 > 0.02) parts.push({ seg: s, t0, t1 });
  }
  if (!parts.length) return [];

  if (count < parts.length) {
    const times = [];
    for (let i = 0; i < count; i++) {
      const t = win.start + ((i + 0.5) * win.dur) / count;
      times.push({ t, seg: segmentAt(win, t) });
    }
    return times.sort((a, b) => a.t - b.t);
  }

  const alloc = parts.map(() => 1);
  const left = count - parts.length;
  if (left > 0) {
    const weights = parts.map((p) => p.t1 - p.t0);
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    const raw = weights.map((w) => (left * w) / totalW);
    let used = 0;
    raw.forEach((r, i) => { const b = Math.floor(r); alloc[i] += b; used += b; });
    const rem = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac);
    let extra = left - used;
    for (let k = 0; k < rem.length && extra > 0; k++, extra--) alloc[rem[k].i]++;
  }

  const times = [];
  parts.forEach((p, i) => {
    const span = p.t1 - p.t0;
    for (let k = 0; k < alloc[i]; k++) {
      times.push({ t: p.t0 + ((k + 0.5) * span) / alloc[i], seg: p.seg });
    }
  });
  return times.sort((a, b) => a.t - b.t);
}

export function grabFrames(win, count, dir, scale = 512) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));

  const files = [];
  const picks = sampleTimes(win, count);
  picks.forEach(({ t, seg }, i) => {
    const pos = Math.max(0, seg.in + (t - seg.at) * seg.speed);
    const out = path.join(dir, `f${String(i + 1).padStart(2, '0')}.jpg`);
    execFileSync(FFMPEG(), [
      '-y', '-loglevel', 'error',
      '-ss', pos.toFixed(3), '-i', seg.file,
      '-frames:v', '1', '-vf', `scale=${scale}:-2`, '-q:v', '6', out,
    ], { stdio: 'pipe' });
    if (fs.existsSync(out)) files.push(out);
  });
  return files;
}

// ───────────────────────── 提示词 ─────────────────────────

export function buildPrompt(win, idx, total, frameCount, ctx = {}) {
  const cuts = cutsInside(win);
  // 按「值得说的瞬间」估句数，上限明显低于旧版（旧版 dur/1.8 → 20秒给11句，逼模型凑数）
  const typical = Math.max(1, Math.round(win.dur / 5));
  const maxLines = Math.max(1, Math.ceil(win.dur / 3.5));

  const shotLine = cuts === 0
    ? `这段 ${win.dur.toFixed(1)} 秒是一个连续镜头。`
    : `这段 ${win.dur.toFixed(1)} 秒里有 ${cuts} 个剪切点（共 ${cuts + 1} 个镜头），附的画面按时间顺序，剪切点两侧都在里面。`;

  // 位置感：模型是按窗口逐个叫的，互相看不见。不告诉它「你在片子的哪一段」，
  // 它就会每段都重说开场白、每段都收尾一次、口头禅每段刷一遍。
  const isFirst = ctx.first !== undefined ? !!ctx.first : idx === 0;
  const isLast = ctx.last !== undefined ? !!ctx.last : idx === total - 1;
  const prev = Array.isArray(ctx.prevLines) ? ctx.prevLines.filter(Boolean).slice(-3) : [];
  const openers = Array.isArray(ctx.usedOpeners) ? ctx.usedOpeners.filter(Boolean).slice(-8) : [];

  const posLine = [];
  posLine.push(isFirst
    ? `- 这是**全片第一段**：第一句用这个风格规定的开场白。`
    : `- 这**不是全片第一段**（前面已经说过话了）：不要再开场、不要再自我介绍，直接接着往下说。`);
  posLine.push(isLast
    ? `- 这是**全片最后一段**：最后一句按风格收尾。`
    : `- 这**不是最后一段**：不要收尾、不要说"回见""干活去了""我去了"这类结束语，后面还有画面。`);

  // 前文去重：这是「重复率高」最有效的一招——把刚说过的话摆给它看
  const prevBlock = [];
  if (prev.length) {
    prevBlock.push('');
    prevBlock.push(`前面几个镜头你刚说过（同一部片子，别重复）：`);
    for (const p of prev) prevBlock.push(`  「${p}」`);
    prevBlock.push(`- 顺着往下说，但不要重复上面的意思、句式和口头禅；同一个词、同一个比喻不要再用第二次。`);
    if (openers.length) {
      prevBlock.push(`- 这些起头方式已经用过了，换个说法：${openers.map((o) => `「${o}」`).join('、')}`);
    }
  }

  return [
    `这是 vlog 的第 ${idx + 1}/${total} 个片段。${shotLine}附了 ${frameCount} 张按时间顺序抽取的画面。`,
    ``,
    `请为这段画面写旁白。要求：`,
    ...posLine,
    ...prevBlock,
    `- **不用把整段都配上字幕**。真人剪 vlog 不会每分每秒都在说话：有值得说的就说，平淡的风景、走路、转场、空镜可以留白不写。宁可少写，也不要硬凑。`,
    `- 句数按画面信息量自己定：这段 ${win.dur.toFixed(1)} 秒通常 ${typical} 句左右就够了，最多 ${maxLines} 句。真的没什么可说就只写 1 句。`,
    `- 每句朗读约 2–4 秒（约 8–16 个汉字，**最多 16 字**）。句子之间要自然停顿，不要连成一片。`,
    `- 这些字幕会拿去剪映做 AI 配音：一句太长配音会念不完、画面结束了声音还没停。宁可拆成两句短句，也别写长句。`,
    `- 一句只说一个完整意思，长想法拆成两三句短句——vlog 字幕靠换行和分句制造节奏，不靠标点，短句比长句更像真人说话。`,
    `- 字幕总时长只占片段的一部分就对了——剩下的时间留给画面本身，这是正常的，不要为了填满时长而加句子。`,
    cuts > 0
      ? `- 一句话可以跨过剪切点，盖住前后两个镜头。如果它们讲的是同一件事、同一个动作的延续，就合成一句，不要为了对齐剪切点把句子切断。`
      : `- 这一镜里可以写一句，也可以只写一句短的，按画面信息量决定。`,
    `- 只描述画面里能看到、或能从画面合理推断的内容，不要编造具体人名、地名、数字。`,
    `- 不要写"画面中""我们可以看到"这类解说腔，像人自己回想这段经历时说的话。`,
    `- 不要加序号、不要加引号、不要解释你的思路。`,
    ``,
    `只输出 JSON，格式：{"lines":["第一句","第二句"]}`,
  ].join('\n');
}

// ───────────────────────── 模型 ─────────────────────────

export function apiKeyOf(cfg) {
  const api = cfg.api || {};
  const envName = api.apiKeyEnv || 'OPENAI_API_KEY';
  return { name: envName, value: process.env[envName] || '' };
}

// 把用户填的接口地址规整成真正的请求地址。
// 宽松处理：末尾多写一个 /chat/completions 也不会拼两次（这是最常见的 404 原因）。
export function endpointOf(baseUrl) {
  let b = String(baseUrl || 'https://api.openai.com/v1').trim().replace(/\s+/g, '');
  b = b.replace(/\/+$/, '');
  b = b.replace(/\/chat\/completions$/i, '');
  b = b.replace(/\/+$/, '');
  return b + '/chat/completions';
}

/**
 * 思考型模型适配。
 * 这些模型默认/强制开启 thinking，会把 max_tokens 吃在思考上，正文为空（finish_reason=length）。
 * 这里在请求体里关思考；GLM-5.3 系列官方不允许关，只能把 reasoning_effort 降到 low。
 */
export function thinkingOptions(model) {
  const m = String(model || '').toLowerCase().replace(/[\s_]/g, '');
  if (!m) return { fields: {}, reason: '' };
  // GLM-5.3 / 5.3-Flash / 5.3-FlashX：thinking 强制开启，传 disabled 会报错，只能降档
  if (/glm-5\.3/.test(m)) return { fields: { reasoning_effort: 'low' }, reason: 'GLM-5.3 强制思考，已降到 low' };
  // 其他能关思考的模型
  if (/glm-5|glm-4\.[567]|kimi-k2\.7|kimi-k3|deepseek|qwq|o[134]/.test(m)) {
    return { fields: { thinking: { type: 'disabled' } }, reason: '已关闭思考' };
  }
  return { fields: {}, reason: '' };
}

export async function callModel({ cfg, style, prompt, frames, apiKeyOverride, fetchImpl = fetch, onLog = () => {} }) {
  const api = cfg.api || {};
  const { name, value: envKey } = apiKeyOf(cfg);
  const key = apiKeyOverride || envKey;
  if (!key) throw new Error(`缺少 API Key：请在右侧「API Key」里填一次，或设置环境变量 ${name}`);

  const content = [{ type: 'text', text: prompt }];
  for (const p of frames) {
    content.push({
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,' + fs.readFileSync(p).toString('base64') },
    });
  }

  const url = endpointOf(api.baseUrl);
  const model = api.model || 'gpt-4o-mini';
  const think = thinkingOptions(model);
  // 思考模型需要更多输出额度：思考先吃掉一部分，正文才写得出来
  const isThinker = !!(think.reason);
  const baseTokens = Math.max(Number(api.maxTokens) || 1200, isThinker ? 4000 : 0);

  const makeBody = (maxTokens) => JSON.stringify({
    model,
    messages: [
      { role: 'system', content: buildSystem(style) },
      { role: 'user', content },
    ],
    temperature: api.temperature ?? 0.8,
    max_tokens: maxTokens,
    ...think.fields,
  });

  // 限流识别：HTTP 429，或厂商在 200/400 体里塞的 code 1305/1302 等
  // 智谱免费模型高峰期实测 5 次挂 4 次，必须退避重试，否则窗口直接丢
  const isRateLimit = (status, text) => {
    if (status === 429 || status === 503) return true;
    return /1305|1302|1301|\b429\b|rate.?limit|too many requests|访问量过大|请求过于频繁|稍后再试|当前繁忙|并发.*(上限|限制)/i.test(text);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 发一次请求，遇到限流就指数退避重试（最多 5 次，累计约 30 秒）
  const post = async (maxTokens) => {
    let lastErr = '';
    const MAX_TRIES = 5;
    for (let t = 0; t < MAX_TRIES; t++) {
      let res, text = '';
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
          body: makeBody(maxTokens),
        });
        text = await res.text();
      } catch (e) {
        lastErr = String(e.message || e);
        if (t === MAX_TRIES - 1) break;
        await sleep(800);
        continue;
      }
      if (res.ok) {
        if (t > 0) onLog(`接口限流，等待后重试成功（第 ${t + 1} 次）`);
        return { res, text };
      }
      if (!isRateLimit(res.status, text)) {
        let hint = '';
        if (res.status === 404) hint = '（接口地址不对：一般只填到 /v4 或 /v1，程序会自己补 /chat/completions）';
        else if (res.status === 401 || res.status === 403) hint = '（Key 无效或没有权限）';
        else if (res.status === 400) hint = `（模型名「${model}」可能不存在，或不支持图片输入）`;
        throw new Error(`API ${res.status}${hint}：${text.slice(0, 300)}`);
      }
      lastErr = text.slice(0, 200);
      if (t === MAX_TRIES - 1) break;
      const wait = Math.min(8000, 1000 * Math.pow(2, t));
      onLog(`接口限流（HTTP ${res.status}），${(wait / 1000).toFixed(0)} 秒后重试 ${t + 1}/${MAX_TRIES - 1}`);
      await sleep(wait);
    }
    throw new Error(`接口持续限流（重试 ${MAX_TRIES} 次仍失败）：${lastErr}。可换免费模型，或稍后再试。`);
  };

  const first = await post(baseTokens);
  let json;
  try { json = JSON.parse(first.text); } catch { json = null; }
  let pick = readMessage(json);

  // 思考型模型会把额度先花在思考上，正文为空。放大额度重试一次再放弃
  if (!pick.text) {
    const retryTokens = Math.max(baseTokens * 4, 4000);
    try {
      const r2 = await post(retryTokens);
      const p2 = readMessage(JSON.parse(r2.text));
      if (p2.text) pick = { ...p2, retried: retryTokens };
    } catch { /* 重试失败就按第一次的结果报错 */ }
  }

  if (!pick.text) {
    const bits = [];
    if (pick.finish) bits.push('finish_reason=' + pick.finish);
    if (pick.reasoning) bits.push('只返回了 ' + pick.reasoning.length + ' 字思考过程，正文为空');
    const why = bits.length ? '（' + bits.join('，') + '）' : '';
    const tail = pick.reasoning
      ? '。思考过程开头：' + pick.reasoning.slice(0, 100)
      : '。原始返回开头：' + JSON.stringify(pick.raw || json || '').slice(0, 200);
    const advice = /glm-5\.3/i.test(model)
      ? 'GLM-5.3 系列是强制思考模型，不碰它最容易出这种问题：' +
        '换成 glm-4.6v-flash / glm-4v-flash（免费、不思考、看图写句子正合适）。'
      : '多半是输出额度被思考过程吃掉，或这个模型不支持图片输入：' +
        '换成 glm-4v-flash / glm-4.6v-flash 这类视觉模型再试。';
    throw new Error(`模型返回空正文${why}${tail}。${advice}`);
  }
  return pick.text;
}

// 思考模型偶尔把「分析画面」当成正文吐出来，这些不是旁白，必须丢掉
const ANALYSIS_RE = /^\s*(let\s+me\s+(analyze|think)|frame\s*\d|shot\s*\d|image\s*\d|(the\s+)?video\s+shows|based\s+on\s+the\s+(frames|images)|step\s*\d|analysis\s*:)/i;

/** 从响应里取出正文；思考型模型正文可能为空，退而取 reasoning 里的 JSON */
function readMessage(j) {
  const ch = (j && j.choices && j.choices[0]) || {};
  const msg = ch.message || {};
  let text = msg.content;
  if (Array.isArray(text)) {
    text = text.map((c) => (typeof c === 'string' ? c : (c && c.text) || '')).join('');
  }
  text = String(text || '');
  const reasoning = String(msg.reasoning_content || msg.reasoning || '');
  if (!text.trim() && reasoning) {
    const picked = jsonSlice(reasoning);
    if (picked) text = picked;
  }
  return { text: text.trim(), reasoning, finish: ch.finish_reason || '', raw: j };
}

function jsonSlice(s) {
  const t = String(s || '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a && t.slice(a, b).includes('lines')) return t.slice(a, b + 1);
  const c = t.indexOf('[');
  const d = t.lastIndexOf(']');
  if (c >= 0 && d > c) return t.slice(c, d + 1);
  return '';
}

export function parseLines(raw, win) {
  let s = String(raw).trim();
  s = s.replace(/^```(?:json)?/m, '').replace(/```$/m, '').trim();
  const i = s.indexOf('{'), k = s.lastIndexOf('}');
  if (i >= 0 && k > i) s = s.slice(i, k + 1);

  let arr = null;
  try {
    const j = JSON.parse(s);
    arr = pickArray(j);
  } catch {
    // 不是 JSON：按行切，再把一行里的多句拆开
    arr = s.split(/\n+/);
  }
  if (!arr) return [];

  const out = [];
  for (const item of arr) {
    const one = typeof item === 'string' ? item : (item && (item.text || item.line || item.content || ''));
    String(one || '')
      .split(/\n+/)
      .forEach((chunk) => {
        chunk
          .replace(/^\s*[-*\d.、）)]+\s*/, '')
          .replace(/^["'「『]|["'】』]$/g, '')
          .split(/(?<=[。！？])/)
          .map((x) => x.trim())
          .filter((x) => x.length > 1 && !ANALYSIS_RE.test(x))
          .forEach((x) => out.push(x));
      });
  }

  return out.slice(0, Math.max(1, Math.ceil(win.dur / 1.6)));
}

/** 不管模型用什么键名，尽量把句子数组捞出来 */
function pickArray(j) {
  if (Array.isArray(j)) return j;
  if (!j || typeof j !== 'object') return null;
  const direct = ['lines', 'narration', 'voiceover', 'script', 'subtitles', 'texts', 'sentences'];
  for (const k of direct) {
    const v = j[k];
    if (Array.isArray(v)) return v;
    if (typeof v === 'string' && v.trim()) return v.split(/\n+/);
  }
  // 兜底：对象里只有一个数组字段时，就用它
  const arrays = Object.values(j).filter(Array.isArray);
  if (arrays.length === 1) return arrays[0];
  return null;
}

/** 太短的句子并到前一句，避免字幕一闪而过 */
export function coalesce(lines, minChars = 5) {
  const out = [];
  for (const l of lines) {
    const prev = out[out.length - 1];
    if (prev && l.length <= minChars) {
      const joiner = /[。！？，、；]$/.test(prev) ? '' : '，';
      out[out.length - 1] = prev + joiner + l;
    } else {
      out.push(l);
    }
  }
  return out;
}

/**
 * 字幕按「配音时长」铺进窗口——字幕最终要拿去剪映 AI 配音，时长必须 ≥ 配音所需，
 * 否则会出现声音重叠（下一句配音被拖到画面外）或画面结束音频没结束。
 *
 * 规则：
 * - 语速按 3.6 字/秒（剪映 AI 配音偏慢，留余量），单句至少 1.8 秒
 * - 句间停顿 0.5–0.8 秒，给配音尾音留够空间，杜绝重叠
 * - 末句 end 不越过窗口末尾（留 0.3 秒缓冲），音频不会被画面掐断
 * - 句子太多塞不下时，**不压缩朗读时长**（一压就重叠），先压句间停顿到 0.3 秒，
 *   仍放不下就让最后几句溢出——溢出的段会带 overflow 标记，导出时提示用户删句
 *
 * 每段带 win 标记（窗口区间），供前端按「窗口是否已生成」算覆盖率，
 * 这样留白不会被误判成「没生成完」。
 */
export function distribute(lines, start, dur, opts = {}) {
  if (!lines.length) return [];
  const charsPerSec = Number(opts.charsPerSec) || 3.6;     // 配音慢，留余量
  const minSpeak = Number(opts.minSpeak) || 1.8;           // 短句也够念完
  const maxSpeak = Number(opts.maxSpeak) || 5.0;
  const tailGuard = Number(opts.tailGuard) || 0.3;         // 末句离画面末尾的缓冲

  // 每句朗读时长：按去掉标点后的字数算（配音时长，绝不能压缩）
  const speak = lines.map((l) => {
    const n = String(l).replace(/[\s，。,.、！？!?；：""'']/g, '').length;
    return Math.min(maxSpeak, Math.max(minSpeak, n / charsPerSec));
  });

  // 句间停顿：给配音尾音和呼吸留空间（0.5 / 0.65 / 0.8 循环）
  const gaps = lines.slice(1).map((_, i) => [0.5, 0.65, 0.8][i % 3]);
  const speakTotal = speak.reduce((a, b) => a + b, 0);
  const gapTotal = gaps.reduce((a, b) => a + b, 0);
  const budget = Math.max(0.5, dur - tailGuard);

  // 塞不下时只压句间停顿，不压朗读时长
  let gapsUse = gaps.slice();
  if (speakTotal + gapTotal > budget) {
    const room = Math.max(0, budget - speakTotal);
    const scale = room / (gapTotal || 1);
    gapsUse = gaps.map((g) => Math.max(0.3, g * scale));
  }

  const win = [+start.toFixed(3), +(start + dur).toFixed(3)];
  // 开头只留一小口气，尽量让字幕全部落在画面内
  const used = speakTotal + gapsUse.reduce((a, b) => a + b, 0);
  const slack = Math.max(0, budget - used);
  const lead = Math.min(0.4, slack * 0.12);
  let t = start + Math.max(0.12, lead);

  return lines.map((text, i) => {
    const seg = {
      text,
      start: +t.toFixed(3),
      end: +(t + speak[i]).toFixed(3),
      win,
    };
    // 溢出标记：这句的配音会超出画面，导出时提示用户删句或缩短文案
    if (seg.end > start + dur + 0.05) seg.overflow = true;
    t += speak[i] + (gapsUse[i] || 0);
    return seg;
  });
}

// ───────────────────────── 输出 ─────────────────────────

// vlog 字幕不带标点：节奏靠换行和分句，标点会显得像文案稿。
// 注意：模型输出仍要带标点（程序靠句号把一段切成多句），去标点只在最终显示层做。
const CAPTION_PUNCT = /[，。！？；：、,、""''「」『』（）《》〈〉【】〔〕｛｝［］…—～·,.!?;:'"()\[\]{}<>~`@#$%^&*+=|_\\\-/]/g;

/** 去掉字幕标点，保留文字与换行 */
export function stripPunct(text) {
  return String(text || '').replace(CAPTION_PUNCT, '').replace(/[ \t]+/g, ' ').trim();
}

/**
 * 字幕断行：先去标点，再按字数均匀分行。
 * vlog 字幕的间隔靠换行和「多加一句」，不靠标点，所以行尾虚词要挪到下一行，
 * 否则会出现「……的行 / 咖啡店」这种断在词中间的难看断法。
 * @param {string} text
 * @param {number} maxChars 每行最多多少个汉字（横屏约 18，竖屏约 12）
 */
export function wrapLine(text, maxChars = 18) {
  const clean = stripPunct(text);
  const limit = Math.max(6, Number(maxChars) || 18);
  const chars = [...clean];
  if (chars.length <= limit) return clean;

  const rows = Math.ceil(chars.length / limit);
  const per = Math.ceil(chars.length / rows);
  // 这些字放行尾很难看（会断在词中间），断行时把它们挪到下一行开头
  const badEnd = /[的了着过和在是把与及或而但也很就都还又才更最被让给从向对错没不]/;
  const out = [];
  let pos = 0;
  while (pos < chars.length) {
    let take = Math.min(per, chars.length - pos);
    while (take > 2 && pos + take < chars.length && badEnd.test(chars[pos + take - 1])) take--;
    out.push(chars.slice(pos, pos + take).join(''));
    pos += take;
  }
  return out.join('\n');
}

/** 按画布宽度给出合适的每行字数 */
export function charsPerLine(canvas) {
  const w = Number(canvas && canvas.width) || 1280;
  const h = Number(canvas && canvas.height) || 720;
  if (h > w * 1.2) return 12;        // 竖屏
  if (h >= w * 0.95) return 15;      // 方形 / 4:3
  return 18;                          // 横屏 / 宽银幕
}

const pad = (n, l = 2) => String(n).padStart(l, '0');

export function srtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

export function toSrt(segs, opts = {}) {
  const cpl = opts.charsPerLine || 18;
  return segs.map((s, i) =>
    `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${wrapLine(s.text, cpl)}\n`).join('\n');
}

export function writeSrt(segs, file, opts) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, toSrt(segs, opts), 'utf8');
}

export function captionPageHtml(segs, w = 1280, h = 720, opts = {}) {
  const size = opts.fontSize || 44;
  const bottom = opts.bottom || 12;
  // 按画布宽度断行，长句在竖屏里也能装下
  const cpl = charsPerLine({ width: w, height: h });
  const wrapped = (segs || []).map((s) => ({ ...s, text: wrapLine(s.text, cpl) }));
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${w}, height=${h}">
<style>
  html, body { margin: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
  #line {
    position: absolute; left: 8%; right: 8%; bottom: ${bottom}%;
    text-align: center; font: 500 ${size}px/1.45 "Noto Sans SC", "Microsoft YaHei", sans-serif;
    white-space: pre-line;
    color: #fff; text-shadow: 0 2px 10px rgba(0,0,0,.55);
    -webkit-text-stroke: 1px rgba(0,0,0,.28);
  }
</style>
</head>
<body>
<div id="line"></div>
<script>
  const SEGS = ${JSON.stringify(wrapped)};
  const el = document.getElementById('line');
  window.film = {
    duration: SEGS.length ? SEGS[SEGS.length - 1].end : 1,
    ready: document.fonts.load('500 ${size}px "Noto Sans SC"').catch(function () {}),
    frame(t) {
      let s = null;
      for (let i = 0; i < SEGS.length; i++) {
        if (t >= SEGS[i].start && t < SEGS[i].end) { s = SEGS[i]; break; }
      }
      el.textContent = s ? s.text : '';
      if (s) {
        const k = Math.min(1, (t - s.start) / 0.18);
        el.style.opacity = k;
        el.style.transform = 'translateY(' + ((1 - k) * 10).toFixed(2) + 'px)';
      }
    }
  };
</script>
</body>
</html>`;
}

export function writeCaptionPage(segs, file, w, h, opts) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, captionPageHtml(segs, w, h, opts), 'utf8');
}

// ───────────────────────── 主流程 ─────────────────────────

/**
 * 跑一遍旁白生成。
 * onEvent 收到的类型：
 *   {type:'plan'} 规划结果
 *   {type:'window-start', index, total, label}
 *   {type:'window-done', index, lines, segments, cuts}
 *   {type:'window-error', index, message}
 *   {type:'window-log', index, message} 限流重试等过程信息
 *   {type:'dry', system, user, frames}
 *   {type:'done', segments}
 */
export async function narrate({
  filmPath,
  style,
  styleName = '',
  cfg = {},
  mock = false,
  dryRun = false,
  limit = 0,
  frameRoot = '',
  onEvent = () => {},
  onWarn = () => {},
  shouldStop = () => false,
  covered = [],
}) {
  const winSec = Number(cfg.windowSeconds ?? 12);
  const frameCount = Number(cfg.framesPerWindow ?? 4);
  const gapTol = Number(cfg.continuousGap ?? 0.08);
  const mergeShort = cfg.mergeShortLines !== false;
  const minChars = Number(cfg.minLineChars ?? 5);

  if (!fs.existsSync(filmPath)) throw new Error(`找不到 ${filmPath}`);

  const shots = readShots(filmPath, onWarn);
  if (!shots.length) throw new Error('film.html 里没有可分析的 <video> 片段');

  const seqs = buildSequences(shots, gapTol);
  let wins = seqs.flatMap((s) => windowsOf(s, winSec));
  if (limit) wins = wins.slice(0, Number(limit));

  const totalSec = wins.reduce((a, w) => a + w.dur, 0);
  const crossWin = wins.filter((w) => cutsInside(w) > 0).length;

  onEvent({
    type: 'plan',
    shots: shots.map(({ file, rel, in: i, out: o, dur, at }) => ({ file, rel: rel || path.basename(file), in: i, out: o, dur, at })),
    sequences: seqs.length,
    windows: wins.length,
    crossWindows: crossWin,
    totalSeconds: totalSec,
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vlog-narrator-'));
  const frameDir = (i) => (frameRoot
    ? path.resolve(frameRoot, 'w' + String(i + 1).padStart(2, '0'))
    : path.join(tmp, 'w' + i));

  const segments = [];
  const errors = [];
  // 已经写出来的句子：模型是按窗口逐个叫的，互相看不见，把这些喂回去它才不会
  // 每段都重说开场白、每段都收一次尾、同一个口头禅刷一整集
  const spoken = [];
  const openersNow = () => {
    const seen = new Set();
    const out = [];
    for (const l of spoken) {
      const head = String(l).replace(/[\s，。,.、！？!?；："'']/g, '').slice(0, 5);
      if (head.length >= 4 && !seen.has(head)) { seen.add(head); out.push(head); }
    }
    return out;
  };

  for (let i = 0; i < wins.length; i++) {
    const win = wins[i];
    const cuts = cutsInside(win);
    const label = `${win.start.toFixed(1)}s–${win.end.toFixed(1)}s（${win.dur.toFixed(1)}s${cuts ? `，跨 ${cuts} 个剪切点` : ''}）`;

    // 续跑：这个窗口已经生成过了，就别再花钱问一遍。
    // covered 优先用 segment.win（窗口区间）——因为现在字幕故意留白，
    // 只占窗口一部分时间，按字幕区间判断会把已生成的窗口误判成没生成。
    // 老数据没有 win 标记，回退到字幕区间重叠 ≥50% 的旧逻辑。
    if (covered.length) {
      const hit = covered.some((c) => {
        if (c.win && c.win.length === 2) {
          return Math.abs(c.win[0] - win.start) < 0.6 && Math.abs(c.win[1] - win.end) < 0.6;
        }
        const a = Math.max(c.start, win.start);
        const b = Math.min(c.end, win.end);
        return b > a && (b - a) >= win.dur * 0.5;
      });
      if (hit) {
        onEvent({ type: 'window-skip', index: i, total: wins.length, label });
        continue;
      }
    }

    onEvent({ type: 'window-start', index: i, total: wins.length, label });

    // 告诉模型它在片子的哪一段、前面刚说过什么
    const ctx = {
      first: i === 0,
      last: i === wins.length - 1,
      prevLines: spoken.slice(-3),
      usedOpeners: openersNow(),
    };

    if (dryRun) {
      const frames = grabFrames(win, frameCount, frameDir(i));
      onEvent({
        type: 'dry', index: i,
        system: buildSystem(style),
        user: buildPrompt(win, i, wins.length, frameCount, ctx),
        frames: frames.length,
      });
      continue;
    }

    if (shouldStop()) {
      onEvent({ type: 'aborted' });
      break;
    }

    let lines;
    let raw = '';
    if (mock) {
      const n = Math.max(1, Math.round(win.dur / 3.2));
      lines = Array.from({ length: n }, (_, k) =>
        `（占位 ${k + 1}）这段 ${win.dur.toFixed(0)} 秒${cuts ? `横跨 ${cuts} 个剪切点` : ''}，接模型后替换。`);
    } else {
      const frames = grabFrames(win, frameCount, frameDir(i));
      try {
        raw = await callModel({
          cfg, style,
          prompt: buildPrompt(win, i, wins.length, frameCount, ctx),
          frames,
          onLog: (msg) => onEvent({ type: 'window-log', index: i, message: msg }),
        });
        lines = parseLines(raw, win);
      } catch (e) {
        const msg = String(e.message || e);
        errors.push({ index: i, label, message: msg });
        console.error(`[窗口 ${i + 1}] ${msg}`);
        onEvent({ type: 'window-error', index: i, label, message: msg });
        continue;
      }
    }

    if (!lines.length) {
      const peek = String(raw || '').replace(/\s+/g, ' ').slice(0, 140);
      const msg = peek
        ? '模型有返回但解析不出句子（返回开头：' + peek + '）'
        : '模型返回了空内容';
      errors.push({ index: i, label, message: msg });
      onEvent({ type: 'window-error', index: i, label, message: msg });
      continue;
    }
    if (mergeShort) lines = coalesce(lines, minChars);

    const segs = distribute(lines, win.start, win.dur);
    segments.push(...segs);
    spoken.push(...lines);
    onEvent({ type: 'window-done', index: i, total: wins.length, label, lines, segments: segs, cuts });
  }

  fs.rmSync(tmp, { recursive: true, force: true });

  segments.sort((a, b) => a.start - b.start);
  onEvent({ type: 'done', segments });

  return {
    shots, seqs, windows: wins, segments, errors,
    aborted: shouldStop(),
    totalSeconds: totalSec,
  };
}

/** 一次跑出三套风格（A/B/C 或指定列表） */
export async function narrateMany({ filmPath, styles, styleNames, cfg, ...rest }) {
  const out = {};
  for (const name of styleNames) {
    out[name] = await narrate({ filmPath, style: styles[name], styleName: name, cfg, ...rest });
  }
  return out;
}

export { buildSystem, normalizeStyle };
