// detector.js ― YOLO（ONNX形式）をスマホのブラウザで動かす
//
// onnxruntime-web（グローバル変数 ort）を使う。モデルは model/yolo11n.onnx。
// YOLO11 / YOLOv8 の出力は [1, 84, N]：先頭4つが箱（中心x, 中心y, 幅, 高さ）、残り80がCOCO各クラスのスコア。

import { TARGET_CLASSES } from "./seat_logic.js";

export class YoloDetector {
  constructor(modelUrl, { size = 640, useWebGPU = false } = {}) {
    this.modelUrl = modelUrl;
    this.session = null;
    this.size = size;
    this.useWebGPU = useWebGPU;
    this.backend = "";
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
  }

  // モデルを読み込む（onProgress(受信バイト, 全体バイト)）
  async load(onProgress) {
    const res = await fetch(this.modelUrl);
    if (!res.ok) throw new Error(`モデルが見つかりません（${this.modelUrl}）。model フォルダに yolo11n.onnx を置いてください`);
    const total = Number(res.headers.get("Content-Length")) || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress?.(got, total);
    }
    const buf = new Uint8Array(got);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }

    ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/";
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    // WebGPU（速いが端末によっては不安定）は設定で ON のときだけ試し、だめなら WASM（CPU）
    const tries = this.useWebGPU && "gpu" in navigator ? ["webgpu", "wasm"] : ["wasm"];
    let lastErr;
    for (const ep of tries) {
      try {
        this.session = await ort.InferenceSession.create(buf, { executionProviders: [ep] });
        this.size = await this.probeSize();
        this.backend = ep;
        return;
      } catch (e) { lastErr = e; this.session = null; }
    }
    throw lastErr;
  }

  // 入力サイズを調べる（変換したときの imgsz。指定値 → 640 / 480 / 416 / 320 の順に試す）
  async probeSize() {
    for (const s of [...new Set([this.size, 640, 480, 416, 320])]) {
      try {
        const t = new ort.Tensor("float32", new Float32Array(3 * s * s), [1, 3, s, s]);
        await this.session.run({ [this.session.inputNames[0]]: t });
        return s;
      } catch (e) { /* 次のサイズへ */ }
    }
    throw new Error("モデルの入力サイズが分かりません（640/480/416/320 で変換してください）");
  }

  // 画像（video / img / canvas）を前処理：レターボックスで size×size に縮小し、RGB・0〜1・CHW に並べる
  preprocess(src, w, h) {
    const S = this.size;
    const r = Math.min(S / w, S / h);
    const nw = Math.round(w * r), nh = Math.round(h * r);
    const dx = Math.floor((S - nw) / 2), dy = Math.floor((S - nh) / 2);
    this.canvas.width = S; this.canvas.height = S;
    this.ctx.fillStyle = "rgb(114,114,114)";
    this.ctx.fillRect(0, 0, S, S);
    this.ctx.drawImage(src, 0, 0, w, h, dx, dy, nw, nh);
    const px = this.ctx.getImageData(0, 0, S, S).data;
    const plane = S * S;
    const data = new Float32Array(3 * plane);
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      data[i] = px[p] / 255;
      data[i + plane] = px[p + 1] / 255;
      data[i + 2 * plane] = px[p + 2] / 255;
    }
    return { tensor: new ort.Tensor("float32", data, [1, 3, S, S]), r, dx, dy };
  }

  /** 検出：戻り値 [{cls, conf, box:[x1,y1,x2,y2]}]（元画像のピクセル座標）と推論時間(ms) */
  async detect(src, w, h, conf = 0.35, iou = 0.45) {
    const { tensor, r, dx, dy } = this.preprocess(src, w, h);
    const t0 = performance.now();
    const out = await this.session.run({ [this.session.inputNames[0]]: tensor });
    const ms = performance.now() - t0;
    const o = out[this.session.outputNames[0]];
    const dets = decodeYolo(o.data, o.dims, conf, iou).map((d) => ({
      ...d,
      box: [
        clamp((d.box[0] - dx) / r, 0, w), clamp((d.box[1] - dy) / r, 0, h),
        clamp((d.box[2] - dx) / r, 0, w), clamp((d.box[3] - dy) / r, 0, h),
      ],
    }));
    return { dets, ms };
  }
}

const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

/** YOLO の生出力 [1, 4+C, N] → 対象クラスだけ、信頼度しきい値とクラスごとのNMSをかけた検出結果 */
export function decodeYolo(data, dims, conf = 0.35, iou = 0.45) {
  const [, rows, n] = dims;        // rows = 4 + クラス数
  const nc = rows - 4;
  const cand = [];
  for (let i = 0; i < n; i++) {
    let best = -1, bestS = conf;
    for (let c = 0; c < nc; c++) {
      if (!TARGET_CLASSES.has(c)) continue;
      const s = data[(4 + c) * n + i];
      if (s > bestS) { bestS = s; best = c; }
    }
    if (best < 0) continue;
    const cx = data[i], cy = data[n + i], bw = data[2 * n + i], bh = data[3 * n + i];
    cand.push({ cls: best, conf: bestS, box: [cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2] });
  }
  cand.sort((a, b) => b.conf - a.conf);
  const keep = [];
  for (const d of cand) {
    if (keep.length >= 300) break;
    if (keep.some((k) => k.cls === d.cls && iouOf(k.box, d.box) > iou)) continue;
    keep.push(d);
  }
  return keep;
}

function iouOf(a, b) {
  const iw = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const ih = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const i = iw * ih;
  const u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i;
  return u > 0 ? i / u : 0;
}
