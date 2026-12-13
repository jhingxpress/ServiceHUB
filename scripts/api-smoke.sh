#!/usr/bin/env bash
# ServiceHub API smoke suite. Runs on the VPS against 127.0.0.1:8091.
# Seed credentials are read from /opt/servicehub/api.env (root-owned).
set -u
B=${API_BASE:-http://127.0.0.1:8091}
J() { python3 -c "import sys,json;d=json.load(sys.stdin);print(d$1)"; }
P() { echo "--- $1"; }
PASS=0; FAIL=0
ck() { if [ "$2" = "$3" ]; then echo "PASS $1"; PASS=$((PASS+1)); else echo "FAIL $1 got=[$2] want=[$3]"; FAIL=$((FAIL+1)); fi }

P "health"; ck "api /healthz" "$(curl -s -o /dev/null -w '%{http_code}' $B/healthz)" 200

C1=$(sudo -n /usr/local/sbin/servicehub-deploy seed-env | sed -n 's/^SEED_CUSTOMER_PASSWORD=//p')
C2=$(sudo -n /usr/local/sbin/servicehub-deploy seed-env | sed -n 's/^SEED_CUSTOMER2_PASSWORD=//p')
P1=$(sudo -n /usr/local/sbin/servicehub-deploy seed-env | sed -n 's/^SEED_PROVIDER_PASSWORD=//p')
P2=$(sudo -n /usr/local/sbin/servicehub-deploy seed-env | sed -n 's/^SEED_PROVIDER2_PASSWORD=//p')

P "login customer1"
L1=$(curl -s -X POST $B/v1/auth/login -H 'content-type: application/json' -d "{\"email\":\"customer1@staging.servicehub.local\",\"password\":\"$C1\"}")
AT1=$(echo "$L1" | J "['access_token']"); RT1=$(echo "$L1" | J "['refresh_token']")
ck "customer1 role" "$(echo "$L1" | J "['user']['role']")" customer
ck "access token present" "$([ -n "$AT1" ] && echo yes)" yes

P "bad login"
ck "wrong password 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/auth/login -H 'content-type: application/json' -d '{"email":"customer1@staging.servicehub.local","password":"nope"}')" 401

P "me"
ck "/v1/me 200" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/me -H "Authorization: Bearer $AT1")" 200
ck "/v1/me unauth 401" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/me)" 401

P "rest surface + browse"
ck "rest services 200" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/rest/services -H "Authorization: Bearer $AT1")" 200
SVCS=$(curl -s "$B/v1/services" -H "Authorization: Bearer $AT1")
SVC=$(echo "$SVCS" | J "['services'][0]['id']")
ck "services count>=2" "$(echo "$SVCS" | J "['services'].__len__() >= 2")" True

P "booking create (customer1)"
BK=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-15T10:00:00Z\",\"address\":\"1 Test St\",\"notes\":\"staging test\"}")
BID=$(echo "$BK" | J "['booking']['id']")
ck "booking created" "$([ -n "$BID" ] && [ "$BID" != None ] && echo yes)" yes
ck "booking status pending" "$(echo "$BK" | J "['booking']['status']")" pending
ck "customer1 reads own booking" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/bookings/$BID -H "Authorization: Bearer $AT1")" 200

P "provider access"
L2=$(curl -s -X POST $B/v1/auth/login -H 'content-type: application/json' -d "{\"email\":\"provider1@staging.servicehub.local\",\"password\":\"$P1\"}")
AT2=$(echo "$L2" | J "['access_token']")
ck "provider role" "$(echo "$L2" | J "['user']['role']")" provider
ck "provider reads assigned booking" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/bookings/$BID -H "Authorization: Bearer $AT2")" 200
ck "provider accepts booking" "$(curl -s -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}' | J "['booking']['status']")" accepted
ck "status persisted" "$(curl -s $B/v1/bookings/$BID -H "Authorization: Bearer $AT1" | J "['booking']['status']")" accepted

P "unrelated customer blocked"
L3=$(curl -s -X POST $B/v1/auth/login -H 'content-type: application/json' -d "{\"email\":\"customer2@staging.servicehub.local\",\"password\":\"$C2\"}")
AT3=$(echo "$L3" | J "['access_token']")
ck "customer2 GET booking -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/bookings/$BID -H "Authorization: Bearer $AT3")" 404
ck "customer2 PATCH (valid transition) -> 404" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT3" -H 'content-type: application/json' -d '{"status":"cancelled"}')" 404
# customer2 legitimately owns bookings (cross-customer key test below), so
# assert BID absence rather than an empty list.
ck "customer2 list excludes booking" "$(curl -s $B/v1/bookings -H "Authorization: Bearer $AT3" | grep -oF "$BID" | wc -l)" 0
# Role-gate contract: a customer attempting a PROVIDER-only transition is
# rejected at the role check (400) before object lookup — the booking is
# untouched. This is distinct from the 404 row-visibility rule above.
ck "customer role cannot do provider transition -> 400" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT3" -H 'content-type: application/json' -d '{"status":"accepted"}')" 400
ck "booking still accepted (unchanged)" "$(curl -s $B/v1/bookings/$BID -H "Authorization: Bearer $AT1" | J "['booking']['status']")" accepted
ck "rest bookings scoped" "$(curl -s $B/v1/rest/bookings -H "Authorization: Bearer $AT3" | grep -oF "$BID" | wc -l)" 0

P "provider lifecycle chain (typed route)"
ck "repeat accept -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}')" 409
ck "skip ahead pending->... accepted->in_progress -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"in_progress"}')" 409
ck "accepted -> on_the_way" "$(curl -s -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"on_the_way"}' | J "['booking']['status']")" on_the_way
ck "on_the_way -> arrived" "$(curl -s -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"arrived"}' | J "['booking']['status']")" arrived
ck "arrived -> in_progress" "$(curl -s -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"in_progress"}' | J "['booking']['status']")" in_progress
ck "customer cancel in_progress -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d '{"status":"cancelled"}')" 409
ck "in_progress -> completed" "$(curl -s -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"completed"}' | J "['booking']['status']")" completed
ck "completed terminal -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"on_the_way"}')" 409

P "reject path"
BK2=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-16T10:00:00Z\",\"address\":\"2 Test St\"}")
BID2=$(echo "$BK2" | J "['booking']['id']")
ck "booking2 rejected" "$(curl -s -X PATCH $B/v1/bookings/$BID2/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"rejected"}' | J "['booking']['status']")" rejected
ck "rejected terminal -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID2/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}')" 409

