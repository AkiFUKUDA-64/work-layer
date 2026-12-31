"""作業層の常駐接続（見張り用）。担当の依頼が割り当てられた瞬間に受け取る。追加インストール不要（Python 3.9以降の標準機能だけ）。

見張り（work_layer_watch.py）の「一定時間ごとに wk_next を呼ぶ」部分を、次の形に置き換える:

    import work_layer_ws as wl
    for item in wl.new_items():                    # 届くまで待ち、届いたら即座に1件返す
        wl.progress(item["id"], "起動しました")     # 画面の「考え中」の下に出る（任意）
        launch(item)                               # いままでの起動処理。終わるまで待たずに戻すこと

環境変数: WORK_API（Cloudflare版のURL） / WORK_AI（例: ムニン） / WORK_KEY（AI鍵。コードには書かない）
単体でも使える: python work_layer_ws.py 起動コマンド 引数…   → 1件ごとに起動し、依頼をJSONで標準入力へ渡す

作業開始（wk_next の start: true）はここでは呼ばない。起動されたAIと二重に呼ぶと「同一依頼の2回開始」で単位が停止するため。
"""
import base64
import hashlib
import http.client
import json
import os
import queue
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

PING_SEC = 25
PONG_WAIT_SEC = 10
BACKOFF_SEC = (0.2, 0.5, 1, 2, 5, 10)


class AuthError(Exception):
    """AI鍵が正しくない（再接続しても直らない）"""


def _conf(api, ai, key):
    api, ai, key = api or os.environ.get("WORK_API"), ai or os.environ.get("WORK_AI"), key or os.environ.get("WORK_KEY")
    if not (api and ai and key):
        raise SystemExit("WORK_API / WORK_AI / WORK_KEY を環境変数で指定してください")
    return api.rstrip("/"), ai, key


def _log(text):
    print(time.strftime("%H:%M:%S ") + text, file=sys.stderr, flush=True)


# ---------- API呼び出し ----------

def call(action, params=None, api=None, ai=None, key=None):
    """APIを1回呼ぶ。通信が切れても同じ command_id で送り直すので、二重には実行されない"""
    api, ai, key = _conf(api, ai, key)
    body = json.dumps({"action": action, "ai": ai, "wkey": key, "params": params or {}, "command_id": uuid.uuid4().hex}).encode()
    for wait in (0.3, 1.2, None):
        try:
            req = urllib.request.Request(api + "/", body, {"Content-Type": "application/json", "User-Agent": "work-layer-watch"})
            with urllib.request.urlopen(req, timeout=20) as res:
                return json.loads(res.read())
        except (urllib.error.URLError, http.client.HTTPException, OSError):
            if wait is None:
                raise
            time.sleep(wait)


def progress(request_id, text, **conf):
    """画面へ途中経過を出す。失敗しても見張りは止めない"""
    try:
        r = call("wk_progress", {"request_id": request_id, "text": text}, **conf)
        if not r.get("ok"):
            _log("進捗を送れませんでした: " + str(r.get("code")))
        return r
    except Exception as e:  # noqa: BLE001
        _log("進捗を送れませんでした: " + type(e).__name__)
        return None


# ---------- WebSocket（必要な分だけ） ----------

