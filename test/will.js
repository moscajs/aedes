import { test } from 'node:test'
import { once } from 'node:events'
import {
  checkNoPacket,
  connect,
  createAndConnect,
  delay,
  rawWrite,
  setup,
} from './helper.js'
import memory from 'aedes-persistence'
import { Aedes } from '../aedes.js'

async function memorySetup (opts) {
  const persistence = memory()
  await persistence.setup(opts)
  return persistence
}

function addWillToOpts (opts = {}) {
  opts.will = {
    topic: 'mywill',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: false
  }
  return opts
}

async function oneWillFromBroker (broker) {
  let received
  const packet = await new Promise(resolve => {
    received = willsFromBroker(broker, resolve)
  })
  return { packet, received }
}

function willsFromBroker (broker, resolve) {
  const received = []
  broker.mq.on('mywill', (packet, cb) => {
    received.push(packet)
    cb()
    if (resolve) {
      resolve(packet)
      resolve = null
    }
  })
  return received
}

test('delivers a will', async (t) => {
  t.plan(4)

  const opts = addWillToOpts({})
  const s = await createAndConnect(t, { connect: opts })
  s.conn.destroy()

  const { packet } = await oneWillFromBroker(s.broker)
  t.assert.equal(packet.topic, opts.will.topic, 'topic matches')
  t.assert.deepEqual(packet.payload, opts.will.payload, 'payload matches')
  t.assert.equal(packet.qos, opts.will.qos, 'qos matches')
  t.assert.equal(packet.retain, opts.will.retain, 'retain matches')
})

test('calling close two times should not deliver two wills', async (t) => {
  t.plan(5)

  const opts = addWillToOpts({})
  const s = await createAndConnect(t, { connect: opts })

  const received = willsFromBroker(s.broker)
  s.client.close()
  s.client.close()
  await delay(10) // give Aedes some time to process, potentially twice
  t.assert.equal(received.length, 1, 'only one will has been delivered')
  const packet = received[0]
  t.assert.equal(packet.topic, opts.will.topic, 'topic matches')
  t.assert.deepEqual(packet.payload, opts.will.payload, 'payload matches')
  t.assert.equal(packet.qos, opts.will.qos, 'qos matches')
  t.assert.equal(packet.retain, opts.will.retain, 'retain matches')
})

test('delivers old will in case of a crash', async (t) => {
  t.plan(8)

  const persistence = await memorySetup({ id: 'anotherBroker' })
  const will = {
    topic: 'mywill',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: false
  }
  await persistence.putWill({ id: 'myClientId42' }, will)

  let authorized = false
  const interval = 10 // ms, so that the will check happens fast!
  const broker = await Aedes.createBroker({
    persistence,
    heartbeatInterval: interval,
    authorizePublish: (client, packet, callback) => {
      t.assert.equal(client, null, 'client must be null')
      authorized = true
      callback(null)
    }
  })

  t.after(() => broker.close())

  const start = Date.now()

  const { packet, received } = await oneWillFromBroker(broker)
  t.assert.ok(Date.now() - start >= 3 * interval, 'the will needs to be emitted after 3 heartbeats')
  t.assert.equal(packet.topic, will.topic, 'topic matches')
  t.assert.deepEqual(packet.payload, will.payload, 'payload matches')
  t.assert.equal(packet.qos, will.qos, 'qos matches')
  t.assert.equal(packet.retain, will.retain, 'retain matches')
  t.assert.equal(authorized, true, 'authorization called')
  await delay(10) // give Aedes some time to process, potentially twice
  t.assert.equal(received.length, 1, 'only one will has been delivered')
})

test('delivers many old wills in case of a crash', async (t) => {
  t.plan(1)

  const numWills = 100
  const persistence = await memorySetup({ id: 'anotherBroker' })
  const will = {
    topic: 'mywill',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: false
  }

  for (let id = 0; id < numWills; id++) {
    const cWill = structuredClone(will)
    cWill.topic = 'mywill'
    await persistence.putWill({ id: `myClientId${id}` }, cWill)
  }

  const interval = 10 // ms, so that the will check happens fast!
  const broker = await Aedes.createBroker({
    persistence,
    heartbeatInterval: interval,
    authorizePublish: (client, packet, callback) => {
      callback(null)
    }
  })

  t.after(() => broker.close())

  const received = await willsFromBroker(broker)
  await delay(100) // give Aedes some time to process to ensure that all wills are sent
  t.assert.equal(received.length, numWills, 'all wills have been delivered')
})