P "cancel path (rest PATCH parity)"
BK3=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-17T10:00:00Z\",\"address\":\"3 Test St\"}")
BID3=$(echo "$BK3" | J "['booking']['id']")
curl -s -X PATCH $B/v1/bookings/$BID3/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}' >/dev/null
ck "rest cancel accepted booking" "$(curl -s -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$BID3\",\"patch\":{\"status\":\"cancelled\"}}" | J "['rows'][0]['status']")" cancelled
ck "cancelled terminal -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$BID3\",\"patch\":{\"status\":\"cancelled\"}}")" 409
ck "customer2 rest PATCH -> 404" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT3" -H 'content-type: application/json' -d "{\"id\":\"$BID\",\"patch\":{\"status\":\"cancelled\"}}")" 404

P "unrelated provider blocked"
LP2=$(curl -s -X POST $B/v1/auth/login -H 'content-type: application/json' -d "{\"email\":\"provider2@staging.servicehub.local\",\"password\":\"$P2\"}")
ATP2=$(echo "$LP2" | J "['access_token']")
ck "provider2 login" "$([ -n "$ATP2" ] && [ "$ATP2" != None ] && echo yes)" yes
ck "provider2 GET booking -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/bookings/$BID -H "Authorization: Bearer $ATP2")" 404
ck "provider2 PATCH (provider-valid transition) -> 404" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $ATP2" -H 'content-type: application/json' -d '{"status":"accepted"}')" 404
ck "provider2 list excludes booking" "$(curl -s "$B/v1/bookings" -H "Authorization: Bearer $ATP2" | grep -c "$BID" || true)" 0
ck "provider2 rest PATCH -> 404" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $ATP2" -H 'content-type: application/json' -d "{\"id\":\"$BID\",\"patch\":{\"status\":\"accepted\"}}")" 404

P "refresh rotation"
R=$(curl -s -X POST $B/v1/auth/refresh -H 'content-type: application/json' -d "{\"refresh_token\":\"$RT1\"}")
NAT=$(echo "$R" | J "['access_token']"); NRT=$(echo "$R" | J "['refresh_token']")
ck "new access issued" "$([ -n "$NAT" ] && [ "$NAT" != "$AT1" ] && echo yes)" yes
ck "old refresh reuse -> 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/auth/refresh -H 'content-type: application/json' -d "{\"refresh_token\":\"$RT1\"}")" 401
ck "new access works" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/me -H "Authorization: Bearer $NAT")" 200

P "logout revokes"
curl -s -X POST $B/v1/auth/logout -H 'content-type: application/json' -d "{\"refresh_token\":\"$NRT\"}" >/dev/null
ck "refresh after logout -> 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/auth/refresh -H 'content-type: application/json' -d "{\"refresh_token\":\"$NRT\"}")" 401

P "booking idempotency (lost response + concurrent retry)"
KEY="smoke-idem-$(date +%s)-$RANDOM"
IDEM_DIR=$(mktemp -d 2>/dev/null || mktemp -d -p ~)
IDEM_ADDR="4 Idem St $KEY"
IDEM_BODY="{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-18T10:00:00Z\",\"address\":\"$IDEM_ADDR\",\"client_key\":\"$KEY\"}"
IR1=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$IDEM_BODY")
ID1=$(echo "$IR1" | J "['booking']['id']")
ck "keyed booking created" "$([ -n "$ID1" ] && [ "$ID1" != None ] && echo yes)" yes
# Retry after discarding the first response must return the same booking.
IR2=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$IDEM_BODY")
ID2=$(echo "$IR2" | J "['booking']['id']")
ck "retry returns same booking id" "$ID2" "$ID1"
# Concurrent submissions with the same key: both must return that booking.
curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$IDEM_BODY" > "$IDEM_DIR/idem1.json" &
curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$IDEM_BODY" > "$IDEM_DIR/idem2.json" &
wait
C1R=$(J "['booking']['id']" < "$IDEM_DIR/idem1.json"); C2R=$(J "['booking']['id']" < "$IDEM_DIR/idem2.json")
ck "concurrent A returns same id" "$C1R" "$ID1"
ck "concurrent B returns same id" "$C2R" "$ID1"
ck "exactly one booking for key" "$(curl -s $B/v1/bookings -H "Authorization: Bearer $AT1" | grep -oF "$IDEM_ADDR" | wc -l)" 1
ck "exactly one provider notification" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$ID1' and n['type']=='booking_created'))")" 1
# A new, intentional booking (different key, and none) still creates rows.
NB1=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-19T10:00:00Z\",\"address\":\"5 New St\",\"client_key\":\"$KEY-b\"}")
ck "new keyed booking distinct" "$(echo "$NB1" | J "['booking']['id'] != '$ID1'")" True
NB2=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-19T11:00:00Z\",\"address\":\"6 New St\"}")
ck "unkeyed booking still works" "$(echo "$NB2" | J "['booking']['status']")" pending
# Keys are scoped per customer: another customer reusing the same key with
# identical details gets their OWN booking + provider notification, not a 409.
XC=$(curl -s -X POST $B/v1/bookings -H "Authorization: Bearer $AT3" -H 'content-type: application/json' -d "$IDEM_BODY")
XID=$(echo "$XC" | J "['booking']['id']")
ck "customer2 same key + same details -> own booking" "$([ -n "$XID" ] && [ "$XID" != None ] && [ "$XID" != "$ID1" ] && echo yes)" yes
ck "customer2 own-booking status pending" "$(echo "$XC" | J "['booking']['status']")" pending
ck "customer2 booking gets provider notification" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$XID' and n['type']=='booking_created'))")" 1
# Same-customer replay is still idempotent; changed payload is still a 409.
ck "customer2 replay returns own booking" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings -H "Authorization: Bearer $AT3" -H 'content-type: application/json' -d "$IDEM_BODY")" 200
ck "customer2 same key + changed details -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings -H "Authorization: Bearer $AT3" -H 'content-type: application/json' -d "{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-20T10:00:00Z\",\"address\":\"Other St\",\"client_key\":\"$KEY\"}")" 409
ck "same key + different details -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"service_id\":\"$SVC\",\"scheduled_at\":\"2026-01-21T10:00:00Z\",\"address\":\"Different Addr\",\"client_key\":\"$KEY\"}")" 409
# Same payload again is still a valid replay, not a conflict.
ck "same key + same details -> 200 replay" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$IDEM_BODY")" 200

