import { test } from 'node:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer, createConnection } from 'node:net'
import mqtt from 'mqtt'
import { generate, parser as createParser } from 'mqtt-packet'
import { Aedes } from '../aedes.js'
import { dropAndHoldClose, withTimeout } from './helper.js'

// Spin up a real TCP server backed by aedes and return a helper to connect
// MQTT 5.0 clients to it. Exercises the full wire protocol (properties,
// reason codes) rather than the in-memory mqtt-packet harness.
async function createServerAndConnect (t, { brokerOptions } = {}) {
  const broker = await Aedes.createBroker(brokerOptions)
  const server = createServer(broker.handle)
  await new Promise(resolve => server.listen(0, resolve))
  const port = server.address().port
  const clients = []

  // Deterministic, fully-awaited teardown: end the clients, then close the
  // broker (which destroys their connections) and finally the server. Awaiting
  // each step releases all sockets/handles before the next test runs, which
  // avoids the connection-churn flakiness that intermittently stalled a
  // client connect when cleanup was fire-and-forget.
  t.after(async () => {
    for (const client of clients) {
      client.end(true)
    }
    await new Promise(resolve => broker.close(resolve))
    await new Promise(resolve => server.close(resolve))
  })

  const connect = (opts = {}) => {
    const client = mqtt.connect({
      port,
      host: 'localhost',
      protocolVersion: 5,
      // Short connect timeout so a rare stalled initial connect retries
      // quickly instead of waiting out mqtt.js's 30s default.
      connectTimeout: 4000,
      ...opts
    })
    clients.push(client)
    return client
  }
  return { broker, server, port, connect }
}

// Raw client over a real socket: lets a test withhold PUBREL, burst packets in one
// write and read every packet the broker sends, in order
function rawClient (t, port, protocolVersion = 5) {
  const raw = createConnection(port, 'localhost')
  t.after(() => raw.destroy())
  raw.on('error', () => {})
  const closed = once(raw, 'close')
  const parser = createParser({ protocolVersion })
  const seen = []
  const queue = []
  let waiting = null
  parser.on('packet', (p) => {
    seen.push(p)
    if (waiting) { waiting(p); waiting = null } else { queue.push(p) }
  })
  raw.on('data', d => parser.parse(d))
  const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => { waiting = resolve })
  const encode = packet => generate(packet, { protocolVersion })
  const send = packet => raw.write(encode(packet))
  return { raw, next, send, encode, seen, closed }
}

// resolves once check() stops throwing/rejecting, or rejects after ~1s
async function eventually (check) {
  for (let i = 0; ; i++) {
    try {
      return await check()
    } catch (err) {
      if (i >= 100) throw err
      await delay(10)
    }
  }
}

test('MQTT 5.0 client connects and receives a v5 CONNACK', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)
  const client = connect()
  const [connack] = await once(client, 'connect')
  t.assert.equal(connack.cmd, 'connack')
  // v5 CONNACK carries a reasonCode (0 = success), not a v3/v4 returnCode
  t.assert.equal(connack.reasonCode, 0)
})

test('MQTT 5.0 publish/subscribe round-trip', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)

  const sub = connect({ clientId: 'sub-v5' })
  await once(sub, 'connect')
  await sub.subscribeAsync('hello')

  const pub = connect({ clientId: 'pub-v5' })
  await once(pub, 'connect')

  const message = once(sub, 'message')
  await pub.publishAsync('hello', 'world')

  const [topic, payload] = await message
  t.assert.equal(topic, 'hello')
  t.assert.equal(payload.toString(), 'world')
})

test('MQTT 5.0 properties are forwarded to subscribers', async (t) => {
  t.plan(4)
  const { connect } = await createServerAndConnect(t)

  const sub = connect({ clientId: 'sub-props' })
  await once(sub, 'connect')
  await sub.subscribeAsync('props/topic')

  const pub = connect({ clientId: 'pub-props' })
  await once(pub, 'connect')

  const message = once(sub, 'message')
  await pub.publishAsync('props/topic', 'payload', {
    properties: {
      contentType: 'application/json',
      responseTopic: 'reply/here',
      correlationData: Buffer.from('corr-1'),
      userProperties: { foo: 'bar' }
    }
  })

  const [, , packet] = await message
  const props = packet.properties || {}
  t.assert.equal(props.contentType, 'application/json', 'contentType forwarded')
  t.assert.equal(props.responseTopic, 'reply/here', 'responseTopic forwarded')
  t.assert.deepEqual(props.userProperties, { foo: 'bar' }, 'userProperties forwarded')
  t.assert.deepEqual(props.correlationData, Buffer.from('corr-1'), 'correlationData forwarded')
})

test('MQTT 5.0 CONNACK advertises topicAliasMaximum when enabled', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { topicAliasMaximum: 10 }
  })
  const client = connect()
  const [connack] = await once(client, 'connect')
  t.assert.equal(connack.properties?.topicAliasMaximum, 10)
})

test('MQTT 5.0 inbound topic alias is resolved and delivered with the real topic', async (t) => {
  t.plan(4)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { topicAliasMaximum: 10 }
  })

  const sub = connect({ clientId: 'alias-sub' })
  await once(sub, 'connect')
  await sub.subscribeAsync('alias/topic')

  // autoAssignTopicAlias makes mqtt.js register an alias on the first publish
  // and send subsequent publishes to the same topic with an empty topic + alias.
  const pub = connect({ clientId: 'alias-pub', autoAssignTopicAlias: true })
  await once(pub, 'connect')

  const first = once(sub, 'message')
  await pub.publishAsync('alias/topic', 'one')
  const [topic1, payload1] = await first
  t.assert.equal(topic1, 'alias/topic', 'first publish delivered with topic')
  t.assert.equal(payload1.toString(), 'one')

  const second = once(sub, 'message')
  await pub.publishAsync('alias/topic', 'two')
  const [topic2, payload2] = await second
  t.assert.equal(topic2, 'alias/topic', 'aliased publish delivered with resolved topic')
  t.assert.equal(payload2.toString(), 'two')
})

test('MQTT 5.0 subscription identifier is echoed on matching publishes', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  const sub = connect({ clientId: 'subid-sub' })
  await once(sub, 'connect')
  await sub.subscribeAsync('subid/topic', { properties: { subscriptionIdentifier: 42 } })

  const pub = connect({ clientId: 'subid-pub' })
  await once(pub, 'connect')

  const message = once(sub, 'message')
  await pub.publishAsync('subid/topic', 'hello')

  const [, , packet] = await message
  t.assert.equal(packet.properties?.subscriptionIdentifier, 42)
})

test('MQTT 5.0 subscription identifier survives a non-clean reconnect', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  // First session: subscribe with a subscription identifier. A non-zero
  // sessionExpiryInterval is required for the session to persist past
  // disconnect under MQTT 5.0 semantics.
  const first = connect({
    clientId: 'subid-persist',
    clean: false,
    properties: { sessionExpiryInterval: 60 }
  })
  await once(first, 'connect')
  await first.subscribeAsync('subid/persist', {
    qos: 1,
    properties: { subscriptionIdentifier: 7 }
  })
  first.end(true)
  await once(first, 'close')

  // Reconnect without re-subscribing; the subscription (and its identifier)
  // must be restored from persistence.
  const second = connect({
    clientId: 'subid-persist',
    clean: false,
    properties: { sessionExpiryInterval: 60 }
  })
  await once(second, 'connect')

  const pub = connect({ clientId: 'subid-persist-pub' })
  await once(pub, 'connect')

  const message = once(second, 'message')
  await pub.publishAsync('subid/persist', 'after-reconnect', { qos: 1 })

  const [, , packet] = await message
  t.assert.equal(packet.properties?.subscriptionIdentifier, 7)
})

test('MQTT 5.0 session is resumed within the expiry window', async (t) => {
  t.plan(3)
  const { connect } = await createServerAndConnect(t)

  const first = connect({
    clientId: 'expiry-resume',
    clean: false,
    properties: { sessionExpiryInterval: 60 }
  })
  const [connack1] = await once(first, 'connect')
  t.assert.equal(connack1.sessionPresent, false, 'no session on first connect')
  await first.subscribeAsync('expiry/resume', { qos: 1 })
  first.end(true)
  await once(first, 'close')

  // Reconnect well within the 60s window: the session must be resumed.
  const second = connect({
    clientId: 'expiry-resume',
    clean: false,
    properties: { sessionExpiryInterval: 60 }
  })
  const [connack2] = await once(second, 'connect')
  t.assert.equal(connack2.sessionPresent, true, 'session resumed on reconnect')

  // The subscription survived, so a publish is delivered without re-subscribing.
  const pub = connect({ clientId: 'expiry-resume-pub' })
  await once(pub, 'connect')
  const message = once(second, 'message')
  await pub.publishAsync('expiry/resume', 'still-subscribed', { qos: 1 })
  const [, payload] = await message
  t.assert.equal(payload.toString(), 'still-subscribed')
})

test('MQTT 5.0 session is wiped after the expiry interval elapses', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)

  const first = connect({
    clientId: 'expiry-gone',
    clean: false,
    properties: { sessionExpiryInterval: 1 } // 1 second
  })
  const [connack1] = await once(first, 'connect')
  t.assert.equal(connack1.sessionPresent, false)
  await first.subscribeAsync('expiry/gone', { qos: 1 })
  first.end(true)
  await once(first, 'close')

  // Wait past the 1s expiry so the broker wipes the session.
  await delay(1300)

  const second = connect({ clientId: 'expiry-gone', clean: false })
  const [connack2] = await once(second, 'connect')
  t.assert.equal(connack2.sessionPresent, false, 'expired session is gone')
})

test('MQTT 5.0 session takeover sends DISCONNECT 0x8E to the old connection', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  // reconnectPeriod 0 so the displaced client does not loop reconnecting.
  const first = connect({ clientId: 'takeover', reconnectPeriod: 0 })
  await once(first, 'connect')

  const disconnected = once(first, 'disconnect')

  const second = connect({ clientId: 'takeover', reconnectPeriod: 0 })
  await once(second, 'connect')

  const [packet] = await disconnected
  t.assert.equal(packet.reasonCode, 0x8E, 'old connection told session taken over')
})

test('MQTT 5.0 a stale close does not evict or wipe the session of a newer same-id client', async (t) => {
  const { broker, connect } = await createServerAndConnect(t)

  const a = connect({ clientId: 'dup', clean: true, reconnectPeriod: 0, properties: { sessionExpiryInterval: 0 } })
  await once(a, 'connect')
  await a.subscribeAsync('a/topic')
  const aClient = broker.clients.dup

  const release = await dropAndHoldClose(broker, aClient)

  const b = connect({ clientId: 'dup', clean: false, reconnectPeriod: 0, properties: { sessionExpiryInterval: 300 } })
  await once(b, 'connect')
  await b.subscribeAsync('b/topic', { qos: 1 })
  const bClient = broker.clients.dup
  t.assert.notEqual(bClient, aClient)

  const aDisconnected = once(broker, 'clientDisconnect')
  release()
  const [gone] = await aDisconnected
  t.assert.equal(gone, aClient)
  t.assert.equal(broker.clients.dup, bClient, 'B still registered')
  t.assert.equal(broker.connectedClients, 1)
  const subs = await broker.persistence.subscriptionsByClient({ id: 'dup' })
  t.assert.deepEqual(subs?.map(s => s.topic), ['b/topic'], "B's persisted session survives")
})

test('MQTT 5.0 a stale close does not arm a session expiry under a newer same-id client', async (t) => {
  const { broker, connect } = await createServerAndConnect(t)

  const a = connect({ clientId: 'dup', reconnectPeriod: 0, properties: { sessionExpiryInterval: 300 } })
  await once(a, 'connect')
  await a.subscribeAsync('a/topic')
  const release = await dropAndHoldClose(broker, broker.clients.dup)

  const b = connect({ clientId: 'dup', clean: false, reconnectPeriod: 0, properties: { sessionExpiryInterval: 300 } })
  await once(b, 'connect')

  const aDisconnected = once(broker, 'clientDisconnect')
  release()
  await aDisconnected
  t.assert.equal(broker.expiringSessions.has('dup'), false, 'no expiry timer while B is online')
})

test('MQTT 5.0 a stale close does not arm its delayed will under a newer same-id client', async (t) => {
  const { broker, connect } = await createServerAndConnect(t)

  const a = connect({
    clientId: 'dup',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 300 },
    will: { topic: 'will/a', payload: 'a', qos: 0, retain: false, properties: { willDelayInterval: 60 } }
  })
  await once(a, 'connect')
  await a.subscribeAsync('a/topic')
  const aClient = broker.clients.dup
  const release = await dropAndHoldClose(broker, aClient)

  const b = connect({ clientId: 'dup', clean: false, reconnectPeriod: 0, properties: { sessionExpiryInterval: 300 } })
  await once(b, 'connect')

  const aDisconnected = once(broker, 'clientDisconnect')
  release()
  await aDisconnected
  t.assert.equal(broker.delayedWills.has('dup'), false, 'no delayed will while B is online [MQTT-3.1.3-9]')
})

test('MQTT 5.0 a stale close does not cancel the delayed will of a newer client that already left', async (t) => {
  const { broker, connect } = await createServerAndConnect(t)
  const will = (topic, willDelayInterval) => ({ topic, payload: topic, qos: 0, retain: false, properties: { willDelayInterval } })

  const a = connect({ clientId: 'dup', reconnectPeriod: 0, properties: { sessionExpiryInterval: 300 }, will: will('will/a', 60) })
  await once(a, 'connect')
  await a.subscribeAsync('a/topic')
  const aClient = broker.clients.dup
  const release = await dropAndHoldClose(broker, aClient)

  const b = connect({ clientId: 'dup', reconnectPeriod: 0, properties: { sessionExpiryInterval: 300 }, will: will('will/b', 1) })
  await once(b, 'connect')
  const bClient = broker.clients.dup
  const bDisconnected = once(broker, 'clientDisconnect')
  bClient.conn.destroy()
  await bDisconnected

  const willB = new Promise(resolve => broker.on('publish', (packet) => {
    if (packet.topic === 'will/b') resolve(true)
  }))
  release()
  const fired = await Promise.race([willB, delay(3000, false)])
  t.assert.equal(fired, true, "B's delayed will still fires after A's stale close")
})

test('MQTT 5.0 will delay interval defers the will, then publishes it', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)

  const watcher = connect({ clientId: 'willdelay-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('willdelay/topic')

  const willClient = connect({
    clientId: 'willdelay-client',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: {
      topic: 'willdelay/topic',
      payload: 'delayed-bye',
      qos: 0,
      properties: { willDelayInterval: 1 } // 1 second
    }
  })
  await once(willClient, 'connect')

  // Abruptly drop the connection (no DISCONNECT packet).
  willClient.stream.destroy()

  // Not published immediately.
  const early = await Promise.race([
    once(watcher, 'message').then(() => 'message'),
    delay(300).then(() => 'timeout')
  ])
  t.assert.equal(early, 'timeout', 'will not published before the delay')

  // Published after the delay elapses. Bound the wait so a regression that
  // never fires the will fails the test instead of hanging the whole suite.
  const delivered = await Promise.race([
    once(watcher, 'message').then(([, payload]) => payload.toString()),
    delay(2000).then(() => null)
  ])
  t.assert.equal(delivered, 'delayed-bye', 'will published after delay')
})