test('deliver old will without authorization in case of a crash', async (t) => {
  t.plan(1)

  const persistence = await memorySetup({ id: 'anotherBroker' })

  const will = {
    topic: 'mywill',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: false
  }

  await persistence.putWill({ id: 'myClientId42' }, will)

  const interval = 10 // ms, so that the will check happens fast!
  const broker = await Aedes.createBroker({
    persistence,
    heartbeatInterval: interval,
    authorizePublish: function (client, packet, callback) {
      t.assert.equal(client, null, 'client must be null')
      callback(new Error())
    }
  })
  t.after(() => broker.close())
  const received = willsFromBroker(broker)
  await delay(10) // give Aedes some time to process to ensure that no will is send
  t.assert.equal(received.length, 0, 'no will has been delivered')
})

test('retires refused dead-broker wills without errors or blocking other wills', async (t) => {
  t.plan(4)

  const persistence = await memorySetup({ id: 'anotherBroker' })
  const will = { payload: Buffer.from('last will'), qos: 0, retain: false }

  // stored by an older broker that did not validate will topics at CONNECT
  const refused = ['deep/a/b/c', 'wild/#']
  // more refused wills than one cleanup batch (16), queued ahead of the good one
  for (let i = 0; i < 16; i++) refused.push(`$SYS/refused/${i}`)
  for (const [i, topic] of refused.entries()) {
    await persistence.putWill({ id: `refused${i}` }, { ...will, topic })
  }
  await persistence.putWill({ id: 'good' }, { ...will, topic: 'mywill' })

  const broker = await Aedes.createBroker({ persistence, heartbeatInterval: 10, maxTopicLevels: 3 })
  t.after(() => broker.close())
  const errors = []
  broker.on('error', err => errors.push(err))

  const received = willsFromBroker(broker)
  await delay(100) // give Aedes some time to process the wills

  t.assert.equal(received.length, 1, 'only the good will is delivered')
  t.assert.equal(received[0].topic, 'mywill', 'the good will topic matches')
  const leftovers = await Promise.all(refused.map((_, i) => persistence.getWill({ id: `refused${i}` })))
  t.assert.deepEqual(leftovers.filter(Boolean), [], 'every refused will is removed from persistence')
  t.assert.deepEqual(errors, [], 'a refused will is not reported as a broker error')
})

test('retires a dead-broker will whose authorizer errors, without reporting it', async (t) => {
  t.plan(3)

  const persistence = await memorySetup({ id: 'anotherBroker' })
  await persistence.putWill({ id: 'throws' }, { topic: 'mywill', payload: Buffer.from('a'), qos: 0, retain: false })

  const broker = await Aedes.createBroker({
    persistence,
    heartbeatInterval: 10,
    authorizePublish: (client, packet, callback) => {
      throw new Error('authorizer bug')
    }
  })
  t.after(() => broker.close())
  const errors = []
  broker.on('error', err => errors.push(err))

  const received = willsFromBroker(broker)
  await delay(100) // give Aedes some time to process the will

  t.assert.equal(received.length, 0, 'the will is not delivered')
  t.assert.equal(await persistence.getWill({ id: 'throws' }), undefined, 'the will is retired')
  t.assert.deepEqual(errors, [], 'the authorizer error is not reported as a broker error')
})

test('retires a dead-broker will whose topic authorizePublish makes too deep', async (t) => {
  t.plan(2)

  const persistence = await memorySetup({ id: 'anotherBroker' })
  await persistence.putWill({ id: 'deep' }, { topic: 'a/b/c', payload: Buffer.from('a'), qos: 0, retain: false })
  const broker = await Aedes.createBroker({
    persistence,
    heartbeatInterval: 10,
    maxTopicLevels: 3,
    authorizePublish: (client, packet, callback) => {
      packet.topic = 'tenant/' + packet.topic
      callback(null)
    }
  })
  t.after(() => broker.close())
  const errors = []
  broker.on('error', err => errors.push(err))
  await delay(100)

  t.assert.equal(await persistence.getWill({ id: 'deep' }), undefined, 'the will is retired')
  t.assert.deepEqual(errors, [], 'no broker error')
})

