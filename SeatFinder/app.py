"""
app.py  ―  座席空き状況確認アプリ（班2）  親アプリ ＋ 子アプリ

  親アプリ（カメラ側・管理者用）  ポート 7860
    1. 環境名を入力または選択（例：「図書館」「学食」「図書館2階」）
       → 登録済みならその設定、未登録なら名前から種類を推定した初期値（モード）で登録
    2. 座席数・混雑度のしきい値などの環境設定を照合
    3. カメラ映像をYOLOで検知 → 座席ごとの空き/使用中/荷物を判定 → 混雑度を計算
    4. 結果（数値と空き状況マップ）を子アプリへ送る（カメラ映像そのものは送らない）

  子アプリ（利用者用）  ポート 7861
    ・全環境の一覧（混雑度・空き席数・最終更新）
    ・環境を選ぶと、混雑度・空き状況マップ・空き席数の推移を表示（3秒ごとに自動更新）
    ・URL の末尾に ?env=図書館 を付けると、その環境を選んだ状態で開く（QRコード掲示用）

実行（VS Code のターミナル、または「実行とデバッグ」から）
  python app.py              PCで親・子を起動 → ブラウザで http://localhost:7860（親）/ :7861（子）
  python app.py --lan        同じWi-Fiのスマホから子アプリを見られるようにする（http://PCのIP:7861）
  python app.py --share      公開URL（https://xxxx.gradio.live）を発行。スマホのカメラを親アプリで使うときはこれ
                             （スマホのブラウザは https でないとカメラを使えないため）
  python app.py --mode parent / --mode child   片方だけ起動
  ※ Google Colab で実行したときは自動で --share になる
"""
from __future__ import annotations

import argparse
import os
import socket
import sys
import time

import cv2
import gradio as gr
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from ultralytics import YOLO

from facility_store import PRESETS, STORE, Facility
from seat_logic import (TARGET_CLASSES, Smoother, detections_from_yolo, draw_result,
                        draw_seat_map, judge_seats, summary_text)

MODEL_CHOICES = ["yolo11n.pt", "yolo11s.pt", "yolov8n.pt"]
LOG_INTERVAL_SEC = 10      # カメラ判定の履歴は環境ごとに10秒に1回だけ記録
IMGSZ = 640
STALE_SEC = 60             # これ以上更新がなければ子アプリで「停止中の可能性」を表示

_models: dict = {}
_smoothers: dict = {}
_last_log: dict = {}


def get_model(name: str) -> YOLO:
    if name not in _models:
        _models[name] = YOLO(name)          # 初回は自動でダウンロードされる
    return _models[name]


# ===========================================================================
# 親アプリ（カメラ側）
# ===========================================================================
def _facility_from_ui(name, kind, total, busy, full, conf, overlap, count_unmatched) -> Facility:
    return Facility(name=name.strip(), kind=kind, total_seats=int(total or 0),
                    busy_thr=float(busy), full_thr=float(max(full, busy)), conf=float(conf),
                    overlap=float(overlap), count_unmatched=bool(count_unmatched),
                    note=PRESETS.get(kind, {}).get("note", ""))


def analyze(frame_rgb, fac: Facility, model_name, privacy, smooth_n, use_smoother):
    """1フレームを判定：検知 → 環境設定と照合 → 混雑度を計算。"""
    t0 = time.perf_counter()
    bgr = cv2.cvtColor(frame_rgb, cv2.COLOR_RGB2BGR)
    res = get_model(model_name).predict(bgr, conf=fac.conf, classes=TARGET_CLASSES,
                                        imgsz=IMGSZ, verbose=False)[0]
    r = judge_seats(detections_from_yolo(res), overlap_thr=fac.overlap,
                    count_unmatched=fac.count_unmatched, fixed_total=fac.total_seats,
                    busy_thr=fac.busy_thr, full_thr=fac.full_thr)
    if use_smoother:
        sm = _smoothers.setdefault(fac.name, Smoother(int(smooth_n)))
        if sm.n != int(smooth_n):
            sm.reset(int(smooth_n))
        r = sm.update(r, fac.busy_thr, fac.full_thr)
    vis = cv2.cvtColor(draw_result(bgr, r, privacy=privacy), cv2.COLOR_BGR2RGB)
    seat_map = cv2.cvtColor(draw_seat_map(r, frame_rgb.shape), cv2.COLOR_BGR2RGB)
    ms = (time.perf_counter() - t0) * 1000
    return vis, seat_map, r, ms, res.speed.get("inference", float("nan"))


