import mqtt from 'mqtt-packet'
import EventEmitter from 'node:events'
import util from 'util'
import Packet from 'aedes-packet'
import write, { failHeldWrites } from './write.js'
import QoSPacket from './qos-packet.js'
import handleSubscribe from './handlers/subscribe.js'
import handleUnsubscribe from './handlers/unsubscribe.js'
import handle from './handlers/index.js'
import { pipeline, finished } from 'stream'
import { through, packetWireSize, queueSubscriptionJob, dropSubscriptionJobs, cleanIncoming, cappedQoS, grantedQoS, queuesOwnPublish } from './utils.js'
import { ReasonCodes } from './constants.js'

class Client {
  constructor (broker, conn, req) {
    const that = this

    // metadata
    this.closed = false
    this.connecting = false
    this.connected = false
    this.connackSent = false
    this.errored = false

    // mqtt params
    this.id = null
    this.clean = true
    this.version = null
    // Wire version used by write() for outbound serialization; cached at CONNECT.
    this._wireVersion = null
    // MQTT 5.0 Session Expiry Interval (seconds); set from CONNECT on connect.
    this.sessionExpiryInterval = 0

    // GHSA-52qw-whmv-87c5: keyed by topic filter / broker id from the wire, so an
    // inherited name ('constructor', '__proto__', ...) must read back as absent
    this.subscriptions = Object.create(null)
    // size of subscriptions, so the maxSubscriptions check is O(1)
    this._subscriptionCount = 0
    this.duplicates = Object.create(null)
    // see grantedQoS
    this._lastGrant = { brokerId: undefined, brokerCounter: 0, topic: '', qos: 0 }

    // MQTT 5.0 inbound Topic Alias map (alias number -> topic name), scoped
    // to this connection. Populated as the client registers aliases.
    this._topicAliases = new Map()

    this.broker = broker
    this.conn = conn
    conn.client = this

    this._disconnected = false
    this._authorized = false
    // true while registered with the broker
    this._registered = false
    // MQTT 5.0: set to the reason code of a server-initiated DISCONNECT
    // (takeover, shutdown, packet-too-large); null for a normal/client drop.
    this.disconnectReasonCode = null
    // MQTT 5.0: latch so a protocol violation (0x95, 0x93) is rejected and reported once
    this._rejecting = false
    // [MQTT-3.14.4-1] nothing may follow a server DISCONNECT
    this._disconnectSent = false
    this._parsingBatch = 1
    this._nextId = Math.ceil(Math.random() * 65535)
    // a clean client's inbound QoS 2 window; see lib/inbound-window.js
    this._inboundInflight = new Map()
    this._inboundCheck = null
    // SUBSCRIBE/UNSUBSCRIBE jobs, run one at a time (queueSubscriptionJob in lib/utils.js)
    this._subscriptionJobs = null
    this._subscriptionJobsTail = null
    this._subscriptionJobsRunning = false

    // Drain timeout tracking - coalesced timer approach
    this._drainTimer = null
    this._drainListening = false
    this._pendingDrains = []
    // writes held by write() until the CONNACK is sent
    this._heldWrites = []
    // ids of QoS 2 messages sent to a persistent client but not recorded in the store: held writes and retained messages
    this._unstoredQoS2 = new Set()
    // brokerCounter of the last own message a no-local filter matched
    this._lastOwnNoLocalCounter = 0

    this.req = req
    this.connDetails = req ? req.connDetails : null

    // we use two variables for the will
    // because we store in _will while
    // we are authenticating
    this.will = null
    this._will = null

    this._parser = mqtt.parser()
    this._parser.client = this
    this._parser._queue = [] // packets held until the CONNACK is sent; see enqueue and _releaseHeldPackets
    this._parser.on('packet', enqueue)

    function nextBatch (err) {
      if (err) {
        that.emit('error', err)
        return
      }

      const client = that

      if (client._paused) {
        return
      }

      // An oversized frame is being rejected; the DISCONNECT/close that detaches
      // this listener is async, so stop reading/parsing now to bound how much of
      // a slow-drip oversized body is buffered during the close RTT. [MQTT-3.2.2-15]
      if (client._rejecting) {
        return
      }

      that._parsingBatch--
      if (that._parsingBatch <= 0) {
        that._parsingBatch = 0
        // parse() is not re-entrant and read(null) may return one chunk per call: drain, then parse once
        const chunks = []
        let chunk
        while ((chunk = client.conn.read(null)) !== null) chunks.push(chunk)
        if (chunks.length > 0) {
          // skip the copy Buffer.concat makes even for a single chunk
          client._parser.parse(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks))
          // MQTT 5.0 Maximum Packet Size: once the fixed header is parsed the
          // declared length is known. Reject an oversized frame here, before
          // the rest of its (possibly chunked) payload is buffered, rather than
          // only after the whole packet is parsed. [MQTT-3.2.2-15]
          const max = client.broker.maximumPacketSize
          const pending = client._parser.packet
          if (max > 0 && pending && pending.length > 0) {
            const wireSize = packetWireSize(pending.length)
            if (wireSize > max) client.rejectPacketTooLarge(wireSize)
          }
        }
      }
    }
    this._nextBatch = nextBatch

