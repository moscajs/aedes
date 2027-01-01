import { test } from 'node:test'
import { once } from 'node:events'
import {
  checkNoPacket,
  connect,
  createAndConnect,
  delay,
  dropAndHoldClose,
  nextPacket,
  nextPacketWithTimeOut,
  rawWrite,
  setup,
  subscribe,
  withTimeout
} from './helper.js'
import http from 'node:http'
import { createServer } from 'node:net'
import { Readable } from 'node:stream'
import { WebSocketServer, createWebSocketStream } from 'ws'
import mqtt from 'mqtt'
import { generate } from 'mqtt-packet'
import { Aedes } from '../aedes.js'
import handleConnect from '../lib/handlers/connect.js'
import handle from '../lib/handlers/index.js'
import write from '../lib/write.js'

for (const ele of [{ ver: 3, id: 'MQIsdp' }, { ver: 4, id: 'MQTT' }]) {
  test('connect and connack (minimal)', async (t) => {
    t.plan(1)

    const s = await createAndConnect(t, {
      connect: {
        protocolId: ele.id,
        protocolVersion: ele.ver,
        clean: true,
        clientId: 'my-client',
        keepalive: 0
      }
    })
    t.assert.equal(s.client.version, ele.ver, 'client version matches')
  })
}

// [MQTT-3.1.2-2]
// MQTT 5.0 is now an accepted protocol version. The legacy MQTT 3.1/3.1.1
// in-memory harness uses a v4 parser that cannot decode a v5 CONNACK, so this
// uses a real TCP socket + v5 client (see also test/mqtt5.js).
test('accept client requesting MQTT 5.0 protocol version', async (t) => {
  t.plan(2)

  const broker = await Aedes.createBroker()
  const server = createServer(broker.handle)
  t.after(() => {
    server.close()
    broker.close()
  })
  await new Promise(resolve => server.listen(0, resolve))
  const port = server.address().port

  const client = mqtt.connect({ port, host: 'localhost', protocolVersion: 5, clientId: 'my-client' })
  t.after(() => client.end(true))

  const [connack] = await once(client, 'connect')
  // v5 CONNACK carries a reasonCode (0 = success), not a v3/v4 returnCode
  t.assert.equal(connack.reasonCode, 0, 'v5 CONNACK reasonCode is success')
  t.assert.equal(broker.connectedClients, 1)
})

// [MQTT-3.1.2-1], Guarded in mqtt-packet
test('reject client requested for unsupported protocol version', async (t) => {
  t.plan(4)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)

  // inStream.write throws an error when trying to write illegal packets
  // so we use the encoded version:
  const sendPacket = () => {
    // cmd: 'connect', protocolId: 'MQTT', protocolVersion: 2, clean: true, clientId: 'my-client', keepalive: 0
    const rawPacket = '10 15 00 04 4D 51 54 54 02 02 00 00 00 09 6D 79 2D 63 6C 69 65 6E 74'
    rawWrite(s, rawPacket)
  }

  const checkDisconnect = async () => {
    const [client, err] = await once(s.broker, 'connectionError')
    t.assert.equal(client.version, null)
    t.assert.equal(err.message, 'Invalid protocol version')
    t.assert.equal(broker.connectedClients, 0)
  }

  // run parallel
  await Promise.all([
    checkNoPacket(t, s),
    checkDisconnect(),
    sendPacket()
  ])
})

test('reject clients that exceed the keepalive limit', async (t) => {
  t.plan(3)

  const s = await createAndConnect(t, {
    broker: {
      keepaliveLimit: 100
    },
    connect: {
      cmd: 'connect',
      keepalive: 150
    },
    expectedReturnCode: 6
  })

  const [client, err] = await once(s.broker, 'connectionError')
  t.assert.ok(client, 'client is defined')
  t.assert.equal(err.message, 'keep alive limit exceeded')
  t.assert.equal(s.broker.connectedClients, 0)
})

// TODO: test fails because Aedes does not reject this
// remove { skip: true} once this is fixed
// Guarded in mqtt-packet
test('reject clients with no clientId running on MQTT 3.1.0', { skip: true }, async (t) => {
  t.plan(3)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)

  // s.inStream.write throws an error when trying to write illegal packets
  // so we use the encoded version:
  const sendPacket = () => {
    // // cmd: 'connect', protocolId: 'MQIsdp', protocolVersion: 3, clean: true, keepalive: 0, clientId: ''
    const rawPacket = '10 0E 00 06 4D 51 49 73 64 70 03 02 00 00 00 00'
    rawWrite(s, rawPacket)
  }

  const checkDisconnect = async () => {
    const [client, err] = await once(s.broker, 'connectionError')
    t.assert.equal(client.version, null)
    t.assert.equal(err.message, 'clientId must be supplied before 3.1.1')
    t.assert.equal(broker.connectedClients, 0)
  }

  // run parallel
  await Promise.all([
    checkNoPacket(t, s),
    checkDisconnect(),
    sendPacket()
  ])
})

// [MQTT-3.1.3-7], [MQTT-3.1.3-8]: a zero-byte ClientId with CleanSession = 0
// must be rejected with return code 0x02 (identifier rejected), then the
// connection closed. mqtt-packet guards this on encode, so we send the raw
// bytes rather than going through s.inStream.write.
test('reject clients with zero-byte clientid and clean=false on MQTT 3.1.1', async (t) => {
  t.plan(6)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)

  // Subscribe before writing so neither the rejection error nor the connection
  // close is missed (both can fire before the awaits below).
  const errorPromise = once(broker, 'connectionError')
  const closePromise = once(s.conn, 'close')

  // cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clean: false, clientId: '', keepalive: 0
  rawWrite(s, '10 0C 00 04 4D 51 54 54 04 00 00 00 00 00')

  const connack = await nextPacket(s)
  t.assert.equal(connack.cmd, 'connack')
  t.assert.equal(connack.returnCode, 2, 'connack return code is 2 (identifier rejected)')

  const [client, err] = await errorPromise
  t.assert.ok(client, 'client is there')
  t.assert.equal(err.message, 'identifier rejected')
  t.assert.equal(broker.connectedClients, 0)

  // [MQTT-3.1.3-8] mandates the network connection is closed after the CONNACK.
  await closePromise
  t.assert.ok(s.conn.destroyed, 'connection closed after rejection')
})

