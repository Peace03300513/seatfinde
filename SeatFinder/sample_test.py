"""
sample_test.py  ―  動作確認（アプリを起動せずに、画像で判定だけ試す）

  python sample_test.py                     COCO128 から「人と椅子が写った画像」を選んで判定
  python sample_test.py --images my_photos  自分で撮った写真のフォルダを判定
  python sample_test.py --env 学食          環境（モード）の設定を使って判定

結果は outputs/ フォルダに「判定画像＋空き状況マップ」を横に並べた PNG で保存される。
（提出用スクリーンショットにも使える）
"""
from __future__ import annotations

import argparse
import glob
import os
import urllib.request
import zipfile

import cv2
import numpy as np
from ultralytics import YOLO

from seat_logic import (LEVEL_EN, TARGET_CLASSES, detections_from_yolo, draw_result,
                        draw_seat_map, judge_seats)

BASE = os.path.dirname(os.path.abspath(__file__))
COCO128_URL = "https://github.com/ultralytics/assets/releases/download/v0.0.0/coco128.zip"
COCO128_DIR = os.path.join(BASE, "datasets", "coco128")


def ensure_coco128() -> str:
    if not os.path.isdir(COCO128_DIR):
        os.makedirs(os.path.dirname(COCO128_DIR), exist_ok=True)
        zpath = os.path.join(os.path.dirname(COCO128_DIR), "coco128.zip")
        print("COCO128 をダウンロード中…（約7MB）")
        urllib.request.urlretrieve(COCO128_URL, zpath)
        with zipfile.ZipFile(zpath) as z:
            z.extractall(os.path.dirname(COCO128_DIR))
    return COCO128_DIR


def pick_coco_images(n: int):
    root = ensure_coco128()
    picked = []
    for lbl in sorted(glob.glob(os.path.join(root, "labels", "train2017", "*.txt"))):
        with open(lbl) as f:
            cls = [int(line.split()[0]) for line in f if line.strip()]
        if 56 in cls and 0 in cls:                       # chair と person の両方
            picked.append(lbl.replace(os.sep + "labels" + os.sep, os.sep + "images" + os.sep)
                          .replace(".txt", ".jpg"))
    return picked[:n]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--images", default="", help="判定する画像フォルダ（省略時は COCO128）")
    ap.add_argument("--n", type=int, default=6)
    ap.add_argument("--model", default="yolo11n.pt")
    ap.add_argument("--env", default="", help="環境名（例：図書館、学食）。設定を使って判定")
    ap.add_argument("--out", default=os.path.join(BASE, "outputs"))
    a = ap.parse_args()

    if a.images:
        exts = ("*.jpg", "*.jpeg", "*.png", "*.JPG", "*.JPEG", "*.PNG")
        files = sorted(sum((glob.glob(os.path.join(a.images, e)) for e in exts), []))[:a.n]
    else:
        files = pick_coco_images(a.n)
    if not files:
        raise SystemExit("画像が見つかりません")

    kw = {}
    if a.env:
        from facility_store import STORE
        fac, _ = STORE.resolve(a.env)
        kw = dict(overlap_thr=fac.overlap, count_unmatched=fac.count_unmatched,
                  fixed_total=fac.total_seats, busy_thr=fac.busy_thr, full_thr=fac.full_thr)
        conf = fac.conf
        print(f"環境「{fac.name}」（{fac.kind}モード, {fac.total_seats}席）の設定で判定します")
    else:
        conf = 0.35

    model = YOLO(a.model)
    os.makedirs(a.out, exist_ok=True)
    print(f"\n{'画像':28s} {'空き/総席':>9s} {'混雑度':8s} {'推論ms':>7s}")
    for path in files:
        img = cv2.imread(path)
        res = model.predict(img, conf=conf, classes=TARGET_CLASSES, verbose=False)[0]
        r = judge_seats(detections_from_yolo(res), **kw)
        vis = draw_result(img, r)
        m = draw_seat_map(r, img.shape, width=max(360, int(img.shape[1] * 0.6)))
        m = cv2.resize(m, (int(m.shape[1] * vis.shape[0] / m.shape[0]), vis.shape[0]))  # 縦横比を保って高さをそろえる
        out = np.hstack([vis, m])
        name = os.path.splitext(os.path.basename(path))[0]
        cv2.imwrite(os.path.join(a.out, f"{name}_result.png"), out)
        print(f"{os.path.basename(path):28s} {r.free:>4d}/{r.total:<4d} {LEVEL_EN[r.level]:9s}"
              f"{res.speed['inference']:7.0f}")
    print(f"\n結果画像を保存しました → {a.out}")


if __name__ == "__main__":
    main()
