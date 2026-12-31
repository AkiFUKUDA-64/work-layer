// 公開してよい値だけ（作業層APIのURLとOAuthクライアントID）。秘密鍵・トークン・メールアドレスは置かない。
var APP_VERSION = 'v1'; // version.json・sw.js の CACHE・?v= と合わせて上げる
window.APP_CONFIG = {
  // 新規 Apps Script プロジェクト「作業層API」のテスト／本番 /exec URL に差し替えて使う
  API_URL: 'https://script.google.com/macros/s/REPLACE_WITH_WORK_LAYER_API_EXEC_ID/exec',
  // 既存の公開 OAuth クライアントID（新OAuth権限・新クライアントは追加しない）
  CLIENT_ID: '1013596543182-2eb9993bmeap28i1k4lo65rrchccvkbq.apps.googleusercontent.com'
};