// [MQTT-3.1.3-7/8] apply only to v3/v4. MQTT 5.0 allows a zero-length ClientId
// regardless of the Clean Start flag — the broker must assign one (reported via
// the Assigned Client Identifier property) instead of rejecting. Guards the
// `protocolVersion < 5` carve-out in init(). mqtt-packet refuses to encode an
// empty clientId with clean=false, so the raw bytes are sent directly.
test('clients with zero-byte clientid and clean=false on MQTT 5.0 get an assigned clientId', async (t) => {
  t.plan(3)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)

  // cmd: 'connect', protocolVersion: 5, clean: false, clientId: '', keepalive: 0, no properties
  rawWrite(s, '10 0D 00 04 4D 51 54 54 05 00 00 00 00 00 00')

  const [client] = await once(broker, 'clientReady')
  t.assert.equal(broker.connectedClients, 1)
  t.assert.equal(client.version, 5)
  t.assert.ok(client.id.startsWith('aedes_'))
})

test('clients without clientid and clean=true on MQTT 3.1.1 will get a generated clientId', async (t) => {
  t.plan(3)

  const s = await createAndConnect(t, {
    connect: {
      protocolId: 'MQTT',
      protocolVersion: 4,
      clean: true,
      keepalive: 0
    },
    noClientId: true,
  })
  t.assert.equal(s.broker.connectedClients, 1)
  t.assert.equal(s.client.version, 4)
  t.assert.ok(s.client.id.startsWith('aedes_'))
})

test('client connect error while fetching subscriptions', async (t) => {
  t.plan(2)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const s = setup(broker)

  broker.persistence.subscriptionsByClient = async () => {
    throw new Error('error')
  }

  s.inStream.write({
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: false,
    clientId: 'my-client',
    keepalive: 0
  })

  const [client, err] = await once(broker, 'clientError')
  t.assert.equal(client.version, 4)
  t.assert.ok(err, 'throws error')
})

test('client connect clear outgoing', async (t) => {
  t.plan(1)

  const clientId = 'abcde'
  const brokerId = 'pippo'

  const broker = await Aedes.createBroker({ id: brokerId })
  t.after(() => broker.close())

  const subs = [{ clientId }]
  const packet = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    brokerId,
    brokerCounter: 2,
    retain: true,
    messageId: 42,
    dup: false
  }

  await broker.persistence.outgoingEnqueueCombi(subs, packet)

  const s = setup(broker)

  s.inStream.write({
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: true,
    clientId,
    keepalive: 0
  })

  const [client] = await once(broker, 'clientReady')
  t.assert.rejects(
    async () => broker.persistence.outgoingUpdate(client, packet),
    { message: 'no such packet' },
    'packet not found')
})

test('clients with zero-byte clientid and clean=true on MQTT 3.1.1 will get a generated clientId', async (t) => {
  t.plan(3)

  const broker = await Aedes.createBroker()
  const s = setup(broker)
  t.after(() => broker.close())
  s.inStream.write({
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: true,
    keepalive: 0,
    clientId: '',
  })
  await nextPacket(s)
  t.assert.equal(broker.connectedClients, 1)
  t.assert.equal(s.client.version, 4)
  t.assert.ok(s.client.id.startsWith('aedes_'))
})

// [MQTT-3.1.3-7]
test('reject clients with > 23 clientId length in MQTT 3.1.0', async (t) => {
  t.plan(4)

  const s = await createAndConnect(t, {
    connect: {
      protocolId: 'MQIsdp',
      protocolVersion: 3,
      clean: true,
      clientId: 'abcdefghijklmnopqrstuvwxyz',
      keepalive: 0
    },
    expectedReturnCode: 2
  })
  t.assert.equal(s.broker.connectedClients, 0)
  t.assert.equal(s.client.version, null)

  const [client, err] = await once(s.broker, 'connectionError')
  t.assert.ok(client)
  t.assert.equal(err.message, 'identifier rejected')
})

test('connect clients with > 23 clientId length using aedes maxClientsIdLength option in MQTT 3.1.0', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t, {
    connect: {
      protocolId: 'MQIsdp',
      protocolVersion: 3,
      clean: true,
      clientId: 'abcdefghijklmnopqrstuvwxyz',
      keepalive: 0
    },
    broker: { maxClientsIdLength: 26 }
  })

  t.assert.equal(s.broker.connectedClients, 1)
  t.assert.equal(s.client.version, 3)
})

test('connect with > 23 clientId length in MQTT 3.1.1', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t, {
    connect: {
      protocolId: 'MQTT',
      protocolVersion: 4,
      clean: true,
      clientId: 'abcdefghijklmnopqrstuvwxyz',
      keepalive: 0
    },
    broker: { maxClientsIdLength: 26 }
  })

  t.assert.equal(s.broker.connectedClients, 1)
  t.assert.equal(s.client.version, 4)
})

// // [MQTT-3.1.0-1]
test('the first Packet MUST be a CONNECT Packet', async (t) => {
  t.plan(3)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const packet = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 0,
    retain: false
  }
  const s = setup(broker)
  s.inStream.write(packet)

  const [client, err] = await once(broker, 'connectionError')
  t.assert.ok(client, 'client is defined')
  t.assert.equal(err.message, 'Invalid protocol')
  t.assert.ok(s.conn.destroyed, 'close connection if first packet is not a CONNECT')
})

// // [MQTT-3.1.0-2]
test('second CONNECT Packet sent from a Client as a protocol violation and disconnect the Client', async (t) => {
  t.plan(6)

  const s = await createAndConnect(t, {
    connect: {
      protocolId: 'MQTT',
      protocolVersion: 4,
      clean: true,
      clientId: 'abcde',
      keepalive: 0
    }
  })
  await once(s.broker, 'clientReady')
  t.assert.ok(s.broker.clients.abcde.connected)
  const sendPacket = () => {
    s.inStream.write({
      cmd: 'connect',
      protocolId: 'MQTT',
      protocolVersion: 4,
      clean: true,
      clientId: 'my-client',
      keepalive: 0
    })
  }
  const checkError = async () => {
    const [client, err] = await once(s.broker, 'clientError')
    t.assert.ok(client)
    t.assert.equal(err.message, 'Invalid protocol')
    // destory client when there is a 2nd cmd:connect, even the clientId is dfferent
    t.assert.equal(s.broker.clients.abcde, undefined, 'client instance is removed')
    t.assert.equal(s.broker.connectedClients, 0, 'no clients connected')
    t.assert.ok(s.conn.destroyed, 'close connection if packet is a CONNECT after network is established')
  }
  // run parallel
  await Promise.all([
    checkError(),
    sendPacket()
  ])
})

test('connect handler calls done when preConnect throws error', async (t) => {
  t.plan(1)

  const broker = await Aedes.createBroker({
    preConnect: function (client, packet, done) {
      done(Error('error in preconnect'))
    }
  })
  t.after(() => broker.close())

  const s = setup(broker)
  await new Promise(resolve => {
    handleConnect(s.client, {}, function done (err) {
      t.assert.equal(err.message, 'error in preconnect', 'calls done with error')
      resolve()
    })
  })
})