def _send(fac: Facility, r, seat_map, ms, force_log: bool) -> str:
    """子アプリへ送る（共有ストアに書き込む）。"""
    now = time.time()
    log = force_log or now - _last_log.get(fac.name, 0) >= LOG_INTERVAL_SEC
    if log:
        _last_log[fac.name] = now
    t = STORE.publish(fac.name, r, seat_map, ms, log)
    return f"📡 子アプリへ送信：{t.strftime('%H:%M:%S')}（環境：{fac.name}）"


def on_switch(name):
    """環境名の入力・選択 → 登録済みなら読み込み、未登録なら初期値で新規登録。"""
    fac, is_new = STORE.resolve(name)
    if fac is None:
        return (gr.update(), gr.update(), gr.update(), gr.update(), gr.update(), gr.update(),
                gr.update(), gr.update(), "環境名を入力してください。")
    msg = (f"🆕 **「{fac.name}」を新規登録しました**（名前から **{fac.kind}モード** を推定）。"
           "座席数を確認して「設定を保存」を押してください。" if is_new else
           f"✅ **「{fac.name}」（{fac.kind}モード）** の設定を読み込みました。")
    if fac.note:
        msg += f"\n\n💡 {fac.note}"
    return (gr.update(choices=STORE.names(), value=fac.name), fac.kind, fac.total_seats,
            fac.busy_thr, fac.full_thr, fac.conf, fac.overlap, fac.count_unmatched, msg)


def on_kind(kind):
    """種類（モード）を変えたら、その初期値を入れる。"""
    p = PRESETS[kind]
    return (p["total_seats"], p["busy_thr"], p["full_thr"], p["conf"], p["overlap"],
            p["count_unmatched"], f"💡 {kind}モードの初期値を入れました。{p['note']}")


def on_save(name, kind, total, busy, full, conf, overlap, count_unmatched):
    if not (name or "").strip():
        return gr.update(), "環境名を入力してください。"
    fac = _facility_from_ui(name, kind, total, busy, full, conf, overlap, count_unmatched)
    STORE.update_facility(fac)
    return (gr.update(choices=STORE.names(), value=fac.name),
            f"💾 「{fac.name}」を保存しました（{fac.kind}モード・{fac.total_seats}席・"
            f"やや混雑 {fac.busy_thr:.0%}〜・満席 {fac.full_thr:.0%}〜）")


def on_delete(name):
    if name in ("図書館", "学食"):
        return gr.update(), "最初から登録されている環境は削除できません。"
    STORE.delete(name)
    return gr.update(choices=STORE.names(), value="図書館"), f"🗑 「{name}」を削除しました。"


def on_stream(frame, name, kind, total, busy, full, conf, overlap, count_unmatched,
              model_name, privacy, smooth_n):
    if frame is None:
        return None, "カメラを開始してください。", ""
    if not (name or "").strip():
        return None, "先に環境名を選んでください。", ""
    STORE.resolve(name)                    # 未登録の名前なら登録しておく
    fac = _facility_from_ui(name, kind, total, busy, full, conf, overlap, count_unmatched)
    vis, seat_map, r, ms, inf = analyze(frame, fac, model_name, privacy, smooth_n, True)
    sent = _send(fac, r, seat_map, ms, force_log=False)
    return vis, summary_text(r, ms) + f"（うちAI推論 {inf:.0f} ms）", sent


def on_image(img, name, kind, total, busy, full, conf, overlap, count_unmatched,
             model_name, privacy):
    if img is None:
        return None, None, "画像を選んでください。", ""
    if not (name or "").strip():
        return None, None, "先に環境名を選んでください。", ""
    STORE.resolve(name)
    fac = _facility_from_ui(name, kind, total, busy, full, conf, overlap, count_unmatched)
    vis, seat_map, r, ms, inf = analyze(img, fac, model_name, privacy, 1, False)
    sent = _send(fac, r, seat_map, ms, force_log=True)
    return vis, seat_map, summary_text(r, ms) + f"（うちAI推論 {inf:.0f} ms）", sent


