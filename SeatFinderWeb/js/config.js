// config.js ― ここだけ自分たちの値に書き換える
//
// ① Firebase の設定（SETUP.md の手順3でコピーしたものを貼り付ける）
//    apiKey が空のままだと「お試しモード」：同じスマホ（同じブラウザ）の中だけで親→子が動く
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyAMDs-WH1e_HHVsoRfKP6iQlPJruzQ4DQc",
  authDomain: "seatfinder-d15d2.firebaseapp.com",
  projectId: "seatfinder-d15d2",
  storageBucket: "seatfinder-d15d2.firebasestorage.app",
  messagingSenderId: "984085747479",
  appId: "1:984085747479:web:46c91f54b6f4fc2a6a0952",
};

// 管理者ログイン（親アプリをログインした人だけにする）
//   false：ログインなし（実験・デモ用。今はこちら）
//   true ：ログインが必要。SETUP.md の手順4（アカウント作成と firestore_login.rules）をしてから true にする
export const REQUIRE_LOGIN = false;

// ② AIモデル（Colab で変換した ONNX ファイル）
export const MODEL_URL = "model/yolo11n.onnx";
export const MODEL_SIZE = 640;        // 変換したときの imgsz（640 / 480 / 416 / 320）
export const USE_WEBGPU = false;      // true にすると対応端末で速くなることがある（不安定なら false）

// ③ 送信の間隔
export const PUBLISH_SEC = 5;         // 子アプリへ送る間隔（秒）。Firebase 無料枠を使いすぎないように
export const HISTORY_SEC = 60;        // 推移グラフ用の履歴を残す間隔（秒）
export const STALE_SEC = 60;          // これ以上更新がなければ「カメラ停止中かも」と表示
