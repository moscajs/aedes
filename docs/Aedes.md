<!-- markdownlint-disable MD013 MD024 -->
# Aedes

- [Aedes](#aedes)
  - [new Aedes(\[options\])](#new-aedesoptions)
  - [Aedes.createBroker(\[options\])](#aedescreatebrokeroptions)
  - [aedes.listen()](#aedeslisten)
  - [aedes.id](#aedesid)
  - [aedes.connectedClients](#aedesconnectedclients)
  - [aedes.closed](#aedesclosed)
  - [Event: client](#event-client)
  - [Event: clientReady](#event-clientready)
  - [Event: clientDisconnect](#event-clientdisconnect)
  - [Event: clientError](#event-clienterror)
  - [Event: connectionError](#event-connectionerror)
  - [Event: keepaliveTimeout](#event-keepalivetimeout)
  - [Event: publish](#event-publish)
  - [Event: ack](#event-ack)
  - [Event: ping](#event-ping)
  - [Event: subscribe](#event-subscribe)
  - [Event: unsubscribe](#event-unsubscribe)
  - [Event: connackSent](#event-connacksent)
  - [Event: closed](#event-closed)
  - [Event: willDropped](#event-willdropped)
  - [Event: sessionExpired](#event-sessionexpired)
  - [Event: sessionLimitReached](#event-sessionlimitreached)
  - [aedes.handle (stream)](#aedeshandle-stream)
  - [aedes.subscribe (topic, deliverfunc, callback)](#aedessubscribe-topic-deliverfunc-callback)
  - [aedes.unsubscribe (topic, deliverfunc, callback)](#aedesunsubscribe-topic-deliverfunc-callback)
  - [aedes.publish (packet, callback)](#aedespublish-packet-callback)
  - [aedes.close (\[callback\])](#aedesclose-callback)
  - [Handler: preConnect (client, packet, callback)](#handler-preconnect-client-packet-callback)
  - [Handler: authenticate (client, username, password, callback)](#handler-authenticate-client-username-password-callback)
  - [Handler: authorizePublish (client, packet, callback)](#handler-authorizepublish-client-packet-callback)
  - [Handler: authorizeSubscribe (client, subscription, callback)](#handler-authorizesubscribe-client-subscription-callback)
  - [Handler: authorizeForward (client, packet)](#handler-authorizeforward-client-packet)
  - [Handler: published (packet, client, callback)](#handler-published-packet-client-callback)

## new Aedes([options])

- options `<object>`
  - `mq` [`<MQEmitter>`](../README.md#mqemitter) middleware used to deliver messages to subscribed clients. In a cluster environment it is used also to share messages between brokers instances. __Default__: `mqemitter`
  - `concurrency` `<number>` maximum number of concurrent messages that can be processed simultaneously by `mq`. __Default__: `100`

    __Note:__ Concurrency determines how many messages can be "in-flight" at once. When a slow client blocks (socket buffer full), the message delivery hangs waiting for the `drain` event. With `N` concurrency slots and ANY frozen subscriber on a topic, fast clients will receive at most `N` messages before complete deadlock. Higher concurrency = larger buffer before freeze, but without `drainTimeout`, deadlock is __inevitable__. Use `drainTimeout` to protect against this.
  - `persistence` [`<Persistence>`](../README.md#persistence) middleware that stores _QoS > 0, retained, will_ packets and _subscriptions_. __Default__: `aedes-persistence` (_in memory_)
  Versions 1.x and above require persistence to support async access,see [MIGRATION.md][MIGRATION] for details.
  - `queueLimit` `<number>` maximum number of queued messages before client session is established. If number of queued items exceeds, `connectionError` throws an error `Client queue limit reached`. __Default__: `42`
  - `maxInflightInbound` `<number>` broker-side hard cap on the number of inbound QoS 2 `PUBLISH` a single client may hold in flight (stored awaiting `PUBREL`). Bounds the per-client incoming persistence map so a client that keeps sending fresh QoS 2 message identifiers while withholding `PUBREL` cannot grow it toward the 16-bit messageId ceiling. Exceeding it emits `clientError` with `maxInflightInbound exceeded: <limit> inbound QoS 2 messages already awaiting PUBREL` and drops the connection; MQTT 3.1.1 has no reason code to send instead. v5 clients are held to `receiveMaximum` instead (see below), which never exceeds this cap. Counts packets, not bytes — pair it with a transport-level frame limit if you need a byte bound. `0` disables the cap and restores pre-1.1.3 behaviour, which is what GHSA-5jvp-3p2v-5qgf describes; a value that is not a non-negative integer falls back to the default rather than disabling it. __Default__: `1000`
    - The cap applies per session, not per connection: packets a persistent client left awaiting `PUBREL` still count after it reconnects, for v5 clients too, even though the new `CONNACK` advertises the full `receiveMaximum`. Such a client gets `sessionPresent: true`, even without subscriptions, and frees the slots by sending the `PUBREL`s. The first time a connection reaches the limit, packets the persistence no longer holds stop counting; a failed read counts as missing. A clean connect with the same client id resets the count.
    - The count is kept in this broker's memory. It starts empty after a restart, and brokers sharing a persistence each count only what they stored; `sessionPresent` for a session without subscriptions depends on it too. For the cap to hold, the persistence must implement `cleanIncoming`; without it, a clean connect resets the count while the packets stay stored.
  - `maxSubscriptions` `<number>` broker-side cap on the number of distinct topic filters per client. Set it to bound the per-client subscription map and the broker's routing trie, which a single unauthenticated connection can otherwise grow without bound — a remote denial of service (kernel OOM-kill or a CPU/GC death spiral; see GHSA-7rcr-g932-x8pv). `0` means unlimited, and so does any value that is not a non-negative integer (`Infinity` and numeric strings included). __Default__: `0`
    - Each `SUBSCRIBE` is checked filter by filter. A new filter that would take the client past `maxSubscriptions` gets the `SUBACK` failure code `0x80` (`128`), or `0x97` (Quota exceeded) for an MQTT 5.0 client, without calling `authorizeSubscribe`. There is no `clientError`, and the client stays connected. A packet may carry more filters than the cap: re-subscribing a held topic always passes and takes no extra slot, and a filter repeated in one packet counts once (the `SUBACK` still carries one return code per filter, in payload order, as [MQTT-3.9.3-1] requires). Denied filters do not count, and unsubscribing frees a slot. A client's `SUBSCRIBE` and `UNSUBSCRIBE` packets are handled one at a time, so the count each packet is checked against is exact; an `authorizeSubscribe` that never calls back holds up that client's later packets.
    - The server-side `client.subscribe()` is capped the same way; see [client.subscribe](./Client.md#clientsubscribe-subscriptions-callback).
    - Session restore is not capped, so a stored session larger than the cap is restored whole. The cap is per connection, not broker-wide: with an asynchronous persistence (Redis, MongoDB, ...), a `clean: false` client that takes over its own session faster than the store write lands can store somewhat more filters than the cap. Bound the number of connections for a broker-wide limit.
    - With an `authorizeSubscribe` that rewrites topics, the cap check looks up the topic the client sent while the subscription is stored under the rewritten one, so at the cap re-subscribing a rewritten filter is refused. The cap only holds if rewriting an already rewritten topic leaves it unchanged (`f(f(t)) = f(t)`): a plain prefix such as `'tenant/' + topic` fails this, and a client can then re-send its stored topics to grow past the cap. Make such a rewrite skip topics that already carry the prefix.
    - Regardless of this option, `$SYS/<aedes.id>/new/subscribes` lists only the subscriptions a `SUBSCRIBE` created or changed; see [Event: subscribe](#event-subscribe).
  - `maxClientsIdLength` option to override MQTT 3.1.0 clients Id length limit. __Default__: `23`
  - `maxTopicLevels` `<number>` maximum number of levels (`/`-separated segments) allowed in a `PUBLISH`/`SUBSCRIBE`/`UNSUBSCRIBE` topic or in a client's Will topic. Topics exceeding this limit are rejected instead of being routed (a `CONNECT` whose Will topic exceeds it, is empty or contains `+`/`#` is closed without a `CONNACK`, per MQTT-3.1.4-1, or with reason code `0x90` for MQTT 5.0), which prevents a remote Denial of Service: the underlying router (`qlobber`, via `mqemitter` and the persistence trie) throws a synchronous `too many words` error past its own `max_words` limit, which would otherwise crash the broker process. The value is clamped to `1`–`100`: `100` is a hard ceiling because the bundled `mqemitter` and `aedes-persistence` build `qlobber` with its default `max_words` of `100` and aedes cannot raise it, so a higher value could not be honored safely. __Default__: `100`
  - `heartbeatInterval` `<number>` an interval in millisconds at which server beats its health signal in `$SYS/<aedes.id>/heartbeat` topic. __Default__: `60000`
  - `id` `<string>` aedes broker unique identifier. __Default__: `uuidv4()`
  - `connectTimeout` `<number>` maximum waiting time in milliseconds waiting for a [`CONNECT`][CONNECT] packet. __Default__: `30000`
  - `keepaliveLimit` `<number>` maximum client keep alive time allowed, 0 means no limit. For MQTT 5.0 clients exceeding this, the broker sends a `Server Keep Alive` in the CONNACK and uses it instead of rejecting the connection. __Default__: `0`
  - `topicAliasMaximum` `<number>` MQTT 5.0 only. Maximum inbound Topic Alias value the broker accepts from a client, advertised in the CONNACK. `0` disables inbound topic aliases. __Default__: `0`
  - `maximumPacketSize` `<number>` MQTT 5.0 only. Maximum size in bytes of a packet the broker accepts, advertised in the CONNACK. Enforced: an oversized inbound frame is rejected as soon as its declared length is known — before the rest of its payload is buffered — with a `DISCONNECT` (reason code `0x95`, Packet too large) for connected v5 clients, or a dropped connection with a `connectionError`/`clientError` for pre-auth or v3/v4 clients. `0` means no limit. __Default__: `0`
  - `receiveMaximum` `<number>` MQTT 5.0 only. Maximum number of in-flight QoS 1/2 PUBLISH packets advertised to the client in the CONNACK. Capped by `maxInflightInbound` (and by `65535`): `0`, or a larger value, advertises `maxInflightInbound` instead; nothing is advertised only when both are `0`. Enforced for inbound QoS 2: once a v5 client has this many QoS 2 `PUBLISH` stored awaiting `PUBREL`, a further fresh one emits `clientError` with `receiveMaximum exceeded: <limit> ...` and gets a `DISCONNECT` with reason code `0x93` (Receive Maximum exceeded). Packets left from an earlier connection of the same session count too. A value that is not a non-negative integer counts as `0`. __Default__: `0`
  - `sessionExpiryIntervalLimit` `<number>` MQTT 5.0 only. Upper bound in seconds on the Session Expiry Interval a client may request. A larger requested value — including `0xFFFFFFFF` ("never expires") — is clamped to this, both in CONNECT and in a DISCONNECT that updates the interval. Bounds how long per-client session-expiry and will-delay timers (and their persisted session state) live, limiting memory accumulation from a single source cycling client identities. `0` means no cap. __Default__: `0`
  - `pendingSessionsLimit` `<number>` MQTT 5.0 only. Cap on the number of pending session-expiry entries (and, applied separately, delayed-will timers) the broker holds at once. A never-expiring (`0xFFFFFFFF`) session counts against this too, since it pins persisted state indefinitely. When the cap is reached, a newly disconnecting session is expired immediately and a new delayed will is published immediately, rather than retaining it — bounding memory under client-identity-cycling abuse without evicting already-pending entries. Each trip emits a [`sessionLimitReached`](#event-sessionlimitreached) event. Complements `sessionExpiryIntervalLimit` (which bounds duration). `0` means unlimited. __Default__: `0`

    > __Note:__ the limit is enforced independently against pending session-expiry entries and pending delayed wills, so the effective worst-case ceiling is `2 × pendingSessionsLimit` live timers — size accordingly.
    >
    > ⚠️ __Security:__ both `sessionExpiryIntervalLimit` and `pendingSessionsLimit` default to unlimited (`0`), matching aedes's existing v3/v4 posture (persistent `clean=false` sessions are already unbounded). For an internet-exposed broker you __should__ set both, otherwise a single client cycling identities with large session-expiry / will-delay intervals can accumulate timers and persisted state without bound.
  - `responseInformation` `<string>` | `<Function>` MQTT 5.0 only. The Response Information (request/response topic base) returned in the CONNACK — but only when the client sets Request Response Information on CONNECT (server MAY, §3.2.2.3.15). Either a static string or a `(client) => string | undefined` function for a per-client value; return `undefined` (or leave it unset) to omit the property. A function that __throws__ also omits the property (the handshake still completes) and the error is surfaced on the [`clientError`](#event-clienterror) event. __Default__: `null` (never returned)
  - `drainTimeout` `<number>` maximum time in milliseconds to wait for a slow client's socket to drain before disconnecting it. When a client's socket buffer fills up (e.g., slow network, unresponsive client), the broker waits for the `drain` event. Without a timeout, one slow client can block message delivery to all other clients. Set to `0` to disable and wait indefinitely (not recommended). __Default__: `60000` (60 seconds)

    __Why use drainTimeout?__ When publishing messages, if a client's TCP buffer is full, `socket.write()` returns `false` and the broker waits for the `drain` event before continuing. If the client stops reading (slow 3G, crashed app, malicious client), `drain` never fires and that message hangs forever. Even with high `concurrency`, a single frozen subscriber will eventually exhaust all slots and cause __complete deadlock__ - no more messages can be delivered to ANY client. This is a DoS vulnerability.

    __Recommended settings:__
    - Production: `10000` - `60000` ms (10-60 seconds)
    - High-latency networks: Higher values to avoid disconnecting legitimate slow clients
    - IoT/embedded devices: Consider client capabilities when setting timeout

    ```js
    // Recommended for production
    const broker = await Aedes.createBroker({
      drainTimeout: 30000  // Disconnect unresponsive clients after 30 seconds (default: 60000)
      // drainTimeout: 0   // Disable timeout - NOT RECOMMENDED: vulnerable to DoS
    })

    // Monitor disconnections (optional)
    broker.on('clientDisconnect', (client) => {
      console.log(`Client ${client.id} disconnected`)
    })
    ```

- Returns `<Aedes>`

Create a new Aedes server instance.

Aedes is the class exported by this module.
The instance will only start listening after [aedes.listen()](#aedeslisten) is called.
The recommended way to start an Aedes server is to use [Aedes.createBroker([options])](#aedescreatebrokeroptions) instead.

## Aedes.createBroker([options])

An async static method in the Aedes class which creates the instance and automatically awaits `listen()`.

Using `Aedes.createBroker([options])` is the recommended way to start Aedes, example:

```js
const aedes = await Aedes.createBroker([options])
```

It uses the same options as [new Aedes([options])](#new-aedesoptions)

## aedes.listen()

Async method to make the aedes instance start listening.
Example:

```js
const aedes = new Aedes([options])
await aedes.listen()
```

You should typically not need to use this as it is more compact to use
[Aedes.createBroker([options])](#aedescreatebrokeroptions) instead.

## aedes.id

- `<string>` __Default__: `uuidv4()`

Server unique identifier.

## aedes.connectedClients

- `<number>` __Default__: 0

Number of connected clients in server.

## aedes.closed

- `<boolean>` __Default__: false

a read-only flag indicates if server is closed or not.

## Event: client

- `client` [`<Client>`](./Client.md)

Emitted when the `client` registers itself to server. The `client` is not ready yet. Its [`connecting`](./Client.md##clientconnecting) state equals to `true`.

Server publishes a SYS topic `$SYS/<aedes.id>/new/clients` to inform it registers the client into its registration pool. `client.id` is the payload.

Nothing is sent to the client before its CONNACK. A [`client.publish`](./Client.md#clientpublish-packet-callback) made here is held until the CONNACK has been sent; a [`client.subscribe`](./Client.md#clientsubscribe-subscriptions-callback) takes effect at once, and only the packets it sends (SUBACK, retained messages) wait. Publish QoS 1 and 2 messages to a client with `clean: false` from [`clientReady`](#event-clientready) instead: sent from here or from [`connackSent`](#event-connacksent), they can arrive twice or close the connection.

## Event: clientReady

- `client` [`<Client>`](./Client.md)

Emitted when the `client` has received all its offline messages and be initialized. Packets the client sent right behind its CONNECT run before this event, with `client.connected` still `false`, and the event is not emitted if the client is gone by then. Set up per-client state in [`authenticate`](#handler-authenticate-client-username-password-callback) or the [`client`](#event-client) event, and pair `client`, not `clientReady`, with `clientDisconnect` to count clients. The `client` [`connected`](./Client.md##clientconnected) state equals to `true` and is ready for processing incoming messages.

## Event: clientDisconnect

- `client` [`<Client>`](./Client.md)

Emitted when a client disconnects.

Server publishes a SYS topic `$SYS/<aedes.id>/disconnect/clients` to inform it deregisters the client. `client.id` is the payload.

For MQTT 5.0, when the disconnect was initiated by the broker, `client.disconnectReasonCode` holds the reason code sent to the client (e.g. `0x8E` session taken over, `0x8B` server shutting down, `0x95` packet too large), letting handlers distinguish a kick from a normal client drop (`null`).

## Event: clientError

- `client` [`<Client>`](./Client.md)
- `error` `<Error>`

Emitted when an error occurs.

## Event: connectionError

- `client` [`<Client>`](./Client.md)
- `error` `<Error>`

Emitted when an error occurs. Unlike `clientError` it raises only when `client` is uninitialized.

## Event: keepaliveTimeout

- `client` [`<Client>`](./Client.md)

Emitted when timeout happes in the `client` keepalive.

## Event: publish

- `packet` `<aedes-packet>` & [`PUBLISH`][PUBLISH]
- `client` [`<Client>`](./Client.md) | `null`

Emitted when servers delivers the `packet` to subscribed `client`. If there are no clients subscribed to the `packet` topic, server still publish the `packet` and emit the event. `client` is `null` when `packet` is an internal message like aedes heartbeat message and LWT.

> _Note! `packet` belongs `aedes-packet` type. Some properties belongs to aedes internal, any changes on them will break aedes internal flow._

## Event: ack

- `packet` `<object>` [`PUBLISH`][PUBLISH] for QoS 1, [`PUBREL`][PUBREL] for QoS 2
- `client` [`<Client>`](./Client.md)

Emitted an QoS 1 or 2 acknowledgement when the `packet` successfully delivered to the `client`.

## Event: ping

- `packet` `<object>` [`PINGREQ`][PINGREQ]
- `client` [`<Client>`](./Client.md)

Emitted when `client` sends a `PINGREQ`.

## Event: subscribe

- `subscriptions` `<object>`
- `client` [`<Client>`](./Client.md)

Emitted when `client` successfully subscribe the `subscriptions` in server.

`subscriptions` is an array of `{ topic: topic, qos: qos }`. The array excludes duplicated topics and includes negated subscriptions where `qos` equals to `128`. If `authorizeSubscribe` changed a filter, `topic` is the filter it granted, not the one the client sent. See more on [authorizeSubscribe](#handler-authorizesubscribe-client-subscription-callback)

Server publishes a SYS topic `$SYS/<aedes.id>/new/subscribes` to inform a client successfully subscribed to one or more topics. The payload is a JSON that has `clientId` and `subs` props. `subs` lists only the entries of `subscriptions` that created a subscription or changed an existing one (`qos`, `rh`, `rap` or `nl`); refused (`128`) and unchanged entries are left out, and nothing is published when no entry qualifies.

## Event: unsubscribe

- `unsubscriptions` `Array<string>`
- `client` [`<Client>`](./Client.md)

Emitted when `client` successfully unsubscribes from one or more topics in server.

`unsubscriptions` lists the topic filters the client held that were removed, once each. A filter the client does not hold needs no further processing ([MQTT-3.10.4-1]): it is left out of this event and of the `$SYS` broadcast below, and it is not sent to persistence. When no filter matched, the event is not emitted at all. A client's `SUBSCRIBE` and `UNSUBSCRIBE` take effect one at a time, in arrival order, so this event and [`subscribe`](#event-subscribe) come in packet order.

An `UNSUBSCRIBE` with any number of valid filters is answered with an `UNSUBACK` ([MQTT-3.10.4-5]), unless removing them from the broker or from persistence fails: then `clientError` is emitted and the connection is closed.

Server publishes a SYS topic `$SYS/<aedes.id>/new/unsubscribes` to inform a client successfully unsubscribed from one or more topics. The payload is a JSON that has `clientId` and `subs` props, `subs` equals to `unsubscriptions` array; it is not published when the event is not emitted.

## Event: connackSent

- `packet` `<object>` [`CONNACK`][CONNACK]
- `client` [`<Client>`](./Client.md)

Emitted when server sends an acknowledge to `client`. Please refer to the MQTT specification for the explanation of the `CONNACK` properties.

For MQTT 3.1/3.1.1 the packet carries a `returnCode` (`0` = success). For MQTT 5.0 it instead carries a `reasonCode` (`0x00` = success; the v3/v4 return codes map to the equivalent v5 reason codes) and may carry a `properties` object advertising negotiated capabilities (e.g. `topicAliasMaximum`, `maximumPacketSize`, `receiveMaximum`, `serverKeepAlive`, `assignedClientIdentifier`, `sharedSubscriptionAvailable`).

## Event: closed

Emitted when server is closed.

## Event: willDropped

- `client` [`<Client>`](./Client.md)
- `will` `<object>` the client's Will message

MQTT 5.0 only. Emitted when a client's delayed Will (one carrying a `willDelayInterval`) could not be scheduled because the broker was shutting down. The Will stays in persistence — another broker in a cluster can still publish it via its will-sweep — but on a single instance it is effectively dropped, so this event makes that observable.

## Event: sessionExpired

- `client` [`<Client>`](./Client.md)

MQTT 5.0 only. Emitted when a session that outlived its connection reaches its Session Expiry Interval and its persisted state (subscriptions, queued messages, will) is wiped. Useful for answering "where did client X's session go?". Not emitted for a clean teardown (`sessionExpiryInterval` 0 — covered by [`clientDisconnect`](#event-clientdisconnect)) nor for a cap-driven drop (covered by [`sessionLimitReached`](#event-sessionlimitreached)).

## Event: sessionLimitReached

- `client` [`<Client>`](./Client.md)
- `info` `<object>` `{ reason: 'sessionExpiry' | 'willDelay', limit: number }` — which guard tripped and the configured `pendingSessionsLimit`

MQTT 5.0 only. Emitted when the [`pendingSessionsLimit`](#new-aedesoptions) DoS guard trips: a disconnecting session that would otherwise be retained (including a never-expiring one) is instead expired immediately (`reason: 'sessionExpiry'`), or a delayed Will is published immediately instead of being held (`reason: 'willDelay'`). Listen for this to detect identity-cycling abuse — without it the guard would degrade behavior silently.

## aedes.handle (stream)

- stream: `<net.Socket>` | `<stream.Duplex>`
- Returns: [`<Client>`](./Client.md)

A connection listener that pipe stream to aedes.

```js
import { createServer } from 'node:net'
import { Aedes } from 'aedes'

const aedes = await Aedes.createBroker()
const server = createServer(aedes.handle)
```

## aedes.subscribe (topic, deliverfunc, callback)

- topic: `<string>`
- deliverfunc: `<Function>` `(packet, cb) => void`
  - packet: `<aedes-packet>` & [`PUBLISH`][PUBLISH]
  - cb: `<Function>`
- callback: `<Function>`

Directly subscribe a `topic` in server side. Bypass [`authorizeSubscribe`](#handler-authorizesubscribe-client-subscription-callback)

The `topic` and `deliverfunc` is a compound key to differentiate the uniqueness of its subscription pool. `topic` could be the one that is existed, in this case `deliverfunc` will be invoked as well as [`SUBSCRIBE`][SUBSCRIBE] does.

`deliverfunc` supports backpressue.

In aedes internal, `deliverfunc` is a function that delivers messages to subscribed clients.

> _Note! `packet` belongs `aedes-packet` type. Some properties belongs to aedes internal, any changes on them will break aedes internal flow._

In general you would find most properities in `packet` is same as what the incoming [`PUBLISH`][PUBLISH] is. For sure `cmd` property in `packet` structure in `deliverfunc` must be `publish`.

> _Note! it requires `deliverfunc` to call `cb` before the function returns, otherwise some subscribed clients with  same `topic` will not receive messages._

`callback` is invoked when server successfully registers the subscription.

## aedes.unsubscribe (topic, deliverfunc, callback)

Reverse of [aedes.subscribe](#aedessubscribe-topic-deliverfunc-callback).

> _Note! the `deliverfunc` should be same as when `aedes.subscribe` does, otherwise the unsubscription will fail._

## aedes.publish (packet, callback)

- `packet` `<object>` [`PUBLISH`][PUBLISH]
- `callback` `<Function>` `(error) => void`
  - error `<Error>` | `null`

Directly deliver `packet` on behalf of server to subscribed clients. Bypass [`authorizePublish`](#handler-authorizepublish-client-packet-callback).

`callback` will be invoked with `error` arugments after finish.

## aedes.close ([callback])

- callback: `<Function>`

Close aedes server and disconnects all clients.

`callback` will be invoked when server is closed.

## Handler: preConnect (client, packet, callback)

- client: [`<Client>`](./Client.md)
- packet: `<object>` [`CONNECT`][CONNECT]
- callback: `<Function>` `(error, successful) => void`
  - error `<Error>` | `null`
  - successful `<boolean>`

Invoked when server receives a valid [`CONNECT`][CONNECT] packet. The packet can be modified.

`client` object is in default state. If invoked `callback` with no errors and `successful` be `true`, server will continue to establish a session.

Any `error` will be raised in `connectionError` event. With `callback(null, false)` the connection is closed without a CONNACK and without any event, so pass an `error` if you need to see the rejection.

Nothing is sent to the client until its CONNACK, which waits for this handler: do not wait for a [`client.publish`](./Client.md#clientpublish-packet-callback) or [`client.subscribe`](./Client.md#clientsubscribe-subscriptions-callback) callback before invoking `callback`.

> __MQTT 5.0 server redirect:__ to redirect a v5 client to another server, reject the connection with an `error` carrying a `serverReference` (and optionally a `reasonCode`). The rejection CONNACK then carries reason code `0x9C` (Use another server; or `0x9D` Server moved when `error.reasonCode` is set to it) and the `serverReference` property. The same works from [`authenticate`](#handler-authenticate-client-username-password-callback), and mid-session via [`client.disconnect`](./Client.md#clientdisconnect-opts-callback) (DISCONNECT Server Reference is spec §3.14.2.2.5). Per §4.11 the `serverReference` may be a __space-separated list__ of `host[:port]` references (IPv6 literals bracketed, e.g. `[fe80::1]:1883`) — aedes passes the string through verbatim, so load-balancing across several targets already works. Because a Server Reference is only meaningful with a redirect reason code, the broker clamps the CONNACK code to `0x9C` (or `0x9D` when you set `error.reasonCode` to it) — any other `error.reasonCode` is ignored on the redirect path.
>
> ```js
> aedes.preConnect = function (client, packet, callback) {
>   const err = new Error('use another server')
>   err.serverReference = 'a.example:1883 b.example:1883' // one or more, space-separated
>   callback(err, false)
> }
> ```

Some Use Cases:

1. Rate Limit / Throttle by `client.conn.remoteAddress`
2. Check `aedes.connectedClient` to limit maximum connections
3. IP blacklisting

```js
aedes.preConnect = function(client, packet, callback) {
  callback(null, client.conn.remoteAddress === '::1') {
}
```

```js
aedes.preConnect = function(client, packet, callback) {
  callback(new Error('connection error'), client.conn.remoteAddress !== '::1') {
}
```

## Handler: authenticate (client, username, password, callback)

- client: [`<Client>`](./Client.md)
- username: `<string>`
- password: `<Buffer>`
- callback: `<Function>` `(error, successful) => void`
  - error `<Error>` | `null`
  - successful `<boolean>`

Invoked after `preConnect`.

Server parses the [`CONNECT`][CONNECT] packet, initializes `client` object which set `client.id` to match the one in [`CONNECT`][CONNECT] packet and extract `username` and `password` as parameters for user-defined authentication flow.

If invoked `callback` with no errors and `successful` be `true`, server authenticates `client` and continues to setup the client session.

If authenticated, server acknowledges a [`CONNACK`][CONNACK] with `returnCode=0`, otherwise `returnCode=5`. Users could define the value between `2` and `5` by defining a `returnCode` property in `error` object.

Nothing is sent to the client until its CONNACK, which waits for this handler: do not wait for a [`client.publish`](./Client.md#clientpublish-packet-callback) or [`client.subscribe`](./Client.md#clientsubscribe-subscriptions-callback) callback before invoking `callback`.

```js
aedes.authenticate = function (client, username, password, callback) {
  callback(null, username === 'matteo')
}
```

```js
aedes.authenticate = function (client, username, password, callback) {
  var error = new Error('Auth error')
  error.returnCode = 4
  callback(error, null)
}
```

Please refer to [Connect Return Code](http://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html#_Table_3.1_-) to see their meanings.

## Handler: authorizePublish (client, packet, callback)

- client: [`<Client>`](./Client.md) | `null`
- packet: `<object>` [`PUBLISH`][PUBLISH]
- callback: `<Function>` `(error) => void`
  - error `<Error>` | `null`

Invoked when

1. publish LWT to all online clients
2. incoming client publish

`client` is `null` when aedes publishes obsolete LWT without connected clients. For an obsolete LWT any `error` passed to `callback` (or thrown synchronously) counts as a denial: the LWT is discarded silently, without being published, retried or reported.

If invoked `callback` with no errors, server authorizes the packet otherwise emits `clientError` with `error`. If an `error` occurs the client connection will be closed, but no error is returned to the client (MQTT-3.3.5-2)

> __MQTT 5.0:__ the connection is __not__ closed on an authorization failure. A QoS 1/2 publish is answered with a `0x87` (Not authorized) PUBACK/PUBREC and a QoS 0 publish is dropped silently — either way the connection stays up. The `error.message` is sent back to the client as the ACK's __Reason String__ (unless the client connected with `Request Problem Information = false`, when it is suppressed, per [MQTT-3.1.2-29]). Because it is client-visible, keep the message generic — do not put internal detail (paths, user ids, backend errors) in it.

```js
aedes.authorizePublish = function (client, packet, callback) {
  if (packet.topic === 'aaaa') {
    return callback(new Error('wrong topic'))
  }
  if (packet.topic === 'bbb') {
    packet.payload = Buffer.from('overwrite packet payload')
  }
  callback(null)
}
```

By default `authorizePublish` throws error in case a client publish to topics with `$SYS/` prefix to prevent possible DoS (see [#597](https://github.com/moscajs/aedes/issues/597)). If you write your own implementation of `authorizePublish` we suggest you to add a check for this. Default implementation:

```js
function defaultAuthorizePublish (client, packet, callback) {
  if (packet.topic.startsWith($SYS_PREFIX)) {
    return callback(new Error($SYS_PREFIX + ' topic is reserved'))
  }
  callback(null)
}
```

## Handler: authorizeSubscribe (client, subscription, callback)

- client: [`<Client>`](./Client.md)
- subscription: `<object>`
- callback: `<Function>` `(error) => void`
  - error `<Error>` | `null`
  - subscription: `<object>` | `null`

Invoked when

1. restore subscriptions in non-clean session.
2. incoming client [`SUBSCRIBE`][SUBSCRIBE]

When a filter repeats in one `SUBSCRIBE`, only its last occurrence reaches `authorizeSubscribe`. The decision applies to every occurrence, with each grant capped at the QoS requested for that occurrence.

A client's `SUBSCRIBE` and `UNSUBSCRIBE` packets, and server-side [`client.subscribe()`](./Client.md#clientsubscribe-subscriptions-callback) and [`client.unsubscribe()`](./Client.md#clientunsubscribe-unsubscriptions-callback) calls for it, are handled one at a time, in arrival order, as in Mosquitto, EMQX and VerneMQ. A slow `authorizeSubscribe` or persistence write therefore also delays packets from that client's later reads, including `PUBLISH`; other clients are not affected. Do not wait for a `client.subscribe()` or `client.unsubscribe()` callback of the same client from here: that call runs after the current one, so waiting for it never ends. Calling it without waiting is fine.

`subscription` is a dictionary object like `{ topic: hello, qos: 0 }`.

If invoked `callback` with no errors, server authorizes the packet otherwise emits `clientError` with `error`.

In general user should not touch the `subscription` and pass to callback, but server gives an option to change the subscription on-the-fly, by editing `subscription` or passing a new object. Retained messages are looked up with the changed filter. The changed filter is validated like the requested one: if it is malformed or exceeds `maxTopicLevels`, a SUBSCRIBE closes the client, and a session restore refuses its CONNECT.

```js
aedes.authorizeSubscribe = function (client, sub, callback) {
  if (sub.topic === 'aaaa') {
    return callback(new Error('wrong topic'))
  }
  if (sub.topic === 'bbb') {
    // overwrites subscription
    sub.topic = 'foo'
    sub.qos = 1
  }
  callback(null, sub)
}
```

On session restore the handler receives filters it may already have rewritten, so a rewrite must leave its own output unchanged:

```js
aedes.authorizeSubscribe = function (client, sub, callback) {
  const prefix = 'tenant/'
  const topic = sub.topic.startsWith(prefix) ? sub.topic : prefix + sub.topic
  callback(null, { ...sub, topic })
}
```

Otherwise the restored subscription is rewritten twice, and a stored filter that should no longer be allowed is not replaced. To check this, the handler is called once more with the granted filter before a stored one is replaced.

To negate a subscription, set the subscription to `null`. Aedes ignores the negated subscription and the `qos` in `SubAck` is set to `128` (MQTT 3.1.1) based on [MQTT 3.11 spec](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/mqtt-v3.1.1.html#_Toc385349323). For an __MQTT 5.0__ client the SUBACK reason code is the more specific `0x87` (Not authorized) instead of the coarse `0x80`, and the SUBACK carries a broker-generated Reason String (e.g. `not authorized to subscribe`), gated by Request Problem Information:

```js
aedes.authorizeSubscribe = function (client, sub, callback) {
  // prohibited to subscribe 'aaaa' and suppress error
  callback(null, sub.topic === 'aaaa' ? null : sub)
}
```

## Handler: authorizeForward (client, packet)

- client: [`<Client>`](./Client.md)
- packet: `<aedes-packet>` & [`PUBLISH`][PUBLISH]
- Returns: `<aedes-packet>` | `null`

Invoked when

1. aedes sends retained messages when client reconnects
2. aedes pre-delivers subscribed message to clients

Return `null` will not forward `packet` to clients.

In general user should not touch the `packet` and return it what it is, but server gives an option to change the `packet` on-the-fly and forward it to clients.

> _Note! `packet` belongs `aedes-packet` type. Some properties belongs to aedes internal, any changes on them will break aedes internal flow._

```js
aedes.authorizeForward = function (client, packet) {
  if (packet.topic === 'aaaa' && client.id === "I should not see this") {
    return
  }
  if (packet.topic === 'bbb') {
    packet.payload = new Buffer('overwrite packet payload')
  }
  return packet
}
```

## Handler: published (packet, client, callback)

- packet: `<aedes-packet>` & [`PUBLISH`][PUBLISH]
- client: [`<Client>`](./Client.md)
- callback: `<Function>`

same as [`Event: publish`](#event-publish), but provides a backpressure functionality. TLDR; If you are doing operations on packets that MUST require finishing operations on a packet before handling the next one use this otherwise, expecially for long running operations, you should use [`Event: publish`](#event-publish) instead.

[CONNECT]: https://github.com/mqttjs/mqtt-packet#connect
[CONNACK]: https://github.com/mqttjs/mqtt-packet#connack
[SUBSCRIBE]: https://github.com/mqttjs/mqtt-packet#subscribe
[PINGREQ]: https://github.com/mqttjs/mqtt-packet#pingreq
[PUBLISH]: https://github.com/mqttjs/mqtt-packet#publish
[PUBREL]: https://github.com/mqttjs/mqtt-packet#pubrel
[MIGRATION]: MIGRATION.md