test('publishes a dead-broker will without its will delay interval', async (t) => {
  t.plan(1)

  const persistence = await memorySetup({ id: 'broker1' })
  await persistence.putWill({ id: 'delayed' }, {
    topic: 'delayed',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: false,
    properties: { willDelayInterval: 60, contentType: 'text/plain' }
  })

  const broker = await Aedes.createBroker({ persistence, heartbeatInterval: 10 })
  t.after(() => broker.close())

  const packet = await new Promise(resolve => {
    broker.mq.on('delayed', (packet, done) => { resolve(packet); done() })
  })
  t.assert.deepEqual({ ...packet.properties }, { contentType: 'text/plain' })
})

test('keeps the dead-broker wills it could not publish because it was closing', async (t) => {
  t.plan(2)

  const persistence = await memorySetup({ id: 'anotherBroker' })
  await persistence.putWill({ id: 'pending' }, { topic: 'mywill', payload: Buffer.from('a'), qos: 0, retain: false })
  const asked = Promise.withResolvers()
  const answer = Promise.withResolvers()
  const broker = await Aedes.createBroker({
    persistence,
    heartbeatInterval: 10,
    authorizePublish: (client, packet, callback) => {
      asked.resolve()
      answer.promise.then(() => callback(null))
    }
  })
  const errors = []
  broker.on('error', err => errors.push(err))
  await asked.promise
  await new Promise(resolve => broker.close(resolve))
  answer.resolve()
  await delay(20)

  t.assert.ok(await persistence.getWill({ id: 'pending' }), 'another broker can still publish the will')
  t.assert.deepEqual(errors, [], 'no broker error')
})

test('reports every dead-broker will that fails to publish, while the store is still being read', async (t) => {
  t.plan(2)

  const persistence = await memorySetup({ id: 'anotherBroker' })
  for (const id of ['one', 'two', 'three']) {
    await persistence.putWill({ id }, { topic: id, payload: Buffer.from('a'), qos: 0, retain: true })
  }
  persistence.storeRetained = async packet => { throw new Error(packet.topic) }
  const streamWill = persistence.streamWill.bind(persistence)
  // slower than the failures, as a remote store can be
  persistence.streamWill = async function * (brokers) {
    for await (const will of streamWill(brokers)) {
      yield will
      await delay(20)
    }
  }
  // a single sweep, after 200 ms
  const broker = await Aedes.createBroker({ persistence, heartbeatInterval: 50 })
  t.after(() => broker.close())
  const errors = []
  broker.on('error', err => errors.push(err))
  await delay(330)

  t.assert.deepEqual(
    errors.map(({ message, clientId, brokerId, topic }) => [message, clientId, brokerId, topic]).sort(),
    ['one', 'three', 'two'].map(id => [id, id, 'anotherBroker', id])
  )
  const left = await Promise.all(['one', 'two', 'three'].map(id => persistence.getWill({ id })))
  t.assert.deepEqual(left.filter(Boolean), [], 'every will is retired')
})

// [MQTT-4.7.1-1], [MQTT-4.7.3-1], [MQTT-3.1.4-1]
test('rejects a CONNECT whose will topic is not a valid topic name', async (t) => {
  const connectWithWill = topic => s => s.inStream.write({
    cmd: 'connect',
    protocolId: 'MQTT',
    protocolVersion: 4,
    clean: true,
    clientId: 'bad-will',
    keepalive: 0,
    will: { topic, payload: Buffer.from('x'), qos: 0, retain: true }
  })
  const invalid = [
    // mqtt-packet will not generate an empty will topic, but parses one
    ['empty topic not allowed in will', s => rawWrite(s,
      '10 19 00 04 4D 51 54 54 04 26 00 00 00 08 62 61 64 2D 77 69 6C 6C 00 00 00 01 78')],
    ['# is not allowed in will', connectWithWill('a/#')],
    ['+ is not allowed in will', connectWithWill('a/+/b')],
    ['topic has too many levels', connectWithWill('a/b/c/d')]
  ]
  for (const [message, send] of invalid) {
    await t.test(message, async (t) => {
      t.plan(4)

      const broker = await Aedes.createBroker({ maxTopicLevels: 3 })
      t.after(() => broker.close())
      const s = setup(broker)

      const [[, err]] = await Promise.all([
        once(broker, 'connectionError'),
        checkNoPacket(t, s),
        send(s)
      ])
      t.assert.equal(err.message, message, 'the connection is closed with the topic error')
      t.assert.equal(await broker.persistence.getWill({ id: 'bad-will' }), undefined, 'the will is not stored')
      t.assert.equal(broker.connectedClients, 0, 'the client is not connected')
    })
  }
})

