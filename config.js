var APP_VERSION = 'v9';
window.APP_CONFIG = {
  // 接続先の切り替えはこの1行だけ: 'gas'（従来のGAS＋スプレッドシート） / 'worker'（Cloudflare版の台帳）
  // 戻すときは 'gas' に戻す。手順は docs/Cloudflare移行手順.md（台帳の書き戻しを忘れないこと）
  BACKEND: 'worker',
  API_URL: 'https://script.google.com/macros/s/AKfycbz1t7WwOw_wRMdzrLf1XGiKYGV59iYvqhLS4d3zodVDS_dEL8B26l0PeEaS3MYGDF824A/exec',
  // Cloudflare版API（work-layer-api）のURL。デプロイ後に実際のURLと一致するか確かめる
  WORKER_URL: 'https://work-layer-api.scrambledegg0141.workers.dev',
  CLIENT_ID: '1013596543182-2eb9993bmeap28i1k4lo65rrchccvkbq.apps.googleusercontent.com',
  // GAS接続時だけ使う: Cloudflare中継（work-layer-relay）のURL（空欄時は /events ポーリング無効。トークン等の秘密値は置かない）
  RELAY_URL: 'https://work-layer-relay.scrambledegg0141.workers.dev',
  EVENTS_POLL_MS: 4000
};
