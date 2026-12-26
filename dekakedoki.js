// でかけどき — カレンダーの予定から逆算して、準備開始と出発までの残り時間を出す（Scriptable 用）
// 経路と施設名: Transitous (https://transitous.org/sources/) / © OpenStreetMap contributors
// 住所: 国土地理院 住所検索
// 天気: Open-Meteo.com (CC BY 4.0)

const VERSION = "0.4.0";
const REPO = "https://github.com/Hoyomaru/dekakedoki"; // Transitous の利用条件で、連絡先として名乗る
const UPDATE_URL = "https://raw.githubusercontent.com/Hoyomaru/dekakedoki/main/dekakedoki.js";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LOOKAHEAD = 48 * HOUR; // 移動時間まで調べる範囲
const LINK_RANGE = 14 * DAY; // タスクとつなげる予定の範囲
const CHAIN_GAP = 3 * HOUR; // 前の予定の終わりからこの時間以内なら、前の場所から直接向かうとみなす
const NIGHT_LEAD = 2 * HOUR; // ベッドに入る時刻のこれだけ前から、おやすみモードにする
const RAIN_LEAD = 30 * MIN; // 雨の知らせは、いちばん早く動く場合の準備開始よりこれだけ前に出す
const NOTIFY_PREFIX = "dekakedoki:";
const WAKE_WORD = "起きる時刻"; // ショートカットからこの言葉で呼ぶと、起きる時刻を返す
const TASK_WORD = "タスク"; // ウィジェットの Parameter に入れると、タスク専用になる

const MODES = {
  BIKE: "自転車",
  CAR: "車",
  TRANSIT: "電車・バス",
  WALK: "徒歩",
  NONE: "移動なし",
};

const DEFAULTS = {
  home: null, //        { name, lat, lon }
  bikeMaxKm: 10, //     直線でこの距離までは自転車、超えたら車
  prep: 20, //          準備にかかる分
  early: 5, //          開始の何分前に着くか
  carFactor: 2, //      経路検索は渋滞を見ないので、車の時間に掛ける
  park: { BIKE: 3, CAR: 5 }, // 停めて歩く分
  showHours: 3, //      残り時間を何時間前から出すか
  track: false, //      移動中に現在地を見て、出発・到着・遅れを判断する
  rainOn: true, //      雨の知らせ
  rainPercent: 50, //   この降水確率から知らせる
  nightOn: true, //     おやすみモード
  wake: "7:00", //      いつもの起きる時刻
  wakeLead: 15, //      起きてから準備を始めるまでの分
  sleepHours: 7,
  wakeNotice: false, // 起きる時刻の通知
  nightChecks: ["明日の持ち物", "戸締まり", "アラーム"],
  places: {}, //        カレンダーの場所の文字 -> 直した位置
  modes: {}, //         カレンダーの場所の文字 -> いつもの移動手段
  minutes: {}, //       経路 -> 自分で決めた分
  events: {}, //        予定のキー -> { mode, origin, departedAt, arrivedAt }
};

// tasks: { id, title, minutes, due, link: { id, start }, errand, spent, startedAt, doneAt }
const EMPTY_BOOK = { tasks: [], tentative: [], pace: [], checked: null };

// ---------- 保存 ----------
// settings と book は本人の操作で書く。cache は消えても作り直せるもの。
// アプリとウィジェットが別々に動くので、書く直前に必ず読み直す。

const fm = FileManager.local();
const filePath = (name) => fm.joinPath(fm.documentsDirectory(), `dekakedoki-${name}.json`);

function readJSON(name, fallback) {
  try {
    if (fm.fileExists(filePath(name))) return { ...fallback, ...JSON.parse(fm.readString(filePath(name))) };
  } catch (e) {
    console.error(`${name} を読めない: ${e}`);
  }
  return structuredCopy(fallback);
}

const structuredCopy = (value) => JSON.parse(JSON.stringify(value));
const writeJSON = (name, value) => fm.writeString(filePath(name), JSON.stringify(value));

let settings;
let book;
const cache = readJSON("cache", {});
let cacheDirty = false;

function reread() {
  settings = readJSON("settings", structuredCopy(DEFAULTS));
  book = readJSON("tasks", structuredCopy(EMPTY_BOOK));
}
reread();

function editSettings(change) {
  reread();
  change(settings);
  const old = Date.now() - 2 * DAY;
  for (const key of Object.keys(settings.events)) {
    if (new Date(key.split("|").pop()).getTime() < old) delete settings.events[key];
  }
  writeJSON("settings", settings);
}

const editEvent = (key, change) =>
  editSettings((s) => {
    s.events[key] = { ...s.events[key], ...change };
  });

function editBook(change) {
  reread();
  change(book);
  book.tasks = book.tasks.filter((t) => !t.doneAt || Date.now() - new Date(t.doneAt) < DAY);
  writeJSON("tasks", book);
}

const editTask = (id, change) =>
  editBook((b) => {
    const task = b.tasks.find((t) => t.id === id);
    if (task) change(task, b);
  });

function saveCache() {
  if (!cacheDirty) return;
  for (const [key, hit] of Object.entries(cache)) if (hit.until < Date.now()) delete cache[key];
  writeJSON("cache", cache);
  cacheDirty = false;
}

// 通信の失敗は短く、「見つからない」は長めに覚えて、同じ問い合わせを繰り返さない
async function cached(key, ttl, fetchValue) {
  const hit = cache[key];
  if (hit && hit.until > Date.now()) return hit.value;
  let value = null;
  let keep;
  try {
    value = await fetchValue();
    keep = value === null ? 12 * HOUR : ttl;
  } catch (e) {
    console.error(`${key.split(":")[0]} の取得に失敗: ${e}`);
    keep = 30 * MIN;
  }
  cache[key] = { value, until: Date.now() + keep };
  cacheDirty = true;
  return value;
}

// ---------- 通信 ----------

function makeRequest(url) {
  const req = new Request(url);
  req.timeoutInterval = 15;
  req.headers = { "User-Agent": `dekakedoki/${VERSION} (+${REPO})` };
  return req;
}

async function getJSON(base, params) {
  const query = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const req = makeRequest(`${base}?${query}`);
  const json = await req.loadJSON();
  const status = req.response?.statusCode;
  if (status && status >= 400) throw new Error(`HTTP ${status}`);
  return json;
}

const transitous = (path, params) => getJSON(`https://api.transitous.org/api/${path}`, params);

// ---------- 場所 ----------

function km(a, b) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// カレンダーの場所の文字を、施設名と住所に分ける
function parseLocation(raw) {
  const text = (raw || "").normalize("NFKC").replace(/[−‐–―]/g, "-").trim();
  if (!text || /https?:\/\/|^(zoom|teams|google meet|online|オンライン|リモート)/i.test(text)) return null;

  const point = text.match(/^(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)$/);
  if (point) return { point: { name: text, lat: Number(point[1]), lon: Number(point[2]) } };

  const plain = text.replace(/〒?\s*\d{3}-\d{4}/g, " ").replace(/日本[、,\s]/g, " ");
  const found = plain.match(/(北海道|東京都|京都府|大阪府|[^\s,、\d]{2,3}県)([^\n]*)/);
  let address = null;
  if (found) {
    const rest = found[2].replace(/(\d)\s+(?=\S)/g, "$1\n").replace(/[ ,、]/g, "").split("\n")[0];
    const numbered = rest.match(/^\D*\d+(?:(?:-|条[東西南北]?|丁目|番地|番|号|の)\d*)*/);
    if (rest) address = found[1] + (numbered ? numbered[0] : rest);
  }
  const before = address ? plain.slice(0, found.index) : plain;
  const name = before.split(/[\n,、]/).map((s) => s.trim()).find(Boolean) || null;
  return { name, address };
}

async function searchPlace(raw) {
  const parsed = parseLocation(raw);
  if (!parsed) return null;
  if (parsed.point) return parsed.point;

  let base = null;
  if (parsed.address) {
    const hits = await getJSON("https://msearch.gsi.go.jp/address-search/AddressSearch", { q: parsed.address });
    const top = hits?.[0];
    if (top && top.properties.title.slice(0, 3) === parsed.address.slice(0, 3)) {
      const [lon, lat] = top.geometry.coordinates;
      base = { name: parsed.name || top.properties.title, lat, lon };
      const exact = !/\d/.test(parsed.address) || /[\d０-９一二三四五六七八九十]+(番|号|丁目)/.test(top.properties.title);
      if (exact || !parsed.name) return base;
    }
  }
  if (!parsed.name) return base;

  const near = base || settings.home;
  const params = { text: parsed.name, language: "ja" };
  if (near) Object.assign(params, { place: `${near.lat},${near.lon}`, placeBias: 3 });
  const hits = await transitous("v1/geocode", params);
  const hit = (hits || []).find((h) => !base || km(base, h) < 3);
  return hit ? { name: hit.name, lat: hit.lat, lon: hit.lon } : base;
}