P "photo upload + fetch roundtrip"
printf 'x\x89PNG\r\n\x1a\nsmokepng' > "$IDEM_DIR/s.png"
PH=$(curl -s -X POST $B/v1/bookings/$BID/photos -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/s.png")
PID=$(echo "$PH" | J "['photo']['id']")
ck "photo uploaded 201" "$([ -n "$PID" ] && [ "$PID" != None ] && echo yes)" yes
ck "photo fetchable" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$PID -H "Authorization: Bearer $AT1")" 200
ck "provider can fetch photo" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$PID -H "Authorization: Bearer $AT2")" 200
ck "provider2 cannot fetch photo -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$PID -H "Authorization: Bearer $ATP2")" 404
ck "dup upload same photo id" "$(curl -s -X POST $B/v1/bookings/$BID/photos -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/s.png" | J "['photo']['id']")" "$PID"
ck "non-image rejected -> 415" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings/$BID/photos -H "Authorization: Bearer $AT1" -H 'content-type: text/plain' --data-binary 'hello')" 415
ck "photo list has 1" "$(curl -s $B/v1/bookings/$BID/photos -H "Authorization: Bearer $AT1" | J "['photos'].__len__()")" 1

P "photo audit route closed"
# The dry-run audit is an operator CLI (scripts/photo-orphan-audit.js) —
# it must not be reachable through the public API for any role.
ck "audit route unauth -> 404" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/maintenance/photo-audit")" 404
ck "audit route customer -> 404" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/maintenance/photo-audit" -H "Authorization: Bearer $AT1")" 404
ck "audit route provider -> 404" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/maintenance/photo-audit" -H "Authorization: Bearer $AT2")" 404

P "original-app parity"
# Pre-booking upload + capability URL (facade storage.from().upload path).
UP=$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/s.png")
UID2=$(echo "$UP" | J "['photo']['id']"); UKEY=$(echo "$UP" | J "['photo']['access_key']")
ck "pre-booking upload ok" "$([ -n "$UID2" ] && [ "$UID2" != None ] && echo yes)" yes
ck "capability URL fetch -> 200" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/photos/$UID2?k=$UKEY")" 200
ck "no-credential photo fetch -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$UID2)" 404
ck "upload dedupe returns same id" "$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/s.png" | J "['photo']['id']")" "$UID2"
# REST bookings insert must notify the provider in-transaction (facade path).
PROV=$(curl -s $B/v1/bookings/$BID -H "Authorization: Bearer $AT1" | J "['booking']['provider_id']")
RB=$(curl -s -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"provider_id\":\"$PROV\",\"location\":\"smoke REST\",\"scheduled_date\":\"2026-02-01\",\"scheduled_time\":\"10:00:00\",\"photo_urls\":[\"$B/v1/photos/$UID2?k=$UKEY\"]}")
RBID=$(echo "$RB" | J "['rows'][0]['id']")
ck "REST booking insert 201" "$([ -n "$RBID" ] && [ "$RBID" != None ] && echo yes)" yes
ck "REST booking notifies provider" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RBID' and n['type']=='booking_created'))")" 1
# Retry after a lost response: identical REST insert returns the original
# booking (natural-key dedupe), never a duplicate booking or notification.
RB_RETRY=$(curl -s -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"provider_id\":\"$PROV\",\"location\":\"smoke REST\",\"scheduled_date\":\"2026-02-01\",\"scheduled_time\":\"10:00:00\",\"photo_urls\":[\"$B/v1/photos/$UID2?k=$UKEY\"]}")
ck "REST booking retry returns same id" "$(echo "$RB_RETRY" | J "['rows'][0]['id']")" "$RBID"
ck "retry did not add a notification" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RBID' and n['type']=='booking_created'))")" 1
ck "REST booking changed payload is a new booking" "$(curl -s -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"provider_id\":\"$PROV\",\"location\":\"smoke REST changed\",\"scheduled_date\":\"2026-02-01\",\"scheduled_time\":\"10:00:00\"}" | python3 -c "import sys,json;d=json.load(sys.stdin);r=d['rows'][0];print(r['id'] != '$RBID' and r['status']=='pending')")" True
# client_key contract on the REST path — same semantics as POST /v1/bookings:
# replay returns the original booking, changed details with the same key 409,
# and a different key intentionally creates a separate booking.
CK1="smoke-ck-$RANDOM"
RCK=$(curl -s -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"provider_id\":\"$PROV\",\"location\":\"smoke CK\",\"scheduled_date\":\"2026-02-02\",\"scheduled_time\":\"11:00:00\",\"client_key\":\"$CK1\"}")
RCKID=$(echo "$RCK" | J "['rows'][0]['id']")
ck "REST client_key insert" "$([ -n "$RCKID" ] && [ "$RCKID" != None ] && echo yes)" yes
RCK_REPLAY=$(curl -s -w '\n%{http_code}' -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"provider_id\":\"$PROV\",\"location\":\"smoke CK\",\"scheduled_date\":\"2026-02-02\",\"scheduled_time\":\"11:00:00\",\"client_key\":\"$CK1\"}")
ck "REST client_key replay same id" "$(echo "$RCK_REPLAY" | head -1 | J "['rows'][0]['id']")" "$RCKID"
ck "REST client_key replay is 200" "$(echo "$RCK_REPLAY" | tail -1)" 200
ck "REST client_key replay did not re-notify" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RCKID'))")" 1
ck "REST client_key changed details -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"provider_id\":\"$PROV\",\"location\":\"smoke CK other\",\"scheduled_date\":\"2026-02-02\",\"scheduled_time\":\"11:00:00\",\"client_key\":\"$CK1\"}")" 409
ck "REST different key -> separate booking" "$(curl -s -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"provider_id\":\"$PROV\",\"location\":\"smoke CK\",\"scheduled_date\":\"2026-02-02\",\"scheduled_time\":\"11:00:00\",\"client_key\":\"$CK1-b\"}" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['rows'][0]['id'] != '$RCKID')")" True
# REST notifications: client-side createNotification dedupes vs API-emitted
# notifications; a non-party recipient is refused.
NR=$(curl -s -X POST $B/v1/rest/notifications -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"user_id\":\"$PROV\",\"type\":\"booking_submitted\",\"title\":\"dup\",\"body\":\"dup\",\"data\":{\"booking_id\":\"$RBID\"}}")
ck "client notification deduped" "$(echo "$NR" | J "['rows'].__len__()")" 0
NR2=$(curl -s -X POST $B/v1/rest/notifications -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"user_id\":\"$PROV\",\"type\":\"review_request\",\"title\":\"t\",\"body\":\"b\",\"data\":{\"booking_id\":\"$RBID\"}}")
ck "distinct notification inserts" "$(echo "$NR2" | J "['rows'].__len__()")" 1
C2ID=$(curl -s $B/v1/me -H "Authorization: Bearer $AT3" | J "['user']['id']")
ck "notification to non-party -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/notifications -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"user_id\":\"$C2ID\",\"type\":\"x\",\"data\":{\"booking_id\":\"$RBID\"}}")" 403
# Client-side status notification dedupes vs the REST PATCH transition.
curl -s -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"id\":\"$RBID\",\"patch\":{\"status\":\"accepted\"}}" > /dev/null
SR=$(curl -s -X POST $B/v1/rest/notifications -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"user_id\":\"$(curl -s $B/v1/me -H "Authorization: Bearer $AT1" | J "['user']['id']")\",\"type\":\"booking_accepted\",\"title\":\"dup\",\"body\":\"dup\",\"data\":{\"booking_id\":\"$RBID\"}}")
ck "client status notification deduped" "$(echo "$SR" | J "['rows'].__len__()")" 0
# mark_messages_read via the rpc surface (original ChatRoomScreen call).
ck "rpc mark_messages_read" "$(curl -s -X POST $B/v1/rpc/mark_messages_read -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"p_booking_id\":\"$BID\",\"p_user_id\":\"$C2ID\"}" | python3 -c "import sys,json;d=json.load(sys.stdin);print('marked' in d or 'marked' in str(d))")" True

