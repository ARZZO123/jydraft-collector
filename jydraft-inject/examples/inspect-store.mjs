// node examples/inspect-store.mjs [可选：手动指定的草稿库路径]
import { findStore, diagnoseStore } from '../index.mjs';

const explicit = process.argv[2] || '';
const s = findStore(explicit);

console.log('找到:', s.ok ? '是' : '否');
if (s.ok) {
  console.log('来源:', s.source);
  console.log('索引库:', s.store);
  console.log('草稿根:', s.root);
  console.log('剪映设置指向:', s.hint || '(无)');
  console.log('剪映运行中:', s.running);
} else {
  console.log(s.error);
}

if (process.argv.includes('--diagnose')) {
  console.log('\n' + diagnoseStore().text);
}
