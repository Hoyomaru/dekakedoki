// node test.mjs          … 通信なしのテスト
// node test.mjs --live   … 公共の場所で本物の API も呼ぶ
process.env.TZ = "Asia/Tokyo";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const source = readFileSync(new URL("./dekakedoki.js", import.meta.url), "utf8");
assert.match(source, /\nawait main\(\);\s*$/);
const body = source.replace(/\nawait main\(\);\s*$/, "\nreturn { main, parseLocation, pickItinerary, load, stateOf, viewOf, buildWidget, travelLine, taskLine, rainLine, update, isNewer, readSchedule, readTask, importText, startTask, stopTask, finishTask, suggestTask, setCheck, book: () => book, settings: () => settings };");
const AsyncFunction = (async () => {}).constructor;

const MIN = 60000;
let serial = 0;
const HOME = { name: "家", lat: 35.7031, lon: 139.5798 }; // 架空の家。公共の駅の座標

// Scriptable の代わり。files と pending は起動をまたいで残る
function phone({ now, events = [], fetcher, files = {}, pending = new Map(), config = {}, widgetAction = null, answers = [], inCloud = true, input = {}, me = null, onTable = null, typed = null }) {
  const log = { requests: [], widget: null, errors: [], completed: false, alerts: [], writer: null, output: null };
  const FakeDate = new Proxy(Date, {
    construct: (_, a) => (a.length ? new Date(...a) : new Date(now)),
    get: (t, k) => (k === "now" ? () => now.getTime() : t[k]),
  });
  class Color { constructor(hex) { this.hex = hex; } }
  for (const n of ["white", "gray"]) Color[n] = () => new Color(n);
  Color.dynamic = (a) => a;
  const Font = new Proxy({}, { get: (_, n) => (s) => ({ n, s }) });
  class Stack {
    constructor(all) { this.items = this.all = all; }
    push(item) { this.all.push(item); return item; }
    addText(text) { assert.equal(typeof text, "string"); return this.push({ text }); }
    addDate(date) { assert.ok(!Number.isNaN(date.getTime())); return this.push({ date, applyTimerStyle() { this.timer = true; } }); }
    addButton(title, o) { assert.ok(o.id); this.push({ button: title, id: o.id }); }
    addToggle(title, isOn, o) { assert.ok(o.id); this.push({ toggle: title, isOn, id: o.id }); }
    addStack() { return new Stack(this.all); }
    addSpacer() {}
    setPadding() {}
  }
  class ListWidget extends Stack { constructor() { super([]); } async presentMedium() {} }
  class UITable {
    rows = [];
    addRow(r) { this.rows.push(r); }
    removeAllRows() { this.rows = []; }
    reload() {}
    async present() { await onTable(this); }
  }
  class UITableRow {
    addText(title, subtitle) { assert.equal(typeof title, "string"); assert.doesNotMatch(title + subtitle, /undefined.|NaN|null/); this.title = title; this.subtitle = subtitle; return {}; }
  }
  class DatePicker {
    async pickDateAndTime() { return at("20:00"); }
    async pickTime() { return at("06:30"); }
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
    options = [];
    addAction(o) { assert.equal(typeof o, "string"); this.options.push(o); }
    addCancelAction() {}
    addTextField(_, value) { assert.equal(typeof value, "string"); }
    textFieldValue() { return typed ?? answers.shift(); }
    async presentAlert() { log.alerts.push(this.title); log.lastMessage = this.message; return 0; }
    async presentSheet() {
      assert.equal(typeof this.title, "string");
      log.alerts.push(this.title);
      if (!answers.length) log.openChoices ??= this.options.length;
      return answers.shift() ?? -1;
    }
  }
  const manager = (name) => ({
    documentsDirectory: () => "", joinPath: (a, b) => `${a}/${b}`, fileExists: (p) => p in files,
    readString: (p) => files[p], writeString: (p, s) => { files[p] = s; log.writer = name; },
    isFileStoredIniCloud: () => inCloud,
  });
  const globals = {
    Date: FakeDate, Color, Font, ListWidget, Notification, Request, Alert, UITable, UITableRow, DatePicker,
    Pasteboard: { pasteString: () => "1/20 10:00 会議\n1/22 13:00" }, Dictation: { start: async () => "牛乳を買う。明日3時に面談" },
    Safari: { open() {}, openInApp: async () => {} },
    FileManager: { local: () => manager("local"), iCloud: () => manager("iCloud") },
    module: { filename: "/me.js" },
    CalendarEvent: Object.assign(function () { this.identifier = "new"; this.isAllDay = false; this.save = () => events.push(this); },
      { between: async (a, b) => events.filter((e) => e.endDate > a && e.startDate < b), presentCreate: async () => null }),
    Calendar: { defaultForEvents: async () => "既定" },
    UUID: { string: () => `id${++serial}` },
    Timer: { schedule: () => ({ invalidate() {} }) },
    Location: { setAccuracyToHundredMeters() {}, setAccuracyToTenMeters() {}, current: async () => { log.located = (log.located || 0) + 1; if (!me) throw new Error("位置なし"); return { latitude: me[0], longitude: me[1] }; } },
    URLScheme: { forRunningScript: () => "scriptable:///run/x" },
    Script: { setWidget: (w) => { log.widget = w; }, complete: () => { log.completed = true; }, setShortcutOutput: (v) => { log.output = v; } },
    config: { runsInApp: false, runsInWidget: true, widgetFamily: "small", ...config },
    args: { widgetAction, ...input },
    console: { error: (e) => log.errors.push(String(e)), log() {} },
  };
  const boot = () => new AsyncFunction(...Object.keys(globals), body)(...Object.values(globals));
  return { boot, log, files, pending };
}

