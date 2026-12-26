# でかけどき

カレンダーの予定から逆算して、準備開始と出発までの残り時間を出す iPhone 用のスクリプトです。[Scriptable](https://apps.apple.com/jp/app/scriptable/id1405459188) で動きます。個人用に作っています。

## できること

- 場所の入った予定の移動時間を調べ、準備開始と出発の時刻を決める（自転車・車・電車とバス・徒歩）
- ホーム画面とロック画面のウィジェットに、残り時間を出す
- 準備開始と出発の時刻に通知する
- 「出発した」を押すと、間に合うか、何分遅れそうかを出す
- 前の予定から3時間以内なら、家ではなく前の場所から計算する

## 入れ方

1. iPhone に Scriptable を入れる
2. Scriptable の「+」で新しいスクリプトを作り、次のコードを貼って1回動かす。「入りました」と出たら、このスクリプトは消してよい

   ```js
   const url = "https://raw.githubusercontent.com/Hoyomaru/dekakedoki/main/dekakedoki.js"
   const local = FileManager.local()
   const fm = local.isFileStoredIniCloud(module.filename) ? FileManager.iCloud() : local
   const code = await new Request(url).loadString()
   const done = new Alert()
   done.title = "入りました"
   done.message = "dekakedoki " + code.match(/VERSION = "(.+?)"/)[1]
   fm.writeString(fm.joinPath(fm.documentsDirectory(), "dekakedoki.js"), code)
   await done.present()
   ```

3. Scriptable で開き、家の場所を決める。カレンダー・位置情報・通知を許可する
4. ホーム画面に Scriptable のウィジェットを置き、「ウィジェットを編集」でこのスクリプトを選ぶ

新しい版は、画面のいちばん下の「更新を確認」から取り込めます。

## 知っておくこと

- 車の時間は渋滞を見ていません。経路検索の結果を2倍にしています。倍率は設定で変えられます
- 電車とバスは、データのある路線だけです。経路が取れないときは、距離から計算して「概算」と付けます
- ウィジェットの更新は iOS が決めるので、色の切り替わりは遅れることがあります

## 外に送るもの

- 出発地と予定の場所の位置、施設名：[Transitous](https://transitous.org/)
- 予定の住所：国土地理院の住所検索
- 更新の確認：GitHub

家の場所、設定、予定は iPhone の中にだけ保存します。

## データの出典

- 経路と施設の検索：[Transitous](https://transitous.org/sources/)、© [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors
- 住所の検索：[国土地理院](https://www.gsi.go.jp/)

Transitous はボランティアが運営しています。使うときは[利用条件](https://transitous.org/api/)（非営利、コードの公開、1日720回まで）を守ってください。改造して配るときは、`REPO` と `UPDATE_URL` を自分のものに変えてください。

## テスト

```
node test.mjs          # 通信なし
node test.mjs --live   # 本物の API も呼ぶ
```

## ライセンス

[MIT](LICENSE)