const resolvePlace = async (raw) =>
  settings.places[raw] || (parseLocation(raw) ? cached(`geo:${raw}`, 90 * DAY, () => searchPlace(raw)) : null);

// ---------- 移動時間 ----------

const coord = (p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
const iso = (date) => date.toISOString().replace(/\.\d+Z$/, "Z");
const routeKey = (mode, from, to) => `${mode}:${coord(from)}:${coord(to)}`;

// 経路が取れないときの概算（直線距離の 1.3 倍を走るとみなす）
function roughMinutes(from, to, mode) {
  const speed = { BIKE: 14, CAR: 20, WALK: 4.5, TRANSIT: 18 }[mode];
  return Math.ceil(((km(from, to) * 1.3) / speed) * 60 + (mode === "TRANSIT" ? 15 : 0));
}

const directMinutes = (from, to, mode, ttl = 30 * DAY) =>
  cached(`dir:${routeKey(mode, from, to)}`, ttl, async () => {
    const res = await transitous("v5/plan", {
      fromPlace: coord(from),
      toPlace: coord(to),
      time: iso(new Date()),
      transitModes: "",
      directModes: mode,
      maxDirectTime: 10800,
    });
    const best = Math.min(...(res.direct || []).map((d) => d.duration));
    return Number.isFinite(best) ? Math.ceil(best / 60) : null;
  });

const withTraffic = (minutes, mode) => Math.ceil(minutes * (mode === "CAR" ? settings.carFactor : 1));

// 特急券が要る列車。「快速」「エアポート」は号が付いても要らない
const needsExtraFare = (leg) =>
  leg.mode === "HIGHSPEED_RAIL" ||
  /N.EX/.test(leg.routeShortName || "") ||
  (/\d号$/.test(leg.routeShortName || "") && !/快速|エアポート/.test(leg.routeShortName));

function pickItinerary(itineraries, target, avoidExtraFare) {
  const inTime = itineraries.filter((i) => new Date(i.endTime) <= target);
  const cheap = avoidExtraFare ? inTime.filter((i) => !i.legs.some(needsExtraFare)) : inTime;
  const pool = cheap.length ? cheap : inTime;
  return pool.sort((a, b) => new Date(b.startTime) - new Date(a.startTime) || a.transfers - b.transfers)[0] || null;
}

const transitRoute = (from, to, target) =>
  cached(`pt:${coord(from)}:${coord(to)}:${iso(target)}`, 12 * HOUR, async () => {
    const near = km(from, to) < 100;
    const params = {
      fromPlace: coord(from),
      toPlace: coord(to),
      time: iso(target),
      arriveBy: true,
      numItineraries: 5,
    };
    if (near) params.transitModes = "SUBWAY,SUBURBAN,REGIONAL_RAIL,REGIONAL_FAST_RAIL,TRAM,BUS,FERRY";
    const res = await transitous("v5/plan", params);
    const best = pickItinerary(res.itineraries || [], target, near);
    if (!best) return null;
    const rides = best.legs.filter((l) => l.mode !== "WALK");
    return {
      leave: best.startTime,
      arrive: best.endTime,
      via: rides.map((l) => `${l.from.name.split(" ")[0]}→${l.to.name.split(" ")[0]}`).join("、"),
    };
  });

// ---------- 予定から逆算 ----------

const eventKey = (ev) => `${ev.identifier}|${ev.startDate.toISOString()}`;
const beginOf = (plan) => plan.prepAt || plan.start; // この予定のために動き始める時刻

function modeFor(key, raw, from, to) {
  const chosen = settings.events[key]?.mode || settings.modes[raw];
  if (chosen) return chosen;
  return km(from, to) <= settings.bikeMaxKm ? "BIKE" : "CAR";
}

// 到着から逆算した、その移動手段での出発時刻
async function travelFor(mode, from, to, start) {
  const park = settings.park[mode] || 0;
  const target = new Date(start - (settings.early + park) * MIN);
  const fixed = settings.minutes[routeKey(mode, from, to)];
  const route = mode === "TRANSIT" && !fixed ? await transitRoute(from, to, target) : null;
  if (route) {
    const [leaveAt, arriveAt] = [new Date(route.leave), new Date(route.arrive)];
    return { mode, park, leaveAt, arriveAt, minutes: Math.round((arriveAt - leaveAt) / MIN), rough: false, via: route.via };
  }
  const direct = fixed || mode === "TRANSIT" ? null : await directMinutes(from, to, mode);
  const rough = !fixed && direct === null;
  const minutes = fixed || (rough ? roughMinutes(from, to, mode) : withTraffic(direct, mode));
  return { mode, park, leaveAt: new Date(target - minutes * MIN), minutes, rough };
}

async function makePlan(ev, previous) {
  const key = eventKey(ev);
  const raw = (ev.location || "").trim();
  const own = settings.events[key] || {};
  const plan = {
    key,
    raw,
    title: ev.title || "（無題）",
    start: ev.startDate,
    end: ev.endDate,
    mode: "NONE",
    place: null,
    warning: null,
    conflict: null,
    departedAt: own.departedAt ? new Date(own.departedAt) : null,
    arrivedAt: own.arrivedAt ? new Date(own.arrivedAt) : null,
  };
  if ((own.mode || settings.modes[raw]) === "NONE" || !parseLocation(raw)) return plan;

  plan.place = await resolvePlace(raw);
  if (!plan.place) return { ...plan, warning: "場所が見つからない" };

  const chained = previous?.place && plan.start - previous.end >= 0 && plan.start - previous.end <= CHAIN_GAP;
  const from = own.origin || (chained ? previous.place : settings.home);
  if (!from) return { ...plan, warning: "家の場所が未設定" };

  plan.from = from;
  Object.assign(plan, await travelFor(modeFor(key, raw, from, plan.place), from, plan.place, plan.start));

  plan.prepAt = new Date(plan.leaveAt - settings.prep * MIN);
  if (chained && !own.origin) plan.prepAt = new Date(Math.min(plan.leaveAt, Math.max(plan.prepAt, previous.end)));
  return plan;
}

function markConflicts(plans) {
  plans.forEach((p, i) => {
    const other = plans.slice(0, i).find((q) => (p.leaveAt || p.start) < q.end);
    if (other) p.conflict = `「${other.title}」と重なります`;
  });
}

function etaOf(plan) {
  if (plan.liveEta) return plan.liveEta;
  if (plan.arriveAt && plan.departedAt <= plan.leaveAt.getTime() + 2 * MIN) return plan.arriveAt;
  return new Date(plan.departedAt.getTime() + (plan.minutes + plan.park) * MIN);
}

// いま何をする時間か。to までを数え、next で次の状態に変わる
function stateOf(plan, now = new Date()) {
  if (plan.mode === "NONE") return { kind: "calm", label: "開始まで", to: plan.start, next: plan.start };
  if (plan.arrivedAt) return { kind: "moving", label: "到着・開始まで", to: plan.start, next: plan.start };
  if (plan.departedAt) {
    const eta = etaOf(plan);
    const late = Math.ceil((eta - plan.start) / MIN);
    if (late > 0) return { kind: "late", label: `${late}分おくれそう`, to: eta, next: eta };
    return { kind: "moving", label: "移動中・開始まで", to: plan.start, next: plan.start };
  }
  if (now < plan.prepAt) return { kind: "calm", label: "準備開始まで", to: plan.prepAt, next: plan.prepAt };
  if (now < plan.leaveAt) return { kind: "prep", label: "出発まで", to: plan.leaveAt, next: plan.leaveAt };
  return { kind: "late", label: "もう出る時間・開始まで", to: plan.start, next: plan.start };
}

// ---------- 雨 ----------

// 位置は約1kmに丸めて送る
function forecast(point) {
  const [latitude, longitude] = [point.lat.toFixed(2), point.lon.toFixed(2)];
  return cached(`sky:${latitude},${longitude}`, HOUR, async () => {
    const { hourly } = await getJSON("https://api.open-meteo.com/v1/forecast", {
      latitude,
      longitude,
      hourly: "precipitation_probability,precipitation,snowfall",
      timeformat: "unixtime",
      forecast_days: 4,
    });
    return { from: hourly.time[0] * 1000, chance: hourly.precipitation_probability, mm: hourly.precipitation, snow: hourly.snowfall };
  });
}

// 出発地と目的地の、その時間帯でいちばん降りそうな1時間。降らなそうなら null
async function rainDuring(points, start, end) {
  let worst = null;
  for (const point of points) {
    const sky = await forecast(point);
    (sky?.chance || []).forEach((value, i) => {
      const until = sky.from + i * HOUR; // 予報の値は、その時刻までの1時間のもの
      if (until <= start || until - HOUR >= end) return;
      const [chance, mm] = [value || 0, sky.mm[i] || 0];
      if (chance < settings.rainPercent && mm < 0.5) return;
      if (!worst || chance > worst.chance) worst = { chance, mm, snow: sky.snow[i] > 0 };
    });
  }
  return worst;
}

// 行きと帰りの雨を見て、自転車と徒歩なら、ほかの手段での出発時刻も用意する。
// 次の予定へ直行するなら帰りは見ない（次の予定の行きとして見る）
async function lookAtSky(plan, goesOn) {
  if (!settings.rainOn || !plan.leaveAt || plan.mode === "CAR" || km(plan.from, plan.place) < 0.2) return;
  const back = settings.home || plan.from;
  const go = plan.departedAt ? null : await rainDuring([plan.from, plan.place], plan.leaveAt, plan.start);
  const home = goesOn ? null : await rainDuring([plan.place, back], plan.end, new Date(plan.end.getTime() + plan.minutes * MIN));
  if (!go && !home) return;
  plan.rain = { go, home, others: [] };
  if (plan.departedAt || !["BIKE", "WALK"].includes(plan.mode)) return;
  for (const mode of ["CAR", "TRANSIT"]) {
    const other = await travelFor(mode, plan.from, plan.place, plan.start);
    if (mode === "TRANSIT" && other.rough) continue; // 便が見つからない
    plan.rain.others.push({ ...other, prepAt: new Date(other.leaveAt - settings.prep * MIN) });
  }
}

const rainName = ({ go, home }) => ((go || home).snow ? "雪" : "雨");

function rainLine(plan) {
  if (!plan?.rain) return null;
  const { go, home } = plan.rain;
  const part = (word, r) => r && `${word}${r.chance >= settings.rainPercent ? `${r.chance}%` : `${r.mm}mm`}`;
  return `☔ ${rainName(plan.rain)}  ${[part("行き", go), part("帰り", home)].filter(Boolean).join("・")}`;
}

// ---------- 移動中の現在地 ----------

async function locate() {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = Timer.schedule(8000, false, () => reject(new Error("現在地が時間内に取れない")));
  });
  try {
    Location.setAccuracyToHundredMeters();
    const p = await Promise.race([Location.current(), timeout]);
    return { lat: p.latitude, lon: p.longitude };
  } finally {
    timer.invalidate();
  }
}

