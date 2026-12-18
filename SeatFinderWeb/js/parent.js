// parent.js ― 親アプリ（管理者用）
//  0. 管理者ログイン（Firebase Authentication。お試しモードではログインなし）
//  ① 場所を選ぶ／好きなだけ追加する（名前から図書館・学食・自習室モードを推定）
//  ② 場所の設定（座席数・混雑の基準）
//  ③ カメラ映像を YOLO で検知 → 座席ごとに判定 → 混雑度を計算 → 子アプリへ送る（映像は送らない）
//  ④ 商品の在庫（在庫あり／少なめ／売り切れ）をボタン1つで切り替え → 子アプリへすぐ反映

import { MODEL_URL, MODEL_SIZE, USE_WEBGPU, PUBLISH_SEC, HISTORY_SEC } from "./config.js";
import { PRESETS, presetFacility, guessKind } from "./presets.js";
import { openStore, safeName, STOCK } from "./store.js";
import { YoloDetector } from "./detector.js";
import { judgeSeats, Smoother, LEVEL_STYLE, STATE_COLOR } from "./seat_logic.js";

const $ = (id) => document.getElementById(id);
const pct = (v) => Math.round(v * 100) + "%";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const errText = (e) => /permission|insufficient/i.test(e?.message || "")
  ? "権限がありません（Firestore のルールを新しいものに更新したか確認してください）"
  : (e?.message || String(e));

let store, detector, current = "", facilities = [], items = [], unwatchMenu = null;
let stream, running = false, wakeLock = null, started = false;
const smoother = new Smoother(5);
let lastPublish = 0, lastHistory = 0, lastKey = "";

// ===========================================================================
// 0. ログイン
// ===========================================================================
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginMsg").textContent = "ログイン中…";
  try {
    await store.signIn($("email").value.trim(), $("pw").value);
    $("pw").value = "";
    $("loginMsg").textContent = "";
  } catch (err) {
    $("loginMsg").textContent = /invalid|wrong|user-not-found|credential/i.test(err.code || err.message)
      ? "メールアドレスかパスワードが違います" : "ログインできません：" + (err.code || err.message);
  }
});
$("logoutBtn").onclick = async () => { stopCamera(); await store.signOut(); };

// ===========================================================================
// ① 場所の選択・追加・削除
// ===========================================================================
const kindOptions = Object.keys(PRESETS).map((k) => `<option>${k}</option>`).join("");
$("kind").innerHTML = kindOptions;
$("newKind").innerHTML = kindOptions;

function fillFacilitySelect() {
  const names = facilities.map((f) => f.name).sort((a, b) => a.localeCompare(b, "ja"));
  $("facSel").innerHTML = names.map((n) => {
    const f = facilities.find((x) => x.name === n);
    return `<option value="${esc(n)}">${esc(n)}（${esc(f.kind)}）</option>`;
  }).join("");
  if (current && names.includes(current)) $("facSel").value = current;
}

async function selectFacility(name) {
  const f = facilities.find((x) => x.name === name) || (await store.getFacility(name));
  if (!f) return;
  current = f.name;
  try { localStorage.setItem("sf:parentSel", current); } catch { /* */ }
  $("facSel").value = current;
  showFacility(f);
  $("facMsg").textContent = `✅「${f.name}」（${f.kind}モード）を選びました。` + (f.note ? `　💡${f.note}` : "");
  smoother.reset();
  lastKey = "";
  unwatchMenu?.();
  unwatchMenu = store.watchMenu(current, (list) => { items = list; renderItems(); });
}

$("facSel").addEventListener("change", () => selectFacility($("facSel").value));

$("addToggle").onclick = () => {
  $("addForm").classList.toggle("hidden");
  if (!$("addForm").classList.contains("hidden")) $("newName").focus();
};
let kindTouched = false;
function updateNewNote() {
  const p = PRESETS[$("newKind").value];
  $("newNote").textContent = `${$("newKind").value}モード：やや混雑 ${pct(p.busy_thr)}〜・満席 ${pct(p.full_thr)}〜。${p.note}`;
}
$("newName").addEventListener("input", () => {
  if (kindTouched) return;
  $("newKind").value = guessKind($("newName").value);
  $("newTotal").value = PRESETS[$("newKind").value].total_seats;
  updateNewNote();
});
$("newKind").addEventListener("change", () => {
  kindTouched = true;
  $("newTotal").value = PRESETS[$("newKind").value].total_seats;
  updateNewNote();
});
$("addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = safeName($("newName").value);
  if (!name) return;
  if (facilities.some((f) => f.name === name)) { $("facMsg").textContent = `「${name}」はもう登録されています。`; return; }
  const f = { ...presetFacility(name, $("newKind").value), total_seats: Math.max(0, parseInt($("newTotal").value || "0", 10)) };
  try {
    await store.saveFacility(f);
    facilities = [...facilities, f];
    fillFacilitySelect();
    await selectFacility(name);
    $("facMsg").textContent = `🆕「${name}」（${f.kind}モード・${f.total_seats}席）を追加しました。`;
    $("addForm").reset(); $("addForm").classList.add("hidden"); kindTouched = false;
  } catch (err) { $("facMsg").textContent = "⚠️ " + errText(err); }
});