test('accepts a will topic exactly maxTopicLevels deep', async (t) => {
  t.plan(1)

  const s = await createAndConnect(t, {
    broker: { maxTopicLevels: 3 },
    connect: { will: { topic: 'a/b/c', payload: Buffer.from('x'), qos: 0, retain: false } }
  })
  t.assert.ok(await s.broker.persistence.getWill({ id: s.client.id }), 'the will is stored')
})

test('delete old broker', async (t) => {
  t.plan(1)

  const heartbeatInterval = 100
  const broker = await Aedes.createBroker({
    heartbeatInterval
  })
  t.after(() => broker.close())

  const brokerId = 'dummyBroker'

  broker.brokers[brokerId] = Date.now() - heartbeatInterval * 3.5

  await delay(heartbeatInterval * 4)
  t.assert.equal(broker.brokers[brokerId], undefined, 'Broker deleted')
})

test('store the will in the persistence', async (t) => {
  t.plan(4)

  const opts = addWillToOpts({
    clientId: 'abcde'
  })

  const s = await createAndConnect(t, { connect: opts })

  const packet = await s.broker.persistence.getWill({ id: opts.clientId })
  t.assert.deepEqual(structuredClone(packet).topic, opts.will.topic, 'will topic matches')
  t.assert.deepEqual(structuredClone(packet).payload, opts.will.payload, 'will payload matches')
  t.assert.deepEqual(structuredClone(packet).qos, opts.will.qos, 'will qos matches')
  t.assert.deepEqual(structuredClone(packet).retain, opts.will.retain, 'will retain matches')
})

test('delete the will in the persistence after publish', async (t) => {
  t.plan(1)

  const opts = addWillToOpts({
    clientId: 'abcde'
  })

  const s = await createAndConnect(t, { connect: opts })

  await new Promise(resolve => {
    willsFromBroker(s.broker, resolve) // setup the listener
    s.client.close()
  })
  const packet = await s.broker.persistence.getWill({ id: opts.clientId })
  t.assert.ok(!packet, 'packet is empty')
})

test('delivers a will with authorization', async (t) => {
  t.plan(7)

  let authorized = false

  const opts = addWillToOpts({})
  const s = await createAndConnect(t, {
    broker: {
      authorizePublish: (client, packet, callback) => {
        authorized = true
        callback(null)
      }
    },
    connect: opts
  })

  const received = willsFromBroker(s.broker)
  s.conn.destroy()

  const [client] = await once(s.broker, 'clientDisconnect')
  t.assert.equal(client.connected, false)
  t.assert.equal(received.length, 1, 'only one will has been delivered')
  const packet = received[0]
  t.assert.equal(packet.topic, opts.will.topic, 'topic matches')
  t.assert.deepEqual(packet.payload, opts.will.payload, 'payload matches')
  t.assert.equal(packet.qos, opts.will.qos, 'qos matches')
  t.assert.equal(packet.retain, opts.will.retain, 'retain matches')
  t.assert.equal(authorized, true, 'authorization called')
})

test('delivers a will waits for authorization', async (t) => {
  t.plan(7)

  let authorized = false
  const opts = addWillToOpts({})
  const s = await createAndConnect(t, {
    broker: {
      authorizePublish: (client, packet, callback) => {
        authorized = true
        setImmediate(() => { callback(null) })
      }
    },
    connect: opts
  })
  const received = willsFromBroker(s.broker)
  s.conn.destroy()

  const [client] = await once(s.broker, 'clientDisconnect')
  t.assert.equal(client.connected, false)
  t.assert.equal(authorized, true, 'authorization called')
  await delay(10) // give Aedes time to complete authorizePublish
  t.assert.equal(received.length, 1, 'only one will has been delivered')
  const packet = received[0]
  t.assert.equal(packet.topic, opts.will.topic, 'topic matches')
  t.assert.deepEqual(structuredClone(packet).payload, opts.will.payload, 'payload matches')
  t.assert.equal(packet.qos, opts.will.qos, 'qos matches')
  t.assert.equal(packet.retain, opts.will.retain, 'retain matches')
})