// 準備を始めてから着くまでの間だけ現在地を見る
async function follow(plans, now) {
  const plan = plans.find((p) => p.leaveAt && !p.arrivedAt && now >= p.prepAt && now < p.start.getTime() + 2 * HOUR);
  if (!plan) return;
  let me;
  try {
    me = await locate();
  } catch (e) {
    console.error(e);
    return;
  }
  if (km(me, plan.place) < 0.15) {
    plan.departedAt = plan.departedAt || now;
    plan.arrivedAt = now;
    editEvent(plan.key, { departedAt: plan.departedAt.toISOString(), arrivedAt: now.toISOString() });
    return;
  }
  if (!plan.departedAt) {
    if (km(me, plan.from) < 0.3) return;
    plan.departedAt = now;
    editEvent(plan.key, { departedAt: now.toISOString() });
  }
  if (plan.mode === "TRANSIT") return; // 電車とバスは、調べた便の到着時刻のまま
  const direct = await directMinutes(me, plan.place, plan.mode, HOUR);
  const left = direct === null ? roughMinutes(me, plan.place, plan.mode) : withTraffic(direct, plan.mode);
  plan.liveEta = new Date(now.getTime() + (left + plan.park) * MIN);
}

// ---------- 日付と時刻の読み取り ----------

const midnight = (date, plusDays = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + plusDays);
const atMinutes = (day, minutes) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes);

function findDates(text, now) {
  const today = midnight(now);
  const re =
    /(\d{4})\s*[年\/.-]\s*(\d{1,2})\s*[月\/.-]\s*(\d{1,2})\s*日?|(\d{1,2})\s*月\s*(\d{1,2})\s*日|(?<![\d\/:.])(\d{1,2})\/(\d{1,2})(?![\d\/])|(今日|本日|今夜|明日|あした|明後日|あさって)|(?:(今週|来週|再来週|次)\s*の?\s*)?([日月火水木金土])曜日?/g;
  const found = [];
  for (const m of text.matchAll(re)) {
    const end = m.index + m[0].length;
    let date;
    if (m[1] || m[4] || m[6]) {
      const [month, day] = m[1] ? [m[2], m[3]] : m[4] ? [m[4], m[5]] : [m[6], m[7]];
      date = new Date(Number(m[1] || now.getFullYear()), month - 1, Number(day));
      if (date.getMonth() !== month - 1 || date.getDate() !== Number(day)) continue;
      if (!m[1] && date < today) date.setFullYear(date.getFullYear() + 1);
    } else if (m[8]) {
      date = midnight(now, { 明日: 1, あした: 1, 明後日: 2, あさって: 2 }[m[8]] || 0);
    } else {
      const last = found[found.length - 1];
      if (last && m.index - last.end <= 2) continue; // 「18日(月曜日)」の曜日
      const weekday = "日月火水木金土".indexOf(m[10]);
      const weeks = { 今週: 0, 来週: 7, 再来週: 14 }[m[9]];
      if (weeks === undefined) {
        const ahead = (weekday - today.getDay() + 7) % 7;
        date = midnight(now, m[9] === "次" && ahead === 0 ? 7 : ahead);
      } else {
        const monday = -((today.getDay() + 6) % 7);
        date = midnight(now, monday + ((weekday + 6) % 7) + weeks);
      }
    }
    found.push({ index: m.index, end, date });
  }
  return found;
}

function findTimes(text) {
  const re =
    /(午前|午後|朝|夕方|夜|[ap]m)?\s*(?<!\d)(\d{1,2})\s*(?::\s*(\d{2})(?!\d)|時(?!間)(?:\s*(\d{1,2})\s*分|(半))?)(?:\s*([ap]m)(?![a-z]))?/gi;
  const found = [];
  for (const m of text.matchAll(re)) {
    const mark = `${m[1] || ""}${m[6] || ""}`.toLowerCase();
    let hour = Number(m[2]);
    const minute = Number(m[3] || m[4] || (m[5] ? 30 : 0));
    if (hour > 24 || minute > 59) continue;
    if (/午後|夕方|夜|pm/.test(mark) && hour < 12) hour += 12;
    else if (mark === "夜" && hour === 12) hour = 24;
    else if (!mark && !m[3] && hour >= 1 && hour <= 6) hour += 12; // 「3時に渋谷」は午後とみなす
    const time = { index: m.index, end: m.index + m[0].length, minutes: hour * 60 + minute, until: null };
    const last = found[found.length - 1];
    if (last && last.until === null && /^\s*(?:[〜~–-]|から|より)\s*$/.test(text.slice(last.end, time.index))) {
      last.until = time.minutes > last.minutes ? time.minutes : time.minutes + 12 * 60;
      last.end = time.end;
    } else found.push(time);
  }
  return found;
}

const blank = (text, spans) =>
  spans.reduce((t, s) => t.slice(0, s.index) + " ".repeat(s.end - s.index) + t.slice(s.end), text);

const PARTICLES = /^[\s、。,.:;・\-~〜にはがでのをへ]+/;
const tidy = (text) => text.replace(/\s+/g, " ").replace(PARTICLES, "").replace(/[\s、。,:;・\-~〜]+$/, "").trim();

function readPlace(text, rest) {
  const label = rest.match(/(?:場所|会場|住所|所在地|集合場所)\s*[:\s]\s*([^\n]+)/);
  if (label && tidy(label[1])) return tidy(label[1]);
  const line = text.split("\n").find((l) => /北海道|東京都|京都府|大阪府|[^\s\d]{2,3}県/.test(l));
  const address = line && parseLocation(line)?.address;
  if (address && address.length > 4) return address;
  const facility = rest.match(
    /([^\s、。,「」()]{1,20}?(?:駅|病院|医院|クリニック|歯科|公園|ホール|会館|センター|大学|空港|カフェ|図書館|美術館|博物館|ビル|店))(?=前|で|に|集合|の|\s|$|[、。(),])/
  );
  return facility ? tidy(facility[1]) : null;
}

function readTitle(rest, place) {
  const label = rest.match(/(?:件名|タイトル|内容|イベント名?|用件)\s*:\s*([^\n]+)/);
  if (label && tidy(label[1])) return tidy(label[1]).slice(0, 40);
  const lines = rest
    .replace(/\(\s*[日月火水木金土]?\s*(?:・?祝)?\s*\)/g, " ")
    .split("\n")
    .filter((l) => !/^\s*(?:日時|日程|日付|時間|場所|会場|住所|所在地|集合場所)/.test(l))
    .map((l) => tidy(place ? l.replace(place, " ").replace(/\s(?:前?で|に|集合)/, " ") : l))
    .filter((l) => l.replace(/[^\p{L}]/gu, "").length >= 2);
  return lines[0] ? lines[0].slice(0, 40) : place || "予定";
}

