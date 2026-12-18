// parent.js ― 親アプリ（カメラ側）
//  ① 環境名を入力/選択 → 登録済みなら設定を読み込み、未登録なら名前から種類を推定して登録
//  ② 環境の設定（座席数・しきい値）と照合
//  ③ カメラ映像を YOLO で検知 → 座席ごとに判定 → 混雑度を計算 → 子アプリへ送る（映像は送らない）

import { MODEL_URL, MODEL_SIZE, USE_WEBGPU, PUBLISH_SEC, HISTORY_SEC } from "./config.js";
import { PRESETS, presetFacility } from "./presets.js";
import { openStore, safeName } from "./store.js";
import { YoloDetector } from "./detector.js";
import { judgeSeats, Smoother, LEVEL_STYLE, STATE_COLOR } from "./seat_logic.js";

const $ = (id) => document.getElementById(id);
const pct = (v) => Math.round(v * 100) + "%";
let store, detector, fac, stream, running = false, wakeLock = null;
const smoother = new Smoother(5);
let lastPublish = 0, lastHistory = 0, lastKey = "";

// ---------------- 環境の設定 ----------------
$("kind").innerHTML = Object.keys(PRESETS).map((k) => `<option>${k}</option>`).join("");
for (const id of ["busy", "full", "conf", "overlap"]) {
  $(id).addEventListener("input", () => ($(id + "V").textContent = id === "conf" ? $(id).value : pct(+$(id).value)));
}

function showFacility(f) {
  fac = f;
  $("facName").value = f.name;
  $("kind").value = f.kind;
  $("total").value = f.total_seats;
  $("busy").value = f.busy_thr; $("full").value = f.full_thr;
  $("conf").value = f.conf; $("overlap").value = f.overlap;
  $("unmatched").checked = !!f.count_unmatched;
  for (const id of ["busy", "full", "conf", "overlap"]) $(id).dispatchEvent(new Event("input"));
  smoother.reset();
}

function facilityFromForm() {
  const busy = +$("busy").value;
  return {
    name: safeName($("facName").value), kind: $("kind").value,
    total_seats: Math.max(0, parseInt($("total").value || "0", 10)),
    busy_thr: busy, full_thr: Math.max(+$("full").value, busy),
    conf: +$("conf").value, overlap: +$("overlap").value,
    count_unmatched: $("unmatched").checked, note: PRESETS[$("kind").value].note,
  };
}

async function switchFacility() {
  const name = safeName($("facName").value);
  if (!name) { $("facMsg").textContent = "環境名を入力してください。"; return; }
  let f = await store.getFacility(name);
  if (f) {
    $("facMsg").textContent = `✅「${f.name}」（${f.kind}モード）の設定を読み込みました。`;
  } else {
    f = presetFacility(name);
    await store.saveFacility(f);
    $("facMsg").textContent = `🆕「${f.name}」を新規登録しました（名前から${f.kind}モードを推定）。座席数を確認して保存してください。`;
    $("settings").open = true;
  }
  if (f.note) $("facMsg").textContent += `　💡${f.note}`;
  showFacility(f);
}

$("switchBtn").onclick = switchFacility;
$("facName").addEventListener("keydown", (e) => e.key === "Enter" && switchFacility());
$("facName").addEventListener("change", () => {
  if ([...$("facList").options].some((o) => o.value === $("facName").value)) switchFacility();
});
$("kind").addEventListener("change", () => {
  const p = PRESETS[$("kind").value];
  showFacility({ ...facilityFromForm(), kind: $("kind").value, ...p });
  $("facMsg").textContent = `💡${$("kind").value}モードの初期値を入れました。${p.note}`;
});
$("saveBtn").onclick = async () => {
  const f = facilityFromForm();
  if (!f.name) return;
  await store.saveFacility(f);
  fac = f;
  $("facMsg").textContent = `💾「${f.name}」を保存しました（${f.kind}・${f.total_seats}席・やや混雑 ${pct(f.busy_thr)}〜・満席 ${pct(f.full_thr)}〜）`;
};
$("delBtn").onclick = async () => {
  const name = safeName($("facName").value);
  if (["図書館", "学食"].includes(name)) { $("facMsg").textContent = "最初から登録されている環境は削除できません。"; return; }
  if ($("delBtn").dataset.sure !== name) {
    $("delBtn").dataset.sure = name;
    $("delBtn").textContent = "もう一度押すと削除";
    return;
  }
  await store.deleteFacility(name);
  $("delBtn").dataset.sure = ""; $("delBtn").textContent = "🗑 この環境を削除";
  $("facName").value = "図書館";
  await switchFacility();
  $("facMsg").textContent = `🗑「${name}」を削除しました。`;
};