test('MQTT 5.0 a published will does not carry its will delay interval', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t)

  const watcher = connect({ clientId: 'willprops-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('willprops/topic')

  const willClient = connect({
    clientId: 'willprops-client',
    reconnectPeriod: 0,
    will: {
      topic: 'willprops/topic',
      payload: 'bye',
      qos: 0,
      retain: true,
      // no session expiry, so the will is published at once
      properties: { willDelayInterval: 60, contentType: 'text/plain' }
    }
  })
  await once(willClient, 'connect')
  const received = once(watcher, 'message', { signal: AbortSignal.timeout(2000) })
  willClient.stream.destroy()

  const [, , packet] = await received
  t.assert.deepEqual({ ...packet.properties }, { contentType: 'text/plain' }, 'delivered without it')
  const [retained] = await Array.fromAsync(broker.persistence.createRetainedStream('willprops/topic'))
  t.assert.deepEqual({ ...retained.properties }, { contentType: 'text/plain' }, 'retained without it')
})

const delayedWill = (topic, payload) => ({
  topic,
  payload,
  qos: 0,
  properties: { willDelayInterval: 60 }
})

// collects the payloads `client` receives
function received (client) {
  const payloads = []
  client.on('message', (topic, payload) => payloads.push(payload.toString()))
  return payloads
}

// wait out a duplicate (or, when none is expected, a late) will publish
const QUIET_MS = 300

test('MQTT 5.0 will delay is cancelled when the client reconnects', async (t) => {
  t.plan(3)
  const { broker, connect } = await createServerAndConnect(t)
  const watcher = connect({ clientId: 'willcancel-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('willcancel/topic')
  const payloads = received(watcher)

  const willClient = connect({
    clientId: 'willcancel-client',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: {
      topic: 'willcancel/topic',
      payload: 'should-not-arrive',
      qos: 0,
      // Long delay: the reconnect (not a timeout) must be what cancels it, so
      // the assertion is structural rather than a race against a real timer.
      properties: { willDelayInterval: 60 }
    }
  })
  await once(willClient, 'connect')
  willClient.stream.destroy()

  // The abrupt drop schedules the delayed will (several async hops after the TCP
  // RST — poll rather than sleep a fixed interval, which races under CI load).
  while (broker.delayedWills.size < 1) await delay(5)
  t.assert.equal(broker.delayedWills.size, 1, 'will scheduled after abrupt drop')

  // Resuming (Clean Start=0) under the same client id must cancel the pending will;
  // a Clean Start reconnect would publish it instead.
  const reconnected = connect({ clientId: 'willcancel-client', reconnectPeriod: 0, clean: false })
  await once(reconnected, 'connect')
  t.assert.equal(broker.delayedWills.size, 0, 'pending will cancelled by reconnect')
  await delay(QUIET_MS)
  t.assert.deepEqual(payloads, [], 'cancelled will not published')
})

// [§3.1.3.2.2] the delayed will is sent when the session ends, and Clean Start=1 ends it
test('MQTT 5.0 a Clean Start takeover publishes the old delayed will and keeps the new stored will', async (t) => {
  t.plan(3)
  const { broker, connect } = await createServerAndConnect(t)
  const watcher = connect({ clientId: 'wkt-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('wkt/+')
  const payloads = received(watcher)

  const old = connect({
    clientId: 'wkt-client',
    reconnectPeriod: 0,
    clean: false,
    properties: { sessionExpiryInterval: 60 },
    will: delayedWill('wkt/old', 'old-bye')
  })
  await once(old, 'connect')

  // resolves once the old will's publish (and so its cleanup) has run
  const oldWillDone = new Promise(resolve => {
    const publish = broker.publish
    broker.publish = function (packet, client, done) {
      if (packet.topic !== 'wkt/old') return publish.call(this, packet, client, done)
      return publish.call(this, packet, client, function (...args) {
        done(...args)
        resolve(true)
      })
    }
  })
  const fresh = connect({
    clientId: 'wkt-client',
    reconnectPeriod: 0,
    clean: true,
    will: delayedWill('wkt/new', 'new-bye')
  })
  await once(fresh, 'connect')
  t.assert.ok(await withTimeout(oldWillDone, 2000, false), 'old will published')
  await delay(QUIET_MS)
  t.assert.deepEqual(payloads, ['old-bye'], 'old will published once at takeover')
  const stored = await broker.persistence.getWill({ id: 'wkt-client' })
  t.assert.equal(stored?.topic, 'wkt/new', 'new will still stored')
})

test('MQTT 5.0 a resuming takeover does not publish the old session\'s delayed will', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)
  const watcher = connect({ clientId: 'wrt-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('wrt/topic')
  const payloads = received(watcher)

  const old = connect({
    clientId: 'wrt-client',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: delayedWill('wrt/topic', 'should-not-arrive')
  })
  await once(old, 'connect')

  const resumed = connect({ clientId: 'wrt-client', reconnectPeriod: 0, clean: false })
  await once(resumed, 'connect')
  await delay(QUIET_MS)
  t.assert.deepEqual(payloads, [], 'old will not published')
})

test('MQTT 5.0 a Clean Start reconnect publishes the pending delayed will', async (t) => {
  t.plan(3)
  const { broker, connect } = await createServerAndConnect(t)
  const watcher = connect({ clientId: 'wcr-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('wcr/topic')
  const payloads = received(watcher)

  const old = connect({
    clientId: 'wcr-client',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: delayedWill('wcr/topic', 'old-bye')
  })
  await once(old, 'connect')
  old.stream.destroy()
  while (broker.delayedWills.size < 1) await delay(5)

  // hold the old will's publish until the new holder has left again
  let openGate
  const gate = new Promise(resolve => { openGate = resolve })
  const authorizePublish = broker.authorizePublish
  broker.authorizePublish = function (client, packet, done) {
    if (packet.topic !== 'wcr/topic') return authorizePublish.call(this, client, packet, done)
    gate.then(() => authorizePublish.call(this, client, packet, done))
  }
  // the will is published before the CONNACK, so listen before connecting
  const willArrived = once(watcher, 'message').then(() => true)
  const fresh = connect({
    clientId: 'wcr-client',
    reconnectPeriod: 0,
    clean: true,
    properties: { sessionExpiryInterval: 60 },
    will: delayedWill('wcr/new', 'new-bye')
  })
  await once(fresh, 'connect')
  fresh.stream.destroy()
  while (broker.delayedWills.size < 1) await delay(5)
  openGate()
  t.assert.ok(await withTimeout(willArrived, 2000, false), 'pending will published')
  await delay(QUIET_MS)
  t.assert.deepEqual(payloads, ['old-bye'], 'pending will published once at reconnect')
  const stored = await broker.persistence.getWill({ id: 'wcr-client' })
  t.assert.equal(stored?.topic, 'wcr/new', 'new will still stored')
})

// takes over 'wcc-client' while its close is held, then lets the close finish
async function takeOverClosingClient (t, freshOpts, oldWill = delayedWill('wcc/will', 'old-bye')) {
  const { broker, connect } = await createServerAndConnect(t)
  const watcher = connect({ clientId: 'wcc-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('wcc/will')
  const payloads = received(watcher)

  const old = connect({
    clientId: 'wcc-client',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: oldWill
  })
  await once(old, 'connect')
  // dropAndHoldClose holds the close in its unsubscribe, so the client needs a subscription
  await old.subscribeAsync('wcc/sub')

  const oldServerSide = broker.clients['wcc-client']
  const release = await dropAndHoldClose(broker, oldServerSide)
  const willArrived = once(watcher, 'message').then(() => true)
  const fresh = connect({ clientId: 'wcc-client', reconnectPeriod: 0, ...freshOpts })
  await once(fresh, 'connect')
  // finish() clears the will, so a set will means the old close is still held
  t.assert.ok(oldServerSide.will, 'old close still held at takeover')
  return { broker, fresh, oldServerSide, payloads, release, willArrived }
}

for (const [kind, oldWill] of [
  ['delayed', undefined],
  ['zero-delay', { topic: 'wcc/will', payload: 'old-bye', qos: 0 }]
]) {
  test(`MQTT 5.0 a Clean Start takeover of a client that is already closing publishes its ${kind} will`, async (t) => {
    t.plan(4)
    const { broker, fresh, payloads, release, willArrived } = await takeOverClosingClient(t, {
      clean: true,
      properties: { sessionExpiryInterval: 60 },
      will: delayedWill('wcc/new', 'new-bye')
    }, oldWill)
    // the new holder leaves before the old will goes out, so the id's slot is empty again
    fresh.stream.destroy()
    while (broker.delayedWills.size < 1) await delay(5)
    release()
    t.assert.ok(await withTimeout(willArrived, 2000, false), 'old will published')
    await delay(QUIET_MS)
    t.assert.deepEqual(payloads, ['old-bye'], 'old will published once')
    const stored = await broker.persistence.getWill({ id: 'wcc-client' })
    t.assert.equal(stored?.topic, 'wcc/new', 'new will still stored')
  })
}

test('MQTT 5.0 a resuming takeover of a client that is already closing does not publish its delayed will', async (t) => {
  t.plan(2)
  const { oldServerSide, payloads, release } = await takeOverClosingClient(t, { clean: false })
  release()
  // finish() clears the will: wait for the held close to run
  while (oldServerSide.will) await delay(5)
  await delay(QUIET_MS)
  t.assert.deepEqual(payloads, [], 'old will not published')
})

// Shared subscriptions are deferred to a cluster-aware follow-up; the broker
// must advertise them as unavailable so v5 clients don't expect $share support.
test('MQTT 5.0 CONNACK advertises shared subscriptions as unavailable', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)
  const client = connect()
  const [connack] = await once(client, 'connect')
  t.assert.equal(connack.properties?.sharedSubscriptionAvailable, false)
})

test('MQTT 5.0 UNSUBACK carries reason codes and keeps the connection valid', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'unsub5' })
  await once(client, 'connect')
  await client.subscribeAsync('unsub/topic')

  // Unsubscribe one held topic and one that was never subscribed. Before v5
  // UNSUBACK reason codes were added, mqtt-packet would destroy the connection.
  await client.unsubscribeAsync(['unsub/topic', 'never/subscribed'])
  t.assert.equal(client.connected, true, 'connection still alive after v5 UNSUBACK')

  // The connection is genuinely healthy: a fresh pub/sub round-trip works.
  await client.subscribeAsync('after/unsub')
  const msg = once(client, 'message')
  await client.publishAsync('after/unsub', 'ok')
  const [, payload] = await msg
  t.assert.equal(payload.toString(), 'ok')
})

test('MQTT 5.0 queued message past its expiry interval is dropped', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  const sub1 = connect({ clientId: 'msgexp-sub', clean: false, properties: { sessionExpiryInterval: 60 } })
  await once(sub1, 'connect')
  await sub1.subscribeAsync('msgexp/topic', { qos: 1 })
  sub1.end(true)
  await once(sub1, 'close')

  // Publish while the subscriber is offline, with a 1s message expiry.
  const pub = connect({ clientId: 'msgexp-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('msgexp/topic', 'too-late', {
    qos: 1,
    properties: { messageExpiryInterval: 1 }
  })

  // Reconnect after the message has expired. Listen before the connection is
  // established, since queued messages are delivered immediately on connect.
  await delay(1300)
  const sub2 = connect({ clientId: 'msgexp-sub', clean: false, properties: { sessionExpiryInterval: 60 } })
  const gotMessage = once(sub2, 'message').then(() => 'message')
  await once(sub2, 'connect')

  const result = await Promise.race([
    gotMessage,
    delay(400).then(() => 'timeout')
  ])
  t.assert.equal(result, 'timeout', 'expired queued message is not delivered')
})

test('MQTT 5.0 queued message within expiry is delivered with the remaining lifetime', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)

  const sub1 = connect({ clientId: 'msgexp2-sub', clean: false, properties: { sessionExpiryInterval: 60 } })
  await once(sub1, 'connect')
  await sub1.subscribeAsync('msgexp2/topic', { qos: 1 })
  sub1.end(true)
  await once(sub1, 'close')

  const pub = connect({ clientId: 'msgexp2-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('msgexp2/topic', 'in-time', {
    qos: 1,
    properties: { messageExpiryInterval: 60 }
  })

  // Listen before connect resolves: the queued message is delivered immediately.
  const sub2 = connect({ clientId: 'msgexp2-sub', clean: false, properties: { sessionExpiryInterval: 60 } })
  const message = once(sub2, 'message')
  await once(sub2, 'connect')
  const [, payload, packet] = await message
  t.assert.equal(payload.toString(), 'in-time')
  const remaining = packet.properties?.messageExpiryInterval
  // Tight bound: delivery is near-immediate, so a correct recompute stays close
  // to the original 60s — a broken recompute that returned e.g. 1 would fail.
  t.assert.ok(remaining >= 58 && remaining <= 60, `remaining lifetime carried (${remaining}s)`)
})

test('MQTT 5.0 CONNACK advertises flow-control limits', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { maximumPacketSize: 256, receiveMaximum: 20 }
  })
  const client = connect()
  const [connack] = await once(client, 'connect')
  t.assert.equal(connack.properties?.maximumPacketSize, 256)
  t.assert.equal(connack.properties?.receiveMaximum, 20)
})

test('MQTT 5.0 oversized packet is rejected with DISCONNECT 0x95', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { maximumPacketSize: 100 }
  })
  const client = connect({ clientId: 'big-pub', reconnectPeriod: 0 })
  await once(client, 'connect')

  const disconnected = once(client, 'disconnect')
  // Payload well beyond the 100-byte limit, written raw: mqtt.js >= 5.15 refuses to send it
  client.stream.write(generate(
    { cmd: 'publish', topic: 'big/topic', payload: Buffer.alloc(500), qos: 0 },
    { protocolVersion: 5 }
  ))

  const [packet] = await disconnected
  t.assert.equal(packet.reasonCode, 0x95, 'broker rejected oversized packet')
})

test('MQTT 5.0 oversized pre-auth CONNECT is dropped with a connectionError', async (t) => {
  t.plan(1)
  const { broker, port } = await createServerAndConnect(t, {
    brokerOptions: { maximumPacketSize: 50 }
  })

  // A pre-auth client has no v5 DISCONNECT channel; an oversized CONNECT must
  // still be observable rather than silently closed. Use a raw socket so a
  // genuinely oversized CONNECT reaches the broker.
  const connErr = once(broker, 'connectionError')
  const raw = createConnection(port, 'localhost')
  t.after(() => raw.destroy())
  raw.on('error', () => {})
  raw.write(generate({
    cmd: 'connect',
    protocolVersion: 5,
    clientId: 'x'.repeat(200), // pushes the CONNECT past the 50-byte limit
    clean: true,
    keepalive: 0
  }, { protocolVersion: 5 }))

  const [, err] = await connErr
  t.assert.equal(err.message, 'packet too large')
})

test('MQTT 5.0 expired retained message is not delivered to new subscribers', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  const pub = connect({ clientId: 'ret-exp-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('ret/exp', 'gone', {
    retain: true,
    properties: { messageExpiryInterval: 1 }
  })

  await delay(1300) // let it expire
  const sub = connect({ clientId: 'ret-exp-sub' })
  await once(sub, 'connect')
  const gotMessage = once(sub, 'message').then(() => 'message')
  await sub.subscribeAsync('ret/exp')

  const result = await Promise.race([
    gotMessage,
    delay(400).then(() => 'timeout')
  ])
  t.assert.equal(result, 'timeout', 'expired retained message not delivered')
})

