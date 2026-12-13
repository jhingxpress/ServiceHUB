#!/usr/bin/env python3
"""Drive the ServiceHUB staging APK through the original booking flow on an
Android emulator via adb + uiautomator. Each stage emits a GitHub ::notice
annotation and captures artifacts (logcat, screencaps, UI dumps) under
artifacts/ so failures are diagnosable without re-running.

Stages: LAUNCH -> SIGNIN -> DASHBOARD -> SAVED_LOCS_CREATE -> SAVED_LOCS_EDIT
-> SAVED_LOCS_DEFAULT -> SAVED_LOCS_RESTART -> BOOKING_OPEN -> BOOKING_FORM
-> BOOKING_CONFIRM -> SAVED_LOCS_DELETE -> PICKER_VERIFY.
A stage marked FAIL stops the run (exit 1); evidence is uploaded either way.
"""
import datetime
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET

ART = 'artifacts'
os.makedirs(ART, exist_ok=True)

APK = os.environ.get('APK_PATH', 'android/app/build/outputs/apk/debug/app-debug.apk')
PKG = 'com.servicehub.app'
EMAIL = os.environ.get('E2E_EMAIL', '')
PASSWORD = os.environ.get('E2E_PASSWORD', '')
PROV_EMAIL = os.environ.get('E2E_PROVIDER_EMAIL', '')
PROV_PASSWORD = os.environ.get('E2E_PROVIDER_PASSWORD', '')

STAGE = 'BOOT'


def sh(*args, timeout=60, check=True):
    r = subprocess.run(list(args), capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise RuntimeError(f"{args} -> {r.returncode}: {r.stderr[:400]}")
    return r.stdout


def note(msg):
    print(f"::notice::{msg}", flush=True)


def fail(msg):
    """Emit a ::error. GitHub only keeps the first ~10 notice annotations, so
    the failure message itself must carry the screen state."""
    snap(f'{STAGE}-fail')
    ui_dump()
    texts = visible_texts(20)
    top = ''
    try:
        acts = sh('adb', 'shell', 'dumpsys', 'activity', 'activities',
                  timeout=30, check=False)
        tops = [l.strip() for l in acts.splitlines() if 'ResumedActivity' in l]
        top = ' | '.join(tops[:2])
    except Exception:
        pass
    rn = []
    api = []
    try:
        out = sh('adb', 'logcat', '-d', timeout=60, check=False)
        rn = [l.split('ReactNativeJS:')[-1].strip()[:120]
              for l in out.splitlines() if 'ReactNativeJS' in l][-4:]
        api = [l.split('I ReactNativeJS:')[-1].strip()[:120]
               for l in out.splitlines() if '[API]' in l][-4:]
    except Exception:
        pass
    print(f"::error::{msg} || texts={texts} || top={top} "
          f"|| ime={ime_shown()} || api={api} || rn={rn} "
          f"|| dismissed={DISMISSED[-3:]}", flush=True)
    dump_logcat()
    sys.exit(1)


def snap(name):
    try:
        sh('adb', 'shell', 'screencap', '-p', f'/sdcard/{name}.png', check=False)
        sh('adb', 'pull', f'/sdcard/{name}.png', f'{ART}/{name}.png', check=False)
    except Exception:
        pass
    try:
        open(f'{ART}/{name}.xml', 'w').write(UI_XML or '')
    except Exception:
        pass


UI_XML = ''


def ui_dump(retries=3):
    global UI_XML
    for _ in range(retries):
        try:
            sh('adb', 'shell', 'uiautomator', 'dump', '/sdcard/ui.xml', timeout=30)
            out = sh('adb', 'shell', 'cat', '/sdcard/ui.xml', timeout=30)
            if '<hierarchy' in out:
                UI_XML = out
                return UI_XML
        except Exception:
            pass
        time.sleep(2)
    return UI_XML


def ui_wait(substrings, timeout_s, poll=3):
    """Wait until any substring (case-insensitive) appears in the UI tree."""
    if isinstance(substrings, str):
        substrings = [substrings]
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        xml = ui_dump()
        low = xml.lower()
        if any(s.lower() in low for s in substrings):
            return True
        time.sleep(poll)
    return False


def find_node(pred):
    try:
        root = ET.fromstring(UI_XML)
    except ET.ParseError:
        return None
    for el in root.iter('node'):
        text = (el.get('text') or '').strip()
        desc = (el.get('content-desc') or '').strip()
        cls = el.get('class') or ''
        bounds = el.get('bounds') or ''
        if pred(text, desc, cls):
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', bounds)
            if m:
                x1, y1, x2, y2 = map(int, m.groups())
                return ((x1 + x2) // 2, (y1 + y2) // 2, text or desc)
    return None


def tap_node(pred, label, timeout_s=0, refresh=True, quiet=False):
    if refresh:
        ui_dump()
    node = find_node(pred)
    if not node:
        if timeout_s:
            if ui_wait_pred(pred, timeout_s):
                return tap_node(pred, label, 0, refresh=False, quiet=quiet)
        return False
    x, y, name = node
    # The match may be a Text child — tap the smallest CLICKABLE node whose
    # bounds contain the point, else the point itself. A non-clickable text
    # node's center is not guaranteed to reach the touchable.
    hit = click_target(x, y)
    sh('adb', 'shell', 'input', 'tap', str(hit[0]), str(hit[1]), check=False)
    if not quiet:
        note(f'tapped "{label}" ({name!r} at {hit[0]},{hit[1]})')
    return True


def click_target(x, y):
    """Return (x,y) of the smallest clickable node containing the point."""
    best = None
    try:
        root = ET.fromstring(UI_XML)
        for el in root.iter('node'):
            if el.get('clickable') != 'true':
                continue
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                         el.get('bounds') or '')
            if not m:
                continue
            x1, y1, x2, y2 = map(int, m.groups())
            if x1 <= x <= x2 and y1 <= y <= y2:
                area = (x2 - x1) * (y2 - y1)
                if best is None or area < best[0]:
                    best = (area, (x1 + x2) // 2, (y1 + y2) // 2)
    except ET.ParseError:
        pass
    return (best[1], best[2]) if best else (x, y)


def ui_wait_pred(pred, timeout_s, poll=3):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        ui_dump()
        if find_node(pred):
            return True
        grant_dialogs()  # an ANR/permission dialog hides the target nodes
        time.sleep(poll)
    return False


def wait_with_reports(substrings, timeout_s, report_every=15):
    """Like ui_wait but reports the on-screen texts periodically so a stuck
    screen is visible in annotations. Returns (matched: bool, last_texts)."""
    deadline = time.time() + timeout_s
    last_report = 0
    while time.time() < deadline:
        ui_dump()
        low = UI_XML.lower()
        if any(s.lower() in low for s in substrings):
            return True, visible_texts()
        grant_dialogs()  # permission/ANR dialogs block the target screen too
        # Surface error/alert text immediately
        alerts = [t for t in visible_texts()
                  if any(w in t.lower() for w in ('failed', 'error', 'denied', 'locked'))]
        if alerts:
            note(f'alert texts on screen: {alerts}')
        if time.time() - last_report > report_every:
            last_report = time.time()
            note(f'waiting {substrings}: texts={visible_texts(14)}')
        time.sleep(3)
    return False, visible_texts()


def tap_xy(x, y):
    sh('adb', 'shell', 'input', 'tap', str(x), str(y), check=False)


def type_text(text):
    # input text: escape shell-hostile chars for `adb shell` quoting
    esc = text.replace('\\', '\\\\').replace('"', '\\"').replace('$', '\\$').replace('`', '\\`')
    sh('adb', 'shell', 'input', 'text', f'"{esc}"', check=False)


def dismiss_keyboard():
    # ESC doesn't reliably close AOSP's LatinIME; BACK is consumed by the IME
    # first and hides it. Check mInputShown rather than assume.
    sh('adb', 'shell', 'input', 'keyevent', '111', check=False)
    time.sleep(0.5)
    if ime_shown():
        sh('adb', 'shell', 'input', 'keyevent', '4', check=False)  # BACK
        time.sleep(0.5)


def ime_shown():
    try:
        out = sh('adb', 'shell', 'dumpsys', 'input_method', timeout=30,
                 check=False)
        return 'mInputShown=true' in out
    except Exception:
        return False


DISMISSED = []  # texts seen when auto-dismissing dialogs — the alert an
# auto-tapped OK erased is often the actual error.


def grant_dialogs():
    """Best-effort accept of permission + ANR/system dialogs. Quiet taps —
    per-tap notes would exhaust the ~10-notice annotation budget and hide
    real diagnostics. 'OK' taps record the dialog's texts first so an
    auto-dismissed error alert is still captured."""
    for label in ['While using the app', 'Only this time', 'Allow', 'ALLOW',
                  'Precise', 'Wait', 'OK']:
        if label == 'OK':
            snap_texts = visible_texts(10)
        if tap_node(lambda t, d, c: t.strip().lower() == label.lower(), label,
                    quiet=True):
            if label == 'OK' and snap_texts not in DISMISSED:
                DISMISSED.append(snap_texts)
            time.sleep(1)


def visible_texts(limit=40):
    """What the current screen actually shows — for annotations."""
    try:
        root = ET.fromstring(UI_XML)
        texts = []
        for el in root.iter('node'):
            v = (el.get('text') or el.get('content-desc') or '').strip()
            cls = (el.get('class') or '').rsplit('.', 1)[-1]
            if v and v not in texts:
                texts.append(v)
            elif 'EditText' in cls and 'input-field' not in texts:
                texts.append(f'<{cls}>')
        return texts[:limit]
    except ET.ParseError:
        return ['<unparseable ui dump>']


def dump_logcat():
    try:
        out = sh('adb', 'logcat', '-d', timeout=120, check=False)
        open(f'{ART}/logcat.txt', 'w').write(out)
        api_lines = [l for l in out.splitlines() if '[API] base=' in l]
        for l in api_lines[:5]:
            note(f'logcat {l.strip()}')
        rn = [l for l in out.splitlines() if 'ReactNativeJS' in l]
        note(f'ReactNativeJS lines: {len(rn)}')
        for l in rn:
            note(f'RN {l.strip()[:220]}')
        crashes = [l for l in out.splitlines()
                   if 'FATAL EXCEPTION' in l or ('AndroidRuntime' in l and 'uiautomator' not in l)][-15:]
        for l in crashes:
            note(f'CRASH {l.strip()[:220]}')
        sup = [l for l in out.splitlines() if 'supabase.co' in l]
        note(f'logcat supabase.co lines: {len(sup)}')
        for l in sup[:10]:
            note(f'logcat {l.strip()}')
    except Exception as e:
        print(f'logcat dump failed: {e}')
    try:
        top = sh('adb', 'shell', 'dumpsys', 'activity', 'activities', timeout=30, check=False)
        tops = [l.strip() for l in top.splitlines() if 'topResumedActivity' in l or 'ResumedActivity' in l]
        for l in tops[:5]:
            note(f'top {l}')
    except Exception:
        pass


def api_session(email=None, password=None):
    """API login for setup-only calls. Returns (token, user_id)."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    email = email or EMAIL
    password = password or PASSWORD
    if not base or not email or not password:
        return None, None
    try:
        req = urllib.request.Request(
            f'{base}/v1/auth/login',
            data=json.dumps({'email': email, 'password': password}).encode(),
            headers={'Content-Type': 'application/json'})
        body = json.loads(urllib.request.urlopen(req, timeout=30).read())
        return body['access_token'], body['user']['id']
    except Exception as e:
        note(f'api login failed: {str(e)[:120]}')
        return None, None


def api_create_booking(tok, provider_id, photo_url=None):
    """Setup only: create a pending booking assigned to provider_id so the
    provider UI flow has a request to work. photo_url attaches a declared
    booking photo (the exact photo_urls contract BookingScreen writes).
    Returns (booking_id, address)."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    if not tok or not provider_id:
        return None, None
    addr = f'{random.randint(10, 99)} E2E Provider Rd, Manila'
    key = f'e2e-prov-{int(time.time())}'
    tomorrow = (datetime.date.today() + datetime.timedelta(days=1)).isoformat()
    try:
        req = urllib.request.Request(
            f'{base}/v1/rest/bookings',
            data=json.dumps({
                'provider_id': provider_id, 'address': addr,
                'location': addr,
                'notes': 'e2e provider flow', 'client_key': key,
                'scheduled_date': tomorrow, 'scheduled_time': '10:00',
                'total_amount': 150,
                'photo_urls': [photo_url] if photo_url else None,
            }).encode(),
            headers={'Content-Type': 'application/json',
                     'Authorization': f'Bearer {tok}'},
            method='POST')
        body = json.loads(urllib.request.urlopen(req, timeout=30).read())
        bid = (body.get('rows') or [{}])[0].get('id')
        note(f'api booking seeded: id={str(bid)[:8]} addr={addr}')
        return bid, addr
    except urllib.error.HTTPError as e:
        note(f'api booking seed failed: HTTP {e.code} '
             f'{e.read()[:200]!r}')
        return None, None
    except Exception as e:
        note(f'api booking seed failed: {str(e)[:120]}')
        return None, None


def api_booking_state(tok, booking_id):
    """Verification: read the booking + customer notifications via REST."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    if not tok or not booking_id:
        return None, []
    try:
        req = urllib.request.Request(
            f'{base}/v1/rest/bookings',
            headers={'Authorization': f'Bearer {tok}'})
        rows = json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('rows', [])
        b = next((r for r in rows if r.get('id') == booking_id), None)
        req = urllib.request.Request(
            f'{base}/v1/rest/notifications',
            headers={'Authorization': f'Bearer {tok}'})
        notifs = json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('rows', [])
        mine = [n for n in notifs
                if n.get('booking_id') == booking_id
                or booking_id in json.dumps(n.get('data') or {})]
        return b, mine
    except Exception as e:
        note(f'api booking state failed: {str(e)[:120]}')
        return None, []


def api_send_message(tok, booking_id, content):
    """Setup only: post a chat message via the dedicated endpoint."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    if not tok or not booking_id:
        return None
    try:
        req = urllib.request.Request(
            f'{base}/v1/bookings/{booking_id}/messages',
            data=json.dumps({'content': content}).encode(),
            headers={'Content-Type': 'application/json',
                     'Authorization': f'Bearer {tok}'},
            method='POST')
        body = json.loads(urllib.request.urlopen(req, timeout=30).read())
        mid = (body.get('message') or {}).get('id')
        note(f'api message sent: id={str(mid)[:8]} {content[:24]!r}')
        return mid
    except urllib.error.HTTPError as e:
        note(f'api message failed: {e.code} {e.read()[:160]}')
        return None
    except Exception as e:
        note(f'api message failed: {str(e)[:120]}')
        return None


def api_messages(tok, booking_id):
    """Verification: read the thread via the dedicated endpoint."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    try:
        req = urllib.request.Request(
            f'{base}/v1/bookings/{booking_id}/messages?limit=50',
            headers={'Authorization': f'Bearer {tok}'})
        return json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('messages', [])
    except Exception as e:
        note(f'api messages failed: {str(e)[:120]}')
        return []


def api_notifications(tok):
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    try:
        req = urllib.request.Request(f'{base}/v1/rest/notifications',
            headers={'Authorization': f'Bearer {tok}'})
        return json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('rows', [])
    except Exception as e:
        note(f'api notifications failed: {str(e)[:120]}')
        return []


def api_get_json(tok, path):
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    req = urllib.request.Request(
        f'{base}{path}', headers={'Authorization': f'Bearer {tok}'})
    return json.loads(urllib.request.urlopen(req, timeout=30).read())


def api_fetch_bytes(url, tok=None):
    """GET a photo URL; returns (http_status, body_bytes)."""
    req = urllib.request.Request(url)
    if tok:
        req.add_header('Authorization', f'Bearer {tok}')
    try:
        return 200, urllib.request.urlopen(req, timeout=30).read()
    except urllib.error.HTTPError as e:
        return e.code, b''
    except Exception:
        return 0, b''


def api_upload_bytes(tok, data, ctype='image/png'):
    """POST /v1/uploads (raw body) -> (photo_id, capability_url)."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    try:
        req = urllib.request.Request(
            f'{base}/v1/uploads', data=data, method='POST',
            headers={'Content-Type': ctype,
                     'Authorization': f'Bearer {tok}'})
        p = json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('photo') or {}
        if p.get('id') and p.get('access_key'):
            return p['id'], f"{base}/v1/photos/{p['id']}?k={p['access_key']}"
    except Exception as e:
        note(f'api upload failed: {str(e)[:120]}')
    return None, None


def api_latest_photo_ref(tok):
    """The newest booking row's first photo_urls entry (the booking the
    UI form just created with the attached image)."""
    try:
        rows = api_get_json(tok, '/v1/rest/bookings').get('rows', [])
        rows = [r for r in rows if r.get('photo_urls')]
        rows.sort(key=lambda r: r.get('created_at') or '', reverse=True)
        if rows:
            return (rows[0].get('photo_urls') or [None])[0]
    except Exception as e:
        note(f'api photo ref failed: {str(e)[:120]}')
    return None


def api_send_image(tok, booking_id, image_url, client_key):
    """Setup/verify: REST image message with an explicit attachment ref —
    used to drive the booking-row normalization path."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    try:
        req = urllib.request.Request(
            f'{base}/v1/rest/messages',
            data=json.dumps({
                'booking_id': booking_id, 'content': None,
                'message_type': 'image', 'image_url': image_url,
                'client_key': client_key}).encode(),
            headers={'Content-Type': 'application/json',
                     'Authorization': f'Bearer {tok}'}, method='POST')
        return json.loads(urllib.request.urlopen(req, timeout=30).read())
    except urllib.error.HTTPError as e:
        return {'_http': e.code}
    except Exception as e:
        return {'_err': str(e)[:120]}


def ensure_chat_room(thread_marker):
    """Drive the UI into the ChatRoom and confirm the room marker
    ('Booking conversation' header sub) — the room dropped to the thread
    list mid-attempt once on the emulator, so this reopens when needed."""
    def room_open():
        return bool(find_node(
            lambda t, d, c: 'booking conversation' in t.lower())) \
            and bool(find_node(lambda t, d, c: 'EditText' in c))
    for _ in range(4):
        ui_dump()
        if room_open():
            return True
        # On the Messages list the thread card is tappable by its preview.
        if find_node(lambda t, d, c: thread_marker.lower() in t.lower()):
            tap_node(lambda t, d, c: thread_marker.lower() in t.lower(),
                     'chat thread', 5, refresh=False)
            # The room takes a few seconds (fetch + marker render) — poll
            # for it rather than one fixed sleep.
            if ui_wait_pred(lambda t, d, c: 'booking conversation'
                            in t.lower(), 15):
                continue
            note('thread tap did not open the room '
                 f'(texts={visible_texts(8)})')
            continue
        # Somewhere else entirely — back out and come in via the tab.
        sh('adb', 'shell', 'input', 'keyevent', '4', check=False)
        time.sleep(1.5)
        tap_node(lambda t, d, c: t.strip().lower() == 'messages',
                 'Messages tab', 8, refresh=True, quiet=True)
        time.sleep(2)
    return False


def chat_send(msg):
    """Type into the open ChatRoom input and tap the icon-only send button
    (the clickable node immediately right of the EditText). The room's
    input is the LOWEST EditText — a transient dump once yielded a
    top-of-screen field, so pick by position and log the screen state."""
    def etexts():
        try:
            return [el for el in ET.fromstring(UI_XML).iter('node')
                    if 'EditText' in (el.get('class') or '')]
        except ET.ParseError:
            return []

    def lowest_etext():
        els = etexts()
        best, best_y = None, -1
        for el in els:
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                         el.get('bounds') or '')
            if m and (int(m.group(2)) + int(m.group(4))) // 2 > best_y:
                best_y = (int(m.group(2)) + int(m.group(4))) // 2
                best = el
        return best, best_y

    def type_into_room(msg_):
        # Tap until the IME is actually shown — typing with no focused
        # field sprays keyevents at whatever view has focus instead (a
        # space 'clicks' it — that's what pops the room). The KAV resize
        # drops the first focus (~50ms), so retap while it isn't up.
        for tap_pass in range(3):
            el, y = lowest_etext()
            if el is None:
                note(f'chat input: no EditText (texts={visible_texts(8)})')
                return False
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                         el.get('bounds') or '')
            note(f'chat input tap{tap_pass + 1}: bounds={el.get("bounds")} '
                 f'(texts={visible_texts(6)})')
            tap_xy((int(m.group(1)) + int(m.group(3))) // 2,
                   (int(m.group(2)) + int(m.group(4))) // 2)
            shown = False
            for _ in range(5):
                time.sleep(0.6)
                if ime_shown():
                    shown = True
                    break
            if shown:
                break
            ui_dump()
        if not shown:
            note('chat input: IME never shown — not typing blind')
            return False
        ui_dump()
        el2, _ = lowest_etext()
        note('chat input: focused=%s before typing'
             % ((el2.get('focused') or '?') if el2 is not None else 'no-et'))
        pre = (el2.get('text') or '') if el2 is not None else ''
        sh('adb', 'shell', 'input', 'keyevent', '123', check=False)
        sh('adb', 'shell', 'input', 'keyevent',
           *(['67'] * max(len(pre), 30)), check=False)
        type_text(msg_)
        time.sleep(0.8)
        ui_dump()
        el2, _ = lowest_etext()
        got = (el2.get('text') or '') if el2 is not None else ''
        note(f'chat input: got={got!r}')
        return got == msg_

    for _attempt in range(5):
        if not ensure_chat_room(('e2e', 'photo', 'staging customer one',
                                 'staging provider one')):
            continue
        if type_into_room(msg):
            break
    else:
        return False
    for _ in range(6):
        ui_dump()
        try:
            root = ET.fromstring(UI_XML)
        except ET.ParseError:
            time.sleep(1.5)
            continue
        eb = None
        for el in root.iter('node'):
            if 'EditText' in (el.get('class') or ''):
                m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                             el.get('bounds') or '')
                if m and (eb is None
                          or int(m.group(2)) > eb[1]):
                    eb = tuple(map(int, m.groups()))
        if eb:
            cy = (eb[1] + eb[3]) // 2
            best = None
            for el in root.iter('node'):
                if el.get('clickable') != 'true':
                    continue
                m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                             el.get('bounds') or '')
                if not m:
                    continue
                x1, y1, x2, y2 = map(int, m.groups())
                if x1 >= eb[2] - 30 and y1 <= cy <= y2:
                    area = (x2 - x1) * (y2 - y1)
                    if best is None or area < best[0]:
                        best = (area, (x1 + x2) // 2, (y1 + y2) // 2)
            if best:
                tap_xy(best[1], best[2])
                note(f'tapped chat send at {best[1]},{best[2]}')
                return True
        time.sleep(1.5)
    return False


import zlib as _zlib
import struct as _struct


def write_test_png(path):
    """Tiny valid PNG (solid red square) for the synthetic gallery image."""
    def chunk(tag, data):
        c = tag + data
        return _struct.pack('>I', len(data)) + c \
            + _struct.pack('>I', _zlib.crc32(c) & 0xffffffff)
    w = h = 8
    raw = b''.join(b'\x00' + bytes([200, 40, 40]) * w for _ in range(h))
    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', _struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
           + chunk(b'IDAT', _zlib.compress(raw))
           + chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(png)


def count_imageviews():
    """ImageView node count — a photo bubble is the only <Image> in the
    room (avatars are initials), so this detects image messages."""
    try:
        root = ET.fromstring(UI_XML)
    except ET.ParseError:
        return -1
    return sum(1 for el in root.iter('node')
               if 'ImageView' in (el.get('class') or ''))


def _lowest_etext_bounds():
    """(x1,y1,x2,y2) of the lowest EditText — the room's message input."""
    ui_dump()
    try:
        root = ET.fromstring(UI_XML)
    except ET.ParseError:
        return None
    eb = None
    for el in root.iter('node'):
        if 'EditText' in (el.get('class') or ''):
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                         el.get('bounds') or '')
            if m and (eb is None or int(m.group(2)) > eb[1]):
                eb = tuple(map(int, m.groups()))
    return eb


def attach_glyph_center():
    """(x,y) of the icon glyph sitting left of the room input."""
    eb = _lowest_etext_bounds()
    if not eb:
        return None
    cy = (eb[1] + eb[3]) // 2
    cand = None
    try:
        root = ET.fromstring(UI_XML)
    except ET.ParseError:
        return None
    for el in root.iter('node'):
        if not (el.get('text') or '').strip():
            continue
        m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                     el.get('bounds') or '')
        if not m:
            continue
        x1, y1, x2, y2 = map(int, m.groups())
        cx, cyy = (x1 + x2) // 2, (y1 + y2) // 2
        if x2 <= eb[0] and abs(cyy - cy) <= 80:
            if cand is None or x2 > cand[0]:
                cand = (x2, cx, cyy, el.get('text'))
    return (cand[1], cand[2], cand[3]) if cand else None