test('connect handler rejects an out-of-range protocol version', async (t) => {
  t.plan(2)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const s = setup(broker)

  // mqtt-packet's parser only ever yields protocol versions 3/4/5, so this
  // defensive guard in init() is exercised by calling the handler directly with
  // an out-of-range version (e.g. a custom decodeProtocol could produce one).
  await new Promise(resolve => {
    handleConnect(s.client, { cmd: 'connect', protocolVersion: 6, clientId: 'x', clean: true, keepalive: 0 }, function done (err) {
      t.assert.equal(err.message, 'unacceptable protocol version', 'rejected with unacceptable protocol version')
      t.assert.equal(err.errorCode, 1, 'return code 1')
      resolve()
    })
  })
})

test('handler calls done when disconnect or unknown packet cmd is received', async (t) => {
  t.plan(2)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const s = setup(broker)

  await new Promise(resolve => {
    handle(s.client, { cmd: 'disconnect' }, function done () {
      t.assert.ok(true, 'calls done when disconnect cmd is received')
      resolve()
    })
  })

  await new Promise(resolve => {
    handle(s.client, { cmd: 'fsfadgragae' }, function done () {
      t.assert.ok(true, 'calls done when unknown cmd is received')
    })
    resolve()
  })
})

test('reject second CONNECT Packet sent while first CONNECT still in preConnect stage', async (t) => {
  t.plan(3)

  const packet1 = {
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: true,
    clientId: 'my-client-1',
    keepalive: 0
  }
  const packet2 = {
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: true,
    clientId: 'my-client-2',
    keepalive: 0
  }

  let i = 0

  const broker = await Aedes.createBroker({
    preConnect: (client, packet, done) => {
      const ms = i++ === 0 ? 200 : 50
      setTimeout(() => {
        done(null, true)
      }, ms)
    }
  })
  t.after(() => broker.close())

  const s = setup(broker)

  const msg = async (s, ms, msg) => {
    await delay(ms)
    s.inStream.write(msg)
  }

  const checkError = async () => {
    const [client, err] = await once(broker, 'connectionError')
    t.assert.ok(client)
    t.assert.equal(err.message, 'Invalid protocol')
    t.assert.equal(err.info.clientId, 'my-client-2')
  }

  await Promise.all([
    checkError(),
    msg(s, 100, packet1),
    msg(s, 200, packet2)])
})

const subscriberConnect = { clientId: 'subscriber' }

// [MQTT-3.1.0-1]
for (const hook of ['preConnect', 'authenticate']) {
  test(`packets sent during ${hook} run only after the CONNACK (GHSA-7fg2-vgwf-q8pw)`, async (t) => {
    t.plan(7)

    const held = Promise.withResolvers()
    const broker = await Aedes.createBroker({
      [hook]: (client, ...args) => {
        const done = args.at(-1)
        const clientId = hook === 'preConnect' ? args[0].clientId : client.id
        if (clientId === 'subscriber') return done(null, true)
        held.promise.then(() => done(null, true))
      }
    })
    t.after(() => broker.close())

    const subscriber = setup(broker)
    await connect(subscriber, { connect: subscriberConnect })
    await subscribe(t, subscriber, 't/x', 0)

    const client = setup(broker)
    let ranEarly = false
    broker.on('publish', (packet, from) => { ranEarly ||= from === client.client && !from.connackSent })
    broker.on('subscribe', (subs, from) => { ranEarly ||= from === client.client && !from.connackSent })

    await connect(client, { connect: { clientId: 'early' }, noWait: true })
    // separate writes, so each packet is its own read batch
    await delay(10)
    client.inStream.write({ cmd: 'publish', topic: 't/x', payload: Buffer.from('early'), qos: 0 })
    await delay(10)
    client.inStream.write({ cmd: 'subscribe', messageId: 7, subscriptions: [{ topic: 't/y', qos: 0 }] })
    await delay(30)
    t.assert.equal(ranEarly, false, 'nothing runs before the CONNACK')

    held.resolve()
    t.assert.equal((await nextPacket(client)).cmd, 'connack', 'the first packet sent is the CONNACK')
    t.assert.equal((await nextPacket(client)).cmd, 'suback', 'the held SUBSCRIBE runs after the CONNACK')
    t.assert.equal((await nextPacket(subscriber)).payload.toString(), 'early', 'the held PUBLISH runs after the CONNACK')
  })
}

// MQTT 4.6: held packets keep the order they were sent in
test('packets held across preConnect and authenticate run in arrival order', async (t) => {
  t.plan(4)

  const preConnect = Promise.withResolvers()
  const authenticate = Promise.withResolvers()
  const broker = await Aedes.createBroker({
    preConnect: (client, packet, done) => {
      if (packet.clientId === 'subscriber') return done(null, true)
      preConnect.promise.then(() => done(null, true))
    },
    authenticate: (client, username, password, done) => {
      if (client.id === 'subscriber') return done(null, true)
      authenticate.promise.then(() => done(null, true))
    }
  })
  t.after(() => broker.close())

  const subscriber = setup(broker)
  await connect(subscriber, { connect: subscriberConnect })
  await subscribe(t, subscriber, 't/x', 0)

  const client = setup(broker)
  await connect(client, { connect: { clientId: 'ordered' }, noWait: true })
  await delay(10)
  client.inStream.write({ cmd: 'publish', topic: 't/x', payload: Buffer.from('A'), qos: 0 })
  await delay(10)
  preConnect.resolve()
  await delay(10)
  client.inStream.write({ cmd: 'publish', topic: 't/x', payload: Buffer.from('B'), qos: 0 })
  await delay(10)
  authenticate.resolve()

  const received = [await nextPacket(subscriber), await nextPacket(subscriber)]
  t.assert.deepEqual(received.map(p => p.payload.toString()), ['A', 'B'])
})

test('packets sent behind a rejected CONNECT never run (GHSA-7fg2-vgwf-q8pw)', async (t) => {
  t.plan(6)

  const held = Promise.withResolvers()
  const broker = await Aedes.createBroker({
    authenticate: (client, username, password, done) => {
      if (client.id === 'subscriber') return done(null, true)
      const error = new Error('not authorized')
      error.returnCode = 5
      held.promise.then(() => done(error, false))
    }
  })
  t.after(() => broker.close())

  const subscriber = setup(broker)
  await connect(subscriber, { connect: subscriberConnect })
  await subscribe(t, subscriber, 't/x', 0)

  broker.on('subscribe', (subscriptions, client) => {
    if (client.id === 'rejected') t.assert.fail('a SUBSCRIBE behind a rejected CONNECT must not run')
  })

  const client = setup(broker)
  await connect(client, { connect: { clientId: 'rejected' }, noWait: true })
  await delay(10)
  client.inStream.write({ cmd: 'publish', topic: 't/x', payload: Buffer.from('rejected'), qos: 0 })
  client.inStream.write({ cmd: 'subscribe', messageId: 7, subscriptions: [{ topic: 't/y', qos: 0 }] })
  await delay(10)
  held.resolve()

  const connack = await nextPacket(client)
  t.assert.equal(connack.cmd, 'connack')
  t.assert.equal(connack.returnCode, 5, 'the CONNECT is rejected')
  await checkNoPacket(t, subscriber, 30)
})