test('MQTT 5.0 retained message within expiry is delivered with remaining lifetime', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)

  const pub = connect({ clientId: 'ret-live-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('ret/live', 'here', {
    retain: true,
    properties: { messageExpiryInterval: 60, contentType: 'text/plain' }
  })

  const sub = connect({ clientId: 'ret-live-sub' })
  await once(sub, 'connect')
  const message = once(sub, 'message')
  await sub.subscribeAsync('ret/live')

  const [, payload, packet] = await message
  t.assert.equal(payload.toString(), 'here')
  const remaining = packet.properties?.messageExpiryInterval
  t.assert.ok(remaining >= 58 && remaining <= 60, `retained delivered with remaining lifetime (${remaining}s)`)
})

test('MQTT 5.0 unauthorized QoS1 publish is answered with 0x87 PUBACK, not a disconnect', async (t) => {
  t.plan(3)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: {
      authorizePublish: (client, packet, cb) => {
        cb(packet.topic.startsWith('denied') ? new Error('not allowed') : null)
      }
    }
  })

  const sub = connect({ clientId: 'unauth-sub' })
  await once(sub, 'connect')
  await sub.subscribeAsync('denied/+')
  let received = false
  sub.on('message', () => { received = true })

  const pub = connect({ clientId: 'unauth-pub', reconnectPeriod: 0 })
  await once(pub, 'connect')
  // Capture the raw PUBACK off the wire to assert the reason code (not just
  // liveness): a broker that silently dropped the publish would otherwise pass.
  const acks = []
  pub.on('packetreceive', (p) => { if (p.cmd === 'puback') acks.push(p) })
  // mqtt.js may reject the publish on a >=0x80 reason code; either way the
  // connection must stay up and the message must not be delivered.
  try { await pub.publishAsync('denied/x', 'data', { qos: 1 }) } catch { /* 0x87 */ }
  // Wait for the actual PUBACK rather than a fixed sleep; then a short settle to
  // confirm the unauthorized message is not delivered.
  while (acks.length === 0) await delay(5)
  await delay(20)

  t.assert.equal(pub.connected, true, 'publisher connection stays alive')
  t.assert.equal(received, false, 'unauthorized message not delivered')
  t.assert.ok(acks.some(a => a.reasonCode === 0x87), 'PUBACK carried 0x87 Not authorized')
})

test('MQTT 5.0 unauthorized QoS2 publish is answered with 0x87 (PUBREC), not a disconnect', async (t) => {
  t.plan(3)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: {
      authorizePublish: (client, packet, cb) => {
        cb(packet.topic.startsWith('denied') ? new Error('not allowed') : null)
      }
    }
  })

  const sub = connect({ clientId: 'unauth2-sub' })
  await once(sub, 'connect')
  await sub.subscribeAsync('denied/+')
  let received = false
  sub.on('message', () => { received = true })

  const pub = connect({ clientId: 'unauth2-pub', reconnectPeriod: 0 })
  await once(pub, 'connect')
  // The QoS 2 path answers with a 0x87 PUBREC (not PUBACK); assert the reason
  // code on the wire, and that the connection stays up / message not delivered.
  const acks = []
  pub.on('packetreceive', (p) => { if (p.cmd === 'pubrec') acks.push(p) })
  try { await pub.publishAsync('denied/x', 'data', { qos: 2 }) } catch { /* 0x87 */ }
  // Wait for the actual PUBREC rather than a fixed sleep; then a short settle to
  // confirm the unauthorized message is not delivered.
  while (acks.length === 0) await delay(5)
  await delay(20)

  t.assert.equal(pub.connected, true, 'publisher connection stays alive')
  t.assert.equal(received, false, 'unauthorized message not delivered')
  t.assert.ok(acks.some(a => a.reasonCode === 0x87), 'PUBREC carried 0x87 Not authorized')
})

test('MQTT 5.0 unauthorized publish PUBACK carries a Reason String, honoring Request Problem Information', async (t) => {
  t.plan(3)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: {
      authorizePublish: (client, packet, cb) => {
        cb(packet.topic.startsWith('denied') ? new Error('not allowed here') : null)
      }
    }
  })

  // Default Request Problem Information (1): the 0x87 PUBACK carries the broker's
  // error as a Reason String (#823).
  const pub = connect({ clientId: 'rpi-on', reconnectPeriod: 0 })
  await once(pub, 'connect')
  const acks = []
  pub.on('packetreceive', (p) => { if (p.cmd === 'puback') acks.push(p) })
  try { await pub.publishAsync('denied/x', 'd', { qos: 1 }) } catch { /* 0x87 */ }
  while (acks.length === 0) await delay(5)
  t.assert.equal(acks[0].reasonCode, 0x87, '0x87 Not authorized')
  t.assert.equal(acks[0].properties?.reasonString, 'not allowed here', 'Reason String present')

  // Request Problem Information = false [MQTT-3.1.2-29]: still 0x87, but no Reason String.
  const pub2 = connect({ clientId: 'rpi-off', reconnectPeriod: 0, properties: { requestProblemInformation: false } })
  await once(pub2, 'connect')
  const acks2 = []
  pub2.on('packetreceive', (p) => { if (p.cmd === 'puback') acks2.push(p) })
  try { await pub2.publishAsync('denied/y', 'd', { qos: 1 }) } catch { /* 0x87 */ }
  while (acks2.length === 0) await delay(5)
  t.assert.equal(acks2[0].properties?.reasonString, undefined, 'Reason String suppressed when RPI=0')
})

test('MQTT 5.0 a denied SUBSCRIBE returns SUBACK 0x87 and a Reason String', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: {
      authorizeSubscribe: (client, sub, cb) => cb(null, sub.topic === 'denied' ? null : sub)
    }
  })
  const client = connect({ clientId: 'sub-denied', reconnectPeriod: 0 })
  await once(client, 'connect')

  // mqtt.js rejects subscribeAsync when a granted code is >= 0x80; read the SUBACK
  // off the wire either way.
  const subacks = []
  client.on('packetreceive', p => { if (p.cmd === 'suback') subacks.push(p) })
  try { await client.subscribeAsync('denied') } catch { /* >= 0x80 rejects */ }
  while (subacks.length === 0) await delay(5)
  t.assert.deepEqual(subacks[0].granted, [0x87], 'denied subscription → 0x87 Not authorized')
  t.assert.equal(subacks[0].properties?.reasonString, 'not authorized to subscribe', 'SUBACK reason string [#823]')
})

test('MQTT 5.0 UNSUBACK carries a Reason String when no subscription existed', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'unsub-rs' })
  await once(client, 'connect')
  const unsubacks = []
  client.on('packetreceive', p => { if (p.cmd === 'unsuback') unsubacks.push(p) })
  await client.unsubscribeAsync('never/subscribed')
  while (unsubacks.length === 0) await delay(5)
  t.assert.ok(unsubacks[0].granted?.includes(0x11), '0x11 No subscription existed')
  t.assert.equal(unsubacks[0].properties?.reasonString, 'no subscription existed for one or more topic filters', 'UNSUBACK reason string [#823]')
})

test('MQTT 5.0 PUBCOMP for an unknown packet id carries 0x92 and a Reason String', async (t) => {
  t.plan(3)
  const { port } = await createServerAndConnect(t)
  // Raw v5 connection so we can send a PUBREL for a packet id the broker never saw.
  const raw = createConnection(port, 'localhost')
  t.after(() => raw.destroy())
  raw.on('error', () => {})
  const parser = createParser({ protocolVersion: 5 })
  const pubcomps = []
  let connacked
  const ready = new Promise(resolve => { connacked = resolve })
  parser.on('packet', (p) => {
    if (p.cmd === 'connack') connacked()
    else if (p.cmd === 'pubcomp') pubcomps.push(p)
  })
  raw.on('data', d => parser.parse(d))
  raw.write(generate({ cmd: 'connect', protocolVersion: 5, clientId: 'q2-pubcomp', clean: true, keepalive: 0 }, { protocolVersion: 5 }))
  await ready
  raw.write(generate({ cmd: 'pubrel', messageId: 4242 }, { protocolVersion: 5 }))
  while (pubcomps.length === 0) await delay(5)
  t.assert.equal(pubcomps[0].messageId, 4242, 'PUBCOMP echoes the messageId')
  t.assert.equal(pubcomps[0].reasonCode, 0x92, '0x92 Packet Identifier not found [#822]')
  t.assert.equal(pubcomps[0].properties?.reasonString, 'packet identifier not found', 'PUBCOMP reason string [#823]')
})

test('MQTT 5.0 a rejecting PUBREC (reason >= 0x80) ends QoS 2 without a PUBREL', async (t) => {
  // Covers both the clean path and the non-clean path (which releases the stored
  // outgoing packet id rather than sending a PUBREL). [MQTT 5.0 §4.3.3]
  t.plan(3)
  const { port, connect, broker } = await createServerAndConnect(t)

  // Raw v5 subscriber so we control the QoS 2 handshake and can reject the
  // delivered PUBLISH with a >= 0x80 PUBREC.
  async function rejectAndAssert (clientId, connectProps, checkRelease) {
    let pubrelSeen = false
    let subacked
    const subReady = new Promise(resolve => { subacked = resolve })
    const raw = createConnection(port, 'localhost')
    t.after(() => raw.destroy())
    raw.on('error', () => {})
    const parser = createParser({ protocolVersion: 5 })
    parser.on('packet', (p) => {
      if (p.cmd === 'connack') {
        raw.write(generate({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'q2/reject', qos: 2 }] }, { protocolVersion: 5 }))
      } else if (p.cmd === 'suback') {
        subacked()
      } else if (p.cmd === 'publish') {
        raw.write(generate({ cmd: 'pubrec', messageId: p.messageId, reasonCode: 0x87 }, { protocolVersion: 5 }))
      } else if (p.cmd === 'pubrel') {
        pubrelSeen = true
      }
    })
    raw.on('data', d => parser.parse(d))
    raw.write(generate({ cmd: 'connect', protocolVersion: 5, clientId, keepalive: 0, ...connectProps }, { protocolVersion: 5 }))
    await subReady

    const pub = connect({ clientId: clientId + '-pub' })
    await once(pub, 'connect')
    await pub.publishAsync('q2/reject', 'x', { qos: 2 })
    // Negative assertion: wait a window for a (wrongly sent) PUBREL that must not come.
    await delay(150)
    t.assert.equal(pubrelSeen, false, `no PUBREL after a rejecting PUBREC (${clientId})`)

    // Non-clean path: the QoS 2 PUBLISH was persisted as outgoing state when it
    // was delivered; handlePubrec must release that packet id instead of leaving
    // it to be redelivered on reconnect. Assert the stored outgoing queue is now
    // empty — this is the half of the behaviour a "no PUBREL" check alone misses.
    if (checkRelease) {
      const outgoing = []
      for await (const stored of broker.persistence.outgoingStream({ id: clientId })) outgoing.push(stored)
      t.assert.equal(outgoing.length, 0, `stored outgoing packet id released after rejecting PUBREC (${clientId})`)
    }
    raw.destroy()
  }

  // Clean session: no persisted outgoing state to release.
  await rejectAndAssert('q2-reject-clean', { clean: true })
  // Non-clean session: the stored outgoing packet id is released instead.
  await rejectAndAssert('q2-reject-persist', { clean: false, properties: { sessionExpiryInterval: 60 } }, true)
})

test('MQTT 5.0 returns an Assigned Client Identifier for an empty clientId', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t)
  const client = connect({ clientId: '' })
  const [connack] = await once(client, 'connect')
  const assigned = connack.properties?.assignedClientIdentifier
  t.assert.ok(assigned, 'broker returned an assigned client identifier')
  // The broker must actually register the client under the assigned id.
  while (!broker.clients[assigned]) await delay(5)
  t.assert.ok(broker.clients[assigned], 'client registered under the assigned id')
})

test('MQTT 5.0 returns Response Information when requested and configured', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { responseInformation: 'resp/base' }
  })
  // Requested (requestResponseInformation) → the broker returns it.
  const a = connect({ clientId: 'ri-on', properties: { requestResponseInformation: true } })
  const [ca] = await once(a, 'connect')
  t.assert.equal(ca.properties?.responseInformation, 'resp/base', 'returned when requested')

  // Not requested → omitted, even though the broker is configured.
  const b = connect({ clientId: 'ri-off' })
  const [cb] = await once(b, 'connect')
  t.assert.equal(cb.properties?.responseInformation, undefined, 'omitted when not requested')
})

test('MQTT 5.0 Response Information can be a per-client function', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { responseInformation: (client) => `resp/${client.id}` }
  })
  const client = connect({ clientId: 'ri-fn', properties: { requestResponseInformation: true } })
  const [connack] = await once(client, 'connect')
  t.assert.equal(connack.properties?.responseInformation, 'resp/ri-fn', 'per-client value returned')
})

test('MQTT 5.0 Response Information is omitted when requested but the broker is not configured', async (t) => {
  t.plan(1)
  // Default (responseInformation: null): the "configured" half of the gate.
  const { connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'ri-none', properties: { requestResponseInformation: true } })
  const [connack] = await once(client, 'connect')
  t.assert.equal(connack.properties?.responseInformation, undefined, 'omitted when not configured')
})

test('MQTT 5.0 a Response Information function returning undefined (or throwing) omits the property', async (t) => {
  t.plan(4)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: {
      responseInformation: (client) => {
        // Opt out for one client; throw for another — both must degrade to omit,
        // never break the CONNACK.
        if (client.id === 'ri-throw') throw new Error('tenant lookup failed')
        return undefined
      }
    }
  })
  const a = connect({ clientId: 'ri-undef', properties: { requestResponseInformation: true } })
  const [ca] = await once(a, 'connect')
  t.assert.equal(ca.properties?.responseInformation, undefined, 'undefined return → omitted')

  // A throwing resolver still completes the handshake (property omitted) and the
  // failure is surfaced on clientError rather than swallowed silently.
  const clientError = once(broker, 'clientError')
  const b = connect({ clientId: 'ri-throw', properties: { requestResponseInformation: true } })
  const [cb] = await once(b, 'connect')
  t.assert.equal(cb.properties?.responseInformation, undefined, 'a throwing resolver → omitted, handshake intact')
  const [errClient, err] = await clientError
  t.assert.equal(errClient.id, 'ri-throw', 'clientError carries the affected client')
  t.assert.equal(err.message, 'tenant lookup failed', 'clientError carries the resolver error')
})

// [MQTT-3.2.0-1]; a v5 CONNACK has a reasonCode and no returnCode
for (const redirect of [false, true]) {
  test(`MQTT 5.0 publish made during the handshake is ${redirect ? 'dropped on a rejection' : 'sent after the'} CONNACK`, async (t) => {
    t.plan(3)
    const published = Promise.withResolvers()
    const written = []
    const { port } = await createServerAndConnect(t, {
      brokerOptions: {
        preConnect: (client, packet, cb) => {
          // a rejected socket is destroyed before a leaked packet is flushed, so watch the writes
          const write = client.conn.write
          client.conn.write = function (chunk, ...args) {
            written.push(Buffer.from(chunk))
            return write.call(this, chunk, ...args)
          }
          client.publish({ topic: 'hello', payload: Buffer.from('early'), qos: 0 }, published.resolve)
          const error = redirect ? Object.assign(new Error('go elsewhere'), { serverReference: 'other-host:1883' }) : null
          // let the publish reach write() while the CONNACK is still pending
          setTimeout(cb, 20, error, !redirect)
        }
      }
    })
    const raw = rawClient(t, port)
    raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'early-v5', clean: true, keepalive: 0 })

    const connack = await raw.next()
    t.assert.equal(connack.cmd, 'connack', 'the first packet sent is the CONNACK')
    t.assert.equal(connack.reasonCode, redirect ? 0x9C : 0)
    if (redirect) {
      await Promise.all([raw.closed, published.promise])
      t.assert.equal(Buffer.concat(written).includes('early'), false, 'the publish is never written')
    } else {
      t.assert.equal((await raw.next()).payload?.toString(), 'early')
    }
  })
}