    conn.on('readable', nextBatch)

    this.on('error', this._onError)
    conn.on('error', this.emit.bind(this, 'error'))
    this._parser.on('error', this.emit.bind(this, 'error'))

    conn.on('end', this.close.bind(this))
    this._eos = finished(this.conn, this.close.bind(this))

    // Mqttv5 3.8.3.1: https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.html#_Toc3901169
    // prevent to forward messages sent by the same client when no-local flag is set
    const isOwnNoLocal = (_packet) => _packet.clientId === that.id && _packet.nl

    this.deliver0 = function deliverQoS0 (_packet, cb) {
      const toForward = !isOwnNoLocal(_packet) && dedupe(that, _packet) &&
        that.broker.authorizeForward(that, _packet)

      if (toForward) {
        // Give nodejs some time to clear stacks, or we will see
        // "Maximum call stack size exceeded" in a very high load
        setImmediate(() => {
          const packet = new Packet(toForward, broker)
          packet.qos = 0
          write(that, packet, function (err) {
            that._onError(err)
            cb() // don't pass the error here or it will be thrown by mqemitter
          })
        })
      } else {
        setImmediate(cb)
      }
    }

    this.deliverQoS = function deliverQoS (_packet, cb, qos1Counter) {
      // [MQTT-3.3.5-1] decided before dedupe, so whichever matching subscription fires first sends it.
      // QoS 0 needs no cap. No brokerId means a retained replay, which sendRetained has already capped
      const granted = _packet.qos === 0 || !_packet.brokerId ? _packet.qos : grantedQoS(that, _packet)
      if (granted === 0) {
        that.deliver0(_packet, cb)
        return
      }
      // The store includes no-local filters even when they cannot deliver an own publish.
      const useLow = qos1Counter && !that.clean && (_packet.clientId === that.id
        ? cappedQoS(that.subscriptions, _packet.topic, _packet.qos)
        : granted) === 1
      const storedCounter = useLow ? qos1Counter : _packet.brokerCounter
      if (isOwnNoLocal(_packet)) {
        // not dedupe: this filter sends nothing, so it must not mark earlier messages as sent
        if (!that.clean && that._lastOwnNoLocalCounter !== _packet.brokerCounter) {
          that._lastOwnNoLocalCounter = _packet.brokerCounter
          if (!queuesOwnPublish(that.subscriptions, _packet.topic)) dropStored(that, _packet, storedCounter)
        }
        setImmediate(cb)
        return
      }
      if (!dedupe(that, _packet)) {
        // keep the stored copy: another matching filter may be sending it
        setImmediate(cb)
        return
      }
      const toForward = that.broker.authorizeForward(that, _packet)
      // read now: a CONNECT handled before setImmediate runs may change it
      const clean = that.clean

      if (toForward) {
        setImmediate(() => {
          const packet = new QoSPacket(toForward, that)
          if (granted < packet.qos) packet.qos = granted
          packet.writeCallback = cb
          const doWriteQoS = (err = null) => writeQoS(err, that, packet)
          if (clean || packet.retain) {
            // its id is not recorded in the store, so its PUBREC has nothing to update
            if (!clean && packet.qos === 2) that._unstoredQoS2.add(packet.messageId)
            doWriteQoS()
          } else if (!that.connackSent && !that._cleanStart) {
            // stored, so emptyQueue sends it after the CONNACK; a live write would duplicate it.
            // On Clean Start emptyQueue discards what is stored, so there it is written live
            cb()
          } else {
            packet.brokerCounter = storedCounter
            broker.persistence.outgoingUpdate(that, packet)
              .then(doWriteQoS, doWriteQoS)
          }
        })
      } else {
        // a retained replay has no brokerId and no stored copy
        if (!clean && _packet.brokerId) dropStored(that, _packet, storedCounter)
        setImmediate(cb)
      }
    }

