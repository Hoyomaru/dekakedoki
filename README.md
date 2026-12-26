# でかけどき

カレンダーの予定から逆算して、準備開始と出発までの残り時間を出す iPhone 用のスクリプトです。[Scriptable](https://apps.apple.com/jp/app/scriptable/id1405459188) で動きます。個人用に作っています。

## できること

**予定**
- 場所の入った予定の移動時間を調べ、準備開始と出発の時刻を決める（自転車・車・電車とバス・徒歩）
- ホーム画面とロック画面のウィジェットに残り時間を出し、準備開始と出発の時刻に通知する
- 「出発した」を押すと、間に合うか、何分遅れそうかを出す。設定でオンにすると、現在地から出発・到着・遅れを判断する
- 前の予定から3時間以内なら、家ではなく前の場所から計算する。予定が重なっていたら知らせる
- 行きか帰りの時間帯に雨や雪が降りそうなら、早めに知らせる。自転車と徒歩なら、車や電車での出発時刻も出す
- コピーした文字や写真の文字から予定を作る。日時の決まっていない予定は「仮予定」に残す

**タスク**
- 「資料を作る 45分 金曜までに」のように書くと、目安と締め切りを読み取る
- 予定とつなぐと、締め切りが予定の準備開始に合わせて動く
- 空き時間に入るものを、締め切りの近い順で1件だけ出す。ウィジェットから始めて、完了か中断を選べる
- 実際にかかった時間を覚え、次からの目安に使う
- 買い物などの外の用事は、出かけた帰りに出す

**夜と朝**
- 翌朝の予定から起きる時刻とベッドに入る時刻を逆算し、夜はその残り時間を出す
- 寝る前にすることを、ウィジェットでチェックできる
- 頭の中を書き出すと、予定とタスクに分ける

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

## ウィジェットの使い分け

「ウィジェットを編集」の Parameter に `タスク` と入れると、そのウィジェットはタスク専用になります。空なら、そのとき要るものに切り替わります。

## 写真やスクリーンショットから予定を作る

「ショートカット」アプリで、次の順に並べたショートカットを作ります。共有シートに表示し、画像を受け取るようにします。

1. 「画像からテキストを抽出」
2. Scriptable の「Run Script」：Script に `dekakedoki`、Parameter に手順1の結果を入れ、Run In App をオンにする

写真の共有ボタンからこのショートカットを選ぶと、読み取った日時・場所・題名が出ます。確かめてからカレンダーに入れます。AI は使わず、日付や時刻の書き方の決まりで読み取ります。

## 朝のアラームを自動で作る

Scriptable はアラームを直接作れないので、「ショートカット」に起きる時刻を渡します。

1. 「オートメーション」で、毎晩の決まった時刻に動くものを作る
2. Scriptable の「Run Script」：Script に `dekakedoki`、Parameter に `起きる時刻` と入れる
3. 「アラームを作成」の時刻に、手順2の結果を入れる

## 知っておくこと

- 車の時間は渋滞を見ていません。経路検索の結果を2倍にしています。倍率は設定で変えられます
- 電車とバスは、データのある路線だけです。経路が取れないときは、距離から計算して「概算」と付けます
- ウィジェットの更新は iOS が決めるので、色の切り替わりは遅れることがあります。雨の予報も、更新のときに取り直します

## 外に送るもの

- 出発地と予定の場所の位置、施設名：[Transitous](https://transitous.org/)。「移動中に現在地を見る」をオンにすると、準備開始から到着までの現在地も送る（最初はオフ）
- 予定の住所：国土地理院の住所検索
- 出発地と予定の場所の位置（約1kmに丸めたもの）：[Open-Meteo](https://open-meteo.com/)。「雨の知らせ」をオフにすると送らない
- 更新の確認：GitHub

家の場所、設定、予定、タスクは iPhone の中にだけ保存します。

## データの出典

- 経路と施設の検索：[Transitous](https://transitous.org/sources/)、© [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors
- 住所の検索：[国土地理院](https://www.gsi.go.jp/)
- 天気予報：[Weather data by Open-Meteo.com](https://open-meteo.com/)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）

Transitous はボランティアが運営しています。使うときは[利用条件](https://transitous.org/api/)（非営利、コードの公開、1日720回まで）を守ってください。Open-Meteo の無料の枠も非営利だけです。改造して配るときは、`REPO` と `UPDATE_URL` を自分のものに変えてください。

## テスト

```
node test.mjs          # 通信なし
node test.mjs --live   # 本物の API も呼ぶ
```

## ライセンス

[MIT](LICENSE)
