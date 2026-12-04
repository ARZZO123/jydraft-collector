// jydraft-inject — 剪映草稿定位 / 读取 / 注入的独立入口
// 从「Vlog 旁白工坊」抽出，不依赖界面和任何第三方 npm 包。

export {
  findStore,
  diagnoseStore,
  setStoreOverride,
  getStoreOverride,
  resolveExportRoot,
  listDrafts,
  readDraft,
  exportFromDraft,
  exportToJianying,
  buildDraft,
  ratioPreset,
  fontSizeFor,
  textYFor,
  RATIO_PRESETS,
  collectorPath,
  collectorRunning,
  startCollector,
  openJianying,
  setLastExportError,
  lastExportError,
  clearLastExportError,
} from './jianying.mjs';

export {
  setFfmpeg,
  ffmpegBin,
  checkFfmpeg,
  toSrt,
  wrapLine,
  charsPerLine,
  srtTime,
  parseClips,
} from './core.mjs';
