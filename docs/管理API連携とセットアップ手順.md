# 作業層API セットアップ・管理API連携・戻し手順

この手順書は、独立アプリ「作業層」の裏側となる新規 Apps Script プロジェクト **「作業層API」** の構築方法と、管理API（旧: 一括管理API）との最小限の連携方法をまとめたものです。  
既存の機械層GAS（#064）・会議監視・集中ガード・掲示板・既存承認処理の中身は一切触りません。

---

## 1. 新規 Apps Script プロジェクト「作業層API」の作成

1. Google Apps Script で新規プロジェクト **「作業層API」** を作成する。
2. リポジトリの `gas/` 配下にある 10 ファイルを、それぞれ同名（拡張子 `.gs`）で作成して貼り付ける：
   - `定義`（`gas/定義.js`）
   - `認証`（`gas/認証.js`）
   - `台帳`（`gas/台帳.js`）
   - `通知`（`gas/通知.js`）
   - `記憶`（`gas/記憶.js`）
   - `承認`（`gas/承認.js`）
   - `依頼`（`gas/依頼.js`）
   - `連携`（`gas/連携.js`）
   - `移行`（`gas/移行.js`。Cloudflare版への移行用。`docs/Cloudflare移行手順.md`）
   - `API`（`gas/API.js`）
3. 「プロジェクトの設定」→「スクリプトプロパティ」に以下を設定する（**秘密値・Webhook URL・鍵はコードやリポジトリに絶対に書かず、スクリプトプロパティのみに設定**）：
   - `ALLOWED_EMAIL`: 本人のGoogleアカウントメールアドレス
   - `OAUTH_CLIENT_ID`: 既存ダッシュボードと同じ Google OAuth クライアントID（新OAuth権限・新クライアント不要）
   - `DISCORD_WEBHOOK_WORK_APPROVAL`: **承認通知専用** Discord Webhook URL（承認待ち・あなた待ち通知。未設定時は一般通知先へフォールバック）
   - `DISCORD_WEBHOOK_WORK_GENERAL`: **一般・停止・遅延通知用** Discord Webhook URL（全体停止・単位停止・会議停止・30分超振り分け待ち。未設定時は `DISCORD_WEBHOOK_KADAI` へフォールバック）
   - `DISCORD_WEBHOOK_KADAI`: （任意・既存フォールバック用）既存の Discord Webhook URL
   - `AI_FOLDER_ID`: （任意）Google Drive「AI管理」フォルダのID（未設定時は名前 `AI管理` で自動検索）
   - `WORK_DISCORD_PREFIX`: **テスト期間中のみ `[テスト]`** を設定（本番移行時に削除）
4. 初回初期化＆鍵発行（すべて引数なし関数をエディタから1回ずつ実行）：
   - `wkInit`（初回 Google 権限ダイアログを承認。スプレッドシート「作業層_台帳」5シート＋確定正本22単位＋Drive `AI管理/作業層/進捗/`・`記憶/索引.md` を自動生成）
   - 必要なAI鍵発行関数：`wkSetupAiKeyMunin`, `wkSetupAiKeyHugin`, `wkSetupAiKeyClaude`, `wkSetupAiKeyClaudeCode`, `wkSetupAiKeyGemini`, `wkSetupAiKeyAntigravity`, `wkSetupAiKeyGrok`（鍵本体はログに出ず末尾4文字のみ出力）
   - 管理APIと連携する場合は `wkSetupBridgeKey` を1回実行し、スクリプトプロパティ画面から生成された `KANRI_BRIDGE_KEY` を控える。
5. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」（実行: 自分、アクセス: 全員）で **テスト用 `/exec` URL** を発行する。

---

## 2. 管理API（旧: 一括管理API）との最小連携設計

作業層を別アプリに分けたことで、作業層PWAから管理側シートや `inbox` / `ops_view` を直接読めなくなります。  
責務分離を保ちつつ機械層GAS（#064）に一切触れずに連携するため、**管理API側に「専用連携鍵 `WORK_BRIDGE_KEY` による最小3アクション」だけ**を追加します。

### 許可する連携アクション（3種に厳格限定）
| アクション | 方向・権限 | 管理API側の処理 | 用途 |
|---|---|---|---|
| `bridge_ops_view` | **完全読み取り専用（書込ゼロ）** | `wkBridgeReadOpsView_()` で `ops_ledger.json` と `ops_observed.json` を直接読む（`OPS_VIEW_COUNTS` やキャッシュへの書き込みを一切行わない） | 作業層上部の「停止中の機械件数」表示 |
| `bridge_rules` | **読み取り専用** | 既存の `inbox()` 結果から `rules` 配列のみ抽出して返す（X投稿等は渡さない） | 作業層承認箱の「管理連携：ルール提案承認」一覧 |
| `bridge_rule_decide` | **既存処理への委譲のみ** | 既存の `ruleProposalDecide(params)` を中身変更なしで呼ぶ | 作業層承認箱からのルール提案 承認／却下 |

