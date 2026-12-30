# Live Activity pushes

These Cloud Functions keep SGBusTime's bus Live Activity up to date after the app is closed. The app registers each activity's push token. Every 20 s the server reads LTA's `BusArrival` once for each watched stop. It then sends an ActivityKit push (`apns-push-type: liveactivity`) to every activity watching that stop.

## Functions (`asia-southeast1`)

- **`liveActivity`** (HTTPS)
  - `PUT` with JSON `{id, token, service, stopCode, tracked, since, environment}` adds or refreshes a registration. `id` is the `Activity.id`. `token` is the hex push token. `tracked` and `since` are Unix seconds. `environment` is `sandbox` or `production`.
  - `DELETE ?id=` removes a registration.
  - Registrations are stored in Realtime Database at `/liveActivities/{id}`.
- **`pollLiveActivities`** (scheduled every minute)
  - Polls at 0, 20 and 40 s inside each run. Cloud Scheduler can't fire more often than once a minute.
  - Returns straight away when there are no registrations.
- **`liveActivityStart`** (HTTPS): lets the Apple Watch start a bus Live Activity on the iPhone while the iPhone app is closed.
  - `PUT {starter, token, environment, transaction}`: the iPhone app registers its push-to-start token under `starter`, a random id it also hands to its watch. Needs Pro. Stored at `/liveActivityStarters/{starter}`, outside `/liveActivities`.
  - `POST {starter, action: "start", stopCode, service, stopName, road, operatorCode?, destination?}`: reads LTA once and sends an `event: start` push with the same content state the poller would send. 409 when the service has no bus, 429 within 15 s of the last start, 404 for an unknown, expired (45 days) or dead starter.
  - `POST {starter, action: "stop"}`: marks the owner's current activity as replaced, so the poller ends it.
  - `DELETE ?starter=` forgets the starter.
  - The started activity gets updates only after the app, woken by the system, registers its update token with `liveActivity` as usual.
- **`pollNow`** (emulator only): runs one round when you call it, and records its stats like a scheduled run.
- **`serviceAlerts`** and **`pollServiceAlerts`**: train service-alert pushes. See [Service alerts](#service-alerts).
- **`pollServiceAlertsNow`** (emulator only): runs one service-alert tick. A `POST` body shaped like LTA's `TrainServiceAlerts` response is used instead of calling LTA, and `?at=<unix ms>` sets the clock.
- **`ops`** (HTTPS, read-only): aggregates for the NextStopOps console (`missingems/NextStopOps`). See [Ops endpoint](#ops-endpoint).

## Ops endpoint

`GET ops?view=…` with `Authorization: Bearer <OPS_SECRET>`.
- **`summary`**
  - Subscriber counts from a full read of `/liveActivities`: the total, by kind, by environment, the top 25 stops and services, and how many are replaced, retrying their end push or due.
  - Poller stats from `/liveActivityStats`.
- **`routes`**
  - Reads `/serviceStops` and `/busRoutes`.
  - Counts services and directions.
  - Lists services with fewer polylines than stop lists, or with blank polylines. The app indexes past the end of those.
  - Returns a SHA-256 of each path. The keys are sorted, so the console can compare them with its own catalog.
  - Cached for 10 min per instance.
- **`live&service=174&stops=a,b`** (1–6 stops)
  - LTA `BusArrival` for each stop, filtered to the service.
  - Each bus has its ETA (Unix ms), fix (`null` for 0,0 or outside Singapore), monitored flag, visit, origin, destination, load, type and feature.
  - Each stop is fetched at most once per 20 s per instance, with the server's LTA key.

It never returns tokens, activity ids, owners or per-registration timestamps.

**Access.**
- The secret is compared in constant time. With no secret, or one shorter than 16 characters, every request gets 401.
- CORS allows only the origins in `OPS_ORIGINS` (default `https://missingems.github.io`). In the emulator, `http://localhost:*` and `http://127.0.0.1:*` are allowed too.
- A browser request from any other origin gets 403 before anything is read.
- `cors: false` hands preflights to the handler, so the emulator answers them exactly as production does. Without it, the emulator's debug CORS allows every origin.
- `maxInstances: 2`.

**Poll stats.** After every scheduled run, idle runs included, `pollLiveActivities` writes `/liveActivityStats`:
- `last`: the run's time, duration, rounds, registrations read, LTA calls, LTA errors, pushes, push failures (non-200 responses whose token isn't gone), ends, removed, and the error if the run threw.
- `hours/<UTC yyyymmddhh>`: increments of the same counters, plus `runs`, `activeRuns`, `errors` and `peakRegistrations`. Each run deletes the bucket from 48 h earlier.
- A failed stats write is logged and never fails the run.
- The path sits outside `/liveActivities`, because the poller deletes children there that are missing required fields. The root rule already denies client access to it.

## How each round decides what to push

The logic in `src/state.js` mirrors `BusActivityController.state(for:)`.

- **Which bus.** It always shows the earliest bus on the board, skipping any whose arrival is more than 30 s past, with the one after it as `following`. When a bus arrives, the next one takes its place. If a bus drops off LTA's board and comes back, it shows again on the next poll. When no bus is left on the board within a minute of the last arrival, it sends `event: end` with `hasArrived: true` and dismisses after 2 min.
- **When to push.** It pushes only when something visible changes: the ETA moves by 10 s or more, the following bus, load or vehicle changes, or the whole minutes left drop by one. The Live Activity can't count minutes down by itself, so the minute push keeps it showing the same minutes as the app. Pushes that change the minutes shown go out at priority 10, because iOS holds back priority 5 pushes while the phone is locked. The rest stay at priority 5. Otherwise it pushes every 2 min, to move `stale-date` (3 min) forward.
- **Priority.** Updates go out at priority 5 and the end push at priority 10.
- **Who updates the activity.** Once the server has accepted a registration, the app stops updating the activity itself and the server is the only one sending updates. If the activity's `stale-date` gets within a minute (the server pushes at least every 2 min, so normally it doesn't), the app goes back to updating it while it's open. After the server's first push, a re-registration from the app doesn't overwrite the server's tracked arrival time.
- **APNs token.** The token's issue time is rounded down to the last 30-minute mark, and the token is kept for the lifetime of the server instance. Apple rejects tokens that are refreshed more than once every 20 minutes.
- **LTA calls.** At most 8 LTA requests are in flight at a time.
- **Cleanup.**
  - It ends activities older than 2 h, or ones whose tracked time is more than 10 min in the past.
  - It deletes the registration on APNs `410`, `BadDeviceToken`, `DeviceTokenNotForTopic` and `Unregistered`.
  - If the end push fails, it retries it the next round, and gives up after 3 tries.
  - It removes registrations that are missing a required field.
  - Writes use transactions on the registration's push token. A registration deleted during a round isn't recreated, and one re-registered with a new token isn't overwritten.
  - If an LTA call fails, it skips that stop for the round and doesn't end its activities.
