// でかけどき — カレンダーの予定から逆算して、準備開始と出発までの残り時間を出す（Scriptable 用）
// 経路と施設名: Transitous (https://transitous.org/sources/) / © OpenStreetMap contributors
// 住所: 国土地理院 住所検索

const VERSION = "0.2.0";
const REPO = "https://github.com/Hoyomaru/dekakedoki"; // Transitous の利用条件で、連絡先として名乗る
const UPDATE_URL = "https://raw.githubusercontent.com/Hoyomaru/dekakedoki/main/dekakedoki.js";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LOOKAHEAD = 48 * HOUR;
const CHAIN_GAP = 3 * HOUR; // 前の予定の終わりからこの時間以内なら、前の場所から直接向かうとみなす
const NOTIFY_PREFIX = "dekakedoki:";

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
  places: {}, //        カレンダーの場所の文字 -> 直した位置
  modes: {}, //         カレンダーの場所の文字 -> いつもの移動手段
  events: {}, //        予定のキー -> { mode, origin, departedAt }
};

// ---------- 保存 ----------
// settings は本人の操作でだけ書く。cache は消えても作り直せるもの。

const fm = FileManager.local();
const filePath = (name) => fm.joinPath(fm.documentsDirectory(), `dekakedoki-${name}.json`);

function readJSON(name, fallback) {
  try {
    if (fm.fileExists(filePath(name))) return JSON.parse(fm.readString(filePath(name)));
  } catch (e) {
    console.error(`${name} を読めない: ${e}`);
  }
  return fallback;
}

const settings = { ...DEFAULTS, ...readJSON("settings", {}) };
const cache = readJSON("cache", {});
let cacheDirty = false;

function saveSettings() {
  const old = Date.now() - 2 * DAY;
  for (const key of Object.keys(settings.events)) {
    if (new Date(key.split("|").pop()).getTime() < old) delete settings.events[key];
  }
  fm.writeString(filePath("settings"), JSON.stringify(settings));
}

function saveCache() {
  if (!cacheDirty) return;
  for (const [key, hit] of Object.entries(cache)) if (hit.until < Date.now()) delete cache[key];
  fm.writeString(filePath("cache"), JSON.stringify(cache));
  cacheDirty = false;
}