for (const qos of [1, 2]) {
  test(`MQTT 5.0 QoS ${qos} publish made during a Clean Start handshake is delivered after the CONNACK`, async (t) => {
    t.plan(qos + 2)
    const { port } = await createServerAndConnect(t, {
      brokerOptions: {
        authenticate: (client, username, password, cb) => {
          client.publish({ topic: 'hello', payload: Buffer.from('early'), qos }, () => {})
          setTimeout(cb, 20, null, true)
        }
      }
    })
    const raw = rawClient(t, port)
    raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
    t.assert.equal((await raw.next()).cmd, 'connack')
    const packet = await Promise.race([raw.next(), delay(1000, {})])
    t.assert.equal(packet.payload?.toString(), 'early')
    t.assert.equal(packet.qos, qos)
    if (qos === 2) {
      raw.send({ cmd: 'pubrec', messageId: packet.messageId })
      const pubrel = await Promise.race([raw.next(), delay(1000, {})])
      t.assert.equal(pubrel.cmd, 'pubrel')
    }
  })
}

for (const qos of [1, 2]) {
  test(`MQTT 5.0 a QoS ${qos} message acknowledged before Clean Start discards its stored copy keeps the client connected`, async (t) => {
    t.plan(1)
    const { broker, port } = await createServerAndConnect(t, {
      brokerOptions: {
        authenticate: (client, username, password, done) => {
          client.publish({ topic: 'hello', payload: 'x', qos }, () => {})
          setTimeout(done, 20, null, true)
        }
      }
    })
    const errors = []
    broker.on('clientError', (client, err) => errors.push(err.message))
    const { persistence } = broker
    const update = persistence.outgoingUpdate.bind(persistence)
    persistence.outgoingUpdate = async (client, packet) => {
      // lets the acknowledgement overtake the discard
      if (client.connackSent && packet.cmd === 'publish') await delay(50)
      return update(client, packet)
    }
    const ready = once(broker, 'clientReady')
    const raw = rawClient(t, port)
    raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
    await raw.next() // CONNACK
    const { messageId } = await raw.next()
    const acked = once(broker, 'ack')
    if (qos === 2) {
      raw.send({ cmd: 'pubrec', messageId })
      await raw.next() // PUBREL
    }
    raw.send({ cmd: qos === 2 ? 'pubcomp' : 'puback', messageId })
    await acked
    await Promise.race([ready, raw.closed])
    t.assert.deepEqual(errors, [])
  })
}

test('MQTT 5.0 a rejecting PUBREC for a message sent with no stored copy leaves the store alone', async (t) => {
  t.plan(3)
  const { broker, port } = await createServerAndConnect(t)
  await broker.persistence.storeRetained({ cmd: 'publish', topic: 'state', payload: Buffer.from('x'), qos: 2, retain: true })
  let cleared = 0
  const clear = broker.persistence.outgoingClearMessageId.bind(broker.persistence)
  broker.persistence.outgoingClearMessageId = (client, packet) => {
    cleared++
    return clear(client, packet)
  }
  const raw = rawClient(t, port)
  raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: false, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  await raw.next() // CONNACK
  raw.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'state', qos: 2 }] })
  await raw.next() // SUBACK
  const { cmd, messageId } = await raw.next()
  t.assert.equal(cmd, 'publish')
  raw.send({ cmd: 'pubrec', messageId, reasonCode: 0x87 })
  raw.send({ cmd: 'pingreq' })
  t.assert.equal((await raw.next()).cmd, 'pingresp', 'no PUBREL, still connected')
  t.assert.equal(cleared, 0)
})

test('MQTT 5.0 disconnect() before the CONNACK closes without a DISCONNECT [MQTT-3.14.0-1]', async (t) => {
  t.plan(2)
  const { port } = await createServerAndConnect(t, {
    brokerOptions: { authenticate: (client) => client.disconnect({ reasonCode: 0x89 }) }
  })
  const raw = rawClient(t, port)
  let received = 0
  raw.raw.on('data', chunk => { received += chunk.length })
  raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0 })
  t.assert.ok(await Promise.race([raw.closed, delay(500, false)]), 'the connection is closed')
  t.assert.equal(received, 0)
})

test('MQTT 5.0 a protocol error in a packet held during the handshake gets a DISCONNECT', async (t) => {
  t.plan(2)
  const { port } = await createServerAndConnect(t, {
    brokerOptions: { authenticate: (client, username, password, cb) => setTimeout(cb, 20, null, true) }
  })
  const raw = rawClient(t, port)
  raw.raw.write(Buffer.concat([
    raw.encode({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0 }),
    // no alias is allowed by default
    raw.encode({ cmd: 'publish', topic: 't', payload: 'x', qos: 0, properties: { topicAlias: 1 } })
  ]))
  t.assert.equal((await raw.next()).reasonCode, 0)
  await raw.closed
  t.assert.equal(raw.seen[1]?.reasonCode, 0x94)
})

test('MQTT 5.0 preConnect can redirect a client with CONNACK 0x9C + Server Reference', async (t) => {
  t.plan(4)
  const { connect } = await createServerAndConnect(t, {
    // Advertise capabilities so we can prove the redirect CONNACK omits them.
    brokerOptions: {
      topicAliasMaximum: 10,
      receiveMaximum: 20,
      preConnect: (client, packet, cb) => {
        // #838: attach a serverReference to the rejection to redirect the client.
        cb(Object.assign(new Error('go elsewhere'), { serverReference: 'other-host:1883' }), false)
      }
    }
  })
  const client = connect({ clientId: 'redir-pc', reconnectPeriod: 0 })
  client.on('error', () => {}) // a >= 0x80 CONNACK surfaces as a client error
  // Plain close promise: events.once(…, 'close') would reject on the 0x9C 'error'.
  const closed = new Promise(resolve => client.once('close', resolve))
  // The CONNACK is the first packet the broker sends.
  const [connack] = await once(client, 'packetreceive')
  t.assert.equal(connack.reasonCode, 0x9C, '0x9C Use another server')
  t.assert.equal(connack.properties?.serverReference, 'other-host:1883', 'server reference on the wire')
  // A rejection CONNACK carries only the reason/serverReference, never the
  // broker-capability advertisement (doConnack skips it once reasonCode is set).
  t.assert.equal(connack.properties?.receiveMaximum, undefined, 'no broker-capability properties on a redirect CONNACK')
  await closed
  t.assert.equal(client.connected, false, 'connection closed after the redirect CONNACK')
})

test('MQTT 5.0 redirect: a non-redirect reasonCode paired with serverReference is clamped to 0x9C', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: {
      preConnect: (client, packet, cb) => {
        // A success code (0x00) with a serverReference must not produce a
        // success-coded rejection — the broker clamps it to 0x9C.
        cb(Object.assign(new Error('go'), { serverReference: 'h:1883', reasonCode: 0x00 }), false)
      }
    }
  })
  const client = connect({ clientId: 'redir-clamp', reconnectPeriod: 0 })
  client.on('error', () => {})
  const [connack] = await once(client, 'packetreceive')
  t.assert.equal(connack.reasonCode, 0x9C, 'non-redirect reasonCode clamped to 0x9C')
})

test('MQTT 5.0 redirect: a non-v5 client carrying serverReference is not redirected', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: {
      preConnect: (client, packet, cb) => {
        cb(Object.assign(new Error('go elsewhere'), { serverReference: 'other-host:1883' }), false)
      }
    }
  })
  // v4 has no server-side CONNACK properties; the redirect branch is v5-gated, so
  // the reference must be silently dropped (normal refusal, no redirect CONNACK).
  let sawServerRef = false
  const client = connect({ clientId: 'redir-v4', protocolVersion: 4, reconnectPeriod: 0 })
  client.on('error', () => {})
  client.on('packetreceive', (p) => { if (p.properties?.serverReference) sawServerRef = true })
  await new Promise(resolve => client.once('close', resolve))
  t.assert.equal(sawServerRef, false, 'v3/v4 reject drops serverReference (no redirect)')
})

test('MQTT 5.0 authenticate can redirect with a custom reason code (0x9D Server moved)', async (t) => {
  t.plan(3)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: {
      authenticate: (client, username, password, cb) => {
        cb(Object.assign(new Error('moved'), { serverReference: 'new-host:1883', reasonCode: 0x9D }), false)
      }
    }
  })
  const client = connect({ clientId: 'redir-auth', reconnectPeriod: 0 })
  client.on('error', () => {})
  const closed = new Promise(resolve => client.once('close', resolve))
  const [connack] = await once(client, 'packetreceive')
  t.assert.equal(connack.reasonCode, 0x9D, '0x9D Server moved (custom reason code)')
  t.assert.equal(connack.properties?.serverReference, 'new-host:1883', 'server reference on the wire')
  // [MQTT-3.2.2-7] a >= 0x80 CONNACK must close the connection (this path closes
  // via client.close.bind, distinct from the preConnect done(err) path).
  await closed
  t.assert.equal(client.connected, false, 'connection closed after the redirect CONNACK')
})

test('MQTT 5.0 server-initiated DISCONNECT can carry a Server Reference', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t)
  // Await clientReady for the broker-side client (emitted after connected=true),
  // rather than polling broker.clients.
  const ready = once(broker, 'clientReady')
  const client = connect({ clientId: 'redir-disc', reconnectPeriod: 0 })
  const [bclient] = await ready
  const disc = once(client, 'disconnect')
  bclient.disconnect({
    reasonCode: 0x9C,
    properties: { serverReference: 'elsewhere:1883' }
  })
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x9C, '0x9C on the DISCONNECT')
  t.assert.equal(packet.properties?.serverReference, 'elsewhere:1883', 'server reference on the DISCONNECT')
})

test('MQTT 5.0 imposes Server Keep Alive when the client exceeds the broker limit', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { keepaliveLimit: 30 }
  })
  // v5 client requesting a keepalive above the limit is not rejected; the
  // broker tells it to use 30 instead.
  const client = connect({ keepalive: 1000 })
  const [connack] = await once(client, 'connect')
  t.assert.equal(connack.properties?.serverKeepAlive, 30)
})

test('MQTT 5.0 DISCONNECT with will (reasonCode 0x04) publishes the will', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  const sub = connect({ clientId: 'will-sub' })
  await once(sub, 'connect')
  await sub.subscribeAsync('will/topic')

  const willClient = connect({
    clientId: 'will-client',
    will: {
      topic: 'will/topic',
      payload: 'goodbye',
      qos: 0,
      retain: false
    }
  })
  await once(willClient, 'connect')

  const message = once(sub, 'message')
  // reasonCode 0x04 = "Disconnect with Will Message"
  willClient.end(false, { reasonCode: 0x04 })

  const [topic, payload] = await message
  t.assert.equal(payload.toString(), 'goodbye', `will published on ${topic}`)
})

test('MQTT 5.0 publish with an out-of-range topic alias is rejected with DISCONNECT 0x94', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { topicAliasMaximum: 5 }
  })
  const client = connect({ clientId: 'alias-bad', reconnectPeriod: 0 })
  await once(client, 'connect')

  // A compliant client never sends this; inject a raw PUBLISH whose topic alias
  // exceeds the advertised topicAliasMaximum so the broker rejects it.
  const clientError = once(broker, 'clientError')
  const disc = once(client, 'disconnect')
  client.stream.write(generate(
    { cmd: 'publish', topic: 'x', payload: 'p', qos: 0, properties: { topicAlias: 99 } },
    { protocolVersion: 5 }
  ))

  const [, err] = await clientError
  t.assert.equal(err.message, 'topic alias 99 is out of range (broker topicAliasMaximum is 5)')
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x94, '0x94 Topic Alias invalid on the wire')
})

test('MQTT 5.0 publish with an unknown topic alias is rejected with DISCONNECT 0x94', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { topicAliasMaximum: 5 }
  })
  const client = connect({ clientId: 'alias-unknown', reconnectPeriod: 0 })
  await once(client, 'connect')

  // Empty topic + an in-range alias that was never registered: nothing resolves.
  const clientError = once(broker, 'clientError')
  const disc = once(client, 'disconnect')
  client.stream.write(generate(
    { cmd: 'publish', topic: '', payload: 'p', qos: 0, properties: { topicAlias: 3 } },
    { protocolVersion: 5 }
  ))

  const [, err] = await clientError
  t.assert.equal(err.message, 'unknown topic alias 3')
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x94, '0x94 Topic Alias invalid on the wire')
})

test('MQTT 5.0 publish with topic alias 0 is rejected with DISCONNECT 0x94', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { topicAliasMaximum: 5 }
  })
  const client = connect({ clientId: 'alias-zero', reconnectPeriod: 0 })
  await once(client, 'connect')

  // [MQTT-3.3.2-8] A Topic Alias of 0 is invalid even when aliases are enabled —
  // a distinct boundary from the > max case. Inject it raw (a compliant client
  // never sends 0).
  const clientError = once(broker, 'clientError')
  const disc = once(client, 'disconnect')
  client.stream.write(generate(
    { cmd: 'publish', topic: 'x', payload: 'p', qos: 0, properties: { topicAlias: 0 } },
    { protocolVersion: 5 }
  ))

  const [, err] = await clientError
  t.assert.equal(err.message, 'topic alias 0 is out of range (broker topicAliasMaximum is 5)')
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x94, '0x94 Topic Alias invalid on the wire')
})

test('MQTT 5.0 publish with a topic alias when topicAliasMaximum is 0 is rejected with DISCONNECT 0x94', async (t) => {
  t.plan(2)
  // Default topicAliasMaximum (0) means inbound aliases are disabled — a distinct
  // semantic from an over-limit alias. Any alias must be rejected.
  const { broker, connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'alias-disabled', reconnectPeriod: 0 })
  await once(client, 'connect')

  const clientError = once(broker, 'clientError')
  const disc = once(client, 'disconnect')
  client.stream.write(generate(
    { cmd: 'publish', topic: 'x', payload: 'p', qos: 0, properties: { topicAlias: 1 } },
    { protocolVersion: 5 }
  ))

  const [, err] = await clientError
  t.assert.equal(err.message, 'topic alias 1 is out of range (broker topicAliasMaximum is 0)')
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x94, '0x94 Topic Alias invalid on the wire')
})