// 文章から予定の候補を出す。日付だけなら start は null
function readSchedule(raw, now) {
  const text = raw.normalize("NFKC");
  const dates = findDates(text, now);
  const times = findTimes(text);
  const rest = blank(text, [...dates, ...times]);
  const location = readPlace(text, rest);
  const title = readTitle(rest, location);
  const item = (day, time) => ({
    title,
    location,
    day,
    start: time ? atMinutes(day, time.minutes) : null,
    end: time ? atMinutes(day, time.until || time.minutes + 60) : null,
  });
  if (!dates.length) {
    if (!times.length) return [];
    const today = item(midnight(now), times[0]);
    return [today.start > now ? today : item(midnight(now, 1), times[0])];
  }
  return dates.map((d, i) => {
    const stop = dates[i + 1]?.index ?? Infinity;
    const time = times.find((t) => t.index >= d.index && t.index < stop) || (dates.length === 1 ? times[0] : null);
    return item(d.date, time);
  });
}

// 「資料を作る 45分 金曜までに」
function readTask(raw, now) {
  const text = raw.normalize("NFKC").trim();
  const dates = findDates(text, now);
  const times = findTimes(text);
  let minutes = 0;
  let rest = blank(text, [...dates, ...times])
    .replace(/(\d+(?:\.\d+)?)\s*時間(半)?/, (_, h, half) => ((minutes += h * 60 + (half ? 30 : 0)), " "))
    .replace(/(\d+)\s*分(?:くらい|ぐらい|ほど)?/, (_, m) => ((minutes += Number(m)), " "));
  let due = null;
  if (dates.length) due = atMinutes(dates[0].date, times.length ? times[0].minutes : 23 * 60 + 59);
  else if (times.length) {
    due = atMinutes(midnight(now), times[0].minutes);
    if (due <= now) due = atMinutes(midnight(now, 1), times[0].minutes);
  }
  if (due) rest = rest.replace(/\s*まで(?:に(?:は)?)?/, " ");
  const title = tidy(rest) || text;
  return {
    id: UUID.string(),
    title,
    minutes: Math.round(minutes) || 30,
    due: due ? due.toISOString() : null,
    link: null,
    errand: /買|受け取|受取|寄る|郵便|投函|銀行|ATM|クリーニング|返却|スーパー|ドラッグストア|コンビニ/.test(title),
    spent: 0,
    startedAt: null,
    doneAt: null,
  };
}

// ---------- タスク ----------

// 予定とつないだタスクは、予定が動けば締め切りも動く
function dueOf(task, ctx) {
  if (!task.link) return task.due ? { at: new Date(task.due), event: null } : null;
  const was = new Date(task.link.start);
  const ev = ctx.upcoming
    .filter((e) => e.identifier === task.link.id)
    .sort((a, b) => Math.abs(a.startDate - was) - Math.abs(b.startDate - was))[0];
  if (!ev) return null;
  const plan = ctx.plans.find((p) => p.key === eventKey(ev));
  return { at: plan ? beginOf(plan) : ev.startDate, event: ev.title };
}

// 見積もりに対して実際にかかった割合。3件たまるまでは見積もりどおりとみなす
function paceOf(pace) {
  if (pace.length < 3) return 1;
  const sorted = pace.slice().sort((a, b) => a - b);
  return Math.min(3, Math.max(0.5, sorted[Math.floor(sorted.length / 2)]));
}

const minutesLeft = (task) => Math.max(5, Math.round(task.minutes * paceOf(book.pace) - task.spent));

function openTasks(ctx) {
  const dueTime = (t) => dueOf(t, ctx)?.at.getTime() ?? Infinity;
  return book.tasks
    .filter((t) => !t.doneAt)
    .map((t, i) => [t, dueTime(t), i])
    .sort((a, b) => (a[1] === b[1] ? a[2] - b[2] : a[1] - b[1]))
    .map(([t]) => t);
}

// 空き時間に、締め切りの近い順で1件だけ出す
function suggestTask(ctx, now) {
  if (ctx.busy) return null;
  const limits = [...ctx.plans.map(beginOf), ctx.night.bedAt].filter((d) => d > now);
  const free = (Math.min(...limits) - now) / MIN;
  if (free < 10 || (ctx.plans[0] && beginOf(ctx.plans[0]) <= now)) return null;
  const soon = (t) => {
    const due = dueOf(t, ctx);
    return due && due.at - now < DAY;
  };
  const list = openTasks(ctx).filter((t) => !t.startedAt && (!t.errand || soon(t)));
  if (!list.length) return null;
  if (minutesLeft(list[0]) > free && soon(list[0])) return { task: list[0], partial: true };
  const fits = list.find((t) => minutesLeft(t) <= free);
  return fits ? { task: fits, partial: false } : { task: list[0], partial: true };
}

// 外の予定の終わりごろ、次の予定に直行しないなら、ついでの用事を出す
function errandsFor(all, plans, now) {
  const out = all.find((p) => p.leaveAt && p.start <= now && now >= p.end - 30 * MIN && now <= p.end.getTime() + HOUR);
  if (!out || (plans[0] && plans[0].start - out.end <= CHAIN_GAP)) return [];
  return book.tasks.filter((t) => t.errand && !t.doneAt);
}

function startTask(id, now = new Date()) {
  editBook((b) => {
    for (const t of b.tasks) if (t.startedAt && t.id !== id) pauseTask(t, now);
    const task = b.tasks.find((t) => t.id === id);
    if (task && !task.startedAt) task.startedAt = now.toISOString();
  });
}

function pauseTask(task, now) {
  if (!task.startedAt) return;
  task.spent += Math.max(0, Math.round((now - new Date(task.startedAt)) / MIN));
  task.startedAt = null;
}

const stopTask = (id, now = new Date()) => editTask(id, (t) => pauseTask(t, now));

function finishTask(id, now = new Date()) {
  editTask(id, (t, b) => {
    if (t.doneAt) return;
    pauseTask(t, now);
    if (t.spent > 0) b.pace = [...b.pace, t.spent / t.minutes].slice(-10);
    t.doneAt = now.toISOString();
  });
}

// ---------- 夜と朝 ----------

const clockMinutes = (text) => text.split(":").reduce((h, m) => h * 60 + Number(m), 0);

// 次に起きる時刻と、そこから逆算したベッドに入る時刻
function nightOf(plans, now) {
  for (const offset of [0, 1, 2]) {
    const day = midnight(now, offset);
    const usual = atMinutes(day, clockMinutes(settings.wake));
    const first = plans.find((p) => beginOf(p) >= atMinutes(day, 4 * 60) && beginOf(p) < midnight(now, offset + 1));
    const early = first && new Date(beginOf(first) - settings.wakeLead * MIN);
    const wakeAt = early && early < usual ? early : usual;
    if (wakeAt - HOUR <= now) continue; // 起きる1時間前に夜は終わり
    const bedAt = new Date(wakeAt - settings.sleepHours * HOUR);
    const outing = plans.some((p) => beginOf(p) < wakeAt);
    return { wakeAt, bedAt, first: first || null, active: settings.nightOn && now >= bedAt - NIGHT_LEAD && !outing };
  }
}

const nightId = (night) => midnight(night.wakeAt).toISOString();
const checkedTonight = (night) => (book.checked?.night === nightId(night) ? book.checked.items : []);

function setCheck(night, item, isOn) {
  editBook((b) => {
    const id = nightId(night);
    const items = b.checked?.night === id ? b.checked.items : [];
    b.checked = { night: id, items: isOn ? [...new Set([...items, item])] : items.filter((i) => i !== item) };
  });
}

// ---------- まとめて読む ----------

async function load(now = new Date()) {
  reread();
  const events = await CalendarEvent.between(new Date(now - 6 * HOUR), new Date(now.getTime() + LINK_RANGE));
  const usable = events
    .filter((ev) => !ev.isAllDay)
    .filter((ev) => !(ev.attendees || []).some((a) => a.isCurrentUser && a.status === "declined"))
    .sort((a, b) => a.startDate - b.startDate);

  const all = [];
  let previous = null;
  for (const ev of usable) {
    if (ev.startDate - now > LOOKAHEAD) break;
    const plan = await makePlan(ev, previous);
    all.push(plan);
    if (plan.place) previous = plan;
  }
  markConflicts(all);
  for (const plan of all) if (plan.start > now) await lookAtSky(plan, all.some((p) => p.from && p.from === plan.place));
  if (settings.track) await follow(all, now);
  saveCache();

  const plans = all
    .filter((p) => now < Math.max(p.start, p.departedAt && !p.arrivedAt ? etaOf(p) : 0))
    .sort((a, b) => beginOf(a) - beginOf(b));
  return {
    plans,
    upcoming: usable.filter((ev) => ev.startDate > now),
    busy: usable.some((ev) => ev.startDate <= now && now < ev.endDate),
    night: nightOf(plans, now),
    errands: errandsFor(all, plans, now),
  };
}

// ---------- 表示の文字 ----------

