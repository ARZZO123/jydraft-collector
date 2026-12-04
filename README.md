# JYDraftCollector · 剪映加密草稿明文收集器

> 剪映专业版把 `draft_content.json` 加密成 base64 乱码后，第三方程序就再也读不到里面的剪辑信息。
> 本工具**不破解加密**，而是在剪映保存草稿、把明文递交给加密函数的那一瞬间把明文截下来，落盘成普通 JSON。

适用于「AI 生成文案 / 自动改草稿 / 导出二次剪辑」这类需要解析剪映工程的下游程序。

- 不需要密钥，不需要逆向算法
- 不修改剪映、不修改任何草稿文件
- 剪映升级通常不影响（只要 DLL 导出符号不变）

拿到明文之后要「写回去」的话，仓库里还带了一个独立的 Node 模块
[`jydraft-inject/`](jydraft-inject/README.md)：自动定位草稿库、读明文草稿、
复制原草稿只追加字幕轨、登记进剪映首页。零 npm 依赖，可单独拷走使用。

---

## 工作原理

大家的第一反应都是去解 `draft_content.json`——那是死路。剪映 11.x 的密钥由 `ICryptoKeyStore`
在进程内提供，独立进程里 `ICryptoKeyStore::current()` 永远是空，纯算法或单独加载 DLL 都拿不到钥匙。

真正好走的路在这里：**剪映保存草稿时，是把明文交给 `EncryptUtils::encrypt()` 去加密的。**
这个函数的入参就是完整明文。

```mermaid
flowchart LR
    A[剪映内存中的时间线] --> B["EncryptUtils::encrypt(明文)"]
    B --> C[加密为 base64]
    C --> D["draft_content.json（乱码）"]
    B -.hook 入参.-> E[JYDraftCollector]
    E --> F["%LOCALAPPDATA%\\JYDraftCache\\&lt;timeline_id&gt;.draft_content.json"]
    F --> G[下游程序直接 JSON.parse]
```

也就是说：**剪映本来就要保存，我们只是搭了个便车。**