const at = (s) => new Date(`2027-01-18T${s}:00+09:00`);
const event = (id, start, end, location, more = {}) =>
  ({ identifier: id, title: id, startDate: at(start), endDate: at(end), location, isAllDay: false, attendees: null, ...more });
const saved = (more = {}) => ({ "/dekakedoki-settings.json": JSON.stringify({ home: HOME, ...more }) });
const saveBook = (more) => ({ "/dekakedoki-tasks.json": JSON.stringify(more) });
const two = (n) => String(n).padStart(2, "0");
const stamp = (d) => `${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
const NEAR = "35.7100,139.6000"; // 家から約2km
const FAR = "35.6580,139.7016"; //  家から約12km

// 自転車20分・車15分・徒歩50分。電車は渡されたもの
// sky は { 時刻: [降水確率, mm, 雪] }。時刻はその1時間の終わり
const dry = {};
const weather = (sky) => {
  const from = at("00:00").getTime();
  const pick = (k) => Array.from({ length: 96 }, (_, i) => Object.entries(sky).find(([t]) => at(t).getTime() === from + i * 60 * MIN)?.[1][k] ?? 0);
  return { json: { hourly: { time: Array.from({ length: 96 }, (_, i) => from / 1000 + i * 3600), precipitation_probability: pick(0), precipitation: pick(1), snowfall: pick(2) } } };
};
const isSky = (url) => /open-meteo/.test(url.hostname ?? url);
const fake = (itineraries = [], sky = dry) => async (url) => {
  if (isSky(url)) return weather(sky);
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
    const [p] = (await app.load()).plans;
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
    const [p] = (await app.load()).plans;
    assert.equal(p.mode, "CAR");
    assert.equal(p.minutes, 30);
    assert.deepEqual(p.leaveAt, at("13:20"));
  },

  async "同じ経路は2回聞かない"() {
    const ph = phone({ now: at("12:00"), files: saved(), fetcher: fake(), events: [event("a", "14:00", "15:00", NEAR)] });
    await (await ph.boot()).load();
    await (await ph.boot()).load();
    assert.equal(ph.log.requests.filter((u) => !isSky(u)).length, 1);
    assert.equal(ph.log.requests.filter(isSky).length, 2); // 家と行き先で1回ずつ
  },

  async "続きの予定は前の場所から向かい、準備は前の終わりより前にしない"() {
    const events = [event("a", "13:00", "14:00", FAR), event("b", "14:45", "16:00", NEAR)];
    const app = await phone({ now: at("09:00"), files: saved({ modes: { [NEAR]: "BIKE" } }), fetcher: fake(), events }).boot();
    const b = (await app.load()).plans.find((p) => p.title === "b");
    assert.equal(b.from.name, FAR);
    assert.deepEqual([b.leaveAt, b.prepAt], [at("14:17"), at("14:00")]);
    assert.equal(b.conflict, null);
  },

  async "前の予定とぶつかったら知らせる"() {
    const events = [event("a", "13:00", "14:00", FAR), event("b", "14:10", "16:00", NEAR)];
    const app = await phone({ now: at("09:00"), files: saved(), fetcher: fake(), events }).boot();
    const b = (await app.load()).plans.find((p) => p.title === "b");
    assert.equal(b.conflict, "「a」と重なります");
    assert.ok(b.prepAt <= b.leaveAt);
  },

  async "電車は間に合う中で一番遅い便を選び、特急は避ける"() {
    const it = (s, e, name, mode = "REGIONAL_RAIL") => ({ startTime: at(s).toISOString(), endTime: at(e).toISOString(), transfers: 0,
      legs: [{ mode: "WALK" }, { mode, routeShortName: name, from: { name: "吉祥寺 Kichijoji" }, to: { name: "渋谷 Shibuya" } }] });
    const list = [it("13:00", "13:40", "IN"), it("13:15", "13:50", "JC"), it("13:20", "13:52", "はるか6号"), it("13:22", "13:53", "N’EX"), it("13:30", "13:58", "IN")];
    const app = await phone({ now: at("12:00"), files: saved({ modes: { [FAR]: "TRANSIT" } }), fetcher: fake(list), events: [event("a", "14:00", "15:00", FAR)] }).boot();
    const [p] = (await app.load()).plans;
    assert.deepEqual(p.leaveAt, at("13:15"));
    assert.equal(p.via, "吉祥寺→渋谷");
    assert.equal(app.pickItinerary([it("13:20", "13:52", "エアポート27号")], at("13:55"), true).legs[1].routeShortName, "エアポート27号");
    assert.equal(app.pickItinerary([it("13:20", "13:52", "はるか6号")], at("13:55"), true).legs[1].routeShortName, "はるか6号");
  },

  async "経路が取れなくても概算で出し、すぐには聞き直さない"() {
    for (const fetcher of [async () => { throw new Error("offline"); }, async () => ({ status: 500, json: {} }), async () => ({ json: { direct: [], itineraries: [] } })]) {
      const ph = phone({ now: at("12:00"), files: saved(), fetcher, events: [event("a", "14:00", "15:00", NEAR)] });
      const [p] = (await (await ph.boot()).load()).plans;
      assert.ok(p.rough && p.minutes > 5 && p.minutes < 30, String(p.minutes));
      const before = ph.log.requests.length;
      await (await ph.boot()).load();
      assert.equal(ph.log.requests.length, before);
    }
  },

  async "状態が 余裕→準備→出る時間 と変わる"() {
    const app = await phone({ now: at("12:00"), files: saved(), fetcher: fake(), events: [event("a", "14:00", "15:00", NEAR)] }).boot();
    const ctx = await app.load();
    const [p] = ctx.plans;
    const kind = (t) => app.stateOf(p, at(t)).kind;
    assert.deepEqual(["12:00", "13:12", "13:32"].map(kind), ["calm", "prep", "late"]);
    const button = (t, family) => app.buildWidget(ctx, family, at(t)).all.some((i) => i.button);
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
      const [p] = (await app.load()).plans;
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
    const { plans } = await app.load();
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

  async "文章から予定を読み取る"() {
    // 2027-01-18 は月曜日
    const { readSchedule } = await phone({ now: at("12:00"), fetcher: fake() }).boot();
    const read = (text) => readSchedule(text, at("12:00")).map((i) => [i.start ? stamp(i.start) : `${stamp(i.day).slice(0, 5)} なし`, i.end && stamp(i.end), i.location, i.title]);
    const same = (text, ...want) => assert.deepEqual(read(text), want, text);
    same("明日3時に渋谷駅で打ち合わせしよう", ["01/19 15:00", "01/19 16:00", "渋谷駅", "打ち合わせしよう"]);
    same("1月20日(水) 14:00〜15:30 歯科検診", ["01/20 14:00", "01/20 15:30", null, "歯科検診"]);
    same("新年会のお知らせ\n日時：2027年1月23日（土）18時30分〜21時\n場所：居酒屋まる 新宿店\n会費：4000円", ["01/23 18:30", "01/23 21:00", "居酒屋まる 新宿店", "新年会のお知らせ"]);
    same("来週の金曜 午後2時から4時 面談", ["01/29 14:00", "01/29 16:00", null, "面談"]);
    same("健康診断 2/3 9:15 東京都台東区上野公園13-9", ["02/03 09:15", "02/03 10:15", "東京都台東区上野公園13-9", "健康診断"]);
    same("今日の10時 電話", ["01/18 10:00", "01/18 11:00", null, "電話"]);
    same("10時に電話", ["01/19 10:00", "01/19 11:00", null, "電話"]);
    same("1月21日に飲み会", ["01/21 なし", null, null, "飲み会"]);
    same("候補\n1/20 10:00\n1/22 13:00", ["01/20 10:00", "01/20 11:00", null, "候補"], ["01/22 13:00", "01/22 14:00", null, "候補"]);
    same("12月24日 19:00 ディナー", ["12/24 19:00", "12/24 20:00", null, "ディナー"]);
    same("月曜日 9時 朝会", ["01/18 09:00", "01/18 10:00", null, "朝会"]);
    for (const none of ["またそのうち", "2月31日", "電話は03-1234-5678まで", "2時間半かかった"]) same(none);
  },

  async "タスクの文から目安と締め切りを読み取る"() {
    const { readTask } = await phone({ now: at("12:00"), fetcher: fake() }).boot();
    const same = (text, title, minutes, due, errand = false) => {
      const t = readTask(text, at("12:00"));
      assert.deepEqual([t.title, t.minutes, t.due && stamp(new Date(t.due)), t.errand], [title, minutes, due, errand], text);
    };
    same("資料を作る 45分 金曜までに", "資料を作る", 45, "01/22 23:59");
    same("金曜の15:00までに資料を印刷", "資料を印刷", 30, "01/22 15:00");
    same("レポート 1時間半", "レポート", 90, null);
    same("掃除 2時間30分", "掃除", 150, null);
    same("明日までに牛乳を買う", "牛乳を買う", 30, "01/19 23:59", true);
    same("洗濯", "洗濯", 30, null);
  },

  async "空き時間に、締め切りの近い順で、入りきるものを出す"() {
    const task = (id, minutes, due, more = {}) => ({ id, title: id, minutes, due: due && at(due).toISOString(), link: null, errand: false, spent: 0, startedAt: null, doneAt: null, ...more });
    const pick = async (now, tasks, events = [event("歯医者", "14:00", "15:00", NEAR)], pace = []) => {
      const app = await phone({ now: at(now), files: { ...saved(), ...saveBook({ tasks, pace }) }, fetcher: fake(), events }).boot();
      const s = app.suggestTask(await app.load(), at(now));
      return s && [s.task.id, s.partial];
    };
    // 準備は 13:12 から。12:00 なら空きは 72分
    assert.deepEqual(await pick("12:00", [task("後", 30, null), task("先", 30, "20:00")]), ["先", false]);
    assert.deepEqual(await pick("12:00", [task("長い", 100, null), task("短い", 30, null)]), ["短い", false]);
    assert.deepEqual(await pick("12:00", [task("今日まで", 100, "20:00"), task("短い", 30, null)]), ["今日まで", true]);
    assert.deepEqual(await pick("12:00", [task("買う", 10, null, { errand: true }), task("家で", 30, null)]), ["家で", false]);
    assert.equal(await pick("13:05", [task("a", 5, null)]), null);
    assert.equal(await pick("14:30", [task("a", 5, null)]), null);
    // いつも2倍かかる人には、40分の見積もりは 72分に入らない
    assert.deepEqual(await pick("12:00", [task("40分", 40, null), task("20分", 20, null)], undefined, [2, 2, 2]), ["20分", false]);
  },

  async "予定とつないだタスクの締め切りは、予定と一緒に動く"() {
    const start = at("14:00").toISOString();
    const tasks = [{ id: "t", title: "印刷", minutes: 10, due: null, link: { id: "会議", start }, errand: false, spent: 0, startedAt: null, doneAt: null }];
    const line = async (events) => {
      const app = await phone({ now: at("09:00"), files: { ...saved(), ...saveBook({ tasks }) }, fetcher: fake(), events }).boot();
      return app.taskLine(tasks[0], await app.load(), at("09:00"));
    };
    assert.match(await line([event("会議", "14:00", "15:00", NEAR)]), /今日 13:12まで（会議）/);
    assert.match(await line([event("会議", "16:00", "17:00", NEAR)]), /今日 15:12まで（会議）/);
    assert.equal(await line([]), "目安 10分");
  },

  async "ウィジェットのボタンでタスクを始め、中断し、完了する"() {
    const files = { ...saved(), ...saveBook({ tasks: [{ id: "t:1", title: "資料", minutes: 60, due: null, link: null, errand: false, spent: 0, startedAt: null, doneAt: null }] }) };
    const press = async (time, id) => {
      const ph = phone({ now: at(time), files, fetcher: fake(), widgetAction: id && { id } });
      const app = await ph.boot();
      await app.main();
      return { texts: ph.log.widget.all.map((i) => i.button || i.text).filter(Boolean), timer: ph.log.widget.all.find((i) => i.timer), task: app.book().tasks[0], pace: app.book().pace };
    };
    assert.ok((await press("12:00")).texts.includes("始める"));
    const run = await press("12:00", "start:t:1");
    assert.ok(run.texts.includes("完了") && run.texts.includes("中断"));
    assert.deepEqual(run.timer.date, at("13:00"));
    const stop = await press("12:20", "stop:t:1");
    assert.deepEqual([stop.task.spent, stop.task.startedAt], [20, null]);
    assert.deepEqual((await press("15:00", "start:t:1")).timer.date, at("15:40"));
    const done = await press("15:10", "done:t:1");
    assert.deepEqual([done.task.spent, done.pace], [30, [0.5]]);
    assert.deepEqual((await press("15:11", "done:t:1")).pace, [0.5]); // 2回押しても1回分
  },

  async "同時に始められるタスクは1つ"() {
    const t = (id) => ({ id, title: id, minutes: 30, due: null, link: null, errand: false, spent: 0, startedAt: null, doneAt: null });
    const app = await phone({ now: at("12:00"), files: saveBook({ tasks: [t("a"), t("b")] }), fetcher: fake() }).boot();
    app.startTask("a", at("12:00"));
    app.startTask("b", at("12:10"));
    assert.deepEqual(app.book().tasks.map((x) => [x.spent, !!x.startedAt]), [[10, false], [0, true]]);
  },

  async "外の予定の終わりごろに、ついでの用事を出す"() {
    const tasks = [{ id: "m", title: "牛乳を買う", minutes: 10, due: null, link: null, errand: true, spent: 0, startedAt: null, doneAt: null }];
    const title = async (now, events) => {
      const app = await phone({ now: at(now), files: { ...saved(), ...saveBook({ tasks }) }, fetcher: fake(), events }).boot();
      return app.viewOf(await app.load(), at(now)).title;
    };
    const work = event("仕事", "09:00", "18:00", NEAR);
    assert.equal(await title("17:40", [work]), "帰りに寄るなら");
    assert.equal(await title("18:50", [work]), "帰りに寄るなら");
    assert.notEqual(await title("12:00", [work]), "帰りに寄るなら");
    assert.notEqual(await title("18:10", [work, event("食事", "19:30", "21:00", FAR)]), "帰りに寄るなら");
    assert.notEqual(await title("17:40", [event("在宅", "09:00", "18:00", null)]), "帰りに寄るなら");
  },

  async "夜は、翌朝の予定から逆算してベッドに入る時刻を出す"() {
    const night = async (now, events = [], more = {}) => {
      const app = await phone({ now, files: saved(more), fetcher: fake(), events }).boot();
      const ctx = await app.load();
      return [ctx.night.active, stamp(ctx.night.bedAt), stamp(ctx.night.wakeAt), app.viewOf(ctx, now).title];
    };
    const tomorrow = (h, m = 0) => new Date(at("00:00").getTime() + (24 + h) * 60 * MIN + m * MIN);
    assert.deepEqual(await night(at("21:59")), [false, "01/19 00:00", "01/19 07:00", "余裕あり"]);
    assert.deepEqual(await night(at("22:00")), [true, "01/19 00:00", "01/19 07:00", "寝る前にすること"]);
    assert.deepEqual(await night(tomorrow(0, 30)), [true, "01/19 00:00", "01/19 07:00", "おやすみなさい"]);
    assert.equal((await night(tomorrow(6)))[0], false);
    // 7:30 開始 → 出発 7:02 → 準備 6:42 → 起きる 6:27
    const early = { ...event("早番", "14:00", "15:00", NEAR), startDate: tomorrow(7, 30), endDate: tomorrow(15) };
    assert.deepEqual((await night(at("22:00"), [early])).slice(0, 3), [true, "01/18 23:27", "01/19 06:27"]);
    // 夜に出かける予定があるうちは切り替えない
    assert.equal((await night(at("22:00"), [event("夜行", "23:50", "23:59", NEAR)]))[0], false);
    assert.equal((await night(at("22:00"), [], { nightOn: false }))[0], false);
  },

  async "寝る前のチェックは押すと残り、次の夜には戻る"() {
    const files = saved();
    const toggles = async (now, widgetAction = null) => {
      const ph = phone({ now, files, fetcher: fake(), widgetAction, config: { widgetFamily: "medium" } });
      await (await ph.boot()).main();
      assert.deepEqual(ph.log.errors, []);
      return Object.fromEntries(ph.log.widget.all.filter((i) => i.toggle).map((i) => [i.toggle, i.isOn]));
    };
    assert.deepEqual(await toggles(at("22:30"), { id: "check:戸締まり", isOn: true }), { 明日の持ち物: false, 戸締まり: true, アラーム: false });
    assert.equal((await toggles(new Date(at("23:59").getTime() + 30 * MIN))).戸締まり, true);
    assert.equal((await toggles(new Date(at("22:30").getTime() + 24 * 60 * MIN))).戸締まり, false);
  },

  async "現在地から、出発・遅れ・到着を判断する"() {
    const events = [event("a", "14:00", "15:00", NEAR)];
    const look = async (now, me, more = { track: true }, files = saved(more)) => {
      const ph = phone({ now: at(now), files, fetcher: fake(), events, me });
      const app = await ph.boot();
      const [p] = (await app.load()).plans;
      return { ...app.stateOf(p, at(now)), located: ph.log.located || 0, files };
    };
    const home = [HOME.lat, HOME.lon], midway = [35.7065, 139.59], there = [35.71, 139.6001];
    assert.equal((await look("13:20", home)).kind, "prep");
    assert.equal((await look("13:20", midway)).label, "移動中・開始まで");
    assert.equal((await look("13:50", midway)).label, "13分おくれそう"); // 13:50 + 20 + 停める3
    const arrived = await look("13:50", there);
    assert.equal(arrived.label, "到着・開始まで");
    assert.equal((await look("13:55", there, null, arrived.files)).located, 0); // 着いたらもう見ない
    assert.equal((await look("12:00", home)).located, 0);
    assert.equal((await look("13:20", midway, { track: false })).located, 0);
    assert.equal((await look("13:40", null)).label, "もう出る時間・開始まで"); // 取れなくても止まらない
  },

  async "自分で決めた所要時間は、調べずに使う"() {
    const key = `BIKE:${HOME.lat.toFixed(5)},${HOME.lon.toFixed(5)}:35.71000,139.60000`;
    const ph = phone({ now: at("12:00"), files: saved({ minutes: { [key]: 9 } }), fetcher: fake(), events: [event("a", "14:00", "15:00", NEAR)] });
    const [p] = (await (await ph.boot()).load()).plans;
    assert.deepEqual([p.minutes, p.rough, ph.log.requests.filter((u) => !isSky(u)).length], [9, false, 0]);
  },

  async "雨は、移動している時間帯だけを見る"() {
    // 行き 13:32〜14:00、帰り 15:00〜15:20
    const line = async (sky, more = {}, extra = {}) => {
      const ph = phone({ now: at("12:00"), files: saved(more), fetcher: fake([], sky), events: [event("a", "14:00", "15:00", NEAR)], ...extra });
      const app = await ph.boot();
      return app.rainLine((await app.load()).plans[0]);
    };
    assert.equal(await line({ "14:00": [70, 1, 0] }), "☔ 雨  行き70%");
    assert.equal(await line({ "16:00": [60, 1, 0] }), "☔ 雨  帰り60%");
    assert.equal(await line({ "14:00": [70, 1, 0], "16:00": [60, 1, 0] }), "☔ 雨  行き70%・帰り60%");
    assert.equal(await line({ "13:00": [100, 9, 0], "15:00": [100, 9, 0], "17:00": [100, 9, 0] }), null);
    assert.equal(await line({ "14:00": [49, 0.4, 0] }), null);
    assert.equal(await line({ "14:00": [40, 1.2, 0] }), "☔ 雨  行き1.2mm");
    assert.equal(await line({ "14:00": [80, 1, 2] }), "☔ 雪  行き80%");
    assert.equal(await line({ "14:00": [40, 0, 0] }, { rainPercent: 30 }), "☔ 雨  行き40%");
    assert.equal(await line({ "14:00": [90, 5, 0] }, { rainOn: false }), null);
    assert.equal(await line({ "14:00": [90, 5, 0] }, { modes: { [NEAR]: "CAR" } }), null);
  },

  async "続きの予定では、直行する分を帰りとして数えない"() {
    const rain = async (second) => {
      const events = [event("a", "13:00", "14:00", NEAR), event("b", "15:00", "16:00", second)];
      const sky = { "15:00": [70, 1, 0], "17:00": [60, 1, 0] };
      const app = await phone({ now: at("09:00"), files: saved({ modes: { [FAR]: "BIKE" } }), fetcher: fake([], sky), events }).boot();
      return (await app.load()).plans.map(app.rainLine);
    };
    assert.deepEqual(await rain(FAR), [null, "☔ 雨  行き70%・帰り60%"]);
    assert.deepEqual(await rain(NEAR), [null, null]); // 同じ場所なら移動しない
    assert.deepEqual(await rain(null), ["☔ 雨  帰り70%", null]);
  },

  async "雨なら、車と電車での出発時刻も添えて早めに知らせる"() {
    const train = [{ startTime: at("13:10").toISOString(), endTime: at("13:50").toISOString(), transfers: 0, legs: [] }];
    const notices = async (itineraries, sky, more = {}) => {
      const ph = phone({ now: at("09:00"), files: saved(more), fetcher: fake(itineraries, sky), events: [event("歯医者", "14:00", "15:00", NEAR)] });
      await (await ph.boot()).main();
      return Object.fromEntries([...ph.pending.values()].map((n) => [n.identifier.split(":")[1], n]));
    };
    const wet = { "14:00": [70, 1, 0] };
    const both = await notices(train, wet);
    // いちばん早いのは電車の 13:10 出発、準備 12:50。その30分前
    assert.deepEqual(both.rain.date, at("12:20"));
    assert.equal(both.rain.title, "雨が降りそうです");
    // 車は 15分×2、停める5分、早め5分で 13:20
    assert.equal(both.rain.body, "歯医者　☔ 雨  行き70%\n車なら 13:20 出発（30分）\n電車・バスなら 13:10 出発（40分）");
    assert.match(both.prep.body, /☔ 雨  行き70%/);
    const noTrain = await notices([], wet);
    assert.doesNotMatch(noTrain.rain.body, /電車/);
    assert.deepEqual(noTrain.rain.date, at("12:30"));
    assert.equal((await notices(train, { "16:00": [70, 1, 0] })).rain.title, "帰りに雨が降りそうです");
    assert.match((await notices(train, wet, { modes: { [NEAR]: "TRANSIT" } })).rain.body, /傘を忘れずに/);
    assert.equal((await notices(train, dry)).rain, undefined);
  },

  async "予報が晴れに変わったら、雨の通知は消える"() {
    const pending = new Map();
    const events = [event("a", "14:00", "15:00", NEAR)];
    const files = saved();
    const kinds = () => [...pending.keys()].map((k) => k.split(":")[1]).sort();
    await (await phone({ now: at("09:00"), files, pending, events, fetcher: fake([], { "14:00": [70, 1, 0] }) }).boot()).main();
    assert.deepEqual(kinds(), ["leave", "prep", "rain"]);
    await (await phone({ now: at("10:30"), files, pending, events, fetcher: fake([], dry) }).boot()).main();
    assert.deepEqual(kinds(), ["leave", "prep"]);
  },

  async "朝早い予定の雨は、寝ている間に知らせず、夜の画面に出す"() {
    const next = (t) => new Date(at(t).getTime() + 24 * 60 * MIN);
    const early = { ...event("早番", "07:30", "15:00", NEAR), startDate: next("07:30"), endDate: next("15:00") };
    const sky = async (url) => {
      if (!isSky(url)) return fake()(url);
      const res = weather(dry);
      res.json.hourly.precipitation_probability[24 + 8] = 80;
      return res;
    };
    const ph = phone({ now: at("22:30"), files: saved(), fetcher: sky, events: [early], config: { widgetFamily: "medium" } });
    await (await ph.boot()).main();
    const rain = [...ph.pending.values()].find((n) => n.identifier.includes("rain"));
    assert.equal(stamp(rain.date), "01/19 06:27"); // 準備 6:42 の15分前に起きる
    assert.ok(ph.log.widget.all.some((i) => i.text === "明日 ☔ 雨  行き80%"));
  },

  async "雨の表示はウィジェットの大きさによらず出て、天気が取れなくても動く"() {
    for (const widgetFamily of ["small", "medium", "accessoryRectangular"]) {
      for (const now of ["12:00", "13:20"]) {
        const ph = phone({ now: at(now), files: saved(), fetcher: fake([], { "14:00": [70, 1, 0] }), events: [event("a", "14:00", "15:00", NEAR)], config: { widgetFamily } });
        await (await ph.boot()).main();
        assert.ok(ph.log.widget.all.some((i) => /☔/.test(i.text)), `${widgetFamily} ${now}`);
      }
    }
    const down = async (url) => { if (isSky(url)) throw new Error("offline"); return fake()(url); };
    const ph = phone({ now: at("12:00"), files: saved(), fetcher: down, events: [event("a", "14:00", "15:00", NEAR)] });
    await (await ph.boot()).main();
    assert.equal(ph.pending.size, 2);
  },

  async "残り時間は決めた時間より前には出さない"() {
    const events = [event("a", "18:00", "19:00", NEAR)]; // 準備 17:12
    for (const [now, want] of [["14:00", "余裕あり"], ["14:13", "a"]]) {
      const app = await phone({ now: at(now), files: saved(), fetcher: fake(), events }).boot();
      const view = app.viewOf(await app.load(), at(now));
      assert.equal(view.title, want);
      if (want === "余裕あり") assert.deepEqual(view.next, at("14:12"));
    }
  },

  async "ショートカットから、起きる時刻を返し、文字を予定にする"() {
    const wake = phone({ now: at("21:00"), files: saved(), fetcher: fake(), config: { runsInWidget: false }, input: { shortcutParameter: "起きる時刻" } });
    await (await wake.boot()).main();
    assert.equal(wake.log.output, "7:00");
    const events = [event("会議", "14:00", "16:00", null)];
    const text = phone({ now: at("12:00"), files: saved(), fetcher: fake(), events, config: { runsInWidget: false }, input: { plainTexts: ["今日 15:00 面談"] }, answers: [0] });
    await (await text.boot()).main();
    assert.deepEqual([events[1].title, events[1].startDate, events[1].calendar], ["面談", at("15:00"), "既定"]);
    assert.ok(text.log.alerts.includes("ほかの予定と重なっています"));
    assert.ok([...text.pending.keys()].some((id) => id.startsWith("dekakedoki:start:new")));
    const none = phone({ now: at("12:00"), files: saved(), fetcher: fake(), config: { runsInWidget: false }, input: { plainTexts: ["そのうち飲もう"] }, answers: [0] });
    const app = await none.boot();
    await app.main();
    assert.deepEqual(app.book().tentative.map((t) => t.title), ["そのうち飲もう"]);
  },

  async "画面のどの行をどう選んでも、エラーにならない"() {
    const task = (id, more = {}) => ({ id, title: id, minutes: 30, due: null, link: null, errand: false, spent: 0, startedAt: null, doneAt: null, ...more });
    const world = () => ({
      now: at("13:20"),
      fetcher: async (url) => (/AddressSearch|geocode/.test(url.pathname) ? { json: [] } : fake([{ startTime: at("13:30").toISOString(), endTime: at("13:50").toISOString(), transfers: 0, legs: [] }], { "14:00": [80, 2, 0], "18:00": [90, 3, 1] })(url)),
      
      me: [35.7065, 139.59],
      config: { runsInWidget: false, runsInApp: true },
      files: { ...saved(), ...saveBook({
        tasks: [task("印刷", { link: { id: "歯医者", start: at("14:00").toISOString() } }), task("進行中", { startedAt: at("13:00").toISOString() }), task("済み", { doneAt: at("12:00").toISOString() }), task("買い物", { errand: true, due: at("23:59").toISOString() })],
        tentative: [{ id: "x", title: "飲み会", location: null }],
      }) },
      events: [event("歯医者", "14:00", "15:00", NEAR), event("会議", "14:30", "15:30", null), event("謎", "18:00", "19:00", "どこかの会議室")],
    });
    let taps = 0;
    const seen = new Set();
    const tap = async (row, answers, typed) => {
      let rows, before;
      const ph = phone({ ...world(), typed, answers: answers.slice(), onTable: async (table) => {
        rows = table.rows.length;
        const target = table.rows[row];
        if (!target?.onSelect) return;
        before = target.title;
        await target.onSelect();
        assert.ok(table.rows.length > 10);
      } });
      await (await ph.boot()).main();
      const where = `${before} / ${answers} / ${typed} / ${ph.log.alerts}`;
      if (!/更新を確認/.test(before)) assert.ok(!ph.log.alerts.includes("うまくいきませんでした"), `${where} ${ph.log.lastMessage}`);
      assert.deepEqual(ph.log.errors, [], where);
      taps++;
      ph.log.alerts.forEach((a) => seen.add(a));
      return { rows, open: ph.log.openChoices };
    };
    const { rows } = await tap(-1, [], "");
    for (let row = 0; row < rows; row++) {
      for (const typed of ["12", "", "金曜までに資料", "35.7,139.6"]) {
        const queue = [[]];
        while (queue.length) {
          const path = queue.shift();
          const { open } = await tap(row, path, typed);
          if (open && path.length < 3) for (let i = 0; i < open; i++) queue.push([...path, i]);
        }
      }
    }
    for (const title of ["移動手段", "所要時間（分）", "ここで合っていますか？", "見つかりませんでした", "どれを入れますか？", "仮予定", "どの予定の前にやりますか？", "頭の中を書き出す", "変えていません", "1件をタスクに入れました", "雨を知らせる降水確率（%）"]) assert.ok(seen.has(title), title);
    console.log(`    ${rows}行を ${taps}通り押した`);
  },

  async "0.2.0 の設定をそのまま引き継ぐ"() {
    const old = { home: HOME, prep: 35, places: {}, modes: {}, events: {}, park: { BIKE: 3, CAR: 5 }, bikeMaxKm: 10, early: 5, carFactor: 2 };
    const app = await phone({ now: at("12:00"), files: { "/dekakedoki-settings.json": JSON.stringify(old) }, fetcher: fake() }).boot();
    const s = app.settings();
    assert.deepEqual([s.home, s.prep, s.showHours, s.track, s.wake], [HOME, 35, 3, false, "7:00"]);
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
      for (const p of (await app.load()).plans) {
        console.log(`    ${p.title} ${p.place.lat.toFixed(4)},${p.place.lon.toFixed(4)} ${app.travelLine(p)} ${app.rainLine(p) || ""} 出発 ${p.leaveAt.toTimeString().slice(0, 5)} ${p.via || ""}`);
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