const hhmm = (d) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;

function duration(minutes) {
  const total = Math.max(0, Math.ceil(minutes));
  const h = Math.floor(total / 60);
  return h ? `${h}時間${total % 60 ? `${total % 60}分` : ""}` : `${total}分`;
}

const remaining = (to, now = new Date()) => duration((to - now) / MIN);

function dayLabel(date, now = new Date()) {
  const days = Math.round((midnight(date) - midnight(now)) / DAY);
  return ["今日", "明日", "あさって"][days] || `${date.getMonth() + 1}/${date.getDate()}(${"日月火水木金土"[date.getDay()]})`;
}

const timesLine = (p) =>
  p.mode === "NONE" ? `開始 ${hhmm(p.start)}` : `準備 ${hhmm(p.prepAt)}  出発 ${hhmm(p.leaveAt)}  開始 ${hhmm(p.start)}`;
const travelLine = (p) =>
  p.warning || (p.mode === "NONE" ? "" : `${MODES[p.mode]} ${duration(p.minutes)}${p.rough ? "（概算）" : ""}`);

function taskLine(task, ctx, now = new Date()) {
  const due = dueOf(task, ctx);
  const parts = [`目安 ${duration(minutesLeft(task))}`];
  if (due) {
    const day = task.due && /23:59$/.test(hhmm(due.at)) ? "" : ` ${hhmm(due.at)}`;
    parts.push(due.at < now ? "締め切りを過ぎています" : `${dayLabel(due.at, now)}${day}まで${due.event ? `（${due.event}）` : ""}`);
  }
  if (task.errand) parts.push("外の用事");
  return parts.join("・");
}

// ---------- 通知 ----------

const rainTitle = (rain) => `${rain.go ? "" : "帰りに"}${rainName(rain)}が降りそうです`;
const otherLine = (o) => `${MODES[o.mode]}なら ${hhmm(o.leaveAt)} 出発（${duration(o.minutes)}）`;

function rainBody(plan) {
  const { others } = plan.rain;
  return [`${plan.title}　${rainLine(plan)}`, ...(others.length ? others.map(otherLine) : ["傘を忘れずに"])].join("\n");
}

// ほかの手段に替えても間に合う時刻に知らせる。寝ている間は避けて、起きる時刻にする
function rainNoticeAt(plan, night) {
  const at = new Date(Math.min(plan.prepAt, ...plan.rain.others.map((o) => o.prepAt)) - RAIN_LEAD);
  return at > night.bedAt && at < night.wakeAt ? night.wakeAt : at;
}

function wantedNotices(ctx, now) {
  const wanted = [];
  const add = (id, date, title, body) => {
    if (date > now) wanted.push({ id: `${NOTIFY_PREFIX}${id}`, date, title, body });
  };
  for (const p of ctx.plans) {
    if (p.departedAt) continue;
    if (p.mode === "NONE") {
      add(`start:${p.key}`, new Date(p.start - 5 * MIN), "あと5分で始まります", p.title);
      continue;
    }
    const rain = rainLine(p) ? `\n${rainLine(p)}` : "";
    if (rain) add(`rain:${p.key}`, rainNoticeAt(p, ctx.night), rainTitle(p.rain), rainBody(p));
    if (p.prepAt < p.leaveAt) add(`prep:${p.key}`, p.prepAt, "準備を始める時間です", `${p.title}　出発は ${hhmm(p.leaveAt)}${rain}`);
    add(`leave:${p.key}`, p.leaveAt, "出発する時間です", `${p.title}　${travelLine(p)}　開始 ${hhmm(p.start)}${rain}`);
  }
  if (settings.wakeNotice) {
    const { wakeAt, first } = ctx.night;
    add(`wake:${wakeAt.toISOString()}`, wakeAt, "起きる時間です", first ? `${first.title}　開始 ${hhmm(first.start)}` : "おはようございます");
  }
  return wanted;
}

// 先に入れてから古いものを消す。途中で止まっても通知が全部なくなることはない
async function syncNotices(ctx, now = new Date()) {
  const wanted = wantedNotices(ctx, now);
  for (const w of wanted) {
    const n = new Notification();
    n.identifier = w.id;
    n.threadIdentifier = "dekakedoki";
    n.title = w.title;
    n.body = w.body;
    n.sound = "default";
    n.openURL = URLScheme.forRunningScript();
    n.setTriggerDate(w.date);
    await n.schedule();
  }
  const ids = new Set(wanted.map((w) => w.id));
  const stale = (await Notification.allPending())
    .map((n) => n.identifier)
    .filter((id) => id.startsWith(NOTIFY_PREFIX) && !ids.has(id));
  if (stale.length) await Notification.removePending(stale);
}

// ---------- ウィジェットに出す中身 ----------
// { kind, title, label, timer, big, alert, lines, buttons, toggles, next, inline }

function planView(ctx, plan, state, now) {
  const later = ctx.plans[1];
  const view = {
    kind: state.kind,
    title: plan.title,
    label: state.label,
    timer: state.to,
    alert: rainLine(plan),
    next: state.next,
    lines: [plan.mode === "NONE" ? `${dayLabel(plan.start, now)} ${timesLine(plan)}` : timesLine(plan)],
    buttons: [],
    inline: `${plan.mode === "NONE" || plan.departedAt ? `開始 ${hhmm(plan.start)}` : `出発 ${hhmm(plan.leaveAt)}`} ${plan.title}`,
  };
  if (plan.mode !== "NONE" && !plan.departedAt && state.kind !== "calm") {
    view.buttons.push({ title: "出発した", id: `depart:${plan.key}` });
  }
  const travel = [plan.conflict, travelLine(plan)].filter(Boolean).join("・");
  if (travel) view.lines.push(travel);
  const hint = state.kind === "calm" && suggestTask(ctx, now);
  if (hint) view.lines.push(`空き時間に  ${hint.task.title}`);
  else if (later) view.lines.push(`次  ${dayLabel(later.start, now)} ${hhmm(later.start)}  ${later.title}`);
  return view;
}

function nextLine(ctx, now) {
  const p = ctx.plans[0];
  return p ? `次  ${dayLabel(p.start, now)} ${hhmm(p.start)}  ${p.title}` : "予定はありません";
}

function runningView(ctx, task, now) {
  const end = new Date(new Date(task.startedAt).getTime() + minutesLeft(task) * MIN);
  const over = end <= now;
  return {
    kind: "task",
    title: task.title,
    label: over ? "目安の時間を過ぎました" : "目安の終わりまで",
    timer: end,
    next: over ? new Date(now.getTime() + 30 * MIN) : end,
    lines: [nextLine(ctx, now)],
    buttons: [
      { title: "完了", id: `done:${task.id}` },
      { title: "中断", id: `stop:${task.id}` },
    ],
    inline: task.title,
  };
}

function nightView(ctx, now) {
  const { bedAt, wakeAt } = ctx.night;
  const checked = checkedTonight(ctx.night);
  const inBed = now >= bedAt;
  return {
    kind: "night",
    title: inBed ? "おやすみなさい" : "寝る前にすること",
    label: inBed ? "起きるまで" : "ベッドに入るまで",
    timer: inBed ? wakeAt : bedAt,
    next: inBed ? new Date(wakeAt - HOUR) : bedAt,
    alert: ctx.night.first && rainLine(ctx.night.first) ? `${dayLabel(ctx.night.first.start, now)} ${rainLine(ctx.night.first)}` : null,
    lines: [`起きる時刻 ${hhmm(wakeAt)}`],
    buttons: [],
    toggles: settings.nightChecks.map((item) => ({ title: item, isOn: checked.includes(item), id: `check:${item}` })),
    inline: `${inBed ? "起床" : "ベッド"} ${hhmm(inBed ? wakeAt : bedAt)}`,
  };
}

function errandView(ctx, now) {
  const [first, ...others] = ctx.errands;
  return {
    kind: "task",
    title: "帰りに寄るなら",
    big: first.title,
    next: new Date(now.getTime() + 30 * MIN),
    lines: others.length ? [`ほかに  ${others.map((t) => t.title).join("、")}`] : [],
    buttons: [{ title: "完了", id: `done:${first.id}` }],
    inline: `帰りに ${first.title}`,
  };
}

function freeView(ctx, now) {
  const hint = suggestTask(ctx, now);
  const next = new Date(now.getTime() + 30 * MIN);
  if (!hint) {
    return { kind: "calm", title: ctx.busy ? "予定の最中" : "余裕あり", big: nextLine(ctx, now), next, lines: [], buttons: [], inline: nextLine(ctx, now) };
  }
  return {
    kind: "calm",
    title: hint.partial ? "途中まで進めるなら" : "いま、やるなら",
    big: hint.task.title,
    next,
    lines: [taskLine(hint.task, ctx, now), nextLine(ctx, now)],
    buttons: [{ title: "始める", id: `start:${hint.task.id}` }],
    inline: hint.task.title,
  };
}

