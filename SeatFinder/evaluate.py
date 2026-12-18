"""
evaluate.py  ―  設計シートの評価指標を測るスクリプト

(1) AI性能   : Precision / Recall / mAP50（person・chair）     python evaluate.py coco
(2) 処理時間 : 1画像あたりの処理時間（ms）                      python evaluate.py speed [--images <フォルダ>]
(3) アプリ性能: 空き席数の判定正解率（自分たちで撮った写真）    python evaluate.py app --images <フォルダ> --labels labels.csv

labels.csv の形式（1行目は見出し）:
    filename,free_true,total_true
    seat01.jpg,3,8
    seat02.jpg,0,8
  total_true は空欄でもよい（その場合は空き席数だけ評価）。

注意: coco128 は COCO の学習データの一部なので、(1) の値は実力より高めに出る。
      本番に近い評価は (3) のように、実際の閲覧席で撮った写真で行う。
"""
from __future__ import annotations

import argparse
import csv
import glob
import os
import time

import cv2
import numpy as np
from ultralytics import YOLO

from seat_logic import TARGET_CLASSES, _level, detections_from_yolo, judge_seats

GOALS = {"mAP50": 0.85, "Precision": 0.90, "Recall": 0.90, "ms": 100}


def eval_coco(model_name: str, data: str):
    model = YOLO(model_name)
    m = model.val(data=data, imgsz=640, batch=16, plots=False, verbose=False)
    print("\n=== AI性能（{} / {}） ===".format(model_name, data))
    print(f"{'class':10s} {'Precision':>9s} {'Recall':>7s} {'mAP50':>7s}")
    rows = []
    for i, c in enumerate(m.ap_class_index):
        name = m.names[int(c)]
        if int(c) in (0, 56):                         # person, chair
            p, r, ap50, _ = m.box.class_result(i)
            rows.append((name, p, r, ap50))
    for name, p, r, ap50 in rows:
        print(f"{name:10s} {p:9.3f} {r:7.3f} {ap50:7.3f}")
    if rows:
        mp, mr, ma = (float(np.mean([x[k] for x in rows])) for k in (1, 2, 3))
        print(f"{'平均':10s} {mp:9.3f} {mr:7.3f} {ma:7.3f}")
        print(f"目標  Precision≥{GOALS['Precision']}  Recall≥{GOALS['Recall']}  mAP50≥{GOALS['mAP50']}")
        print("達成:", "Precision" if mp >= GOALS["Precision"] else "", "Recall" if mr >= GOALS["Recall"] else "",
              "mAP50" if ma >= GOALS["mAP50"] else "")
    return rows


def _images(folder: str):
    exts = ("*.jpg", "*.jpeg", "*.png", "*.JPG", "*.JPEG", "*.PNG")
    files = sorted(sum((glob.glob(os.path.join(folder, e)) for e in exts), []))
    if not files:
        raise SystemExit(f"画像が見つかりません: {folder}")
    return files


def eval_speed(model_name: str, folder: str, n: int):
    model = YOLO(model_name)
    files = _images(folder)[:n]
    model.predict(cv2.imread(files[0]), classes=TARGET_CLASSES, verbose=False)   # ウォームアップ
    total, infer = [], []
    for f in files:
        img = cv2.imread(f)
        t0 = time.perf_counter()
        res = model.predict(img, classes=TARGET_CLASSES, verbose=False)[0]
        judge_seats(detections_from_yolo(res))
        total.append((time.perf_counter() - t0) * 1000)
        infer.append(res.speed["inference"])
    print(f"\n=== 処理時間（{model_name}, {len(files)}枚） ===")
    print(f"全体（推論＋後処理）: 平均 {np.mean(total):.1f} ms / 最大 {np.max(total):.1f} ms")
    print(f"AI推論のみ        : 平均 {np.mean(infer):.1f} ms")
    print(f"目標 {GOALS['ms']} ms 以下 →", "達成" if np.mean(total) <= GOALS["ms"] else "未達")


def eval_app(model_name: str, folder: str, labels: str, conf: float, overlap: float,
             fixed_total: int, out_csv: str):
    model = YOLO(model_name)
    with open(labels, encoding="utf-8-sig") as f:
        gt = {row["filename"]: row for row in csv.DictReader(f)}
    rows, err = [], []
    exact = within1 = level_ok = 0
    for fname, row in gt.items():
        img = cv2.imread(os.path.join(folder, fname))
        if img is None:
            print("読めません:", fname)
            continue
        res = model.predict(img, conf=conf, classes=TARGET_CLASSES, verbose=False)[0]
        r = judge_seats(detections_from_yolo(res), overlap_thr=overlap, fixed_total=fixed_total)
        free_true = int(row["free_true"])
        total_true = int(row["total_true"]) if row.get("total_true") else None
        e = r.free - free_true
        err.append(abs(e))
        exact += e == 0
        within1 += abs(e) <= 1
        if total_true:
            lv_true = _level((total_true - free_true) / total_true, free_true, total_true)
            level_ok += lv_true == r.level
        else:
            lv_true = ""
        rows.append({"filename": fname, "free_true": free_true, "free_pred": r.free,
                     "total_pred": r.total, "level_true": lv_true, "level_pred": r.level})
    n = len(rows)
    if n == 0:
        raise SystemExit("評価できる画像がありません")
    print(f"\n=== アプリ性能（{n}枚） ===")
    print(f"空き席数 完全一致率 : {exact / n * 100:.1f} %")
    print(f"空き席数 ±1席以内  : {within1 / n * 100:.1f} %")
    print(f"空き席数 平均誤差   : {np.mean(err):.2f} 席")
    if any(r["level_true"] for r in rows):
        m = sum(1 for r in rows if r["level_true"])
        print(f"混雑度 一致率       : {level_ok / m * 100:.1f} %  （{m}枚）")
    with open(out_csv, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    print("結果を保存:", out_csv)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["coco", "speed", "app"])
    ap.add_argument("--model", default="yolo11n.pt")
    ap.add_argument("--data", default="coco128.yaml")
    ap.add_argument("--images", default="")
    ap.add_argument("--labels", default="labels.csv")
    ap.add_argument("--n", type=int, default=50)
    ap.add_argument("--conf", type=float, default=0.35)
    ap.add_argument("--overlap", type=float, default=0.25)
    ap.add_argument("--fixed_total", type=int, default=0)
    ap.add_argument("--out", default="app_eval_result.csv")
    a = ap.parse_args()
    if a.mode == "coco":
        eval_coco(a.model, a.data)
    elif a.mode == "speed":
        if not a.images:                       # 省略時は COCO128 の画像で測る
            from sample_test import ensure_coco128
            a.images = os.path.join(ensure_coco128(), "images", "train2017")
        eval_speed(a.model, a.images, a.n)
    else:
        eval_app(a.model, a.images, a.labels, a.conf, a.overlap, a.fixed_total, a.out)