- **Push-token changes.** iOS can give the activity a new push token while the app is suspended, and the app can't send it to the server until it runs again. APNs then rejects the old token and the registration is deleted. When the app becomes active again, it re-registers.
- **Payload format.** Dates in `content-state` are seconds since 2001-01-01, which is what ActivityKit's default `JSONDecoder` expects. The APNs `timestamp`, `stale-date` and `dismissal-date` fields are Unix seconds. `since` and `hasArrived` are always sent, because `ContentState`'s synthesized decoder requires them.

## Run locally (emulator, no production access)

```sh
cd functions
npm install
npm test
printf 'LTA_ACCOUNT_KEY=<key>\nAPNS_KEY=mock\nOPS_SECRET=%s\n' "$(openssl rand -hex 24)" > .secret.local
printf 'APNS_KEY_ID=MOCK\n' > .env.local
JAVA_HOME=/opt/homebrew/opt/openjdk@27 npx firebase emulators:start --only functions,database --project demo-sgbustime
```

- **Index rule.** The database emulator may not load `database.rules.json` for the `demo-sgbustime` namespace. Then `pollNow` fails with "Index not defined … nextPollAt". Load the rules by hand: `curl -X PUT -H 'Authorization: Bearer owner' 'http://127.0.0.1:9000/.settings/rules.json?ns=demo-sgbustime' --data-binary @../database.rules.json`.
- **Mock APNs.** `APNS_KEY=mock` records each push under `/liveActivityPushes` instead of sending it. Read them with `curl 'http://127.0.0.1:9000/liveActivityPushes.json?ns=demo-sgbustime'`.
- **Real APNs.** To push to a real device from the emulator, set `APNS_KEY` to the absolute path of the `.p8` and `APNS_KEY_ID` to its Key ID.
- **Point the app at the emulator.** Launch it with `-LiveActivityServer http://127.0.0.1:5001/demo-sgbustime/asia-southeast1/liveActivity`. With no endpoint, the app requests the activity with `pushType: nil`, exactly as before.

## Deploying (needs Jun's go-ahead)

Before deploying:
- The project must be on the Blaze plan. Scheduled functions and calls to LTA and APNs need it.
- The App ID needs the Push Notifications capability.

```sh
firebase functions:secrets:set LTA_ACCOUNT_KEY --project sgbustime-15b1c
firebase functions:secrets:set APNS_KEY --data-file AuthKey_XXXX.p8 --project sgbustime-15b1c
firebase deploy --only functions:live-activity --project sgbustime-15b1c
```

Deploy only these functions with `--only functions:live-activity`.

**Ops endpoint and poll stats.**

Set the secret first.
1. Make a long random value with `openssl rand -hex 24`.
2. Paste it at this command's prompt:

```sh
firebase functions:secrets:set OPS_SECRET --project sgbustime-15b1c
```

3. Paste the same value into the console's Connection card. Keep it in a password manager, not in a file in a repo.

Then deploy only the two functions this change touches:

```sh
firebase deploy --only functions:live-activity:ops,functions:live-activity:pollLiveActivities --project sgbustime-15b1c
```

- This replaces the live poller with this branch's poller: master's code plus the stats write and the failure counter. Check first that what's live is master.
- `ops` uses the existing `LTA_ACCOUNT_KEY` secret.
- Use the URL the deploy prints for `ops`. If the console default (`https://asia-southeast1-sgbustime-15b1c.cloudfunctions.net/ops`) differs, paste the printed URL into Connection. This `firebase.json` deliberately has no database rules, so this deploy can't overwrite the live RTDB rules.

After deploying:
- Set `LiveActivityServer.defaultEndpoint` in the app to the deployed `liveActivity` URL.
- Make sure the live RTDB rules deny client access to `/liveActivities`. The functions use the Admin SDK, so they don't need client access.
- Release builds need `aps-environment` set to `production`. Xcode's automatic signing does this when it archives.

## Arrival alerts

