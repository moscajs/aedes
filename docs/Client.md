<!-- markdownlint-disable MD013 MD024 -->
# Client

- [Client](#client)
  - [new Client(aedes, stream, request)](#new-clientaedes-stream-request)
  - [client.conn](#clientconn)
  - [client.req](#clientreq)
  - [client.connecting](#clientconnecting)
  - [client.connected](#clientconnected)
  - [client.closed](#clientclosed)
  - [client.id](#clientid)
  - [client.clean](#clientclean)
  - [client.version](#clientversion)
  - [client.disconnectReasonCode](#clientdisconnectreasoncode)
  - [client.sessionExpiryInterval](#clientsessionexpiryinterval)
  - [client.maximumPacketSize](#clientmaximumpacketsize)
  - [client.receiveMaximum](#clientreceivemaximum)
  - [Event: connected](#event-connected)
  - [Event: error](#event-error)
  - [client.publish (packet, [callback])](#clientpublish-packet-callback)
  - [client.subscribe (subscriptions, [callback])](#clientsubscribe-subscriptions-callback)
  - [client.unsubscribe (unsubscriptions, [callback])](#clientunsubscribe-unsubscriptions-callback)
  - [client.close ([callback])](#clientclose-callback)
  - [client.disconnect ([opts], [callback])](#clientdisconnect-opts-callback)
  - [client.emptyOutgoingQueue ([callback])](#clientemptyoutgoingqueue-callback)

## new Client(aedes, stream, request)

- aedes [`<Aedes>`](./Aedes.md)
- stream: `<net.Socket>` | `<stream.Duplex>`
- request: `<http.IncomingMessage>`
- Returns: `<Client>`

## client.conn

- `<net.Socket>` | `<stream.Duplex>`

Client connection stream object.

In the case of `net.createServer`, `conn` passed to the `connectionlistener` function by node's [net.createServer](https://nodejs.org/api/net.html#net_net_createserver_options_connectionlistener) API.

In the case of [`ws`][ws], it's the `stream.Duplex` argument passed to the `handle` function.

## client.req

- `<http.IncomingMessage>`

only for [`ws`][ws]. It is a HTTP Websocket upgrade request object passed to the `handle` function. It gives an option for accessing headers or cookies.

## client.connecting

- `<boolean>` __Default__: `false`

a read-only flag, it is true when Client is in CONNECT phase. Aedes emits `connackSent` event will not reset `connecting` to `false` until it received all its offline messagess to the Client.

## client.connected

- `<boolean>` __Default__: `false`

a read-only flag, it is `true` when `connected` event is emitted, and `false` when client is closed.

## client.closed

- `<boolean>` __Default__: `false`

a read-only flag indicates if client is closed or not.

## client.id

- `<string>` __Default__: `aedes_${randomUUID()}`

Client unique identifier, specified by CONNECT packet.

It is available only after `CONNACK (rc=0)`, otherwise it is `null` in cases:

- in [`aedes.preConnect`](./Aedes.md#handler-preconnect-client-packet-callback) stage
- after `CONNACK (rc!=0)` response
- `connectionError` raised by aedes

## client.clean

- `<boolean>` __Default__: `true`

Whether this session is ephemeral — it does _not_ outlive the network connection (no subscriptions or queued messages are persisted past disconnect).

For MQTT 3.1/3.1.1 this equals the `CONNECT` Clean Session flag. For MQTT 5.0 it tracks the _persistence_ axis derived from the Session Expiry Interval (`clean === (sessionExpiryInterval === 0)`), which v5 decouples from Clean Start:

- __Clean Start__ (`CONNECT` clean flag) decides whether a prior session is _resumed_ at connect.
- __Session Expiry Interval__ decides whether _this_ session is _retained_ after disconnect — i.e. `client.clean`.

So a v5 client that connects with Clean Start = `true` _and_ a non-zero Session Expiry Interval has `client.clean === false` (fresh session, but persisted past disconnect). To detect Clean Start specifically on v5, read the `CONNECT` packet's clean flag rather than `client.clean`.

## client.version

- `<number>` __Default__: `null`

Client version, set by protocol version in `CONNECT` packet when `CONNACK (rc=0)` returns.

## client.disconnectReasonCode

- `<number> | null` __Default__: `null`

MQTT 5.0 only. When the broker initiates the disconnect, the reason code sent to the client (e.g. `0x8E` session taken over, `0x8B` server shutting down, `0x95` packet too large). Remains `null` for a normal client-initiated disconnect. Readable on the [`clientDisconnect`](./Aedes.md#event-clientdisconnect) event to distinguish a server kick from a normal drop.

## client.sessionExpiryInterval

- `<number>` __Default__: `0`

MQTT 5.0 only. The negotiated Session Expiry Interval in seconds: taken from the `CONNECT` property (clamped to the broker's `sessionExpiryIntervalLimit`), and updated by a `DISCONNECT` that carries the property. `0` ends the session with the network connection; `0xFFFFFFFF` means it never expires.

## client.maximumPacketSize

- `<number> | undefined` __Default__: `undefined`

MQTT 5.0 only. The Maximum Packet Size (bytes) the client advertised it will accept, or `undefined` if none. Advisory on the broker side (stored, not enforced on outbound delivery).

## client.receiveMaximum

- `<number>` __Default__: `65535`

MQTT 5.0 only. The Receive Maximum the client advertised (its inbound in-flight QoS 1/2 limit). Advisory on the broker side.

## Event: connected

Same as aedes [`clientReady`](./Aedes.md#event-clientready) but in client-wise.

## Event: error

- `error` `<Error>`

Emitted when an error occurs.

## client.publish (packet, [callback])

- `packet` `<object>` [`PUBLISH`][PUBLISH]
- `callback` `<Function>` `(error) => void`
  - error `<Error>` | `null`

Publish the given `packet` to this client. QoS 1 and 2 are fully supported, while the retained flag is not.

`callback`  will be invoked when the message has been sent, but not acked.

Nothing is sent to a client before its CONNACK. A message published to it earlier, for example from `preConnect`, `authenticate` or the broker's [`client`](./Aedes.md#event-client) event, waits:

- It is held and sent right after the CONNACK, and `callback` runs then. If the CONNECT is rejected, it is not sent: the broker emits `connectionError` (from `preConnect`, before the client has an id) or `clientError` with a `connection closed` error, and `callback` still runs, without an error.
- Exception: a QoS 1 or 2 message published from `authenticate` to a client with `clean: false` that did not set the MQTT 5.0 Clean Start flag. It is stored, `callback` runs at once, and it is sent with the client's offline messages. If the CONNECT is rejected, it stays for that client id's next session and no error is emitted.
- Do not publish a QoS 1 or 2 message to a client with `clean: false`, Clean Start or not, from the `client` or [`connackSent`](./Aedes.md#event-connacksent) event: it can arrive twice, or close the connection with a `no such packet` error. Use [`clientReady`](./Aedes.md#event-clientready) instead.

Do not wait for `callback` before calling the hook's own callback: the CONNACK waits for the hook, so the wait never ends.

## client.subscribe (subscriptions, [callback])

- `subscriptions` `<object>`
- `callback` `<Function>` `(error) => void`
  - error `<Error>` | `null`

Subscribe client to the list of topics.

`subscriptions` can be:

1. a single object in the format `{ topic: topic, qos: qos }`
2. an array of the above
3. a full [`SUBSCRIBE`][SUBSCRIBE], specifying a `messageId` will send suback to the client.

`callback`  will be invoked when the subscription is completed.

It runs after the client's earlier `SUBSCRIBE` and `UNSUBSCRIBE` packets and server-side calls have taken effect, in order, and `callback` runs after the broker's `subscribe` or `unsubscribe` event. If the client has disconnected, or disconnects before the call starts, `callback` gets a `connection closed` error; a call already running when the client disconnects may not call back. Without `callback`, an error is emitted as `clientError`. Do not wait for this callback from inside `authorizeSubscribe` or a persistence call for the same client: the call runs after the current one, so the wait never ends. Calling it without waiting is fine.

These subscriptions count against the broker's [`maxSubscriptions`](./Aedes.md#new-aedesoptions) cap like the client's own: filters past it are refused with `qos` `128` in the `subscribe` event, while `callback` is called with no error.

## client.unsubscribe (unsubscriptions, [callback])

- `unsubscriptions` `<string>` | `<string[]>` | `<object>`
- `callback` `<Function>` `(error) => void`
  - error `<Error>` | `null`

Unsubscribe client to the list of topics.

`unsubscriptions` can be:

1. a single topic string
2. an array of topic strings
3. a full [`UNSUBSCRIBE`][UNSUBSCRIBE]

`callback`  will be invoked when the unsubscriptions are completed.

It is queued and reported like [client.subscribe](#clientsubscribe-subscriptions-callback).

Topics the client is not subscribed to are skipped and do not appear in the broker's [`unsubscribe`](./Aedes.md#event-unsubscribe) event.

Without a `messageId`, only the live subscription is removed: on a `clean: false` session the stored filter stays, frees no persistence space, and comes back when the session is restored (session restore is not capped by `maxSubscriptions`). To remove it from the store too, also call `await broker.persistence.removeSubscriptions(client, topics)`. A later `UNSUBSCRIBE` from the client does not remove it either, since the client no longer holds it. Do not pass a `messageId` for this: it makes the broker send the client an `UNSUBACK` for an `UNSUBSCRIBE` it never sent, whose id may collide with one of its own.

## client.close ([callback])

Disconnect client

`callback` will be invoked when client is closed.

## client.disconnect ([opts], [callback])

- opts: `<object>`
  - reasonCode: `<number>` MQTT 5.0 disconnect reason code (e.g. `0x8B` server shutting down, `0x9C` use another server, `0x9D` server moved). Default `0`.
  - properties: `<object>` MQTT 5.0 `DISCONNECT` properties (e.g. `reasonString`, `serverReference`, `userProperties`).
- callback: `<Function>` invoked once the client is closed.

MQTT 5.0 only: gracefully disconnect a client by sending a `DISCONNECT` packet with the given reason code and properties before closing the connection. For v3/v4 clients (which have no server-side `DISCONNECT`) this just closes the connection. Use `properties.serverReference` with reason code `0x9C`/`0x9D` to redirect a client to another server mid-session.

## client.emptyOutgoingQueue ([callback])

Clear all outgoing messages (QoS > 1) related to this client from persistence

`callback` will be invoked when the operation ends.

[PUBLISH]: https://github.com/mqttjs/mqtt-packet#publish
[SUBSCRIBE]: https://github.com/mqttjs/mqtt-packet#subscribe
[UNSUBSCRIBE]: https://github.com/mqttjs/mqtt-packet#unsubscribe

[ws]: https://www.npmjs.com/package/ws