// ---------------- 判定と描画 ----------------
const view = $("view"), vctx = view.getContext("2d");
const pix = document.createElement("canvas"), pctx = pix.getContext("2d");

function draw(src, w, h, r, privacy) {
  const scale = Math.min(1, 960 / w);
  view.width = Math.round(w * scale); view.height = Math.round(h * scale);
  vctx.drawImage(src, 0, 0, view.width, view.height);
  const S = (b) => b.map((v) => v * scale);
  if (privacy) {                                   // 人物の上部30%をモザイク
    for (const p of r.persons) {
      const [x1, y1, x2, y2] = S(p.box);
      const hh = (y2 - y1) * 0.3, ww = x2 - x1;
      if (ww < 4 || hh < 4) continue;
      pix.width = Math.max(1, Math.round(ww / 12)); pix.height = Math.max(1, Math.round(hh / 12));
      pctx.drawImage(view, x1, y1, ww, hh, 0, 0, pix.width, pix.height);
      vctx.imageSmoothingEnabled = false;
      vctx.drawImage(pix, 0, 0, pix.width, pix.height, x1, y1, ww, hh);
      vctx.imageSmoothingEnabled = true;
    }
  }
  vctx.lineWidth = 3;
  vctx.font = "bold 14px system-ui, sans-serif";
  for (const s of r.seats) {
    const [x1, y1, x2, y2] = S(s.box);
    const c = STATE_COLOR[s.state];
    vctx.fillStyle = c + "40"; vctx.fillRect(x1, y1, x2 - x1, y2 - y1);
    vctx.strokeStyle = c; vctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    const t = { free: "空き", used: "使用中", bag: "荷物" }[s.state];
    const tw = vctx.measureText(t).width + 8;
    vctx.fillStyle = c; vctx.fillRect(x1, Math.max(0, y1 - 20), tw, 20);
    vctx.fillStyle = "#fff"; vctx.fillText(t, x1 + 4, Math.max(15, y1 - 5));
  }
  vctx.lineWidth = 1; vctx.strokeStyle = "#3aa0ff";
  for (const p of r.persons) { const [x1, y1, x2, y2] = S(p.box); vctx.strokeRect(x1, y1, x2 - x1, y2 - y1); }
}

function showResult(r, ms, inferMs) {
  $("sFree").textContent = r.free; $("sUsed").textContent = r.used;
  $("sBag").textContent = r.bag; $("sTotal").textContent = r.total;
  $("sLevel").textContent = r.level;
  $("sLevel").className = "chip " + LEVEL_STYLE[r.level].cls;
  $("perf").textContent = `処理時間 ${ms.toFixed(0)} ms（うちAI推論 ${inferMs.toFixed(0)} ms）・入力 ${detector.size}px・${detector.backend === "webgpu" ? "GPU" : "CPU"}`;
}

async function analyze(src, w, h, smooth) {
  const f = facilityFromForm();
  const t0 = performance.now();
  const { dets, ms: inferMs } = await detector.detect(src, w, h, f.conf);
  let r = judgeSeats(dets, { overlap: f.overlap, countUnmatched: f.count_unmatched,
    fixedTotal: f.total_seats, busyThr: f.busy_thr, fullThr: f.full_thr });
  if (smooth) r = smoother.update(r, f.busy_thr, f.full_thr);
  draw(src, w, h, r, $("privacy").checked);
  const ms = performance.now() - t0;
  showResult(r, ms, inferMs);
  await publish(f, r, w, h, ms, !smooth);
}

