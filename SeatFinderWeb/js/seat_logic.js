// seat_logic.js ― 座席の判定（Python版 seat_logic.py と同じ処理の JavaScript 版）
//
// YOLO の検出結果（person / chair など）から
//   ・座席ごとの状態（free 空き / used 使用中 / bag 荷物あり）
//   ・空き席数・使用率・混雑度（空きあり / やや混雑 / 満席）
// を求める。

export const PERSON = 0;
export const SEAT_CLASSES = { 56: "chair", 57: "couch", 13: "bench" };
export const BELONGING_CLASSES = { 24: "backpack", 26: "handbag", 28: "suitcase", 63: "laptop" };
export const TARGET_CLASSES = new Set([PERSON, 56, 57, 13, 24, 26, 28, 63]);

const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const inter = (a, b) =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const expand = (b, r) => {
  const w = b[2] - b[0], h = b[3] - b[1];
  return [b[0] - w * r, b[1] - h * r, b[2] + w * r, b[3] + h * r];
};
const centerIn = (inner, outer) => {
  const cx = (inner[0] + inner[2]) / 2, cy = (inner[1] + inner[3]) / 2;
  return outer[0] <= cx && cx <= outer[2] && outer[1] <= cy && cy <= outer[3];
};

// chair と couch が同じ場所で二重に検出されたときに 1 つにまとめる
function nmsSeats(seats, iouThr = 0.5) {
  const sorted = [...seats].sort((a, b) => b.conf - a.conf);
  const keep = [];
  for (const s of sorted) {
    const dup = keep.some((k) => {
      const i = inter(s.box, k.box);
      const u = area(s.box) + area(k.box) - i;
      return u > 0 && i / u > iouThr;
    });
    if (!dup) keep.push(s);
  }
  return keep;
}

export function level(rate, free, total, busyThr = 0.5, fullThr = 0.8) {
  if (total <= 0) return "判定不可";
  if (free <= 0 || rate >= fullThr) return "満席";
  if (rate >= busyThr) return "やや混雑";
  return "空きあり";
}

/**
 * dets: [{cls, conf, box:[x1,y1,x2,y2]}]
 * opt : {overlap, countUnmatched, fixedTotal, busyThr, fullThr}
 */
export function judgeSeats(dets, opt = {}) {
  const { overlap = 0.25, countUnmatched = true, fixedTotal = 0, busyThr = 0.5, fullThr = 0.8 } = opt;
  const persons = dets.filter((d) => d.cls === PERSON);
  const seatDets = nmsSeats(dets.filter((d) => d.cls in SEAT_CLASSES));
  const belongings = dets.filter((d) => d.cls in BELONGING_CLASSES);

  const matched = persons.map(() => false);
  const seats = seatDets.map((s) => {
    const sa = area(s.box) || 1;
    let state = "free";
    persons.forEach((p, i) => {
      if (inter(s.box, p.box) / sa >= overlap) { state = "used"; matched[i] = true; }
    });
    if (state === "free") {
      const region = expand(s.box, 0.2);
      if (belongings.some((b) => centerIn(b.box, region))) state = "bag";
    }
    return { box: s.box, state, conf: s.conf };
  });

  const unmatched = countUnmatched ? matched.filter((m) => !m).length : 0;
  let used = seats.filter((s) => s.state === "used").length + unmatched;
  let bag = seats.filter((s) => s.state === "bag").length;
  let total;
  if (fixedTotal > 0) {
    total = fixedTotal;
    used = Math.min(used, total);
    bag = Math.min(bag, total - used);
  } else {
    total = seats.length + unmatched;
  }
  const free = Math.max(total - used - bag, 0);
  const rate = total > 0 ? (used + bag) / total : 0;
  return { seats, persons, belongings, unmatched, total, used, bag, free, rate,
           level: level(rate, free, total, busyThr, fullThr) };
}

// 直近 N フレームの中央値で数値を安定化（チラつき対策）
export class Smoother {
  constructor(n = 5) { this.n = n; this.buf = []; }
  reset(n) { if (n) this.n = n; this.buf = []; }
  update(r, busyThr = 0.5, fullThr = 0.8) {
    this.buf.push([r.total, r.used, r.bag]);
    if (this.buf.length > this.n) this.buf.shift();
    const med = (k) => {
      const v = this.buf.map((x) => x[k]).sort((a, b) => a - b);
      const m = v.length >> 1;
      return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
    };
    const total = med(0), used = med(1), bag = med(2);
    const free = Math.max(total - used - bag, 0);
    const rate = total > 0 ? (used + bag) / total : 0;
    return { ...r, total, used, bag, free, rate, level: level(rate, free, total, busyThr, fullThr) };
  }
}

export const LEVEL_STYLE = {
  "空きあり": { color: "#1f9d55", cls: "ok" },
  "やや混雑": { color: "#e0a100", cls: "busy" },
  "満席": { color: "#d43a2f", cls: "full" },
  "判定不可": { color: "#8a8f98", cls: "na" },
};
export const STATE_COLOR = { free: "#2bb24c", used: "#e5483b", bag: "#ff9f1a" };
