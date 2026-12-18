"""
seat_logic.py
座席空き状況確認アプリ（班2）の「後処理」部分。

YOLO（COCO事前学習済み）の検出結果（person / chair など）から、
  - 各座席の状態（空き / 使用中 / 荷物あり）
  - 空き席数・混雑度（空きあり / やや混雑 / 満席）
  - プライバシー配慮した表示画像（顔付近のモザイク）
  - カメラ映像を使わない「空き状況マップ」
を作る。YOLO に依存しないので、単体でテストできる。
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np

# ---- COCO のクラス番号（YOLO の事前学習モデルと共通） -----------------------
PERSON = 0
SEAT_CLASSES = {56: "chair", 57: "couch", 13: "bench"}            # 座席とみなす物体
BELONGING_CLASSES = {24: "backpack", 26: "handbag", 28: "suitcase",
                     63: "laptop"}                                 # 荷物（席取り）とみなす物体
TARGET_CLASSES = [PERSON, *SEAT_CLASSES.keys(), *BELONGING_CLASSES.keys()]

# ---- 表示色（BGR） -----------------------------------------------------------
COLOR_FREE = (80, 200, 60)      # 緑：空き
COLOR_USED = (60, 60, 230)      # 赤：使用中
COLOR_BAG = (0, 170, 255)       # 橙：荷物あり
COLOR_PERSON = (230, 160, 40)   # 青：人物

# ---- 混雑度のしきい値（使用率） ---------------------------------------------
# 使用率 < busy_thr → 空きあり / < full_thr → やや混雑 / それ以上 → 満席（環境ごとに変更可）
LEVEL_EN = {"空きあり": "AVAILABLE", "やや混雑": "BUSY", "満席": "FULL", "判定不可": "N/A"}


@dataclass
class Detection:
    cls: int
    name: str
    conf: float
    box: Tuple[float, float, float, float]  # x1, y1, x2, y2（ピクセル）


@dataclass
class Seat:
    box: Tuple[float, float, float, float]
    state: str  # "free" / "used" / "bag"
    conf: float


@dataclass
class SeatResult:
    seats: List[Seat] = field(default_factory=list)
    persons: List[Detection] = field(default_factory=list)
    belongings: List[Detection] = field(default_factory=list)
    unmatched_persons: int = 0      # 座席に重ならない人物（椅子が隠れて見えない等）
    total: int = 0                  # 総座席数
    used: int = 0                   # 使用中（人）
    bag: int = 0                    # 荷物のみ
    free: int = 0                   # 空き
    rate: float = 0.0               # 使用率 = (used + bag) / total
    level: str = "判定不可"


# ---------------------------------------------------------------------------
# YOLO の結果 → Detection のリスト
# ---------------------------------------------------------------------------
def detections_from_yolo(result) -> List[Detection]:
    """ultralytics の Results 1件を Detection のリストに変換する。"""
    dets: List[Detection] = []
    if result.boxes is None or len(result.boxes) == 0:
        return dets
    xyxy = result.boxes.xyxy.cpu().numpy()
    cls = result.boxes.cls.cpu().numpy().astype(int)
    conf = result.boxes.conf.cpu().numpy()
    names = result.names
    for b, c, p in zip(xyxy, cls, conf):
        dets.append(Detection(int(c), names.get(int(c), str(c)), float(p), tuple(map(float, b))))
    return dets


# ---------------------------------------------------------------------------
# 幾何計算
# ---------------------------------------------------------------------------
def _area(b) -> float:
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])


def _inter(a, b) -> float:
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    return max(0.0, x2 - x1) * max(0.0, y2 - y1)


def _expand(b, ratio: float):
    w, h = b[2] - b[0], b[3] - b[1]
    return (b[0] - w * ratio, b[1] - h * ratio, b[2] + w * ratio, b[3] + h * ratio)


def _center_in(inner, outer) -> bool:
    cx, cy = (inner[0] + inner[2]) / 2, (inner[1] + inner[3]) / 2
    return outer[0] <= cx <= outer[2] and outer[1] <= cy <= outer[3]


def _nms_seats(seats: List[Detection], iou_thr: float = 0.5) -> List[Detection]:
    """chair と couch が同じ場所で二重に検出されたときに 1 つにまとめる。"""
    seats = sorted(seats, key=lambda d: d.conf, reverse=True)
    keep: List[Detection] = []
    for s in seats:
        ok = True
        for k in keep:
            inter = _inter(s.box, k.box)
            union = _area(s.box) + _area(k.box) - inter
            if union > 0 and inter / union > iou_thr:
                ok = False
                break
        if ok:
            keep.append(s)
    return keep


def _level(rate: float, free: int, total: int,
           busy_thr: float = 0.5, full_thr: float = 0.8) -> str:
    """使用率 rate から混雑度を決める（しきい値は環境ごとに変えられる）。"""
    if total <= 0:
        return "判定不可"
    if free <= 0 or rate >= full_thr:
        return "満席"
    if rate >= busy_thr:
        return "やや混雑"
    return "空きあり"


# ---------------------------------------------------------------------------
# メインの判定
# ---------------------------------------------------------------------------
def judge_seats(dets: List[Detection],
                overlap_thr: float = 0.25,
                count_unmatched: bool = True,
                fixed_total: int = 0,
                busy_thr: float = 0.5,
                full_thr: float = 0.8) -> SeatResult:
    """
    検出結果から座席の状態を判定する。

    overlap_thr     : 「人物と椅子の重なり面積 / 椅子の面積」がこの値以上なら使用中
    count_unmatched : 椅子と重ならない人物を「見えない椅子に座っている」とみなして使用中に数える
    fixed_total     : 0 より大きいとき、総座席数をこの値に固定する（管理者が事前に設定）
                      → 人が座って椅子が隠れても空き席数がぶれにくい
    """
    persons = [d for d in dets if d.cls == PERSON]
    seat_dets = _nms_seats([d for d in dets if d.cls in SEAT_CLASSES])
    belongings = [d for d in dets if d.cls in BELONGING_CLASSES]

    seats: List[Seat] = []
    matched_person = [False] * len(persons)
    for s in seat_dets:
        sa = _area(s.box) or 1.0
        state = "free"
        # 1) 人物が重なっていれば使用中
        for i, p in enumerate(persons):
            if _inter(s.box, p.box) / sa >= overlap_thr:
                state = "used"
                matched_person[i] = True
        # 2) 人はいないが荷物が置いてあれば「荷物あり」
        if state == "free":
            region = _expand(s.box, 0.2)
            if any(_center_in(b.box, region) for b in belongings):
                state = "bag"
        seats.append(Seat(s.box, state, s.conf))

    unmatched = matched_person.count(False) if count_unmatched else 0
    used = sum(1 for s in seats if s.state == "used") + unmatched
    bag = sum(1 for s in seats if s.state == "bag")

    if fixed_total > 0:
        total = fixed_total
        used = min(used, total)
        bag = min(bag, total - used)
    else:
        total = len(seats) + unmatched
    free = max(total - used - bag, 0)
    rate = (used + bag) / total if total > 0 else 0.0

    return SeatResult(seats, persons, belongings, unmatched, total, used, bag, free,
                      rate, _level(rate, free, total, busy_thr, full_thr))


# ---------------------------------------------------------------------------
# リアルタイム映像向け：直近 N フレームで数値を安定化
# ---------------------------------------------------------------------------
class Smoother:
    """フレームごとのばらつき（チラつき）を、直近 N フレームの中央値で抑える。"""

    def __init__(self, n: int = 5):
        self.n = n
        self.buf: deque = deque(maxlen=n)

    def reset(self, n: Optional[int] = None):
        if n:
            self.n = n
        self.buf = deque(maxlen=self.n)

    def update(self, r: SeatResult, busy_thr: float = 0.5, full_thr: float = 0.8) -> SeatResult:
        self.buf.append((r.total, r.used, r.bag))
        arr = np.array(self.buf)
        total, used, bag = (int(round(v)) for v in np.median(arr, axis=0))
        free = max(total - used - bag, 0)
        rate = (used + bag) / total if total > 0 else 0.0
        return SeatResult(r.seats, r.persons, r.belongings, r.unmatched_persons,
                          total, used, bag, free, rate,
                          _level(rate, free, total, busy_thr, full_thr))


# ---------------------------------------------------------------------------
# 描画
# ---------------------------------------------------------------------------
def blur_faces(img: np.ndarray, persons: List[Detection], head_ratio: float = 0.3) -> np.ndarray:
    """人物の上部（頭のあたり）にモザイクをかける。"""
    out = img.copy()
    h, w = out.shape[:2]
    for p in persons:
        x1, y1, x2, y2 = p.box
        hy2 = y1 + (y2 - y1) * head_ratio
        xa, ya, xb, yb = int(max(0, x1)), int(max(0, y1)), int(min(w, x2)), int(min(h, hy2))
        if xb - xa < 4 or yb - ya < 4:
            continue
        roi = out[ya:yb, xa:xb]
        small = cv2.resize(roi, (max(1, (xb - xa) // 12), max(1, (yb - ya) // 12)),
                           interpolation=cv2.INTER_LINEAR)
        out[ya:yb, xa:xb] = cv2.resize(small, (xb - xa, yb - ya), interpolation=cv2.INTER_NEAREST)
    return out


def _put_label(img, text, x, y, color):
    (tw, th), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, 0.5, 1)
    y = max(y, th + 4)
    cv2.rectangle(img, (x, y - th - 4), (x + tw + 4, y), color, -1)
    cv2.putText(img, text, (x + 2, y - 3), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255, 255, 255), 1,
                cv2.LINE_AA)


def draw_result(img: np.ndarray, r: SeatResult, privacy: bool = True,
                show_persons: bool = True) -> np.ndarray:
    """カメラ画像に座席の状態を重ねて描く（RGB/BGR どちらでも可。色は BGR 前提）。"""
    out = blur_faces(img, r.persons) if privacy else img.copy()
    overlay = out.copy()
    color_of = {"free": COLOR_FREE, "used": COLOR_USED, "bag": COLOR_BAG}
    label_of = {"free": "FREE", "used": "USED", "bag": "BAG"}
    for s in r.seats:
        x1, y1, x2, y2 = map(int, s.box)
        cv2.rectangle(overlay, (x1, y1), (x2, y2), color_of[s.state], -1)
    out = cv2.addWeighted(overlay, 0.25, out, 0.75, 0)
    for s in r.seats:
        x1, y1, x2, y2 = map(int, s.box)
        cv2.rectangle(out, (x1, y1), (x2, y2), color_of[s.state], 2)
        _put_label(out, f"{label_of[s.state]} {s.conf:.2f}", x1, y1, color_of[s.state])
    if show_persons:
        for p in r.persons:
            x1, y1, x2, y2 = map(int, p.box)
            cv2.rectangle(out, (x1, y1), (x2, y2), COLOR_PERSON, 1)
    # 上部に集計バー
    bar = f"FREE {r.free}/{r.total}  USED {r.used}  BAG {r.bag}  [{LEVEL_EN[r.level]}]"
    scale = 0.6
    while scale > 0.3 and cv2.getTextSize(bar, cv2.FONT_HERSHEY_SIMPLEX, scale, 1)[0][0] > out.shape[1] - 16:
        scale -= 0.05                                   # 小さい画像でも文字がはみ出さないように
    cv2.rectangle(out, (0, 0), (out.shape[1], 28), (30, 30, 30), -1)
    cv2.putText(out, bar, (8, 20), cv2.FONT_HERSHEY_SIMPLEX, scale, (255, 255, 255), 1, cv2.LINE_AA)
    return out


def draw_seat_map(r: SeatResult, img_shape: Tuple[int, int], width: int = 480) -> np.ndarray:
    """
    カメラ画像を使わない「空き状況マップ」（プライバシー配慮版）。
    座席の位置（画像内の位置）を〇で並べ、空き=緑 / 使用中=赤 / 荷物=橙 で表示する。
    """
    h0, w0 = img_shape[:2]
    height = int(width * h0 / max(w0, 1)) + 60
    m = np.full((height, width, 3), 245, np.uint8)
    sx = width / max(w0, 1)
    sy = (height - 60) / max(h0, 1)
    color_of = {"free": COLOR_FREE, "used": COLOR_USED, "bag": COLOR_BAG}
    rad = max(8, int(width / 30))
    for s in r.seats:
        cx = int((s.box[0] + s.box[2]) / 2 * sx)
        cy = int((s.box[1] + s.box[3]) / 2 * sy)
        cv2.circle(m, (cx, cy), rad, color_of[s.state], -1, cv2.LINE_AA)
        cv2.circle(m, (cx, cy), rad, (90, 90, 90), 1, cv2.LINE_AA)
    # 凡例
    y = height - 30
    x = 10
    for key, text in (("free", "FREE"), ("used", "USED"), ("bag", "BAG")):
        cv2.circle(m, (x + 8, y), 8, color_of[key], -1, cv2.LINE_AA)
        cv2.putText(m, text, (x + 22, y + 5), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (50, 50, 50), 1,
                    cv2.LINE_AA)
        x += 90
    if r.unmatched_persons:
        cv2.putText(m, f"+{r.unmatched_persons} hidden seat(s) used", (x, y + 5),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (60, 60, 230), 1, cv2.LINE_AA)
    return m


def summary_text(r: SeatResult, ms: Optional[float] = None) -> str:
    """利用者向けの日本語サマリー（Markdown）。"""
    icon = {"空きあり": "🟢", "やや混雑": "🟡", "満席": "🔴", "判定不可": "⚪"}[r.level]
    lines = [
        f"## {icon} {r.level}",
        f"**空き席：{r.free} 席** ／ 総座席：{r.total} 席",
        f"使用中：{r.used} 席　荷物あり：{r.bag} 席　使用率：{r.rate * 100:.0f}%",
    ]
    if ms is not None:
        lines.append(f"処理時間：{ms:.0f} ms / 枚")
    return "\n\n".join(lines)
