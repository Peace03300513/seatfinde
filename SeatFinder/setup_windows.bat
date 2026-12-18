@echo off
chcp 65001 > nul
cd /d %~dp0
echo [1/3] 仮想環境 .venv を作成します
py -3 -m venv .venv || python -m venv .venv
echo [2/3] ライブラリをインストールします（数分かかります）
.venv\Scripts\python -m pip install --upgrade pip
.venv\Scripts\python -m pip install -r requirements.txt
echo [3/3] 完了。VS Code で「実行とデバッグ」から ① を選んで F5 を押してください
pause
