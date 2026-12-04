# jydraft-inject

把「找到剪映草稿库 → 读明文草稿 → 写入新草稿 → 登记进剪映首页」这一段单独抽出来的 Node 模块。
零 npm 依赖，只有 Node 内置模块；与仓库根目录的 `JYDraftCollector`（负责拿明文）配套使用。

```
JYDraftCollector  ──截获明文──>  %LOCALAPPDATA%\JYDraftCache\<timeline_id>.draft_content.json
                                          │
jydraft-inject  ──读取缓存──────────────┘
                ──复制原草稿，只追加一条「旁白字幕」文字轨──>  新的草稿目录
                ──写 root_meta_info.json──>  剪映首页可见
```

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.mjs` | 对外入口，按需 re-export |
| `jianying.mjs` | 草稿库定位、读取、注入、登记、诊断 |
| `core.mjs` | 字幕分行 / SRT / 画幅换算 / ffmpeg 定位等纯函数 |
| `style.mjs` | 旁白风格（core 的间接依赖，注入字幕时用不到） |
| `examples/` | 可直接跑的示例 |

## 快速开始

```js
import { findStore, exportFromDraft } from './jydraft-inject/index.mjs';

const store = findStore();                 // 自动定位草稿库与草稿根目录
if (!store.ok) throw new Error(store.error);

const r = exportFromDraft({
  sourceDir: 'D:/JianyingPro Drafts/我剪好的那条',
  segments: [
    { text: '好家伙，这玩意儿还真就整明白了', start: 0.5, end: 3.2 },
    { text: '咱就是说，主打一个原地起飞', start: 3.6, end: 6.4 },
  ],
  name: '加完旁白字幕',
});

console.log(r.draftDir);                   // 新草稿目录
console.log(r.registered);                 // 是否成功进剪映首页
console.log(r.warning);                    // 没登记成功时的补救说明
```

`start` / `end` 单位是秒。`text` 里的标点会在写出时去掉，长句按画幅自动换行
（横屏 18 字、方形 15 字、竖屏 12 字）。

## 定位规则（findStore）

按优先级逐个试，第一个能用的返回：

1. 手动指定（`findStore(path)` / `setStoreOverride(path)` / 环境变量 `VLOG_JY_STORE`）
2. `%LOCALAPPDATA%` / `%APPDATA%` × `JianyingPro` / `CapCut` 的默认索引目录
3. C–H 盘程序目录旁边，以及 D–H 盘子目录（便携版、装在其他盘）
4. 剪映自己记的草稿盘：`Config\globalSetting` 里的 `currentCustomDraftPath`
5. 老结构 / AppData 通配扫描

**显式指定走严格模式**：只认这个路径，找不到就报错；错误里会附上自动找到的可用位置，
但不会偷偷改写入位置。

结果区分两个目录：

- `store`：`...\User Data\Projects\com.lveditor.draft`，放 `root_meta_info.json`（首页索引）
- `root`：草稿实体所在目录，可能是另一个盘；草稿真正写在这里

`root` 的解析顺序：索引条目里出现次数最多的 `draft_root_path` → 索引顶层 `root_path`
→ 剪映设置里的 `currentCustomDraftPath` → 索引目录本身。

## 主要 API

| 函数 | 说明 |
| --- | --- |
| `findStore(explicit?)` | 返回 `{ok, store, root, meta, hint, running, tried[], error}` |
| `diagnoseStore()` | 生成纯文本诊断：环境变量、每个候选路径、索引能否解析、写入探测 |
| `readDraft(dir)` | 读一份草稿（明文 → 收集器缓存 → 多时间线子目录） |
| `listDrafts()` | 列出草稿箱里的草稿，加密的会标出来 |
| `exportFromDraft({sourceDir, segments, name})` | **复制原草稿**，只追加一条文字轨，其余时间线原样保留 |
| `exportToJianying({film, segments, ...})` | 从 `film.html` 从头生成一份新草稿（不需要原草稿） |
| `registerDraft` | 内部函数：把新草稿写进 `root_meta_info.json` 首页列表 |
| `toSrt(segs)` / `wrapLine(text, n)` | 字幕转换与分行 |

## 关于加密草稿

剪映 164+ 会把 `draft_content.json` 加密。读不到时先启动本仓库的 `JYDraftCollector.exe`，
再在剪映里保存一次该草稿；明文会按 timeline id 落盘到缓存，收集器按**内容指纹**判重，
所以同一草稿之后的每次编辑都会同步覆盖缓存。

收集器运行期间请勿关掉；`findStore()` 会顺带检测剪映是否还在运行，
若在运行，导出后首页索引可能被它退出时覆盖，程序会给出提示。

## 边界

- 只在 Windows 上跑（依赖 `tasklist`、Windows 路径约定）。
- 不破解剪映加密，只读明文缓存；不修改源草稿，写的是新目录。
- 索引文件不是可解析 JSON 时（新版剪映可能加密）不会覆盖它，只回报原因；
  此时草稿已生成，可在剪映首页点「导入」选那个文件夹。