test('MQTT 5.0 pendingSessionsLimit caps the number of pending session-expiry timers', async (t) => {
  t.plan(1)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { pendingSessionsLimit: 1 }
  })
  // First disconnected session takes the single pending slot.
  const a = connect({ clientId: 'cap-a', clean: false, properties: { sessionExpiryInterval: 60 } })
  await once(a, 'connect')
  a.end(true)
  await once(a, 'close')
  while (broker.expiringSessions.size < 1) await delay(5)

  // Second exceeds the cap → expired immediately rather than queuing a timer.
  // Await the cap-trip event instead of a fixed sleep (deterministic).
  const limit = once(broker, 'sessionLimitReached')
  const b = connect({ clientId: 'cap-b', clean: false, properties: { sessionExpiryInterval: 60 } })
  await once(b, 'connect')
  b.end(true)
  await once(b, 'close')
  await limit
  t.assert.equal(broker.expiringSessions.size, 1, 'second pending session denied by the cap')
})

test('MQTT 5.0 a never-expiring session counts against pendingSessionsLimit and emits sessionLimitReached', async (t) => {
  t.plan(4)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { pendingSessionsLimit: 1 }
  })
  // A never-expiring (0xFFFFFFFF) session pins persisted state indefinitely, so
  // it must occupy a cap slot — otherwise a client cycling identities with
  // "never expires" would accumulate retained sessions without bound.
  const a = connect({ clientId: 'never-a', clean: false, properties: { sessionExpiryInterval: 0xFFFFFFFF } })
  await once(a, 'connect')
  a.end(true)
  await once(a, 'close')
  while (broker.expiringSessions.size < 1) await delay(5)
  t.assert.equal(broker.expiringSessions.size, 1, 'never-expiring session occupies a cap slot')

  // Second never-expiring session exceeds the cap → wiped now and the trip is
  // observable, instead of silently vanishing or accumulating unbounded.
  const limit = once(broker, 'sessionLimitReached')
  const b = connect({ clientId: 'never-b', clean: false, properties: { sessionExpiryInterval: 0xFFFFFFFF } })
  await once(b, 'connect')
  b.end(true)
  await once(b, 'close')
  const [client, info] = await limit
  t.assert.equal(client.id, 'never-b', 'sessionLimitReached emitted for the denied session')
  t.assert.equal(info.reason, 'sessionExpiry', 'discriminator marks the session-expiry path')
  t.assert.equal(broker.expiringSessions.size, 1, 'cap held; over-cap never-expiring session not retained')
})

test('MQTT 5.0 CONNACK carries the auth-failure reason code (0x87 plus the returnCode 2..5 map)', async (t) => {
  // authenticate maps a username to a returnCode so the whole connackReasonCodes
  // table is exercised; an unmapped user falls through to the default 0x87.
  const byUser = { id2: 2, id3: 3, id4: 4, id5: 5 }
  const { port } = await createServerAndConnect(t, {
    brokerOptions: {
      authenticate (client, username, password, cb) {
        if (username === 'ok') return cb(null, true)
        const rc = byUser[username]
        if (rc) {
          const err = new Error('rejected')
          err.returnCode = rc
          return cb(err, false)
        }
        cb(new Error('denied'), false) // no returnCode → defaults to 0x87
      }
    }
  })

  // Open a raw v5 connection, send CONNECT, resolve with the parsed CONNACK.
  const rawConnack = (connectProps) => new Promise((resolve, reject) => {
    const raw = createConnection(port, 'localhost')
    t.after(() => raw.destroy())
    raw.on('error', reject)
    const parser = createParser({ protocolVersion: 5 })
    parser.on('packet', (packet) => { if (packet.cmd === 'connack') resolve(packet) })
    parser.on('error', reject)
    raw.on('data', (chunk) => parser.parse(chunk))
    raw.write(generate({ cmd: 'connect', protocolVersion: 5, clean: true, keepalive: 0, ...connectProps }, { protocolVersion: 5 }))
  })

  const cases = [
    ['ok', 0x00], // success
    ['id2', 0x85], // identifier rejected → Client Identifier not valid
    ['id3', 0x88], // server unavailable
    ['id4', 0x86], // bad user name or password
    ['id5', 0x87], // not authorized
    ['denied', 0x87] // no returnCode → default not authorized
  ]
  t.plan(cases.length)
  for (const [username, code] of cases) {
    const connack = await rawConnack({ clientId: username, username })
    t.assert.equal(connack.reasonCode, code, `auth(${username}) → CONNACK reasonCode ${code}`)
  }
})

test('MQTT 5.0 Will Delay Interval is capped by the Session Expiry Interval', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  const watcher = connect({ clientId: 'wd-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('wd/cap')

  // willDelayInterval (60s) exceeds the Session Expiry Interval (1s). The will
  // must be published no later than session end — after ~1s (Math.min clamp),
  // not 60s — so a reversed-args regression would make this time out.
  const dying = connect({
    clientId: 'wd-die',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 1 },
    will: { topic: 'wd/cap', payload: 'bye', qos: 0, properties: { willDelayInterval: 60 } }
  })
  await once(dying, 'connect')
  const got = once(watcher, 'message')
  dying.stream.destroy() // ungraceful close → the will is in play

  const result = await Promise.race([
    got.then(([, payload]) => payload.toString()),
    delay(4000).then(() => 'timeout')
  ])
  t.assert.equal(result, 'bye', 'will fired at session expiry (~1s), proving the delay was clamped')
})

test('MQTT 5.0 broker clamps a requested Session Expiry Interval to sessionExpiryIntervalLimit', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { sessionExpiryIntervalLimit: 30 }
  })
  const client = connect({
    clientId: 'clamp-se',
    clean: false,
    properties: { sessionExpiryInterval: 0xFFFFFFFF } // "never" — must be clamped
  })
  const [connack] = await once(client, 'connect')
  // [MQTT-3.2.2-3.2] the applied (clamped) interval must be echoed in the CONNACK.
  t.assert.equal(connack.properties?.sessionExpiryInterval, 30,
    'clamped interval echoed in CONNACK')
  // ...and applied server-side.
  while (!broker.clients['clamp-se']?.connected) await delay(5)
  t.assert.equal(broker.clients['clamp-se'].sessionExpiryInterval, 30,
    'requested 0xFFFFFFFF clamped to the broker maximum')
})

test('MQTT 5.0 session with the maximum expiry interval is retained', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)

  const first = connect({
    clientId: 'never-expire',
    clean: false,
    properties: { sessionExpiryInterval: 0xFFFFFFFF } // never expires
  })
  const [connack1] = await once(first, 'connect')
  t.assert.equal(connack1.sessionPresent, false, 'no prior session')
  await first.subscribeAsync('never/expire', { qos: 1 })
  first.end(true)
  await once(first, 'close')

  // No expiry timer is armed; the session is kept until explicitly taken over.
  const second = connect({
    clientId: 'never-expire',
    clean: false,
    properties: { sessionExpiryInterval: 0xFFFFFFFF }
  })
  const [connack2] = await once(second, 'connect')
  t.assert.equal(connack2.sessionPresent, true, 'session retained across reconnect')
})

test('MQTT 5.0 DISCONNECT can extend the Session Expiry Interval to retain the session', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)

  // Connect with a short 1s expiry (non-zero, so the session is persistable)...
  const first = connect({
    clientId: 'disc-expiry',
    clean: false,
    properties: { sessionExpiryInterval: 1 }
  })
  const [connack1] = await once(first, 'connect')
  t.assert.equal(connack1.sessionPresent, false)
  await first.subscribeAsync('disc/expiry', { qos: 1 })

  // ...but the DISCONNECT raises it to 60s. Reconnecting past the original 1s
  // window proves the DISCONNECT-supplied interval took effect (otherwise the
  // session would already have been wiped).
  first.end(false, { properties: { sessionExpiryInterval: 60 } })
  await once(first, 'close')
  await delay(1300)

  const second = connect({
    clientId: 'disc-expiry',
    clean: false,
    properties: { sessionExpiryInterval: 60 }
  })
  const [connack2] = await once(second, 'connect')
  t.assert.equal(connack2.sessionPresent, true, 'session retained after DISCONNECT raised the interval')
})

test('MQTT 5.0 broker-initiated disconnect carries a reason code and properties', async (t) => {
  t.plan(4)
  const { broker, connect } = await createServerAndConnect(t)

  // Default reconnectPeriod is kept so a rare lost initial CONNACK still
  // recovers; each client is ended right after its assertion so it never
  // actually reconnects (a post-disconnect reconnect would collide with the
  // next connect and intermittently stall a CONNACK). The two clients are also
  // handled one at a time so their connects never overlap.
  // The client fires 'connect' as soon as it receives the CONNACK, but the
  // broker sets the server-side client.connected slightly later. disconnect()
  // only sends a v5 DISCONNECT packet when the client is connected, so we wait
  // for that flag before disconnecting (otherwise no DISCONNECT arrives and the
  // 'disconnect' listener below would hang).
  const serverConnected = (id) => new Promise(resolve => {
    const check = () => broker.clients[id]?.connected ? resolve() : setTimeout(check, 5)
    check()
  })

  const c1 = connect({ clientId: 'srv-disc-1' })
  await once(c1, 'connect')
  await serverConnected('srv-disc-1')
  const serverC1 = broker.clients['srv-disc-1']
  const disc = once(c1, 'disconnect')
  serverC1.disconnect({
    reasonCode: 0x8B, // Server shutting down
    properties: { reasonString: 'maintenance' }
  })
  const [packet] = await disc
  c1.end(true)
  t.assert.equal(packet.reasonCode, 0x8B, 'reason code delivered')
  t.assert.equal(packet.properties?.reasonString, 'maintenance', 'properties delivered')
  // The reason code is observable on the server-side client for ops/alerting.
  t.assert.equal(serverC1.disconnectReasonCode, 0x8B, 'disconnectReasonCode recorded')

  // Second client exercises the opts-as-callback signature: disconnect(done).
  const c2 = connect({ clientId: 'srv-disc-2' })
  await once(c2, 'connect')
  await serverConnected('srv-disc-2')
  let cbCalled = false
  await new Promise(resolve => broker.clients['srv-disc-2'].disconnect(() => {
    cbCalled = true
    resolve()
  }))
  c2.end(true)
  t.assert.ok(cbCalled, 'disconnect(callback) invoked the callback')
})

test('MQTT 5.0 broker close clears a pending delayed will', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t)

  const willClient = connect({
    clientId: 'willclose-client',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: {
      topic: 'willclose/topic',
      payload: 'bye',
      qos: 0,
      properties: { willDelayInterval: 60 } // long enough to stay pending
    }
  })
  await once(willClient, 'connect')

  // Drop the connection so the will is scheduled (but not yet published). Poll
  // the broker-side state rather than sleeping a fixed interval (CI-load race).
  willClient.stream.destroy()
  while (broker.delayedWills.size < 1) await delay(5)
  t.assert.equal(broker.delayedWills.size, 1, 'delayed will is pending')

  // Closing the broker must clear the pending will timer (no leaked timer). The
  // helper's teardown close() is idempotent, so closing here as well is safe.
  await new Promise(resolve => broker.close(resolve))
  t.assert.equal(broker.delayedWills.size, 0, 'pending will cleared on close')
})

test('MQTT 5.0 Clean Start discards a prior session\'s queued messages', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  // Establish a persistable session and queue a QoS 1 message while offline.
  const sub1 = connect({ clientId: 'cleanstart', clean: false, properties: { sessionExpiryInterval: 60 } })
  await once(sub1, 'connect')
  await sub1.subscribeAsync('cleanstart/topic', { qos: 1 })
  sub1.end(true)
  await once(sub1, 'close')

  const pub = connect({ clientId: 'cleanstart-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('cleanstart/topic', 'stale', { qos: 1 })

  // Reconnect with Clean Start = true (but still a non-zero expiry): the prior
  // session — including its queued message — must be discarded. [MQTT-3.1.2-4]
  const sub2 = connect({ clientId: 'cleanstart', clean: true, properties: { sessionExpiryInterval: 60 } })
  const got = once(sub2, 'message').then(() => 'message')
  await once(sub2, 'connect')
  const result = await Promise.race([got, delay(300).then(() => 'timeout')])
  t.assert.equal(result, 'timeout', 'queued message from the discarded session not delivered')
})

// Positive contrast for the test above: the same queue-while-offline scenario,
// but a non-clean (resume) reconnect DOES receive the message — proving the
// queue was populated and that the clean-start case discards it specifically.
test('MQTT 5.0 a non-clean reconnect receives the prior session\'s queued messages', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)

  const sub1 = connect({ clientId: 'noclean', clean: false, properties: { sessionExpiryInterval: 60 } })
  await once(sub1, 'connect')
  await sub1.subscribeAsync('noclean/topic', { qos: 1 })
  sub1.end(true)
  await once(sub1, 'close')

  const pub = connect({ clientId: 'noclean-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('noclean/topic', 'queued', { qos: 1 })

  // Resume (clean:false): the queued message must be delivered.
  const sub2 = connect({ clientId: 'noclean', clean: false, properties: { sessionExpiryInterval: 60 } })
  const message = once(sub2, 'message')
  await once(sub2, 'connect')
  const [, payload] = await message
  t.assert.equal(payload.toString(), 'queued', 'queued message delivered on a non-clean resume')
})

test('MQTT 5.0 CONNECT with receiveMaximum 0 is rejected (Protocol Error)', async (t) => {
  t.plan(1)
  const { broker, port } = await createServerAndConnect(t)

  // mqtt.js won't send an invalid receiveMaximum, so inject a raw v5 CONNECT.
  const connErr = once(broker, 'connectionError')
  const raw = createConnection(port, 'localhost')
  t.after(() => raw.destroy())
  raw.on('error', () => {})
  raw.write(generate({
    cmd: 'connect',
    protocolVersion: 5,
    clientId: 'rm0',
    clean: true,
    keepalive: 0,
    properties: { receiveMaximum: 0 }
  }, { protocolVersion: 5 }))

  const [, err] = await connErr
  t.assert.match(err.message, /Receive Maximum/, 'rejected with a Receive Maximum protocol error')
})

// [GHSA-mq65-c8w6-xmq8] mqtt-packet parses a repeated property as an array but does
// not generate one, so these packets are built by hand
const twice = (...prop) => [prop.length * 2, ...prop, ...prop]
const connectPacket = (flags, props, ...payload) => {
  const body = [0, 4, 0x4d, 0x51, 0x54, 0x54, 5, flags, 0, 60, ...props, 0, 1, 0x61, ...payload]
  return Buffer.from([0x10, body.length, ...body])
}

for (const [name, packet] of [
  ['sessionExpiryInterval', connectPacket(0x02, twice(0x11, 0, 0, 0, 5))],
  ['receiveMaximum', connectPacket(0x02, twice(0x21, 0, 5))],
  // the will: its properties, topic 'w', payload 'x'
  ['willDelayInterval', connectPacket(0x06, [0], ...twice(0x18, 0, 0, 0, 5), 0, 1, 0x77, 0, 1, 0x78)]
]) {
  test(`MQTT 5.0 CONNECT with a repeated ${name} is rejected with 0x82`, async (t) => {
    t.plan(3)
    const { broker, port } = await createServerAndConnect(t, {
      brokerOptions: { preConnect: () => t.assert.fail('must not reach the hook') }
    })
    const connectionError = once(broker, 'connectionError')
    const raw = rawClient(t, port)
    raw.raw.write(packet)
    t.assert.equal((await raw.next()).reasonCode, 0x82)
    t.assert.match((await connectionError)[1].message, new RegExp(`^repeated ${name} property in CONNECT`))
    await raw.closed
    t.assert.equal(broker.connectedClients, 0)
  })
}

const publishPacket = props => Buffer.from([0x30, 4 + props.length, 0, 1, 0x74, ...props, 0x78])
for (const [name, cmd, packet] of [
  ['topicAlias', 'PUBLISH', publishPacket(twice(0x23, 0, 1))],
  ['responseTopic', 'PUBLISH', publishPacket(twice(0x08, 0, 3, 0x61, 0x2f, 0x23))],
  ['messageExpiryInterval', 'PUBLISH', publishPacket(twice(0x02, 0, 0, 0, 5))],
  ['subscriptionIdentifier', 'SUBSCRIBE', Buffer.from([0x82, 11, 0, 1, ...twice(0x0b, 5), 0, 1, 0x74, 0])],
  ['sessionExpiryInterval', 'DISCONNECT', Buffer.from([0xe0, 12, 0, ...twice(0x11, 0, 0, 0, 5)])]
]) {
  test(`MQTT 5.0 ${cmd} with a repeated ${name} is rejected with DISCONNECT 0x82`, async (t) => {
    t.plan(5)
    const { broker, port } = await createServerAndConnect(t, {
      brokerOptions: { authorizePublish: (client, packet, cb) => { if (client) t.assert.fail('must not be handled'); cb(null) } }
    })
    const clientError = once(broker, 'clientError')
    const ready = once(broker, 'clientReady')
    const raw = rawClient(t, port)
    raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
    await raw.next() // CONNACK
    const [client] = await ready
    raw.raw.write(packet)

    const disconnect = await raw.next()
    t.assert.equal(disconnect.cmd, 'disconnect')
    t.assert.equal(disconnect.reasonCode, 0x82)
    t.assert.equal((await clientError)[1].message, `repeated ${name} property in ${cmd}`)
    await raw.closed
    t.assert.equal(client._topicAliases?.size ?? 0, 0, 'no alias is stored')
    t.assert.equal(client.sessionExpiryInterval, 60, 'the CONNECT value is kept')
  })
}

for (const [name, value, reasonCode] of [
  ['sessionExpiryInterval', 9, 0x81],
  ['willDelayInterval', 0, 0x81],
  ['reasonString', 'x', 0x81],
  // valid in a PUBLISH, but only from the server [MQTT-3.3.4-6]
  ['subscriptionIdentifier', 7, 0x82]
]) {
  test(`MQTT 5.0 PUBLISH with ${name} is rejected with DISCONNECT 0x${reasonCode.toString(16)}`, async (t) => {
    t.plan(3)
    const { broker, port } = await createServerAndConnect(t)
    broker.on('publish', (packet, client) => { if (client) t.assert.fail('must not be forwarded') })
    const clientError = once(broker, 'clientError')
    const raw = rawClient(t, port)
    raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0 })
    await raw.next() // CONNACK
    raw.send({ cmd: 'publish', topic: 't', payload: 'x', qos: 0, properties: { [name]: value } })
    const disconnect = await raw.next()
    t.assert.equal(disconnect.cmd, 'disconnect')
    t.assert.equal(disconnect.reasonCode, reasonCode)
    t.assert.equal((await clientError)[1].message, `${name} property is not allowed in PUBLISH`)
    await raw.closed
  })
}

