# -*- coding: utf-8 -*-
"""常驻收集器：持续监听剪映，把每次加密前的明文草稿按 timeline id 落盘。

用法: python -u collector.py [秒数]
输出: %LOCALAPPDATA%\\JYDraftCache\\<timeline_id>.draft_content.json + index.json

环境变量:
  JY_DRAFT_CACHE  自定义缓存目录
  JY_PROCESS      监听的进程名，逗号分隔（默认 jianyingpro.exe,capcut.exe）
"""
import hashlib
import json
import os
import sys
import time

try:
    import frida
except ImportError:
    print("缺少依赖 frida，请先执行:  python -m pip install frida")
    raise SystemExit(1)

# 打包成 exe 后控制台默认是 GBK 代码页，中文会乱码；启动时切到 UTF-8
if getattr(sys, "frozen", False):
    try:
        import ctypes
        ctypes.windll.kernel32.SetConsoleOutputCP(65001)
        ctypes.windll.kernel32.SetConsoleCP(65001)
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# 进程名可配置：国内版剪映是 JianyingPro.exe，国际版 CapCut 是 CapCut.exe
PROC_NAMES = {
    n.strip().lower()
    for n in (os.environ.get("JY_PROCESS") or "jianyingpro.exe,capcut.exe").split(",")
    if n.strip()
}

JS = r"""
const MOD = "videoeditor.dll";
const TARGETS = [
  ["enc", "?encrypt@EncryptUtils@lvve@@QEAA?AV?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@std@@AEBV34@@Z"],
  ["dec", "?decrypt@EncryptUtils@lvve@@QEAA?AV?$basic_string@DU?$char_traits@D@std@@V?$allocator@D@2@@std@@AEBV34@0AEA_N@Z"]
];

function readSs(p) {
  try {
    if (p.isNull()) return null;
    const size = p.add(16).readU64().toNumber();
    if (size === 0 || size > 64 * 1024 * 1024) return null;
    const cap = p.add(24).readU64().toNumber();
    var data;
    if (size <= 15 && cap < 16) data = new Uint8Array(p.readByteArray(size));
    else {
      const ptr = p.readPointer();
      if (ptr.isNull()) return null;
      data = new Uint8Array(ptr.readByteArray(size));
    }
    return { size: size, bytes: Array.from(data) };
  } catch (e) { return null; }
}

var mod = Process.getModuleByName(MOD);
var pid = Process.id;
var hooked = [];

TARGETS.forEach(function (t) {
  var name = t[0], sym = t[1];
  var a = mod.findExportByName(sym);
  if (a === null) return;
  hooked.push(name);
  Interceptor.attach(a, {
    onEnter: function (args) {
      // 两个入口的入参都在 args[1]（this 在 args[0]，sret 在 args[1] 之后的位置可能不同）
      for (var i = 1; i <= 2; i++) {
        var s = readSs(args[i]);
        if (s && s.bytes.length > 200 && s.bytes[0] === 0x7b) {
          send({ type: "plain", pid: pid, fn: name, bytes: s.bytes });
        }
      }
    }
  });
});

send({ type: "info", pid: pid, msg: "ready: " + hooked.join(","),
       warn: hooked.length === 0 ? "该版本未找到 EncryptUtils 符号，可能是新版本改了 ABI" : null });
"""