P "booking chat"
CHAT_KEY="smoke-chat-$(date +%s)-$RANDOM"
CM=$(curl -s -X POST $B/v1/bookings/$BID/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"content\":\"smoke hello\",\"client_key\":\"$CHAT_KEY\"}")
MID=$(echo "$CM" | J "['message']['id']")
ck "chat send -> 201" "$([ -n "$MID" ] && [ "$MID" != None ] && echo yes)" yes
ck "chat replay same key -> same id" "$(curl -s -X POST $B/v1/bookings/$BID/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"content\":\"smoke hello\",\"client_key\":\"$CHAT_KEY\"}" | J "['message']['id']")" "$MID"
ck "chat same key diff content -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings/$BID/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"content\":\"different\",\"client_key\":\"$CHAT_KEY\"}")" 409
ck "provider sees message" "$(curl -s $B/v1/bookings/$BID/messages -H "Authorization: Bearer $AT2" | grep -c 'smoke hello')" 1
ck "provider replies -> 201" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings/$BID/messages -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"content":"provider reply"}')" 201
ck "customer2 cannot list -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/bookings/$BID/messages -H "Authorization: Bearer $AT3")" 404
ck "provider2 cannot send -> 404" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/bookings/$BID/messages -H "Authorization: Bearer $ATP2" -H 'content-type: application/json' -d '{"content":"x"}')" 404
ck "mark read" "$(curl -s -X POST $B/v1/bookings/$BID/messages/read -H "Authorization: Bearer $AT1" | J "['marked'] >= 0")" True
# ProviderMessagesScreen's thread list (original app rpc).
CONV=$(curl -s -X POST $B/v1/rpc/get_provider_conversations -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"p_provider_id\":\"$PROV\"}")
ck "rpc get_provider_conversations has thread" "$(echo "$CONV" | python3 -c "import sys,json;d=json.load(sys.stdin);print(any(r.get('booking_id')=='$BID' for r in d if isinstance(r,dict)))")" True
ck "rpc get_provider_conversations forbidden for others" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rpc/get_provider_conversations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"p_provider_id\":\"$PROV\"}")" 403
# Chat is closed for bookings without an engaged provider (pending/rejected).
NB2ID=$(echo "$NB2" | J "['booking']['id']")
ck "pending booking chat -> 403" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/bookings/$NB2ID/messages -H "Authorization: Bearer $AT1")" 403
ck "rejected booking chat -> 403" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/bookings/$BID2/messages -H "Authorization: Bearer $AT1")" 403
# The app's actual write path (.from('messages').insert) must honor the
# same CHAT_STATUSES gate the dedicated endpoint enforces.
ck "REST message on pending booking -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$NB2ID\",\"receiver_id\":\"$PROV\",\"content\":\"x\",\"message_type\":\"text\"}")" 403
ck "REST message on accepted booking -> 201" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":\"smoke chat gate\",\"message_type\":\"text\"}")" 201
# client_key dedupe on REST messages — the app's actual send path. A
# committed send whose response is lost replays the original row; a reused
# key with a changed payload conflicts; a different key intentionally
# creates a separate message; concurrent retries collapse to one message
# and one chat_message notification (both live in the same transaction).
MCK="smoke-mck-$RANDOM"
MCK_BODY="{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":\"rest mck hello\",\"message_type\":\"text\",\"client_key\":\"$MCK\"}"
RM=$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$MCK_BODY")
RMID=$(echo "$RM" | J "['rows'][0]['id']")
ck "REST msg client_key insert -> id" "$([ -n "$RMID" ] && [ "$RMID" != None ] && echo yes)" yes
RM_REPLAY=$(curl -s -w '\n%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$MCK_BODY")
ck "REST msg replay same id" "$(echo "$RM_REPLAY" | head -1 | J "['rows'][0]['id']")" "$RMID"
ck "REST msg replay is 200" "$(echo "$RM_REPLAY" | tail -1)" 200
ck "REST msg replay did not re-notify" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RBID' and n.get('type')=='chat_message' and 'rest mck hello' in (n.get('body') or '')))")" 1
ck "REST msg same key diff content -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":\"rest mck changed\",\"message_type\":\"text\",\"client_key\":\"$MCK\"}")" 409
ck "REST msg new key same text -> separate row" "$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":\"rest mck hello\",\"message_type\":\"text\",\"client_key\":\"$MCK-b\"}" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['rows'][0]['id'] != '$RMID')")" True
# Concurrent identical retries — ON CONFLICT serializes racers; exactly one
# insert commits, the rest replay the same row, one notification total.
MCKR="smoke-mckr-$RANDOM"
for i in 1 2 3 4; do
  curl -s -o "$IDEM_DIR/m$i.json" -w '%{http_code}' -X POST $B/v1/rest/messages \
    -H "Authorization: Bearer $AT1" -H 'content-type: application/json' \
    -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":\"rest mck race\",\"message_type\":\"text\",\"client_key\":\"$MCKR\"}" \
    > "$IDEM_DIR/m$i.code" &
done
wait
ck "REST msg race: all replays same id" "$(for i in 1 2 3 4; do J "['rows'][0]['id']" < "$IDEM_DIR/m$i.json"; done | sort -u | wc -l | tr -d ' ')" 1
ck "REST msg race: exactly one 201" "$(for i in 1 2 3 4; do cat "$IDEM_DIR/m$i.code"; echo; done | grep -c '^201$')" 1
ck "REST msg race: one message row" "$(curl -s $B/v1/bookings/$RBID/messages -H "Authorization: Bearer $AT1" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for m in d['messages'] if m.get('content')=='rest mck race'))")" 1
ck "REST msg race: one notification" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RBID' and n.get('type')=='chat_message' and 'rest mck race' in (n.get('body') or '')))")" 1

