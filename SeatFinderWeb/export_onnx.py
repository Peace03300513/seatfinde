"""
export_onnx.py ― YOLO をスマホのブラウザ用（ONNX形式）に変換する
Google Colab または VS Code で実行:   python export_onnx.py
できた yolo11n.onnx を SeatFinderWeb/model/ に入れる。

--imgsz を小さくすると（例: 416）スマホでの処理が速くなるが、小さい椅子を見落としやすくなる。
その場合は js/config.js の MODEL_SIZE も同じ値にする。
"""
import argparse
import shutil

from ultralytics import YOLO

ap = argparse.ArgumentParser()
ap.add_argument("--model", default="yolo11n.pt")
ap.add_argument("--imgsz", type=int, default=640)
a = ap.parse_args()

path = YOLO(a.model).export(format="onnx", imgsz=a.imgsz, opset=12, simplify=True, dynamic=False)
out = a.model.replace(".pt", ".onnx")
if path != out:
    shutil.copy(path, out)
print(f"\n✅ 変換できました: {out}（入力 {a.imgsz}px）→ SeatFinderWeb/model/ に入れてください")