function viewOf(ctx, now, only) {
  const plan = ctx.plans[0];
  const state = plan && stateOf(plan, now);
  const running = book.tasks.find((t) => t.startedAt && !t.doneAt);
  if (only !== TASK_WORD && plan && state.kind !== "calm") return planView(ctx, plan, state, now);
  if (running) return runningView(ctx, running, now);
  if (only === TASK_WORD) return freeView(ctx, now);
  if (ctx.night.active) return nightView(ctx, now);
  if (ctx.errands.length) return errandView(ctx, now);
  if (plan && state.to - now <= settings.showHours * HOUR) return planView(ctx, plan, state, now);
  const view = freeView(ctx, now);
  // 残り時間を出し始める時刻になったら、すぐ切り替える
  if (plan) view.next = new Date(Math.min(view.next, state.to - settings.showHours * HOUR));
  return view;
}

// ---------- ウィジェットの描画 ----------

const PALETTE = {
  calm: { bg: Color.dynamic(new Color("#ffffff"), new Color("#1c1c1e")), fg: Color.dynamic(new Color("#1c1c1e"), new Color("#f2f2f7")) },
  task: { bg: Color.dynamic(new Color("#eef1f6"), new Color("#2a2d35")), fg: Color.dynamic(new Color("#1c1c1e"), new Color("#f2f2f7")) },
  prep: { bg: new Color("#1f7a4d"), fg: Color.white() },
  moving: { bg: new Color("#1f5fa8"), fg: Color.white() },
  late: { bg: new Color("#f0a92b"), fg: new Color("#2b1d00") },
  night: { bg: new Color("#1b1f3b"), fg: new Color("#dfe3ff") },
};

function put(parent, text, font, color, opacity = 1, lines = 1) {
  const t = parent.addText(text);
  t.font = font;
  if (color) t.textColor = color;
  t.textOpacity = opacity;
  t.lineLimit = lines;
  t.minimumScaleFactor = 0.7;
}

function putTimer(parent, date, font, color) {
  const d = parent.addDate(date);
  d.applyTimerStyle();
  d.font = font;
  if (color) d.textColor = color;
  d.lineLimit = 1;
  d.minimumScaleFactor = 0.5;
}

function buildWidget(ctx, family, now = new Date(), only = null) {
  const view = viewOf(ctx, now, only);
  const w = new ListWidget();
  w.url = URLScheme.forRunningScript();
  const refresh = Math.min(view.next, now.getTime() + 30 * MIN);
  w.refreshAfterDate = new Date(Math.max(refresh, now.getTime() + MIN));

  if (family === "accessoryInline") {
    w.addText(view.inline);
    return w;
  }
  if ((family || "").startsWith("accessory")) {
    const round = family === "accessoryCircular";
    if (view.label) put(w, view.label, Font.systemFont(12));
    if (view.timer) putTimer(w, view.timer, Font.boldSystemFont(round ? 14 : 22));
    else put(w, view.big, Font.boldSystemFont(round ? 11 : 15), null, 1, 2);
    if (!round) put(w, view.alert || view.title, Font.systemFont(12));
    return w;
  }

  const small = family === "small";
  const { bg, fg } = PALETTE[view.kind];
  w.backgroundColor = bg;
  w.setPadding(14, 14, 12, 14);
  put(w, view.title, Font.semiboldSystemFont(13), fg);
  w.addSpacer(4);
  if (view.label) put(w, view.label, Font.systemFont(12), fg, 0.8);
  if (view.timer) putTimer(w, view.timer, Font.boldRoundedSystemFont(small ? 30 : 38), fg);
  else put(w, view.big, Font.boldSystemFont(small ? 16 : 20), fg, 1, 2);
  w.addSpacer();

  const toggles = (view.toggles || []).slice(0, small ? 2 : 3);
  const controls = toggles.length || view.buttons.length;
  const lines = [view.alert, ...view.lines].filter(Boolean);
  for (const line of lines.slice(0, controls ? 1 : small ? 2 : 3)) put(w, line, Font.systemFont(11), fg, 0.85);
  if (toggles.length) {
    // まだのものを先に出す
    const row = small ? w : w.addStack();
    if (!small) row.spacing = 8;
    const order = (view.toggles || []).slice().sort((a, b) => a.isOn - b.isOn).slice(0, small ? 2 : 3);
    for (const t of order) row.addToggle(t.title, t.isOn, { id: t.id });
  }
  if (view.buttons.length) {
    w.addSpacer(4);
    const row = w.addStack();
    row.spacing = 8;
    for (const b of view.buttons) row.addButton(b.title, { id: b.id });
  }
  return w;
}

async function handleWidgetAction(action, now = new Date()) {
  const split = (action?.id || "").indexOf(":");
  if (split < 0) return;
  const kind = action.id.slice(0, split);
  const id = action.id.slice(split + 1);
  if (kind === "depart" && !settings.events[id]?.departedAt) editEvent(id, { departedAt: now.toISOString() });
  if (kind === "start") startTask(id, now);
  if (kind === "stop") stopTask(id, now);
  if (kind === "done") finishTask(id, now);
  if (kind === "check") setCheck((await load(now)).night, id, action.isOn);
}

// ---------- アプリの画面：部品 ----------

async function choose(title, message, options) {
  const a = new Alert();
  a.title = title;
  if (message) a.message = message;
  for (const o of options) a.addAction(o);
  a.addCancelAction("やめる");
  return a.presentSheet();
}

// [文字, 動き] の並びから1つ選んで動かす
async function menu(title, message, items) {
  const i = await choose(title, message, items.map(([label]) => label));
  if (i >= 0) await items[i][1]();
  return i;
}

async function ask(title, message, value) {
  const a = new Alert();
  a.title = title;
  if (message) a.message = message;
  a.addTextField("", value == null ? "" : String(value));
  a.addAction("決定");
  a.addCancelAction("やめる");
  return (await a.presentAlert()) === 0 ? a.textFieldValue(0).trim() : null;
}

async function tell(title, message) {
  const a = new Alert();
  a.title = title;
  a.message = message || "";
  a.addAction("OK");
  await a.presentAlert();
}

async function pickDateTime(initial) {
  const picker = new DatePicker();
  if (initial) picker.initialDate = initial;
  try {
    return await picker.pickDateAndTime();
  } catch (e) {
    return null; // やめたとき
  }
}

async function here() {
  Location.setAccuracyToTenMeters();
  const p = await Location.current();
  return { name: "いまいた場所", lat: p.latitude, lon: p.longitude };
}

const openMap = (p) => Safari.open(`https://maps.apple.com/?ll=${coord(p)}&q=${encodeURIComponent(p.name)}`);

// 現在地か文字から場所を決める。見つけた名前を見せて、確かめてから返す
async function pickPlace(title, initial) {
  const how = await choose(title, null, ["いまいる場所", "住所か施設名を入れる"]);
  if (how === 0) return here();
  if (how !== 1) return null;
  const text = await ask(title, "住所、施設名、または「緯度,経度」", initial);
  if (!text) return null;
  const place = await searchPlace(text);
  if (!place) {
    await tell("見つかりませんでした", "都道府県から始まる住所だと見つかりやすくなります。");
    return null;
  }
  const ok = await choose("ここで合っていますか？", `${place.name}\n${coord(place)}`, ["合っている", "地図で確かめる"]);
  if (ok === 1) {
    openMap(place);
    return (await choose("ここで合っていますか？", place.name, ["合っている"])) === 0 ? place : null;
  }
  return ok === 0 ? place : null;
}

// ---------- アプリの画面：予定 ----------

async function eventMenu(plan) {
  const items = [];
  if (plan.mode !== "NONE") {
    if (plan.departedAt) items.push(["「出発した」を取り消す", () => editEvent(plan.key, { departedAt: null, arrivedAt: null })]);
    else items.push(["出発した", () => editEvent(plan.key, { departedAt: new Date().toISOString() })]);
  }
  for (const o of plan.rain?.others || []) {
    items.push([`今回は${MODES[o.mode]}で行く（${hhmm(o.leaveAt)} 出発）`, () => editEvent(plan.key, { mode: o.mode })]);
  }
  if (parseLocation(plan.raw)) {
    items.push(["移動手段を変える", () => changeMode(plan)]);
    if (plan.leaveAt) items.push(["所要時間を自分で決める", () => fixMinutes(plan)]);
    items.push(["いまいる場所から計算し直す", async () => {
      const origin = await here();
      editEvent(plan.key, { origin });
    }]);
    if (plan.place) items.push(["場所を地図で確かめる", () => openMap(plan.place)]);
    items.push(["場所を直す", async () => {
      const place = await pickPlace("この予定の場所", plan.raw.split("\n")[0]);
      if (place) editSettings((s) => (s.places[plan.raw] = place));
    }]);
  }
  items.push(["この予定の前にやることを足す", () => addTask(plan)]);
  const detail = [timesLine(plan), travelLine(plan), plan.via, plan.from && `${plan.from.name} → ${plan.place.name}`, plan.conflict, rainLine(plan)];
  await menu(plan.title, detail.filter(Boolean).join("\n"), items);
}

