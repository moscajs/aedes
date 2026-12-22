# Migration

## From 1.x to 2.x

- Node.js 22.19.0 or later is required, because that is the floor of
  mqtt-packet 10. npm only warns on older versions; aedes then fails at
  runtime.
- The default export is gone. In 1.x it was a stub that threw a migration
  error; now `import aedes from 'aedes'` throws a `SyntaxError` and
  `require('aedes')(opts)` a `TypeError`. Use the named export as shown in
  the 0.x to 1.x section below; CommonJS keeps working through
  `require(esm)`.
- An MQTT 3.1 / 3.1.1 CONNECT with the Password Flag set and no User Name
  is now rejected by mqtt-packet as [MQTT-3.1.2-22] requires. The client
  gets no CONNACK and neither `preConnect` nor `authenticate` is called.
  Clients that send only a password (e.g. a token) must also send a user
  name.
- mqtt-packet 10 adds `@platformatic/dynamic-buffer`, licensed Apache-2.0, as
  a production dependency.

## Upgrading to 2.2.0

### Nothing runs or is sent before the CONNACK (GHSA-7fg2-vgwf-q8pw)

- Packets a client sends while its CONNECT is still being handled
  (`preConnect`, `authenticate`, persistence) are held. They run in the order
  they were sent once the CONNACK has gone out, and never run if the CONNECT
  is rejected. They count toward `queueLimit`, which bounds packets, not
  bytes: with a slow `preConnect`, also set `maximumPacketSize`.