### セキュリティ境界
- 作業層API側（`gas/連携.js`）は `wk_bridge_ops` / `wk_bridge_rules` / `wk_bridge_rule_decide` を **本人ログイン済みセッションのみ許可**し、AI鍵（`WORK_KEY_*`）からの呼び出しは `gas/認証.js` で必ず拒否する。
- 本人セッション鍵は `WORK_SESSIONS` に **SHA-256 ハッシュのみ**を保存し、平文のセッション鍵は保存しない（緊急時は引数なし関数 `wkRevokeAllSessions` で全セッションを即時失効可能）。
- 管理API側は `body.bridge_key` を定数時間比較（SHA-256＋XOR）で検証し、上記3アクション以外はすべて拒否する（成績・メモ・会議・その他データには一切アクセス不可）。
- `bridge_ops_view` は `ACTIONS.ops_view({})`（`OPS_VIEW_COUNTS` への書き込み副作用あり）を呼ばず、Drive から `ops_ledger.json` と `ops_observed.json` の最小項目だけを読み取り専用で返す。
- 作業層API側で `KANRI_API_URL` / `KANRI_BRIDGE_KEY` が未設定でも、作業層単体（依頼・承認ゲート・停止・記憶グラフ・進捗更新）はエラーなく完全に動作する。

### 連携鍵の発行・ローテーション・失効手順
1. **発行**:
   - 作業層APIエディタで `wkSetupBridgeKey` を1回実行（`KANRI_BRIDGE_KEY` に64桁ランダム鍵を生成。ログには末尾4文字のみ出力）。
   - 作業層APIのスクリプトプロパティ画面から `KANRI_BRIDGE_KEY` の値をコピーし、管理APIのスクリプトプロパティ `WORK_BRIDGE_KEY` へ同じ値を登録する。
   - 作業層APIのスクリプトプロパティ `KANRI_API_URL` に管理APIの `/exec` URL を登録する。
2. **ローテーション（定期入れ替え／漏えい疑い時）**:
   - 作業層APIエディタで `wkRotateBridgeKey` を1回実行（`KANRI_BRIDGE_KEY` を新鍵へ更新）。
   - 新しい値を管理APIの `WORK_BRIDGE_KEY` へ反映する（反映完了まで一時的に未連携エラーとなるが、作業層単体機能には影響しない）。
3. **即時失効**:
   - 管理APIのスクリプトプロパティ `WORK_BRIDGE_KEY` を削除（これで管理側入口が即座に完全遮断される）。
   - 作業層APIエディタで `wkRevokeBridgeKey` を1回実行（`KANRI_BRIDGE_KEY` を削除し、画面が安全に「管理API未連携」状態へ戻る）。

### 管理API側の最小追記コード（`API.js` に追記・書き込みゼロの読み取り＋3アクション限定）

```js
// --- 作業層API からの最小連携入口（bridge_key 認証・3アクション限定） ---
function wkBridgeEq_(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length < 32 || a.length !== b.length) return false;
  var ha = sha256Hex_(a), hb = sha256Hex_(b), d = 0;
  for (var i = 0; i < ha.length; i++) d |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return d === 0;
}

// 書き込み一切なしの最小読み取り（OPS_VIEW_COUNTS・CacheService・シート・Drive へ一切書かない）
// 返す項目は機械稼働判定に必要な最小11項目のみ（note / roles / runner / diffs / unknown_heartbeats / 停止・廃止・手動案件は渡さない）
function wkBridgeReadJsonFile_(name) {
  var root = (typeof AI_FOLDER_ID !== 'undefined' && AI_FOLDER_ID)
    ? DriveApp.getFolderById(AI_FOLDER_ID)
    : DriveApp.getFoldersByName('AI管理').next();
  var it = root.getFilesByName(name);
  if (!it.hasNext()) return null;
  try { return JSON.parse(it.next().getBlob().getDataAsString('UTF-8')); } catch (e) { return null; }
}

function wkBridgeReadOpsView_() {
  var lg = wkBridgeReadJsonFile_('ops_ledger.json') || {};
  var obs = wkBridgeReadJsonFile_('ops_observed.json');
  var s = (lg.settings && typeof lg.settings === 'object') ? lg.settings : {};
  var runs = (obs && obs.runs && typeof obs.runs === 'object') ? obs.runs : {};
  var projects = Array.isArray(lg.projects) ? lg.projects : [];
  var items = [];
  for (var i = 0; i < projects.length; i++) {
    var p = projects[i];
    if (!p || !p.id) continue;
    if (p.id !== 'ops_observed' && (p.status !== '稼働' || p.kind === 'manual')) continue;
    var r = runs[p.id];
    items.push({
      project: {
        id: String(p.id),
        status: String(p.status || ''),
        kind: String(p.kind || ''),
        expected_interval_min: Number(p.expected_interval_min) || 0,
        max_pending_min: p.max_pending_min != null ? (Number(p.max_pending_min) || 0) : null
      },
      observed: r ? {
        last_run_at: r.last_run_at || null,
        source: r.source || '',
        ok: r.ok !== false,
        pending_since: r.pending_since || null
      } : null
    });
  }
  return {
    ledger: { rev: Number(lg.rev) || 0 },
    settings: {
      green_factor: Number(s.green_factor) || 2,
      late_factor: Number(s.late_factor) || 4
    },
    observed: obs ? { generated_at: obs.generated_at || null } : null,
    items: items
  };
}

// doPost 内、var sess = authCheck_(body.key); の直前に追記:
if (typeof body.bridge_key === 'string' && body.bridge_key) {
  var expectedBridge = PropertiesService.getScriptProperties().getProperty('WORK_BRIDGE_KEY') || '';
  if (!wkBridgeEq_(body.bridge_key, expectedBridge)) {
    return json_({ ok: false, error: 'invalid bridge_key' });
  }
  if (body.action === 'bridge_ops_view') {
    return json_({ ok: true, data: wkBridgeReadOpsView_() });
  }
  if (body.action === 'bridge_rules') {
    var ib = ACTIONS.inbox({});
    return json_({ ok: true, data: { rules: (ib && Array.isArray(ib.rules)) ? ib.rules : [] } });
  }
  if (body.action === 'bridge_rule_decide') {
    var p = body.params || {};
    return json_({ ok: true, data: ACTIONS.rule_proposal_decide({ id: p.id, yes: p.yes === true }) });
  }
  return json_({ ok: false, error: 'forbidden bridge action' });
}
```