def build_parent() -> gr.Blocks:
    first = STORE.resolve("図書館")[0]
    with gr.Blocks(title="親アプリ｜座席空き状況（カメラ側）") as demo:
        gr.Markdown("# 📷 親アプリ（カメラ側・管理者用）\n"
                    "環境名を選ぶか入力 → 座席数などを確認 → カメラで判定すると、"
                    "結果が **子アプリ（利用者用）** に送られます。")
        with gr.Row():
            fac_name = gr.Dropdown(STORE.names(), value=first.name, allow_custom_value=True,
                                   label="環境名（選択 or 入力。例：図書館／学食／図書館2階）",
                                   scale=3)
            switch_btn = gr.Button("この環境に切り替え", variant="primary", scale=1)
        fac_msg = gr.Markdown(f"✅ **「{first.name}」（{first.kind}モード）**")

        with gr.Accordion("🏫 環境の設定（座席数・混雑度の基準）", open=True):
            with gr.Row():
                kind = gr.Dropdown(list(PRESETS), value=first.kind, label="種類（モード）")
                total = gr.Number(first.total_seats, precision=0,
                                  label="総座席数（カメラに映る範囲。0=自動検出）")
                busy = gr.Slider(0.1, 1.0, first.busy_thr, step=0.05,
                                 label="『やや混雑』になる使用率")
                full = gr.Slider(0.1, 1.0, first.full_thr, step=0.05,
                                 label="『満席』になる使用率")
            with gr.Row():
                conf = gr.Slider(0.1, 0.9, first.conf, step=0.05, label="信頼度しきい値 (conf)")
                overlap = gr.Slider(0.05, 0.8, first.overlap, step=0.05,
                                    label="使用中と判定する重なり率（人物∩椅子／椅子）")
                count_unmatched = gr.Checkbox(first.count_unmatched,
                                              label="椅子が見えない人物も『使用中』に数える")
            with gr.Row():
                save_btn = gr.Button("💾 設定を保存")
                del_btn = gr.Button("🗑 この環境を削除", variant="stop")

        with gr.Accordion("⚙️ 表示・処理", open=False):
            with gr.Row():
                model_dd = gr.Dropdown(MODEL_CHOICES, value=MODEL_CHOICES[0], label="AIモデル")
                privacy = gr.Checkbox(True, label="顔付近にモザイク")
                smooth_n = gr.Slider(1, 15, 5, step=1, label="安定化フレーム数（中央値）")

        settings = [fac_name, kind, total, busy, full, conf, overlap, count_unmatched]
        switch_outputs = [fac_name, kind, total, busy, full, conf, overlap, count_unmatched,
                          fac_msg]
        switch_btn.click(on_switch, fac_name, switch_outputs)
        fac_name.select(on_switch, fac_name, switch_outputs)
        kind.input(on_kind, kind, [total, busy, full, conf, overlap, count_unmatched, fac_msg])
        save_btn.click(on_save, settings, [fac_name, fac_msg])
        del_btn.click(on_delete, fac_name, [fac_name, fac_msg])

        with gr.Tab("📷 カメラで判定（リアルタイム）"):
            gr.Markdown("スマホではカメラ切替ボタンで**背面カメラ**を選び、"
                        "座席全体が映る高い位置に固定してください。")
            with gr.Row():
                cam = gr.Image(sources=["webcam"], streaming=True, type="numpy", label="カメラ")
                cam_out = gr.Image(type="numpy", label="判定結果（管理者だけに表示）")
            with gr.Row():
                cam_md = gr.Markdown()
                cam_sent = gr.Markdown()
            cam.stream(on_stream, [cam, *settings, model_dd, privacy, smooth_n],
                       [cam_out, cam_md, cam_sent], stream_every=0.5, concurrency_limit=1)

        with gr.Tab("🖼 画像で判定"):
            with gr.Row():
                img_in = gr.Image(sources=["upload", "webcam", "clipboard"], type="numpy",
                                  label="入力画像")
                img_out = gr.Image(type="numpy", label="判定結果")
            btn = gr.Button("判定して子アプリへ送る", variant="primary")
            with gr.Row():
                with gr.Column():
                    img_md = gr.Markdown()
                    img_sent = gr.Markdown()
                img_map = gr.Image(type="numpy", label="子アプリに送る空き状況マップ")
            btn.click(on_image, [img_in, *settings, model_dd, privacy],
                      [img_out, img_map, img_md, img_sent])
    return demo