// 通信の失敗は短く、「見つからない」は長めに覚えて、同じ問い合わせを繰り返さない
async function cached(key, ttl, load) {
  const hit = cache[key];
  if (hit && hit.until > Date.now()) return hit.value;
  let value = null;
  let keep;
  try {
    value = await load();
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

// 経路が取れないときの概算（直線距離の 1.3 倍を走るとみなす）
function roughMinutes(from, to, mode) {
  const speed = { BIKE: 14, CAR: 20, WALK: 4.5, TRANSIT: 18 }[mode];
  return Math.ceil(((km(from, to) * 1.3) / speed) * 60 + (mode === "TRANSIT" ? 15 : 0));
}

const directMinutes = (from, to, mode) =>
  cached(`dir:${mode}:${coord(from)}:${coord(to)}`, 30 * DAY, async () => {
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

// ---------- 逆算 ----------

const eventKey = (ev) => `${ev.identifier}|${ev.startDate.toISOString()}`;

function modeFor(key, raw, from, to) {
  const chosen = settings.events[key]?.mode || settings.modes[raw];
  if (chosen) return chosen;
  return km(from, to) <= settings.bikeMaxKm ? "BIKE" : "CAR";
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
    departedAt: own.departedAt ? new Date(own.departedAt) : null,
  };
  if ((own.mode || settings.modes[raw]) === "NONE" || !parseLocation(raw)) return plan;

  plan.place = await resolvePlace(raw);
  if (!plan.place) return { ...plan, warning: "場所が見つからない" };

  const chained = previous?.place && plan.start - previous.end >= 0 && plan.start - previous.end <= CHAIN_GAP;
  const from = own.origin || (chained ? previous.place : settings.home);
  if (!from) return { ...plan, warning: "家の場所が未設定" };

  plan.from = from;
  plan.mode = modeFor(key, raw, from, plan.place);
  plan.park = settings.park[plan.mode] || 0;
  const target = new Date(plan.start - (settings.early + plan.park) * MIN);

  const route = plan.mode === "TRANSIT" ? await transitRoute(from, plan.place, target) : null;
  if (route) {
    plan.leaveAt = new Date(route.leave);
    plan.arriveAt = new Date(route.arrive);
    plan.minutes = Math.round((plan.arriveAt - plan.leaveAt) / MIN);
    plan.via = route.via;
  } else {
    const direct = plan.mode === "TRANSIT" ? null : await directMinutes(from, plan.place, plan.mode);
    plan.rough = direct === null;
    plan.minutes = plan.rough
      ? roughMinutes(from, plan.place, plan.mode)
      : Math.ceil(direct * (plan.mode === "CAR" ? settings.carFactor : 1));
    plan.leaveAt = new Date(target - plan.minutes * MIN);
  }

  plan.prepAt = new Date(plan.leaveAt - settings.prep * MIN);
  if (chained && !own.origin) {
    if (plan.leaveAt < previous.end) plan.warning = "前の予定が終わる前に出る計算";
    plan.prepAt = new Date(Math.min(plan.leaveAt, Math.max(plan.prepAt, previous.end)));
  }
  return plan;
}

async function loadPlans(now = new Date()) {
  const events = await CalendarEvent.between(new Date(now - 6 * HOUR), new Date(now.getTime() + LOOKAHEAD));
  const usable = events
    .filter((ev) => !ev.isAllDay)
    .filter((ev) => !(ev.attendees || []).some((a) => a.isCurrentUser && a.status === "declined"))
    .sort((a, b) => a.startDate - b.startDate);

  const plans = [];
  let previous = null;
  for (const ev of usable) {
    const plan = await makePlan(ev, previous);
    plans.push(plan);
    if (plan.place) previous = plan;
  }
  saveCache();
  return plans
    .filter((p) => now < Math.max(p.start, p.departedAt ? etaOf(p) : 0))
    .sort((a, b) => (a.prepAt || a.start) - (b.prepAt || b.start));
}

function etaOf(plan) {
  if (plan.arriveAt && plan.departedAt <= plan.leaveAt.getTime() + 2 * MIN) return plan.arriveAt;
  return new Date(plan.departedAt.getTime() + (plan.minutes + plan.park) * MIN);
}

// いま何をする時間か。to までを数え、next で次の状態に変わる
function stateOf(plan, now = new Date()) {
  if (plan.mode === "NONE") return { kind: "calm", label: "開始まで", to: plan.start, next: plan.start };
  if (plan.departedAt) {
    const eta = etaOf(plan);
    const late = Math.ceil((eta - plan.start) / MIN);
    if (late > 0) return { kind: "late", label: `${late}分おくれそう`, to: eta, next: eta, eta };
    return { kind: "moving", label: "移動中・開始まで", to: plan.start, next: plan.start, eta };
  }
  if (now < plan.prepAt) return { kind: "calm", label: "準備開始まで", to: plan.prepAt, next: plan.prepAt };
  if (now < plan.leaveAt) return { kind: "prep", label: "出発まで", to: plan.leaveAt, next: plan.leaveAt };
  return { kind: "late", label: "もう出る時間・開始まで", to: plan.start, next: plan.start };
}

// ---------- 表示の文字 ----------

const hhmm = (d) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;

function remaining(to, now = new Date()) {
  const total = Math.max(0, Math.ceil((to - now) / MIN));
  const h = Math.floor(total / 60);
  return h ? `${h}時間${total % 60}分` : `${total}分`;
}

function dayLabel(date, now = new Date()) {
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((midnight(date) - midnight(now)) / DAY);
  return ["今日", "明日", "あさって"][days] || `${date.getMonth() + 1}/${date.getDate()}`;
}

const timesLine = (p) =>
  p.mode === "NONE" ? `開始 ${hhmm(p.start)}` : `準備 ${hhmm(p.prepAt)}  出発 ${hhmm(p.leaveAt)}  開始 ${hhmm(p.start)}`;
const travelLine = (p) =>
  p.warning || (p.mode === "NONE" ? "" : `${MODES[p.mode]} ${p.minutes}分${p.rough ? "（概算）" : ""}`);

// ---------- 通知 ----------

function wantedNotices(plans, now) {
  const wanted = [];
  const add = (plan, kind, date, title, body) => {
    if (date > now) wanted.push({ id: `${NOTIFY_PREFIX}${kind}:${plan.key}`, date, title, body });
  };
  for (const p of plans) {
    if (p.departedAt) continue;
    if (p.mode === "NONE") {
      add(p, "start", new Date(p.start - 5 * MIN), "あと5分で始まります", p.title);
      continue;
    }
    if (p.prepAt < p.leaveAt) add(p, "prep", p.prepAt, "準備を始める時間です", `${p.title}　出発は ${hhmm(p.leaveAt)}`);
    add(p, "leave", p.leaveAt, "出発する時間です", `${p.title}　${travelLine(p)}　開始 ${hhmm(p.start)}`);
  }
  return wanted;
}

// 先に入れてから古いものを消す。途中で止まっても通知が全部なくなることはない
async function syncNotices(plans, now = new Date()) {
  const wanted = wantedNotices(plans, now);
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

// ---------- ウィジェット ----------

const PALETTE = {
  calm: { bg: Color.dynamic(new Color("#ffffff"), new Color("#1c1c1e")), fg: Color.dynamic(new Color("#1c1c1e"), new Color("#f2f2f7")) },
  prep: { bg: new Color("#1f7a4d"), fg: Color.white() },
  moving: { bg: new Color("#1f5fa8"), fg: Color.white() },
  late: { bg: new Color("#f0a92b"), fg: new Color("#2b1d00") },
};

function put(parent, text, font, color, opacity = 1) {
  const t = parent.addText(text);
  t.font = font;
  if (color) t.textColor = color;
  t.textOpacity = opacity;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.7;
  return t;
}

function putTimer(parent, date, font, color) {
  const d = parent.addDate(date);
  d.applyTimerStyle();
  d.font = font;
  if (color) d.textColor = color;
  d.lineLimit = 1;
  d.minimumScaleFactor = 0.5;
}

function buildWidget(plans, family, now = new Date()) {
  const w = new ListWidget();
  w.url = URLScheme.forRunningScript();
  const plan = plans[0];
  const lock = (family || "").startsWith("accessory");

  if (!plan) {
    w.refreshAfterDate = new Date(now.getTime() + 30 * MIN);
    if (!lock) w.backgroundColor = PALETTE.calm.bg;
    put(w, "予定はありません", Font.systemFont(lock ? 12 : 14), lock ? null : PALETTE.calm.fg, 0.7);
    return w;
  }

  const state = stateOf(plan, now);
  const refresh = Math.min(state.next.getTime(), now.getTime() + 30 * MIN);
  w.refreshAfterDate = new Date(Math.max(refresh, now.getTime() + MIN));

  if (family === "accessoryInline") {
    const [word, time] = plan.mode === "NONE" || plan.departedAt ? ["開始", plan.start] : ["出発", plan.leaveAt];
    w.addText(`${word} ${hhmm(time)} ${plan.title}`);
    return w;
  }
  if (lock) {
    put(w, state.label, Font.systemFont(12));
    putTimer(w, state.to, Font.boldSystemFont(family === "accessoryCircular" ? 14 : 22));
    if (family === "accessoryRectangular") put(w, plan.title, Font.systemFont(12));
    return w;
  }

  const { bg, fg } = PALETTE[state.kind];
  w.backgroundColor = bg;
  w.setPadding(14, 14, 12, 14);
  put(w, plan.title, Font.semiboldSystemFont(13), fg);
  w.addSpacer(4);
  put(w, state.label, Font.systemFont(12), fg, 0.8);
  putTimer(w, state.to, Font.boldRoundedSystemFont(family === "small" ? 32 : 40), fg);
  w.addSpacer();

  if (family === "small") {
    const when = plan.mode === "NONE" ? `${dayLabel(plan.start, now)} ${hhmm(plan.start)}` : `出発 ${hhmm(plan.leaveAt)}  開始 ${hhmm(plan.start)}`;
    put(w, when, Font.systemFont(11), fg, 0.9);
  } else {
    put(w, `${dayLabel(plan.start, now)}  ${timesLine(plan)}`, Font.systemFont(12), fg, 0.9);
  }

  const canDepart = plan.mode !== "NONE" && !plan.departedAt && state.kind !== "calm";
  if (canDepart) {
    w.addSpacer(4);
    w.addButton("出発した", { id: `depart:${plan.key}` });
  } else {
    const line = travelLine(plan);
    if (line) put(w, line, Font.systemFont(11), fg, 0.8);
    if (family !== "small" && plans[1]) {
      const n = plans[1];
      put(w, `次  ${dayLabel(n.start, now)} ${hhmm(n.start)}  ${n.title}`, Font.systemFont(11), fg, 0.7);
    }
  }
  return w;
}

// ---------- アプリの画面 ----------

async function choose(title, message, options) {
  const a = new Alert();
  a.title = title;
  if (message) a.message = message;
  for (const o of options) a.addAction(o);
  a.addCancelAction("やめる");
  return a.presentSheet();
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

async function here() {
  Location.setAccuracyToTenMeters();
  const p = await Location.current();
  return { name: "いまいた場所", lat: p.latitude, lon: p.longitude };
}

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

const openMap = (p) => Safari.open(`https://maps.apple.com/?ll=${coord(p)}&q=${encodeURIComponent(p.name)}`);

function editEvent(key, change) {
  settings.events[key] = { ...settings.events[key], ...change };
  saveSettings();
}

async function eventMenu(plan) {
  const items = [];
  if (plan.mode !== "NONE") {
    if (plan.departedAt) items.push(["「出発した」を取り消す", () => editEvent(plan.key, { departedAt: null })]);
    else items.push(["出発した", () => editEvent(plan.key, { departedAt: new Date().toISOString() })]);
  }
  if (parseLocation(plan.raw)) {
    items.push(["移動手段を変える", () => changeMode(plan)]);
    items.push(["いまいる場所から計算し直す", async () => editEvent(plan.key, { origin: await here() })]);
    if (plan.place) items.push(["場所を地図で確かめる", () => openMap(plan.place)]);
    items.push(["場所を直す", async () => {
      const place = await pickPlace("この予定の場所", plan.raw.split("\n")[0]);
      if (!place) return;
      settings.places[plan.raw] = place;
      saveSettings();
    }]);
  }
  if (!items.length) return tell(plan.title, "場所のない予定です。カレンダーで場所を入れると、移動時間から逆算します。");
  const detail = [timesLine(plan), travelLine(plan), plan.via, plan.from && `${plan.from.name} → ${plan.place.name}`];
  const i = await choose(plan.title, detail.filter(Boolean).join("\n"), items.map(([label]) => label));
  if (i >= 0) await items[i][1]();
}

async function changeMode(plan) {
  const keys = Object.keys(MODES);
  const i = await choose("移動手段", plan.title, Object.values(MODES));
  if (i < 0) return;
  const scope = await choose(MODES[keys[i]], null, ["この予定だけ", "この場所はいつも"]);
  if (scope === 0) editEvent(plan.key, { mode: keys[i] });
  if (scope === 1) {
    settings.modes[plan.raw] = keys[i];
    editEvent(plan.key, { mode: null });
  }
}

async function changeNumber(name, title, message, min, max) {
  const text = await ask(title, message, settings[name]);
  if (text === null) return;
  const value = Number(text.normalize("NFKC"));
  if (text === "" || !(value >= min && value <= max)) return tell("変えていません", `${min}〜${max} の数字を入れてください。`);
  settings[name] = value;
  saveSettings();
}

async function setHome() {
  const place = await pickPlace("家の場所");
  if (!place) return;
  settings.home = { ...place, name: "家" };
  saveSettings();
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

async function openApp() {
  if (!settings.home) {
    await tell("はじめに", "家の場所を決めます。経路を調べるとき、この位置を Transitous へ送ります。");
    await setHome();
  }
  const table = new UITable();
  table.showSeparators = true;

  const addRow = (title, subtitle, action, color) => {
    const row = new UITableRow();
    row.height = subtitle ? 64 : 44;
    row.dismissOnSelect = false;
    const cell = row.addText(title, subtitle || undefined);
    cell.titleFont = Font.mediumSystemFont(16);
    cell.subtitleFont = Font.systemFont(12);
    cell.subtitleColor = Color.gray();
    if (color) row.backgroundColor = color;
    if (action) {
      row.onSelect = async () => {
        try {
          await action();
        } catch (e) {
          await tell("うまくいきませんでした", String(e));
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

  let plans = [];
  async function redraw() {
    plans = await loadPlans();
    await syncNotices(plans);
    table.removeAllRows();
    addHeader("これからの予定（48時間）");
    if (!plans.length) addRow("予定はありません");
    for (const p of plans) {
      const s = stateOf(p);
      addRow(
        `${p.title}　${s.label} ${remaining(s.to)}`,
        `${dayLabel(p.start)}  ${timesLine(p)}\n${[travelLine(p), p.place?.name].filter(Boolean).join("・")}`,
        () => eventMenu(p)
      );
    }
    addHeader("設定");
    addRow("家の場所", settings.home ? "決めてあります" : "未設定", setHome);
    addRow("準備にかかる時間", `${settings.prep}分`, () => changeNumber("prep", "準備にかかる時間（分）", null, 0, 240));
    addRow("何分前に着くか", `${settings.early}分前`, () => changeNumber("early", "開始の何分前に着くか", null, 0, 120));
    addRow("自転車で行く距離", `直線で ${settings.bikeMaxKm}km まで。超えたら車`, () =>
      changeNumber("bikeMaxKm", "自転車で行く距離（km）", "直線距離です。超えたら車で計算します。", 0, 100));
    addRow("車の時間の割り増し", `${settings.carFactor}倍`, () =>
      changeNumber("carFactor", "車の時間の割り増し（倍）", "経路検索は渋滞を見ません。早く着きすぎるなら減らします。", 1, 5));
    addRow("ウィジェットの見本", null, () => buildWidget(plans, "small").presentSmall());
    addRow("データの出典", "Transitous・© OpenStreetMap contributors・国土地理院", () => Safari.openInApp("https://transitous.org/sources/", false));
    addRow("更新を確認", `いまの版 ${VERSION}`, update);
    table.reload();
  }

  await redraw();
  await table.present(false);
}

// ---------- 入口 ----------

async function main() {
  const action = args.widgetAction?.id || "";
  if (action.startsWith("depart:")) {
    const key = action.slice("depart:".length);
    if (!settings.events[key]?.departedAt) editEvent(key, { departedAt: new Date().toISOString() });
  }

  if (config.runsInApp) return openApp();

  let widget;
  try {
    const plans = await loadPlans();
    if (config.runsInWidget) widget = buildWidget(plans, config.widgetFamily);
    await syncNotices(plans);
  } catch (e) {
    console.error(e);
    if (!widget) {
      widget = new ListWidget();
      widget.addText(`エラー: ${e.message || e}`).font = Font.systemFont(11);
    }
  }
  if (config.runsInWidget) Script.setWidget(widget);
  Script.complete();
}

await main();
