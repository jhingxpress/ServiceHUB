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
ck "customer2 list excludes booking" "$(curl -s $B/v1/bookings -H "Authorization: Bearer $AT3" | J "['bookings'].__len__()")" 0
# Role-gate contract: a customer attempting a PROVIDER-only transition is
# rejected at the role check (400) before object lookup — the booking is
# untouched. This is distinct from the 404 row-visibility rule above.
ck "customer role cannot do provider transition -> 400" "$(curl -s -o /dev/null -w '%{http_code}' -X PATCH $B/v1/bookings/$BID/status -H "Authorization: Bearer $AT3" -H 'content-type: application/json' -d '{"status":"accepted"}')" 400
ck "booking still accepted (unchanged)" "$(curl -s $B/v1/bookings/$BID -H "Authorization: Bearer $AT1" | J "['booking']['status']")" accepted
ck "rest bookings scoped" "$(curl -s $B/v1/rest/bookings -H "Authorization: Bearer $AT3" | J "['rows'].__len__()")" 0

P "refresh rotation"
R=$(curl -s -X POST $B/v1/auth/refresh -H 'content-type: application/json' -d "{\"refresh_token\":\"$RT1\"}")
NAT=$(echo "$R" | J "['access_token']"); NRT=$(echo "$R" | J "['refresh_token']")
ck "new access issued" "$([ -n "$NAT" ] && [ "$NAT" != "$AT1" ] && echo yes)" yes
ck "old refresh reuse -> 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/auth/refresh -H 'content-type: application/json' -d "{\"refresh_token\":\"$RT1\"}")" 401
ck "new access works" "$(curl -s -o /dev/null -w '%{http_code}' $B/v1/me -H "Authorization: Bearer $NAT")" 200

P "logout revokes"
curl -s -X POST $B/v1/auth/logout -H 'content-type: application/json' -d "{\"refresh_token\":\"$NRT\"}" >/dev/null
ck "refresh after logout -> 401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/v1/auth/refresh -H 'content-type: application/json' -d "{\"refresh_token\":\"$NRT\"}")" 401

echo "=== RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