test('does not deliver a will without authorization', async (t) => {
  t.plan(2)

  let authorized = false
  const opts = addWillToOpts({})
  const s = await createAndConnect(t, {
    broker: {
      authorizePublish: (client, packet, callback) => {
        authorized = true
        callback(new Error())
      }
    },
    connect: opts
  })
  const received = willsFromBroker(s.broker)
  s.conn.destroy()

  await once(s.broker, 'clientDisconnect')
  t.assert.equal(authorized, true, 'authorization called')
  await delay(10) // give Aedes time to complete authorizePublish
  t.assert.equal(received.length, 0, 'received no will without authorization')
})

test('does not deliver a will without authentication', async (t) => {
  t.plan(2)

  let authenticated = false
  const opts = addWillToOpts({})
  const s = await createAndConnect(t, {
    broker: {
      authenticate: (client, username, password, callback) => {
        authenticated = true
        callback(new Error(), false)
      }
    },
    connect: opts,
    expectedReturnCode: 5
  })
  const received = willsFromBroker(s.broker)
  await once(s.broker, 'clientError')
  t.assert.equal(authenticated, true, 'authentication called')
  await delay(10) // give Aedes time to complete authenticate
  t.assert.equal(received.length, 0, 'received no will without authentication')
})

test('does not deliver will if broker is closed during authentication', async (t) => {
  t.plan(2)

  const opts = addWillToOpts({ keepalive: 1 })

  const broker = await Aedes.createBroker()
  broker.authenticate = (client, username, password, callback) => {
    setImmediate(() => {
      callback(null, true)
    })
    broker.close()
  }

  broker.on('keepaliveTimeout', () => {
    t.assert.fail('keepalive timer shoud not be set')
  })

  const received = willsFromBroker(broker)

  const s = setup(broker)
  await connect(s, { connect: opts, noWait: true })
  await delay(1) // give Aedes some time to close the broker
  t.assert.equal(broker.closed, true, 'broker closed')
  t.assert.equal(received.length, 0, 'received no will')
})

// [MQTT-3.14.4-3]
test('does not deliver will when client sends a DISCONNECT', async (t) => {
  t.plan(2)

  const opts = addWillToOpts({ keepalive: 1 })
  const s = await createAndConnect(t, { connect: opts })
  const received = willsFromBroker(s.broker)
  s.inStream.write({
    cmd: 'disconnect'
  })

  await once(s.broker, 'clientDisconnect')
  t.assert.ok(!s.client.connected, 'disconnected')
  t.assert.equal(received.length, 0, 'received no will')
})

test('deletes from persistence on DISCONNECT', async (t) => {
  t.plan(1)

  const opts = addWillToOpts({
    clientId: 'abcde'
  })
  const s = await createAndConnect(t, { connect: opts })
  s.inStream.end({
    cmd: 'disconnect'
  })
  await once(s.broker, 'clientDisconnect')
  const packet = await s.broker.persistence.getWill({ id: opts.clientId })
  t.assert.ok(!packet, 'no packet present')
})

test('does not store multiple will with same clientid', async (t) => {
  t.plan(2)

  const opts = addWillToOpts({
    clientId: 'abcde'
  })
  const s = await createAndConnect(t, { connect: opts })
  s.inStream.end({
    cmd: 'disconnect'
  })
  await once(s.broker, 'clientDisconnect')
  const s2 = setup(s.broker)
  await connect(s2, { connect: opts })

  // check that there are not 2 will messages for the same clientid
  const packet1 = await s.broker.persistence.delWill({ id: opts.clientId })
  t.assert.equal(packet1.clientId, opts.clientId, 'will packet found')
  const packet2 = await s.broker.persistence.delWill({ id: opts.clientId })
  t.assert.ok(!packet2, 'no duplicate will packets')
})

