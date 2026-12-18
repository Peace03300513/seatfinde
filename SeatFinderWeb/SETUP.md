# SeatFinder スマホ版 ― セットアップ手順

スマホのブラウザで開くだけで使える Web アプリです。PC も Colab も起動しておく必要はありません。

```
 [親スマホ（カメラ側）]                         [子スマホ（利用者）]
  parent.html                                    child.html
  カメラ映像 → YOLO（スマホの中で実行）            環境を選ぶ → 混雑度・空き席数・
  → 座席判定 → 混雑度を計算                        空き状況マップ・推移グラフ
        │                                              ▲
        └──── 数値と座席の位置だけ送る ── Firebase ──────┘
                 （映像は送らない）        （Cloud Firestore）
```

| やること | 所要時間 | 必要なもの |
|---|---|---|
| 1. YOLO をスマホ用（ONNX）に変換 | 5分 | Google アカウント（Colab） |
| 2. GitHub Pages で公開 | 10分 | GitHub アカウント（無料） |
| 3. Firebase でスマホ同士をつなぐ | 15分 | Google アカウント（無料） |

手順2まで終わると「お試しモード」（1台のスマホの中だけ）で動きます。手順3まで終わると、親スマホと子スマホが別々でも動きます。

---

## 手順1　YOLO をスマホ用（ONNX）に変換する

1. https://colab.research.google.com で新しいノートブックを作る
2. 次のセルを貼り付けて実行する

   ```python
   !pip -q install ultralytics onnx onnxslim
   from ultralytics import YOLO
   YOLO("yolo11n.pt").export(format="onnx", imgsz=640, opset=12, simplify=True)
   from google.colab import files
   files.download("yolo11n.onnx")
   ```

3. ダウンロードされた `yolo11n.onnx`（約10MB）を、このフォルダの **`model/`** に入れる

> スマホで遅いと感じたら `imgsz=416` で変換し直し、`js/config.js` の `MODEL_SIZE` を `416` にする（速くなる代わりに、小さい椅子を見落としやすくなる）。
> VS Code の場合は `python export_onnx.py` でも変換できる。

## 手順2　GitHub Pages で公開する

スマホのカメラは **https** のページでしか使えないため、無料で https 公開できる GitHub Pages を使います。

1. https://github.com でアカウントを作ってログイン
2. 右上の「＋」→「New repository」
   - Repository name：`seatfinder`
   - **Public** を選ぶ → 「Create repository」
3. 「uploading an existing file」のリンクを押す
4. この `SeatFinderWeb` フォルダの**中身**（`index.html`、`parent.html`、`child.html`、`css`、`js`、`model`、`icons` など）を全部まとめてドラッグ＆ドロップ
   - フォルダごとドラッグできない場合は、PC の Chrome か Edge を使う
5. 下の「Commit changes」を押す
6. リポジトリの「Settings」→ 左の「Pages」
   - Source：「Deploy from a branch」、Branch：「main」「/(root)」→「Save」
7. 1〜2分待つと、上に URL が出る：`https://<ユーザー名>.github.io/seatfinder/`

**ここで動作確認（お試しモード）**：スマホでその URL を開く →「カメラで判定する」→ カメラ開始。同じスマホの別タブで「空き状況を見る」を開くと、結果が届きます。

## 手順3　Firebase でスマホ同士をつなぐ

1. https://console.firebase.google.com →「プロジェクトを作成」
   - 名前：`seatfinder`（なんでもよい）、Google アナリティクスは**オフ**でよい
2. 左のメニュー「構築」→「Firestore Database」→「データベースの作成」
   - ロケーション：`asia-northeast1（東京）`
   - 「本番環境モードで開始」→「作成」
3. Firestore の「ルール」タブを開き、中身を全部消して、このフォルダの **`firestore.rules`** の内容を貼り付け →「公開」
4. 左上の歯車 →「プロジェクトの設定」→ 下の「マイアプリ」で **`</>`（ウェブ）** を押す
   - ニックネーム：`seatfinder` →「アプリを登録」（Firebase Hosting はチェックしない）
   - `const firebaseConfig = { apiKey: "...", ... }` が表示される
5. GitHub のリポジトリで `js/config.js` を開き、鉛筆マーク（編集）を押す
   - `FIREBASE_CONFIG` の `""` の中に、手順4で表示された値をそれぞれ貼り付ける

   ```js
   export const FIREBASE_CONFIG = {
     apiKey: "AIza....",
     authDomain: "seatfinder-xxxx.firebaseapp.com",
     projectId: "seatfinder-xxxx",
     storageBucket: "seatfinder-xxxx.appspot.com",
     messagingSenderId: "1234567890",
     appId: "1:1234567890:web:abcdef",
   };
   ```

   →「Commit changes」
6. 1〜2分後にトップページを開き直し、「共有の設定：✅ Firebase」と出れば完了

> Firebase の apiKey は公開されても問題ない値です（データを守るのは手順3のルール）。

## 手順4（あとでよい）　管理者ログインを使えるようにする

今はログインなしで動く設定（`js/config.js` の `REQUIRE_LOGIN = false`）です。親アプリをログインした人だけにしたくなったら、次の手順をしてから `REQUIRE_LOGIN` を `true` にします。子アプリはどちらでもログインなしで見られます。

