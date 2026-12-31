# 作業層（Work Layer）

複数AIへの指示・状態・承認・記憶共有を1画面で扱う独立 PWA ＋ API です。API は従来の Google Apps Script 版と、移行先の Cloudflare 版（Workers ＋ Durable Object）があり、`config.js` の `BACKEND` で切り替えます（既定は `'gas'`）。移行・照合・切り戻しは `docs/Cloudflare移行手順.md`。  
管理ダッシュボード（旧: 一括管理）から責務を分離し、作業の追跡・承認ゲート・安全停止・共有記憶に特化しています。

---

## 会話画面と常駐サーバー（v6〜）

本人はAIとの会話だけで作業を進めます。画面は「会話の一覧・会話・入力欄」だけで、判断が要るときは会話の中にカードが出ます。
AIの起動・停止・許可は、PCで動く常駐サーバー（`agent-server/`）が直接受け持ち、掲示板は経由しません。導入は `docs/常駐サーバー.md`。
構成と画面配置は [T3 Code](https://github.com/pingdotgg/t3code)（MIT）にならった非公式の実装で、同製品・T3 Tools Inc. とは無関係です（`THIRD_PARTY_NOTICES.md`）。

## 以前の画面の構成（`classic.html`）

- **ホーム**: 左に状態別依頼一覧（あなた待ち・停止・確認中・作業中・振り分け待ち・完了、24時間停滞印）、右に選択依頼の詳細。上部に承認待ち件数・停止中の機械件数・全停止ボタン。
- **グループ一覧**: 確定正本 6分野 22単位（窓口6・学習7・生活3・機械層2・経済2・開発2）を一覧表示。
- **サイドチャット詳細**: 右ペイン上部を「判断を求める一文 → 根拠3行 → 承認/修正/却下（判断不要時は次の一手）」に固定。やり取り・指示入力・関連記憶（最大10行）・Drive進捗ファイルリンク・日常Gemini/Claude向け「コピーして開く」。
- **承認箱**: 作業層の承認ゲート（本番反映/削除/外部送信/購入のみ・hash照合・24時間・1回限り）と、管理API連携経由のルール提案承認（前後比較・10秒取り消し・連続FIFO送信）を統合表示。
- **記録**: 完了・却下・停止履歴と、サイドチャット（単位）どうしの記憶共有グラフ（強さ $S(a,b)$。片方で書いた記憶をもう片方が使っただけの組は点線）。
- **スマホ対応（390px〜）**: 下部4ボタン（ホーム・グループ・承認箱・記録）、詳細は全画面表示。

---

## ファイル構成

### フロントエンド（PWA）
| ファイル | 役割 |
|---|---|
| `index.html` / `js/chat.js` / `css/chat.css` | 会話画面（CSP・Googleログイン） |
| `classic.html` | 以前の画面。`BACKEND` を `gas` に戻したときは自動でこちらが開く |
| `manifest.webmanifest` | PWA マニフェスト（表示名「作業層」） |
| `sw.js` | Service Worker（静的ファイルキャッシュ） |
| `version.json` / `config.js` | 版番号と公開設定（API URL・OAuthクライアントID） |
| `css/app.css` | レスポンシブCSS（390px / 1280px 横はみ出しゼロ） |
| `js/api.js` | 作業層API POSTクライアント・セッション鍵管理 |
| `js/auth.js` | Google Identity Services ログイン／ログアウト |
| `js/live.js` | Cloudflare版接続時の即時同期（WebSocket・自動再接続） |
| `js/ops.js` | 機械層稼働判定（`ops_view` 互換：2倍以内=動作中、2〜4倍=遅れ、4倍超=停止、実績30分超古=不明） |
| `js/memory.js` | 会話画面の「記憶」（つながり・事実・索引・候補） |
| `js/work.js` | 作業層UI本体（5画面・承認箱・2D記憶グラフ・XSS無害化） |
| `js/app.js` | 画面起動・ログイン切替・Service Worker登録 |
| `icons/` | PWAアイコン（192px / 512px / Apple Touch Icon） |

### バックエンド（`gas/` — 新規 Apps Script プロジェクト「作業層API」）
1ファイルにまとめず、役割ごとに 11 ファイルへ分割しています。

| ファイル | 役割 |
|---|---|
| `gas/定義.js` | 定数（シートスキーマ5種・確定正本22単位・6分野・状態順・承認4種・Discord承認/一般Webhookプロパティ名・TTL）と共通ユーティリティ（SHA-256・定数時間比較・数式無害化・JSONプロパティ） |
| `gas/認証.js` | 本人Googleログイン（IDトークン検証・7日間セッション鍵をSHA-256ハッシュ保存・`wkRevokeAllSessions`）、AI鍵認証（`WORK_KEY_<名前>`）、本人専用操作のAI鍵拒否、認証済みAI却下時の監査記録（`wkAuditAiReject_`）、引数なしAI鍵発行ヘルパ（`wkSetupAiKey*`） |
| `gas/台帳.js` | `LockService` 直列化＋`finally` `flush()`、スプレッドシート「作業層_台帳」＆Drive `AI管理/作業層/` 自動初期化、1000行超自動拡張・文字列書式固定、出来事追記、`進捗/<単位id>.md` 自動上書き |
| `gas/通知.js` | Discord 1行通知（承認通知 `DISCORD_WEBHOOK_WORK_APPROVAL` と一般通知 `DISCORD_WEBHOOK_WORK_GENERAL` / `DISCORD_WEBHOOK_KADAI` を分離・テスト接頭辞 `WORK_DISCORD_PREFIX`・通知前PII遮断）、全入口PII検知、全体停止トリガー、30分超振り分け待ち監視 |
| `gas/記憶.js` | Drive `記憶/索引.md` ＆ `<記憶id>.md` の読み書き（ムニン専用・本人承認不要）、関連記憶最大10行添付、サイドチャットどうしの共有強さ $S(a,b)$（半減期14日・同日重複排除）、記憶グラフ用データ生成（`wk_graph`） |
| `gas/事実.js` | 記憶の補助索引（期間・根拠・信頼度つきの事実）。書き込み時の検証、意味検索と構造検索（`wk_memory_search`）、定期点検（`wk_memory_check`）。設計は `docs/記憶.md` |
| `gas/承認.js` | 承認カード発行（`wk_gate`・4種のみ・deploy中身必須・非文字列拒否）、台帳外本人承認証明（`approved_by_owner`）＋改ざん検証、本人判断（`wk_decide`）、実行済み・確認待ち完了（`wk_done`）、フギン専用1回受領（`wk_claim`） |
| `gas/依頼.js` | 画面読込（`wk_home`/`wk_unit`/`wk_records`）、指示入口（`wk_submit`・ソロ直行／複数ムニン振り分け）、代わり振り分け・復帰（`wk_assign`）、停止・再開（`wk_stop`/`wk_resume`）、AI受け箱（`wk_next`・2回開始停止）・報告（`wk_report`・原子記憶検証）・検証（`wk_verify`・3回不合格停止）・振り分け（`wk_route`）・会議欠損停止（`wk_missing`） |
| `gas/連携.js` | 管理API（旧: 一括管理API）との最小連携（`wk_bridge_ops`・`wk_bridge_rules`・`wk_bridge_rule_decide`・本人専用・未設定時は安全に未連携動作）、連携鍵の発行・ローテーション・失効ヘルパ（`wkSetupBridgeKey` / `wkRotateBridgeKey` / `wkRevokeBridgeKey`） |
| `gas/API.js` | Webアプリ入口（`doGet` / `doPost`）。JSON・`params` 型検証、ログイン／AI鍵入口／本人セッション検証・アクション振り分け |
| `gas/移行.js` | Cloudflare版への台帳移行・件数照合・書き戻し・GAS側の書込凍結（本人がエディタから実行） |

### バックエンド（`worker/` — Cloudflare版「work-layer-api」）
業務ルールは `gas/` を正本とし、`build.mjs` がそのまま取り込みます。`gas/` を直したら両方へ反映してください。

| ファイル | 役割 |
|---|---|
| `worker/build.mjs` / `worker/rules/差し替え.js` | `gas/` の取り込みと、保存・ロック・応答形式だけの差し替え |
| `worker/src/index.js` | 入口（API・WebSocket・移行用・許可画面の検査） |
| `worker/src/ledger.js` | Durable Object（確定→配信→通知→予約起動） |
| `worker/src/engine.js` / `store.js` | 1操作＝1トランザクション、受領記録（再送の二重実行防止）、差分の生成／SQLite保存 |
| `worker/tools/work_layer_ws.py` | 見張り（AI側）の常駐接続。追加インストール不要 |

### 常駐サーバー（`agent-server/` — 本人のPCで動かす）
| ファイル | 役割 |
|---|---|
| `server.mjs` | 作業層との接続、AIの起動・停止・再送、許可の問い合わせ |
| `gate.mjs` | 操作の分類（本番反映・削除・外部送信・購入・要確認・自動可） |
| `mcp.mjs` | AIへ渡す道具（承認カード・報告・検証・振り分け） |
| `providers/` | Claude（Agent SDK）・Muse Code（SDK）・ACP対応CLIの起動 |

会話の台帳側は `worker/src/chat.js`。

### ドキュメント・試験
- `docs/常駐サーバー.md`: 導入・本番反映・戻し方・限界・未確認事項
- `docs/管理API連携とセットアップ手順.md`: 新規GASセットアップ、管理API側への最小連携追記、テストデプロイ条件、1手順ロールバック手順
- `docs/Cloudflare移行手順.md`: 移行・件数照合・切り替え・切り戻し・速さの比較・未確認事項
- `tests/version_test.js`: 版番号4ファイル整合チェック
- `tests/work_layer_test.js`: API・防御・連携・認証の自動試験（全件架空データ）
- `tests/work_layer_e2e_test.js`: 実 Chrome CDP による E2E 試験（390px / 1280px・全画面・実クリック操作・XSS遮断）

---

## テスト実行方法

```bash
node tests/version_test.js
node tests/work_layer_test.js
node tests/work_layer_e2e_test.js
node tests/work_layer_ui_v2_e2e_test.js
node tests/work_layer_speed_group_e2e_test.js
```

Cloudflare版（Node 22.13以降。先に `cd worker && npm ci`）：

```bash
WK_BACKEND=worker node tests/work_layer_test.js   # GAS版と同じ試験をCloudflare版へ
node tests/worker_engine_test.js                  # 受領・差分・移行・照合・書き戻し
node tests/worker_e2e_test.js                     # 実行環境workerd＋実Chrome
node tests/ai_wait_test.js                        # 送信→担当AIの考え中表示（見張りの部品つき）
node tests/gate_test.mjs                          # 操作の分類
node tests/agent_server_test.js                   # 常駐サーバーの通し（先に cd agent-server && npm ci）
node tests/chat_ui_e2e_test.js                    # 会話画面の通し（同上）
node tests/bench_compare.js                       # 移行前後の速さの比較（数分）
```

## セキュリティ・プライバシー原則
- 公開リポジトリ・ログに秘密鍵・個人情報・実スプレッドシートID・実Drive IDを一切含めない。
- AI経路では生個人情報を一切送信・保存せず、検知時は即座に全体停止する（個人情報を含む実送信は本人が直接実行し `wk_done` で完了）。
- 機械層GAS（#064）・既存承認処理の中身は変更しない。