async function changeMode(plan) {
  const keys = Object.keys(MODES);
  const i = await choose("移動手段", plan.title, Object.values(MODES));
  if (i < 0) return;
  const scope = await choose(MODES[keys[i]], null, ["この予定だけ", "この場所はいつも"]);
  if (scope === 0) editEvent(plan.key, { mode: keys[i] });
  if (scope === 1) {
    editSettings((s) => (s.modes[plan.raw] = keys[i]));
    editEvent(plan.key, { mode: null });
  }
}

async function fixMinutes(plan) {
  const text = await ask("所要時間（分）", `${plan.from.name} → ${plan.place.name}　${MODES[plan.mode]}\n次からこの経路に使います。空にすると、また調べます。`, plan.minutes);
  if (text === null) return;
  const value = Number(text.normalize("NFKC"));
  if (text && !(value >= 1 && value <= 1440)) return tell("変えていません", "1〜1440 の数字を入れてください。");
  editSettings((s) => {
    const key = routeKey(plan.mode, plan.from, plan.place);
    if (text) s.minutes[key] = value;
    else delete s.minutes[key];
  });
}

async function addEventMenu() {
  await menu("予定を追加", null, [
    ["自分で入れる", async () => {
      let ev;
      try {
        ev = await CalendarEvent.presentCreate();
      } catch (e) {
        return; // やめたとき
      }
      if (ev) await warnConflict(ev.title, ev.startDate);
    }],
    ["コピーした文字から読み取る", () => importText(Pasteboard.pasteString() || "")],
    ["日時の決まっていない予定を残す", async () => {
      const title = await ask("仮予定", "何の予定ですか？");
      if (title) keepTentative({ title, location: null });
    }],
  ]);
}

const keepTentative = ({ title, location }) =>
  editBook((b) => b.tentative.push({ id: UUID.string(), title, location: location || null }));

async function warnConflict(title, start) {
  const ctx = await load();
  const plan = ctx.plans.find((p) => p.title === title && p.start.getTime() === start.getTime());
  if (plan?.conflict) await tell("ほかの予定と重なっています", `${plan.conflict}。\n${timesLine(plan)}`);
}

// 文章から予定を作る。トークの文字、紙の写真から取り出した文字など
async function importText(text) {
  if (!text.trim()) return tell("文字がありません", "予定の書かれた文字をコピーしてから選んでください。");
  const items = readSchedule(text, new Date());
  if (!items.length) {
    const title = readTitle(text.normalize("NFKC"), null);
    await menu("日時が見つかりませんでした", title, [
      ["仮予定に残す", () => keepTentative({ title })],
      ["タスクに入れる", () => editBook((b) => b.tasks.push(readTask(title, new Date())))],
    ]);
    return;
  }
  const label = (it) => `${dayLabel(it.day)} ${it.start ? hhmm(it.start) : "時刻なし"}  ${it.title}`;
  const i = items.length === 1 ? 0 : await choose("どれを入れますか？", null, items.map(label));
  if (i >= 0) await confirmEvent(items[i]);
}

async function confirmEvent(item, onSaved = () => {}) {
  for (;;) {
    const when = item.start ? `${dayLabel(item.start)} ${hhmm(item.start)}〜${hhmm(item.end)}` : "日時が決まっていません";
    const i = await choose(item.title, `${when}\n${item.location || "場所なし"}`, [
      item.start ? "カレンダーに入れる" : "日時を決める",
      "題名を直す",
      "日時を直す",
      "場所を直す",
      "仮予定に残す",
    ]);
    if (i < 0) return;
    if (i === 0 && item.start) {
      const ev = new CalendarEvent();
      ev.title = item.title;
      ev.startDate = item.start;
      ev.endDate = item.end;
      if (item.location) ev.location = item.location;
      ev.calendar = await Calendar.defaultForEvents();
      ev.save();
      onSaved();
      return warnConflict(item.title, item.start);
    }
    if (i === 1) item.title = (await ask("題名", null, item.title)) || item.title;
    if (i === 0 || i === 2) {
      const start = await pickDateTime(item.start || item.day);
      if (start) {
        const length = item.start ? item.end - item.start : HOUR;
        item.start = start;
        item.end = new Date(start.getTime() + length);
      }
    }
    if (i === 3) item.location = (await ask("場所", null, item.location)) || null;
    if (i === 4) {
      keepTentative(item);
      return onSaved();
    }
  }
}

async function tentativeMenu(item) {
  const remove = () => editBook((b) => (b.tentative = b.tentative.filter((t) => t.id !== item.id)));
  await menu(item.title, item.location, [
    ["日時を決めてカレンダーに入れる", () => confirmEvent({ ...item, start: null, day: new Date() }, remove)],
    ["消す", remove],
  ]);
}

// ---------- アプリの画面：タスク ----------

async function addTask(plan = null) {
  const text = await ask("タスクを追加", "例：資料を作る 45分 金曜までに");
  if (!text) return;
  const task = readTask(text, new Date());
  if (plan) {
    const cut = plan.key.lastIndexOf("|");
    task.link = { id: plan.key.slice(0, cut), start: plan.key.slice(cut + 1) };
  }
  editBook((b) => b.tasks.push(task));
}

async function linkTask(task, ctx) {
  const events = ctx.upcoming.slice(0, 12);
  if (!events.length) return tell("つなぐ予定がありません");
  const i = await choose("どの予定の前にやりますか？", task.title, events.map((e) => `${dayLabel(e.startDate)} ${hhmm(e.startDate)}  ${e.title}`));
  if (i >= 0) editTask(task.id, (t) => (t.link = { id: events[i].identifier, start: events[i].startDate.toISOString() }));
}

async function taskMenu(task, ctx) {
  if (task.doneAt) {
    await menu(task.title, "終えたタスク", [["まだ終わっていないことにする", () => editTask(task.id, (t) => (t.doneAt = null))]]);
    return;
  }
  await menu(task.title, taskLine(task, ctx), [
    task.startedAt ? ["中断する", () => stopTask(task.id)] : ["始める", () => startTask(task.id)],
    ["完了", () => finishTask(task.id)],
    ["目安の時間を変える", async () => {
      const value = Number(((await ask("目安（分）", null, task.minutes)) || "").normalize("NFKC"));
      if (value >= 1 && value <= 1440) editTask(task.id, (t) => (t.minutes = value));
    }],
    ["締め切りを変える", async () => {
      const at = await pickDateTime(task.due ? new Date(task.due) : null);
      if (at) editTask(task.id, (t) => Object.assign(t, { due: at.toISOString(), link: null }));
    }],
    task.link ? ["予定とのつながりを外す", () => editTask(task.id, (t) => (t.link = null))] : ["予定とつなぐ", () => linkTask(task, ctx)],
    [task.errand ? "外の用事ではない" : "外の用事にする", () => editTask(task.id, (t) => (t.errand = !t.errand))],
    ["消す", () => editBook((b) => (b.tasks = b.tasks.filter((t) => t.id !== task.id)))],
  ]);
}