# Chat photo attachments — the VPS path the app now uses: upload unlinked
# via /v1/uploads (capability URL), send a REST image message carrying
# /v1/photos/<id>, which claims the photo onto the booking in the same
# transaction so bearer access is limited to its two participants.
# Fresh bytes — s.png already exists bound to $BID from the booking-photo
# dedupe path, so a distinct file keeps this photo genuinely unlinked.
printf 'c\x89PNG\r\n\x1a\nchatpng%s' "$RANDOM" > "$IDEM_DIR/c.png"
CKP=$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/c.png")
CPID=$(echo "$CKP" | J "['photo']['id']"); CKEY=$(echo "$CKP" | J "['photo']['access_key']")
ck "chat photo upload -> id" "$([ -n "$CPID" ] && [ "$CPID" != None ] && echo yes)" yes
ck "unlinked chat photo denied to other party -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$CPID -H "Authorization: Bearer $AT2")" 404
IMCK="smoke-imck-$RANDOM"
IM_BODY="{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$CPID?k=$CKEY\",\"client_key\":\"$IMCK\"}"
IM=$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$IM_BODY")
IMID=$(echo "$IM" | J "['rows'][0]['id']")
ck "image message insert -> id" "$([ -n "$IMID" ] && [ "$IMID" != None ] && echo yes)" yes
ck "attachment claimed: provider fetches photo" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$CPID -H "Authorization: Bearer $AT2")" 200
ck "attachment claimed: stranger -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$CPID -H "Authorization: Bearer $AT3")" 404
# Chat media requires authenticated participant access — the ?k=
# capability no longer fetches a photo referenced by a message.
ck "chat photo: capability key alone -> 404" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/photos/$CPID?k=$CKEY")" 404
ck "chat photo: no credentials -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$CPID)" 404
# Booking photos keep the capability model — UID2 is bound to $BID via
# photo_urls only, never referenced by a message.
ck "booking photo: capability key -> 200" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/photos/$UID2?k=$UKEY")" 200
IM_REPLAY=$(curl -s -w '\n%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$IM_BODY")
ck "image msg replay same id" "$(echo "$IM_REPLAY" | head -1 | J "['rows'][0]['id']")" "$IMID"
ck "image msg replay is 200" "$(echo "$IM_REPLAY" | tail -1)" 200
ck "image replay did not re-notify" "$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RBID' and n.get('type')=='chat_message' and (n.get('body') or '')=='photo'))")" 1
# Same key + a DIFFERENT attachment must conflict (not silently swap).
printf 'y\x89PNG\r\n\x1a\notherpng' > "$IDEM_DIR/s2.png"
OP=$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/s2.png")
OPID=$(echo "$OP" | J "['photo']['id']"); OPKEY=$(echo "$OP" | J "['photo']['access_key']")
ck "image same key diff attachment -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$OPID?k=$OPKEY\",\"client_key\":\"$IMCK\"}")" 409
ck "deliberate 2nd send same photo -> new row" "$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$CPID?k=$CKEY\",\"client_key\":\"$IMCK-b\"}" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['rows'][0]['id'] != '$IMID')")" True
# Someone else's photo cannot be attached: uploader mismatch rolls back
# the whole send (no message row, no notification).
FKP=$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT3" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/c.png")
FPID=$(echo "$FKP" | J "['photo']['id']"); FKEY=$(echo "$FKP" | J "['photo']['access_key']")
ck "foreign attachment -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$FPID?k=$FKEY\",\"client_key\":\"$IMCK-f\"}")" 403
ck "foreign photo stays unlinked" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$FPID -H "Authorization: Bearer $AT1")" 404
ck "no phantom image message" "$(curl -s $B/v1/rest/messages -H "Authorization: Bearer $AT1" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for m in d['rows'] if m.get('client_key')=='$IMCK-f'))")" 0
# An attachment bound to this booking can't be re-bound to another one.
ck "claimed photo on other booking -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$BID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$CPID?k=$CKEY\",\"client_key\":\"$IMCK-x\"}")" 403
# Re-uploading the SAME bytes after the photo was claimed must mint a
# fresh unlinked row (not hand back the bound one), so sending the same
# image to a different conversation can claim it — the path the app hits
# whenever a user re-sends a picture to a new booking's chat.
RUP=$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/c.png")
RPID=$(echo "$RUP" | J "['photo']['id']"); RKEY=$(echo "$RUP" | J "['photo']['access_key']")
ck "re-upload of claimed bytes -> fresh id" "$([ -n "$RPID" ] && [ "$RPID" != None ] && [ "$RPID" != "$CPID" ] && echo yes)" yes
ck "re-uploaded attachment claims -> id" "$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$RPID?k=$RKEY\",\"client_key\":\"$IMCK-r\"}" | J "['rows'][0]['id']" | python3 -c "import sys,uuid;u=sys.stdin.read().strip();print('ok' if u and u!='None' else 'bad')")" ok
# The stored reference normalizes onto the bound photo — the message
# carries the durable booking-linked attachment, not the unlinked dup.
ck "stored ref normalized to bound photo" "$(curl -s $B/v1/rest/messages -H "Authorization: Bearer $AT1" | python3 -c "import sys,json;d=json.load(sys.stdin);print([ (m.get('image_url') or '') for m in d['rows'] if m.get('client_key')=='$IMCK-r'][0])" | grep -c "/v1/photos/$CPID")" 1
# A same-key retry carrying the RAW duplicate URL must still replay the
# normalized row — the contract compares canonical references.
ck "normalized-ref retry replays -> 200" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$RPID?k=$RKEY\",\"client_key\":\"$IMCK-r\"}")" 200

