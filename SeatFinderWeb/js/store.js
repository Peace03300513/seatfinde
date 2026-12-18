// store.js ― 親アプリ（管理者）→ 子アプリ（利用者）へのデータ共有
//
// Firebase（Cloud Firestore ＋ Authentication）の設定があれば、どのスマホからでも同じデータを見られる。
// 書き込み（場所の設定・判定結果・商品の在庫）は、ログインした管理者だけができる。
// 設定が空なら「お試しモード」：同じブラウザ内（localStorage）だけで共有し、ログインもしない。
//
// Firestore のデータ構成
//   facilities/{場所名}             場所の設定（種類・総座席数・しきい値など）
//   status/{場所名}                 最新の判定結果（空き席数・混雑度・座席の位置）
//   status/{場所名}/history/{自動}  推移グラフ用の履歴（1分に1件）
//   menus/{場所名}                  商品の在庫 { items:[{id, name, price, status}], updated }
//                                   status は "ok"（在庫あり）/ "low"（少なめ）/ "out"（売り切れ）

import { FIREBASE_CONFIG, REQUIRE_LOGIN } from "./config.js";
import { DEFAULT_FACILITIES, presetFacility } from "./presets.js";

const FB = "https://www.gstatic.com/firebasejs/10.12.2/";
export const safeName = (s) => (s || "").trim().replace(/[\/\\#?\[\]]/g, "_").slice(0, 60);
export const STOCK = {
  ok: { label: "在庫あり", cls: "ok" },
  low: { label: "少なめ", cls: "busy" },
  out: { label: "売り切れ", cls: "full" },
};

export async function openStore() {
  if (FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId) {
    try {
      const s = new FirebaseStore();
      await s.init();
      return s;
    } catch (e) {
      console.error(e);
      const s = new LocalStore();
      s.error = "Firebase に接続できませんでした（設定を確認してください）。お試しモードで動きます。";
      return s;
    }
  }
  return new LocalStore();
}

// ---------------------------------------------------------------------------
class FirebaseStore {
  mode = "firebase";
  needsLogin = REQUIRE_LOGIN;

  async init() {
    const app = await import(FB + "firebase-app.js");
    this.f = await import(FB + "firebase-firestore.js");
    const fbApp = app.initializeApp(FIREBASE_CONFIG);
    this.db = this.f.getFirestore(fbApp);
    if (this.needsLogin) {
      this.a = await import(FB + "firebase-auth.js");
      this.auth = this.a.getAuth(fbApp);
    }
  }

  // ---- 管理者ログイン（REQUIRE_LOGIN が false のときは、ログインなしで使える） ----
  onAuth(cb) {
    if (!this.needsLogin) { cb({ email: "" }); return () => {}; }
    return this.a.onAuthStateChanged(this.auth, (u) => cb(u ? { email: u.email } : null));
  }
  async signIn(email, pw) { await this.a.signInWithEmailAndPassword(this.auth, email, pw); }
  async signOut() { await this.a.signOut(this.auth); }

  // ---- 場所 ----
  async ensureDefaults() {           // 場所が1つもなければ「図書館」「学食」を作る（ログイン後に呼ぶ）
    if ((await this.listFacilities()).length) return;
    for (const n of DEFAULT_FACILITIES) await this.saveFacility(presetFacility(n));
  }
  async listFacilities() {
    const { collection, getDocs } = this.f;
    const snap = await getDocs(collection(this.db, "facilities"));
    return snap.docs.map((d) => d.data());
  }
  watchFacilities(cb) {
    const { collection, onSnapshot } = this.f;
    return onSnapshot(collection(this.db, "facilities"), (s) => cb(s.docs.map((d) => d.data())));
  }
  async getFacility(name) {
    const { doc, getDoc } = this.f;
    const s = await getDoc(doc(this.db, "facilities", safeName(name)));
    return s.exists() ? s.data() : null;
  }
  async saveFacility(fac) {
    const { doc, setDoc } = this.f;
    await setDoc(doc(this.db, "facilities", safeName(fac.name)), { ...fac, name: safeName(fac.name) });
  }
  async deleteFacility(name) {
    const { doc, deleteDoc } = this.f;
    const n = safeName(name);
    await deleteDoc(doc(this.db, "facilities", n));
    await deleteDoc(doc(this.db, "status", n));
    await deleteDoc(doc(this.db, "menus", n));
  }

  // ---- 判定結果 ----
  async publishStatus(name, st) {
    const { doc, setDoc } = this.f;
    await setDoc(doc(this.db, "status", safeName(name)), st);
  }
  async addHistory(name, row) {
    const { collection, addDoc } = this.f;
    await addDoc(collection(this.db, "status", safeName(name), "history"), row);
  }
  watchAllStatus(cb) {
    const { collection, onSnapshot } = this.f;
    return onSnapshot(collection(this.db, "status"), (s) => {
      const m = {};
      s.docs.forEach((d) => (m[d.id] = d.data()));
      cb(m);
    });
  }
  watchHistory(name, cb) {
    const { collection, onSnapshot, query, orderBy, limit } = this.f;
    const q = query(collection(this.db, "status", safeName(name), "history"), orderBy("time", "desc"), limit(60));
    return onSnapshot(q, (s) => cb(s.docs.map((d) => d.data()).reverse()));
  }

  // ---- 商品の在庫 ----
  watchMenu(name, cb) {
    const { doc, onSnapshot } = this.f;
    return onSnapshot(doc(this.db, "menus", safeName(name)), (s) => cb(s.exists() ? s.data().items || [] : []));
  }
  watchAllMenus(cb) {
    const { collection, onSnapshot } = this.f;
    return onSnapshot(collection(this.db, "menus"), (s) => {
      const m = {};
      s.docs.forEach((d) => (m[d.id] = d.data().items || []));
      cb(m);
    });
  }
  async saveMenu(name, items) {
    const { doc, setDoc } = this.f;
    await setDoc(doc(this.db, "menus", safeName(name)), { items, updated: Date.now() });
  }
}

// ---------------------------------------------------------------------------
// お試しモード：同じブラウザの別タブ間で共有（2秒ごとに読み直す）。ログインなし
class LocalStore {
  mode = "local";
  needsLogin = false;
  error = "";

  _get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
  _set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 容量オーバーなど */ } }
  _watch(read, cb) {
    let last = "";
    const tick = () => {
      const v = read();
      const s = JSON.stringify(v);
      if (s !== last) { last = s; cb(v); }
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => clearInterval(id);
  }
  onAuth(cb) { cb({ email: "お試しモード" }); return () => {}; }
  async signIn() {}
  async signOut() {}

  async ensureDefaults() {
    const facs = this._get("sf:facilities", {});
    if (Object.keys(facs).length) return;
    for (const n of DEFAULT_FACILITIES) facs[n] = presetFacility(n);
    this._set("sf:facilities", facs);
  }
  async listFacilities() { return Object.values(this._get("sf:facilities", {})); }
  watchFacilities(cb) { return this._watch(() => Object.values(this._get("sf:facilities", {})), cb); }
  async getFacility(name) { return this._get("sf:facilities", {})[safeName(name)] ?? null; }
  async saveFacility(fac) {
    const f = this._get("sf:facilities", {});
    f[safeName(fac.name)] = { ...fac, name: safeName(fac.name) };
    this._set("sf:facilities", f);
  }
  async deleteFacility(name) {
    const n = safeName(name);
    for (const k of ["sf:facilities", "sf:status", "sf:menus"]) {
      const o = this._get(k, {});
      delete o[n];
      this._set(k, o);
    }
  }
  async publishStatus(name, st) {
    const s = this._get("sf:status", {});
    s[safeName(name)] = st;
    this._set("sf:status", s);
  }
  async addHistory(name, row) {
    const k = "sf:history:" + safeName(name);
    const h = this._get(k, []);
    h.push(row);
    this._set(k, h.slice(-60));
  }
  watchAllStatus(cb) { return this._watch(() => this._get("sf:status", {}), cb); }
  watchHistory(name, cb) { return this._watch(() => this._get("sf:history:" + safeName(name), []), cb); }
  watchMenu(name, cb) { return this._watch(() => this._get("sf:menus", {})[safeName(name)] || [], cb); }
  watchAllMenus(cb) { return this._watch(() => this._get("sf:menus", {}), cb); }
  async saveMenu(name, items) {
    const m = this._get("sf:menus", {});
    m[safeName(name)] = items;
    this._set("sf:menus", m);
  }
}
