"""Altare /flight-alert route: alert delivery fallback for Flight Deck.

Why: ntfy anonymous publishing 429s from shared Cloudflare egress, and
MailChannels returned HTTP 401 (needs account + verified sending domain).
The Altare relay app already holds a working Telegram bot; this route adds
a dedicated, deduped Flight Deck alert path on top of it. It never mixes
with the quant bot/channel.

Deploy (Mystic gate, exact):
  1. In the Altare app `klank-printer-test`, append `handle_flight_alert`
     below into app.py and add to do_POST, before the /notify branch:
         if self.path == "/flight-alert":
             return handle_flight_alert(self)
  2. Set env FLIGHT_ALERT_SECRET=<new random secret> in the Altare app env
     (never paste it in chat). TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID already set.
  3. Restart the Altare app. Verify: POST /flight-alert with the Bearer
     secret and {"text":"test"} returns 200 and Telegram shows the message.
  4. On the Worker set OPTIONAL_ALERT_URL=<altare-app-url>/flight-alert and
     OPTIONAL_ALERT_AUTH=Bearer <same secret> as Worker secrets, then
     POST /alert-test/<ADMIN_SLUG> and confirm ok:true on the deck.
Until step 4, the deck keeps using its current alert channel.
"""
import hashlib
import hmac
import json
import os
import time

_seen = {}  # text-hash -> last sent epoch; dedupe identical alerts 30min


def handle_flight_alert(handler):
    secret = os.environ.get("FLIGHT_ALERT_SECRET", "")
    auth = handler.headers.get("Authorization", "")
    if not secret or not hmac.compare_digest(auth, "Bearer " + secret):
        return handler.send_json(403, {"error": "unauthorized"})
    try:
        data = json.loads(handler.rfile.read(
            int(handler.headers.get("Content-Length", 0))) or b"{}")
        text = str(data["text"])[:1000]
    except Exception:
        return handler.send_json(400, {"error": "bad body"})
    key = hashlib.sha256(text.encode()).hexdigest()
    now = time.time()
    if now - _seen.get(key, 0) < 1800:
        return handler.send_json(200, {"ok": True, "deduped": True})
    # tg() is the relay app's existing Telegram sender.
    code, _body = tg("sendMessage", {  # noqa: F821 - provided by host app.py
        "chat_id": os.environ["TELEGRAM_CHAT_ID"],
        "text": "🛫 Flight Deck: " + text,
    })
    if code == 200:
        _seen[key] = now
    return handler.send_json(code, {"ok": code == 200})