# ── Shared-photo case: s.png's bytes live on $RBID as a declared booking
# photo (UID2, via photo_urls) — sending the identical bytes into the
# chat must mint a SEPARATE kind='chat' row, never re-point the message
# at (or reclassify) the booking row, so the booking photo's capability
# access survives untouched.
SHP=$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/s.png")
SHPID=$(echo "$SHP" | J "['photo']['id']"); SHKEY=$(echo "$SHP" | J "['photo']['access_key']")
ck "shared bytes -> fresh unlinked row" "$([ -n "$SHPID" ] && [ "$SHPID" != None ] && [ "$SHPID" != "$UID2" ] && [ "$SHPID" != "$PID" ] && echo yes)" yes
SPK="smoke-spk-$RANDOM"
ck "shared-bytes image msg -> id" "$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$SHPID?k=$SHKEY\",\"client_key\":\"$SPK\"}" | J "['rows'][0]['id']" | python3 -c "import sys,uuid;u=sys.stdin.read().strip();print('ok' if u and u!='None' else 'bad')")" ok
# The stored chat ref keeps pointing at its OWN (chat-kind) row — the two
# references resolve to different photo rows for identical bytes.
ck "chat ref is its own row, not the booking row" "$(curl -s $B/v1/rest/messages -H "Authorization: Bearer $AT1" | python3 -c "import sys,json;d=json.load(sys.stdin);print([ (m.get('image_url') or '') for m in d['rows'] if m.get('client_key')=='$SPK'][0])" | grep -c "/v1/photos/$SHPID")" 1
# The booking photo's capability URL is untouched — THE regression check.
ck "shared booking photo: ?k= still 200" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/photos/$UID2?k=$UKEY")" 200
# The chat copy is participant-only.
ck "shared chat row: ?k= alone -> 404" "$(curl -s -o /dev/null -w '%{http_code}' "$B/v1/photos/$SHPID?k=$SHKEY")" 404
ck "shared chat row: participant -> 200" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$SHPID -H "Authorization: Bearer $AT2")" 200
ck "shared chat row: stranger -> 404" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$SHPID -H "Authorization: Bearer $AT3")" 404
# The booking photo list carries booking rows only — chat bindings don't
# pollute it or the 8-photo quota.
ck "photo list excludes chat rows" "$(curl -s $B/v1/bookings/$RBID/photos -H "Authorization: Bearer $AT1" | python3 -c "import sys,json;d=json.load(sys.stdin);ids=[p['id'] for p in d['photos']];print('$UID2' in ids and '$SHPID' not in ids and '$CPID' not in ids and '$RPID' not in ids)")" True
# A send carrying the BOOKING-row URL (pre-migration clients, photo_urls
# echoes) normalizes onto the chat row — the same-key replay contract
# holds across normalization.
ck "booking-row ref same-key retry -> 200 replay" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$UID2?k=$UKEY\",\"client_key\":\"$SPK\"}")" 200
SPK2="smoke-spk2-$RANDOM"
SP2=$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$UID2?k=$UKEY\",\"client_key\":\"$SPK2\"}")
ck "booking-row ref new key -> resolves to chat row" "$(echo "$SP2" | python3 -c "import sys,json;d=json.load(sys.stdin);u=(d['rows'][0].get('image_url') or '');print('/v1/photos/$SHPID' in u)")" True
# Twin MINT path: $BID's booking photo PID has no chat twin yet — a
# message referencing the booking-row URL mints one (distinct id, the
# booking row keeps kind='booking' and stays fetchable).
MN=$(curl -s -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"booking_id\":\"$BID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$PID\",\"client_key\":\"smoke-mint-$RANDOM\"}")
MNURL=$(echo "$MN" | J "['rows'][0]['image_url']")
MNID=$(echo "$MNURL" | grep -oE '/v1/photos/[0-9a-f-]{36}' | head -1 | sed 's|/v1/photos/||')
ck "booking-row ref mints chat twin" "$([ -n "$MNID" ] && [ "$MNID" != None ] && [ "$MNID" != "$PID" ] && echo yes)" yes
ck "minted twin: participant -> 200" "$(curl -s -o /dev/null -w '%{http_code}' "$MNURL" -H "Authorization: Bearer $AT2")" 200
ck "minted twin: stranger -> 404" "$(curl -s -o /dev/null -w '%{http_code}' "$MNURL" -H "Authorization: Bearer $AT3")" 404
ck "twin source photo: participant -> 200" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$PID -H "Authorization: Bearer $AT2")" 200
ck "normalized-ref retry stays one row" "$(curl -s $B/v1/rest/messages -H "Authorization: Bearer $AT1" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for m in d['rows'] if m.get('client_key')=='$IMCK-r'))")" 1
# Two intentional sends of identical bytes racing each other: both are
# real messages (distinct keys), one attachment binds, the other
# resolves to it — exactly one bound row, every stored ref fetchable.
NSTAT_BEFORE=$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RBID' and n.get('type')=='chat_message' and (n.get('body') or '')=='photo'))")
printf 'd\x89PNG\r\n\x1a\nracepng%s' "$RANDOM" > "$IDEM_DIR/d.png"
DP=$(curl -s -X POST $B/v1/uploads -H "Authorization: Bearer $AT1" -H 'content-type: image/png' --data-binary @"$IDEM_DIR/d.png")
DPID=$(echo "$DP" | J "['photo']['id']"); DPKEY=$(echo "$DP" | J "['photo']['access_key']")
DBODY() { echo "{\"booking_id\":\"$RBID\",\"receiver_id\":\"$PROV\",\"content\":null,\"message_type\":\"image\",\"image_url\":\"$B/v1/photos/$DPID?k=$DPKEY\",\"client_key\":\"$IMCK-p$1\"}"; }
curl -s -o "$IDEM_DIR/p1.json" -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$(DBODY 1)" > "$IDEM_DIR/p1.code" &
curl -s -o "$IDEM_DIR/p2.json" -w '%{http_code}' -X POST $B/v1/rest/messages -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "$(DBODY 2)" > "$IDEM_DIR/p2.code" &
wait
P1C=$(cat "$IDEM_DIR/p1.code"); P2C=$(cat "$IDEM_DIR/p2.code")
P1ID=$(J "['rows'][0]['id']" < "$IDEM_DIR/p1.json"); P2ID=$(J "['rows'][0]['id']" < "$IDEM_DIR/p2.json")
ck "concurrent identical-bytes sends both commit" "$( ([ "$P1C" = 200 ] || [ "$P1C" = 201 ]) && ([ "$P2C" = 200 ] || [ "$P2C" = 201 ]) && [ "$P1ID" != "$P2ID" ] && [ "$P1ID" != None ] && [ "$P2ID" != None ] && echo yes)" yes
NSTAT_AFTER=$(curl -s $B/v1/notifications -H "Authorization: Bearer $AT2" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['notifications'] if n.get('booking_id')=='$RBID' and n.get('type')=='chat_message' and (n.get('body') or '')=='photo'))")
ck "concurrent sends -> one notification each" "$((NSTAT_AFTER - NSTAT_BEFORE))" 2
ck "raced attachment fetchable by participant" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$DPID -H "Authorization: Bearer $AT2")" 200
ck "raced attachment denied to stranger" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/photos/$DPID -H "Authorization: Bearer $AT3")" 404
BADREF=0; NREF=0
while read -r u; do
  NREF=$((NREF + 1))
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$u" -H "Authorization: Bearer $AT2")" = 200 ] || BADREF=$((BADREF + 1))
done < <(curl -s $B/v1/rest/messages -H "Authorization: Bearer $AT1" | python3 -c "import sys,json;d=json.load(sys.stdin);[print(m['image_url']) for m in d['rows'] if m.get('message_type')=='image' and m.get('image_url')]")
ck "stored image refs all fetchable" "$BADREF/$NREF" "0/$NREF"