    this._keepaliveTimer = null
    this._keepaliveInterval = -1

    this._connectTimer = setTimeout(function () {
      that.emit('error', new Error('connect did not arrive in time'))
    }, broker.connectTimeout)
  }

  _onError (err) {
    if (!err) return

    this.errored = true
    this.conn.removeAllListeners('error')
    this.conn.on('error', noop)
    // hack to clean up the write callbacks in case of error
    if (!this.conn.destroyed) {
      this.conn.destroy(err)
    }
    this.broker.emit(this.id ? 'clientError' : 'connectionError', this, err)
    this.close()
  }

  publish (message, done) {
    const packet = new Packet(message, this.broker)
    const that = this
    if (packet.qos === 0) {
      // skip offline and send it as it is
      this.deliver0(packet, done)
      return
    }

    if (!this.clean && this.id) {
      this.broker.persistence.outgoingEnqueue({ clientId: this.id }, packet)
        .then(() => that.deliverQoS(packet, done), done)
    } else {
      that.deliverQoS(packet, done)
    }
  }

  subscribe (packet, done) {
    if (!packet.subscriptions) {
      if (!Array.isArray(packet)) {
        packet = [packet]
      }
      packet = {
        subscriptions: packet
      }
    }
    queueServerSideJob(this, finished => handleSubscribe(this, packet, false, finished), done)
  }

  unsubscribe (packet, done) {
    if (!packet.unsubscriptions) {
      if (!Array.isArray(packet)) {
        packet = [packet]
      }
      packet = {
        unsubscriptions: packet
      }
    }
    queueServerSideJob(this, finished => handleUnsubscribe(this, packet, finished), done)
  }

  /**
   * Handle successful drain - socket is writable again
   * Clears timer and completes all pending drain callbacks
   */
  _handleDrain () {
    this._drainListening = false
    // Clear the single per-client timer
    if (this._drainTimer) {
      clearTimeout(this._drainTimer)
      this._drainTimer = null
    }

    // Complete all pending drain callbacks
    const pending = this._pendingDrains
    this._pendingDrains = []
    for (let i = 0; i < pending.length; i++) {
      setImmediate(pending[i], null, this)
    }
  }

  /**
   * Handle drain timeout - client failed to drain within timeout
   * Disconnects the client and fails all pending callbacks
   */
  _handleDrainTimeout () {
    this._drainTimer = null
    this._drainListening = false

    // Remove drain listener to prevent it firing after disconnect
    if (this._onDrainBound) {
      this.conn.removeListener('drain', this._onDrainBound)
    }

    // Fail all pending callbacks
    const error = new Error('drain timeout')
    const pending = this._pendingDrains
    this._pendingDrains = []
    for (let i = 0; i < pending.length; i++) {
      setImmediate(pending[i], error, this)
    }

    // Disconnect the slow client
    this.conn.destroy(error)
  }

  /**
   * Register a callback to be called when socket drains
   * Uses per-client coalesced timer to reduce timer overhead
   * @param {Function} callback - called with (err, client)
   */
  waitForDrain (callback) {
    // Queue in both modes so close() can fail callbacks still waiting
    this._pendingDrains.push(callback)

    // Already waiting: one listener (and timer) per client
    if (this._drainListening) {
      return
    }
    this._drainListening = true

    // Create bound drain handler (if not already created)
    if (!this._onDrainBound) {
      this._onDrainBound = this._handleDrain.bind(this)
    }

    // Set up single drain listener
    this.conn.once('drain', this._onDrainBound)

    // drainTimeout <= 0: no timer, wait for drain or close()
    const drainTimeout = this.broker?.opts?.drainTimeout
    if (drainTimeout > 0) {
      // Create single timer for this client
      this._drainTimer = setTimeout(
        this._handleDrainTimeout.bind(this),
        drainTimeout
      )
      this._drainTimer.unref() // Don't keep process alive
    }
  }

  // MQTT 5.0: gracefully disconnect a client by sending a DISCONNECT packet
  // with a reason code (and optional properties) before closing the
  // connection. For v3/v4 clients, which have no server-side DISCONNECT, this
  // just closes the connection. [MQTT-3.14.0-1]
  disconnect (opts, done) {
    if (typeof opts === 'function') {
      done = opts
      opts = {}
    }
    opts = opts || {}

    const reasonCode = opts.reasonCode ?? 0
    // Record the server-sent reason code so it is observable on the subsequent
    // 'clientDisconnect' broker event: ops can distinguish a kick (0x8E
    // takeover, 0x8B shutdown, 0x95 packet-too-large) from a normal drop. v5
    // only — a numeric v5 reason code is meaningless to a v3/v4 client.
    if (this.version === 5) {
      this.disconnectReasonCode = reasonCode
    }

    if (this._canSendDisconnect()) {
      const packet = { cmd: 'disconnect', reasonCode }
      if (opts.properties) {
        packet.properties = opts.properties
      }
      const that = this
      write(this, packet, function (err) {
        // Surface a failed graceful close instead of dropping it silently.
        if (err) that.emit('error', err)
        that.close(done)
      })
      this._disconnectSent = true
    } else {
      this.close(done)
    }
  }

  // only after a successful CONNACK [MQTT-3.14.0-1]; `connected` is set later, once the
  // packets held during the handshake have run
  _canSendDisconnect () {
    return this.version === 5 && this.connackSent && (this.connecting || this.connected) &&
      !this.closed && !this.errored
  }

  // MQTT 5.0 Maximum Packet Size: reject an oversized inbound frame. A
  // connected v5 client is told why with a 0x95 (Packet too large) DISCONNECT;
  // otherwise (pre-auth, or a v3/v4 client with no server-side DISCONNECT) the
  // connection is dropped. Either way the rejection is observable, carrying the
  // offending size and the configured limit. [MQTT-3.2.2-15]
  rejectPacketTooLarge (size, done) {
    const err = new Error('packet too large')
    err.size = size
    err.maximumPacketSize = this.broker.maximumPacketSize
    this.rejectOnce(err, ReasonCodes.PACKET_TOO_LARGE, done)
  }

  // Report a protocol violation once and close: a v5 client gets a DISCONNECT with
  // reasonCode, any other one is dropped via 'error'. Several packets parsed from one
  // TCP read can each hit the same violation before close() runs; the latch collapses
  // them, and nextBatch stops reading while it is set.
  rejectOnce (err, reasonCode, done) {
    if (this._rejecting) {
      if (typeof done === 'function') done()
      return
    }
    this._rejecting = true
    // a DISCONNECT (e.g. 0x8E takeover) already went out: stop reading and close, nothing new to report
    if (this._disconnectSent) {
      this.close(done)
      return
    }
    if (this._canSendDisconnect()) {
      // the DISCONNECT does not go through the 'error' path, so report it here
      this.broker.emit('clientError', this, err)
      this.disconnect({ reasonCode }, done)
    } else {
      if (typeof done === 'function') done()
      this.emit('error', err)
    }
  }

  close (done) {
    if (this.closed) {
      if (typeof done === 'function') {
        done()
      }
      return
    }

    const that = this
    const conn = this.conn

    this.closed = true

    this._parser.removeAllListeners('packet')
    conn.removeAllListeners('readable')

    this._parser._queue = null
    // queued SUBSCRIBE/UNSUBSCRIBE jobs would only write to the store after close
    dropSubscriptionJobs(this)

    if (this._keepaliveTimer) {
      clearTimeout(this._keepaliveTimer)
      this._keepaliveInterval = -1
      this._keepaliveTimer = null
    }

    if (this._connectTimer) {
      clearTimeout(this._connectTimer)
      this._connectTimer = null
    }

    // Clean up drain timeout timer, listener, and flush pending callbacks
    if (this._drainTimer) {
      clearTimeout(this._drainTimer)
      this._drainTimer = null
    }
    if (this._onDrainBound) {
      this.conn.removeListener('drain', this._onDrainBound)
    }
    this._drainListening = false
    // Flush pending drain callbacks with connection closed error
    const error = new Error('connection closed')
    const pending = this._pendingDrains
    this._pendingDrains = []
    for (let i = 0; i < pending.length; i++) {
      setImmediate(pending[i], error, this)
    }
    failHeldWrites(this, error)

    this._eos()
    this._eos = noop

    handleUnsubscribe(
      this,
      {
        unsubscriptions: Object.keys(this.subscriptions)
      },
      finish)

    function finish () {
      // this client still holds its id's slot (false when the slot is empty too)
      const ownsSession = that.broker.clients[that.id] === that
      // a newer same-id connection holds, is taking over, or already took and left
      // the session; read before unregisterClient clears _registered
      const superseded = that.broker._idHeldByOther(that) || (that._registered && !ownsSession)
      const will = that.will
      // _disconnected is set only if client is disconnected with a valid disconnect packet
      if (!that._disconnected && will) {
        // MQTT 5.0 Will Delay Interval: publish after the delay (capped by the
        // session expiry, since the will is sent no later than session end)
        // instead of immediately. A reconnect within the delay cancels it.
        const willDelay = (that.version === 5 && will.properties?.willDelayInterval) || 0
        const delay = Math.min(willDelay, that.sessionExpiryInterval)
        if (delay === 0) {
          that.broker.publishWill(that, will)
        } else if (!superseded) { // a resumed session cancels its delayed will [MQTT-3.1.3-9]
          that.broker.scheduleWill(that, will, delay)
        }
      } else if (will && !superseded) {
        // delete the persisted will even on clean disconnect https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html#_Toc385349232
        that.broker.persistence.delWill({
          id: that.id,
          brokerId: that.broker.id
        }).then(noop, noop)
      }

      that.will = null // this function might be called twice
      that._will = null

      that.connected = false
      that.connecting = false

      conn.removeAllListeners('error')
      conn.on('error', noop)

      that.broker.unregisterClient(that)
      // MQTT 5.0: keep / expire / wipe the session per its expiry interval.
      if (ownsSession) that.broker.scheduleSessionExpiry(that)

      // [MQTT-3.1.2-6]: a clean session ends with the connection. Without this a
      // client that publishes QoS 2 and never returns leaves its dedup entry
      // behind forever, and repeating it with fresh client ids grows the store
      // without bound. Neither a rejected CONNECT nor a stale close after a
      // same-id takeover may wipe the session it named.
      if (that.clean && ownsSession) {
        cleanIncoming(that.broker.persistence, that).then(noop, noop)
      }

      // clear up the drain event listeners
      that.conn.emit('drain')
      that.conn.removeAllListeners('drain')

      conn.destroy()

      if (typeof done === 'function') {
        done()
      }
    }
  }

  pause () {
    this._paused = true
  }

  resume () {
    this._paused = false
    this._nextBatch()
  }

  // runs, in order, the packets enqueue held while the CONNACK was pending
  _releaseHeldPackets () {
    const q = this._parser._queue
    if (!q) return
    // q may grow while it drains (enqueue appends behind held packets), and a
    // held packet that closes the client must stop the ones behind it; a DISCONNECT
    // destroys the socket first and `closed` follows
    for (let i = 0; i < q.length && !this.closed && !this.conn.destroyed; i++) {
      handle(this, q[i], this._nextBatch)
    }
    this._parser._queue = null
  }

  emptyOutgoingQueue (done) {
    const client = this
    const persistence = client.broker.persistence

    function filter (packet, enc, next) {
      persistence.outgoingClearMessageId(client, packet)
        .then(pkt => next(null, pkt), next)
    }

    pipeline(
      persistence.outgoingStream(client),
      through(filter),
      done
    )
  }
}