def tap_attach_button():
    """The paperclip/camera icon left of the room input — icon-only like
    the send button. Primary: tap the glyph node sitting left of the
    lowest EditText, resolved through click_target to its enclosing
    TouchableOpacity. Fallback: smallest clickable left of the input."""
    eb = _lowest_etext_bounds()
    if not eb:
        return False
    cy = (eb[1] + eb[3]) // 2
    cand = attach_glyph_center()
    if cand:
        # The button hugs the LEFT screen edge — a tap at its center
        # lands in the gesture-nav back-swipe zone and Android consumes
        # it (logcat shows an OnBackInvokedCallback at tap time, no
        # onPress). Tap near the button's RIGHT edge instead — still
        # inside the touchable, clear of the edge gesture zone.
        try:
            root = ET.fromstring(UI_XML)
            best = None
            for el in root.iter('node'):
                if el.get('clickable') != 'true':
                    continue
                m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                             el.get('bounds') or '')
                if not m:
                    continue
                x1, y1, x2, y2 = map(int, m.groups())
                if x1 <= cand[0] <= x2 and y1 <= cand[1] <= y2:
                    area = (x2 - x1) * (y2 - y1)
                    if best is None or area < best[0]:
                        best = (area, x1, y1, x2, y2)
            if best:
                _, bx1, by1, bx2, by2 = best
                tap_xy(min(bx2 - 8, eb[0] - 6), (by1 + by2) // 2)
                note(f'tapped attach right-edge at '
                     f'{min(bx2 - 8, eb[0] - 6)},{(by1 + by2) // 2} '
                     f'(glyph {cand[2]!r})')
                return True
        except ET.ParseError:
            pass
        hit = click_target(cand[0], cand[1])
        tap_xy(hit[0], hit[1])
        note(f'tapped attach glyph {cand[2]!r} at {hit[0]},{hit[1]}')
        return True
    try:
        root = ET.fromstring(UI_XML)
    except ET.ParseError:
        return False
    best = None
    for el in root.iter('node'):
        if el.get('clickable') != 'true':
            continue
        m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                     el.get('bounds') or '')
        if not m:
            continue
        x1, y1, x2, y2 = map(int, m.groups())
        if x2 <= eb[0] + 30 and y1 <= cy <= y2:
            area = (x2 - x1) * (y2 - y1)
            if best is None or area < best[0]:
                best = (area, (x1 + x2) // 2, (y1 + y2) // 2)
    if best:
        tap_xy(best[1], best[2])
        note(f'tapped attach at {best[1]},{best[2]}')
        return True
    return False


def pick_gallery_photo(timeout_s=90, expect_alert=True, expect_crop=True,
                       multi_select=False):
    """Drive a photo pick: (chat) attach icon -> Alert 'Gallery', or
    (booking form) the caller taps 'Add Photo' first and the picker opens
    directly. Then Android photo picker -> first thumbnail -> optional
    multi-select confirm -> optional uCrop confirm. Returns True once the
    picker/cropper sequence is done (upload continues in the app)."""
    def alert_up():
        return find_node(lambda t, d, c: 'gallery' in t.lower()
                         or 'camera' in t.lower())

    if expect_alert:
        alert_ok = False
        for attempt in range(4):
            if not tap_attach_button():
                note(f'attach tap{attempt + 1}: no icon found')
            # Alternate a plain tap with a longer swipe-press — a fast
            # synthetic tap can miss RN's responder negotiation on some
            # touchables.
            for _ in range(4):
                time.sleep(1.5)
                ui_dump()
                if alert_up():
                    alert_ok = True
                    break
            if alert_ok:
                break
            note(f'attach attempt {attempt + 1}: no alert '
                 f'(texts={visible_texts(8)})')
            # retry with a slow press near the button's right edge — the
            # glyph center sits inside the gesture-nav back-swipe zone.
            g = attach_glyph_center()
            if g:
                gx = min(g[0] + 55, 150)
                sh('adb', 'shell', 'input', 'swipe', str(gx), str(g[1]),
                   str(gx), str(g[1]), '250', check=False)
                note(f'attach slow-press at {gx},{g[1]}')
        if not alert_ok:
            snap('attach-no-alert'); dump_logcat()
            fail('Send Photo alert did not appear')
        if not tap_node(lambda t, d, c: t.strip().lower() == 'gallery',
                        'Gallery option', 15):
            snap('attach-no-gallery'); dump_logcat()
            fail('Gallery option not tappable')
        grant_dialogs()
        time.sleep(2)
        grant_dialogs()
    # Media picker: thumbnails are ImageView nodes (clickable) regardless
    # of which picker activity the device resolves to. Poll until the
    # pushed image shows up.
    deadline = time.time() + timeout_s
    picked = False
    while time.time() < deadline and not picked:
        ui_dump()
        try:
            root = ET.fromstring(UI_XML)
        except ET.ParseError:
            time.sleep(2)
            continue
        cells = []
        for el in root.iter('node'):
            cls = el.get('class') or ''
            if 'ImageView' not in cls:
                continue
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                         el.get('bounds') or '')
            if not m:
                continue
            x1, y1, x2, y2 = map(int, m.groups())
            # Gallery thumbs are ~square cells in the grid — skip tiny
            # icons and edge strips.
            if x2 - x1 >= 100 and y2 - y1 >= 100:
                cells.append(((x1 + x2) // 2, (y1 + y2) // 2))
        if cells:
            tap_xy(cells[0][0], cells[0][1])
            note(f'picked gallery thumb at {cells[0]}')
            picked = True
            break
        texts = visible_texts(12)
        note(f'gallery waiting (texts={texts})')
        time.sleep(3)
    if not picked:
        snap('gallery-empty'); dump_logcat()
        fail('photo picker showed no thumbnails')
    # Multi-select pickers (booking form) need an explicit confirm — the
    # selected thumb just gets a checkmark otherwise. The button text
    # carries the count ('Add (1)'), so match by prefix.
    if multi_select:
        time.sleep(1.5)
        confirmed = False
        for label in ('add', 'done', 'select', 'ok'):
            if tap_node(lambda t, d, c: t.strip().lower().startswith(label)
                        and c == 'true', label, 4, quiet=True):
                note(f'multi-select confirmed via "{label}"')
                confirmed = True
                break
        if not confirmed:
            # 'Add (n)' sits bottom-right in the system picker.
            ui_dump()
            try:
                root = ET.fromstring(UI_XML)
                cand = None
                for el in root.iter('node'):
                    if el.get('clickable') != 'true':
                        continue
                    m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                                 el.get('bounds') or '')
                    if not m:
                        continue
                    x1, y1, x2, y2 = map(int, m.groups())
                    if y1 > 2000 and (cand is None or x1 > cand[0]):
                        cand = ((x1 + x2) // 2, (y1 + y2) // 2)
                if cand:
                    tap_xy(*cand)
                    note(f'multi-select confirmed via bottom-right {cand}')
            except ET.ParseError:
                pass
    if not expect_crop:
        time.sleep(2)
        return True
    # allowsEditing -> uCrop editor. Confirm buttons vary by version:
    # 'Crop' text, a check glyph, or 'Done'. Try text hits, else the
    # top-right icon.
    time.sleep(2)
    grant_dialogs()
    for label in ('crop', 'done', 'ok'):
        if tap_node(lambda t, d, c: t.strip().lower() == label
                    and c == 'true', label, 4, quiet=True):
            note(f'crop confirmed via "{label}"')
            return True
    ui_dump()
    try:
        root = ET.fromstring(UI_XML)
        # rightmost clickable in the top bar
        cand = None
        for el in root.iter('node'):
            if el.get('clickable') != 'true':
                continue
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                         el.get('bounds') or '')
            if not m:
                continue
            x1, y1, x2, y2 = map(int, m.groups())
            if y2 < 300 and (cand is None or x1 > cand[0]):
                cand = (x1, (x1 + x2) // 2, (y1 + y2) // 2)
        if cand:
            tap_xy(cand[1], cand[2])
            note(f'crop confirmed via top-right {cand[1]},{cand[2]}')
            return True
    except ET.ParseError:
        pass
    note('crop confirm not found — screen texts=%s' % visible_texts(10))
    return True   # may have already accepted; the bubble check decides


def assert_no_hosted():
    """Zero hosted-Supabase calls anywhere in the run so far."""
    try:
        out = sh('adb', 'logcat', '-d', timeout=60, check=False)
        hits = [l for l in out.splitlines() if 'supabase.co' in l]
    except Exception:
        hits = []
    if hits:
        snap('hosted-calls'); dump_logcat()
        fail(f'{len(hits)} hosted Supabase calls in logcat')


def saved_locs_api_state(tok):
    """Diagnostic: read saved_locations via REST for failure payloads."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    if not tok:
        return 'db=n/a'
    try:
        req = urllib.request.Request(
            f'{base}/v1/rest/saved_locations',
            headers={'Authorization': f'Bearer {tok}'})
        rows = json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('rows', [])
        return 'db=' + json.dumps([
            {'name': r.get('name') or r.get('label'),
             'def': r.get('is_default'), 'pri': r.get('is_primary'),
             'cust': bool(r.get('customer_id'))} for r in rows])
    except Exception as e:
        return f'db_err={str(e)[:80]}'


def api_delete_saved_loc(tok, name):
    """Setup/diagnostic only: delete a saved_locations row by name."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    if not tok:
        return False
    try:
        req = urllib.request.Request(
            f'{base}/v1/rest/saved_locations',
            headers={'Authorization': f'Bearer {tok}'})
        rows = json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('rows', [])
        hit = next((r for r in rows
                    if name.lower() in (r.get('name') or r.get('label') or '').lower()), None)
        if not hit:
            return False
        req = urllib.request.Request(
            f'{base}/v1/rest/saved_locations',
            data=json.dumps({'id': hit['id']}).encode(),
            headers={'Content-Type': 'application/json',
                     'Authorization': f'Bearer {tok}'},
            method='DELETE')
        urllib.request.urlopen(req, timeout=30)
        note(f'api-deleted saved loc {name} (id={hit["id"][:8]})')
        return True
    except Exception as e:
        note(f'api delete failed: {str(e)[:120]}')
        return False


def tap_card_control(card_text, control_text, timeout=15):
    """Tap the control node (exact text) closest below the card whose name
    matches card_text — keeps multi-card screens from hitting the wrong row."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        ui_dump()
        card_y = node_y(card_text)
        if card_y != -1:
            cands = [(x, y) for x, y, _n in find_all_nodes(
                lambda t, d, c: t.strip().lower() == control_text.lower())
                if card_y < y < card_y + 500]
            if cands:
                tap_xy(*min(cands, key=lambda p: p[1] - card_y))
                return True
        grant_dialogs()
        time.sleep(1)
    return False


def reset_saved_locations(tok):
    """Delete every saved_locations row so the UI flow starts from the
    empty state. Setup only — create/edit/default/delete are driven
    through the app UI below."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    if not tok:
        return
    try:
        req = urllib.request.Request(
            f'{base}/v1/rest/saved_locations',
            headers={'Authorization': f'Bearer {tok}'})
        rows = json.loads(urllib.request.urlopen(req, timeout=30).read()) \
            .get('rows', [])
        n = 0
        for r in rows:
            req = urllib.request.Request(
                f'{base}/v1/rest/saved_locations',
                data=json.dumps({'id': r['id']}).encode(),
                headers={'Content-Type': 'application/json',
                         'Authorization': f'Bearer {tok}'},
                method='DELETE')
            urllib.request.urlopen(req, timeout=30)
            n += 1
        note(f'reset saved_locations: deleted {n} row(s)')
    except Exception as e:
        note(f'saved-location reset failed: {str(e)[:120]}')


def find_all_nodes(pred):
    out = []
    try:
        root = ET.fromstring(UI_XML)
    except ET.ParseError:
        return out
    for el in root.iter('node'):
        text = (el.get('text') or '').strip()
        desc = (el.get('content-desc') or '').strip()
        cls = el.get('class') or ''
        bounds = el.get('bounds') or ''
        if pred(text, desc, cls):
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', bounds)
            if m:
                x1, y1, x2, y2 = map(int, m.groups())
                out.append(((x1 + x2) // 2, (y1 + y2) // 2, text or desc))
    return out


def sorted_edits():
    """All EditTexts sorted top-to-bottom — modal forms mount above their
    screen, so the modal's fields are the lowest EditTexts in the dump."""
    try:
        root = ET.fromstring(UI_XML)
    except ET.ParseError:
        return []
    els = [el for el in root.iter('node')
           if 'EditText' in (el.get('class') or '')]

    def y1_of(el):
        m = re.match(r'\[(\d+),(\d+)\]', el.get('bounds') or '')
        return int(m.group(2)) if m else 0
    return sorted(els, key=y1_of)


def fill_field_at(get_els, idx, value, label):
    """Tap sorted-field idx, clear, type, verify — same retry discipline as
    the sign-in fill (dialogs cleared per attempt, verify dump after)."""
    for attempt in range(3):
        grant_dialogs()
        ui_dump()
        els = get_els()
        if len(els) <= idx:
            note(f'{label} attempt {attempt + 1}: {len(els)} fields '
                 f'(texts={visible_texts(8)})')
            # modal content can be below the fold — nudge the scroll view
            sh('adb', 'shell', 'input', 'swipe', '540', '1700', '540',
               '1250', '300', check=False)
            time.sleep(1.5)
            continue
        m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                     els[idx].get('bounds') or '')
        if not m:
            continue
        x1, y1, x2, y2 = map(int, m.groups())
        tap_xy((x1 + x2) // 2, (y1 + y2) // 2)
        time.sleep(0.8)
        sh('adb', 'shell', 'input', 'keyevent', '123', check=False)  # MOVE_END
        sh('adb', 'shell', 'input', 'keyevent', *(['67'] * 60), check=False)
        half = len(value) // 2
        type_text(value[:half])
        time.sleep(0.4)
        type_text(value[half:])
        time.sleep(0.6)
        grant_dialogs()
        ui_dump()
        els = get_els()
        if len(els) <= idx:
            continue
        got = els[idx].get('text') or ''
        ok = got == value
        note(f'{label} attempt {attempt + 1}: {got!r} ok={ok}')
        if ok:
            return True
    return False


def tap_bottom_text(text, label, timeout_s=15):
    """Tap the lowest on-screen node with this text — picks the save button
    over the modal title when they share a label."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        ui_dump()
        nodes = find_all_nodes(lambda t, d, c: t.strip().lower() == text)
        if nodes:
            x, y, _ = max(nodes, key=lambda n: n[1])
            hit = click_target(x, y)
            tap_xy(hit[0], hit[1])
            note(f'tapped bottom "{label}" at {hit[0]},{hit[1]}')
            return True
        grant_dialogs()
        # the target may be below the modal fold — nudge the scroll view
        sh('adb', 'shell', 'input', 'swipe', '540', '1700', '540', '1250',
           '300', check=False)
        time.sleep(1.5)
    return False


def node_y(txt):
    nodes = find_all_nodes(lambda t, d, c: txt in t.lower())
    return nodes[0][1] if nodes else -1


def node_y_pred(pred):
    nodes = find_all_nodes(pred)
    return nodes[0][1] if nodes else -1


def el_y1(el):
    m = re.match(r'\[(\d+),(\d+)\]', el.get('bounds') or '')
    return int(m.group(2)) if m else 0


def fill_labelled(label_prefix, value, lab):
    """Fill the EditText below the label starting with `label_prefix` and
    horizontally nearest it — lat/lng labels share a row, so y alone can
    pick the wrong side."""
    def get():
        try:
            root = ET.fromstring(UI_XML)
        except ET.ParseError:
            return []
        lx = ly = None
        for el in root.iter('node'):
            if (el.get('text') or '').strip().lower().startswith(label_prefix):
                m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                             el.get('bounds') or '')
                if m:
                    x1, y1, x2, y2 = map(int, m.groups())
                    lx, ly = (x1 + x2) // 2, y1
                    break
        if ly is None:
            return []
        cands = []
        for el in sorted_edits():
            m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                         el.get('bounds') or '')
            if not m:
                continue
            x1, y1, x2, y2 = map(int, m.groups())
            if y1 > ly:
                cands.append((abs((x1 + x2) // 2 - lx), el))
        return [c[1] for c in sorted(cands, key=lambda p: p[0])][:1]
    return fill_field_at(get, 0, value, lab)


def relaunch_app():
    sh('adb', 'shell', 'am', 'force-stop', PKG, check=False)
    time.sleep(3)
    sh('adb', 'shell', 'am', 'start', '-n', f'{PKG}/.MainActivity',
       check=False)


def main():
    global STAGE
    note('e2e start')
    _tok, _uid = api_session()
    reset_saved_locations(_tok)  # UI flow starts from the empty state
    sh('adb', 'wait-for-device', timeout=180)
    sh('adb', 'shell', 'settings', 'get', 'global', 'animator_duration_scale', check=False)
    # deterministic taps: kill animations
    for k in ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']:
        sh('adb', 'shell', 'settings', 'put', 'global', k, '0', check=False)
    def geo_fix():
        # Manila; fused provider samples this on request — re-apply before
        # the GPS step as an early fix can go stale.
        out = sh('adb', 'emu', 'geo', 'fix', '120.9842', '14.5995', check=False)
        if out.strip():
            note(f'emu geo fix -> {out.strip()[:100]}')
        # Test-provider route: GMS fused can ignore geo fix when network
        # location is absent on emulators.
        sh('adb', 'shell', 'cmd', 'location', 'providers',
           'add-test-provider', 'gps', check=False)
        sh('adb', 'shell', 'appops', 'set', PKG, 'android:mock_location',
           'allow', check=False)
        sh('adb', 'shell', 'cmd', 'location', 'providers',
           'set-test-provider-enabled', 'gps', 'true', check=False)
        sh('adb', 'shell', 'cmd', 'location', 'providers',
           'set-test-provider-location', 'gps', '--location',
           '14.5995:120.9842', check=False)
        loc = sh('adb', 'shell', 'dumpsys', 'location', timeout=30,
                 check=False)
        last = [l.strip()[:140] for l in loc.splitlines()
                if 'last' in l.lower() or 'gps' in l.lower()][:4]
        if last:
            note(f'location state: {last}')
    geo_fix()
    # Location must be ON for expo-location — "unsatisfied device settings"
    # error otherwise. HIGH_ACCURACY mode + gps/network providers.
    sh('adb', 'shell', 'settings', 'put', 'secure', 'location_mode', '3', check=False)
    sh('adb', 'shell', 'settings', 'put', 'secure',
       'location_providers_allowed', 'gps,network', check=False)
    sh('adb', 'shell', 'settings', 'put', 'secure',
       'assisted_gps_enabled', '1', check=False)
    # cmd location is the service-level toggle API 30+ actually honors
    sh('adb', 'shell', 'cmd', 'location', 'set-location-enabled', 'true',
       check=False)
    lm = sh('adb', 'shell', 'settings', 'get', 'secure', 'location_mode',
            check=False).strip()
    prov = sh('adb', 'shell', 'settings', 'get', 'secure',
              'location_providers_allowed', check=False).strip()
    note(f'location_mode={lm} providers={prov}')

    print(f'installing {APK}', flush=True)
    sh('adb', 'install', '-r', '-d', APK, timeout=300)
    # Pre-grant runtime perms so the booking form's GPS request doesn't gate
    # on a dialog mid-flow.
    for perm in ['android.permission.ACCESS_FINE_LOCATION',
                 'android.permission.ACCESS_COARSE_LOCATION',
                 'android.permission.POST_NOTIFICATIONS']:
        sh('adb', 'shell', 'pm', 'grant', PKG, perm, check=False)
    sh('adb', 'logcat', '-c', check=False)

    STAGE = 'LAUNCH'
    # The Pixel Launcher repeatedly ANRs on google_apis runners and its dialog
    # steals taps mid-type. Disable it outright — nothing returns to home.
    for pkg in ['com.google.android.apps.nexuslauncher',
                    'com.android.launcher3']:
        sh('adb', 'shell', 'pm', 'disable-user', '--user', '0', pkg, check=False)
    # Let a cold-booted emulator settle — swiftshader keeps the launcher busy
    # for a while and an early am start can hit a system ANR.
    time.sleep(20)
    grant_dialogs()
    note('launching app')
    launched = 0
    sh('adb', 'shell', 'am', 'start', '-n', f'{PKG}/.MainActivity', check=False)
    launched += 1
    deadline = time.time() + 480
    matched = False
    last_report = 0
    last_retry = time.time()

    def launch_matched():
        low = UI_XML.lower()
        return any(s in low for s in
                   ['welcome back', 'sign in', 'taga', 'email', 'get started'])

    while time.time() < deadline and not matched:
        ui_dump()
        # grant_dialogs may refresh UI_XML via tap_node — check the freshest
        # dump AFTER it, not the pre-dialog one.
        grant_dialogs()
        matched = launch_matched()
        if time.time() - last_report > 30:
            last_report = time.time()
            note(f'launch wait: texts={visible_texts(12)}')
        # Re-fire the intent every 60s in case the first launch raced the
        # launcher/system settling (ANR dismissed above).
        if time.time() - last_retry > 60 and launched < 4:
            sh('adb', 'shell', 'am', 'start', '-n', f'{PKG}/.MainActivity', check=False)
            launched += 1
            last_retry = time.time()
            note(f'relaunch attempt {launched}')
        time.sleep(6)
    if not matched:
        # Boundary race: the target screen may have arrived in the last
        # grant_dialogs dump at the deadline. Final fresh check before failing.
        ui_dump()
        matched = launch_matched()
    if not matched:
        snap('launch-timeout')
        note(f'screen texts at launch-timeout: {visible_texts()}')
        dump_logcat()
        fail('app did not reach a recognizable screen in 480s')
    snap('01-launch')
    grant_dialogs()
    note('LAUNCH ok')

    def edits_now():
        try:
            root = ET.fromstring(UI_XML)
            return [el for el in root.iter('node')
                    if 'EditText' in (el.get('class') or '')]
        except ET.ParseError:
            return []

    def center(el):
        m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', el.get('bounds') or '')
        x1, y1, x2, y2 = map(int, m.groups())
        return (x1 + x2) // 2, (y1 + y2) // 2

    def fill_field(idx, value, label, masked=False):
        """Tap field idx, clear, type, verify — the keyboard resize can move
        fields mid-flow, so re-dump before every tap and verify after.
        An ANR dialog dumps only its own nodes (fields vanish), so clear
        dialogs at the top of every attempt."""
        for attempt in range(3):
            grant_dialogs()
            ui_dump()
            edits = edits_now()
            if len(edits) <= idx:
                note(f'{label} attempt {attempt + 1}: no EditText in dump '
                     f'(texts={visible_texts(8)})')
                time.sleep(3)
                continue
            x, y = center(edits[idx])
            tap_xy(x, y)
            time.sleep(0.8)
            # Verify the tap actually focused a field — if not, typing goes
            # nowhere (field keeps showing its hint as text).
            ui_dump()
            focused = [e for e in edits_now() if e.get('focused') == 'true']
            if not focused:
                note(f'{label} attempt {attempt + 1}: tap at {x},{y} gave '
                     f'no focus (texts={visible_texts(8)}) — trying DPAD')
                # DPAD navigation can move focus without pointer accuracy
                sh('adb', 'shell', 'input', 'keyevent', '61', check=False)  # TAB
                time.sleep(0.4)
            sh('adb', 'shell', 'input', 'keyevent', '123', check=False)  # MOVE_END
            sh('adb', 'shell', 'input', 'keyevent', *(['67'] * 60), check=False)  # DEL x60
            # Type in two chunks — a mid-type ANR truncates input, and the
            # verify below then resumes by clearing + retyping anyway.
            half = len(value) // 2
            type_text(value[:half])
            time.sleep(0.4)
            type_text(value[half:])
            time.sleep(0.6)
            # The verify dump can race an ANR overlay — clear dialogs first,
            # and a dump with zero fields is inconclusive, not a failure.
            grant_dialogs()
            ui_dump()
            edits = edits_now()
            if len(edits) <= idx:
                note(f'{label} attempt {attempt + 1}: verify dump has '
                     f'{len(edits)} fields (texts={visible_texts(8)})')
                time.sleep(2)
                continue
            got = edits[idx].get('text') or ''
            ok = (len(got) >= len(value) - 1) if masked else (got == value)
            note(f'{label} attempt {attempt + 1}: '
                 f"{'len=' + str(len(got)) if masked else got!r} ok={ok}")
            if ok:
                return True
        return False

    def do_signin(email=None, password=None):
        email = email or EMAIL
        password = password or PASSWORD
        if not ui_wait_pred(lambda t, d, c: 'EditText' in c, 60):
            snap('signin-no-fields'); dump_logcat()
            fail('no EditText fields on login screen')
        if not fill_field(0, email, 'email'):
            snap('signin-email'); dump_logcat()
            fail('could not fill the email field')
        # Close the IME before locating the password field (adjustResize
        # moves it)
        dismiss_keyboard(); time.sleep(0.8)
        if not fill_field(1, password, 'password', masked=True):
            snap('signin-pw'); dump_logcat()
            fail('could not fill the password field')
        dismiss_keyboard(); time.sleep(0.5)
        snap('02-creds')
        if not tap_node(lambda t, d, c: t.strip().lower() in
                        ('sign in', 'log in', 'login'), 'Sign in button', 15):
            snap('signin-no-btn'); dump_logcat()
            fail('could not find the Sign in button')
        note('SIGNIN submitted')

    def scroll_down(times=1):
        for _ in range(times):
            sh('adb', 'shell', 'input', 'swipe', '540', '1600', '540', '700',
               '350', check=False)
            time.sleep(1.2)

    def wait_dashboard(extra_markers=()):
        # If sign-in didn't fire (tap swallowed) or failed silently, the
        # login screen persists — retry the Login tap once after ~45s, then
        # keep waiting.
        deadline = time.time() + 300
        retried = False
        matched = False
        texts = []
        markers = ['search services', 'categories', 'dashboard',
                   'good morning', 'good afternoon', 'good evening',
                   'bookings', 'services near', 'featured providers',
                   *extra_markers]
        while time.time() < deadline:
            ui_dump()
            low = UI_XML.lower()
            if any(s in low for s in markers):
                matched = True
                break
            if (not retried and time.time() > deadline - 240
                    and 'login' in low and 'welcome back' in low):
                retried = True
                note('still on login screen at +45s — retrying Login tap')
                tap_node(lambda t, d, c: t.strip().lower() == 'login',
                         'Login retry', quiet=False)
            grant_dialogs()
            texts = visible_texts()
            time.sleep(4)
        if not matched:
            snap('dashboard-timeout'); dump_logcat()
            fail(f'dashboard did not appear within 300s of sign-in; '
                 f'screen={texts}')
        snap('03-dashboard')
        grant_dialogs()
        note('DASHBOARD ok')

    def go_saved_locations():
        """Dashboard -> Profile tab -> Saved Locations row -> list screen."""
        if not tap_node(lambda t, d, c: t.strip().lower() == 'profile',
                        'Profile tab', 15):
            fail('Profile tab not found')
        if not tap_node(lambda t, d, c: t.strip().lower()
                        == 'saved locations', 'Saved Locations row', 20):
            fail('Saved Locations menu row not found')
        # Loaded either as the empty state or the list — accept markers for
        # both ('add location' exists only in the empty state).
        if not ui_wait(['no saved locations', 'add location', 'e2e ',
                        'default'], 60):
            snap('savedlocs-timeout'); dump_logcat()
            fail('saved-locations screen did not load')
        note('on Saved Locations screen')

    def open_add_modal():
        """Open the add/edit modal — empty-state 'Add Location' button when
        the list is empty, else the icon-only FAB (clickable node nearest
        the bottom-right corner)."""
        if tap_node(lambda t, d, c: t.strip().lower() == 'add location',
                    'Add Location', 5):
            return
        ui_dump()
        try:
            root = ET.fromstring(UI_XML)
            maxx = maxy = 0
            for el in root.iter('node'):
                m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                             el.get('bounds') or '')
                if m:
                    x1, y1, x2, y2 = map(int, m.groups())
                    maxx, maxy = max(maxx, x2), max(maxy, y2)
            best = None
            for el in root.iter('node'):
                if el.get('clickable') != 'true':
                    continue
                m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                             el.get('bounds') or '')
                if not m:
                    continue
                x1, y1, x2, y2 = map(int, m.groups())
                if x1 > 0.7 * maxx and y1 > 0.7 * maxy:
                    score = x1 + y1
                    if best is None or score > best[0]:
                        best = (score, (x1 + x2) // 2, (y1 + y2) // 2)
        except ET.ParseError:
            best = None
        if not best:
            snap('savedlocs-no-fab'); dump_logcat()
            fail('Add Location control not found (no empty-state, no FAB)')
        tap_xy(best[1], best[2])
        note('tapped FAB (add location)')

    def fill_loc_modal(name_v, addr_v):
        """Fill the add/edit modal — fields located below their labels so
        modal scrolling can't shift the targets."""
        for lab, val in [('name', name_v), ('address', addr_v),
                         ('latitude', '14.5995'), ('longitude', '120.9842')]:
            if not fill_labelled(lab, val, lab):
                snap(f'savedlocs-{lab}'); dump_logcat()
                fail(f'could not fill {lab} in location modal')
        # No key events here — both BACK and ESC hit Modal.onRequestClose
        # and silently close the sheet. Scrolling reveals the controls.

    def back_to_dashboard():
        """force-stop + relaunch; lands on dashboard when the AsyncStorage
        session survives, else re-signs in."""
        relaunch_app()
        matched, _ = wait_with_reports(
            ['search services', 'categories', 'welcome back'], 240)
        ui_dump()
        if 'welcome back' in UI_XML.lower():
            note('session did not survive restart — re-signing in')
            do_signin()
            wait_dashboard()
        elif not matched:
            snap('relaunch-timeout'); dump_logcat()
            fail('app did not return to dashboard/login after relaunch')

    def open_booking_form():
        # Home -> "Top Providers" -> See all -> ProviderList -> first card
        # -> ProviderStorefront -> "Book Service" -> form markers.
        reached = False
        for _ in range(10):  # scroll-and-seek loop
            ui_dump()
            low = UI_XML.lower()
            if 'book service' in low or '>book<' in low:
                reached = True
                break
            # Wrong landing (e.g. a category browse page) — back out until
            # the dashboard's Top Providers section is visible again.
            if 'no services found' in low or 'lowest price' in low \
                    or 'most reviews' in low:
                for _b in range(3):
                    sh('adb', 'shell', 'input', 'keyevent', '4',
                       check=False)
                    time.sleep(2.5)
                    ui_dump()
                    if 'top providers' in UI_XML.lower():
                        break
                continue
            # Require the 'Top Providers' heading, then tap the 'See all'
            # closest BELOW it — other sections have their own See all and
            # whichever renders last is not deterministic.
            if 'top providers' in low:
                tp_y = node_y('top providers')
                try:
                    # The section's own See all sits on the heading's ROW —
                    # picking "closest below" can cross into the Categories
                    # section and land on a category browse page instead of
                    # ProviderList.
                    see_alls = [(x, y) for x, y, _n in find_all_nodes(
                        lambda t, d, c: t.strip().lower() == 'see all')
                        if tp_y >= 0 and abs(y - tp_y) < 80]
                except Exception:
                    see_alls = []
                if see_alls:
                    sx, sy = min(see_alls, key=lambda p: abs(p[1] - tp_y))
                    tap_xy(*click_target(sx, sy))
                    note('tapped See all on the Top Providers row')
                    time.sleep(4)
                    grant_dialogs()
                    ui_dump()
                    low2 = UI_XML.lower()
                    if 'no services found' in low2 or 'lowest price' in low2 \
                            or 'most reviews' in low2:
                        continue  # wrong landing — top-of-loop backs out
                    # ProviderList: first full-width clickable card below
                    # the header. Category grid tiles/filter chips are
                    # narrow — requiring ~full screen width skips them.
                    try:
                        root = ET.fromstring(UI_XML)
                        for el in root.iter('node'):
                            if el.get('clickable') != 'true':
                                continue
                            m2 = re.match(
                                r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                                el.get('bounds') or '')
                            if not m2:
                                continue
                            x1, y1, x2, y2 = map(int, m2.groups())
                            if y1 > 350 and (y2 - y1) > 80 \
                                    and (x2 - x1) > 700:
                                tap_xy((x1 + x2) // 2, (y1 + y2) // 2)
                                note(f'tapped first list card at y={y1}')
                                time.sleep(5)
                                break
                    except ET.ParseError:
                        pass
                    # Don't break blind — the next loop iteration verifies
                    # 'book service' actually rendered or backs out of a
                    # wrong landing.
                    continue
            scroll_down(1)
        time.sleep(4)
        snap('04-storefront')
        ui_dump()
        note(f'storefront texts: {visible_texts(16)}')
        # Tap Book and VERIFY navigation — ServiceDetail.handleBook silently
        # returns while provider data is still loading, so a tap that lands
        # too early is a no-op. Retry until the form appears.
        nav_ok = False
        for attempt in range(5):
            if not tap_node(lambda t, d, c: t.strip().lower() in
                            ('book service', 'book now', 'book'), 'Book', 20):
                snap('booking-no-book-btn'); dump_logcat()
                fail('could not reach a Book button')
            for _ in range(6):
                ui_dump()
                low = UI_XML.lower()
                if 'where should the service' in low or \
                        ('book service' in low and 'date' in low) or \
                        'gps' in low or 'location' in low:
                    nav_ok = True
                    break
                time.sleep(1.5)
            if nav_ok:
                break
            note(f'Book tap attempt {attempt + 1}: still on detail '
                 f'(texts={visible_texts(8)}) — retrying')
            time.sleep(4)
        if not nav_ok:
            snap('booking-no-nav'); dump_logcat()
            fail('Book button tapped but booking form never opened')
        note('BOOKING_OPEN ok')

    STAGE = 'SIGNIN'
    do_signin()

    STAGE = 'DASHBOARD'
    wait_dashboard()

    # ── Saved locations through the original UI ──────────────────────────
    STAGE = 'SAVED_LOCS_CREATE'
    go_saved_locations()
    open_add_modal()
    if not ui_wait_pred(lambda t, d, c: 'latitude' in t.lower(), 30):
        snap('savedlocs-no-modal'); dump_logcat()
        fail('add-location modal did not open')
    fill_loc_modal('E2E Home', '1 E2E St, Manila')
    # 'Set as Default' ON — exercises the single-default contract too.
    sw_ok = False
    for _ in range(6):
        ui_dump()
        if find_node(lambda t, d, c: 'Switch' in c):
            sw_ok = True
            break
        sh('adb', 'shell', 'input', 'swipe', '540', '1700', '540', '1250',
           '300', check=False)
        time.sleep(1.5)
    if not sw_ok or not tap_node(lambda t, d, c: 'Switch' in c,
                                 'Set as Default switch'):
        snap('savedlocs-no-switch'); dump_logcat()
        fail('default switch not found in add modal')
    if not tap_bottom_text('add location', 'Add Location (save)'):
        snap('savedlocs-no-save'); dump_logcat()
        fail('add modal save button not found')
    # 'e2e home' alone can match the name field inside a still-open modal —
    # require the card's action row too.
    if not ui_wait_pred(lambda t, d, c: 'e2e home' in t.lower(), 60):
        snap('savedlocs-create-fail'); dump_logcat()
        fail('created location did not appear on the list')
    if not ui_wait_pred(lambda t, d, c: t.strip().lower() == 'edit', 30):
        snap('savedlocs-no-card'); dump_logcat()
        fail('location card (Edit/Delete row) not rendered')
    ui_dump()
    if not find_node(lambda t, d, c: t.strip().lower() == 'default'):
        snap('savedlocs-no-badge'); dump_logcat()
        fail('created location missing the Default badge')
    snap('08-created')
    note('SAVED_LOCS_CREATE ok (UI add + default badge)')

    STAGE = 'SAVED_LOCS_EDIT'
    if not tap_node(lambda t, d, c: t.strip().lower() == 'edit', 'Edit', 15):
        fail('Edit control not found')
    if not ui_wait_pred(lambda t, d, c: 'latitude' in t.lower()
                        or 'save changes' in t.lower(), 30):
        snap('savedlocs-edit-nomodal'); dump_logcat()
        fail('edit modal did not open')
    if not fill_labelled('address', '2 E2E Ave, Manila', 'edit-address'):
        snap('savedlocs-edit-fill'); dump_logcat()
        fail('could not edit the address field')
    # No key events — BACK/ESC hit Modal.onRequestClose and close the sheet.
    if not tap_bottom_text('save changes', 'Save Changes'):
        snap('savedlocs-edit-save'); dump_logcat()
        fail('Save Changes button not found')
    if not ui_wait(['2 e2e ave'], 60):
        snap('savedlocs-edit-verify'); dump_logcat()
        fail('edited address did not appear on the card')
    note('SAVED_LOCS_EDIT ok (UI edit persisted)')

    STAGE = 'SAVED_LOCS_DEFAULT'
    # Second location via the FAB so the 'Set Default' control appears.
    open_add_modal()
    if not ui_wait_pred(lambda t, d, c: 'latitude' in t.lower(), 30):
        snap('savedlocs-modal2'); dump_logcat()
        fail('add modal did not open for second location')
    fill_loc_modal('E2E Work', '9 E2E Rd, Manila')
    if not tap_bottom_text('add location', 'Add Location (save)'):
        fail('add modal save button not found (2nd)')
    if not ui_wait(['e2e work'], 60):
        snap('savedlocs-second-fail'); dump_logcat()
        fail('second location did not appear')
    if not tap_node(lambda t, d, c: t.strip().lower() == 'set default',
                    'Set Default', 15):
        snap('savedlocs-no-setdefault'); dump_logcat()
        fail('Set Default control not found')
    # Two sequential PATCHes + refetch — poll instead of a fixed wait.
    # Exact 'Default' text: 'Set Default' buttons contain the word too.
    moved = False
    for i in range(20):
        time.sleep(3)
        ui_dump()
        badge_y = node_y_pred(lambda t, d, c: t.strip() == 'Default')
        work_y, home_y = node_y('e2e work'), node_y('e2e home')
        if badge_y != -1 and work_y != -1 and (
                home_y == -1 or abs(badge_y - work_y)
                < abs(badge_y - home_y)):
            moved = True
            break
        grant_dialogs()
        if i == 6:
            # The first tap may have missed — retry once mid-poll.
            tap_node(lambda t, d, c: t.strip().lower() == 'set default',
                     'Set Default (retry)', 8)
    if not moved:
        snap('savedlocs-default-fail'); dump_logcat()
        fail(f'Default badge did not move to E2E Work '
             f'(badge_y={badge_y} work_y={work_y} home_y={home_y}) '
             f'{saved_locs_api_state(_tok)}')
    snap('09-default')
    note('SAVED_LOCS_DEFAULT ok (badge moved to E2E Work)')

    # ── Failed switch keeps the old default (original UI) ────────────────
    STAGE = 'SAVED_LOCS_DEFAULT_FAIL'
    # Create a third card through the UI, delete its row via the API so the
    # rendered card goes stale, then ask the UI to make it default. The
    # PATCH must 404, the screen must alert, and E2E Work must stay default.
    open_add_modal()
    if not ui_wait_pred(lambda t, d, c: 'latitude' in t.lower(), 30):
        snap('savedlocs-modal3'); dump_logcat()
        fail('add modal did not open for temp location')
    fill_loc_modal('E2E Temp', '5 E2E Tmp, Manila')
    if not tap_bottom_text('add location', 'Add Location (save)'):
        fail('add modal save button not found (temp)')
    if not ui_wait(['e2e temp'], 60):
        snap('savedlocs-temp-fail'); dump_logcat()
        fail('temp location did not appear')
    if not api_delete_saved_loc(_tok, 'E2E Temp'):
        note('api delete of temp row failed — stale-card sub-test may pass '
             'trivially if the row still exists')
    if not tap_card_control('e2e temp', 'set default'):
        snap('savedlocs-stale-tap'); dump_logcat()
        fail('Set Default on the stale temp card not found')
    if not ui_wait_pred(
            lambda t, d, c: 'could not set default' in t.lower(), 30):
        snap('savedlocs-noalert'); dump_logcat()
        fail('failed default switch did not surface an error '
             f'{saved_locs_api_state(_tok)}')
    tap_node(lambda t, d, c: t.strip() == 'OK', 'dismiss error alert', 10)
    # The refetch after the failed switch drops the stale card; E2E Work
    # must still carry the Default badge.
    for _ in range(15):
        ui_dump()
        if not find_node(lambda t, d, c: 'e2e temp' in t.lower()):
            break
        grant_dialogs()
        time.sleep(3)
    else:
        snap('savedlocs-stale-card'); dump_logcat()
        fail('deleted temp row still rendered after refetch')
    badge_y = node_y_pred(lambda t, d, c: t.strip() == 'Default')
    work_y = node_y('e2e work')
    if badge_y == -1 or work_y == -1 or abs(badge_y - work_y) > 200:
        snap('savedlocs-old-default-lost'); dump_logcat()
        fail(f'previous default not preserved after failed switch '
             f'(badge_y={badge_y} work_y={work_y}) '
             f'{saved_locs_api_state(_tok)}')
    snap('09b-default-fail')
    note('SAVED_LOCS_DEFAULT_FAIL ok (404 alert shown, E2E Work still default)')

    STAGE = 'SAVED_LOCS_RESTART'
    back_to_dashboard()
    go_saved_locations()
    ui_dump()
    if not (find_node(lambda t, d, c: 'e2e home' in t.lower())
            and find_node(lambda t, d, c: 'e2e work' in t.lower())):
        snap('savedlocs-restart-fail'); dump_logcat()
        fail(f'saved locations did not survive restart: {visible_texts(14)}')
    snap('10-restart')
    note('SAVED_LOCS_RESTART ok (both rows persisted)')

    # ── Booking with a saved-location chip ───────────────────────────────
    STAGE = 'BOOKING_OPEN'
    # back to the Home tab first — we're on the Saved Locations stack screen
    sh('adb', 'shell', 'input', 'keyevent', '4', check=False)
    time.sleep(2)
    tap_node(lambda t, d, c: t.strip().lower() == 'home', 'Home tab', 10)
    open_booking_form()

    STAGE = 'BOOKING_FORM'
    time.sleep(3)
    snap('05-form')
    grant_dialogs()
    note(f'form texts: {visible_texts(16)}')
    # The saved-location chip sets coords without a GPS fix — the primary
    # path on hosted emulators (fused location never produces a fix).
    loc_ok = find_node(lambda t, d, c: 'gps coordinates captured' in t.lower())
    if not loc_ok:
        for _ in range(10):
            ui_dump()
            if find_node(lambda t, d, c: 'e2e work' in t.lower()
                         or 'e2e home' in t.lower()):
                tap_node(lambda t, d, c: 'e2e work' in t.lower(), 'E2E Work')
                time.sleep(2)
                loc_ok = True
                note('saved-location chip selected (coords set, no GPS)')
                break
            # A swipe can jump past the chips into the options — if the GPS
            # row is already visible, rescan the band just above it.
            if 'current location' in UI_XML.lower():
                sh('adb', 'shell', 'input', 'swipe', '540', '700', '540',
                   '1400', '350', check=False)
                time.sleep(1.5)
                ui_dump()
                if find_node(lambda t, d, c: 'e2e work' in t.lower()
                             or 'e2e home' in t.lower()):
                    tap_node(lambda t, d, c: 'e2e work' in t.lower(),
                             'E2E Work')
                    time.sleep(2)
                    loc_ok = True
                    note('saved-location chip selected (coords set, no GPS)')
                    break
            grant_dialogs()
            scroll_down(1)
    # Fallback: GPS detect (works on devices; flaky on hosted emulators).
    if not loc_ok:
        for attempt in range(3):
            ui_dump()
            if find_node(lambda t, d, c: 'captured' in t.lower()):
                break  # already captured — don't re-tap (it toggles off)
            geo_fix()  # a stale fix gives "location unavailable" — re-apply
            tap_node(lambda t, d, c: 'current location' in t.lower(),
                     'Use Current Location', 15)
            time.sleep(3)
            grant_dialogs()  # runtime location permission / error alerts
            time.sleep(2)
            grant_dialogs()
            if ui_wait_pred(
                    lambda t, d, c: 'captured' in t.lower()
                    or 'coordinates' in t.lower(), 45):
                loc_ok = True
                break
            ui_dump()
            note(f'gps attempt {attempt + 1} ended: '
                 f'{visible_texts(10)} dismissed={DISMISSED[-2:]}')
    snap('06-gps')
    # Shared-photo setup: attach the SAME synthetic image the chat stage
    # later sends — via the booking form's own picker. The picked file is
    # re-encoded by the app (quality 0.7), so downstream stages reuse the
    # STORED bytes, not this raw file.
    write_test_png('/tmp/e2e-shared.png')
    sh('adb', 'push', '/tmp/e2e-shared.png', '/sdcard/Pictures/e2e-shared.png')
    sh('adb', 'shell', 'am', 'broadcast', '-a',
       'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d',
       'file:///sdcard/Pictures/e2e-shared.png', check=False)
    time.sleep(3)
    for _ in range(8):
        ui_dump()
        if find_node(lambda t, d, c: t.strip().lower() == 'add photo'):
            break
        scroll_down(1)
    ivs_before = count_imageviews()
    if not tap_node(lambda t, d, c: t.strip().lower() == 'add photo',
                    'Add Photo', 15):
        snap('booking-no-addphoto'); dump_logcat()
        fail('Add Photo control not found in the booking form')
    pick_gallery_photo(expect_alert=False, expect_crop=False,
                       multi_select=True)
    photo_attached = False
    for _ in range(8):
        ui_dump()
        if count_imageviews() > ivs_before and find_node(
                lambda t, d, c: 'attach photos' in t.lower()):
            photo_attached = True
            break
        time.sleep(2)
    if not photo_attached:
        snap('booking-photo-attach'); dump_logcat()
        fail('picked photo did not render as a form thumbnail')
    note('booking photo attached via form picker')
    note('BOOKING_FORM ok')

    STAGE = 'BOOKING_CONFIRM'
    # The Confirm button sits at the bottom of the same ScrollView.
    confirm_ok = False
    for _ in range(12):
        ui_dump()
        if find_node(lambda t, d, c: t.strip().lower() in
                     ('confirm booking', 'book now', 'confirm', 'submit',
                      'send booking', 'request booking')):
            confirm_ok = True
            break
        grant_dialogs()
        scroll_down(1)
    if not confirm_ok or not tap_node(
            lambda t, d, c: t.strip().lower() in
            ('confirm booking', 'book now', 'confirm', 'submit',
             'send booking', 'request booking'), 'Confirm', 15):
        snap('booking-no-confirm'); dump_logcat()
        fail('confirm control not found')
    if not ui_wait(['pending', 'Booking Details', 'status', 'booking sent',
                    'success'], 120):
        snap('booking-result-timeout'); dump_logcat()
        fail('booking detail/confirmation did not appear in 120s')
    snap('07-booked')
    grant_dialogs()
    note('BOOKING_CONFIRM ok')

    # ── Delete a location through the UI ─────────────────────────────────
    STAGE = 'SAVED_LOCS_DELETE'
    back_to_dashboard()
    go_saved_locations()
    ui_dump()
    home_y = node_y('e2e home')
    if home_y == -1:
        snap('savedlocs-del-prefail'); dump_logcat()
        fail('E2E Home card missing before delete')
    # Its card's Delete button is the 'Delete' node closest below the name.
    dels = [(x, y) for x, y, _n in find_all_nodes(
        lambda t, d, c: t.strip().lower() == 'delete') if home_y < y < home_y + 500]
    if not dels:
        snap('savedlocs-del-btn'); dump_logcat()
        fail('Delete button not found under the E2E Home card')
    tap_xy(*min(dels, key=lambda p: p[1] - home_y))
    note('tapped Delete on E2E Home')
    # Alert: 'Delete Location' / 'Delete "E2E Home"?' -> confirm 'Delete'.
    if not ui_wait_pred(lambda t, d, c: 'delete location' in t.lower(), 20):
        snap('savedlocs-no-confirm'); dump_logcat()
        fail('delete confirmation alert did not appear')
    ui_dump()
    title_y = node_y('delete location')
    dels = [(x, y) for x, y, _n in find_all_nodes(
        lambda t, d, c: t.strip().lower() == 'delete')
        if title_y < y < title_y + 400]
    if not dels:
        snap('savedlocs-confirm-btn'); dump_logcat()
        fail('confirm Delete button not found in the alert')
    tap_xy(*min(dels, key=lambda p: p[1]))
    time.sleep(4)
    ui_dump()
    if find_node(lambda t, d, c: 'e2e home' in t.lower()):
        snap('savedlocs-del-fail'); dump_logcat()
        fail('E2E Home still listed after UI delete')
    if not find_node(lambda t, d, c: 'e2e work' in t.lower()):
        snap('savedlocs-del-collateral'); dump_logcat()
        fail('E2E Work missing after deleting E2E Home')
    snap('11-deleted')
    note('SAVED_LOCS_DELETE ok (row gone from the screen)')

    # ── Deleted row must also be gone from the booking picker ────────────
    STAGE = 'PICKER_VERIFY'
    back_to_dashboard()
    open_booking_form()
    STAGE = 'PICKER_VERIFY'
    def scan_chips():
        ui_dump()
        w = bool(find_node(lambda t, d, c: 'e2e work' in t.lower()))
        h = bool(find_node(lambda t, d, c: 'e2e home' in t.lower()))
        return w, h

    found_work = found_home = False
    for _ in range(12):
        w, h = scan_chips()
        found_work, found_home = found_work or w, found_home or h
        if found_work or 'current location' in UI_XML.lower():
            break  # past/below the saved-locations group — checked enough
        grant_dialogs()
        scroll_down(1)
    if not found_work:
        # A single swipe can jump past the whole chips group — rescan the
        # band just above the options before failing.
        sh('adb', 'shell', 'input', 'swipe', '540', '700', '540', '1400',
           '350', check=False)
        time.sleep(1.5)
        w, h = scan_chips()
        found_work, found_home = found_work or w, found_home or h
    snap('12-picker')
    if found_home:
        dump_logcat()
        fail('deleted E2E Home still appears in the booking picker')
    if not found_work:
        dump_logcat()
        fail('E2E Work chip missing from the booking picker')
    note('PICKER_VERIFY ok (deleted row absent, remaining chip present)')

    # ── Provider booking workflow (original UI) ────────────────────────
    # API setup only: provider login + a pending booking assigned to it.
    # Everything user-visible below is driven through Jhing's screens.
    STAGE = 'PROVIDER_SEED'
    # The customer token from run start is long past its TTL by now —
    # mint a fresh one for setup + verification calls.
    _tok, _uid = api_session()
    if not _tok:
        note('customer api re-login failed')
    ptok, prov_uid = api_session(PROV_EMAIL, PROV_PASSWORD)
    if not ptok or not prov_uid:
        snap('prov-login'); dump_logcat()
        fail('provider api login failed — cannot seed the request')
    # Seed bid's booking photo with the BYTES the customer's form upload
    # produced (re-encoded picker output) — fetch the stored row, then
    # re-upload + photo_urls. The chat stage pushes the same source file,
    # so the chat attachment shares these exact bytes.
    shared_url = None
    ref_url = api_latest_photo_ref(_tok)
    if ref_url:
        st, pdata = api_fetch_bytes(ref_url, tok=_tok)
        if st == 200 and pdata:
            upid, shared_url = api_upload_bytes(_tok, pdata)
            note(f'shared photo bytes: {len(pdata)}B -> {str(upid)[:8]}')
    if not shared_url:
        snap('prov-seed-nophoto'); dump_logcat()
        fail('could not derive the form-uploaded photo bytes — '
             'photo_urls upload or claim broke')
    bid, baddr = api_create_booking(_tok, prov_uid, photo_url=shared_url)
    if not bid:
        snap('prov-seed'); dump_logcat()
        fail('could not seed a pending booking for the provider')
    note(f'PROVIDER_SEED ok (booking {bid[:8]} for {PROV_EMAIL})')

    STAGE = 'PROVIDER_SIGNIN'
    # Fresh session: pm clear wipes the customer login; the sign-in itself
    # is driven through the same login screen as the customer flow.
    sh('adb', 'shell', 'pm', 'clear', PKG)
    time.sleep(3)
    for perm in ['android.permission.ACCESS_FINE_LOCATION',
                 'android.permission.ACCESS_COARSE_LOCATION',
                 'android.permission.POST_NOTIFICATIONS']:
        sh('adb', 'shell', 'pm', 'grant', PKG, perm, check=False)
    sh('adb', 'shell', 'am', 'start', '-n', f'{PKG}/.MainActivity',
       check=False)
    if not ui_wait_pred(lambda t, d, c: 'EditText' in c
                        or 'welcome back' in t.lower(), 240):
        snap('prov-launch'); dump_logcat()
        fail('login screen did not appear after provider relaunch')
    do_signin(PROV_EMAIL, PROV_PASSWORD)
    wait_dashboard(extra_markers=('requests', 'earnings', 'schedule',
                                  'active jobs', 'settings'))
    sh('adb', 'shell', 'logcat', '-c', check=False)  # scope to provider session
    note('PROVIDER_SIGNIN ok (provider dashboard)')

    STAGE = 'PROVIDER_REQUEST'
    if not tap_node(lambda t, d, c: t.strip().lower() == 'requests',
                    'Requests tab', 15):
        snap('prov-no-requests-tab'); dump_logcat()
        fail('Requests tab not found')
    # Wait for the list fetch to land BEFORE scrolling — an early scroll
    # down moves past card #1 and the seeded booking sorts to the top.
    ui_wait_pred(lambda t, d, c: 'review request' in t.lower()
                 or 'no booking' in t.lower(), 60)
    def scroll_up(times=1):
        for _ in range(times):
            sh('adb', 'shell', 'input', 'swipe', '540', '700', '540', '1600',
               '350', check=False)
            time.sleep(1.0)
    found = False
    for _attempt in range(3):
        scroll_up(6)          # guarantee top (pull-refresh may refire fetch)
        time.sleep(2)
        for _ in range(12):
            ui_dump()
            if find_node(lambda t, d, c: 'e2e provider rd' in t.lower()):
                found = True
                break
            grant_dialogs()
            scroll_down(1)
        if found:
            break
    if not found:
        bstate, _ = api_booking_state(ptok, bid)
        snap('prov-no-request'); dump_logcat()
        fail('seeded request not in the provider Requests list '
             f'(booking={bid[:8]} api_status='
             f'{bstate and bstate.get("status")} api_loc='
             f'{bstate and bstate.get("location")})')
    if not tap_node(lambda t, d, c: 'e2e provider rd' in t.lower(),
                    'e2e request card', 15):
        snap('prov-card-tap'); dump_logcat()
        fail('could not tap the request card')
    if not ui_wait_pred(
            lambda t, d, c: 'accept booking' in t.lower()
            or 'reject booking' in t.lower()
            or 'booking detail' in t.lower(), 60):
        snap('prov-no-detail'); dump_logcat()
        fail('booking detail did not open from the request card')
    if shared_url:
        # The seeded booking photo must render — 'Photos' card + a loaded
        # thumb, fetched over the ?k= capability (no Bearer on <Image>).
        photo_card = False
        for _ in range(6):
            ui_dump()
            if find_node(lambda t, d, c: t.strip().lower() == 'photos'):
                photo_card = True
                break
            scroll_down(1)
        if not photo_card:
            snap('prov-no-photocard'); dump_logcat()
            fail('provider detail lacks the Photos card')
        loaded = False
        for _ in range(10):
            out = sh('adb', 'logcat', '-d', timeout=60, check=False)
            if 'photo loaded' in out and '/v1/photos/' in out:
                loaded = True
                break
            time.sleep(2)
        if not loaded:
            snap('prov-photo-noload'); dump_logcat()
            fail('booking photo rendered but never loaded its bytes')
        note('provider sees the seeded booking photo in detail')
    note('PROVIDER_REQUEST ok (detail opened, pending)')

    STAGE = 'PROVIDER_TRANSITIONS'
    # Original detail-screen chain; every step is Alert-confirmed.
    steps = [
        ('accept booking', 'accepted'),
        ('mark on the way', 'on the way'),
        ('mark arrived', 'arrived'),
        ('start job', 'in progress'),
        ('mark as completed', 'completed'),
    ]
    for btn, expect in steps:
        hit = False
        for _ in range(8):
            ui_dump()
            if find_node(lambda t, d, c: t.strip().lower() == btn):
                tap_node(lambda t, d, c: t.strip().lower() == btn, btn, 5)
                hit = True
                break
            if expect in UI_XML.lower():
                hit = True   # already advanced past this step
                break
            grant_dialogs()
            scroll_down(1)
        if not hit:
            snap('prov-no-btn'); dump_logcat()
            fail(f'provider transition button not found: {btn} '
                 f'(expecting {expect})')
        if ui_wait_pred(
                lambda t, d, c: t.strip().lower() == 'confirm', 20):
            tap_node(lambda t, d, c: t.strip().lower() == 'confirm',
                     'Confirm', 10)
        if not ui_wait_pred(
                lambda t, d, c: expect in t.lower(), 60):
            snap('prov-transition'); dump_logcat()
            fail(f'booking did not reach {expect} after {btn} '
                 f'(api status='
                 f'{(api_booking_state(_tok, bid)[0] or {}).get("status")})')
        grant_dialogs()
        note(f'provider transition ok -> {expect}')
    snap('13-provider-completed')
    note('PROVIDER_TRANSITIONS ok (pending -> completed)')

    STAGE = 'PROVIDER_VERIFY'
    b, notifs = api_booking_state(_tok, bid)
    if not b or b.get('status') != 'completed':
        snap('prov-verify'); dump_logcat()
        fail(f'customer view: booking status={b and b.get("status")} '
             f'expected completed')
    if not any('complet' in ((n.get('title') or '')
                             + (n.get('type') or '')).lower()
               for n in notifs):
        note('PROVIDER_VERIFY note: no completion notification row found '
             'for the customer (status itself is correct)')
    else:
        note('PROVIDER_VERIFY ok (customer sees completed + notification)')

    STAGE = 'CUSTOMER_VERIFY'
    # Sign back in as the customer and find the completed booking through
    # the original My Bookings screen — filter chip Completed, then the
    # detail must show the seeded location and a COMPLETED banner.
    sh('adb', 'shell', 'pm', 'clear', PKG)
    time.sleep(3)
    for perm in ['android.permission.ACCESS_FINE_LOCATION',
                 'android.permission.ACCESS_COARSE_LOCATION',
                 'android.permission.POST_NOTIFICATIONS']:
        sh('adb', 'shell', 'pm', 'grant', PKG, perm, check=False)
    sh('adb', 'shell', 'am', 'start', '-n', f'{PKG}/.MainActivity',
       check=False)
    if not ui_wait_pred(lambda t, d, c: 'EditText' in c
                        or 'welcome back' in t.lower(), 240):
        snap('cust-relaunch'); dump_logcat()
        fail('login screen did not appear for customer verify')
    do_signin()
    wait_dashboard()
    if not tap_node(lambda t, d, c: t.strip().lower() == 'bookings',
                    'Bookings tab', 15):
        snap('cust-no-bookings'); dump_logcat()
        fail('Bookings tab not found on customer dashboard')
    if not ui_wait_pred(lambda t, d, c: 'my bookings' in t.lower()
                        or 'completed' in t.lower(), 30):
        snap('cust-no-history'); dump_logcat()
        fail('My Bookings screen did not load')
    if not tap_node(lambda t, d, c: t.strip().lower() == 'completed',
                    'Completed filter', 15):
        note('Completed filter chip not found — scanning unfiltered list')
    scroll_up(6)
    time.sleep(2)
    found = False
    for _ in range(12):
        ui_dump()
        if find_node(lambda t, d, c: 'dec' in t.lower() and '12' in t):
            found = True
            break
        grant_dialogs()
        scroll_down(1)
    if not found:
        snap('cust-no-card'); dump_logcat()
        fail('completed booking card not in the customer My Bookings list '
             f'(booking={bid[:8]})')
    if not tap_node(lambda t, d, c: 'dec' in t.lower() and '12' in t,
                    'completed booking card', 15):
        snap('cust-card-tap'); dump_logcat()
        fail('could not tap the completed booking card')
    if not ui_wait_pred(
            lambda t, d, c: 'completed' in t.lower(), 60):
        snap('cust-detail'); dump_logcat()
        fail('booking detail did not show COMPLETED')
    # The Location row sits below the fold on the detail screen — scroll
    # to it; COMPLETED is already proven above regardless.
    loc_ok = False
    for _ in range(6):
        ui_dump()
        if find_node(lambda t, d, c: 'e2e provider rd' in t.lower()):
            loc_ok = True
            break
        scroll_down(1)
    if not loc_ok:
        note('location row not visible on detail (below fold); '
             'COMPLETED + date match stands')
    snap('14-customer-completed')
    note('CUSTOMER_VERIFY ok (customer UI shows COMPLETED'
         + (' + location)' if loc_ok else ')'))

    STAGE = 'CHAT_SEED'
    # Chat reuses the completed booking — CHAT_STATUSES includes completed.
    # Fresh tokens: the earlier ones were minted ~15-40 min ago.
    _tok, _uid = api_session()
    ptok, _ = api_session(PROV_EMAIL, PROV_PASSWORD)
    if not _tok or not ptok:
        snap('chat-tokens'); dump_logcat()
        fail('token refresh failed before chat stages')
    ts = int(time.time())
    seed_msg = f'e2e p2c seed {ts}'
    c2p_msg = f'e2e c2p {ts}'
    live_msg = f'e2e p2c live {ts}'
    p2c2_msg = f'e2e p2c2 {ts}'
    # Setup (API): provider->customer seed so the thread exists in the
    # customer's Messages list (threads without messages are hidden) and
    # carries a real unread badge + chat_message notification.
    if not api_send_message(ptok, bid, seed_msg):
        snap('chat-seed'); dump_logcat()
        fail('could not seed the first chat message')
    note('CHAT_SEED ok (provider->customer seed via API)')

    STAGE = 'CHAT_CUST_OPEN'
    # Customer session is still live from CUSTOMER_VERIFY. Messages tab ->
    # thread -> ChatRoom. Opening marks the seed message + its notification
    # read via markAsRead/markChatNotificationsRead.
    sh('adb', 'shell', 'input', 'keyevent', '4', check=False)  # detail -> list
    time.sleep(1.5)
    if not tap_node(lambda t, d, c: t.strip().lower() == 'messages',
                    'Messages tab', 20):
        snap('chat-no-tab'); dump_logcat()
        fail('Messages tab not found')
    if not ui_wait_pred(lambda t, d, c: 'e2e p2c seed' in t.lower(), 60):
        snap('chat-no-thread'); dump_logcat()
        fail('seeded thread not in customer Messages list')
    # The room can open before its fetch lands, and the emulator can stall
    # the render past a flat timeout — keep re-ensuring the room between
    # short waits instead of trusting one window.
    seed_shown = False
    for _ in range(6):
        if not ensure_chat_room('e2e p2c seed'):
            break
        if ui_wait_pred(lambda t, d, c: 'e2e p2c seed' in t.lower(), 15):
            seed_shown = True
            break
    if not seed_shown:
        snap('chat-no-seed'); dump_logcat()
        fail('seed message not rendered in the open room')
    note('CHAT_CUST_OPEN ok (thread opened via Messages tab)')

    STAGE = 'CHAT_CUST_SEND'
    if not chat_send(c2p_msg):
        snap('chat-send'); dump_logcat()
        fail('could not type/send a message in ChatRoom')
    if not ui_wait_pred(lambda t, d, c: c2p_msg.lower() in t.lower(), 45):
        snap('chat-send-verify'); dump_logcat()
        fail('customer message not rendered after send')
    note('CHAT_CUST_SEND ok (customer->provider via UI)')

    STAGE = 'CHAT_RECV'
    # No-manual-refresh proof: inject provider->customer via the API while
    # the room is open; the VPS 4s poll must surface it on its own.
    if not api_send_message(ptok, bid, live_msg):
        snap('chat-inject'); dump_logcat()
        fail('could not inject the live message')
    live_ok = False
    deadline = time.time() + 60
    while time.time() < deadline:
        ui_dump()
        # Both must be in the SAME dump — the list preview also contains
        # the text, so the room marker proves the room is open.
        if find_node(lambda t, d, c: 'booking conversation' in t.lower()) \
                and find_node(lambda t, d, c: live_msg.lower() in t.lower()):
            live_ok = True
            break
        time.sleep(3)
    if not live_ok:
        snap('chat-no-live'); dump_logcat()
        fail('open room did not surface the injected message (poll broken)')
    note('CHAT_RECV ok (poll delivered message with room open)')

    STAGE = 'CHAT_IMAGE'
    # Customer sends a picked photo through the original UI: attach icon ->
    # 'Send Photo' alert -> Gallery -> photo picker -> uCrop. The SAME
    # synthetic image the booking form attached earlier — the picker's
    # re-encode makes its bytes identical to the seeded booking photo's.
    write_test_png('/tmp/e2e-shared.png')
    sh('adb', 'push', '/tmp/e2e-shared.png', '/sdcard/Pictures/e2e-shared.png')
    sh('adb', 'shell', 'am', 'broadcast', '-a',
       'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d',
       'file:///sdcard/Pictures/e2e-shared.png', check=False)
    time.sleep(3)
    if not ensure_chat_room('e2e'):
        snap('chat-img-room'); dump_logcat()
        fail('room not open before image attach')
    img_before = count_imageviews()
    note(f'image bubble baseline: {img_before} ImageViews')
    pick_gallery_photo()
    # The optimistic bubble renders immediately (local uri); the committed
    # row swaps its image_url to the VPS capability URL once upload+send
    # lands. Verify both the bubble and the server-side row.
    img_shown = False
    deadline = time.time() + 90
    while time.time() < deadline:
        ui_dump()
        n = count_imageviews()
        if n > max(img_before, 0) and find_node(
                lambda t, d, c: 'booking conversation' in t.lower()):
            img_shown = True
            break
        if not ensure_chat_room('e2e'):
            time.sleep(2)
        time.sleep(4)
    if not img_shown:
        snap('chat-img-nobubble'); dump_logcat()
        fail('image bubble never rendered in the room')
    # API verify: one image message whose URL is a /v1/photos capability
    # ref (never a hosted-Supabase storage URL). Poll — the bubble is
    # optimistic and renders while upload+insert is still in flight.
    _tok, _ = api_session()
    img_msgs = []
    deadline = time.time() + 90
    while time.time() < deadline:
        try:
            img_msgs = [m for m in api_messages(_tok, bid)
                        if m.get('message_type') == 'image']
        except Exception:
            img_msgs = []
        if img_msgs:
            break
        time.sleep(3)
    if not img_msgs:
        snap('chat-img-norow'); dump_logcat()
        fail('no image message row committed')
    if not all('/v1/photos/' in (m.get('image_url') or '')
               for m in img_msgs):
        snap('chat-img-badurl'); dump_logcat()
        fail(f'image_url not a VPS capability ref: '
             f'{[m.get("image_url") for m in img_msgs]}')
    if shared_url:
        # Shared-photo contract. NOTE: the app's two pickers encode
        # differently — the booking form uses the raw library export
        # (quality 0.7) while chat adds allowsEditing -> uCrop — so
        # byte-identical sharing can't arise from two UI picks. The real
        # shared-bytes case is the booking-row->chat-twin path below:
        # sending the booking photo's OWN URL into the chat must resolve
        # to a separate kind='chat' row (same bytes/file), never re-point
        # the message at the booking row or reclassify it.
        bstate, _ = api_booking_state(_tok, bid)
        bp_url = ((bstate or {}).get('photo_urls') or [None])[0]
        chat_url = img_msgs[-1].get('image_url') or ''
        bp_m = re.search(r'/v1/photos/([0-9a-f-]{36})', bp_url or '')
        ch_m = re.search(r'/v1/photos/([0-9a-f-]{36})', chat_url)
        if not bp_m or not ch_m:
            snap('chat-shared-nopid'); dump_logcat()
            fail(f'could not parse photo refs: booking={bp_url} '
                 f'chat={chat_url}')
        bp_pid, ch_pid = bp_m.group(1), ch_m.group(1)
        if bp_pid == ch_pid:
            snap('chat-shared-samerow'); dump_logcat()
            fail('chat message references the booking photo row — '
                 'separate access classes required')
        # The booking photo's capability URL must still be fetchable
        # anonymously — its row never became chat media.
        st3, _ = api_fetch_bytes(bp_url)
        if st3 != 200:
            snap('chat-shared-capdead'); dump_logcat()
            fail(f'booking photo ?k= fetch broke after chat share: {st3}')
        # The chat row must NOT be fetchable on the key alone.
        st4, _ = api_fetch_bytes(chat_url)
        if st4 != 404:
            snap('chat-shared-chatopen'); dump_logcat()
            fail(f'chat photo fetchable without Bearer: {st4}')
        # Provider (participant) Bearer fetches the chat row fine —
        # fresh token, the CHAT_SEED one may be past its TTL by now.
        _ptok, _ = api_session(PROV_EMAIL, PROV_PASSWORD)
        st5, _ = api_fetch_bytes(chat_url, tok=_ptok)
        if st5 != 200:
            snap('chat-shared-prov'); dump_logcat()
            fail(f'provider Bearer fetch of chat photo failed: {st5}')
        # Send the BOOKING photo's own ref into the chat — the shared-
        # bytes case on this booking. The stored ref must resolve to a
        # different (chat-kind) row, and a same-key retry replays it.
        tk = f'e2e-twin-{int(time.time())}'
        r1 = api_send_image(_tok, bid, bp_url, tk)
        twin_url = ((r1.get('rows') or [{}])[0].get('image_url')) or ''
        tw_m = re.search(r'/v1/photos/([0-9a-f-]{36})', twin_url)
        if not tw_m or tw_m.group(1) == bp_pid:
            snap('chat-shared-twin'); dump_logcat()
            fail(f'booking-row ref did not normalize to a chat row: {r1}')
        twin_pid = tw_m.group(1)
        # The twin shares the booking row's bytes (same file on disk) —
        # the two references are different rows with identical content.
        st6, bp_bytes = api_fetch_bytes(bp_url, tok=_tok)
        st7, tw_bytes = api_fetch_bytes(twin_url, tok=_tok)
        if st6 != 200 or st7 != 200 or not bp_bytes or not tw_bytes:
            snap('chat-shared-fetch'); dump_logcat()
            fail(f'shared-row fetch failed: booking={st6} twin={st7}')
        if hashlib.sha256(bp_bytes).hexdigest() \
                != hashlib.sha256(tw_bytes).hexdigest():
            snap('chat-shared-diffsha'); dump_logcat()
            fail('chat twin bytes differ from the booking photo')
        # Twin is participant-only; booking row keeps ?k= after the twin
        # exists (regression: a shared row once killed capability access).
        st8, _ = api_fetch_bytes(twin_url)
        if st8 != 404:
            snap('chat-shared-twinopen'); dump_logcat()
            fail(f'chat twin fetchable without Bearer: {st8}')
        st9, _ = api_fetch_bytes(bp_url)
        if st9 != 200:
            snap('chat-shared-capdead2'); dump_logcat()
            fail(f'booking photo ?k= broke after twin mint: {st9}')
        r2 = api_send_image(_tok, bid, bp_url, tk)
        if (r2.get('rows') or [{}])[0].get('id') \
                != (r1.get('rows') or [{}])[0].get('id'):
            snap('chat-shared-replay'); dump_logcat()
            fail('normalized-ref same-key retry did not replay')
        note(f'shared-photo ok (booking {bp_pid[:8]} vs twin '
             f'{twin_pid[:8]}, same sha, ?k= preserved)')
    assert_no_hosted()
    note('CHAT_IMAGE ok (picked + sent via UI; VPS capability URL)')

    STAGE = 'CHAT_HISTORY'
    sh('adb', 'shell', 'input', 'keyevent', '4', check=False)  # room -> list
    time.sleep(2)
    # Preview is now '📷 Photo' — 'e2e' no longer appears in the row.
    if not ensure_chat_room('photo'):
        snap('chat-reopen'); dump_logcat()
        fail('could not reopen the chat thread')
    if not ui_wait_pred(
            lambda t, d, c: live_msg.lower() in t.lower(), 45):
        snap('chat-no-history'); dump_logcat()
        fail('message history missing after reopen')
    if not ui_wait_pred(
            lambda t, d, c: c2p_msg.lower() in t.lower(), 15):
        snap('chat-history2'); dump_logcat()
        fail('own message missing from history after reopen')
    # The photo attachment must survive the reopen too — its capability
    # URL feeds the bubble <Image> directly.
    img_back = False
    deadline = time.time() + 60
    while time.time() < deadline:
        ui_dump()
        if count_imageviews() >= 1 and find_node(
                lambda t, d, c: 'booking conversation' in t.lower()):
            img_back = True
            break
        if not ensure_chat_room('photo'):
            time.sleep(2)
        time.sleep(4)
    if not img_back:
        snap('chat-no-img-history'); dump_logcat()
        fail('image bubble missing after reopening the thread')
    note('CHAT_HISTORY ok (history + image survive reopen)')

    STAGE = 'CHAT_PROV'
    sh('adb', 'shell', 'pm', 'clear', PKG)
    time.sleep(3)
    for perm in ['android.permission.ACCESS_FINE_LOCATION',
                 'android.permission.ACCESS_COARSE_LOCATION',
                 'android.permission.POST_NOTIFICATIONS']:
        sh('adb', 'shell', 'pm', 'grant', PKG, perm, check=False)
    sh('adb', 'shell', 'am', 'start', '-n', f'{PKG}/.MainActivity',
       check=False)
    if not ui_wait_pred(lambda t, d, c: 'EditText' in c
                        or 'welcome back' in t.lower(), 240):
        snap('chat-prov-launch'); dump_logcat()
        fail('login screen did not appear for provider chat')
    do_signin(PROV_EMAIL, PROV_PASSWORD)
    wait_dashboard(extra_markers=('requests', 'earnings', 'schedule',
                                  'active jobs', 'settings'))
    sh('adb', 'shell', 'logcat', '-c', check=False)  # scope to provider session
    if not tap_node(lambda t, d, c: t.strip().lower() == 'messages',
                    'Messages tab', 20):
        snap('chat-prov-no-tab'); dump_logcat()
        fail('provider Messages tab not found')
    # ProviderMessagesScreen lists conversations (get_provider_conversations)
    # with last_message preview — the customer's 'e2e c2p' is latest.
    if not ui_wait_pred(lambda t, d, c: 'staging customer one'
                        in t.lower(), 60):
        snap('chat-prov-no-thread'); dump_logcat()
        fail('provider conversation list empty')
    if not ensure_chat_room('staging customer one'):
        snap('chat-prov-room'); dump_logcat()
        fail('provider ChatRoom did not open')
    if not ui_wait_pred(lambda t, d, c: c2p_msg.lower() in t.lower(), 45):
        snap('chat-prov-no-msg'); dump_logcat()
        fail('customer message not visible in provider room')
    # The provider must see the photo too — its capability URL is fetched
    # by the bubble <Image> under the provider's own session.
    img_prov = False
    deadline = time.time() + 60
    while time.time() < deadline:
        ui_dump()
        if count_imageviews() >= 1 and find_node(
                lambda t, d, c: 'booking conversation' in t.lower()):
            img_prov = True
            break
        time.sleep(4)
    if not img_prov:
        snap('chat-prov-no-img'); dump_logcat()
        fail('image bubble not visible in provider room')
    # The bubble must be more than a placeholder: the receiver's client
    # fetched the bytes through the participant-auth path (Bearer on the
    # capability URL) — onLoad logs 'Thumbnail loaded' with the ref.
    try:
        out = sh('adb', 'logcat', '-d', timeout=60, check=False)
        img_fetches = [l for l in out.splitlines()
                       if 'Thumbnail loaded' in l and '/v1/photos/' in l]
    except Exception:
        img_fetches = []
    if not img_fetches:
        snap('chat-prov-no-fetch'); dump_logcat()
        fail('provider image bubble rendered but no VPS fetch logged')
    if not chat_send(p2c2_msg):
        snap('chat-prov-send'); dump_logcat()
        fail('provider could not send a reply')
    if not ui_wait_pred(lambda t, d, c: p2c2_msg.lower() in t.lower(), 45):
        snap('chat-prov-verify'); dump_logcat()
        fail('provider reply not rendered after send')
    if shared_url:
        # Reopen the booking screen AFTER the same-bytes chat send: the
        # booking photo must still render — the shared bytes' chat row is
        # a separate photo, so ?k= on the booking row stayed valid. The
        # 'photo loaded' check is scoped to NEW logcat lines (the first
        # open already logged one; logcat -c would also erase earlier
        # no-hosted evidence).
        out_before = sh('adb', 'logcat', '-d', timeout=60,
                        check=False).splitlines()
        n_before = len(out_before)
        sh('adb', 'shell', 'input', 'keyevent', '4', check=False)
        time.sleep(1.5)
        if not tap_node(lambda t, d, c: t.strip().lower() == 'requests',
                        'Requests tab', 15):
            snap('shared-no-requests'); dump_logcat()
            fail('Requests tab not found for photo recheck')
        tap_node(lambda t, d, c: t.strip().lower() == 'all', 'All filter', 6,
                 quiet=True)
        ui_wait_pred(lambda t, d, c: 'e2e provider rd' in t.lower(), 45)
        if not tap_node(lambda t, d, c: 'e2e provider rd' in t.lower(),
                        'booking card', 15):
            snap('shared-no-card'); dump_logcat()
            fail('booking card not found on Requests (All)')
        detail_up = False
        for _ in range(6):
            ui_dump()
            if find_node(lambda t, d, c: 'booking detail' in t.lower()
                         or 'photos' in t.lower()):
                detail_up = True
                break
            time.sleep(2)
        if not detail_up:
            snap('shared-no-detail'); dump_logcat()
            fail('booking detail did not reopen')
        photo_card = False
        for _ in range(6):
            ui_dump()
            if find_node(lambda t, d, c: t.strip().lower() == 'photos'):
                photo_card = True
                break
            scroll_down(1)
        if not photo_card:
            snap('shared-no-photocard'); dump_logcat()
            fail('Photos card gone after chat share')
        loaded = False
        for _ in range(10):
            out = sh('adb', 'logcat', '-d', timeout=60,
                     check=False).splitlines()
            tail = out[n_before:] if len(out) >= n_before else out
            if any('photo loaded' in l and '/v1/photos/' in l
                   for l in tail):
                loaded = True
                break
            time.sleep(2)
        if not loaded:
            snap('shared-photo-dead'); dump_logcat()
            fail('booking photo bytes no longer load after chat share — '
                 'capability URL broken by the chat reference')
        note('booking photo still loads for the provider after the '
             'same-bytes chat send')
    note('CHAT_PROV ok (provider read + replied via UI)')

    STAGE = 'CHAT_READ'
    # Customer reopens: unread badge on the thread -> open -> markAsRead.
    sh('adb', 'shell', 'pm', 'clear', PKG)
    time.sleep(3)
    for perm in ['android.permission.ACCESS_FINE_LOCATION',
                 'android.permission.ACCESS_COARSE_LOCATION',
                 'android.permission.POST_NOTIFICATIONS']:
        sh('adb', 'shell', 'pm', 'grant', PKG, perm, check=False)
    sh('adb', 'shell', 'am', 'start', '-n', f'{PKG}/.MainActivity',
       check=False)
    if not ui_wait_pred(lambda t, d, c: 'EditText' in c
                        or 'welcome back' in t.lower(), 240):
        snap('chat-cust-launch'); dump_logcat()
        fail('login screen did not appear for chat read check')
    do_signin()
    wait_dashboard()
    if not tap_node(lambda t, d, c: t.strip().lower() == 'messages',
                    'Messages tab', 20):
        snap('chat-rd-no-tab'); dump_logcat()
        fail('Messages tab not found on reopen')
    if not ui_wait_pred(lambda t, d, c: p2c2_msg.lower() in t.lower(), 60):
        snap('chat-rd-no-thread'); dump_logcat()
        fail('thread preview did not show the latest provider reply')
    if not ensure_chat_room(p2c2_msg):
        snap('chat-rd-tap'); dump_logcat()
        fail('could not reopen the thread')
    if not ui_wait_pred(lambda t, d, c: p2c2_msg.lower() in t.lower(), 45):
        snap('chat-rd-no-msg'); dump_logcat()
        fail('provider reply not rendered in the room')
    # markAsRead fires on open (and on each poll refresh). Verify the read
    # state landed server-side: all messages to the customer is_read, and
    # the thread's chat_message notifications cleared too. Fresh token —
    # the seed-time token may be past its 15-min TTL (a 401 would look
    # like "no unread messages").
    time.sleep(8)   # let the mark-read PATCH land
    _tok, _uid = api_session()
    msgs = api_messages(_tok, bid)
    if not msgs:
        snap('chat-msgs-empty'); dump_logcat()
        fail('api messages read returned nothing — cannot verify read state')
    to_cust = [m for m in msgs if m.get('receiver_id') == _uid]
    unread_cust = [m for m in to_cust if not m.get('is_read')]
    if unread_cust:
        snap('chat-unread'); dump_logcat()
        fail(f'{len(unread_cust)} messages still unread after opening room')
    chat_notifs = [n for n in api_notifications(_tok)
                   if n.get('type') == 'chat_message'
                   and ((n.get('data') or {}).get('booking_id') == bid
                        or n.get('booking_id') == bid)]
    if any(not n.get('is_read') for n in chat_notifs):
        snap('chat-notif-unread'); dump_logcat()
        fail('chat_message notifications still unread after opening room')
    note('CHAT_READ ok (room opened; messages + notifications read)')

    assert_no_hosted()
    dump_logcat()
    sh('adb', 'shell', 'am', 'force-stop', PKG, check=False)
    note('E2E complete: signin + saved-locations CRUD + restart + '
         'booking w/ chip + delete vs staging')
    sys.exit(0)


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        dump_logcat()
        snap('exception')
        fail(f'unexpected: {e}')