P "booking-status race"
# The transition legality check lives inside the UPDATE's WHERE — under a
# row lock, exactly one racer commits; the loser re-evaluates against the
# new status, gets 409, and never writes its notification.
race_pending() {
  curl -s -X POST $B/v1/rest/bookings -H "Authorization: Bearer $AT1" \
    -H 'content-type: application/json' \
    -d "{\"provider_id\":\"$PROV\",\"location\":\"race $1\",\"client_key\":\"race-$1-$RANDOM$RANDOM\"}" \
    | J "['rows'][0]['id']"
}
cust_nstat() {
  curl -s $B/v1/rest/notifications -H "Authorization: Bearer $AT1" | python3 -c \
    "import sys,json;d=json.load(sys.stdin);print(sum(1 for n in d['rows'] if n.get('booking_id')=='$1' and n.get('type')=='booking_status'))"
}
# Same-route race: Accept vs Reject on /v1/bookings/:id/status.
R1=$(race_pending sameroute)
curl -s -o "$IDEM_DIR/r1a.json" -w '%{http_code}' -X PATCH $B/v1/bookings/$R1/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}' > "$IDEM_DIR/r1a.code" &
curl -s -o "$IDEM_DIR/r1b.json" -w '%{http_code}' -X PATCH $B/v1/bookings/$R1/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"rejected"}' > "$IDEM_DIR/r1b.code" &
wait
R1A=$(cat "$IDEM_DIR/r1a.code"); R1B=$(cat "$IDEM_DIR/r1b.code")
ck "endpoint race: exactly one 200" "$([ "$R1A" = 200 ] || [ "$R1B" = 200 ] && echo yes)" yes
ck "endpoint race: loser 409" "$([ "$R1A" = 409 ] || [ "$R1B" = 409 ] && echo yes)" yes
R1F=$(curl -s $B/v1/bookings/$R1 -H "Authorization: Bearer $AT1" | J "['booking']['status']")
ck "endpoint race: winner status committed" "$([ "$R1F" = accepted ] || [ "$R1F" = rejected ] && echo yes)" yes
ck "endpoint race: exactly one status notification" "$(cust_nstat "$R1")" 1
# Same pair on the REST PATCH route the original app calls.
R2=$(race_pending restpatch)
curl -s -o "$IDEM_DIR/r2a.json" -w '%{http_code}' -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"id\":\"$R2\",\"patch\":{\"status\":\"accepted\"}}" > "$IDEM_DIR/r2a.code" &
curl -s -o "$IDEM_DIR/r2b.json" -w '%{http_code}' -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"id\":\"$R2\",\"patch\":{\"status\":\"rejected\"}}" > "$IDEM_DIR/r2b.code" &
wait
R2A=$(cat "$IDEM_DIR/r2a.code"); R2B=$(cat "$IDEM_DIR/r2b.code")
ck "rest race: exactly one 200" "$([ "$R2A" = 200 ] || [ "$R2B" = 200 ] && echo yes)" yes
ck "rest race: loser 409" "$([ "$R2A" = 409 ] || [ "$R2B" = 409 ] && echo yes)" yes
R2F=$(curl -s $B/v1/bookings/$R2 -H "Authorization: Bearer $AT1" | J "['booking']['status']")
ck "rest race: winner status committed" "$([ "$R2F" = accepted ] || [ "$R2F" = rejected ] && echo yes)" yes
ck "rest race: exactly one status notification" "$(cust_nstat "$R2")" 1
# Cross-route race: the two paths share one transition machine.
R3=$(race_pending crossroute)
curl -s -o "$IDEM_DIR/r3a.json" -w '%{http_code}' -X PATCH $B/v1/bookings/$R3/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}' > "$IDEM_DIR/r3a.code" &
curl -s -o "$IDEM_DIR/r3b.json" -w '%{http_code}' -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"id\":\"$R3\",\"patch\":{\"status\":\"rejected\"}}" > "$IDEM_DIR/r3b.code" &
wait
R3A=$(cat "$IDEM_DIR/r3a.code"); R3B=$(cat "$IDEM_DIR/r3b.code")
ck "cross-route race: exactly one 200" "$([ "$R3A" = 200 ] || [ "$R3B" = 200 ] && echo yes)" yes
ck "cross-route race: loser 409" "$([ "$R3A" = 409 ] || [ "$R3B" = 409 ] && echo yes)" yes
R3F=$(curl -s $B/v1/bookings/$R3 -H "Authorization: Bearer $AT1" | J "['booking']['status']")
ck "cross-route race: winner status committed" "$([ "$R3F" = accepted ] || [ "$R3F" = rejected ] && echo yes)" yes
ck "cross-route race: exactly one status notification" "$(cust_nstat "$R3")" 1
# Concurrent duplicate Accept: at most one commits.
R4=$(race_pending dupaccept)
curl -s -o "$IDEM_DIR/r4a.json" -w '%{http_code}' -X PATCH $B/v1/bookings/$R4/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}' > "$IDEM_DIR/r4a.code" &
curl -s -o "$IDEM_DIR/r4b.json" -w '%{http_code}' -X PATCH $B/v1/bookings/$R4/status -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d '{"status":"accepted"}' > "$IDEM_DIR/r4b.code" &
wait
R4A=$(cat "$IDEM_DIR/r4a.code"); R4B=$(cat "$IDEM_DIR/r4b.code")
ck "dup accept race: exactly one 200" "$([ "$R4A" = 200 ] || [ "$R4B" = 200 ] && echo yes)" yes
ck "dup accept race: second accept 409" "$([ "$R4A" = 409 ] || [ "$R4B" = 409 ] && echo yes)" yes
ck "dup accept race: status accepted" "$(curl -s $B/v1/bookings/$R4 -H "Authorization: Bearer $AT1" | J "['booking']['status']")" accepted
ck "dup accept race: exactly one status notification" "$(cust_nstat "$R4")" 1
# Sequential replay on the REST route also 409s without a second notice.
R5=$(race_pending replay)
curl -s -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"id\":\"$R5\",\"patch\":{\"status\":\"accepted\"}}" > /dev/null
ck "rest replay accept -> 409" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/bookings -H "Authorization: Bearer $AT2" -H 'content-type: application/json' -d "{\"id\":\"$R5\",\"patch\":{\"status\":\"accepted\"}}")" 409
ck "rest replay: one status notification" "$(cust_nstat "$R5")" 1