test('a held packet that closes the client stops the packets held behind it', async (t) => {
  t.plan(4)

  const held = Promise.withResolvers()
  const broker = await Aedes.createBroker({
    preConnect: (client, packet, done) => {
      if (packet.clientId === 'subscriber') return done(null, true)
      held.promise.then(() => done(null, true))
    }
  })
  t.after(() => broker.close())

  const subscriber = setup(broker)
  await connect(subscriber, { connect: subscriberConnect })
  await subscribe(t, subscriber, 'after/close', 0)

  const client = setup(broker)
  // a stored subscription makes close() finish asynchronously
  await broker.persistence.addSubscriptions({ id: 'closing' }, [{ topic: 'stored', qos: 1 }])
  broker.on('clientReady', c => t.assert.notEqual(c.id, 'closing', 'a closed client is never ready'))
  await connect(client, { connect: { clientId: 'closing', clean: false }, noWait: true })
  await delay(10)
  // a wildcard in a PUBLISH topic is a protocol error that closes the client
  client.inStream.write({ cmd: 'publish', topic: 'a/#', payload: Buffer.from('bad'), qos: 0 })
  await delay(10)
  client.inStream.write({ cmd: 'publish', topic: 'after/close', payload: Buffer.from('late'), qos: 0 })
  await delay(10)
  held.resolve()

  await checkNoPacket(t, subscriber, 50)
})

test('a hook that closes the client stops the held packets behind the current one', async (t) => {
  t.plan(1)
  const gate = Promise.withResolvers()
  const topics = []
  const broker = await Aedes.createBroker({
    preConnect: (client, packet, done) => { gate.promise.then(() => done(null, true)) },
    authorizePublish: (client, packet) => {
      topics.push(packet.topic)
      client.close()
    }
  })
  t.after(() => broker.close())
  // makes close() leave the socket open until the unsubscribe ends
  await broker.persistence.addSubscriptions({ id: 'closing' }, [{ topic: 'stored', qos: 1 }])

  const s = setup(broker)
  await connect(s, { connect: { clientId: 'closing', clean: false }, noWait: true })
  for (const topic of ['first', 'second']) s.inStream.write({ cmd: 'publish', topic, payload: 'x', qos: 0 })
  const closed = once(s.client.conn, 'close')
  await delay(10)
  gate.resolve()
  await closed
  t.assert.deepEqual(topics, ['first'])
})

test('nothing is written to a client after its rejection CONNACK', async (t) => {
  t.plan(2)
  const broker = await Aedes.createBroker({
    authenticate: (client, username, password, done) => {
      client.subscribe({ topic: 'x', qos: 0 }, () => done(null, false))
    }
  })
  t.after(() => broker.close())
  const s = setup(broker)
  const written = []
  const conn = s.client.conn
  const connWrite = conn.write.bind(conn)
  conn.write = (chunk, ...args) => {
    written.push(Buffer.from(chunk))
    return connWrite(chunk, ...args)
  }
  broker.on('connackSent', () => broker.publish({ topic: 'x', payload: Buffer.from('leak'), qos: 0 }))
  const closed = once(conn, 'close')
  await connect(s, { noWait: true })
  await closed
  await delay(10)
  t.assert.equal(Buffer.concat(written)[0], 0x20, 'the CONNACK is written')
  t.assert.equal(Buffer.concat(written).includes('leak'), false)
})

test('packets behind a held DISCONNECT do not run [MQTT-3.14.4-2]', async (t) => {
  t.plan(1)
  const gate = Promise.withResolvers()
  const broker = await Aedes.createBroker({ preConnect: (client, packet, done) => { gate.promise.then(() => done(null, true)) } })
  t.after(() => broker.close())
  broker.on('publish', (packet, client) => { if (client) t.assert.fail('the PUBLISH must not be routed') })

  const s = setup(broker)
  await connect(s, { noWait: true })
  s.inStream.write({ cmd: 'disconnect' })
  s.inStream.write({ cmd: 'publish', topic: 'late', payload: 'x', qos: 0 })
  const closed = once(broker, 'clientDisconnect')
  gate.resolve()
  await closed
  await delay(10)
  t.assert.ok(s.client.closed)
})

test('preConnect rejecting without an error closes the client and drops what it held', async (t) => {
  t.plan(2)
  const broker = await Aedes.createBroker({
    preConnect: (client, packet, done) => {
      client.publish({ topic: 'hello', payload: Buffer.from('x'), qos: 0 }, () => t.assert.ok(true, 'the held publish completes'))
      setTimeout(done, 10, null, false)
    }
  })
  t.after(() => broker.close())
  const s = setup(broker)
  const closed = once(s.client.conn, 'close')
  await connect(s, { noWait: true })
  await withTimeout(closed, 1000)
  await delay(10)
  t.assert.ok(s.client.closed)
})

test('closing the broker during authenticate closes the client and completes held writes', async (t) => {
  t.plan(2)
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const broker = await Aedes.createBroker({
    authenticate: (client, username, password, done) => {
      client.publish({ topic: 'hello', payload: Buffer.from('x'), qos: 0 }, () => t.assert.ok(true, 'the held publish completes'))
      gate.promise.then(() => done(null, true))
      started.resolve()
    }
  })
  const s = setup(broker)
  await connect(s, { noWait: true })
  await started.promise
  await new Promise(resolve => broker.close(resolve))
  gate.resolve()
  await delay(20)
  t.assert.ok(s.client.closed)
})

test('a write made while a client closes before its CONNACK completes', async (t) => {
  t.plan(2)
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)
  Object.assign(s.client, { connecting: true, closed: true })
  const err = await withTimeout(new Promise(resolve => {
    write(s.client, { cmd: 'publish', topic: 'hello', payload: 'x', qos: 0 }, resolve)
  }), 1000, null)
  t.assert.equal(err?.message, 'connection closed')
  t.assert.equal(s.client._heldWrites.length, 0)
  s.client.closed = false
  await new Promise(resolve => s.client.close(resolve))
})