实现上用 [Frida](https://frida.re/) attach 到剪映进程，在
`lvve::EncryptUtils::encrypt` / `decrypt` 上挂钩，检查入参是不是一份以 `{` 开头、
同时含 `tracks` 和 `materials` 的草稿 JSON，是就按 timeline id 存一份；同一 id 后续再保存时按内容变化覆盖更新。

### 试过但走不通的路（省得你再踩）

| 思路 | 结果 |
|---|---|
| 直接 base64 解码 + zlib | 失败，熵 7.99 bits/byte，真加密 |
| 单独 LoadLibrary 调 `decrypt` | 返回空串——进程内没有密钥库 |
| `ICryptoKeyStore::create(path, usage)` | 穷举 8 种 usage × 6 种路径，全部返回空对象 |
| `decryptFile` / `decryptFileBytes` | `rc=1` / 空 vector |
| 读 `crypto_key_store.dat` 找密钥 | 它只是 zlib 压缩的「算法缓存 key」表，没有草稿 key |
| 找配置开关关掉加密 | 只有 getter，开关由服务端下发 |

---

## 快速开始

### 方式一：直接用 exe（推荐，零依赖）

1. 下载 `dist/JYDraftCollector.exe`
2. 双击运行，**窗口留着别关**（关闭即停止收集）
3. 在剪映里正常剪辑并 **保存**（`Ctrl+S`，或触发自动保存）
4. 明文自动写入 `%LOCALAPPDATA%\JYDraftCache\`

> 只「打开」草稿不会触发，**必须有保存动作**。

### 方式二：跑源码

```bash
python -m pip install frida
python -u collector.py          # 一直运行
python -u collector.py 600      # 只运行 600 秒
```

### 配置

| 环境变量 | 作用 | 默认值 |
|---|---|---|
| `JY_DRAFT_CACHE` | 明文缓存目录 | `%LOCALAPPDATA%\JYDraftCache` |
| `JY_PROCESS` | 要监听的进程名，逗号分隔 | `jianyingpro.exe,capcut.exe` |

---

## 输出契约（下游对接必读）

**目录**：`%LOCALAPPDATA%\JYDraftCache\`

**文件名**：`<timeline_id>.draft_content.json`

**内容**：与剪映原生 `draft_content.json` 同构的明文 JSON，
含 `tracks` / `materials` / `canvas_config` / `duration`(微秒) 等字段，
`pyJianYingDraft` 之类的库可以直接解析。

**索引**：同目录下还有 `index.json`，记录已收集草稿的 id、轨道数、素材数、时长、收集时间。

**同一个草稿会持续更新**：判重按内容指纹（`sha256`），不是按 id。
同一 timeline id 被再次保存时，只要内容变了就覆盖缓存，`index.json` 里的 `rev` 加一、
`captured_at` / `first_captured_at` 分别记录本次和首次截获时间；内容完全没变才跳过。
因此后续剪辑能持续同步，不会永远停在第一次截获的版本。

### `timeline_id` 怎么取（最容易踩的坑）

剪映 11.x 改成了多时间线结构，**草稿 id 和 timeline id 不是同一个东西**：

```
<草稿目录>/Timelines/project.json
    ├── main_timeline_id   ← 主时间线 id
    └── timelines[].id     ← 全部时间线 id
```

`draft_content.json` 内部的 `id` 字段是 **timeline id**，
而 `root_meta_info.json` 里的 `draft_id` 是 **草稿 id**，两者不同，切勿混用。

### 建议的读取顺序

```
1. 缓存      %LOCALAPPDATA%\JYDraftCache\<timeline_id>.draft_content.json
2. 原文件    <草稿目录>/draft_content.json                            （若本身是明文）
3. 子目录    <草稿目录>/Timelines/<timeline_id>/draft_content.json     （若本身是明文）
4. 都失败    报错，提示用户启动收集器并在剪映里保存一次
```

**已知差异**：11.x 的草稿里没有 `fps` 字段，下游请按默认 30 兜底。

---

## 集成示例

`examples/readDraftDoc.mjs` 是一段可直接抄进 Node 项目的参考实现，只用内置模块：

```js
import { readDraftDoc } from './readDraftDoc.mjs';

const doc = readDraftDoc('D:/JianyingPro Drafts/我的草稿');
console.log(doc.tracks.length, doc.materials.videos.length);
```

Python 侧同理：

```python
import json, os, pathlib

def read_draft(draft_dir: str) -> dict:
    cache = pathlib.Path(os.environ.get("LOCALAPPDATA", "")) / "JYDraftCache"
    tl = pathlib.Path(draft_dir) / "Timelines"
    ids = []
    try:
        meta = json.loads((tl / "project.json").read_text(encoding="utf-8-sig"))
        ids += [meta.get("main_timeline_id")] + [t.get("id") for t in meta.get("timelines", [])]
    except Exception:
        pass
    ids += [p.name for p in tl.iterdir() if p.is_dir()] if tl.is_dir() else []

    for tid in filter(None, ids):
        f = cache / f"{tid}.draft_content.json"
        if f.exists():
            return json.loads(f.read_text(encoding="utf-8"))

    for f in [pathlib.Path(draft_dir) / "draft_content.json"] + \
             [tl / t / "draft_content.json" for t in ids]:
        if f.exists() and f.read_text(encoding="utf-8", errors="ignore").lstrip().startswith("{"):
            return json.loads(f.read_text(encoding="utf-8-sig"))

    raise RuntimeError("草稿已加密且缓存里没有：请启动 JYDraftCollector 后在该草稿里保存一次")
```

---

## 兼容性

| 项 | 说明 |
|---|---|
| 系统 | Windows 10 / 11 x64 |
| 剪映 | 专业版；国内版 `JianyingPro.exe`，国际版 `CapCut.exe` 已加入监听但**未验证** |
| 已验证版本 | **11.8.0.14778** |
| 符号兼容 | `EncryptUtils` 导出符号在 10.x ~ 11.8 一致，理论兼容更早版本 |
| 权限 | 需与剪映同权限；剪映以管理员运行时，本工具也要以管理员运行 |
| macOS | **不支持**。Mac 版剪映是 dylib，导出符号不同，需另行适配 |

符号名（MSVC 修饰名）：

```
?encrypt@EncryptUtils@lvve@@QEAA?AV?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@std@@AEBV34@@Z
?decrypt@EncryptUtils@lvve@@QEAA?AV?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@std@@AEBV34@0AEA_N@Z
```

---

## 打包自己的 exe

```bash
build.bat
```

等价于：

```bash
python -m pip install frida pyinstaller
python -m PyInstaller --onefile --noconfirm --clean --name JYDraftCollector --collect-all frida collector.py
```

产物在 `dist/JYDraftCollector.exe`（约 68 MB，已内置 Python 运行时与 frida 原生库）。

---

## 开发与测试

判重与落盘逻辑抽在 `apply_capture()` 里，可脱离剪映、也不依赖 frida 做回归测试
（缺 frida 时测试会用占位模块顶替）：

```bash
python -m unittest discover -s tests -v
```

覆盖：首次写入、同一内容跳过且不刷时间戳、键序变化不误判为新版本、
**编辑后覆盖缓存**、多次保存 `rev` 递增、v1.0 老索引迁移并保留首次收集时间、
缓存文件被删后重建、非法载荷忽略、原子写不留临时文件、索引指纹与盘上明文一致。

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 窗口一闪而过 | 缺运行库 / 被安全软件拦截 | 用命令行运行看报错；把 exe 加入白名单 |
| 日志 `attach 失败` 且无细节 | 权限不足 | 右键 → 以管理员身份运行 |
| `警告: 该版本未找到 EncryptUtils 符号` | 剪映改了 ABI | 需按新版本重新提取导出符号 |
| 一直 `已收 0 份` | 剪映没保存过 / 监听错进程 | 确认按过 `Ctrl+S`；剪映重启后约 3~5 秒自动重挂 |
| 缓存有文件但下游读不到 | timeline id 取错（用了 `draft_id`） | 按上文用 `Timelines/project.json` 的 id |
| 杀软报毒 | Frida attach 行为被拦截 | 加白名单；本项目不开源外联、不写系统目录 |

---

## 已知限制

- **只覆盖「保存」这一刻**。已存在的加密草稿，需要在剪映里各自保存一次才能进缓存
- **只支持 Windows**，且只支持剪映专业版桌面端
- **不修改草稿**。本工具只读内存中的明文副本，不会让剪映或草稿产生任何变化
- 剪映若更换加密实现或导出符号，需要相应更新

---

## 安全与隐私

- 无任何网络请求，不向外部发送数据
- 不读取、不导出剪映的加密密钥
- 截获到的明文只写入本机缓存目录
- 退出即停止，不安装服务、不写注册表、不开机自启

---

## 免责声明

本项目仅用于**读取本机剪映工程**以便与自有工具联动，属于本机数据的读取行为。
使用前请自行确认符合剪映（CapCut）的用户协议及你所在地区的法律法规。
请勿用于绕过版权保护、批量搬运他人作品等用途。使用风险由使用者自行承担。

---

## License

[MIT](LICENSE)
