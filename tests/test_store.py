# -*- coding: utf-8 -*-
"""apply_capture 的去重 / 更新行为回归测试。

不依赖剪映，也不需要真的调用 frida——没装 frida 时用空模块顶替，方便在 CI 里跑。

运行：  python -m unittest discover -s tests -v
"""
import json
import os
import sys
import tempfile
import types
import unittest

# collector.py 在模块顶层 import frida；测试只关心落盘逻辑，缺依赖时给个占位模块
try:  # pragma: no cover
    import frida  # noqa: F401
except ImportError:  # pragma: no cover
    sys.modules["frida"] = types.ModuleType("frida")

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import collector  # noqa: E402

DID = "11111111-2222-3333-4444-555555555555"


def make_doc(did=DID, texts=1, duration=5_000_000):
    return {
        "id": did,
        "new_version": "193.0.0",
        "duration": duration,
        "canvas_config": {"width": 1080, "height": 1920},
        "tracks": [{"type": "text", "segments": [{"id": "s1"}]}],
        "materials": {
            "videos": [{"id": "v1", "path": "a.mp4"}],
            "texts": [{"id": f"t{i}"} for i in range(texts)],
            "audios": [],
        },
    }


class ApplyCaptureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.index_path = os.path.join(self.dir, "index.json")
        self.index = {}
        self.stats = {"runs": 0, "saved": 0, "updated": 0, "dup": 0}

    def tearDown(self):
        self.tmp.cleanup()

    # ---- 工具 ----
    def capture(self, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        collector.apply_capture(raw, 4242, "enc", self.dir, self.index, self.index_path, self.stats)

    def cache_file(self, did=DID):
        return os.path.join(self.dir, did + ".draft_content.json")

    def cached(self, did=DID):
        with open(self.cache_file(did), encoding="utf-8") as f:
            return json.load(f)

    # ---- 用例 ----
    def test_first_capture_writes_file(self):
        self.capture(make_doc())
        self.assertEqual(self.stats["saved"], 1)
        self.assertEqual(len(self.cached()["materials"]["texts"]), 1)
        e = self.index[DID]
        self.assertEqual(e["rev"], 1)
        self.assertTrue(e["sha256"])
        self.assertEqual(e["first_captured_at"], e["captured_at"])
        self.assertTrue(os.path.exists(self.index_path))

    def test_identical_content_is_skipped(self):
        """autosave 会反复交出同一份内容，不该反复写盘"""
        self.capture(make_doc())
        before = self.index[DID]["captured_at"]
        mtime = os.path.getmtime(self.cache_file())
        self.capture(make_doc())
        self.assertEqual(self.stats["dup"], 1)
        self.assertEqual(self.index[DID]["rev"], 1)
        self.assertEqual(self.index[DID]["captured_at"], before)
        self.assertEqual(os.path.getmtime(self.cache_file()), mtime)

    def test_key_order_change_is_not_a_new_version(self):
        a = make_doc()
        b = {k: a[k] for k in ("materials", "tracks", "duration", "canvas_config", "new_version", "id")}
        self.capture(a)
        self.capture(b)
        self.assertEqual(self.stats["dup"], 1)
        self.assertEqual(self.index[DID]["rev"], 1)

    def test_edited_draft_overwrites_cache(self):
        """核心回归：第二次编辑后的保存必须覆盖缓存，不能被"见过 id"挡掉"""
        self.capture(make_doc(texts=1, duration=5_000_000))
        first_at = self.index[DID]["first_captured_at"]
        self.capture(make_doc(texts=3, duration=9_000_000))

        doc = self.cached()
        self.assertEqual(len(doc["materials"]["texts"]), 3)
        self.assertEqual(doc["duration"], 9_000_000)

        e = self.index[DID]
        self.assertEqual(e["rev"], 2)
        self.assertEqual(e["texts"], 3)
        self.assertEqual(self.stats["updated"], 1)
        # 首收时间保留不动
        self.assertEqual(e["first_captured_at"], first_at)

    def test_many_saves_increment_rev(self):
        for i in range(1, 5):
            self.capture(make_doc(texts=i))
        self.assertEqual(self.index[DID]["rev"], 4)
        self.assertEqual(self.stats["saved"], 1)
        self.assertEqual(self.stats["updated"], 3)

    def test_index_without_hash_is_rewritten(self):
        """老 index（v1.0 只记了 id）升级后要能补上指纹"""
        self.index[DID] = {"file": DID + ".draft_content.json", "bytes": 1,
                           "captured_at": "2026-11-28 17:00:00"}
        self.capture(make_doc())
        self.assertEqual(self.stats["updated"], 1)
        self.assertTrue(self.index[DID]["sha256"])
        self.assertEqual(self.index[DID]["first_captured_at"], "2026-11-28 17:00:00")

    def test_missing_file_is_restored(self):
        self.capture(make_doc())
        os.remove(self.cache_file())
        self.capture(make_doc())
        self.assertTrue(os.path.exists(self.cache_file()))
        self.assertEqual(self.stats["updated"], 1)

    def test_non_draft_payload_is_ignored(self):
        for payload in ({"id": "x", "tracks": []}, {"hello": "world"}, {"id": "x"}, [1, 2, 3]):
            raw = json.dumps(payload).encode("utf-8")
            collector.apply_capture(raw, 1, "enc", self.dir, self.index, self.index_path, self.stats)
        self.assertEqual(self.index, {})
        self.assertEqual(os.listdir(self.dir), [])

    def test_broken_json_is_ignored(self):
        collector.apply_capture(b"not json at all", 1, "enc", self.dir, self.index,
                                self.index_path, self.stats)
        collector.apply_capture(b'{"id": "x", "tracks": [', 1, "enc", self.dir, self.index,
                                self.index_path, self.stats)
        self.assertEqual(self.index, {})

    def test_missing_id_is_ignored(self):
        doc = make_doc()
        doc.pop("id")
        self.capture(doc)
        self.assertEqual(self.index, {})

    def test_no_tmp_files_left(self):
        self.capture(make_doc())
        self.capture(make_doc(texts=2))
        left = [n for n in os.listdir(self.dir) if ".tmp" in n]
        self.assertEqual(left, [])

    def test_index_hash_matches_file_on_disk(self):
        """先写草稿再写索引：索引里的 sha256 必须对应盘上那份明文"""
        self.capture(make_doc(texts=2))
        with open(self.cache_file(), encoding="utf-8") as f:
            on_disk = json.load(f)
        self.assertEqual(self.index[DID]["sha256"], collector.content_hash(on_disk))


if __name__ == "__main__":
    unittest.main(verbosity=2)