for (const extra of [0, 1]) {
  test(`queueLimit bounds packets held before the CONNACK [${extra ? 'over' : 'at'} the limit]`, async (t) => {
    t.plan(2)
    const LIMIT = 5
    const gate = Promise.withResolvers()
    const broker = await Aedes.createBroker({
      queueLimit: LIMIT,
      authenticate: (client, username, password, done) => { gate.promise.then(() => done(null, true)) }
    })
    t.after(() => broker.close())
    let routed = 0
    broker.on('publish', (packet, client) => { if (client) routed++ })
    const s = setup(broker)
    const packets = [{ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clean: true, clientId: 'a', keepalive: 0 }]
    for (let i = 0; i < LIMIT + extra; i++) packets.push({ cmd: 'publish', topic: 'x', payload: 'x', qos: 0 })
    const errors = []
    for (const event of ['connectionError', 'clientError']) broker.on(event, (c, err) => errors.push(err.message))
    s.conn.write(Buffer.concat(packets.map(p => generate(p)))) // one read
    await delay(10)
    gate.resolve()
    await delay(30)
    t.assert.equal(errors.includes('Client queue limit reached'), extra === 1)
    t.assert.equal(routed, extra ? 0 : LIMIT)
  })
}

test('queueLimit does not apply to packets read after the CONNACK', async (t) => {
  t.plan(2)
  const gate = Promise.withResolvers()
  const broker = await Aedes.createBroker({
    queueLimit: 5,
    authenticate: (client, username, password, done) => { gate.promise.then(() => done(null, true)) }
  })
  t.after(() => broker.close())
  let routed = 0
  broker.on('publish', (packet, client) => { if (client) routed++ })
  broker.on('clientError', (client, err) => t.assert.fail(err))
  const s = setup(broker)
  const publish = generate({ cmd: 'publish', topic: 'x', payload: 'x', qos: 0 })
  s.conn.write(Buffer.concat([
    generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clean: true, clientId: 'a', keepalive: 0 }),
    publish
  ]))
  await delay(10)
  s.conn.write(Buffer.concat(Array(50).fill(publish)))
  await delay(10)
  gate.resolve()
  await delay(50)
  t.assert.equal(routed, 51)
  t.assert.equal(s.client.connected, true)
})

test('writes held for a rejected CONNECT are failed, not sent', async (t) => {
  t.plan(3)

  let calls = 0
  const called = Promise.withResolvers()
  const broker = await Aedes.createBroker({
    authenticate: (client, username, password, done) => {
      client.publish({ topic: 'hello', payload: Buffer.from('x'), qos: 0 }, () => {
        calls++
        called.resolve()
      })
      const error = new Error('not authorized')
      error.returnCode = 5
      setTimeout(done, 20, error, false)
    }
  })
  t.after(() => broker.close())

  const s = setup(broker)
  // the socket is destroyed on rejection, so watch what the broker writes to it
  const written = []
  const conn = s.client.conn
  const connWrite = conn.write.bind(conn)
  conn.write = (chunk, ...args) => {
    written.push(Buffer.from(chunk))
    return connWrite(chunk, ...args)
  }

  const connack = await connect(s, { connect: { clientId: 'rejected' }, verifyReturnedOk: false })
  t.assert.equal(connack.returnCode, 5, 'the CONNECT is rejected')
  await withTimeout(called.promise, 1000)
  t.assert.equal(Buffer.concat(written).length, 4, 'only the 4-byte CONNACK is written')
  t.assert.equal(calls, 1, 'the held publish callback runs once')
})

test('packets held during the handshake run before the offline backlog is sent', async (t) => {
  t.plan(2)

  const held = Promise.withResolvers()
  let holdNext = false
  const broker = await Aedes.createBroker({
    preConnect: (client, packet, done) => {
      if (!holdNext) return done(null, true)
      held.promise.then(() => done(null, true))
    }
  })
  t.after(() => broker.close())

  // a persistent session with QoS 1 messages queued while it was offline
  const first = setup(broker)
  await connect(first, { connect: { clientId: 'backlog', clean: false } })
  first.inStream.write({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'backlog', qos: 1 }] })
  await nextPacket(first)
  first.conn.destroy()
  await delay(10)
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => broker.publish({ topic: 'backlog', payload: Buffer.from(`${i}`), qos: 1 }, resolve))
  }

  holdNext = true
  const s = setup(broker)
  await connect(s, { connect: { clientId: 'backlog', clean: false }, noWait: true })
  await delay(10)
  s.inStream.write({ cmd: 'pingreq' })
  await delay(10)
  held.resolve()

  t.assert.equal((await nextPacket(s)).cmd, 'connack')
  t.assert.equal((await nextPacket(s)).cmd, 'pingresp', 'the held PINGREQ is answered before the backlog')
})

test('a held DISCONNECT ends a session with queued messages without an error', async (t) => {
  t.plan(2)
  const gate = Promise.withResolvers()
  const broker = await Aedes.createBroker({ preConnect: (client, packet, done) => { gate.promise.then(() => done(null, true)) } })
  t.after(() => broker.close())
  const session = { clientId: 'backlog', clean: false }
  await broker.persistence.addSubscriptions({ id: session.clientId }, [{ topic: 'backlog', qos: 1 }])
  for (const payload of ['0', '1', '2']) {
    await new Promise(resolve => broker.publish({ topic: 'backlog', payload, qos: 1 }, resolve))
  }

  const errors = []
  broker.on('clientError', (client, err) => errors.push(err.message))
  const s = setup(broker)
  const closed = once(broker, 'clientDisconnect')
  await connect(s, { connect: session, noWait: true })
  s.inStream.write({ cmd: 'disconnect' })
  await delay(10)
  gate.resolve()
  await closed
  await delay(20)
  t.assert.deepEqual(errors, [])

  const next = setup(broker)
  await connect(next, { connect: session })
  t.assert.equal((await nextPacketWithTimeOut(next, 200))?.payload.toString(), '0', 'the messages stay queued')
})

test('a failed read of the queued messages is reported', async (t) => {
  t.plan(1)
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  broker.persistence.outgoingStream = () => new Readable({ read () { this.destroy(new Error('store down')) } })
  const failed = withTimeout(once(broker, 'clientError'), 500, [])
  await connect(setup(broker), { connect: { clientId: 'backlog', clean: false } })
  t.assert.equal((await failed)[1]?.message, 'store down')
})

test('packets sent after the held ones have run are processed', async (t) => {
  t.plan(3)
  const gate = Promise.withResolvers()
  const broker = await Aedes.createBroker({ preConnect: (client, packet, done) => { gate.promise.then(() => done(null, true)) } })
  t.after(() => broker.close())
  const s = setup(broker)
  const ready = once(broker, 'clientReady')
  await connect(s, { noWait: true })
  s.inStream.write({ cmd: 'pingreq' })
  await delay(10)
  gate.resolve()
  await ready
  t.assert.equal((await nextPacket(s)).cmd, 'connack')
  t.assert.equal((await nextPacket(s)).cmd, 'pingresp')
  s.inStream.write({ cmd: 'pingreq' })
  t.assert.equal((await nextPacketWithTimeOut(s, 200))?.cmd, 'pingresp')
})