class _Socket:
    def __init__(self, url):
        u = urllib.parse.urlsplit(url)
        tls = u.scheme == "https"
        port = u.port or (443 if tls else 80)
        proxy = urllib.request.getproxies().get(u.scheme)
        if proxy and urllib.request.proxy_bypass(u.hostname):
            proxy = None
        host, at = (urllib.parse.urlsplit(proxy).hostname, urllib.parse.urlsplit(proxy).port) if proxy else (u.hostname, port)
        conn = http.client.HTTPSConnection(host, at, timeout=15, context=ssl.create_default_context()) if tls else http.client.HTTPConnection(host, at, timeout=15)
        if proxy:
            conn.set_tunnel(u.hostname, port)
        conn.connect()
        self.conn, self.sock, self.lock, self.buf = conn, conn.sock, threading.Lock(), b""
        nonce = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((
            f"GET {u.path}/ws HTTP/1.1\r\nHost: {u.netloc}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"User-Agent: work-layer-watch\r\nSec-WebSocket-Key: {nonce}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        while b"\r\n\r\n" not in self.buf:
            self._more()
        head, self.buf = self.buf.split(b"\r\n\r\n", 1)
        accept = base64.b64encode(hashlib.sha1((nonce + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        if b" 101 " not in head.split(b"\r\n")[0] or accept not in head:
            raise ConnectionError("接続を受け付けてもらえませんでした: " + head.split(b"\r\n")[0].decode("latin-1"))

    def _more(self):
        chunk = self.sock.recv(65536)
        if not chunk:
            raise ConnectionError("切断されました")
        self.buf += chunk

    def _take(self, n):
        while len(self.buf) < n:
            self._more()
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send(self, text, op=1):
        data, mask = text if isinstance(text, bytes) else text.encode(), os.urandom(4)
        n = len(data)
        size = bytes([0x80 | n]) if n < 126 else (b"\xfe" + struct.pack("!H", n) if n < 65536 else b"\xff" + struct.pack("!Q", n))
        with self.lock:
            self.sock.sendall(bytes([0x80 | op]) + size + mask + bytes(b ^ mask[i & 3] for i, b in enumerate(data)))

    def recv(self):
        """次の文字メッセージ。相手が閉じたら AuthError か ConnectionError"""
        whole = b""
        while True:
            a, b = self._take(2)
            n = b & 127
            if n == 126:
                n = struct.unpack("!H", self._take(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._take(8))[0]
            data, op = self._take(n), a & 15
            if op == 8:
                code = struct.unpack("!H", data[:2])[0] if len(data) >= 2 else 0
                raise AuthError("AI鍵が正しくありません") if code == 4401 else ConnectionError(f"切断されました（{code}）")
            if op == 9:
                self.send(data, 10)
            elif op in (0, 1):
                whole += data
                if a & 128:
                    return whole.decode()

    def close(self):
        try:
            self.conn.close()
            self.sock.close()
        except OSError:
            pass


def _messages(api, auth, on_alive=None):
    """サーバーから届くメッセージを返し続ける。切れたら自動でつなぎ直し、直後に最新の全体を受け取る"""
    tries = 0
    while True:
        ws, done = None, threading.Event()
        try:
            ws = _Socket(api)
            ws.send(json.dumps({"type": "auth", **auth}))
            # 応答が PING_SEC + PONG_WAIT_SEC のあいだ何も無ければ切れたとみなす（スリープ復帰・回線切替）
            ws.sock.settimeout(PING_SEC + PONG_WAIT_SEC)

            def beat(s=ws, stop=done):
                while not stop.wait(PING_SEC):
                    try:
                        s.send("ping")
                    except OSError:
                        return
            threading.Thread(target=beat, daemon=True).start()
            while True:
                text = ws.recv()
                if on_alive:
                    on_alive()
                if text == "pong":
                    continue
                m = json.loads(text)
                tries = 0
                yield m
        except AuthError:
            raise
        except (OSError, http.client.HTTPException, ValueError) as e:
            wait = BACKOFF_SEC[min(tries, len(BACKOFF_SEC) - 1)]
            tries += 1
            _log(f"接続し直します（{type(e).__name__}、{wait}秒後）")
            time.sleep(wait)
        finally:
            done.set()
            if ws:
                ws.close()


def inboxes(api=None, ai=None, key=None):
    """1つのAIの受け箱。変わるたびに全体を返し続ける"""
    api, ai, key = _conf(api, ai, key)
    for m in _messages(api, {"ai": ai, "wkey": key}):
        if m.get("type") == "inbox":
            yield m


def watch_views(api, key, on_alive=None):
    """見張り専用（WORK_KEY_WATCH）。全AIの担当分・本人待ち・停止・承認待ちの全体を、変わるたびに返し続ける"""
    for m in _messages(api.rstrip("/"), {"watch": True, "wkey": key}, on_alive):
        if m.get("type") == "watch":
            yield m


def watch_note(api, key, item, delivered=False):
    """見張り専用。知らせ終えたことを記録する。delivered=True なら画面が「（担当AI）が考え中」に変わる。
    戻り値が False なら、知らせている間に状態が変わっている"""
    r = call("wk_watch_note", {"id": item["id"], "status": item.get("status"), "assignee": item.get("assignee"), "delivered": delivered}, api=api.rstrip("/"), ai="見張り", key=key)
    if not r.get("ok"):
        raise RuntimeError("見張りの記録に失敗: " + str(r.get("code")))
    return r["data"]["current"]


class Picker:
    """受け箱の全体から「いま起動すべき依頼」だけを1回ずつ取り出す"""

    def __init__(self):
        self.seen = set()

    def pick(self, items):
        # 作業開始済みは起動中とみなす。見張りの再起動で同じ依頼を二重に起動しないため
        ready = {(i["id"], i["status"], i["next_step"]): i for i in items if not (i["status"] == "作業中" and i["start_count"] >= 1)}
        fresh = [i for k, i in ready.items() if k not in self.seen]
        self.seen = set(ready)  # 受け箱から消えた依頼は忘れる。差し戻し・再開で戻ってきたらもう一度起動する
        return fresh


def new_items(api=None, ai=None, key=None):
    """新しく担当になった依頼を1件ずつ返し続ける（届くまで待つ）。複数のAIを見張るときはAIごとにスレッドを分ける"""
    conf = _conf(api, ai, key)
    q = queue.Queue()

    def receive():
        picker = Picker()
        try:
            for box in inboxes(*conf):
                for item in picker.pick(box.get("items") or []):
                    q.put(item)
        except Exception as e:  # noqa: BLE001
            q.put(e)
    threading.Thread(target=receive, daemon=True).start()
    while True:
        try:
            item = q.get(timeout=1)  # Windowsでも Ctrl+C が効くよう短く区切って待つ
        except queue.Empty:
            continue
        if isinstance(item, Exception):
            raise item
        yield item


if __name__ == "__main__":
    command = sys.argv[1:]
    try:
        for it in new_items():
            _log(f"依頼を受け取りました: {it['id']}（{it['unit_name']}）")
            line = json.dumps(it, ensure_ascii=False)
            if not command:
                print(line, flush=True)
                continue
            p = subprocess.Popen(command, stdin=subprocess.PIPE)
            p.stdin.write(line.encode())
            p.stdin.close()
            progress(it["id"], "起動しました")
    except AuthError as e:
        raise SystemExit(str(e))
    except KeyboardInterrupt:
        pass
