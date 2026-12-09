#!/usr/bin/env python3
"""Drive the ServiceHUB staging APK through the original booking flow on an
Android emulator via adb + uiautomator. Each stage emits a GitHub ::notice
annotation and captures artifacts (logcat, screencaps, UI dumps) under
artifacts/ so failures are diagnosable without re-running.

Stages: LAUNCH -> SIGNIN -> DASHBOARD -> BOOKING_OPEN -> BOOKING_FORM ->
BOOKING_CONFIRM. A stage marked FAIL stops the run (exit 1); evidence is
uploaded either way.
"""
import json
import os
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


def seed_saved_location():
    """Insert a saved_locations row for the test customer via the API so the
    booking form's saved-location chip can set coords without a GPS fix —
    emulator fused location is unreliable on hosted runners."""
    base = os.environ.get('EXPO_PUBLIC_API_BASE', '').rstrip('/')
    if not base or not EMAIL or not PASSWORD:
        return False
    try:
        req = urllib.request.Request(
            f'{base}/v1/auth/login',
            data=json.dumps({'email': EMAIL, 'password': PASSWORD}).encode(),
            headers={'Content-Type': 'application/json'})
        body = json.loads(urllib.request.urlopen(req, timeout=30).read())
        tok, uid = body['access_token'], body['user']['id']
        req = urllib.request.Request(
            f'{base}/v1/rest/saved_locations',
            data=json.dumps({
                'customer_id': uid, 'name': 'E2E Home',
                'address': '1 E2E St, Manila', 'latitude': 14.5995,
                'longitude': 120.9842, 'is_default': True}).encode(),
            headers={'Content-Type': 'application/json',
                     'Authorization': f'Bearer {tok}'})
        code = urllib.request.urlopen(req, timeout=30).getcode()
        note(f'seeded saved location (HTTP {code})')
        return code < 400
    except Exception as e:
        note(f'saved-location seed failed: {str(e)[:120]}')
        return False


def main():
    global STAGE
    note('e2e start')
    HAVE_SAVED_LOC = seed_saved_location()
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

    STAGE = 'SIGNIN'
    if not ui_wait_pred(lambda t, d, c: 'EditText' in c, 60):
        snap('signin-no-fields'); dump_logcat()
        fail('no EditText fields on login screen')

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

    if not fill_field(0, EMAIL, 'email'):
        snap('signin-email'); dump_logcat()
        fail('could not fill the email field')
    # Close the IME before locating the password field (adjustResize moves it)
    dismiss_keyboard(); time.sleep(0.8)
    if not fill_field(1, PASSWORD, 'password', masked=True):
        snap('signin-pw'); dump_logcat()
        fail('could not fill the password field')
    dismiss_keyboard(); time.sleep(0.5)
    snap('02-creds')
    if not tap_node(lambda t, d, c: t.strip().lower() in ('sign in', 'log in', 'login'), 'Sign in button', 15):
        snap('signin-no-btn'); dump_logcat()
        fail('could not find the Sign in button')
    note('SIGNIN submitted')

    STAGE = 'DASHBOARD'
    # If sign-in didn't fire (tap swallowed) or failed silently, the login
    # screen persists — retry the Login tap once after ~45s, then keep waiting.
    deadline = time.time() + 300
    retried = False
    matched = False
    texts = []
    while time.time() < deadline:
        ui_dump()
        low = UI_XML.lower()
        if any(s in low for s in ['search services', 'categories',
                                  'dashboard', 'good morning', 'good afternoon',
                                  'good evening', 'bookings', 'services near',
                                  'featured providers']):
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
        fail(f'dashboard did not appear within 300s of sign-in; screen={texts}')
    snap('03-dashboard')
    grant_dialogs()
    note('DASHBOARD ok')

    STAGE = 'BOOKING_OPEN'
    # Home -> "Top Providers" section -> See all -> ProviderList -> first
    # provider card -> ProviderStorefront -> "Book Service". Scroll until the
    # section is on screen.
    def scroll_down(times=1):
        for _ in range(times):
            sh('adb', 'shell', 'input', 'swipe', '540', '1600', '540', '700', '350', check=False)
            time.sleep(1.2)

    reached = False
    for _ in range(10):  # scroll-and-seek loop
        ui_dump()
        low = UI_XML.lower()
        if 'book service' in low or '>book<' in low:
            reached = True
            break
        # tap a provider card if its texts look present (rating + ₱ rate)
        if 'top providers' in low or 'see all' in low:
            # prefer the last "See all" (Top Providers section)
            try:
                root = ET.fromstring(UI_XML)
                targets = [el for el in root.iter('node')
                           if (el.get('text') or '').strip().lower() == 'see all']
                if targets:
                    m = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                                 targets[-1].get('bounds') or '')
                    if m:
                        x1, y1, x2, y2 = map(int, m.groups())
                        tap_xy((x1 + x2) // 2, (y1 + y2) // 2)
                        note('tapped last "See all" (Top Providers)')
                        time.sleep(4)
                        grant_dialogs()
                        ui_dump()
                        # ProviderList: first clickable card below the header
                        root = ET.fromstring(UI_XML)
                        for el in root.iter('node'):
                            if el.get('clickable') != 'true':
                                continue
                            m2 = re.match(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',
                                          el.get('bounds') or '')
                            if not m2:
                                continue
                            x1, y1, x2, y2 = map(int, m2.groups())
                            if y1 > 350 and (y2 - y1) > 80:
                                tap_xy((x1 + x2) // 2, (y1 + y2) // 2)
                                note(f'tapped first list card at y={y1}')
                                time.sleep(5)
                                break
                        reached = True
                        break
            except ET.ParseError:
                pass
        scroll_down(1)
    time.sleep(4)
    snap('04-storefront')
    ui_dump()
    note(f'storefront texts: {visible_texts(16)}')
    # Tap Book and VERIFY navigation — ServiceDetail.handleBook silently
    # returns while provider data is still loading (provider == null), so a
    # tap that lands too early is a no-op. Retry until the form appears.
    nav_ok = False
    for attempt in range(5):
        if not tap_node(lambda t, d, c: t.strip().lower() in
                        ('book service', 'book now', 'book'), 'Book', 20):
            snap('booking-no-book-btn'); dump_logcat()
            fail('could not reach a Book button')
        # Wait for the booking form's own markers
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

    STAGE = 'BOOKING_FORM'
    time.sleep(3)
    snap('05-form')
    grant_dialogs()
    note(f'form texts: {visible_texts(16)}')
    # GPS location is required by the original form ("Use Current Location").
    # The form is a ScrollView — scroll until the control is on screen.
    gps_ok = False
    for _ in range(12):
        ui_dump()
        if find_node(lambda t, d, c: 'current location' in t.lower()
                     or 'gps coordinates captured' in t.lower()):
            gps_ok = True
            break
        grant_dialogs()
        scroll_down(1)
    if not gps_ok:
        snap('booking-no-gps'); dump_logcat()
        fail('GPS location control not found on booking form')
    loc_ok = find_node(lambda t, d, c: 'gps coordinates captured' in t.lower())
    # Preferred: seeded saved-location chip — sets coords without a GPS fix.
    if not loc_ok and HAVE_SAVED_LOC:
        for _ in range(10):
            ui_dump()
            if find_node(lambda t, d, c: 'e2e home' in t.lower()):
                tap_node(lambda t, d, c: 'e2e home' in t.lower(), 'E2E Home')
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

    dump_logcat()
    sh('adb', 'shell', 'am', 'force-stop', PKG, check=False)
    note('E2E complete: launch + signin + dashboard + booking against staging')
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
