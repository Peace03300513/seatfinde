"""
facility_store.py  ―  「環境（施設）」の登録と、最新の混雑状況の共有

親アプリ（カメラ側）が判定結果を書き込み、子アプリ（利用者側）が読み出す。
  - 環境の設定   : data/facilities.json（座席数・混雑度のしきい値・判定パラメータ）
  - 最新の状況   : メモリ上 ＋ data/status.json（子アプリの一覧表示用）
  - 履歴         : logs/history.csv（環境名つき）

環境名を入力すると、
  登録済みなら → その設定を読み込む
  未登録なら   → 名前のキーワード（「図書」「食堂」「学食」「自習」など）から種類を推定し、
                  その種類の初期値（モード）で新規登録する
"""
from __future__ import annotations

import csv
import json
import os
import threading
from dataclasses import asdict, dataclass
from datetime import datetime
from typing import Dict, List, Optional

BASE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE, "data")
FACILITY_PATH = os.path.join(DATA_DIR, "facilities.json")
STATUS_PATH = os.path.join(DATA_DIR, "status.json")
LOG_PATH = os.path.join(BASE, "logs", "history.csv")

# ---- 環境の種類ごとの初期値（モード） ---------------------------------------
#  busy_thr / full_thr : 使用率がこの値以上で「やや混雑」／「満席」
PRESETS: Dict[str, dict] = {
    "図書館": dict(total_seats=40, busy_thr=0.5, full_thr=0.8, conf=0.35, overlap=0.25,
                 count_unmatched=True, note="静かに長時間座る。荷物による席取りも使用中として扱う"),
    "学食": dict(total_seats=120, busy_thr=0.6, full_thr=0.9, conf=0.30, overlap=0.20,
               count_unmatched=True, note="昼休みに急に混む。机で椅子が隠れやすいので総座席数の入力を推奨"),
    "自習室": dict(total_seats=30, busy_thr=0.5, full_thr=0.8, conf=0.35, overlap=0.25,
                count_unmatched=True, note="図書館に近い設定"),
    "その他": dict(total_seats=20, busy_thr=0.5, full_thr=0.8, conf=0.35, overlap=0.25,
                count_unmatched=True, note=""),
}
KEYWORDS = [("図書", "図書館"), ("ライブラリ", "図書館"), ("library", "図書館"),
            ("食堂", "学食"), ("学食", "学食"), ("カフェ", "学食"), ("cafe", "学食"),
            ("自習", "自習室"), ("ラーニング", "自習室")]

# 最初から登録しておく環境（名前を打つだけで切り替えられる）
DEFAULT_FACILITIES = ["図書館", "学食"]


@dataclass
class Facility:
    name: str
    kind: str
    total_seats: int
    busy_thr: float
    full_thr: float
    conf: float
    overlap: float
    count_unmatched: bool
    note: str = ""


def guess_kind(name: str) -> str:
    low = name.lower()
    for key, kind in KEYWORDS:
        if key.lower() in low:
            return kind
    return "その他"


def preset_facility(name: str, kind: Optional[str] = None) -> Facility:
    kind = kind or guess_kind(name)
    return Facility(name=name, kind=kind, **PRESETS[kind])


class FacilityStore:
    def __init__(self):
        self.lock = threading.Lock()
        self.facilities: Dict[str, Facility] = {}
        self.status: Dict[str, dict] = {}       # 環境名 → 最新の判定（数値）
        self.maps: Dict[str, object] = {}       # 環境名 → 空き状況マップ画像（RGB numpy）
        self.history: Dict[str, List[dict]] = {}
        os.makedirs(DATA_DIR, exist_ok=True)
        self._load()

    # ---------------- 環境の登録 ----------------
    def _load(self):
        if os.path.exists(FACILITY_PATH):
            with open(FACILITY_PATH, encoding="utf-8") as f:
                for d in json.load(f):
                    self.facilities[d["name"]] = Facility(**d)
        for n in DEFAULT_FACILITIES:
            self.facilities.setdefault(n, preset_facility(n))
        self._save()

    def _save(self):
        with open(FACILITY_PATH, "w", encoding="utf-8") as f:
            json.dump([asdict(v) for v in self.facilities.values()], f, ensure_ascii=False,
                      indent=1)

    def names(self) -> List[str]:
        with self.lock:
            return list(self.facilities.keys())

    def resolve(self, name: str):
        """環境名 → (Facility, 新規かどうか)。未登録なら初期値で登録する。"""
        name = (name or "").strip()
        if not name:
            return None, False
        with self.lock:
            if name in self.facilities:
                return self.facilities[name], False
            fac = preset_facility(name)
            self.facilities[name] = fac
            self._save()
            return fac, True

    def update_facility(self, fac: Facility):
        with self.lock:
            self.facilities[fac.name] = fac
            self._save()

    def delete(self, name: str):
        with self.lock:
            self.facilities.pop(name, None)
            self.status.pop(name, None)
            self.maps.pop(name, None)
            self._save()
            self._save_status()

    # ---------------- 判定結果の共有（親 → 子） ----------------
    def _save_status(self):
        with open(STATUS_PATH, "w", encoding="utf-8") as f:
            json.dump(self.status, f, ensure_ascii=False, indent=1)

    def publish(self, name: str, r, map_rgb, ms: float, log: bool):
        now = datetime.now()
        row = {"facility": name, "time": now.strftime("%Y-%m-%d %H:%M:%S"),
               "total": r.total, "used": r.used, "bag": r.bag, "free": r.free,
               "rate": round(r.rate, 3), "level": r.level, "ms": round(ms, 1)}
        with self.lock:
            self.status[name] = row
            self.maps[name] = map_rgb
            self._save_status()
            if log:
                self.history.setdefault(name, []).append(row)
                self.history[name] = self.history[name][-500:]
                os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
                new = not os.path.exists(LOG_PATH)
                with open(LOG_PATH, "a", newline="", encoding="utf-8-sig") as f:
                    w = csv.DictWriter(f, fieldnames=list(row.keys()))
                    if new:
                        w.writeheader()
                    w.writerow(row)
        return now

    def get(self, name: str):
        with self.lock:
            return (self.status.get(name), self.maps.get(name),
                    list(self.history.get(name, [])))

    def overview(self) -> List[list]:
        """子アプリの一覧表：[環境, 種類, 混雑度, 空き/総席, 最終更新]"""
        icon = {"空きあり": "🟢", "やや混雑": "🟡", "満席": "🔴", "判定不可": "⚪"}
        rows = []
        with self.lock:
            for n, fac in self.facilities.items():
                s = self.status.get(n)
                if s:
                    rows.append([n, fac.kind, f"{icon.get(s['level'], '')} {s['level']}",
                                 f"{s['free']} / {s['total']}", s["time"][11:]])
                else:
                    rows.append([n, fac.kind, "⚪ データなし", "- / -", "-"])
        return rows


STORE = FacilityStore()