# ===========================================================================
# 子アプリ（利用者側）
# ===========================================================================
def _plot(rows):
    fig, ax = plt.subplots(figsize=(6, 2.6))
    rows = rows[-60:]
    if rows:
        x = [row["time"][11:] for row in rows]
        ax.plot(x, [row["free"] for row in rows], marker="o", label="free seats")
        ax.plot(x, [row["used"] + row["bag"] for row in rows], marker="s", label="used + bag")
        step = max(1, len(x) // 6)
        ax.set_xticks(range(0, len(x), step))
        ax.set_xticklabels(x[::step], rotation=30, fontsize=8)
        ax.legend(fontsize=8)
    else:
        ax.text(0.5, 0.5, "no data yet", ha="center", va="center")
    ax.set_ylabel("seats")
    ax.grid(alpha=0.3)
    fig.tight_layout()
    plt.close(fig)
    return fig


def child_view(name):
    overview = STORE.overview()
    if not name:
        return overview, "環境を選んでください。", None, _plot([])
    status, seat_map, hist = STORE.get(name)
    if status is None:
        return overview, f"### {name}\nまだデータがありません（カメラ側が未起動）。", None, _plot([])
    icon = {"空きあり": "🟢", "やや混雑": "🟡", "満席": "🔴", "判定不可": "⚪"}[status["level"]]
    age = time.time() - time.mktime(time.strptime(status["time"], "%Y-%m-%d %H:%M:%S"))
    text = (f"# {name}\n## {icon} {status['level']}\n\n"
            f"**空き席：{status['free']} 席** ／ 総座席：{status['total']} 席"
            f"（使用率 {status['rate'] * 100:.0f}%）\n\n"
            f"最終更新：{status['time'][11:]}（{age:.0f} 秒前）")
    if age > STALE_SEC:
        text += "\n\n⚠️ 1分以上更新されていません（カメラ停止中の可能性があります）"
    return overview, text, seat_map, _plot(hist)


def child_load(request: gr.Request):
    names = STORE.names()
    env = request.query_params.get("env") if request else None
    value = env if env in names else (names[0] if names else None)
    return gr.update(choices=names, value=value)


def build_child() -> gr.Blocks:
    with gr.Blocks(title="座席の空き状況") as demo:
        gr.Markdown("# 🪑 座席の空き状況\n行く前にチェック！ 環境を選ぶと混み具合がわかります"
                    "（3秒ごとに自動更新。カメラ映像は表示しません）。")
        overview = gr.Dataframe(headers=["環境", "種類", "混雑度", "空き / 総席", "最終更新"],
                                interactive=False, label="すべての環境")
        with gr.Row():
            sel = gr.Dropdown(STORE.names(), label="環境を選択", scale=3)
            refresh = gr.Button("🔄 環境リストを更新", scale=1)
        status = gr.Markdown()
        with gr.Row():
            seat_map = gr.Image(type="numpy", label="空き状況マップ（緑=空き 赤=使用中 橙=荷物）")
            plot = gr.Plot(label="空き席数の推移")
        outs = [overview, status, seat_map, plot]
        demo.load(child_load, None, sel).then(child_view, sel, outs)
        refresh.click(lambda: gr.update(choices=STORE.names()), None, sel)
        sel.change(child_view, sel, outs)
        gr.Timer(3.0).tick(child_view, sel, outs)
    return demo


# ===========================================================================
def _in_colab() -> bool:
    return "google.colab" in sys.modules or "COLAB_RELEASE_TAG" in os.environ


def _lan_ip() -> str:
    """このPCの LAN 内 IP アドレス（実際の通信はしない）。"""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="座席空き状況確認アプリ（親アプリ＋子アプリ）")
    ap.add_argument("--mode", choices=["both", "parent", "child"], default="both")
    ap.add_argument("--share", action="store_true",
                    help="公開URL（gradio.live）を発行する。スマホのカメラを使うときに必要")
    ap.add_argument("--lan", action="store_true",
                    help="同じWi-Fi内の端末からアクセスできるようにする（0.0.0.0 で待ち受け）")
    ap.add_argument("--no-browser", action="store_true", help="起動時にブラウザを開かない")
    ap.add_argument("--parent-port", type=int, default=7860)
    ap.add_argument("--child-port", type=int, default=7861)
    args = ap.parse_args()

    colab = _in_colab()
    share = args.share or colab
    host = "0.0.0.0" if args.lan else "127.0.0.1"
    open_browser = not (args.no_browser or colab)

    apps = []
    if args.mode in ("both", "parent"):
        print("AIモデルを読み込み中…（初回はダウンロードするので少し時間がかかります）")
        get_model(MODEL_CHOICES[0])
        p = build_parent()
        p.queue().launch(share=share, server_name=host, server_port=args.parent_port,
                         prevent_thread_lock=True, inbrowser=open_browser)
        apps.append(("親アプリ（カメラ側・管理者用）", p, args.parent_port))
    if args.mode in ("both", "child"):
        c = build_child()
        c.queue().launch(share=share, server_name=host, server_port=args.child_port,
                         prevent_thread_lock=True, inbrowser=open_browser)
        apps.append(("子アプリ（利用者用）", c, args.child_port))

    print("\n" + "=" * 70)
    for title, a, port in apps:
        print(f"{title}")
        print(f"   このPC     : http://localhost:{port}")
        if args.lan:
            print(f"   同じWi-Fi  : http://{_lan_ip()}:{port}")
        if a.share_url:
            print(f"   公開URL    : {a.share_url}")
    print("※ 子アプリのURLの末尾に ?env=図書館 を付けると、その環境で開きます")
    if not share:
        print("※ スマホのカメラを親アプリで使うときは --share を付けて起動してください")
    print("=" * 70 + "\n止めるときは Ctrl+C（VS Code ではデバッグの停止ボタン）")
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        for _, a, _ in apps:
            a.close()