for (const [name, value] of [['sessionExpiryInterval', 9], ['topicAlias', 1], ['subscriptionIdentifier', 7]]) {
  test(`MQTT 5.0 CONNECT with ${name} in its will is rejected with 0x81`, async (t) => {
    t.plan(3)
    const { broker, port } = await createServerAndConnect(t, {
      brokerOptions: { preConnect: () => t.assert.fail('must not reach the hook') }
    })
    const connectionError = once(broker, 'connectionError')
    const raw = rawClient(t, port)
    raw.send({
      cmd: 'connect',
      protocolVersion: 5,
      clientId: 'a',
      clean: true,
      keepalive: 0,
      will: { topic: 'w', payload: Buffer.from('x'), qos: 0, retain: false, properties: { [name]: value } }
    })
    t.assert.equal((await raw.next()).reasonCode, 0x81)
    t.assert.equal((await connectionError)[1].message, `${name} property is not allowed in CONNECT will`)
    await raw.closed
    t.assert.equal(broker.connectedClients, 0)
  })
}

test('MQTT 5.0 every property allowed in a PUBLISH and a will is accepted', async (t) => {
  t.plan(2)
  const { broker, port } = await createServerAndConnect(t, { brokerOptions: { topicAliasMaximum: 1 } })
  const shared = {
    payloadFormatIndicator: true,
    messageExpiryInterval: 60,
    contentType: 'text/plain',
    responseTopic: 'r',
    correlationData: Buffer.from('c'),
    userProperties: { k: 'v' }
  }
  const raw = rawClient(t, port)
  raw.send({
    cmd: 'connect',
    protocolVersion: 5,
    clientId: 'a',
    clean: true,
    keepalive: 0,
    will: { topic: 'w', payload: Buffer.from('x'), qos: 0, retain: false, properties: { ...shared, willDelayInterval: 5 } }
  })
  t.assert.equal((await raw.next()).reasonCode, 0)
  const published = new Promise(resolve => broker.on('publish', (packet, client) => { if (client) resolve(packet) }))
  raw.send({ cmd: 'publish', topic: 't', payload: 'x', qos: 0, properties: { ...shared, topicAlias: 1 } })
  // a rejected client's will would be published instead
  t.assert.equal((await published).topic, 't')
})

for (const [name, interval, kept] of [
  ['non-finite', NaN, 0],
  ['fractional', 60.5, 1]
]) {
  test(`MQTT 5.0 a ${name} session expiry ${kept ? 'keeps' : 'ends'} the session without crashing the broker`, async (t) => {
    t.plan(1)
    const { broker, port } = await createServerAndConnect(t)
    const raw = rawClient(t, port)
    raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
    await raw.next() // CONNACK
    raw.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 't', qos: 1 }] })
    await raw.next() // SUBACK
    const client = broker.clients.a
    client.sessionExpiryInterval = interval
    await new Promise(resolve => client.close(resolve))
    await delay(10)
    t.assert.equal((await broker.persistence.subscriptionsByClient({ id: 'a' })).length, kept)
  })
}

test('a repeated property is rejected on a v4 client that switches the parser to v5', async (t) => {
  t.plan(1)
  const { broker, port } = await createServerAndConnect(t)
  // a stored subscription makes close() finish after the packets already read have run
  await broker.persistence.addSubscriptions({ id: 'a' }, [{ topic: 'stored', qos: 1 }])
  broker.on('publish', (packet, client) => { if (client) t.assert.fail('the PUBLISH must not be routed') })
  const raw = rawClient(t, port, 4)
  const connect = protocolVersion => generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion, clientId: 'a', clean: false, keepalive: 0 })
  raw.raw.write(Buffer.concat([connect(4), connect(5), publishPacket(twice(0x02, 0, 0, 0, 5))]))
  await raw.closed
  await delay(20)
  t.assert.equal(broker.connectedClients, 0)
})

test('MQTT 5.0 a repeated User Property is accepted [MQTT-3.3.2-18]', async (t) => {
  t.plan(1)
  const { broker, port } = await createServerAndConnect(t)
  const raw = rawClient(t, port)
  raw.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean: true, keepalive: 0 })
  await raw.next() // CONNACK
  const published = new Promise(resolve => broker.on('publish', (packet, client) => { if (client) resolve(packet) }))
  raw.send({ cmd: 'publish', topic: 't', payload: 'x', qos: 0, properties: { userProperties: { k: ['1', '2'] } } })
  t.assert.deepEqual([...(await published).properties.userProperties.k], ['1', '2'])
})

test('MQTT 5.0 SUBSCRIBE with subscriptionIdentifier 0 is rejected with DISCONNECT 0x82', async (t) => {
  t.plan(2)
  const { broker, connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'si0', reconnectPeriod: 0 })
  await once(client, 'connect')

  // mqtt.js won't send an out-of-range identifier; inject a raw SUBSCRIBE.
  const clientError = once(broker, 'clientError')
  const disc = once(client, 'disconnect')
  client.stream.write(generate({
    cmd: 'subscribe',
    messageId: 1,
    subscriptions: [{ topic: 'si/topic', qos: 0 }],
    properties: { subscriptionIdentifier: 0 }
  }, { protocolVersion: 5 }))

  const [, err] = await clientError
  t.assert.match(err.message, /subscription identifier/, 'protocol error surfaced')
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x82, '0x82 Protocol Error on the wire')
})

test('MQTT 5.0 broker.close() sends DISCONNECT 0x8B to connected v5 clients', async (t) => {
  t.plan(1)
  const { broker, connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'shutdown', reconnectPeriod: 0 })
  await once(client, 'connect')
  while (!broker.clients.shutdown?.connected) await delay(5)

  const disc = once(client, 'disconnect')
  broker.close() // teardown's close() is idempotent
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x8B, 'Server shutting down reason on the wire')
})

test('MQTT 5.0 unauthorized QoS 0 publish is dropped silently, connection stays up', async (t) => {
  t.plan(3)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: {
      authorizePublish: (client, packet, cb) => cb(packet.topic.startsWith('denied') ? new Error('no') : null)
    }
  })
  const sub = connect({ clientId: 'unauth0-sub' })
  await once(sub, 'connect')
  await sub.subscribeAsync('denied/+')
  let received = false
  sub.on('message', () => { received = true })

  const pub = connect({ clientId: 'unauth0-pub', reconnectPeriod: 0 })
  await once(pub, 'connect')
  // v5: an unauthorized QoS 0 publish has no ack to carry a reason code, so it is
  // dropped silently and the connection stays up (matching the QoS>0 0x87 posture)
  // while still surfacing the authz failure on clientError.
  const clientError = once(broker, 'clientError')
  await pub.publishAsync('denied/x', 'data', { qos: 0 })
  const [, err] = await clientError
  await delay(20) // short settle to confirm non-delivery (clientError already awaited)

  t.assert.ok(err, 'unauthorized publish surfaced a clientError')
  t.assert.equal(pub.connected, true, 'connection stays up')
  t.assert.equal(received, false, 'unauthorized QoS 0 message not delivered')
})

test('MQTT 5.0 broker close emits willDropped for a pending delayed will', async (t) => {
  t.plan(1)
  const { broker, connect } = await createServerAndConnect(t)
  const willClient = connect({
    clientId: 'willdrop',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: { topic: 'willdrop/t', payload: 'x', qos: 0, properties: { willDelayInterval: 60 } }
  })
  await once(willClient, 'connect')
  while (!broker.clients.willdrop?.connected) await delay(5)

  // Closing the broker can't time the delayed will; it is dropped observably.
  const dropped = once(broker, 'willDropped')
  broker.close() // teardown's close() is idempotent
  const [client] = await dropped
  t.assert.equal(client.id, 'willdrop', 'willDropped emitted for the pending delayed will')
})

test('MQTT 5.0 pendingSessionsLimit publishes an over-cap delayed will immediately', async (t) => {
  t.plan(3)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { pendingSessionsLimit: 1 }
  })
  const watcher = connect({ clientId: 'willcap-watch' })
  await once(watcher, 'connect')
  await watcher.subscribeAsync('willcap/+')

  // First delayed will takes the single pending-will slot (stays delayed).
  const a = connect({
    clientId: 'willcap-a',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: { topic: 'willcap/a', payload: 'a', qos: 0, properties: { willDelayInterval: 60 } }
  })
  await once(a, 'connect')
  a.stream.destroy()
  while (broker.delayedWills.size < 1) await delay(5)

  // Second exceeds the cap → its will is published immediately, not queued, and
  // the trip is observable. finish() schedules the will before session-expiry,
  // so the first sessionLimitReached carries the will-delay discriminator.
  const limit = once(broker, 'sessionLimitReached')
  const got = once(watcher, 'message')
  const b = connect({
    clientId: 'willcap-b',
    reconnectPeriod: 0,
    properties: { sessionExpiryInterval: 60 },
    will: { topic: 'willcap/b', payload: 'b', qos: 0, properties: { willDelayInterval: 60 } }
  })
  await once(b, 'connect')
  b.stream.destroy()
  const [, payload] = await got
  t.assert.equal(payload.toString(), 'b', 'over-cap delayed will published immediately')
  const [climit, info] = await limit
  t.assert.equal(climit.id, 'willcap-b', 'sessionLimitReached fired for the over-cap client')
  t.assert.equal(info.reason, 'willDelay', 'discriminator marks the will-delay path')
})

test('MQTT 5.0 oversized frame is rejected from its declared length before full buffering', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t, {
    brokerOptions: { maximumPacketSize: 50 }
  })
  const client = connect({ clientId: 'chunked-big', reconnectPeriod: 0 })
  await once(client, 'connect')

  // Raw PUBLISH fixed header declaring a 200-byte remaining length, but only a
  // couple of payload bytes sent: the broker rejects from the declared length
  // (read-path guard) before the rest of the body arrives.
  const disc = once(client, 'disconnect')
  client.stream.write(Buffer.from([0x30, 0xC8, 0x01, 0x00, 0x03]))
  const [packet] = await disc
  t.assert.equal(packet.reasonCode, 0x95, 'rejected with 0x95 from the declared length')
})

test('MQTT 5.0 a violation after a server DISCONNECT closes without a second report', async (t) => {
  t.plan(3)
  const { port, broker } = await createServerAndConnect(t, { brokerOptions: { maximumPacketSize: 50 } })
  const c = rawClient(t, port)
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'after-disc', keepalive: 0 })
  await c.next()
  const client = broker.clients['after-disc']
  // as if a DISCONNECT (e.g. 0x8E) had just been written, its close not yet run
  client._disconnectSent = true
  let errors = 0
  broker.on('clientError', () => { errors++ })
  // PUBLISH header declaring 200 bytes, over maximumPacketSize
  c.raw.write(Buffer.from([0x30, 0xC8, 0x01, 0x00, 0x03]))
  await c.closed
  t.assert.equal(errors, 0, 'no clientError for a client already sent DISCONNECT')
  t.assert.equal(client.disconnectReasonCode, null, 'reason code not overwritten')
  t.assert.ok(client._rejecting, 'reading stopped')
})

test('MQTT 5.0 CONNECT with an invalid will topic is rejected with 0x90 [MQTT-4.7.1-1]', async (t) => {
  t.plan(4)
  const { broker, port } = await createServerAndConnect(t)
  const connectionError = once(broker, 'connectionError')
  const c = rawClient(t, port)
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'bad-will', keepalive: 0, will: { topic: 'a/#', payload: Buffer.from('x'), qos: 0, retain: false } })
  const connack = await c.next()
  t.assert.equal(connack.cmd, 'connack')
  t.assert.equal(connack.reasonCode, 0x90)
  await c.closed
  t.assert.equal((await connectionError)[1].message, '# is not allowed in will')
  t.assert.equal(await broker.persistence.getWill({ id: 'bad-will' }), undefined)
})

test('MQTT 5.0 Retain Handling 2 does not send retained on subscribe', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)
  const pub = connect({ clientId: 'rh2-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('rh2/topic', 'retained', { retain: true })

  const sub = connect({ clientId: 'rh2-sub' })
  await once(sub, 'connect')
  const got = once(sub, 'message').then(() => 'message')
  await sub.subscribeAsync('rh2/topic', { qos: 0, rh: 2 })
  const result = await Promise.race([got, delay(300).then(() => 'timeout')])
  t.assert.equal(result, 'timeout', 'rh=2 suppresses retained on subscribe')
})