def content_hash(obj):
    """按内容判重用的指纹。 JSON 键顺序/空格变化不算改动，字段变了才算。"""
    canonical = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def atomic_write(path, text):
    """先写临时文件再替换，避免写一半被关掉导致缓存/索引损坏。"""
    tmp = path + ".tmp-" + str(os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def apply_capture(raw, pid, fn, outdir, index, index_path, stats):
    """处理一次截获：按内容指纹判重，内容变了就覆盖同一 id 的缓存。"""
    try:
        text = raw.decode("utf-8-sig", errors="strict")
        obj = json.loads(text)
    except Exception:
        return
    if not isinstance(obj, dict):
        return
    if not ("tracks" in obj and "materials" in obj):
        return
    did = str(obj.get("id") or "").strip()
    if not did:
        return
    stats["runs"] += 1
    digest = content_hash(obj)
    fn_out = os.path.join(outdir, f"{did}.draft_content.json")
    old = index.get(did) or {}

    # 同一个 timeline id 会被反复保存，不能因为 id 出现过就跳过：
    # 那样缓存永远停在首次截获的版本，后续剪辑全丢失。
    # 只有「内容指纹一致且缓存文件还在」才算真重复。
    if old.get("sha256") == digest and os.path.exists(fn_out):
        stats["dup"] += 1
        return

    now = time.strftime("%Y-%m-%d %H:%M:%S")
    is_update = bool(old)
    entry = {
        "file": os.path.basename(fn_out),
        "bytes": len(raw),
        "sha256": digest,
        "new_version": obj.get("new_version"),
        "tracks": len(obj.get("tracks", [])),
        "videos": len(obj.get("materials", {}).get("videos", [])),
        "texts": len(obj.get("materials", {}).get("texts", [])),
        "audios": len(obj.get("materials", {}).get("audios", [])),
        "duration": obj.get("duration"),
        "captured_at": now,
        # v1.0 的索引只有 captured_at，迁移时别把"首次收集时间"丢掉
        "first_captured_at": old.get("first_captured_at") or old.get("captured_at") or now,
        "rev": int(old.get("rev") or 0) + 1,
    }
    # 先写草稿再写索引：索引里的 sha256 永远对应盘上的那份明文
    atomic_write(fn_out, json.dumps(obj, ensure_ascii=False))
    index[did] = entry
    atomic_write(index_path, json.dumps(index, ensure_ascii=False, indent=2))

    if is_update:
        stats["updated"] += 1
    else:
        stats["saved"] += 1
    label = "更新草稿" if is_update else "新草稿"
    print(f"  *** {label} {len(raw)}B id={did} rev={entry['rev']} "
          f"tracks={entry['tracks']} videos={entry['videos']} texts={entry['texts']}",
          flush=True)




def main():
    # 不传参数 = 一直运行（交给别人部署时的默认形态）；传秒数则到时退出
    seconds = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    # 与 vlog-narrator 的 lib/jianying.mjs 约定的明文缓存目录保持一致
    outdir = os.environ.get("JY_DRAFT_CACHE") or os.path.join(
        os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "JYDraftCache"
    )
    os.makedirs(outdir, exist_ok=True)
    print(f"明文缓存目录: {outdir}", flush=True)
    index_path = os.path.join(outdir, "index.json")
    index = {}
    if os.path.exists(index_path):
        try:
            index = json.load(open(index_path, encoding="utf-8"))
        except Exception:
            index = {}

    dev = frida.get_local_device()
    hooked = {}
    stats = {"runs": 0, "saved": 0, "updated": 0, "dup": 0}

    def handle(raw, pid, fn):
        apply_capture(raw, pid, fn, outdir, index, index_path, stats)

    def make_handler(pid):
        def on_msg(msg, data):
            if msg["type"] == "error":
                return
            if msg["type"] != "send":
                return
            p = msg["payload"]
            if p.get("type") == "info":
                print(f"  [pid {pid}] {p['msg']}", flush=True)
                if p.get("warn"):
                    print(f"  [pid {pid}] 警告: {p['warn']}", flush=True)
            elif p.get("type") == "plain":
                handle(bytes(p["bytes"]), p["pid"], p["fn"])
        return on_msg

    def scan():
        cur = set()
        for p in dev.enumerate_processes():
            if p.name.lower() not in PROC_NAMES:
                continue
            cur.add(p.pid)
            if p.pid in hooked:
                continue
            try:
                s = dev.attach(p.pid)
                sc = s.create_script(JS)
                sc.on("message", make_handler(p.pid))
                sc.load()
                hooked[p.pid] = (s, sc)
            except Exception:
                pass
        for pid in [x for x in hooked if x not in cur]:
            hooked.pop(pid, None)
            print(f"  [pid {pid}] 退出，移除", flush=True)

    limit = f"{seconds} 秒" if seconds > 0 else "直到手动关闭"
    print(f"收集器已启动（{limit}）。在剪映里保存草稿即可自动截获明文。", flush=True)
    print("提示：保持本窗口开启；关闭窗口即停止收集。", flush=True)
    t0 = time.time()
    while (seconds <= 0) or (time.time() - t0 < seconds):
        try:
            scan()
            if int(time.time() - t0) % 30 < 5:
                print(f"   [{int(time.time()-t0)}s] 进程 {len(hooked)}，"
                      f"新收 {stats['saved']} 份，更新 {stats['updated']} 次", flush=True)
                time.sleep(4)
            time.sleep(3)
        except KeyboardInterrupt:
            break
    print(f"结束：新收 {stats['saved']} 份，更新 {stats['updated']} 次，"
          f"内容未变跳过 {stats['dup']} 次", flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\n已停止")
    except Exception as exc:
        print(f"\n运行出错: {exc}")
        raise
    finally:
        # 打包成 exe 后双击运行时，留住窗口便于查看报错
        if getattr(sys, "frozen", False):
            try:
                input("按回车退出…")
            except Exception:
                pass