A bus registration (`PUT liveActivity`) may also carry `alertToken` (the device's APNs token, 64 to 200 lowercase hex characters), `stopName` (truncated to 80 characters) and `alertLimit` (an integer 1 to 3, sent only with `alertToken`, default 3). A bad alert field never rejects the registration: an invalid `alertToken` turns alerts off, a non-string `stopName` is dropped, and an invalid `alertLimit` means the default. Without `alertToken` the registration never alerts, and a re-PUT without it turns alerts off. `pollLiveActivities` then sends an ordinary `alert` push (bundle id topic, priority 10, `interruption-level: time-sensitive`, category `BUS_ARRIVING`) each time a different bus turns "Arr" (under a minute away), up to `min(alertLimit, 3)` per registration. Progress is `alerts: {count, follow}` on the registration, saved (compare-and-set, and only while the registration still exists) before the push is sent, so an alert is sent at most once. The alert is sent after the Live Activity push, with a 5 second timeout. A bus that was already arriving when the activity started is skipped. Buses count as one while both are on the board; once the followed bus has left, the next bus is a different one. A dead alert token clears only `alertToken`. The payload carries an `arrival` object (`id`, `service`, `stopCode`, `eta`, `lat`/`lng` when LTA gives a position, `operator`, `load`, `type`, `visit`, `destination`, `n`).

A registration may also carry `alertLeave` (an integer 1 to 20 that is one of the accepted `alertLeads`) and `alertWalk` (walking minutes, an integer 1 to 30). Each is kept only with a valid `alertToken`, `alertWalk` is kept only when `alertLeave` is, and `alertLeave` only when `alertWalk` is valid; anything else becomes null and never rejects the registration, and a re-PUT without them clears them. When the firing "soon" reminder is the `alertLeave` lead, the push uses the Time to Leave keys instead: title `ArrivalLeaveTitle` (args: service) and body `ArrivalLeaveBodyNext1` (args: walk, stop name or code, bus minutes) or, when a later bus is listed, `ArrivalLeaveBodyNext2` (the same plus that bus's minutes). All args are strings. The `arrival` object then also has `leave: true` and `walk`. Category, thread id, headers and every other reminder are unchanged, and registrations without these fields get the same payloads as before.

## Service alerts

`pollServiceAlerts` pushes an ordinary alert to subscribed devices when LTA reports a train line disruption, and again when the line is back to normal.

**Endpoint** `serviceAlerts` (HTTPS, `asia-southeast1`, `maxInstances` 5).
- `PUT` JSON `{token, environment, lines, quiet}` stores or replaces the subscription. `token` is the device's APNs token (64–160 hex characters), `environment` is `sandbox` or `production`, `lines` is a subset of `NSL EWL NEL CCL DTL TEL BPL SKL PGL`, and `quiet` is `null` or `{from, to}` in minutes since midnight Singapore time (0–1439, the window may wrap midnight, `from == to` means no window). Empty `lines` deletes the subscription. Replies `204`, or `400` for any invalid field.
- `DELETE` JSON `{token}` removes it. Replies `204`, or `400`. The token is never read from the query string.
- Any other method gets `405`.

**Data stored.** `/serviceAlertSubscribers/<sha256 of the token>` holds the raw token (needed to send), `environment`, `lines`, `quiet` and `updatedAt`, and nothing else. `/serviceAlertState/<line>` holds the current disruption's `key` (a hash of its segments), `material` (a hash of its direction and island-wide flag), `since`, `clear` (consecutive all-clear runs so far) and the hashed ids in `notified`, `pending` and `recovered` (people still owed "back to normal"). The pushes themselves aren't stored.

**Each tick** (every minute, one LTA `TrainServiceAlerts` call, one read of `/serviceAlertState`):
- Segments are grouped per line, with `STL` and `PTL` mapped to the app's `SKL` and `PGL`. A new disruption, or one whose direction or island-wide free bus changes, notifies its subscribers. Edits to the station or free-bus lists only update the stored state.
- Subscribers inside their quiet window are held as `pending` and sent when the window ends, if the disruption is still active.
- A line must be missing from the feed for 2 runs in a row before it counts as back to normal, so a brief flap sends nothing. Then subscribers who were notified get "back to normal". Those in quiet hours, or whose send failed with a retryable error, stay in `recovered` and are sent it as soon as they can be. Anything still pending is dropped. If the line is disrupted again, anyone still owed "back to normal" is sent the new disrupted push instead.
- The new state is written before the pushes go out, so a timeout never repeats a "disrupted" push. Retryable failures are put back in `pending` or `recovered` afterwards. At most 5,000 subscribers per line are handled per run; the rest wait in `pending` or `recovered`.
- It reads `/serviceAlertSubscribers` only when there is something to send, so a tick with no change costs one LTA call and one small read.
- A failed or malformed LTA response, or Status 2 with no usable segments, skips the tick. It is never treated as "back to normal".
- A transient APNs failure (network, 429, 5xx, or a 403 `InvalidProviderToken` or `ExpiredProviderToken`) is retried on the next tick. A `410`, `BadDeviceToken` or `Unregistered` answer removes the subscription, all in one update. Other failures are counted by reason in the tick result and logged as one warning per run.
- Pushes are `apns-push-type: alert`, priority 10, `apns-collapse-id: service-alert-<LINE>`, on the bundle id topic (the `APNS_TOPIC` value without `.push-type.liveactivity`). Titles and subtitles are loc keys, so the device localises them. Station names come from `src/stations.json`, generated from the app's `trains.json`.

**Cost.** One LTA call a minute is about 43,200 a month. It adds one Cloud Scheduler job (3 are free per billing account, then $0.10 a month). Function time is a second or two per run. APNs is free.

**Database rules.** Both paths are server-only. The root rule already denies client access, and `database.rules.json` now also lists them with explicit `false` rules. The functions use the Admin SDK, so they need no client access. Nothing in this deploy publishes rules.

**Deploy** (needs Jun's go-ahead). Only the two new functions:

```sh
firebase deploy --only functions:live-activity:serviceAlerts,functions:live-activity:pollServiceAlerts --project sgbustime-15b1c
```

`firebase.json` names the codebase `live-activity`, so the codebase prefix is needed. `functions:serviceAlerts,functions:pollServiceAlerts` would match nothing. Don't redeploy `pollLiveActivities` from a branch that lacks `claude/ops-endpoint`: it would replace the live poller with one without the stats write. This branch has it.

**Try it locally.** Run the emulator as above. Then:

```sh
curl -X PUT -H 'content-type: application/json' http://127.0.0.1:5001/demo-sgbustime/asia-southeast1/serviceAlerts \
  -d '{"token":"'$(printf 'ab%.0s' {1..32})'","environment":"sandbox","lines":["NEL"],"quiet":null}'
curl -X POST -H 'content-type: application/json' http://127.0.0.1:5001/demo-sgbustime/asia-southeast1/pollServiceAlertsNow \
  -d '{"value":{"Status":2,"AffectedSegments":[{"Line":"NEL","Direction":"Punggol","Stations":"NE1,NE3,NE4","FreePublicBus":"NE1,NE3"}],"Message":[]}}'
curl 'http://127.0.0.1:9000/serviceAlertPushes.json?ns=demo-sgbustime'
```

With `APNS_KEY=mock` the pushes are recorded under `/serviceAlertPushes`. Post `{"value":{"Status":1,"AffectedSegments":[],"Message":[]}}` to send "back to normal".

## Cost and quota of polling

**LTA DataMall**
- **How fast data changes.** The API User Guide v6.11 (30 Oct 2026) lists `BusArrival` with an update frequency of 20 seconds. Polling faster than 20 s only returns the same data again, so `POLL_SECONDS` defaults to 20.
- **Calls.** The server makes one call per distinct stop per round, however many activities watch that stop: 3 calls a minute, or 180 an hour, per active stop.
  - 100 activities spread across 60 stops cost about 10,800 calls an hour.
  - A single activity costs 180 an hour, with a 2 h cap.
- **Limits.** The guide publishes no numeric quota. A data.gov.sg notice says rate limits started rolling out on 1 Sep 2025, with higher limits for registered users. Check the limit on the account before launch.
- **Use a separate key.** The app ships with the account key committed in `Domain.swift`, and every open app already polls with it every 10 s. Give the server its own key, so server traffic doesn't share a quota with every installed app.

**Cloud Functions (2nd gen, 256 MiB / 0.167 vCPU, asia-southeast1)**

These figures use list prices at the time of writing (CPU $0.000024/vCPU-s, memory $0.0000025/GiB-s, monthly free tier 180,000 vCPU-s and 360,000 GiB-s). Check current pricing before relying on them.
- **Idle.** About 43,200 short runs a month (one read, then return), well inside the free 2M invocations and the compute free tier.
- **Active.** While at least one activity exists, one instance runs about 41 s of every minute, whether it serves 1 activity or 500. That is about 410 vCPU-s and 615 GiB-s per active hour.
  - The free tier covers roughly 440 active hours a month.
  - Running around the clock (720 h) comes to about $3 a month.
- **Scheduler.** Cloud Scheduler gives 3 free jobs per billing account, then charges $0.10 per job per month.

**Realtime Database**
- Each round reads `/liveActivities` once, about 400 B per registration, and writes only when something changes.
- 100 concurrent activities read about 7 MB an hour, against 10 GB of free downloads a month.

**APNs** is free. Apple caps how often a Live Activity can be updated.
- The app sets `NSSupportsLiveActivitiesFrequentUpdates` for a larger budget. Users can still turn this off in Settings.
- Because the server only pushes on visible changes, a typical activity gets one push every 20–60 s, and at least one a minute until its last minute.

**Abuse**
- There is no global cap on activities. Registration needs a verified Pro purchase, and each owner holds one activity at a time; a new one ends the old.
- Each round serves the stops that have waited longest first, so if a round runs long under load, no activity is starved.
- Before launch, add App Check, or a shared secret in the app, so that strangers can't run up the LTA quota.

## AI connector (aiLink)

`aiLink` (HTTPS, `asia-southeast1`, `maxInstances` 10) lets a user's AI assistant use Next Stop as a service for any bus stop and service: arrivals, a "time to leave" alert, a Live Activity and leave rules. The app shares all of the user's favourite stops automatically (there is no selection), and the assistant can also find, plan with and use any other stop. The tools never depend on the favourites. The app talks to it directly. The `nextstop-ai` Worker talks to it with a signed request. The assistant never sees a token, a link id or a push payload text.

**What it stores.** Everything is server-only (the rules deny client access).
- `/aiLinks/{link}` holds the secret's SHA-256, the alert token, environment, Pro owner, owning `device`, `proUntil`, starter id, `allow`, leave rules, connected clients, counters, a pairing window (hashed code and expiry), `updatedAt` (the app's last `PUT`), `usedAt` (the last AI tool call or AI push, written at most once an hour) and `keepAt` (the larger of the two, indexed for the sweep). A link expires only when both `updatedAt` and `usedAt` are older than 90 days, so an AI that keeps using it keeps it alive without the app being opened.
- `/aiRules/{id}` is the flat index of leave rules, described under Leave rules.
- `/aiStops` is the stop catalogue cache, `{at, stops: {code: [name, road, lat, lng]}}` (about 320 KB for 5,200 stops), locked to the server. It is built from LTA `BusStops` (paged 500) with the server's LTA key and refreshed after 24 hours. Services per stop are joined in memory from `/serviceStops` (about 220 KB). Each instance keeps the result for 24 hours. If LTA fails the stale copy is used and retried every 10 minutes; with no copy the tools answer `unavailable`. Nothing is read from user data. Estimated cold start: two RTDB reads (about 540 KB) and a 70 ms build, so about 1 s; after a day the first call also pages LTA (11 requests, a few seconds). Not measured against the live project.
- `/aiPairing/{request}` holds a pending authorisation request for 10 minutes (client name, host, state, wrong tries, `createdAt`). Entries named `code:<sha256>` map a live pairing code to its link, with `createdAt`.
- Logs carry counts and reasons only. Never tokens, link ids, secrets, codes, favourites or coordinates. The `put` line carries the outcome, environment, proof type (`apple`, `revenuecat` or `emulated`) and the favourite stop count.

**App routes.** JSON, every call carries `link` and, except the first `PUT`, `secret`. An unknown link and a wrong secret both get 404.
- `PUT`: creates or replaces the link. `favourites` (all favourite stops with their services, same limits as before: 12 folders, 60 stops, 40 services, names 1 to 80 characters, `walk` 1 to 30) is optional and stored when sent; a `PUT` without it stores none. Invalid `favourites` is 400. If only `shared` is sent in the same shape it is read the same way, but a bad `shared` is ignored, never a 400. It may carry `customer` (RevenueCat anonymous id, exactly `$RCAnonymousID:` plus 32 lowercase hex characters; anything else is ignored as if absent) as well as, or instead of, `transaction`: see Pro below. It carries a required `device` (a per-install id, 16 to 64 of `A-Za-z0-9_-`) and an optional `takeover: true`. Several devices on one Apple ID can hold the same link and secret, but one device owns it: its token gets the alerts. The owner `PUT`s as usual. Another device without `takeover` gets 409 `{error: "other_device"}` and nothing changes. With `takeover` it becomes the owner: the alert token, environment and starter are replaced, clients and rules are kept. A link stored with no device adopts the first `PUT`'s device. Needs Pro (skipped in the emulator). Not Pro deletes the link and revokes it at the Worker, then replies 403 `not pro`. If the Pro check could not be made (RevenueCat unreachable) it replies 503 `try again` and changes nothing; 429 `slow down` when the RevenueCat lookup limit below is hit, also changing nothing. Bad input is 400 for the whole request.
- **Pro check.** The app's Apple-signed `transaction` is checked first. Only when it is missing, not verified or not Pro, and `customer` has the anonymous-id format and `REVENUECAT_SECRET` is configured, the server asks RevenueCat (`GET /v1/subscribers/<id>` with the secret as a bearer token, 5 s timeout). Pro when `subscriber.entitlements.pro` exists and its `expires_date` is null or after the response's `request_date` (or now when that date is more than 10 minutes from the clock). `proUntil` is that expiry and the owner is the SHA-256 of `"rc:" + original_app_user_id` (the prefix means it can never equal an Apple owner hash). A record or starter stored earlier under the unprefixed hash is not locked out: the next successful `PUT` stores the new hash (and moves the link's own starter if it still has the old one). With the public SDK key RevenueCat creates a customer for any unknown id and answers 200 without an entitlement, so that is "not Pro"; flooding is bounded by the id format, a per-address and a per-link limit of 6 lookups an hour (counters `rc:ip:<hash>` and `rc:scope:<hash>` in `/aiPairing`, hashed with the HMAC secret, removed by the sweep once the hour ends; the limit hit is 429), and a per-instance cache: a Pro answer is reused for 1 hour (never beyond its expiry), a not-Pro answer for 5 minutes, an outage is never cached. A 404 is not Pro; a network error, 429, 5xx or 401 is 503. The id and the secret are never logged. Without the secret the fallback is off. `PUT liveActivityStart` accepts the same optional `customer` and, with the fallback on, registers the starter under the RevenueCat owner hash, so `start_live_activity` works for a RevenueCat-only link. Without a valid `customer` it behaves as before (`proOwner` on the transaction); an outage there is 503 and keeps the existing starter, the lookup limit is 429 and keeps it too.
- `POST action: pair`: opens a 10 minute window and returns `{code, expires}`.
- `POST action: request` with `request`: returns `{client, host, age}` for a pending request, so the app can show it. `age` is whole seconds. 404 for an unknown, decided or expired request. It needs no open window.
- `POST action: approve | deny` with `request`: answers a request. `approve` needs no pairing window: the unguessable request id plus the user's tap on the approval sheet is the gate. It must come from the owner device (`device` in the body equals the stored owner, else 409 `{error: "other_device"}`), the request must be pending and under 10 minutes old (else 404), and a link may approve 10 requests an hour (else 429). A request is approved once: a replay, or another link trying the same id, gets 404. If the request has a `match`, `approve` must carry the same number as `match` (integer): a wrong or missing one burns the request (state `denied`, the Worker sees `denied`, every later `approve` or `peek` is 404), answers 403 `{error: "wrong_match"}` once, and the attempt counts against the link's hourly approve cap like any other. A request without a `match` (an older Worker) is unchanged, and the legacy `pair` then `approve` path works as before. The `request` action returns the same `choices`. If a pairing window happens to be open (older builds call `pair` first) approve works from any device holding the secret and closes the window.
- `POST action: peek` with `request` and no link or secret: returns `{client, host, age}` for a pending request under 10 minutes old, so a first-time user sees the assistant's name before tapping Allow. When the request carries a `match` the answer also has `choices`: three distinct numbers from 10 to 99, one of them the match, in a fixed order per request (the two decoys and the position come from an HMAC of the request id keyed with the server secret, so repeated peeks, from any address, show the same three). Unknown, malformed, approved, denied and expired ids all get the same 404 `not found`; it never says whether or by whom a request was approved. Limited to 30 a minute per address (`request.ip` as Express provides it, hashed with the HMAC secret into a `peek:` entry that the sweep removes after 15 minutes) and 20 per request id per 10 minutes (429 `slow down`), counted on the request record itself so random ids create nothing. The Worker needs no change unless it wants the number match: it already writes `/aiPairing/{request}` through `pairing.create`; to turn the match on it adds `match` (integer 10 to 99, random per request, also shown on its sign-in page) to that call. Older requests without it approve as before. All per-address limits (peek, and the RevenueCat lookups) use `request.ip`. Not verified here: whether the Functions runtime sets Express `trust proxy`. `firebase-functions` 7.4.0 (installed) does not set it, and the Functions Framework that builds the Express app is not installed locally, so this was reasoned, not run. If `request.ip` turned out to be the front end's own address, every client would share one peek bucket and one lookup bucket (it fails closed: 30 peeks a minute for all). After the first deploy, check `/aiPairing` for `peek:` keys from two networks; two different keys means it works.
- `POST action: status`: clients, leave rules and whether a window is open. With a valid `device` in the request it also returns `owner: true | false`. The stored device id is never returned.
- `pair`, `request`, `approve`, `deny`, `remove` and `DELETE` work from any device that holds the secret and never change the owner.
- `POST action: remove` with `grant`: forgets one client and revokes it at the Worker.
- `DELETE` with a JSON body: deletes the link and revokes every grant. 204 even when the Worker is down. The link is then kept as a tombstone `{revoking: true}`. A new `PUT` for that link, or the sweep, retries the revoke.

**Internal route.** A request with an `x-ai-signature: t=<unix seconds>,v1=<hex hmac-sha256(AI_LINK_SECRET, "w2f." + t + "." + raw body)>` header is an internal call. The revoke call back to the Worker signs `"f2w." + t + "." + body` the same way, so a signature can't be replayed in the other direction. A missing, bad or stale (over 60 s) signature gets 401. With no secret set, or one shorter than 32 characters, every internal call gets 401.
- Ops: `pairing.create` (`request`, `client`, `host`, optional `match`), `pairing.status`, `pairing.redeem`, `grant.created`, `grant.removed`, and the tools `tool.list_favourites`, `tool.find_stops`, `tool.plan_trip`, `tool.get_arrivals`, `tool.send_leave_alert`, `tool.start_live_activity`, `tool.set_leave_reminder`, `tool.list_leave_reminders` and `tool.delete_leave_reminder`.
- The client name is cleaned on the server: letters, digits, spaces, dot and hyphen only, spaces collapsed, 24 characters at most, "Your AI" when nothing is left. `host` is kept only if it is 1 to 80 lowercase letters, digits, dots or hyphens, else null.
- `pairing.redeem` checks the code's format first, and a malformed code does not use up a try. A request gets 5 wrong tries, then `locked`. A code that was already used, or whose window closed or ran out, gets `expired`. A successful redeem closes the window.
- Every stop tool takes any stop. The stop must be in the catalogue (else `unknown_stop`, in the same field each tool already uses for its errors) and the service must call there according to `/serviceStops` (else `unknown_service`). When the catalogue or `/serviceStops` cannot be read, `get_arrivals`, `send_leave_alert`, `start_live_activity` and the reminder tools do not fail: they validate against the live LTA board for that stop (its `ServiceNo` list; a stop with no board is `unknown_stop`, a service not on it `unknown_service`, no board at all `unavailable`) and use the stop code as the name and an empty road. `find_stops` and `plan_trip` need the catalogue and answer `unavailable`. The catalogue build is memoised per instance (the stop rows for 24 h, retried every 10 minutes after a failure; the `/serviceStops` read happens once per rebuild and a failed read is retried after 10 minutes, never per call). Names and roads in answers and pushes come from the catalogue. An unlinked grant still gets `unlinked` first.
- `tool.find_stops {query?, near?: {lat, lon}, limit?}` (limit 1 to 10, default 5) returns `{stops: [{code, name, road, services, distance_m?}]}`. `query` matches a stop code prefix, or every word as a word prefix of the name or road, ignoring case. `near` sorts by distance and adds `distance_m`; both together filter then sort. The coordinates are used for that call only and are never stored or logged. It charges the reads budget.
- `tool.list_favourites` returns `{shared: bool, folders: [{name, stops: [{stop_code, stop_name, road, services, walk_minutes}]}]}`; `shared` is false when none are stored. It charges the reads budget.
- `tool.plan_trip {from, to, limit?}`: `from` and `to` are each `{lat, lon}` (Singapore bounds, as `find_stops`) or `{stop_code}`, never both; `limit` 1 to 10, default 5. Returns `{options: [{service, board: {stop_code, name, road, walk_m}, alight: {stop_code, name, road, walk_m}, stops}]}`, best first. Direct rides only. For each end it takes the stops within 500 m (the 8 nearest), or just the stop code with `walk_m` 0. A ride boards at a stop that comes before the alight stop in the same direction's stop list of `/serviceStops` (the stop order is the route order); it never goes backwards or across directions. A loop that visits a stop twice uses the nearest later visit. One option per service: least total walk, then fewest stops ridden; options sort by that order too (total walk, then stops ridden, then service number). Known gap: a trip that rides through the terminal of a loop service and on round (board late in the list, alight early) is not found. The route data has no loop marker (a loop is only a stop repeated in the list), so wrapping cannot be done without guessing; such a ride shows up only if the service has a direction list that does it without wrapping. `walk_m` is the straight-line distance in metres. No travel times, ETAs or fares. No match is `{options: []}`. Errors: `invalid` (`field`: from, to or limit), `unknown_stop`, `rate_limited`, `unavailable`. It charges the reads budget and needs nothing shared. The coordinates are never stored or logged.
- A tool call whose link is unknown or expired, or whose grant is not a recorded client, gets `{error: "unlinked"}`.
- The three leave-reminder tools answer `{error: "unavailable"}` unless the param `AI_REMINDERS` is `on` (default `off`).

**Limits (per link).**
- Approvals: 10 an hour per link (`approve`). Peeks: 30 a minute per address and 20 per request.
- Reads: 60 an hour. Every LTA read made for a tool charges this budget, including the ones inside `send_leave_alert` and `start_live_activity`.
- Leave alerts: 1 per 5 minutes and 8 a day. These are checked before LTA is read. A `no_bus` answer uses none of them.
- Live Activity starts: 6 a day, plus the 15 s gap the watch start already has. A `no_bus` answer doesn't use a start, but it counts against 12 no-bus tries an hour. Over that, every start answers `rate_limited`.
- Leave rule edits: 20 a day. At most 5 rules.
- Days roll over at midnight in Singapore.
- LTA is read at most once per stop per 20 s per instance.

**Leave alerts.** The push is an `alert` to the link's alert token with loc-keys only (`AILeaveTitle`, `AILeaveBody`, `AILeaveBodyNext`, `AILeaveBodyWalk`, `AILeaveVia`), category `BUS_ARRIVING`, interruption level `active`, `content-available: 1`, thread and collapse id `ai-<sha256(link) first 16>` and a 5 minute expiry. The `arrival` object carries `service`, `stopCode`, `eta` (Unix seconds) and `ai: true`. A dead alert token clears `alertToken` and the tool answers `alerts_off`. 
**Leave rules.** `tool.set_leave_reminder` stores a rule on the link (`rules/{id}`, with the grant that made it) and in the flat index `/aiRules/{id}` (`link, grant, stop, service, days, from, to, walk, createdAt, lastFired, pend`). A link holds at most 5. The walk time is the tool argument `walk_minutes`, or the hand-set walk of that stop in the favourites if it has one. With neither, the tool answers `{error: "walk_needed"}`. Nothing is ever estimated.
- **`pollAILeaveRules`** (scheduled every minute, `maxInstances` 1, 55 s) does nothing unless `AI_REMINDERS` is `on`. It never reads `/aiLinks` as a whole. It queries `/aiRules` by `pend` for windows that can be open now, reads at most 500 rules and at most 40 stops per tick, and logs when it hit a cap. `pend` is the rule's `from` while it waits to fire. A rule that fired today, or that the tick finds idle (wrong weekday, window over), is parked with `pend` set to `~<day>`, so it drops out of the query and can't crowd out a rule that is due. The first query of each tick (also capped at 500) un-parks rules parked on an earlier day. The stops it skips rotate by the minute. One LTA read serves every rule on a stop.
- A rule is live on the days listed, from `from` (inclusive) up to `to` (exclusive), in Singapore time (UTC+8). A window never crosses midnight.
- It fires when a polled LTA bus for that service at that stop is between `walk` and `walk + 2` whole minutes away. If the first bus is already too close, the next bus that fits is used. With no LTA data, or no bus that fits, nothing is sent and the next tick tries again while the window is open.
- It fires once per rule per Singapore day. A transaction on `lastFired` claims the day before the push, so two overlapping ticks send one push. The APNs client and the payload are built before the claim. Just before sending, the tick checks the clock again and re-checks the link, grant and bus. If the bus no longer fits, or the link no longer allows the push, the day is given back and the next tick tries again. An APNs 429 or 5xx also gives the day back. Status 0 (timeout, socket error), a 400 or a 403 keeps the claim, so a push that may have been delivered is not sent twice and a persistent error does not retry every minute. These are counted in the tick's stats, with no identifiers. A dead token clears `alertToken`.
- Before sending it checks the link (exists, not revoking, not expired), `allow.alerts`, the grant, the alert token and Pro. A missing link or grant deletes the rule from both places. Sharing no longer matters: unsharing a folder or a stop keeps the rule, which stores the stop name it was made with. The other failures skip the push and keep the rule.
- Pro: the link stores `proUntil`, the expiry date of the Pro transaction the app sent with its last `PUT`. The live-activity poller does not re-check Pro, and the server can't verify a transaction it does not have, so a rule stops firing 7 days after `proUntil` has passed (a grace for renewals made while the app is closed) until the app `PUT`s again. `proUntil` null counts as valid.
- The push is the same as a leave alert, with `AILeaveBodyWalk`. Rule pushes don't count against the 8 a day of `send_leave_alert`. They are bounded by 5 rules per link, once a day each. A dead alert token clears `alertToken`.
- Rules are deleted from both places when a client is removed (`remove`, `grant.removed`), the link is deleted (`DELETE`, losing Pro, a tombstone, the 90 day sweep) (a `PUT` that stops sharing a stop does not delete rules). The link copy is committed by a transaction on the link, then the index entries are removed in one multi-path update. A stray index entry never fires, because the tick checks the link first and removes it.

**Sweep.** `sweepAILinks` (scheduled every 60 minutes, `maxInstances` 1, 120 s) uses indexed queries and handles at most 500 of each kind per run.
- It deletes `/aiPairing` entries (requests and `code:` entries) older than 15 minutes.
- It revokes the grants of links whose `keepAt` is over 90 days old (a record without `keepAt` is given one and kept unless it is truly expired), then deletes them and their leave rules. If the revoke fails it leaves a tombstone.
- It retries tombstones.

**Settings Jun sets himself.** Nothing here is in the repo.
1. The secret, with the same value in the Worker's `AI_LINK_SECRET`. Make it with `openssl rand -hex 32` and paste it at the prompt:

```sh
firebase functions:secrets:set AI_LINK_SECRET --project sgbustime-15b1c
```

2. The param `AI_WORKER_URL`: the Worker's base URL, with no trailing path. It has an empty default, so Firebase does not ask for it at deploy time. Add `AI_WORKER_URL=<url>` to `functions/.env.sgbustime-15b1c` before deploying. That file is tracked, so keep the line as a local change and don't commit it. Leave it empty and revokes fail, so deletes leave tombstones.
3. The param `AI_REMINDERS`: leave it unset (`off`) to keep the reminder tools and `pollAILeaveRules` off. Set `AI_REMINDERS=on` in the same file to turn both on.

**Deploy (needs Jun's go-ahead).** Only these functions:

```sh
firebase deploy --only functions:live-activity:aiLink,functions:live-activity:sweepAILinks,functions:live-activity:pollAILeaveRules --project sgbustime-15b1c
```

Deploying the database rules is a separate step that also needs Jun's OK. `database.rules.json` adds `false` rules and `.indexOn` for `/aiLinks` (`keepAt`, `revoking`), `/aiPairing` (`createdAt`) and `/aiRules` (`pend`), and `false` rules for `/aiStops`. The sweep and the rule poller need those indexes live.

**Pro fallback through RevenueCat (optional).** `REVENUECAT_SECRET` is declared only when the deploy runs with `AI_REVENUECAT=on` in the environment, so a plain deploy never looks for the secret and cannot fail on it. To turn it on: `firebase functions:secrets:set REVENUECAT_SECRET --project sgbustime-15b1c` (a RevenueCat v1 secret API key that can read subscribers), then deploy `aiLink` with `AI_REVENUECAT=on firebase deploy --only functions:live-activity:aiLink,functions:live-activity:liveActivityStart ...`. Deploy again without the variable and the fallback goes off.

## AI connector, 3.4.0 additions (branch `claude/v340-mcp-server`, not deployed)

- **Pro ended.** `use()` answers `{error: "pro_ended"}` for every tool once `proUntil` plus 7 days has passed (`PRO_GRACE`, the same grace the reminder poller already used). The link is not deleted: a renewal may not have synced, and the next `PUT` with a valid proof sets a new `proUntil`. A link with no `proUntil` (lifetime, or the emulator) is never refused.
- **Links per subscriber.** `/aiOwners/<owner>/<link>` lists the links of one subscriber; a new link is refused with 422 `{error: "too_many_links"}` when `OWNER_LINKS` (3) live links already exist. Dead entries (link gone, expired or owned by someone else) are pruned when the cap is hit, `DELETE` and the hourly sweep release a place, and a link that already exists can always sync. Needs the database rules deploy (`aiOwners`, locked).
- **LTA budget.** Every connector LTA read (arrivals, alerts, live starts, the train feed, `pollAILeaveRules`) goes through `makeLtaGate` (`aiLimit.js`): 40 reads a minute shared by all instances in `/aiPairing/lta:gate`, answering `busy` when full, and a 3 minute pause for everyone after LTA answers 401, 403 or 429. A gate that cannot be read counts as full. The Live Activity poller never consults it, so paid Live Activities always win. Reads that hit the 20 s per-stop cache are free. A log line `aiLink LTA reads this minute N` appears every 10 reads. The first limit is a guess: load is not measured.
- **Client address.** `clientIp()` takes the last `X-Forwarded-For` entry (the one Google's front end appends; anything before it is the caller's own claim), then `request.ip`, else `unknown`. Peek, the RevenueCat gate and `liveActivityStart` use it. Not verified against a deployed function: after deploy check `/aiPairing` for `peek:` keys from two networks. The RevenueCat limit is now 6 per link and 60 per address an hour.
- **New tools** (operations): `tool.get_train_status` (LTA TrainServiceAlerts, 60 s per instance, never reports normal when the feed fails), `tool.get_train_crowd` (today's slots from `/crowdForecast`), `tool.get_service_route` (ordered stops from `/serviceStops` and the stop catalogue), `tool.get_service_hours` (`data/serviceHours.json`, copied from the app bundle, so it can be older than the app), `tool.open_trip_on_phone` (one push, counted in the alert limit, only for links whose app sent `caps: ["trip"]`; the trip travels in the push payload as `aiTrip`, never in a URL). `get_arrivals` now charges the read before it looks the stop up.
- **App actions.** `PUT` accepts optional `caps` (only `trip`). `POST action: removeReminder` with `id` deletes one reminder and its index entry.

### Review fixes (same branch)

- **One vocabulary with the Worker.** Crowding levels are `low`, `moderate`, `high`; free buses are `none`, `some_stations`, `island_wide`. `test/support/connectorFixture.js` builds one answer set from the server's real output (every enum value, every error); `node test/support/writeFixture.js` writes `test/fixtures/connector-output.json`, a test fails when it is stale, and the same file is copied to the Worker repo (`Tools/AIConnector/test/fixtures/server-output.json`), where the Worker's tests check that nothing is dropped or renamed. Copy it again whenever it changes.
- **Reads are charged first.** `send_leave_alert`, `start_live_activity`, `set_leave_reminder` and `open_trip_on_phone` charge one read to the link before the catalogue or LTA is touched, so a call that is refused for an unknown stop still costs a read. The stop catalogue refresh (about 11 LTA pages) now goes through the shared 40 a minute budget and stops at the 3 minute pause.
- **Connector Pro lookups have their own bucket** (`rcai:ip:` and `rcai:scope:`), apart from the `rc:` one that paid Live Activity registrations use.
- **A lost reply no longer locks an owner out.** At the cap, this owner's links from the same device, or with no assistant and over an hour old, are discarded before the 422 is decided. The app also queues a DELETE for the identity it threw away after an unclear failure.
- **Trip names.** A stop is named from the stop catalogue, whatever the assistant sent. For a coordinate a name may hold letters, digits, spaces and `. , ' & ( ) # -` only, up to 60 characters, and nothing that looks like a web address.
- **Hours.** A window that starts and ends before 04:00 is flagged `last_next_day`. A stop or service that has no hours is `hours_unknown`, not "does not call there".
- Known, not changed: a sync can undo the billing grace period (`proUntil` is replaced by the new proof, `put`), and `as_of` for train status can be up to 60 seconds old because of the cache.