test('don\'t deliver a will if broker alive', async (t) => {
  t.plan(6)
  const will = {
    topic: 'mywill',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: false
  }

  const oldBroker = 'broker1'

  const persistence = await memorySetup({ id: oldBroker })
  await persistence.putWill({ id: 'myClientId42' }, will)

  const opts = {
    persistence,
    heartbeatInterval: 10
  }

  const broker = await Aedes.createBroker(opts)
  t.after(() => broker.close())

  const streamWill = persistence.streamWill
  persistence.streamWill = () => {
    // don't pass broker.brokers to streamWill
    return streamWill.call(persistence)
  }
  // catch any wills published
  const received = willsFromBroker(broker)

  // let the broker run for 5 heartbeats
  let count = 0
  await new Promise((resolve) => {
    broker.mq.on('$SYS/+/heartbeat', () => {
      t.assert.ok(true, 'Heartbeat received')
      broker.brokers[oldBroker] = Date.now()
      if (++count === 5) {
        resolve()
      }
    })
  })
  t.assert.equal(received.length, 0, 'received no will')
})

for (const filtered of [true, false]) {
  test(`don't deliver the will of a connected client after the mq stalled (streamWill ${filtered ? 'skips' : 'returns'} the wills of known brokers)`, async (t) => {
    t.plan(4)

    const heartbeatInterval = 50
    const s = await createAndConnect(t, {
      broker: { heartbeatInterval, concurrency: 1 },
      connect: addWillToOpts({})
    })
    const broker = s.broker
    const received = willsFromBroker(broker)
    if (!filtered) {
      const persistence = broker.persistence
      const streamWill = persistence.streamWill
      // don't pass broker.brokers to streamWill
      persistence.streamWill = () => streamWill.call(persistence)
    }

    // let the broker store its own heartbeat
    await new Promise(resolve => {
      broker.mq.on('$SYS/+/heartbeat', function onHeartbeat (packet, cb) {
        broker.mq.removeListener('$SYS/+/heartbeat', onHeartbeat)
        cb()
        resolve()
      })
    })

    // hold the only mq slot until a will sweep finds the own heartbeat too old
    let release
    broker.mq.on('stall', (packet, cb) => { release = cb })
    broker.mq.emit({ topic: 'stall' })
    await delay(heartbeatInterval * 9)
    const ownHeartbeat = broker.brokers[broker.id]
    release()

    // let the publishes queued during the stall go out
    await delay(heartbeatInterval * 2)
    t.assert.equal(received.length, 0, 'received no will')
    t.assert.notEqual(ownHeartbeat, undefined, 'the broker still knows itself')
    t.assert.ok(await broker.persistence.getWill({ id: s.client.id }), 'the will is still stored')
    t.assert.equal(s.client.connected, true, 'the client is still connected')
  })
}

test('handle will publish error', async (t) => {
  t.plan(1)

  const will = {
    topic: 'mywill',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: false
  }

  const persistence = await memorySetup({ id: 'broker1' })
  await persistence.putWill({ id: 'myClientId42' }, will)

  const opts = {
    persistence,
    heartbeatInterval: 10
  }

  // fake an error
  persistence.delWill = async client => {
    throw new Error('Throws error')
  }

  const broker = await Aedes.createBroker(opts)
  t.after(() => broker.close())

  const [err] = await once(broker, 'error')
  t.assert.equal('Throws error', err.message, 'throws error')
})

test('handle will publish error 2', async (t) => {
  t.plan(2)

  const will = {
    topic: 'mywill',
    payload: Buffer.from('last will'),
    qos: 0,
    retain: true
  }

  const persistence = await memorySetup({ id: 'broker1' })
  await persistence.putWill({ id: 'myClientId42' }, will)

  const opts = {
    persistence,
    heartbeatInterval: 10
  }

  // fake error
  persistence.storeRetained = async packet => {
    throw new Error('Throws error')
  }

  const broker = await Aedes.createBroker(opts)
  t.after(() => broker.close())

  const [err] = await once(broker, 'error')
  t.assert.equal('Throws error', err.message, 'throws error')
  t.assert.equal(await persistence.getWill({ id: 'myClientId42' }), undefined, 'the failed will is retired')
})