P "saved_locations write-path"
ME1=$(curl -s $B/v1/me -H "Authorization: Bearer $AT1" | J "['user']['id']")
BOGUS="00000000-0000-0000-0000-0000000000aa"
# Session-derived owner columns: a bogus client-supplied customer_id AND
# user_id must be replaced, never trusted.
SA=$(curl -s -X POST $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"customer_id\":\"$BOGUS\",\"user_id\":\"$BOGUS\",\"name\":\"Smoke A\",\"address\":\"1 A St\",\"latitude\":14.5,\"longitude\":120.9,\"is_default\":true}")
SAID=$(echo "$SA" | J "['rows'][0]['id']")
ck "saved loc A created" "$([ -n "$SAID" ] && [ "$SAID" != None ] && echo yes)" yes
ck "customer_id derived from session" "$(echo "$SA" | J "['rows'][0]['customer_id']")" "$ME1"
ck "user_id derived from session" "$(echo "$SA" | J "['rows'][0]['user_id']")" "$ME1"
ck "is_primary mirrors is_default" "$(echo "$SA" | J "['rows'][0]['is_primary']")" True
SB=$(curl -s -X POST $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d '{"name":"Smoke B","address":"1 B St","latitude":14.6,"longitude":121.0,"is_default":false}')
SBID=$(echo "$SB" | J "['rows'][0]['id']")
ck "saved loc B created" "$([ -n "$SBID" ] && [ "$SBID" != None ] && echo yes)" yes
SLOCLIST() { curl -s $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1"; }
# ID-scoped update touches exactly one row (facade eq('id') -> body.id).
curl -s -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SAID\",\"patch\":{\"address\":\"9 A St\"}}" > /dev/null
ck "id-scoped patch updated A" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(next(r['address'] for r in d['rows'] if r['id']=='$SAID'))")" "9 A St"
ck "id-scoped patch left B alone" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(next(r['address'] for r in d['rows'] if r['id']=='$SBID'))")" "1 B St"
# Atomic switch: PATCH is_default=true on B -> exactly one default, and it
# is B (A's badge cleared inside the same transaction).
curl -s -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SBID\",\"patch\":{\"is_default\":true}}" > /dev/null
ck "exactly one default after switch" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for r in d['rows'] if r.get('is_default')))")" 1
ck "default is B after switch" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(next(r['id']=='$SBID' for r in d['rows'] if r.get('is_default')))")" True
# Failed switch preserves the previous default: target 404 -> no change.
ck "switch to missing id -> 404" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$BOGUS\",\"patch\":{\"is_default\":true}}")" 404
ck "B still default after failed switch" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(next(r['id']=='$SBID' for r in d['rows'] if r.get('is_default')))")" True
# Fail-closed filters: unsupported column or operator rejects BEFORE
# writing — every owned row must be unchanged.
ck "unsupported filter col -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SAID\",\"patch\":{\"address\":\"REJECTED\"},\"filters\":[{\"col\":\"notes\",\"op\":\"eq\",\"val\":\"x\"}]}")" 403
ck "unsupported operator -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SAID\",\"patch\":{\"address\":\"REJECTED\"},\"filters\":[{\"col\":\"id\",\"op\":\"neq\",\"val\":\"$SAID\"}]}")" 403
ck "row A unchanged after rejected filters" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(next(r['address'] for r in d['rows'] if r['id']=='$SAID'))")" "9 A St"
# App-shaped calls keep working: eq filters on customer_id / is_default.
curl -s -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"patch\":{\"is_default\":false},\"filters\":[{\"col\":\"customer_id\",\"op\":\"eq\",\"val\":\"$ME1\"},{\"col\":\"is_default\",\"op\":\"eq\",\"val\":true}]}" > /dev/null
ck "app-style filtered patch leaves no default" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for r in d['rows'] if r.get('is_default')))")" 0
# Single-target requirement: a default-setting PATCH without an id scope
# must be rejected — it would otherwise mark every owned row default.
ck "default patch without id -> 400" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"patch\":{\"is_default\":true},\"filters\":[{\"col\":\"customer_id\",\"op\":\"eq\",\"val\":\"$ME1\"}]}")" 400
ck "still no default after unscoped patch" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for r in d['rows'] if r.get('is_default')))")" 0
# Concurrent switches serialize on the owner lock: however they land,
# exactly one row can be default afterwards.
for _ in 1 2 3; do
  curl -s -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SAID\",\"patch\":{\"is_default\":true}}" > /dev/null &
  curl -s -X PATCH $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SBID\",\"patch\":{\"is_default\":true}}" > /dev/null &
done
wait
ck "exactly one default after concurrent switches" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(1 for r in d['rows'] if r.get('is_default')))")" 1
ck "concurrent winner is A or B" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(next(r['id'] in ('$SAID','$SBID') for r in d['rows'] if r.get('is_default')))")" True
# Notification mark-read call shapes the app actually sends (ChatRoomScreen
# / NotificationCenterScreen / notificationStore): user_id + is_read eqs
# must pass validation, not 403.
ck "notif user_id+is_read filters -> 200" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/notifications -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"patch\":{\"is_read\":true},\"filters\":[{\"col\":\"user_id\",\"op\":\"eq\",\"val\":\"$ME1\"},{\"col\":\"is_read\",\"op\":\"eq\",\"val\":false}]}")" 200
ck "notif type filter -> 200" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/notifications -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"patch\":{\"is_read\":true},\"filters\":[{\"col\":\"type\",\"op\":\"eq\",\"val\":\"chat_message\"}]}")" 200
ck "notif rejected col still 403" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/rest/notifications -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"patch\":{\"is_read\":true},\"filters\":[{\"col\":\"title\",\"op\":\"eq\",\"val\":\"x\"}]}")" 403
# DELETE boundary: every supported predicate is enforced in the WHERE —
# an extra condition that doesn't match must leave the row intact; an
# unsupported one rejects before writing.
ck "delete with unmatched extra predicate -> deleted 0" "$(curl -s -X DELETE $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SAID\",\"filters\":[{\"col\":\"customer_id\",\"op\":\"eq\",\"val\":\"$BOGUS\"}]}" | J "['deleted']")" 0
ck "row A intact after unmatched delete" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(any(r['id']=='$SAID' for r in d['rows']))")" True
ck "delete with unsupported filter col -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SAID\",\"filters\":[{\"col\":\"notes\",\"op\":\"eq\",\"val\":\"x\"}]}")" 403
ck "delete with non-eq op -> 403" "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SAID\",\"filters\":[{\"col\":\"is_default\",\"op\":\"neq\",\"val\":false}]}")" 403
ck "row A intact after rejected deletes" "$(SLOCLIST | python3 -c "import sys,json;d=json.load(sys.stdin);print(any(r['id']=='$SAID' for r in d['rows']))")" True
ck "delete with matching extra predicate works" "$(curl -s -X DELETE $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$SBID\",\"filters\":[{\"col\":\"customer_id\",\"op\":\"eq\",\"val\":\"$ME1\"}]}" | J "['deleted']")" 1
# Cleanup smoke rows so reruns stay deterministic.
for RID in "$SAID" "$SBID"; do
  curl -s -X DELETE $B/v1/rest/saved_locations -H "Authorization: Bearer $AT1" -H 'content-type: application/json' -d "{\"id\":\"$RID\"}" > /dev/null
done

echo "=== RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