---

## 3. テストデプロイ運用条件と本番反映前の必須確認項目（本人承認ゲート後）

自動試験は偽GASモック中心のため、**本人によるテストデプロイ承認後・本番反映前**に以下を実環境で確認してください。

### テストデプロイ運用条件
- **架空データのみ使用**: 実データ・実個人情報・実業務依頼は入れない。
- **Discord 通知**: テスト期間中は `WORK_DISCORD_PREFIX=[テスト]` を設定し、実 Discord に届く通知がテストであることを明示する。
- **管理連携ルール提案**: テスト中に承認箱へ表示された本物のルール提案ボタンは押さない（押すと管理側スプレッドシートへ書かれる）。

### 本番反映前の必須確認チェックリスト
1. **実 GAS 動作**:
   - `wkInit` 初回権限ダイアログ承認と、スプレッドシート「作業層_台帳」（5シート・22単位）・Drive `AI管理/作業層/` の実生成確認
   - 1000行超の書き込み（`wkEnsureRowCapacity_` による自動行拡張）
   - `=` 始まり・`100%` の文字列保存（数式化・数値化されないこと）
   - 同一承認カードへの同時 `wk_claim`（`LockService` で1回のみ成功・2回目 `ALREADY_USED`）
   - 管理API側既存タイマーへの無影響
2. **実 Discord 通知**:
   - `DISCORD_WEBHOOK_WORK_APPROVAL`（承認待ち・あなた待ち）と `DISCORD_WEBHOOK_WORK_GENERAL`（全体停止・単位停止・30分超振り分け待ち）が別チャンネルへ届くこと
   - テスト接頭辞 `[テスト]` が付くこと、および PII 検知時に生値が通知へ出ないこと
3. **実機確認**:
   - GitHub Pages 公開（またはローカル確認）後に **iPhone 実機** で Google ログイン・幅390pxの横はみ出しゼロ・下部4ボタン・詳細全画面・承認/停止/再開操作を確認すること
- **公開順**: 必ず **作業層API（GAS）→ 作業層PWA（`main` マージ／GitHub Pages有効化）** の順で実施する。なお GitHub Pages は管理アプリと同一生成元になるため OAuth クライアントの新規作成は不要（ローカル `http://localhost:8080` テスト時のみ一時登録し終了後に削除）。

---

## 4. 戻し方（1手順ロールバック＋完全撤回）

### 作業層側（完全独立のため既存システムへ影響ゼロ）
- **即時停止（1手順）**:
  - **GAS**: 「作業層API」→「デプロイを管理」→ テスト用 `/exec` デプロイをアーカイブ（無効化）。
  - **PWA**: `main` 未マージなら Draft PR を閉じるだけ。公開後なら `git revert <commit>` 1手順または GitHub Pages を無効化。
- **完全撤回**: 新規 Apps Script プロジェクト「作業層API」・Drive `AI管理/作業層/`（台帳含む）をゴミ箱へ移動。

### 管理API連携側（最小追記を戻す場合）
- **即時停止（1手順）**: 管理APIのスクリプトプロパティ `WORK_BRIDGE_KEY` を削除するだけで連携入口は即座に完全遮断されます（作業層API側は `wkRevokeBridgeKey` を実行）。
- **完全撤回**: 管理API `API.js` から追記した `bridge_key` ブロック（約25行）と `WORK_BRIDGE_KEY` プロパティを削除して保存・再デプロイ。