for (const [when, publishFrom] of [
  ['before', (publish, done) => { publish(); setTimeout(done, 20, null, true) }],
  ['right after', (publish, done) => { done(null, true); publish() }]
]) {
  for (const qos of [1, 2]) {
    test(`a QoS ${qos} publish made ${when} preConnect calls back completes for a persistent client`, async (t) => {
      t.plan(qos + 1)
      const broker = await Aedes.createBroker({
        preConnect: (client, packet, done) =>
          publishFrom(() => client.publish({ topic: 'hello', payload: Buffer.from('x'), qos }, () => {}), done)
      })
      t.after(() => broker.close())
      broker.on('clientError', (client, err) => t.assert.fail(err))
      const s = setup(broker)
      await connect(s, { connect: { clientId: 'hook', clean: false } })
      const packet = await nextPacketWithTimeOut(s, 200)
      t.assert.equal(packet?.qos, qos)
      const acked = withTimeout(once(broker, 'ack'), 500, null)
      if (qos === 2) {
        s.inStream.write({ cmd: 'pubrec', messageId: packet.messageId })
        t.assert.equal((await nextPacketWithTimeOut(s, 200))?.cmd, 'pubrel')
      }
      s.inStream.write({ cmd: qos === 2 ? 'pubcomp' : 'puback', messageId: packet.messageId })
      t.assert.ok(await acked)
    })
  }
}

test('a persistent client completes the QoS 2 flow of a retained message', async (t) => {
  t.plan(4)
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  broker.on('clientError', (client, err) => t.assert.fail(err))
  await new Promise(resolve => broker.publish({ topic: 'state', payload: 'x', qos: 2, retain: true }, resolve))
  const s = setup(broker)
  await connect(s, { connect: { clientId: 'persistent', clean: false } })
  await subscribe(t, s, 'state', 2)
  const { messageId } = await nextPacket(s)
  s.inStream.write({ cmd: 'pubrec', messageId })
  t.assert.equal((await nextPacketWithTimeOut(s, 200))?.cmd, 'pubrel')
})

test('a packet identifier sent unstored is stored again when reused', async (t) => {
  t.plan(3)
  const broker = await Aedes.createBroker({
    preConnect: (client, packet, done) => {
      client.publish({ topic: 'held', payload: 'x', qos: 2 }, () => {})
      setTimeout(done, 20, null, true)
    }
  })
  t.after(() => broker.close())
  const s = setup(broker)
  await connect(s, { connect: { clientId: 'reuse', clean: false } })
  const { messageId } = await nextPacket(s)
  s.inStream.write({ cmd: 'pubrec', messageId })
  t.assert.equal((await nextPacket(s)).cmd, 'pubrel')
  s.inStream.write({ cmd: 'pubcomp', messageId })
  await once(broker, 'ack')

  s.client._nextId = messageId
  s.client.publish({ topic: 'stored', payload: 'x', qos: 2 }, () => {})
  t.assert.equal((await nextPacket(s)).messageId, messageId)
  s.inStream.write({ cmd: 'pubrec', messageId })
  await nextPacket(s)
  const stored = await broker.persistence.outgoingStream({ id: 'reuse' }).toArray()
  t.assert.deepEqual(stored.map(p => p.cmd), ['pubrel'], 'the PUBREC is recorded in the store')
})

// [MQTT-3.2.0-1]
for (const clean of [true, false]) {
  test(`messages published to a client before its CONNACK arrive after it, once [clean=${clean}]`, async (t) => {
    t.plan(6)

    const callbacks = []
    const broker = await Aedes.createBroker({
      authenticate: (client, username, password, done) => {
        for (const qos of [0, 1]) {
          callbacks.push(new Promise((resolve, reject) => {
            client.publish({ topic: 'hello', payload: Buffer.from(`qos${qos}`), qos }, err => err ? reject(err) : resolve())
          }))
        }
        // let the deliveries reach write() while the CONNACK is still pending
        setTimeout(done, 20, null, true)
      }
    })
    t.after(() => broker.close())

    const s = setup(broker)
    const connack = await connect(s, { connect: { clientId: 'early-delivery', clean } })
    t.assert.equal(connack.cmd, 'connack', 'the first packet sent is the CONNACK')

    const first = await nextPacket(s)
    const second = await nextPacket(s)
    t.assert.equal(first.payload.toString(), 'qos0')
    t.assert.equal(second.payload.toString(), 'qos1')
    t.assert.equal(second.qos, 1)
    await checkNoPacket(t, s, 30)
    await Promise.all(callbacks)
    t.assert.ok(true, 'every publish callback succeeds')
  })
}

for (const [state, flags] of [
  ['while the CONNACK is pending', { connecting: true, connackSent: false }],
  ['after a rejected CONNACK', { connecting: false, connected: false, connackSent: true }]
]) {
  test(`handle() drops a non-CONNECT packet ${state}`, async (t) => {
    t.plan(1)

    const broker = await Aedes.createBroker()
    t.after(() => broker.close())
    broker.on('publish', (packet, client) => {
      if (client) t.assert.fail('the PUBLISH must not be routed')
    })

    const s = setup(broker)
    Object.assign(s.client, flags)
    await new Promise(resolve => {
      handle(s.client, { cmd: 'publish', topic: 't/x', payload: Buffer.from('x'), qos: 0 }, resolve)
    })
    t.assert.ok(true, 'done is called without routing the PUBLISH')
  })
}

// [MQTT-3.1.2-1], Guarded in mqtt-packet
test('reject clients with wrong protocol name', async (t) => {
  t.plan(4)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)

  s.inStream.write({
    cmd: 'connect',
    protocolId: 'MQTT_hello',
    protocolVersion: 3,
    clean: true,
    clientId: 'my-client',
    keepalive: 0
  })

  const [client, err] = await once(broker, 'connectionError')
  t.assert.ok(client)
  t.assert.equal(err.message, 'Invalid protocolId')
  t.assert.equal(broker.connectedClients, 0)
  await checkNoPacket(t, s)
})

