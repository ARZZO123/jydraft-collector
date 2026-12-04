/**
 * style-lib — 把风格的各个字段组装成最终发给模型的 system 提示词。
 * narrate.mjs 和风格编辑界面共用这一份，保证「界面上预览到的」就是「实际发出去的」。
 */

const PERSON_LABEL = {
  first: '第一人称，用"我"',
  second: '第二人称，用"你"',
  none: '不用人称，客观陈述',
};

const LENGTH_LABEL = {
  short: '每句偏短，8–14 个汉字',
  normal: '每句中等，8–22 个汉字',
  long: '每句偏长，14–30 个汉字',
};

export function normalizeStyle(s) {
  const o = s && typeof s === 'object' ? s : {};
  return {
    label: String(o.label || ''),
    hint: String(o.hint || ''),
    system: String(o.system || ''),
    recognition: String(o.recognition || ''),
    person: ['first', 'second', 'none'].includes(o.person) ? o.person : '',
    lineLength: ['short', 'normal', 'long'].includes(o.lineLength) ? o.lineLength : '',
    banned: Array.isArray(o.banned) ? o.banned.map((x) => String(x).trim()).filter(Boolean) : [],
    examples: Array.isArray(o.examples)
      ? o.examples
        .map((e) => ({ scene: String((e && e.scene) || '').trim(), line: String((e && e.line) || '').trim() }))
        .filter((e) => e.line)
      : [],
    rules: String(o.rules || ''),
    // 预置风格的修订号：内置版本比本地新时，用新的覆盖掉老的那份
    // （用户在界面上改过就会带着当前 rev 存下来，之后的更新不会再动它）
    rev: Number(o.rev) || 0,
  };
}

export function buildSystem(raw) {
  const s = normalizeStyle(raw);
  const parts = [];

  if (s.system) parts.push(s.system.trim());

  // 识别规则：决定「看画面时挑什么写、哪里留白」，和「怎么造句」分开
  if (s.recognition) parts.push(`看画面时的取舍（识别规则）：\n${s.recognition.trim()}`);

  if (s.person) parts.push(`人称：${PERSON_LABEL[s.person]}。`);
  if (s.lineLength) parts.push(`句子长度：${LENGTH_LABEL[s.lineLength]}。`);

  if (s.banned.length) {
    parts.push(`不要出现这些词句：${s.banned.join('、')}。`);
  }

  if (s.examples.length) {
    const list = s.examples
      .map((e) => (e.scene ? `画面：${e.scene}\n旁白：${e.line}` : `旁白：${e.line}`))
      .join('\n\n');
    // 「照这个语感写」+「不许照抄」两句都要有：只给例子不说这句，
    // 模型会把例句原句搬进片子，几段下来就成复读机了
    parts.push(`下面是你以前写过的旁白，只学语气、句式和用词习惯，**不要照抄原句、不要复用上面的比喻**：\n\n${list}`);
  }

  if (s.rules) parts.push(s.rules.trim());

  return parts.join('\n\n');
}