function dedupe (client, packet) {
  const id = packet.brokerId
  if (!id) {
    return true
  }
  const duplicates = client.duplicates
  const counter = packet.brokerCounter
  const result = (duplicates[id] || 0) < counter
  if (result) {
    duplicates[id] = counter
  }
  return result
}

// The store clears by message id, so the copy gets one first: without it another waiting message would be cleared.
function dropStored (client, _packet, storedCounter) {
  // emptyQueue, here or on a newer connection, handles the copy itself
  if (!client.connected || client.closed) return
  const persistence = client.broker.persistence
  const packet = new QoSPacket(_packet, client)
  packet.brokerCounter = storedCounter
  persistence.outgoingUpdate(client, packet)
    .then(() => persistence.outgoingClearMessageId(client, packet))
    .catch(noop)
}

function writeQoS (err, client, packet) {
  if (err) {
    // is this right, or we should ignore thins?
    client.emit('error', err)
    // don't pass the error here or it will be thrown by mqemitter
    packet.writeCallback()
  } else {
    write(client, packet, function (err) {
      if (err) {
        client.emit('error', err)
      }
      // don't pass the error here or it will be thrown by mqemitter
      packet.writeCallback()
    })
  }
}

util.inherits(Client, EventEmitter)

function enqueue (packet) {
  const client = this.client
  client._parsingBatch++
  // [MQTT-3.1.0-1] dispatch at once: a CONNECT; a packet with no CONNECT in progress
  // (handle() drops it); or, after the CONNACK, one with nothing held ahead of it
  if (packet.cmd === 'connect' || (!client.connecting && !client.connected) ||
    (client.connackSent && !this._queue?.length)) {
    handle(client, packet, client._nextBatch)
  } else {
    // once the CONNACK is sent the queue is draining, so the limit no longer applies
    if (client.connackSent || this._queue.length < client.broker.queueLimit) {
      this._queue.push(packet)
    } else {
      this.emit('error', new Error('Client queue limit reached'))
    }
  }
}

function noop () {}

// a server-side client.subscribe()/unsubscribe() after close, or still queued at
// close, is told so: it never ran. Without a callback, errors go to clientError.
function queueServerSideJob (client, task, done) {
  const callback = done || (err => {
    if (err) client.broker.emit('clientError', client, err)
  })
  queueSubscriptionJob(client, task, callback, done ? () => done(new Error('connection closed')) : noop)
}

export default Client