- Packets the broker sends to a client before its CONNACK, such as a
  `client.publish` from `preConnect`, `authenticate` or the `client` event,
  or the SUBACK and retained messages of a `client.subscribe` made there,
  are held and sent right after the CONNACK. If the CONNECT is rejected they
  are not sent (a stored QoS 1 or 2 message stays for the next session); see [client.publish](./Client.md#clientpublish-packet-callback)
  for how the failure is reported. Send QoS 1 and 2 messages to a
  `clean: false` client from `clientReady`, not from the `client` or
  `connackSent` event.
- A `preConnect` or `authenticate` handler that waits for such a write's
  callback before calling its own callback now never finishes, because the
  CONNACK waits for the handler. Call the handler's callback without waiting.
  Such a client stays connected with no CONNACK and no error: `connectTimeout`
  ends when the CONNECT arrives.
- A `preConnect` that calls `callback(null, false)` now closes the connection,
  with no CONNACK and no event. It used to leave the socket open.
- Packets a client sent right behind its CONNECT now run before `clientReady`,
  with `client.connected` still `false`, and `clientReady` is not emitted if the
  client is gone by then. An `authorizePublish` that reads state set up in
  `clientReady` may not find it: set it up in `authenticate` or on the `client`
  event, and count clients with `client` and `clientDisconnect`.

### Inbound QoS 2 window (GHSA-qx9p-r7fr-xmm4)

- QoS 2 packets a persistent client left awaiting `PUBREL` still count toward
  `maxInflightInbound` or `receiveMaximum` after it reconnects. A client that
  lost its own QoS 2 state never sends those `PUBREL`s, so it can reach the limit
  and have its QoS 2 publishes refused until it connects clean. See
  [maxInflightInbound](./Aedes.md#new-aedesoptions).
- Such a client gets `sessionPresent: true` even without subscriptions.
- A QoS 2 `PUBLISH` followed by a `DISCONNECT` without waiting for the `PUBREC`
  may no longer be delivered.

### MQTT 5.0 properties (GHSA-mq65-c8w6-xmq8)

- A packet that repeats a property, other than User Property, is now rejected
  with reason code `0x82`.
- A `PUBLISH` or a will with a property that is not allowed there, such as
  `sessionExpiryInterval`, is now rejected with `0x81`. It used to be forwarded
  to subscribers. A client `PUBLISH` with a `subscriptionIdentifier` gets `0x82`:
  a client that republishes a message it received must remove that property.
- A rejected `CONNECT` gets a `CONNACK` and a `connectionError`; any other packet
  a `DISCONNECT` and a `clientError`.
- Retained and queued messages stored by an older version keep such properties.
  Clear or replace those messages if a subscriber has trouble with them.

### Rewritten subscriptions (GHSA-x8rc-25gc-j3c3)

When `authorizeSubscribe` passes a new object with a different `topic`,
retained messages are now looked up with that topic, and the `subscribe` event
and `$SYS/<aedes.id>/new/subscribes` report it. Previously they used the filter
the client sent. The objects passed to `client.subscribe()` no longer get the
granted `qos` written into them.

The filter `authorizeSubscribe` grants is now validated like the requested one.
If it is malformed or exceeds `maxTopicLevels`, a `SUBSCRIBE` closes the client,
and a session restore refuses the `CONNECT` and keeps the stored filter.

When `authorizeSubscribe` rewrites the topic of a stored filter on session
restore, the granted filter now replaces it in persistence. Before, the old
filter stayed and kept queuing offline messages.

- Before replacing the filter, aedes calls `authorizeSubscribe` once more with
  the granted one, and the answer decides:
  - unchanged: it replaces the old filter;
  - denied: the old filter is removed and nothing is stored in its place;
  - rewritten again (a plain prefix such as `'tenant/' + topic`) or an error: the
    old filter stays, and keeps queuing offline messages that are delivered on
    every reconnect. Make the rewrite skip topics it already rewrote, see
    [authorizeSubscribe](./Aedes.md#handler-authorizesubscribe-client-subscription-callback),
    or drop those messages in `authorizeForward`.
- Messages already queued for the old filter are still delivered on the
  reconnect that replaces it; use `authorizeForward` to drop them.
- The replacement is permanent: after reverting the rewrite, clients must
  subscribe again to get the original filter back.
- A change of only `qos` on restore is not written to persistence.

### Will messages (GHSA-mmg5-33wx-2rf9)

- A `CONNECT` whose Will topic is empty, contains `+` or `#`, or has more than
  `maxTopicLevels` levels is now rejected with a `connectionError`. An MQTT 5.0
  client gets a `CONNACK` with reason code `0x90`; older clients get none.
  Such a client used to connect.
- A will left by a dead broker is tried once and then removed. If publishing
  fails, the broker emits `error`, with the will's `clientId`, `brokerId` and
  `topic` on the error, and does not try again. If `authorizePublish`
  denies it or fails, or its topic is invalid, it is dropped with no event.
  Exception: if the persistence fails while looking up the offline subscribers
  of a QoS 1 or 2 will, or while removing a will, the will stays stored and is
  tried again later. In the first case the error lacks those three fields; in
  the second the will is published again each time.
- A published will no longer carries `willDelayInterval`, which is not allowed
  in a `PUBLISH`. `authorizePublish` still sees it. A retained will stored by an
  older version keeps it until the retained message is replaced or cleared.

## Upgrading to 1.3.0

Version 1.3.0 fixes three security advisories. No API is removed; the notes
below list behaviour that plugins, monitoring and custom persistences may
notice.

### Subscription cap (GHSA-7rcr-g932-x8pv)

The release that fixes GHSA-7rcr-g932-x8pv adds the `maxSubscriptions` option.
It defaults to `0` (unlimited), so the cap is off until you set it. Set it to
bound how many distinct topic filters one client may hold: a client can
otherwise grow the broker's memory without bound. Past the cap, each new filter
gets the `SUBACK` failure code `0x80` (`128`), or `0x97` (Quota exceeded) for
an MQTT 5.0 client, and the client stays connected. Values
that are not a non-negative integer, such as `Infinity` or a string read from
an environment variable (`'5000'`), also mean unlimited.

To size it, take the largest number of distinct filters a legitimate client
holds (including what mqtt.js re-sends on reconnect) and leave some headroom.
Session restore is not capped: a `clean: false` session stored with more
filters than a newly set cap is restored whole, keeps working, and gets `0x80`
for every new filter until it drops below the cap.

Independently of the option, `$SYS/<aedes.id>/new/subscribes` now lists only
the subscriptions a `SUBSCRIBE` created or changed, and is not published when
there are none (a replayed `SUBSCRIBE`, or one where every filter was refused).

### Denied subscriptions are not stored (GHSA-mc7q-4fqm-xcc7)

Filters denied by `authorizeSubscribe` are no longer stored in the persistence,
and a stored filter denied when a session is restored is removed from it.

### UNSUBSCRIBE handling and per-client order (GHSA-c2x5-2w4r-hm72)

What an `UNSUBSCRIBE` reports and stores:

- Before: the `unsubscribe` event and `$SYS/<aedes.id>/new/unsubscribes`
  carried the requested filters as sent, including ones the client did not
  hold, and `persistence.removeSubscriptions` got the same list on a
  `clean: false` session.
- After: both list only the filters the client held and that were removed,
  once each, and neither fires when nothing matched. The store gets only those
  filters and is not called when there are none. This also applies to
  server-side `client.unsubscribe()`. The `subscribe` event is unchanged.

A custom persistence no longer receives filters the client does not hold. As a
consequence, a stored filter that is not live, for example one left
by a server-side `client.unsubscribe()` without a `messageId`, is no longer
removed by the client's own `UNSUBSCRIBE`; remove it with
`persistence.removeSubscriptions` or a clean session.

How a client's `SUBSCRIBE` and `UNSUBSCRIBE` are processed:

- Before: the packets of one read were handled concurrently, so a later
  `UNSUBSCRIBE` could take effect before an earlier `SUBSCRIBE` of the same
  filter. A server-side `client.unsubscribe()` after the client had closed
  reported success, and a `client.subscribe()` after close never called back.
- After: they take effect one at a time, in arrival order, as in Mosquitto,
  EMQX and VerneMQ, together with server-side `client.subscribe()` and
  `client.unsubscribe()` calls for that client. A slow `authorizeSubscribe` or
  persistence write therefore delays packets from that client's later reads,
  including `PUBLISH`. When the client disconnects, calls that have not started
  are dropped and get a `connection closed` error, as do calls made after it. A
  server-side call's callback now runs after its `subscribe` or `unsubscribe`
  event; without a callback, an error goes to `clientError`.
- Do not wait for a `client.subscribe()` or `client.unsubscribe()` callback of
  the same client from inside `authorizeSubscribe` or a persistence call: the
  call runs after the current one, so the wait never ends. Calling it without
  waiting works.

## From 0.x to 1.x

Version 1.x changes the persistence interface from callback to async/await.
This also means that the startup of Aedes needs to be awaited to avoid race
 conditions. 1.x also removed the default export to avoid mixups between old
  and new behaviour.

### ESM/Typescript

If you previously had code that looks like:

```js
import aedes from 'aedes'
const broker = aedes(opts)
```

You should replace it by:

```js
import { Aedes } from 'aedes'
const broker = await Aedes.createBroker(opts)
```

### Commonjs

If you previously had code that looks like:

```js
const aedes = require('aedes')
const broker = aedes(opts)
```

You should replace it by:

```js
const { Aedes } = require('aedes')
const broker = await Aedes.createBroker(opts)
```

Make sure that the persistence interface that you use is recent enough so that
it supports the new async interface. Aedes will exit if it does not find an
async persistence interface.
The following versions are the minimum versions to use:

- aedes-persistence: 11.0.0
- aedes-persistence-level: 9.1.2
- aedes-persistence-mongodb: 9.3.1
- aedes-persistence-redis: 11.2.1

aedes-persistence 11.0.0 adds `cleanIncoming(client)`, which aedes calls on a
clean-session CONNECT to discard the inbound QoS 2 dedup table as
[MQTT-3.1.2-6] requires (GHSA-p8r9-qf8w-p73r). aedes feature-detects the method,
so an older persistence keeps working — but until your persistence implements
it, a client reconnecting with `cleanSession` set can still have its first
colliding `messageId` acknowledged and silently dropped. The level, mongodb and
redis persistences need a release carrying this method before they are clear;
check their changelogs. Without it, a clean connect also resets the
`maxInflightInbound` count while the packets stay stored.