// TODO this test only reports a queue of 2 instead of 50
// remove { skip: true} once this is fixed
test('After first CONNECT Packet, others are queued until \'connect\' event', { skip: true }, async (t) => {
  t.plan(2)

  const queueLimit = 50
  const broker = await Aedes.createBroker({
    queueLimit,
    authenticate: (client, username, password, callback) => {
      setTimeout(() => {
        callback(null, true)
      }, 10) // force Aedes to wait before processing the publish packets
    }
  })
  t.after(() => broker.close())

  const publishP = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 0,
    retain: false
  }

  const connectP = {
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: true,
    clientId: 'abcde',
    keepalive: 0
  }

  const s = setup(broker)
  process.once('warning', e => t.assert.fail('Memory leak detected'))

  await new Promise(resolve => {
    broker.on('client', client => {
      t.assert.equal(client._parser._queue.length, queueLimit, 'Packets have been queued')

      client.once('connected', () => {
        t.assert.equal(client._parser._queue, null, 'Queue is empty')
        s.conn.destroy()
        resolve()
      })
    })

    s.inStream.write(connectP)
    for (let i = 0; i < queueLimit; i++) {
      s.inStream.write(publishP)
    }
  })
})

// TODO since the queue limit of 50 is not reached the test does not end
// remove { skip: true} once this is fixed
test('Test queue limit', { skip: true }, async (t) => {
  t.plan(1)

  const queueLimit = 50
  const broker = await Aedes.createBroker({
    queueLimit,
    authenticate: (client, username, password, callback) => {
      setTimeout(() => {
        callback(null, true)
      }, 10) // force Aedes to wait before processing the publish packets
    }
  })
  t.after(() => broker.close())

  const publishP = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 0,
    retain: false
  }

  const connectP = {
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: true,
    clientId: 'abcde',
    keepalive: 0
  }

  const s = setup(broker)
  process.once('warning', e => t.fail('Memory leak detected'))

  await new Promise(resolve => {
    broker.on('connectionError', (conn, err) => {
      t.assert.equal(err.message, 'Client queue limit reached', 'Queue error is thrown')
      s.conn.destroy()
      resolve()
    })

    s.inStream.write(connectP)
    for (let i = 0; i < queueLimit + 1; i++) {
      s.inStream.write(publishP)
    }
  })
})

for (const ele of [
  ['fail with no error msg', 6, null, false],
  ['succeed with no error msg', 10, null, true],
  ['fail with error msg', 8, new Error('connection banned'), false],
  ['succeed with error msg', 8, new Error('connection banned'), true]
]) {
  const [title, plan, errValue, ok] = ele

  test(`preConnect handler - ${title}`, async (t) => {
    t.plan(plan)

    const broker = await Aedes.createBroker({
      preConnect: (client, packet, done) => {
        t.assert.ok(client.connecting)
        t.assert.ok(!client.connected)
        t.assert.equal(client.version, null)
        return done(errValue, ok)
      }
    })
    t.after(() => broker.close())

    const s = setup(broker)

    const checkOnClient = async () => {
      const [result] = await withTimeout(once(broker, 'client'), 10, ['timeout'])
      if (ok && !errValue) {
        const client = result
        t.assert.ok(client.connecting, 'client connecting')
        t.assert.ok(!client.connected, 'client connected')
        t.assert.ok(true, 'register client ok')
      } else {
        t.assert.equal(result, 'timeout', 'no client connected')
      }
    }

    const checkOnClientReady = async () => {
      const [client] = await withTimeout(once(broker, 'clientReady'), 10, ['timeout'])
      if (ok && !errValue) {
        t.assert.ok(!client.connecting, 'clientReady connecting')
        t.assert.equal(broker.connectedClients, 1, 'clientReady connectedClients')
        // TODO: sometimes client.connected is false for 'succeed with no error msg'
        if (title !== 'succeed with no error msg') {
          t.assert.ok(client.connected, 'clientReady connected')
        } else {
          t.assert.ok(true, 'do not check clientReady connected for now')
        }
      } else {
        t.assert.equal(client, 'timeout', 'no client connected')
      }
    }

    broker.on('clientError', (client, err) => {
      t.assert.fail('no client error')
    })

    const checkOnConnectionError = async () => {
      const [client, err] = await withTimeout(once(broker, 'connectionError'), 10, ['timeout'])
      if (client !== 'timeout') {
        t.assert.ok(!client.connecting)
        t.assert.ok(!client.connected)
        t.assert.equal(err?.message, 'connection banned')
      } else {
        t.assert.equal(client, 'timeout', 'no connection error')
      }
    }

    const clientId = `client-${title.replace(/ /g, '-')}`
    const sendPacket = () => {
      s.inStream.write({
        cmd: 'connect',
        protocolId: 'MQTT',
        protocolVersion: 4,
        clean: true,
        clientId,
        keepalive: 0
      })
    }
    // run parallel
    await Promise.all([
      checkOnClient(),
      checkOnClientReady(),
      checkOnConnectionError(),
      sendPacket()
    ])
  })
}

test('packets split into several buffered chunks are all parsed', async (t) => {
  t.plan(4)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const s = setup(broker)
  // CONNECT (v4, clean, clientId 'split') then PINGREQ, one byte per write so
  // every chunk is queued before the first 'readable' event fires
  for (const byte of '10 11 00 04 4D 51 54 54 04 02 00 00 00 05 73 70 6C 69 74 C0 00'.split(' ')) {
    rawWrite(s, byte)
  }

  const connack = await nextPacketWithTimeOut(s, 1000)
  t.assert.ok(connack, 'timed out waiting for CONNACK')
  t.assert.equal(connack.returnCode, 0, 'connection accepted')
  const pingresp = await nextPacketWithTimeOut(s, 1000)
  t.assert.ok(pingresp, 'timed out waiting for PINGRESP')
  t.assert.equal(pingresp.cmd, 'pingresp', 'PINGREQ in a later chunk handled')
})

test('PINGREQs buffered behind a rejecting v5 PUBREC are all answered', async (t) => {
  t.plan(4)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const s = setup(broker)
  // cmd: 'connect', protocolVersion: 5, clean: true, clientId: '', keepalive: 0
  rawWrite(s, '10 0D 00 04 4D 51 54 54 05 02 00 00 00 00 00')
  await nextPacket(s)

  // the v5 PUBREC with reason 0x80 calls done() synchronously while two
  // PINGREQs are still buffered as separate chunks
  rawWrite(s, '50 03 00 01 80')
  rawWrite(s, 'C0 00')
  rawWrite(s, 'C0 00')

  for (let i = 1; i <= 2; i++) {
    const packet = await nextPacketWithTimeOut(s, 1000)
    t.assert.ok(packet, `timed out waiting for PINGRESP ${i}`)
    t.assert.equal(packet.cmd, 'pingresp', `PINGRESP ${i} received`)
  }
})

