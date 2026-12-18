// store.js ― 親アプリ → 子アプリ へのデータ共有
//
// Firebase（Cloud Firestore）の設定があれば、どのスマホからでも同じデータを見られる。
// 設定が空なら「お試しモード」：同じブラウザ内（localStorage）だけで共有する。
//
// Firestore のデータ構成
//   facilities/{環境名}             環境の設定（種類・総座席数・しきい値など）
//   status/{環境名}                 最新の判定結果（空き席数・混雑度・座席の位置）
//   status/{環境名}/history/{自動}  推移グラフ用の履歴（1分に1件）

import { FIREBASE_CONFIG } from "./config.js";
import { DEFAULT_FACILITIES, presetFacility } from "./presets.js";

const FB = "https://www.gstatic.com/firebasejs/10.12.2/";
export const safeName = (s) => (s || "").trim().replace(/[\/\\#?\[\]]/g, "_").slice(0, 60);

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

  async init() {
    const app = await import(FB + "firebase-app.js");
    this.f = await import(FB + "firebase-firestore.js");
    this.db = this.f.getFirestore(app.initializeApp(FIREBASE_CONFIG));
    const list = await this.listFacilities();
    for (const n of DEFAULT_FACILITIES) {
      if (!list.some((x) => x.name === n)) await this.saveFacility(presetFacility(n));
    }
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
    await deleteDoc(doc(this.db, "facilities", safeName(name)));
    await deleteDoc(doc(this.db, "status", safeName(name)));
  }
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
}

// ---------------------------------------------------------------------------
// お試しモード：同じブラウザの別タブ間で共有（2秒ごとに読み直す）
class LocalStore {
  mode = "local";
  error = "";

  constructor() {
    const facs = this._get("sf:facilities", {});
    for (const n of DEFAULT_FACILITIES) facs[n] ??= presetFacility(n);
    this._set("sf:facilities", facs);
  }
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
  async listFacilities() { return Object.values(this._get("sf:facilities", {})); }
  watchFacilities(cb) { return this._watch(() => Object.values(this._get("sf:facilities", {})), cb); }
  async getFacility(name) { return this._get("sf:facilities", {})[safeName(name)] ?? null; }
  async saveFacility(fac) {
    const f = this._get("sf:facilities", {});
    f[safeName(fac.name)] = { ...fac, name: safeName(fac.name) };
    this._set("sf:facilities", f);
  }
  async deleteFacility(name) {
    const f = this._get("sf:facilities", {}), s = this._get("sf:status", {});
    delete f[safeName(name)]; delete s[safeName(name)];
    this._set("sf:facilities", f); this._set("sf:status", s);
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
}