1. Firebase の左のメニュー「セキュリティ」（または「構築」）→「**Authentication**」→「始める」
2. 「ログイン方法」タブ →「**メール / パスワード**」→ いちばん上のスイッチを「有効にする」→「保存」
3. 「**Users**」（ユーザー）タブ →「ユーザーを追加」→ 管理者にする人のメールアドレスとパスワード（6文字以上）を入れて「ユーザーを追加」
   - 班のメンバーの分だけくり返す
4. 「**設定**」タブ →「ユーザー アクション」→「**作成（登録）を有効にする**」の**チェックを外して**保存
   - これで、知らない人が勝手に管理者アカウントを作れなくなる
5. 「Firestore Database」→「ルール」タブで、中身を全部消して、**`firestore_login.rules`** を貼り付けて「公開」
   - 書き込みはログインした人だけ、になる
6. GitHub で `js/config.js` の `REQUIRE_LOGIN = false` を `true` に書き換えて Commit

親アプリを開くとログイン画面が出るので、手順3で作ったメールアドレスとパスワードでログインします。

---

## 使い方

| 誰が | 開くURL | すること |
|---|---|---|
| 管理側（親アプリ） | `…/parent.html` | ① 場所を選ぶ／「＋場所を追加」で好きなだけ追加 → ② 座席数を確認して保存 → ③「カメラ開始」→ 座席全体が映る高い位置に固定 → ④ 商品を追加し、在庫あり／少なめ／売り切れをボタンで切り替え |
| 利用者（子アプリ） | `…/child.html` | 場所を選ぶと、混み具合・空き状況マップ・商品の在庫が見られる。`child.html?env=学食` のように付けると、その場所で開く |

- 新しい環境名を入力すると、名前から**図書館／学食／自習室モード**を自動で選んで登録します（「図書」→図書館、「食堂」「学食」「カフェ」→学食、「自習」→自習室）
- 子アプリには数値と座席の位置だけが届き、カメラ映像は届きません
- 入口に貼る QR コードは、子アプリの URL（`?env=〇〇` 付き）を QR コード作成サイトで画像にする
- ホーム画面に追加すると、アプリのように開けます

## 困ったとき

| 症状 | 対処 |
|---|---|
| カメラが起動しない（iPhone） | 「設定」→「Safari」→「カメラ」を「確認」か「許可」に。`https://` で開いているか確認 |
| カメラが起動しない（Android） | アドレスバー左のアイコン →「権限」→ カメラを許可 |
| 判定が遅い | 「判定の間隔」を3秒に／手順1を `imgsz=416` でやり直す／`js/config.js` の `USE_WEBGPU` を `true` にして試す |
| 親スマホの画面が消える | 対応端末ではカメラ中は消えないようにしているが、消える場合は端末の自動ロックを「なし」に |
| ❌ モデルが見つかりません | `model/yolo11n.onnx` がアップロードされているか確認（ファイル名も同じか） |
| 親アプリで「権限がありません」と出る | 新しい `firestore.rules` を Firestore の「ルール」に貼り付けて公開したか確認（商品の在庫を使うにはルールの更新が必要） |
| ログインできない | 手順4の2（メール/パスワードを有効）と3（ユーザー追加）を確認 |
| 子アプリが更新されない | 親スマホのカメラが動いているか確認。Firebase の「データ」タブに `status` があるか確認 |
| GitHub で直したのに変わらない | 反映まで数分かかる。ブラウザで再読み込み |
| Firebase の無料枠 | 書き込みは1日2万回・読み込みは1日5万回まで。親スマホ1台・5秒ごとの送信なら書き込みは約25時間分。子アプリは開いている1台ごとに1時間で約720回読む（10台で1時間なら約7,200回）。足りなければ `js/config.js` の `PUBLISH_SEC` を増やす |

## ファイル構成

| ファイル | 役割 |
|---|---|
| `index.html` | トップページ（親・子の入口、準備状況のチェック） |
| `parent.html` / `js/parent.js` | 親アプリ：環境の選択・設定、カメラ判定、子アプリへ送信 |
| `child.html` / `js/child.js` | 子アプリ：環境の一覧、混雑度・マップ・推移グラフ |
| `js/detector.js` | YOLO（ONNX）をブラウザで実行（onnxruntime-web） |
| `js/seat_logic.js` | 座席の判定（Python 版 `seat_logic.py` と同じ処理） |
| `js/store.js` | Firebase／お試しモードのデータ共有 |
| `js/presets.js` | 環境の種類ごとの初期値（図書館・学食・自習室・その他） |
| `js/config.js` | **自分たちで書き換える設定**（Firebase・モデル・送信間隔） |
| `firestore.rules` | Firestore のルール（ログインなし版。手順3で貼り付け） |
| `firestore_login.rules` | Firestore のルール（管理者ログイン版。手順4で使う） |
| `export_onnx.py` | YOLO を ONNX に変換（VS Code 用） |
| `model/` | `yolo11n.onnx` を置く場所 |

## 注意（授業デモ用の構成）

- ルールは「誰でも読める・ログインした管理者だけが決まった形のデータを書ける」設定です
- カメラを置くときは、撮影していることを掲示し、利用者の同意を得てください