// 子アプリへ送る：数値と座席の位置（0〜1に正規化）だけ。映像は送らない
async function publish(f, r, w, h, ms, force) {
  const now = Date.now();
  const key = `${r.free}/${r.total}/${r.level}`;
  const due = now - lastPublish >= PUBLISH_SEC * 1000 || (key !== lastKey && now - lastPublish >= 2000);
  if (!force && !due) return;
  lastPublish = now; lastKey = key;
  const st = {
    facility: f.name, kind: f.kind, time: now, total: r.total, used: r.used, bag: r.bag,
    free: r.free, rate: Math.round(r.rate * 1000) / 1000, level: r.level, ms: Math.round(ms),
    unmatched: r.unmatched, aspect: w / h,
    seats: r.seats.slice(0, 200).map((s) => ({
      x: +(((s.box[0] + s.box[2]) / 2) / w).toFixed(3), y: +(((s.box[1] + s.box[3]) / 2) / h).toFixed(3), s: s.state,
    })),
  };
  try {
    await store.publishStatus(f.name, st);
    if (force || now - lastHistory >= HISTORY_SEC * 1000) {
      lastHistory = now;
      await store.addHistory(f.name, { time: now, free: r.free, used: r.used, bag: r.bag, total: r.total, level: r.level });
    }
    $("sent").textContent = `📡 子アプリへ送信：${new Date(now).toLocaleTimeString("ja-JP")}（環境：${f.name}）`;
  } catch (e) {
    $("sent").textContent = "⚠️ 送信できませんでした：" + e.message;
  }
}

// ---------------- カメラ ----------------
async function startCamera() {
  if (!$("facName").value.trim()) { $("facMsg").textContent = "先に環境名を選んでください。"; return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false,
    });
  } catch (e) {
    $("perf").textContent = "⚠️ カメラを使えません：" + e.message + "（ブラウザの設定でカメラを許可してください）";
    return;
  }
  const v = $("video");
  v.srcObject = stream;
  await v.play();
  running = true;
  $("camBtn").textContent = "■ 停止";
  smoother.reset();
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* 非対応端末 */ }
  loop();
}

function stopCamera() {
  running = false;
  stream?.getTracks().forEach((t) => t.stop());
  $("camBtn").textContent = "▶ カメラ開始";
  wakeLock?.release?.(); wakeLock = null;
}

async function loop() {
  const v = $("video");
  while (running) {
    const t0 = performance.now();
    if (v.videoWidth) {
      try { await analyze(v, v.videoWidth, v.videoHeight, true); }
      catch (e) { $("perf").textContent = "⚠️ " + e.message; }
    }
    const wait = +$("interval").value - (performance.now() - t0);
    await new Promise((res) => setTimeout(res, Math.max(30, wait)));
  }
}

$("camBtn").onclick = () => (running ? stopCamera() : startCamera());
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && running) {
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* */ }
  }
});

$("photo").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file || !detector?.session) return;
  const img = new Image();
  img.src = URL.createObjectURL(file);
  await img.decode();
  try { await analyze(img, img.naturalWidth, img.naturalHeight, false); }
  catch (err) { $("perf").textContent = "⚠️ " + err.message; }
  URL.revokeObjectURL(img.src);
});

// ---------------- 起動 ----------------
{
  store = await openStore();
  $("mode").textContent = store.mode === "firebase" ? "Firebase 接続" : "お試しモード";
  if (store.error) { $("storeErr").textContent = store.error; $("storeErr").classList.remove("hidden"); }
  store.watchFacilities((list) => {
    $("facList").innerHTML = list.map((f) => `<option value="${String(f.name).replace(/[&<>"']/g, "")}"></option>`).join("");
  });
  const want = new URLSearchParams(location.search).get("env");
  if (want) $("facName").value = want;
  await switchFacility();

  detector = new YoloDetector(MODEL_URL, { size: MODEL_SIZE, useWebGPU: USE_WEBGPU });
  try {
    await detector.load((got, total) => {
      $("loadMsg").textContent = `AIモデルを読み込んでいます… ${(got / 1e6).toFixed(1)}${total ? " / " + (total / 1e6).toFixed(1) : ""} MB`;
      if (total) $("loadBar").style.width = (100 * got / total).toFixed(0) + "%";
    });
    $("loadMsg").textContent = `✅ AIモデル準備OK（YOLO・入力 ${detector.size}px・${detector.backend === "webgpu" ? "GPU" : "CPU"}）`;
    $("loadBar").style.width = "100%";
    $("camBtn").disabled = false;
  } catch (e) {
    $("loadMsg").textContent = "❌ " + e.message;
    $("loadMsg").classList.add("err");
  }
}