test('MQTT 5.0 Retain Handling 1 sends retained only for a new subscription', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)
  const pub = connect({ clientId: 'rh1-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('rh1/topic', 'retained', { retain: true })

  const sub = connect({ clientId: 'rh1-sub' })
  await once(sub, 'connect')
  // First (new) subscription with rh=1 → retained delivered.
  const first = once(sub, 'message')
  await sub.subscribeAsync('rh1/topic', { qos: 0, rh: 1 })
  const [, p1] = await first
  t.assert.equal(p1.toString(), 'retained', 'new subscription gets retained')
  // Re-subscribe (already exists) with rh=1 → no retained re-sent.
  const second = once(sub, 'message').then(() => 'message')
  await sub.subscribeAsync('rh1/topic', { qos: 0, rh: 1 })
  // [MQTT-3.3.1-10] replacing it with new options is still not a new subscription
  await sub.subscribeAsync('rh1/topic', { qos: 1, rh: 1 })
  const result = await Promise.race([second, delay(300).then(() => 'timeout')])
  t.assert.equal(result, 'timeout', 're-subscription does not re-send retained')
})

test('MQTT 5.0 $share subscribe is refused with 0x9E (shared subs unavailable)', async (t) => {
  t.plan(2)
  const { connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'share-sub' })
  await once(client, 'connect')
  const subacks = []
  client.on('packetreceive', p => { if (p.cmd === 'suback') subacks.push(p) })
  try {
    await client.subscribeAsync('$share/grp/topic')
  } catch { /* mqtt.js rejects on a >= 0x80 SUBACK reason code */ }
  while (subacks.length === 0) await delay(5)
  t.assert.equal(subacks[0].granted?.[0], 0x9E, 'shared subscription refused with 0x9E')
  t.assert.equal(subacks[0].properties?.reasonString, 'shared subscriptions are not supported', 'SUBACK reason string [#823]')
})

test('MQTT 5.0 DISCONNECT cannot raise Session Expiry when CONNECT declared 0', async (t) => {
  t.plan(1)
  const { broker, connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'disc-se0', clean: false, properties: { sessionExpiryInterval: 0 } })
  await once(client, 'connect')
  const clientError = once(broker, 'clientError')
  // Illegal: a non-zero Session Expiry on DISCONNECT when CONNECT declared 0.
  client.end(false, { properties: { sessionExpiryInterval: 60 } })
  const [, err] = await clientError
  t.assert.match(err.message, /Session Expiry/, 'protocol error surfaced; value ignored')
})

test('MQTT 5.0 CONNECT with an Authentication Method is rejected with 0x8C', async (t) => {
  t.plan(1)
  const { broker, port } = await createServerAndConnect(t)
  const connErr = once(broker, 'connectionError')
  const raw = createConnection(port, 'localhost')
  t.after(() => raw.destroy())
  raw.on('error', () => {})
  raw.write(generate({
    cmd: 'connect',
    protocolVersion: 5,
    clientId: 'authm',
    clean: true,
    keepalive: 0,
    properties: { authenticationMethod: 'SCRAM-SHA-1' }
  }, { protocolVersion: 5 }))
  const [, err] = await connErr
  t.assert.match(err.message, /authentication method/, 'rejected with bad authentication method')
})

test('MQTT 5.0 retained message on subscribe carries the Subscription Identifier', async (t) => {
  t.plan(1)
  const { connect } = await createServerAndConnect(t)
  const pub = connect({ clientId: 'retsi-pub' })
  await once(pub, 'connect')
  await pub.publishAsync('retsi/topic', 'retained', { retain: true })

  const sub = connect({ clientId: 'retsi-sub' })
  await once(sub, 'connect')
  const message = once(sub, 'message')
  await sub.subscribeAsync('retsi/topic', { qos: 0, properties: { subscriptionIdentifier: 7 } })
  const [, , packet] = await message
  t.assert.equal(packet.properties?.subscriptionIdentifier, 7, 'retained delivery carries the SI')
})

test('MQTT 5.0 publish with a wildcard Response Topic is rejected', async (t) => {
  t.plan(1)
  const { broker, connect } = await createServerAndConnect(t)
  const client = connect({ clientId: 'rt-bad', reconnectPeriod: 0 })
  await once(client, 'connect')
  const clientError = once(broker, 'clientError')
  client.publish('rt/topic', 'data', { properties: { responseTopic: 'reply/+/x' } })
  const [, err] = await clientError
  t.assert.match(err.message, /Response Topic/, 'wildcard response topic rejected')
})

test('MQTT 5.0 two oversized packets in one TCP segment are rejected once (latch)', async (t) => {
  t.plan(1)
  const { broker, connect } = await createServerAndConnect(t, {
    brokerOptions: { maximumPacketSize: 120 }
  })
  const client = connect({ clientId: 'two-big', reconnectPeriod: 0 })
  await once(client, 'connect')

  let errors = 0
  broker.on('clientError', () => { errors++ })
  // Two complete oversized PUBLISH frames in a single write: the parser emits
  // both synchronously within one parse() → handle() → rejectPacketTooLarge
  // twice. The latch must collapse them to a single clientError + DISCONNECT.
  const big = generate(
    { cmd: 'publish', topic: 'big/topic', payload: Buffer.alloc(200), qos: 0 },
    { protocolVersion: 5 }
  )
  client.stream.write(Buffer.concat([big, big]))
  await once(client, 'disconnect')
  await delay(50)
  t.assert.equal(errors, 1, 'rejected once despite two oversized frames in one segment')
})

test('MQTT 5.0 CONNECT with Authentication Data but no Method is a Protocol Error (0x82)', async (t) => {
  t.plan(1)
  const { broker, port } = await createServerAndConnect(t)
  const connErr = once(broker, 'connectionError')
  const raw = createConnection(port, 'localhost')
  t.after(() => raw.destroy())
  raw.on('error', () => {})
  raw.write(generate({
    cmd: 'connect',
    protocolVersion: 5,
    clientId: 'authd',
    clean: true,
    keepalive: 0,
    properties: { authenticationData: Buffer.from('x') }
  }, { protocolVersion: 5 }))
  const [, err] = await connErr
  t.assert.match(err.message, /authentication data/, 'rejected: auth data without method')
})

// [GHSA-5jvp-3p2v-5qgf] v5 clients are told the inbound QoS 2 window and get 0x93 past it
test('MQTT 5.0 inbound QoS 2 receive window: broker disconnects with 0x93 past maxInflightInbound', async (t) => {
  t.plan(8)
  const { port, broker } = await createServerAndConnect(t, { brokerOptions: { maxInflightInbound: 2 } })
  const c = rawClient(t, port)
  const clientError = once(broker, 'clientError')

  // persistent session: a clean close would wipe the dedup store and hide what was stored
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'rw-cap', keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  t.assert.equal((await c.next()).properties?.receiveMaximum, 2, 'maxInflightInbound advertised as receiveMaximum')

  for (const messageId of [1, 2]) {
    c.send({ cmd: 'publish', topic: 'q2/win', payload: 'x', qos: 2, messageId })
    t.assert.equal((await c.next()).cmd, 'pubrec', `pubrec for message ${messageId}`)
  }

  c.send({ cmd: 'publish', topic: 'q2/win', payload: 'x', qos: 2, messageId: 3 })
  t.assert.equal((await c.next()).reasonCode, 0x93, '0x93 Receive Maximum exceeded')
  const [, err] = await clientError
  t.assert.match(err.message, /^receiveMaximum exceeded: 2 /, 'clientError names the limit that applied')
  await c.closed
  for (const messageId of [1, 2]) {
    t.assert.ok(await broker.persistence.incomingGetPacket({ id: 'rw-cap' }, { messageId }), `message ${messageId} kept for dedup`)
  }
  await t.assert.rejects(
    broker.persistence.incomingGetPacket({ id: 'rw-cap' }, { messageId: 3 }),
    'over-limit packet was not persisted'
  )
})

test('MQTT 5.0 inbound QoS 2 receive window: advertised receiveMaximum governs over maxInflightInbound', async (t) => {
  t.plan(3)
  const { port } = await createServerAndConnect(t, { brokerOptions: { receiveMaximum: 1, maxInflightInbound: 100 } })
  const c = rawClient(t, port)

  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'rw-rm', keepalive: 0 })
  t.assert.equal((await c.next()).properties?.receiveMaximum, 1, 'broker advertised receiveMaximum=1')

  c.send({ cmd: 'publish', topic: 'q2/rm', payload: 'x', qos: 2, messageId: 1 })
  t.assert.equal((await c.next()).cmd, 'pubrec')

  c.send({ cmd: 'publish', topic: 'q2/rm', payload: 'x', qos: 2, messageId: 2 })
  t.assert.equal((await c.next()).reasonCode, 0x93, 'second in-flight exceeds advertised receiveMaximum=1')
})

test('MQTT 5.0 receiveMaximum cannot lift the maxInflightInbound cap', async (t) => {
  t.plan(2)
  const capped = await createServerAndConnect(t, { brokerOptions: { receiveMaximum: 65535, maxInflightInbound: 2 } })
  const c = rawClient(t, capped.port)
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'rw-max', keepalive: 0 })
  t.assert.equal((await c.next()).properties?.receiveMaximum, 2, 'advertised value capped to maxInflightInbound')

  const open = await createServerAndConnect(t, { brokerOptions: { receiveMaximum: 0, maxInflightInbound: 0 } })
  const d = rawClient(t, open.port)
  d.send({ cmd: 'connect', protocolVersion: 5, clientId: 'rw-none', keepalive: 0 })
  t.assert.equal((await d.next()).properties?.receiveMaximum, undefined, 'nothing advertised when both are 0')
})

test('MQTT 5.0 inbound QoS 2 receive window: a burst past the limit is rejected once', async (t) => {
  t.plan(3)
  const { port, broker } = await createServerAndConnect(t, { brokerOptions: { maxInflightInbound: 1 } })
  const c = rawClient(t, port)
  const errors = []
  broker.on('clientError', (_, err) => errors.push(err))

  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'rw-burst', keepalive: 0 })
  await c.next()
  // one TCP write: the parser hands all four to the broker before close() runs
  c.raw.write(Buffer.concat([1, 2, 3, 4].map(messageId =>
    c.encode({ cmd: 'publish', topic: 'q2/burst', payload: 'x', qos: 2, messageId }))))
  await c.closed

  const cmds = c.seen.map(p => p.cmd)
  t.assert.equal(cmds.filter(cmd => cmd === 'disconnect').length, 1, 'one DISCONNECT')
  t.assert.equal(cmds.at(-1), 'disconnect', 'nothing is sent after the DISCONNECT [MQTT-3.14.4-1]')
  t.assert.equal(errors.length, 1, 'one clientError')
})

test('MQTT 3.1.1 clients ignore receiveMaximum and keep the maxInflightInbound drop', async (t) => {
  t.plan(5)
  const { port, broker } = await createServerAndConnect(t, { brokerOptions: { receiveMaximum: 1, maxInflightInbound: 3 } })
  const c = rawClient(t, port, 4)
  const clientError = once(broker, 'clientError')

  c.send({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clientId: 'rw-v4', clean: true, keepalive: 0 })
  t.assert.equal((await c.next()).cmd, 'connack')
  for (const messageId of [1, 2, 3]) {
    c.send({ cmd: 'publish', topic: 'q2/v4', payload: 'x', qos: 2, messageId })
    t.assert.equal((await c.next()).cmd, 'pubrec', `pubrec for message ${messageId}`)
  }
  c.send({ cmd: 'publish', topic: 'q2/v4', payload: 'x', qos: 2, messageId: 4 })
  const [, err] = await clientError
  t.assert.match(err.message, /^maxInflightInbound exceeded: 3 /, 'v3 error text unchanged from 2.0.0')
  await c.closed
})

// [GHSA-p8r9-qf8w-p73r] an expired v5 session must not leave its QoS 2 dedup entries behind
test('MQTT 5.0 session expiry discards the inbound QoS 2 dedup store', async (t) => {
  t.plan(3)
  const { port, broker } = await createServerAndConnect(t)
  const c = rawClient(t, port)

  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'exp-q2', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 1 } })
  t.assert.equal((await c.next()).cmd, 'connack')
  c.send({ cmd: 'publish', topic: 'q2/exp', payload: 'x', qos: 2, messageId: 7 })
  t.assert.equal((await c.next()).cmd, 'pubrec')

  const expired = once(broker, 'sessionExpired')
  c.raw.destroy()
  await expired
  await eventually(() => broker.persistence.incomingGetPacket({ id: 'exp-q2' }, { messageId: 7 })
    .then(() => { throw new Error('still stored') }, () => {}))
  t.assert.ok(true, 'dedup entry removed with the session')
})

const gone = (broker, id, messageId) => broker.persistence.incomingGetPacket({ id }, { messageId })
  .then(() => { throw new Error('still stored') }, () => {})

test('MQTT 5.0 a takeover of a persistent session keeps the inbound QoS 2 dedup store', async (t) => {
  t.plan(2)
  const { port, broker } = await createServerAndConnect(t)
  const a = rawClient(t, port)
  a.send({ cmd: 'connect', protocolVersion: 5, clientId: 'to-q2', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  await a.next()
  a.send({ cmd: 'publish', topic: 'q2/to', payload: 'x', qos: 2, messageId: 9 })
  t.assert.equal((await a.next()).cmd, 'pubrec')

  const b = rawClient(t, port)
  b.send({ cmd: 'connect', protocolVersion: 5, clientId: 'to-q2', clean: false, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  await b.next()
  await a.closed
  const stored = await broker.persistence.incomingGetPacket({ id: 'to-q2' }, { messageId: 9 })
  t.assert.equal(stored.messageId, 9, 'dedup entry kept for the resuming connection')
})

// [GHSA-p8r9-qf8w-p73r] a session that ends with its connection takes its dedup entries with it, takeover or not
test('MQTT 5.0 a takeover of a session with expiry 0 discards the inbound QoS 2 dedup store', async (t) => {
  t.plan(3)
  const { port, broker } = await createServerAndConnect(t)
  const a = rawClient(t, port)
  a.send({ cmd: 'connect', protocolVersion: 5, clientId: 'to-q2-0', clean: true, keepalive: 0 })
  await a.next()
  a.send({ cmd: 'publish', topic: 'q2/to', payload: 'x', qos: 2, messageId: 9 })
  t.assert.equal((await a.next()).cmd, 'pubrec')

  const b = rawClient(t, port)
  b.send({ cmd: 'connect', protocolVersion: 5, clientId: 'to-q2-0', clean: false, keepalive: 0 })
  t.assert.equal((await b.next()).sessionPresent, false)
  await a.closed
  await eventually(() => gone(broker, 'to-q2-0', 9))
  t.assert.ok(true, 'dedup entry removed with the ended session')
})

// [GHSA-p8r9-qf8w-p73r] [MQTT-3.1.2-4] Clean Start discards a stored session's dedup entries
test('MQTT 5.0 Clean Start discards the inbound QoS 2 dedup store of a stored session', async (t) => {
  t.plan(3)
  const { port, broker } = await createServerAndConnect(t)
  const a = rawClient(t, port)
  a.send({ cmd: 'connect', protocolVersion: 5, clientId: 'cs-q2', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  await a.next()
  a.send({ cmd: 'publish', topic: 'q2/cs', payload: 'x', qos: 2, messageId: 7 })
  t.assert.equal((await a.next()).cmd, 'pubrec')
  a.raw.destroy()
  await a.closed
  await broker.persistence.incomingGetPacket({ id: 'cs-q2' }, { messageId: 7 })

  const b = rawClient(t, port)
  b.send({ cmd: 'connect', protocolVersion: 5, clientId: 'cs-q2', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  t.assert.equal((await b.next()).sessionPresent, false)
  await eventually(() => gone(broker, 'cs-q2', 7))
  t.assert.ok(true, 'dedup entry removed by Clean Start')
})

// [GHSA-7rcr-g932-x8pv] a refused $share filter is never stored, so it must not use up a maxSubscriptions slot
test('MQTT 5.0 a refused shared subscription does not count against maxSubscriptions', async (t) => {
  t.plan(4)
  const { port } = await createServerAndConnect(t, { brokerOptions: { maxSubscriptions: 1 } })
  const c = rawClient(t, port)

  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'share-cap', keepalive: 0 })
  t.assert.equal((await c.next()).cmd, 'connack')
  c.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: '$share/g/a', qos: 0 }, { topic: 'b', qos: 0 }] })
  t.assert.deepEqual((await c.next()).granted, [0x9E, 0], '0x9E for $share, b granted')
  c.send({ cmd: 'subscribe', messageId: 2, subscriptions: [{ topic: 'c', qos: 0 }] })
  const suback = await c.next()
  t.assert.deepEqual(suback.granted, [0x97], 'the one slot is taken by b')
  t.assert.equal(suback.properties?.reasonString, 'subscription quota exceeded')
})

test('MQTT 5.0 SUBSCRIBE over maxSubscriptions mixes 0x97 and 0x9E per filter', async (t) => {
  t.plan(3)
  const { port } = await createServerAndConnect(t, { brokerOptions: { maxSubscriptions: 1 } })
  const c = rawClient(t, port)

  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'cap-mix', keepalive: 0 })
  t.assert.equal((await c.next()).cmd, 'connack')
  c.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'a', qos: 0 }, { topic: 'b', qos: 0 }, { topic: '$share/g/c', qos: 0 }] })
  t.assert.deepEqual((await c.next()).granted, [0, 0x97, 0x9E])
  c.send({ cmd: 'subscribe', messageId: 2, subscriptions: [{ topic: 'a', qos: 1 }] })
  t.assert.deepEqual((await c.next()).granted, [1], 'a held filter can still be resubscribed at the cap')
})

