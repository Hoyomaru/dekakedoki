// node test.mjs          … 通信なしのテスト
// node test.mjs --live   … 公共の場所で本物の API も呼ぶ
process.env.TZ = "Asia/Tokyo";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const source = readFileSync(new URL("./dekakedoki.js", import.meta.url), "utf8");
assert.match(source, /\nawait main\(\);\s*$/);
const body = source.replace(/\nawait main\(\);\s*$/, "\nreturn { main, parseLocation, searchPlace, pickItinerary, loadPlans, stateOf, buildWidget, syncNotices, settings, etaOf, travelLine, update, isNewer };");
const AsyncFunction = (async () => {}).constructor;

const MIN = 60000;
const HOME = { name: "家", lat: 35.7031, lon: 139.5798 }; // 架空の家。公共の駅の座標

// Scriptable の代わり。files と pending は起動をまたいで残る
function phone({ now, events = [], fetcher, files = {}, pending = new Map(), config = {}, widgetAction = null, answers = [], inCloud = true }) {
  const log = { requests: [], widget: null, errors: [], completed: false, alerts: [], writer: null };
  const FakeDate = new Proxy(Date, {
    construct: (_, a) => (a.length ? new Date(...a) : new Date(now)),
    get: (t, k) => (k === "now" ? () => now.getTime() : t[k]),
  });
  class Color { constructor(hex) { this.hex = hex; } }
  for (const n of ["white", "gray"]) Color[n] = () => new Color(n);
  Color.dynamic = (a) => a;
  const Font = new Proxy({}, { get: (_, n) => (s) => ({ n, s }) });
  class ListWidget {
    constructor() { this.items = []; }
    addText(text) { const t = { text }; this.items.push(t); return t; }
    addDate(date) { const d = { date, applyTimerStyle() { this.timer = true; } }; this.items.push(d); return d; }
    addButton(title, o) { assert.ok(o.id); this.items.push({ button: title, id: o.id }); }
    addSpacer() {}
    setPadding() {}
  }
  class Notification {
    setTriggerDate(d) { assert.ok(!Number.isNaN(d.getTime())); this.date = d; }
    async schedule() { pending.set(this.identifier, this); }
    static async allPending() { return [...pending.values()]; }
    static async removePending(ids) { ids.forEach((i) => pending.delete(i)); }
  }
  class Request {
    constructor(url) { this.url = url; }
    async load(kind) {
      log.requests.push(this.url);
      assert.match(this.headers["User-Agent"], /^dekakedoki\/[\d.]+ \(\+https:\/\//);
      const got = await fetcher(new URL(this.url), this.headers);
      this.response = { statusCode: got.status ?? 200 };
      return got[kind];
    }
    loadJSON() { return this.load("json"); }
    loadString() { return this.load("text"); }
  }
  class Alert {
    addAction() {}
    addCancelAction() {}
    async presentAlert() { log.alerts.push(this.title); return 0; }
    async presentSheet() { log.alerts.push(this.title); return answers.shift() ?? -1; }
  }
  const manager = (name) => ({
    documentsDirectory: () => "", joinPath: (a, b) => `${a}/${b}`, fileExists: (p) => p in files,
    readString: (p) => files[p], writeString: (p, s) => { files[p] = s; log.writer = name; },
    isFileStoredIniCloud: () => inCloud,
  });
  const globals = {
    Date: FakeDate, Color, Font, ListWidget, Notification, Request, Alert,
    FileManager: { local: () => manager("local"), iCloud: () => manager("iCloud") },
    module: { filename: "/me.js" },
    CalendarEvent: { between: async (a, b) => events.filter((e) => e.endDate > a && e.startDate < b) },
    URLScheme: { forRunningScript: () => "scriptable:///run/x" },
    Script: { setWidget: (w) => { log.widget = w; }, complete: () => { log.completed = true; } },
    config: { runsInApp: false, runsInWidget: true, widgetFamily: "small", ...config },
    args: { widgetAction },
    console: { error: (e) => log.errors.push(String(e)), log() {} },
  };
  const boot = () => new AsyncFunction(...Object.keys(globals), body)(...Object.values(globals));
  return { boot, log, files, pending };
}

const at = (s) => new Date(`2027-01-18T${s}:00+09:00`);
const event = (id, start, end, location, more = {}) =>
  ({ identifier: id, title: id, startDate: at(start), endDate: at(end), location, isAllDay: false, attendees: null, ...more });
const saved = (more = {}) => ({ "/dekakedoki-settings.json": JSON.stringify({ home: HOME, ...more }) });
const NEAR = "35.7100,139.6000"; // 家から約2km
const FAR = "35.6580,139.7016"; //  家から約12km

// 自転車20分・車15分・徒歩50分。電車は渡されたもの
const fake = (itineraries = []) => async (url) => {
  const mode = url.searchParams.get("directModes");
  if (mode) return { json: { direct: [{ duration: { BIKE: 1200, CAR: 900, WALK: 3000 }[mode] }], itineraries: [] } };
  return { json: { direct: [], itineraries } };
};

const tests = {
  "場所の文字を分ける"() {
    return phone({ now: at("08:00"), fetcher: fake() }).boot().then(({ parseLocation: p }) => {
      const same = (raw, want) => assert.deepEqual(p(raw), want, raw);
      same("東京国立博物館\n〒110-8712 東京都台東区上野公園13-9", { name: "東京国立博物館", address: "東京都台東区上野公園13-9" });
      same("東京国立博物館, 日本、〒110-8712 東京都台東区上野公園１３−９", { name: "東京国立博物館", address: "東京都台東区上野公園13-9" });
      same("東京都渋谷区道玄坂2-1 ○○ビル5F", { name: null, address: "東京都渋谷区道玄坂2-1" });
      same("東京都 台東区 上野公園 13-9", { name: null, address: "東京都台東区上野公園13-9" });
      same("北海道札幌市中央区北1条西2丁目", { name: null, address: "北海道札幌市中央区北1条西2丁目" });
      same("神奈川県横浜市中区本牧三之谷58-1", { name: null, address: "神奈川県横浜市中区本牧三之谷58-1" });
      same("上野駅", { name: "上野駅", address: null });
      for (const raw of ["", null, "https://zoom.us/j/1", "Zoom", "オンライン"]) assert.equal(p(raw), null);
    });
  },

  async "自転車で逆算し、通知を2つ入れる"() {
    const ph = phone({ now: at("12:00"), files: saved(), fetcher: fake(), events: [event("歯医者", "14:00", "15:00", NEAR)] });
    const app = await ph.boot();
    const [p] = await app.loadPlans();
    // 14:00 − 早め5 − 停める3 − 20分 = 13:32、準備20分で 13:12
    assert.equal(p.mode, "BIKE");
    assert.deepEqual([p.leaveAt, p.prepAt], [at("13:32"), at("13:12")]);
    await app.main();
    assert.deepEqual([...ph.pending.values()].map((n) => n.date), [at("13:12"), at("13:32")]);
    const timer = ph.log.widget.items.find((i) => i.timer);
    assert.deepEqual(timer.date, at("13:12"));
    assert.deepEqual(ph.log.widget.refreshAfterDate, at("12:30"));
    assert.ok(ph.log.completed);
  },

  async "遠ければ車になり、割り増しが掛かる"() {
    const app = await phone({ now: at("12:00"), files: saved(), fetcher: fake(), events: [event("買い物", "14:00", "15:00", FAR)] }).boot();
    const [p] = await app.loadPlans();
    assert.equal(p.mode, "CAR");
    assert.equal(p.minutes, 30);
    assert.deepEqual(p.leaveAt, at("13:20"));
  },

  async "同じ経路は2回聞かない"() {
    const ph = phone({ now: at("12:00"), files: saved(), fetcher: fake(), events: [event("a", "14:00", "15:00", NEAR)] });
    await (await ph.boot()).loadPlans();
    await (await ph.boot()).loadPlans();
    assert.equal(ph.log.requests.length, 1);
  },

  async "続きの予定は前の場所から向かい、準備は前の終わりより前にしない"() {
    const events = [event("a", "13:00", "14:00", FAR), event("b", "14:45", "16:00", NEAR)];
    const app = await phone({ now: at("09:00"), files: saved({ modes: { [NEAR]: "BIKE" } }), fetcher: fake(), events }).boot();
    const b = (await app.loadPlans()).find((p) => p.title === "b");
    assert.equal(b.from.name, FAR);
    assert.deepEqual([b.leaveAt, b.prepAt], [at("14:17"), at("14:00")]);
    assert.equal(b.warning, null);
  },

  async "前の予定とぶつかったら知らせる"() {
    const events = [event("a", "13:00", "14:00", FAR), event("b", "14:10", "16:00", NEAR)];
    const app = await phone({ now: at("09:00"), files: saved(), fetcher: fake(), events }).boot();
    const b = (await app.loadPlans()).find((p) => p.title === "b");
    assert.match(b.warning, /前の予定/);
    assert.ok(b.prepAt <= b.leaveAt);
  },

  async "電車は間に合う中で一番遅い便を選び、特急は避ける"() {
    const it = (s, e, name, mode = "REGIONAL_RAIL") => ({ startTime: at(s).toISOString(), endTime: at(e).toISOString(), transfers: 0,
      legs: [{ mode: "WALK" }, { mode, routeShortName: name, from: { name: "吉祥寺 Kichijoji" }, to: { name: "渋谷 Shibuya" } }] });
    const list = [it("13:00", "13:40", "IN"), it("13:15", "13:50", "JC"), it("13:20", "13:52", "はるか6号"), it("13:22", "13:53", "N’EX"), it("13:30", "13:58", "IN")];
    const app = await phone({ now: at("12:00"), files: saved({ modes: { [FAR]: "TRANSIT" } }), fetcher: fake(list), events: [event("a", "14:00", "15:00", FAR)] }).boot();
    const [p] = await app.loadPlans();
    assert.deepEqual(p.leaveAt, at("13:15"));
    assert.equal(p.via, "吉祥寺→渋谷");
    assert.equal(app.pickItinerary([it("13:20", "13:52", "エアポート27号")], at("13:55"), true).legs[1].routeShortName, "エアポート27号");
    assert.equal(app.pickItinerary([it("13:20", "13:52", "はるか6号")], at("13:55"), true).legs[1].routeShortName, "はるか6号");
  },

  async "経路が取れなくても概算で出し、すぐには聞き直さない"() {
    for (const fetcher of [async () => { throw new Error("offline"); }, async () => ({ status: 500, json: {} }), async () => ({ json: { direct: [], itineraries: [] } })]) {
      const ph = phone({ now: at("12:00"), files: saved(), fetcher, events: [event("a", "14:00", "15:00", NEAR)] });
      const [p] = await (await ph.boot()).loadPlans();
      assert.ok(p.rough && p.minutes > 5 && p.minutes < 30, String(p.minutes));
      await (await ph.boot()).loadPlans();
      assert.equal(ph.log.requests.length, 1);
    }
  },

  async "状態が 余裕→準備→出る時間 と変わる"() {
    const app = await phone({ now: at("12:00"), files: saved(), fetcher: fake(), events: [event("a", "14:00", "15:00", NEAR)] }).boot();
    const [p] = await app.loadPlans();
    const kind = (t) => app.stateOf(p, at(t)).kind;
    assert.deepEqual(["12:00", "13:12", "13:32"].map(kind), ["calm", "prep", "late"]);
    const button = (t, family) => app.buildWidget([p], family, at(t)).items.some((i) => i.button);
    assert.deepEqual([button("12:00", "small"), button("13:20", "small"), button("13:40", "medium"), button("13:20", "accessoryRectangular")], [false, true, true, false]);
  },

  async "「出発した」で通知が消え、間に合うかを出す"() {
    for (const [pressed, kind] of [["13:30", "moving"], ["13:50", "late"]]) {
      const events = [event("a", "14:00", "15:00", NEAR)];
      const files = saved();
      const pending = new Map();
      await (await phone({ now: at("13:00"), files, pending, fetcher: fake(), events }).boot()).main();
      assert.equal(pending.size, 2);
      const key = `a|${at("14:00").toISOString()}`;
      const ph = phone({ now: at(pressed), files, pending, fetcher: fake(), events, widgetAction: { id: `depart:${key}` } });
      const app = await ph.boot();
      await app.main();
      assert.equal(pending.size, 0);
      const [p] = await app.loadPlans();
      assert.equal(app.stateOf(p, at(pressed)).kind, kind);
      if (kind === "late") assert.equal(app.stateOf(p, at(pressed)).label, "13分おくれそう");
    }
  },

  async "予定が動いたら古い通知を消し、よその通知は残す"() {
    const files = saved();
    const pending = new Map([["other-script", { identifier: "other-script" }]]);
    await (await phone({ now: at("09:00"), files, pending, fetcher: fake(), events: [event("a", "14:00", "15:00", NEAR)] }).boot()).main();
    await (await phone({ now: at("09:10"), files, pending, fetcher: fake(), events: [event("a", "16:00", "17:00", NEAR)] }).boot()).main();
    assert.equal(pending.size, 3);
    assert.ok(pending.has("other-script"));
    assert.deepEqual([...pending.values()].filter((n) => n.date).map((n) => n.date), [at("15:12"), at("15:32")]);
  },

  async "終日・辞退は外し、場所なしは開始まで数える"() {
    const events = [
      event("終日", "00:00", "23:59", NEAR, { isAllDay: true }),
      event("辞退", "13:00", "14:00", NEAR, { attendees: [{ isCurrentUser: true, status: "declined" }] }),
      event("電話", "15:00", "16:00", null),
    ];
    const app = await phone({ now: at("12:00"), files: saved(), fetcher: fake(), events }).boot();
    const plans = await app.loadPlans();
    assert.deepEqual(plans.map((p) => p.title), ["電話"]);
    assert.deepEqual(app.stateOf(plans[0], at("12:00")).to, at("15:00"));
  },

  async "更新は、新しくて最後まで届いた版だけで上書きする"() {
    const next = source.replace(/VERSION = "[\d.]+"/, 'VERSION = "99.0.0"');
    const attempt = async (reply, more = {}) => {
      const ph = phone({ now: at("12:00"), files: { "/me.js": "old" }, fetcher: async () => reply, answers: [0], ...more });
      const error = await (await ph.boot()).update().then(() => null, (e) => e);
      return { code: ph.files["/me.js"], error, writer: ph.log.writer, alerts: ph.log.alerts };
    };
    const done = await attempt({ text: next });
    assert.deepEqual([done.code, done.writer], [next, "iCloud"]);
    assert.equal((await attempt({ text: next }, { inCloud: false })).writer, "local");
    assert.equal((await attempt({ text: next }, { answers: [-1] })).code, "old");
    const same = await attempt({ text: source });
    assert.deepEqual([same.code, same.alerts], ["old", ["最新の版です"]]);
    for (const bad of [{ text: next.slice(0, -200) }, { status: 404, text: next }, { text: "<html>" }, { text: null }]) {
      const r = await attempt(bad);
      assert.ok(r.error && r.code === "old");
    }
    const { isNewer } = await phone({ now: at("12:00"), fetcher: fake() }).boot();
    assert.deepEqual([isNewer("0.10.0", "0.9.9"), isNewer("0.2.0", "0.2.0"), isNewer("0.1.9", "0.2.0")], [true, false, false]);
  },

  async "家が未設定、予定なし、カレンダーの失敗でも落ちない"() {
    const noHome = phone({ now: at("12:00"), fetcher: fake(), events: [event("a", "14:00", "15:00", NEAR)] });
    await (await noHome.boot()).main();
    assert.ok(noHome.log.widget.items.some((i) => /家の場所/.test(i.text)));
    for (const family of ["small", "medium", "accessoryRectangular", "accessoryInline", "accessoryCircular"]) {
      for (const events of [[], [event("a", "14:00", "15:00", NEAR)]]) {
        const ph = phone({ now: at("12:00"), files: saved(), fetcher: fake(), events, config: { widgetFamily: family } });
        await (await ph.boot()).main();
        assert.ok(ph.log.widget.items.length && !ph.log.errors.length, `${family} ${ph.log.errors}`);
      }
    }
    const broken = phone({ now: at("12:00"), files: saved(), fetcher: fake(), events: { filter() { throw new Error("許可なし"); } } });
    await (await broken.boot()).main();
    assert.match(broken.log.widget.items[0].text, /許可なし/);
  },
};

const live = {
  async "本物の API：住所・施設名・自転車・車・電車"() {
    const fetcher = async (url, headers) => {
      const res = await fetch(url, { headers });
      return { status: res.status, json: await res.json() };
    };
    const events = [
      event("博物館（住所つき）", "11:00", "12:00", "東京国立博物館\n〒110-8712 東京都台東区上野公園13-9"),
      event("上野駅（名前だけ）", "17:00", "18:00", "上野駅"),
    ];
    const run = async (mode) => {
      const app = await phone({ now: at("07:00"), files: saved({ modes: Object.fromEntries(events.map((e) => [e.location, mode])) }), fetcher, events }).boot();
      for (const p of await app.loadPlans()) {
        console.log(`    ${p.title} ${p.place.lat.toFixed(4)},${p.place.lon.toFixed(4)} ${app.travelLine(p)} 出発 ${p.leaveAt.toTimeString().slice(0, 5)} ${p.via || ""}`);
        assert.ok(!p.rough && !p.warning);
        assert.ok(Math.abs(p.place.lat - 35.715) < 0.01 && Math.abs(p.place.lon - 139.777) < 0.01);
      }
    };
    for (const mode of ["BIKE", "CAR", "TRANSIT"]) await run(mode);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(process.argv.includes("--live") ? { ...tests, ...live } : tests)) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${e.stack}`);
  }
}
console.log(failed ? `${failed} 件失敗` : "すべて通過");
process.exitCode = failed ? 1 : 0;