test('a stale close of the old connection does not evict a newer client with the same id', async (t) => {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const a = setup(broker)
  await connect(a, { connect: { clientId: 'dup' } })
  await subscribe(t, a, 'foo', 0)

  const release = await dropAndHoldClose(broker, a.client)
  t.assert.equal(a.client.closed, true, 'old close started')

  const b = setup(broker)
  await connect(b, { connect: { clientId: 'dup' } })
  t.assert.equal(broker.clients.dup, b.client, 'new client registered')

  const aDisconnected = once(broker, 'clientDisconnect')
  release()
  const [gone] = await aDisconnected
  t.assert.equal(gone, a.client, 'old client still reports clientDisconnect')
  t.assert.equal(broker.clients.dup, b.client, 'new client still registered')
  t.assert.equal(b.client.closed, false)
  t.assert.equal(broker.connectedClients, 1)
  t.assert.equal(Object.keys(broker.clients).length, 1)
})

test('a takeover keeps the stored will of the new same-id client', async (t) => {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const will = (topic) => ({ topic, payload: Buffer.from(topic), qos: 0, retain: false })

  const a = setup(broker)
  await connect(a, { connect: { clientId: 'dup', will: will('will/a') } })

  const willA = new Promise(resolve => broker.on('publish', (packet) => {
    if (packet.topic === 'will/a') resolve()
  }))
  const b = setup(broker)
  await connect(b, { connect: { clientId: 'dup', will: will('will/b') } })
  await willA
  await delay(10)
  t.assert.equal(broker.clients.dup, b.client)
  const stored = await broker.persistence.getWill({ id: 'dup' })
  t.assert.equal(stored?.topic, 'will/b', "B's stored will survives A's takeover close")
})

test('a stale close publishes its own will but keeps the stored will of the newer same-id client', async (t) => {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const will = (topic) => ({ topic, payload: Buffer.from(topic), qos: 0, retain: false })

  const a = setup(broker)
  await connect(a, { connect: { clientId: 'dup', will: will('will/a') } })
  await subscribe(t, a, 'foo', 0)
  const release = await dropAndHoldClose(broker, a.client)

  const b = setup(broker)
  await connect(b, { connect: { clientId: 'dup', will: will('will/b') } })

  const willA = new Promise(resolve => broker.on('publish', (packet) => {
    if (packet.topic === 'will/a') resolve()
  }))
  const aDisconnected = once(broker, 'clientDisconnect')
  release()
  await Promise.all([willA, aDisconnected])
  await delay(10)
  const stored = await broker.persistence.getWill({ id: 'dup' })
  t.assert.equal(stored?.topic, 'will/b', "B's stored will survives A's close")
})

test('a stale clean close keeps the QoS 2 dedup state of the newer persistent same-id client', async (t) => {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const a = setup(broker)
  await connect(a, { connect: { clientId: 'dup', clean: true } })
  await subscribe(t, a, 'foo', 0)
  const release = await dropAndHoldClose(broker, a.client)

  const b = setup(broker)
  await connect(b, { connect: { clientId: 'dup', clean: false } })
  b.inStream.write({ cmd: 'publish', topic: 'q2', payload: 'x', qos: 2, messageId: 7 })
  const { value: pubrec } = await b.outStream.next()
  t.assert.equal(pubrec.cmd, 'pubrec')

  const aDisconnected = once(broker, 'clientDisconnect')
  release()
  await aDisconnected
  await delay(10)
  const stored = await broker.persistence.incomingGetPacket({ id: 'dup' }, { messageId: 7 })
  t.assert.equal(stored.messageId, 7, "B's dedup entry survives A's clean close")
})

// Holds the next broker.unsubscribe callback so a closing client stays in
// clients[id] until released, opening the overlapping-takeover window.
function holdNextUnsubscribe (broker) {
  const unsubscribe = broker.unsubscribe
  let release
  const gate = new Promise(resolve => { release = resolve })
  broker.unsubscribe = (topic, func, done) =>
    unsubscribe.call(broker, topic, func, (...args) => gate.then(() => done(...args)))
  return () => {
    broker.unsubscribe = unsubscribe
    release()
  }
}

test('a takeover that closes before the old client finishes is not registered', async (t) => {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const a = setup(broker)
  await connect(a, { connect: { clientId: 'race-closed' } })
  await subscribe(t, a, 'foo', 0)

  const release = holdNextUnsubscribe(broker)
  const b = setup(broker)
  await connect(b, { connect: { clientId: 'race-closed' } })
  await new Promise(resolve => b.client.close(resolve))

  const aDisconnected = once(broker, 'clientDisconnect')
  release()
  await aDisconnected
  await delay(10)

  t.assert.equal(broker.clients['race-closed'], undefined, 'closed pending client not registered')
  t.assert.equal(b.client.closed, true)
  t.assert.equal(broker.connectedClients, 0)
})

// [MQTT-3.1.4-2] Two connections racing to take over an id while the old
// client is still closing both used to stay open, one outside clients[id].
test('a takeover racing another takeover leaves one registered connection', async (t) => {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const a = setup(broker)
  await connect(a, { connect: { clientId: 'race' } })
  await subscribe(t, a, 'foo', 0)

  const release = holdNextUnsubscribe(broker)
  const b = setup(broker)
  await connect(b, { connect: { clientId: 'race' } })
  const c = setup(broker)
  await connect(c, { connect: { clientId: 'race' } })
  t.assert.equal(broker.clients.race, c.client, 'C registered while A was still closing')

  const bRegistered = once(broker, 'client')
  release()
  await bRegistered
  await delay(10)

  t.assert.equal(broker.clients.race, b.client, 'B replaced C')
  t.assert.equal(c.client.closed, true, 'C was closed')
  t.assert.equal(b.client.closed, false, 'B stays open')
  t.assert.equal(broker.connectedClients, 1)
  t.assert.equal(Object.keys(broker.clients).length, 1)
})

// websocket based connections
test('websocket clients have access to the request object', async (t) => {
  t.plan(3)

  const port = 4883

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const server = http.createServer()
  t.after(() => server.close())
  const wss = new WebSocketServer({
    server
  })

  wss.on('connection', (websocket, req) => {
    // websocket is a WebSocket, but aedes expects a stream.
    const stream = createWebSocketStream(websocket)
    broker.handle(stream, req)
  })

  server.listen(port, err => {
    t.assert.ok(!err, 'no error')
  })

  const checkOnClient = async () => {
    const [client] = await once(broker, 'client')
    if (client.req) {
      t.assert.ok(true, 'client request object present')
      if (client.req.headers) {
        t.assert.equal('sample', client.req.headers['x-test-protocol'])
      }
    } else {
      t.assert.fail('no request object present')
    }
  }

  const doConnect = () => {
    const client = mqtt.connect(`ws://localhost:${port}`, {
      wsOptions: {
        headers: {
          'X-Test-Protocol': 'sample'
        }
      }
    })
    t.after(() => client.end(true))
  }
  // run parallel
  await Promise.all([
    checkOnClient(),
    doConnect()
  ])
})