// [GHSA-c2x5-2w4r-hm72] v5 UNSUBACK codes next to main's held-filters-only reporting
test('MQTT 5.0 UNSUBSCRIBE reports per-filter codes and only removes held filters', async (t) => {
  t.plan(4)
  const { port, broker } = await createServerAndConnect(t)
  const c = rawClient(t, port)

  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'unsub-mix', keepalive: 0 })
  await c.next()
  c.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'u/a', qos: 0 }] })
  await c.next()

  const unsubscribed = once(broker, 'unsubscribe')
  c.send({ cmd: 'unsubscribe', messageId: 2, unsubscriptions: ['u/a', 'u/b', 'u/a'] })
  const unsuback = await c.next()
  t.assert.equal(unsuback.cmd, 'unsuback')
  t.assert.deepEqual(unsuback.granted, [0x00, 0x11, 0x00], 'held, never held, held (repeated)')
  const [removed] = await unsubscribed
  t.assert.deepEqual(removed, ['u/a'], 'only the held filter is reported, once')

  broker.publish({ topic: 'u/a', payload: Buffer.from('x'), qos: 0 }, () => {})
  await delay(50)
  t.assert.equal(c.seen.filter(p => p.cmd === 'publish').length, 0, 'nothing delivered after unsubscribe')
})

test('MQTT 5.0 resubscribing with only a new Subscription Identifier replaces the subscription', async (t) => {
  t.plan(3)
  const { port, broker } = await createServerAndConnect(t)
  const sys = []
  await new Promise(resolve => broker.subscribe(`$SYS/${broker.id}/new/subscribes`, (packet, cb) => {
    sys.push(JSON.parse(packet.payload))
    cb()
  }, resolve))
  const c = rawClient(t, port)
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'si-resub', keepalive: 0 })
  await c.next()

  for (const [messageId, subscriptionIdentifier] of [[1, 1], [2, 2], [3, 2]]) {
    c.send({ cmd: 'subscribe', messageId, properties: { subscriptionIdentifier }, subscriptions: [{ topic: 'si/t', qos: 0 }] })
    await c.next()
  }
  await eventually(() => { if (sys.length < 2) throw new Error('waiting for $SYS') })
  await delay(20)
  t.assert.equal(sys.length, 2, 'new and SI-changed subscriptions are reported, the identical one is not')

  broker.publish({ topic: 'si/t', payload: Buffer.from('x'), qos: 0 }, () => {})
  const delivered = await c.next()
  t.assert.equal(delivered.cmd, 'publish')
  t.assert.equal(delivered.properties?.subscriptionIdentifier, 2, 'the new identifier is echoed')
})

// [GHSA-mc7q-4fqm-xcc7] a stored $share filter refused on a v5 restore must leave the store
test('MQTT 5.0 restoring a stored $share filter removes it from persistence', async (t) => {
  t.plan(2)
  const { port, broker } = await createServerAndConnect(t)
  const v4 = rawClient(t, port, 4)
  v4.send({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clientId: 'share-restore', clean: false, keepalive: 0 })
  await v4.next()
  // v3.1.1 has no shared subscriptions: the filter is stored literally
  v4.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: '$share/g/x', qos: 1 }] })
  await v4.next()
  const topics = async () => (await broker.persistence.subscriptionsByClient({ id: 'share-restore' })).map(s => s.topic)
  t.assert.deepEqual(await topics(), ['$share/g/x'])
  v4.raw.destroy()
  await v4.closed

  const v5 = rawClient(t, port)
  v5.send({ cmd: 'connect', protocolVersion: 5, clientId: 'share-restore', clean: false, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  await v5.next()
  await eventually(async () => {
    if ((await topics()).length) throw new Error('still stored')
  })
  t.assert.ok(true, 'refused $share filter left the store')
})

// [MQTT-3.8.3-3] a no-local subscription doesn't raise the QoS of the client's own publish [MQTT-3.3.5-1]
test('MQTT 5.0 no-local subscription is left out of the overlap QoS for own publishes', async (t) => {
  t.plan(2)
  const { port } = await createServerAndConnect(t)
  const c = rawClient(t, port)
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'nl-overlap', clean: true, keepalive: 0 })
  await c.next()
  c.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'a/#', qos: 2, nl: true }, { topic: 'a/b', qos: 0 }] })
  await c.next()
  c.send({ cmd: 'publish', topic: 'a/b', payload: Buffer.from('x'), qos: 1, messageId: 2 })
  const packets = [await c.next(), await c.next()]
  const delivered = packets.find(p => p.cmd === 'publish')
  t.assert.equal(delivered.topic, 'a/b')
  t.assert.equal(delivered.qos, 0, 'only the QoS 0 subscription may deliver it')
})

// [MQTT-3.8.3-3]
for (const [name, subscriptions, expected] of [
  ['a no-local filter first', [{ topic: '#', qos: 1, nl: true }, { topic: 'a/b', qos: 1 }], ['2', '3', '4']],
  ['a no-local filter last', [{ topic: 'a/b', qos: 1 }, { topic: '#', qos: 1, nl: true }], ['2', '3', '4']],
  ['only no-local filters', [{ topic: '#', qos: 1, nl: true }, { topic: 'a/b', qos: 1, nl: true }], []]
]) {
  test(`MQTT 5.0 a persistent client's own publishes with ${name}`, { timeout: 5000 }, async (t) => {
    const { broker, port } = await createServerAndConnect(t)
    broker.on('clientError', (client, err) => t.assert.fail(err))
    const { persistence } = broker
    const { outgoingUpdate } = persistence
    let updates = 0
    persistence.outgoingUpdate = function (...args) {
      updates++
      return outgoingUpdate.apply(this, args)
    }
    const c = rawClient(t, port)
    c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'nl-own', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
    await c.next()
    c.send({ cmd: 'subscribe', messageId: 1, subscriptions })
    await c.next()
    const messageIds = [2, 3, 4]
    let left = messageIds.length
    const published = new Promise(resolve => broker.on('publish', p => p.topic === 'a/b' && --left === 0 && resolve()))
    for (const messageId of messageIds) {
      c.send({ cmd: 'publish', topic: 'a/b', payload: Buffer.from(`${messageId}`), qos: 1, messageId })
    }
    const packets = []
    while (packets.length < messageIds.length + expected.length) packets.push(await c.next()) // PUBACKs included
    const received = packets.filter(p => p.cmd === 'publish')
    t.assert.deepEqual(received.map(p => p.payload.toString()), expected)
    for (const { messageId } of received) c.send({ cmd: 'puback', messageId })
    await published
    await eventually(async () => {
      if ((await persistence.outgoingStream({ id: 'nl-own' }).toArray()).length) throw new Error('still in the outgoing queue')
    })
    t.assert.equal(updates, messageIds.length, 'each copy is sent or cleared once')
  })
}

test('MQTT 5.0 an own publish that is not sent does not affect other messages of the client', { timeout: 5000 }, async (t) => {
  const { broker, port } = await createServerAndConnect(t)
  broker.on('clientError', (client, err) => t.assert.fail(err))
  const c = rawClient(t, port)
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'nl-own', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  await c.next()
  c.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'own', qos: 1, nl: true }, { topic: 'other', qos: 1 }] })
  await c.next()

  const { persistence } = broker
  const { outgoingEnqueueCombi } = persistence
  let slow = true
  // the first message on `other` reaches the client after the one on `own`, the second one right behind it
  persistence.outgoingEnqueueCombi = async function (subs, packet) {
    await outgoingEnqueueCombi.call(this, subs, packet)
    if (packet.topic === 'other' && slow) {
      slow = false
      await delay(30)
    }
  }
  const publish = (topic, payload) => new Promise(resolve => broker.publish({ topic, payload, qos: 1, clientId: topic === 'own' ? 'nl-own' : 'x' }, resolve))
  await Promise.all([publish('other', 'first'), publish('own', 'own')])
  const packet = await c.next()
  t.assert.equal(packet.payload.toString(), 'first', 'sent although the own message came first')
  c.send({ cmd: 'puback', messageId: packet.messageId })

  await Promise.all([publish('own', 'own'), publish('other', 'second')])
  const second = await c.next()
  t.assert.equal(second.payload.toString(), 'second')
  c.send({ cmd: 'puback', messageId: second.messageId })
  await eventually(async () => {
    const queued = await persistence.outgoingStream({ id: 'nl-own' }).toArray()
    if (queued.length) throw new Error('still in the outgoing queue')
  })
})

test('MQTT 5.0 a QoS 0 publish is not sent back to its publisher on a no-local filter', { timeout: 5000 }, async (t) => {
  const { broker, port } = await createServerAndConnect(t)
  const c = rawClient(t, port)
  c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'nl-qos0', clean: true, keepalive: 0 })
  await c.next()
  c.send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: '#', qos: 1, nl: true }] })
  await c.next()
  const published = new Promise(resolve => broker.on('publish', p => p.topic === 'a/b' && resolve()))
  c.send({ cmd: 'publish', topic: 'a/b', payload: Buffer.from('x'), qos: 0 })
  await published
  await delay(20)
  c.send({ cmd: 'pingreq' })
  t.assert.equal((await c.next()).cmd, 'pingresp')
})

// [GHSA-qx9p-r7fr-xmm4]
test('MQTT 5.0 inbound QoS 2 receive window: receiveMaximum holds across a non-clean reconnect', async (t) => {
  t.plan(9)
  const { port, broker } = await createServerAndConnect(t, { brokerOptions: { maxInflightInbound: 2 } })

  const c1 = rawClient(t, port)
  c1.send({ cmd: 'connect', protocolVersion: 5, clientId: 'rw-cross', clean: true, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  t.assert.equal((await c1.next()).properties?.receiveMaximum, 2, 'maxInflightInbound advertised as receiveMaximum')

  for (const messageId of [1, 2]) {
    c1.send({ cmd: 'publish', topic: 'q2/x', payload: 'x', qos: 2, messageId })
    t.assert.equal((await c1.next()).cmd, 'pubrec', `pubrec for message ${messageId}`)
  }
  c1.send({ cmd: 'publish', topic: 'q2/x', payload: 'x', qos: 2, messageId: 3 })
  t.assert.equal((await c1.next()).reasonCode, 0x93, '0x93 past the window on the first connection')
  await c1.closed

  const c2 = rawClient(t, port)
  c2.send({ cmd: 'connect', protocolVersion: 5, clientId: 'rw-cross', clean: false, keepalive: 0, properties: { sessionExpiryInterval: 60 } })
  t.assert.equal((await c2.next()).reasonCode, 0, 'reconnect accepted')
  t.assert.equal(broker._inboundWindows.get('rw-cross').size, 2, 'the window is kept')

  // a fresh publish past the retained count must be rejected with 0x93, not granted a fresh budget
  const clientError = once(broker, 'clientError')
  c2.send({ cmd: 'publish', topic: 'q2/x', payload: 'x', qos: 2, messageId: 10 })
  t.assert.equal((await c2.next()).reasonCode, 0x93, '0x93 on a fresh id past the retained window')
  const [, err] = await clientError
  t.assert.match(err.message, /^receiveMaximum exceeded: 2 /, 'clientError names the applied limit')
  await c2.closed

  const kept = []
  for (const messageId of [1, 2, 10]) {
    try { await broker.persistence.incomingGetPacket({ id: 'rw-cross' }, { messageId }); kept.push(messageId) } catch {}
  }
  t.assert.deepEqual(kept, [1, 2], 'only the retained packets are stored, the over-limit one is not')
})

for (const [name, reconnectExpiry] of [
  ['an expired session', null],
  ['a resumed session that ends on close', 0]
]) {
  test(`MQTT 5.0 inbound QoS 2 receive window: ${name} leaves no window behind`, async (t) => {
    const { port, broker } = await createServerAndConnect(t, { brokerOptions: { maxInflightInbound: 2 } })
    const session = async (clean, sessionExpiryInterval) => {
      const c = rawClient(t, port)
      c.send({ cmd: 'connect', protocolVersion: 5, clientId: 'a', clean, keepalive: 0, properties: { sessionExpiryInterval } })
      await c.next() // CONNACK
      return c
    }
    const c1 = await session(true, 1)
    c1.send({ cmd: 'publish', topic: 'q2/x', payload: 'x', qos: 2, messageId: 1 })
    t.assert.equal((await c1.next()).cmd, 'pubrec')
    const expired = once(broker, 'sessionExpired')
    c1.raw.destroy()

    if (reconnectExpiry === null) {
      await expired
    } else {
      await once(broker, 'clientDisconnect')
      const c2 = await session(false, reconnectExpiry)
      t.assert.equal(broker.clients.a._inboundInflight.size, 1, 'the retained packet still counts')
      const closed = once(broker, 'clientDisconnect')
      c2.raw.destroy()
      await closed
    }
    await delay(10)
    t.assert.equal(broker._inboundWindows.size, 0)
    await t.assert.rejects(broker.persistence.incomingGetPacket({ id: 'a' }, { messageId: 1 }))
  })
}
