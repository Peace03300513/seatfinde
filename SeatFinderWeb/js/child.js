// child.js ― 子アプリ（利用者側）
//  ・すべての環境の混雑度と空き席数を一覧表示
//  ・環境を選ぶと、混雑度・空き状況マップ・空き席数の推移を表示（自動で更新）
//  ・URL に ?env=図書館 を付けると、その環境を選んだ状態で開く（QRコード掲示用）

import { STALE_SEC } from "./config.js";
import { openStore, safeName, STOCK } from "./store.js";
import { LEVEL_STYLE, STATE_COLOR } from "./seat_logic.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
let store, facilities = [], statuses = {}, menus = {}, selected = null, unwatchHist = null, history = [];

const ago = (t) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}秒前` : s < 3600 ? `${Math.floor(s / 60)}分前` : `${Math.floor(s / 3600)}時間前`;
};

function renderList() {
  const names = [...new Set([...facilities.map((f) => f.name), ...Object.keys(statuses)])];
  if (!names.length) { $("list").innerHTML = '<p class="note">まだ環境がありません。</p>'; return; }
  $("list").innerHTML = names.map((n) => {
    const st = statuses[n], f = facilities.find((x) => x.name === n);
    const lv = st ? st.level : "判定不可";
    const stale = st && Date.now() - st.time > STALE_SEC * 1000;
    return `<button class="card" data-n="${esc(n)}" aria-pressed="${n === selected}">
      <span><b>${esc(n)}</b> <span class="sub">${esc(f?.kind ?? st?.kind ?? "")}</span></span>
      <span class="free">${st ? `${st.free}<small style="font-size:13px"> / ${st.total}席</small>` : "-"}</span>
      <span><span class="chip ${LEVEL_STYLE[lv]?.cls ?? "na"}">${st ? esc(lv) : "データなし"}</span></span>
      <span class="sub">${st ? (stale ? "⚠️ " : "") + ago(st.time) : ""}</span>
      ${stockSummary(n)}
    </button>`;
  }).join("");
  for (const b of $("list").querySelectorAll(".card")) b.onclick = () => select(b.dataset.n);
}

// 一覧カード用：「売り切れ 2品・少なめ 1品」
function stockSummary(n) {
  const its = menus[n] || [];
  if (!its.length) return "";
  const out = its.filter((i) => i.status === "out").length, low = its.filter((i) => i.status === "low").length;
  const parts = [];
  if (out) parts.push(`売り切れ ${out}品`);
  if (low) parts.push(`少なめ ${low}品`);
  return `<span class="stock">🍱 ${parts.length ? parts.join("・") : "すべて在庫あり"}（全${its.length}品）</span>`;
}

function renderMenu() {
  const its = (selected && menus[selected]) || [];
  $("menuBox").classList.toggle("hidden", !its.length);
  if (!its.length) return;
  const order = { ok: 0, low: 1, out: 2 };
  const sorted = [...its].sort((a, b) => order[a.status] - order[b.status]);
  $("menuTitle").textContent = `商品の在庫（${its.length}品）`;
  $("menu").innerHTML = sorted.map((it) => {
    const st = STOCK[it.status] || STOCK.ok;
    return `<div class="it ${esc(it.status)}"><b>${esc(it.name)}${it.price != null ? `<span class="note"> ${esc(it.price)}円</span>` : ""}</b>
      <span class="chip ${st.cls}">${st.label}</span></div>`;
  }).join("");
}

function select(name) {
  selected = name;
  history = [];
  try { localStorage.setItem("sf:childSel", name); } catch { /* */ }
  unwatchHist?.();
  unwatchHist = store.watchHistory(name, (h) => { history = h; renderChart(); });
  $("detail").classList.remove("hidden");
  renderList();
  renderDetail();
  renderMenu();
  $("detail").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderDetail() {
  if (!selected) return;
  $("dName").textContent = selected;
  const st = statuses[selected];
  if (!st) {
    $("dLevel").textContent = "データなし"; $("dLevel").className = "chip na";
    $("dFree").textContent = "-"; $("dTotal").textContent = "-";
    $("dRate").textContent = "カメラ側（親アプリ）がまだ判定していません。";
    $("dTime").textContent = ""; $("dBar").style.width = "0";
    $("dStale").classList.add("hidden");
    drawMap(null);
    return;
  }
  $("dLevel").textContent = st.level;
  $("dLevel").className = "chip " + (LEVEL_STYLE[st.level]?.cls ?? "na");
  $("dFree").textContent = st.free; $("dTotal").textContent = st.total;
  $("dRate").textContent = `使用率 ${Math.round(st.rate * 100)}%（使用中 ${st.used}・荷物あり ${st.bag}）`;
  $("dBar").style.width = Math.round(st.rate * 100) + "%";
  $("dBar").style.background = LEVEL_STYLE[st.level]?.color ?? "";
  $("dTime").textContent = "最終更新 " + new Date(st.time).toLocaleTimeString("ja-JP") + `（${ago(st.time)}）`;
  $("dStale").classList.toggle("hidden", Date.now() - st.time <= STALE_SEC * 1000);
  drawMap(st);
}

// 空き状況マップ：座席の位置に色つきの丸を描く
function drawMap(st) {
  const c = $("map"), ctx = c.getContext("2d");
  const W = c.clientWidth || 640, aspect = st?.aspect || 16 / 9, H = Math.round(W / aspect);
  const dpr = window.devicePixelRatio || 1;
  c.width = W * dpr; c.height = H * dpr; c.style.height = H + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  $("hidden").textContent = st?.unmatched ? `＋見えない席の使用 ${st.unmatched}` : "";
  if (!st?.seats?.length) {
    ctx.fillStyle = getComputedStyle(document.body).color;
    ctx.font = "14px system-ui"; ctx.textAlign = "center";
    ctx.fillText(st ? "座席が検出されていません" : "データなし", W / 2, H / 2);
    return;
  }
  const r = Math.max(8, Math.min(22, W / 28));
  for (const s of st.seats) {
    ctx.beginPath();
    ctx.arc(s.x * W, s.y * H, r, 0, Math.PI * 2);
    ctx.fillStyle = STATE_COLOR[s.s] ?? "#999";
    ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.25)"; ctx.stroke();
  }
}

// 推移グラフ（SVG の折れ線）
function renderChart() {
  const svg = $("chart");
  const W = svg.clientWidth || 600, H = 160, L = 34, R = 8, T = 10, B = 24;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (history.length < 2) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="currentColor" font-size="13">データがたまると表示されます（1分ごとに記録）</text>`;
    $("chartNote").textContent = "";
    return;
  }
  const maxY = Math.max(1, ...history.map((h) => h.total));
  const t0 = history[0].time, t1 = history[history.length - 1].time || t0 + 1;
  const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - v / maxY) * (H - T - B);
  const pts = history.map((h) => `${x(h.time).toFixed(1)},${y(h.free).toFixed(1)}`).join(" ");
  const fmt = (t) => new Date(t).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  svg.innerHTML = `
    <g stroke="currentColor" stroke-opacity=".15">
      <line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}"/><line x1="${L}" x2="${W - R}" y1="${y(maxY)}" y2="${y(maxY)}"/>
    </g>
    <g fill="currentColor" font-size="11" opacity=".7">
      <text x="${L - 6}" y="${y(maxY) + 4}" text-anchor="end">${maxY}</text>
      <text x="${L - 6}" y="${y(0) + 4}" text-anchor="end">0</text>
      <text x="${L}" y="${H - 6}">${fmt(t0)}</text>
      <text x="${W - R}" y="${H - 6}" text-anchor="end">${fmt(t1)}</text>
    </g>
    <polyline points="${pts}" fill="none" stroke="#0b9f8f" stroke-width="3" stroke-linejoin="round"/>`;
  $("chartNote").textContent = `直近 ${history.length} 件の空き席数（線）。縦軸の上端は総座席数。`;
}

// ---------------- 起動 ----------------
{
  store = await openStore();
  $("mode").textContent = store.mode === "firebase" ? "リアルタイム" : "お試しモード";
  if (store.error) { $("storeErr").textContent = store.error; $("storeErr").classList.remove("hidden"); }
  let first = true;
  store.watchFacilities((list) => { facilities = list; renderList(); });
  store.watchAllStatus((m) => {
    statuses = m;
    renderList();
    renderDetail();
    if (first) {
      first = false;
      const q = new URLSearchParams(location.search).get("env");
      let saved = null;
      try { saved = localStorage.getItem("sf:childSel"); } catch { /* */ }
      const want = q ? safeName(q) : saved;
      if (want) select(want);
    }
  });
  store.watchAllMenus((m) => { menus = m; renderList(); renderMenu(); });
  setInterval(() => { renderList(); renderDetail(); }, 5000);   // 「◯秒前」の表示を進める
  new ResizeObserver(() => { renderDetail(); renderChart(); }).observe($("detail"));
}