// ===========================================================================
// ② 場所の設定
// ===========================================================================
for (const id of ["busy", "full", "conf", "overlap"]) {
  $(id).addEventListener("input", () => ($(id + "V").textContent = id === "conf" ? $(id).value : pct(+$(id).value)));
}
function showFacility(f) {
  $("kind").value = f.kind;
  $("total").value = f.total_seats;
  $("busy").value = f.busy_thr; $("full").value = f.full_thr;
  $("conf").value = f.conf; $("overlap").value = f.overlap;
  $("unmatched").checked = !!f.count_unmatched;
  for (const id of ["busy", "full", "conf", "overlap"]) $(id).dispatchEvent(new Event("input"));
}
function facilityFromForm() {
  const busy = +$("busy").value;
  return {
    name: current, kind: $("kind").value,
    total_seats: Math.max(0, parseInt($("total").value || "0", 10)),
    busy_thr: busy, full_thr: Math.max(+$("full").value, busy),
    conf: +$("conf").value, overlap: +$("overlap").value,
    count_unmatched: $("unmatched").checked, note: PRESETS[$("kind").value].note,
  };
}
$("kind").addEventListener("change", () => {
  const p = PRESETS[$("kind").value];
  showFacility({ ...facilityFromForm(), ...p, kind: $("kind").value });
  $("facMsg").textContent = `💡${$("kind").value}モードの初期値を入れました（保存を押すと確定）。${p.note}`;
});
$("saveBtn").onclick = async () => {
  if (!current) return;
  const f = facilityFromForm();
  try {
    await store.saveFacility(f);
    $("facMsg").textContent = `💾「${f.name}」を保存しました（${f.kind}・${f.total_seats}席・やや混雑 ${pct(f.busy_thr)}〜・満席 ${pct(f.full_thr)}〜）`;
  } catch (err) { $("facMsg").textContent = "⚠️ " + errText(err); }
};
$("delBtn").onclick = async () => {
  if (!current) return;
  if ($("delBtn").dataset.sure !== current) {
    $("delBtn").dataset.sure = current;
    $("delBtn").textContent = `もう一度押すと「${current}」を削除`;
    setTimeout(() => { $("delBtn").dataset.sure = ""; $("delBtn").textContent = "🗑 この場所を削除"; }, 5000);
    return;
  }
  const name = current;
  try {
    stopCamera();
    await store.deleteFacility(name);
    facilities = facilities.filter((f) => f.name !== name);
    current = "";
    fillFacilitySelect();
    if (facilities.length) await selectFacility($("facSel").value);
    $("facMsg").textContent = `🗑「${name}」を削除しました。`;
  } catch (err) { $("facMsg").textContent = "⚠️ " + errText(err); }
  $("delBtn").dataset.sure = ""; $("delBtn").textContent = "🗑 この場所を削除";
};

// ===========================================================================
// ③ カメラ判定
// ===========================================================================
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
  if (!current) throw new Error("先に場所を選んでください");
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
  const key = `${f.name}/${r.free}/${r.total}/${r.level}`;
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
    $("sent").textContent = `📡 子アプリへ送信：${new Date(now).toLocaleTimeString("ja-JP")}（${f.name}）`;
  } catch (e) {
    $("sent").textContent = "⚠️ 送信できませんでした：" + errText(e);
  }
}

