# Migration

## Subscription cap (GHSA-7rcr-g932-x8pv)

The release that fixes GHSA-7rcr-g932-x8pv adds the `maxSubscriptions` option.
It defaults to `0` (unlimited), so the cap is off until you set it. Set it to
bound how many distinct topic filters one client may hold: a client can
otherwise grow the broker's memory without bound. Past the cap, each new filter
gets the `SUBACK` failure code `0x80` (`128`), the same code an
`authorizeSubscribe` denial produces, and the client stays connected. Values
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

## Denied subscriptions are not stored (GHSA-mc7q-4fqm-xcc7)

Filters denied by `authorizeSubscribe` are no longer stored in the persistence,
and a stored filter denied when a session is restored is removed from it.

## UNSUBSCRIBE handling (GHSA-c2x5-2w4r-hm72)

The release that fixes GHSA-c2x5-2w4r-hm72 changes what an `UNSUBSCRIBE`
reports. The `unsubscribe` event and `$SYS/<aedes.id>/new/unsubscribes` now
list only the filters the client held and that were removed, once each.
Neither fires when nothing matched. Before, both carried the requested list as
sent. The same applies to server-side `client.unsubscribe()`. The `subscribe`
event is unchanged.

For a client `UNSUBSCRIBE` on a `clean: false` session,
`persistence.removeSubscriptions` now receives only those same filters and is
not called when there are none. A custom persistence must not rely on receiving
filters the client does not hold. As a consequence, a stored filter that is not
live, for example one left by a server-side `client.unsubscribe()` without a
`messageId`, is no longer removed by the client's own `UNSUBSCRIBE`; remove it
with `persistence.removeSubscriptions` or a clean session.

A client's `SUBSCRIBE` and `UNSUBSCRIBE` packets, and server-side
`client.subscribe()` and `client.unsubscribe()` calls, now take effect one at a
time, in the order they arrive, as in Mosquitto, EMQX and VerneMQ: each starts
once the previous one has been authorized, stored and acknowledged. Other
packets, such as `PUBLISH`, are not held back. When the client disconnects,
queued ones are dropped; a server-side call among them gets a
`connection closed` error.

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
check their changelogs.