// 頭の中を書き出す：日時があれば予定に、なければタスクに
async function brainDump() {
  let text = null;
  await menu("頭の中を書き出す", "「。」か改行で区切ると、1つずつ整理します。", [
    ["書く", async () => (text = await ask("気になっていること", "例：牛乳を買う。金曜までに資料。"))],
    ["声で話す", async () => (text = await Dictation.start("ja-JP"))],
    ["コピーした文字を使う", () => (text = Pasteboard.pasteString())],
  ]);
  const parts = (text || "").split(/[\n。]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return;
  const now = new Date();
  const isEvent = (s) => !/まで/.test(s) && findTimes(s.normalize("NFKC")).length > 0;
  const tasks = parts.filter((s) => !isEvent(s)).map((s) => readTask(s, now));
  editBook((b) => b.tasks.push(...tasks));
  for (const s of parts.filter(isEvent)) await confirmEvent(readSchedule(s, now)[0]);
  if (tasks.length) await tell(`${tasks.length}件をタスクに入れました`, tasks.map((t) => t.title).join("\n"));
}

// ---------- アプリの画面：設定 ----------

async function changeNumber(name, title, message, min, max) {
  const text = await ask(title, message, settings[name]);
  if (text === null) return;
  const value = Number(text.normalize("NFKC"));
  if (text === "" || !(value >= min && value <= max)) return tell("変えていません", `${min}〜${max} の数字を入れてください。`);
  editSettings((s) => (s[name] = value));
}

async function changeWake() {
  const picker = new DatePicker();
  picker.initialDate = atMinutes(new Date(), clockMinutes(settings.wake));
  let time;
  try {
    time = await picker.pickTime();
  } catch (e) {
    return; // やめたとき
  }
  editSettings((s) => (s.wake = hhmm(time)));
}

async function changeChecks() {
  const text = await ask("寝る前にすること", "「、」で区切ります。", settings.nightChecks.join("、"));
  if (text !== null) editSettings((s) => (s.nightChecks = [...new Set(text.split(/[、,\n]/).map((t) => t.trim()).filter(Boolean))]));
}

async function changeTrack() {
  if (settings.track) return editSettings((s) => (s.track = false));
  const i = await choose(
    "移動中に現在地を見る",
    "準備開始から到着までの間、現在地で出発・到着・遅れを判断します。所要時間を調べるため、現在地を Transitous へ送ります。",
    ["使う"]
  );
  if (i !== 0) return;
  await here(); // ここで位置情報の許可を求める
  editSettings((s) => (s.track = true));
}

async function setHome() {
  const place = await pickPlace("家の場所");
  if (place) editSettings((s) => (s.home = { ...place, name: "家" }));
}

function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

async function update() {
  const req = makeRequest(UPDATE_URL);
  const code = (await req.loadString()) || "";
  const version = code.match(/^const VERSION = "(\d+\.\d+\.\d+)";$/m)?.[1];
  // 途中で切れたものや、別のページで自分を上書きしない
  if (req.response?.statusCode !== 200 || !version || !code.trimEnd().endsWith("\nawait main();")) {
    throw new Error("新しい版を正しく受け取れませんでした。いまの版はそのままです。");
  }
  if (!isNewer(version, VERSION)) return tell("最新の版です", VERSION);
  if ((await choose("新しい版があります", `${VERSION} → ${version}`, ["更新する"])) !== 0) return;
  const path = module.filename;
  const files = fm.isFileStoredIniCloud(path) ? FileManager.iCloud() : fm;
  files.writeString(path, code);
  await tell("更新しました", "この画面を閉じて、もう一度開くと新しい版で動きます。");
}

// ---------- アプリの画面：一覧 ----------

async function openApp() {
  if (!settings.home) {
    await tell("はじめに", "家の場所を決めます。経路を調べるとき、この位置を Transitous へ送ります。");
    await setHome();
  }
  const table = new UITable();
  table.showSeparators = true;

  const addRow = (title, subtitle, action) => {
    const row = new UITableRow();
    row.height = subtitle ? (subtitle.includes("\n") ? 76 : 60) : 44;
    row.dismissOnSelect = false;
    const cell = row.addText(title, subtitle || undefined);
    cell.titleFont = Font.mediumSystemFont(16);
    cell.subtitleFont = Font.systemFont(12);
    cell.subtitleColor = Color.gray();
    if (action) {
      row.onSelect = async () => {
        try {
          await action();
        } catch (e) {
          await tell("うまくいきませんでした", String(e.message || e));
        }
        await redraw();
      };
    }
    table.addRow(row);
  };
  const addHeader = (title) => {
    const row = new UITableRow();
    row.isHeader = true;
    row.addText(title);
    table.addRow(row);
  };
  const onOff = (value) => (value ? "オン" : "オフ");

  async function redraw() {
    const ctx = await load();
    await syncNotices(ctx);
    table.removeAllRows();

    addHeader("これからの予定（48時間）");
    for (const p of ctx.plans) {
      const s = stateOf(p);
      addRow(
        `${p.title}　${s.label} ${remaining(s.to)}`,
        `${dayLabel(p.start)}  ${timesLine(p)}\n${[rainLine(p), p.conflict, travelLine(p), p.place?.name].filter(Boolean).join("・")}`.trim(),
        () => eventMenu(p)
      );
    }
    for (const t of book.tentative) addRow(`仮：${t.title}`, t.location || "日時が決まっていません", () => tentativeMenu(t));
    addRow("＋ 予定を追加", null, addEventMenu);

    addHeader("タスク");
    const hint = suggestTask(ctx, new Date());
    for (const t of openTasks(ctx)) {
      const mark = t.startedAt ? "▶ " : hint?.task.id === t.id ? "★ " : "";
      addRow(`${mark}${t.title}`, taskLine(t, ctx), () => taskMenu(t, ctx));
    }
    for (const t of book.tasks.filter((x) => x.doneAt)) addRow(`✓ ${t.title}`, null, () => taskMenu(t, ctx));
    addRow("＋ タスクを追加", null, () => addTask());
    addRow("頭の中を書き出す", "日時があれば予定に、なければタスクに分けます", brainDump);

    addHeader("今夜と明日の朝");
    const { night } = ctx;
    addRow(`ベッドに入る ${hhmm(night.bedAt)}　起きる ${hhmm(night.wakeAt)}`, night.first ? `${dayLabel(night.first.start)} ${hhmm(night.first.start)}  ${night.first.title}` : null);
    const checked = checkedTonight(night);
    for (const item of settings.nightChecks) {
      const isOn = checked.includes(item);
      addRow(`${isOn ? "✓" : "○"} ${item}`, null, () => setCheck(night, item, !isOn));
    }

    addHeader("設定");
    addRow("家の場所", settings.home ? "決めてあります" : "未設定", setHome);
    addRow("準備にかかる時間", `${settings.prep}分`, () => changeNumber("prep", "準備にかかる時間（分）", null, 0, 240));
    addRow("何分前に着くか", `${settings.early}分前`, () => changeNumber("early", "開始の何分前に着くか", null, 0, 120));
    addRow("残り時間を出し始める時", `${settings.showHours}時間前から`, () =>
      changeNumber("showHours", "何時間前から残り時間を出すか", "それまでは、次の予定とタスクを出します。", 1, 48));
    addRow("自転車で行く距離", `直線で ${settings.bikeMaxKm}km まで。超えたら車`, () =>
      changeNumber("bikeMaxKm", "自転車で行く距離（km）", "直線距離です。超えたら車で計算します。", 0, 100));
    addRow("車の時間の割り増し", `${settings.carFactor}倍`, () =>
      changeNumber("carFactor", "車の時間の割り増し（倍）", "経路検索は渋滞を見ません。早く着きすぎるなら減らします。", 1, 5));
    addRow("移動中に現在地を見る", onOff(settings.track), changeTrack);
    addRow("雨の知らせ", onOff(settings.rainOn), () => editSettings((s) => (s.rainOn = !s.rainOn)));
    addRow("雨を知らせる降水確率", `${settings.rainPercent}% から`, () =>
      changeNumber("rainPercent", "雨を知らせる降水確率（%）", "確率が低くても、1時間に 0.5mm 以上の予報なら知らせます。", 10, 100));
    addRow("おやすみモード", onOff(settings.nightOn), () => editSettings((s) => (s.nightOn = !s.nightOn)));
    addRow("いつもの起きる時刻", `${settings.wake}　早い予定があれば、その日は早めます`, changeWake);
    addRow("起きてから準備を始めるまで", `${settings.wakeLead}分`, () => changeNumber("wakeLead", "起きてから準備を始めるまで（分）", null, 0, 240));
    addRow("睡眠時間", `${settings.sleepHours}時間`, () => changeNumber("sleepHours", "睡眠時間（時間）", null, 3, 12));
    addRow("起きる時刻の通知", `${onOff(settings.wakeNotice)}　消音中は鳴りません`, () => editSettings((s) => (s.wakeNotice = !s.wakeNotice)));
    addRow("寝る前にすること", settings.nightChecks.join("、") || "なし", changeChecks);
    addRow("ウィジェットの見本", null, () => buildWidget(ctx, "medium").presentMedium());
    addRow("使い方", "写真の読み取り、朝のアラームの作り方", () => Safari.openInApp(`${REPO}#readme`, false));
    addRow("データの出典", "Transitous・© OpenStreetMap contributors・国土地理院・Open-Meteo.com", () => Safari.openInApp("https://transitous.org/sources/", false));
    addRow("更新を確認", `いまの版 ${VERSION}`, update);
    table.reload();
  }

  await redraw();
  await table.present(false);
}

// ---------- 入口 ----------

async function main() {
  if (config.runsInWidget) {
    let widget;
    try {
      await handleWidgetAction(args.widgetAction);
      const ctx = await load();
      widget = buildWidget(ctx, config.widgetFamily, new Date(), (args.widgetParameter || "").trim());
      await syncNotices(ctx);
    } catch (e) {
      console.error(e);
      if (!widget) {
        widget = new ListWidget();
        widget.addText(`エラー: ${e.message || e}`).font = Font.systemFont(11);
      }
    }
    Script.setWidget(widget);
    return Script.complete();
  }

  // ショートカットと共有シートから
  const given = args.shortcutParameter ?? args.plainTexts?.[0];
  if (given === WAKE_WORD) {
    Script.setShortcutOutput(hhmm((await load()).night.wakeAt));
  } else if (typeof given === "string" && given.trim()) {
    await importText(given);
    await syncNotices(await load());
  } else if (config.runsInApp) {
    return openApp();
  } else {
    await syncNotices(await load());
  }
  Script.complete();
}

await main();