async function startCamera() {
  if (!current) { $("facMsg").textContent = "先に場所を選んでください。"; return; }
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
  stream = null;
  $("camBtn").textContent = "▶ カメラ開始";
  wakeLock?.release?.(); wakeLock = null;
}
async function loop() {
  const v = $("video");
  while (running) {
    const t0 = performance.now();
    if (v.videoWidth) {
      try { await analyze(v, v.videoWidth, v.videoHeight, true); }
      catch (e) { $("perf").textContent = "⚠️ " + errText(e); }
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
  catch (err) { $("perf").textContent = "⚠️ " + errText(err); }
  URL.revokeObjectURL(img.src);
});

// ===========================================================================
// ④ 商品の在庫
// ===========================================================================
function renderItems() {
  if (!items.length) {
    $("items").innerHTML = `<p class="note">「${esc(current)}」にはまだ商品がありません。下から追加できます。</p>`;
    return;
  }
  $("items").innerHTML = items.map((it) => `
    <div class="item" data-id="${esc(it.id)}">
      <div class="top"><b>${esc(it.name)}${it.price != null ? `<span class="note"> ${esc(it.price)}円</span>` : ""}</b>
        <button class="danger" data-del aria-label="${esc(it.name)}を削除">削除</button></div>
      <div class="seg">${Object.entries(STOCK).map(([k, v]) =>
        `<button data-st="${k}" class="${v.cls}${it.status === k ? " on" : ""}" aria-pressed="${it.status === k}">${v.label}</button>`).join("")}
      </div>
    </div>`).join("");
}
async function saveItems(next, msg) {
  const before = items;
  items = next;
  renderItems();
  try {
    await store.saveMenu(current, next);
    if (msg) $("facMsg").textContent = msg;
  } catch (err) {
    items = before; renderItems();
    $("facMsg").textContent = "⚠️ " + errText(err);
  }
}
$("items").addEventListener("click", async (e) => {
  const box = e.target.closest(".item");
  if (!box) return;
  const id = box.dataset.id;
  const st = e.target.closest("[data-st]")?.dataset.st;
  if (st) return saveItems(items.map((it) => (it.id === id ? { ...it, status: st } : it)));
  const del = e.target.closest("[data-del]");
  if (del) {
    if (del.dataset.sure !== "1") { del.dataset.sure = "1"; del.textContent = "本当に削除"; return; }
    const it = items.find((x) => x.id === id);
    return saveItems(items.filter((x) => x.id !== id), `🗑「${it?.name}」を削除しました。`);
  }
});
$("itemForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!current) return;
  const name = $("itemName").value.trim().slice(0, 40);
  if (!name) return;
  if (items.length >= 100) { $("facMsg").textContent = "商品は100個までです。"; return; }
  const p = $("itemPrice").value;
  const it = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name,
               price: p === "" ? null : Math.max(0, parseInt(p, 10)), status: "ok" };
  saveItems([...items, it], `🆕「${name}」を追加しました。`);
  $("itemForm").reset();
  $("itemName").focus();
});
$("resetStock").onclick = () => {
  if (!items.length) return;
  saveItems(items.map((it) => ({ ...it, status: "ok" })), "すべて『在庫あり』に戻しました。");
};

// ===========================================================================
// 起動
// ===========================================================================
async function startApp() {
  try { await store.ensureDefaults(); } catch (err) { $("facMsg").textContent = "⚠️ " + errText(err); }
  let first = true;
  store.watchFacilities(async (list) => {
    facilities = list;
    fillFacilitySelect();
    if (first && list.length) {
      first = false;
      let want = new URLSearchParams(location.search).get("env");
      try { want ||= localStorage.getItem("sf:parentSel"); } catch { /* */ }
      await selectFacility(list.some((f) => f.name === want) ? want : $("facSel").value);
    } else if (current && !list.some((f) => f.name === current) && list.length) {
      await selectFacility($("facSel").value);       // 別の端末で削除された
    }
  });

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

{
  store = await openStore();
  $("mode").textContent = store.mode === "firebase" ? "Firebase 接続" : "お試しモード";
  if (store.error) { $("storeErr").textContent = store.error; $("storeErr").classList.remove("hidden"); }
  store.onAuth(async (user) => {
    if (!user) {
      stopCamera();
      $("app").classList.add("hidden");
      $("loginBox").classList.remove("hidden");
      return;
    }
    $("loginBox").classList.add("hidden");
    $("app").classList.remove("hidden");
    $("who").textContent = store.needsLogin ? `管理者：${user.email}`
      : store.mode === "firebase" ? "ログインなしで使っています（config.js の REQUIRE_LOGIN で切り替え）" : "お試しモード（ログインなし）";
    $("logoutBtn").classList.toggle("hidden", !store.needsLogin);
    if (!started) { started = true; await startApp(); }
  });
}
