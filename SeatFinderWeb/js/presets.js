// presets.js ― 環境（図書館・学食など）の種類ごとの初期値（モード）
export const PRESETS = {
  "図書館": { total_seats: 40, busy_thr: 0.5, full_thr: 0.8, conf: 0.35, overlap: 0.25, count_unmatched: true,
             note: "静かに長時間座る。荷物による席取りも使用中として扱う" },
  "学食": { total_seats: 120, busy_thr: 0.6, full_thr: 0.9, conf: 0.30, overlap: 0.20, count_unmatched: true,
           note: "昼休みに急に混む。机で椅子が隠れやすいので総座席数の入力を推奨" },
  "自習室": { total_seats: 30, busy_thr: 0.5, full_thr: 0.8, conf: 0.35, overlap: 0.25, count_unmatched: true,
            note: "図書館に近い設定" },
  "その他": { total_seats: 20, busy_thr: 0.5, full_thr: 0.8, conf: 0.35, overlap: 0.25, count_unmatched: true,
            note: "" },
};
const KEYWORDS = [["図書", "図書館"], ["ライブラリ", "図書館"], ["library", "図書館"],
  ["食堂", "学食"], ["学食", "学食"], ["カフェ", "学食"], ["cafe", "学食"],
  ["自習", "自習室"], ["ラーニング", "自習室"]];
export const DEFAULT_FACILITIES = ["図書館", "学食"];

export function guessKind(name) {
  const low = name.toLowerCase();
  for (const [k, kind] of KEYWORDS) if (low.includes(k.toLowerCase())) return kind;
  return "その他";
}
export function presetFacility(name, kind) {
  kind = kind || guessKind(name);
  const { note, ...p } = PRESETS[kind];
  return { name, kind, ...p, note };
}
