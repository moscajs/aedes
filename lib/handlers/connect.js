import { randomUUID } from 'node:crypto'
import { pipeline } from 'stream'
import write, { releaseHeldWrites } from '../write.js'
import QoSPacket from '../qos-packet.js'
import { runSeries, through, validateTopicName, cleanIncoming as cleanIncomingStore, propertyError, topicMatches } from '../utils.js'
import handleSubscribe from './subscribe.js'
import { hasRetainedInbound, adoptInboundWindow } from '../inbound-window.js'
import { SESSION_NEVER_EXPIRES, RECEIVE_MAXIMUM_DEFAULT, ReasonCodes } from '../constants.js'

// Resolves the effective Session Expiry Interval (in seconds) from a CONNECT.
// For MQTT 5.0 it comes from the property (default 0 = ends with the network
// connection). For v3/v4 it is derived from the clean flag: a clean session is
// ephemeral (0), a persistent session never expires.
function sessionExpiryFromConnect (packet) {
  if (packet.protocolVersion === 5) {
    return packet.properties?.sessionExpiryInterval ?? 0
  }
  return packet.clean ? 0 : SESSION_NEVER_EXPIRES
}

// Maps the legacy MQTT 3.1/3.1.1 CONNACK return codes (index) to the
// equivalent MQTT 5.0 CONNACK reason codes. Index 6 (keep alive limit
// exceeded) is aedes-specific; CONNECTION_RATE_EXCEEDED (0x9F) is the
// nearest standard reason code.
const connackReasonCodes = [
  ReasonCodes.SUCCESS, // 0 success
  ReasonCodes.UNSUPPORTED_PROTOCOL_VERSION, // 1 unacceptable protocol version
  ReasonCodes.CLIENT_IDENTIFIER_NOT_VALID, // 2 identifier rejected
  ReasonCodes.SERVER_UNAVAILABLE, // 3 server unavailable
  ReasonCodes.BAD_USERNAME_OR_PASSWORD, // 4 bad user name or password
  ReasonCodes.NOT_AUTHORIZED, // 5 not authorized
  ReasonCodes.CONNECTION_RATE_EXCEEDED // 6 keep alive limit exceeded (aedes-specific)
]

class Connack {
  constructor (arg, version) {
    this.cmd = 'connack'
    this.sessionPresent = arg.sessionPresent
    if (version === 5) {
      // [MQTT-3.2.2-6] CONNACK uses a reason code in MQTT 5.0. An explicit
      // arg.reasonCode (e.g. 0x82 Protocol Error) overrides the v3/v4 map.
      this.reasonCode = arg.reasonCode ?? connackReasonCodes[arg.returnCode] ?? ReasonCodes.UNSPECIFIED_ERROR
      if (arg.properties) {
        this.properties = arg.properties
      }
    } else {
      this.returnCode = arg.returnCode
    }
  }
}

// Builds the MQTT 5.0 CONNACK properties advertising broker capabilities.
// Always returns a fresh object: [MQTT-3.2.2-13] requires every v5 CONNACK to
// advertise that shared subscriptions are unavailable.
function connackProperties (broker) {
  const properties = {}
  // Capabilities that default to "available" (retain, wildcard subscriptions,
  // subscription identifiers, max QoS 2) are not advertised.
  //
  // Shared subscriptions are explicitly advertised as NOT available: aedes can
  // run as a cluster of instances, and shared-subscription group state would be
  // per-instance, so a shared message would be delivered once per instance
  // holding a group member rather than once cluster-wide. Until a cluster-aware
  // implementation lands, [MQTT-3.2.2-13] requires we tell clients it is off.
  properties.sharedSubscriptionAvailable = false
  if (broker.topicAliasMaximum > 0) {
    properties.topicAliasMaximum = broker.topicAliasMaximum
  }
  // Both are enforced inbound: maximumPacketSize per frame, receiveMaximum (already
  // capped by maxInflightInbound in aedes.js) on the QoS 2 in-flight window. See docs/Aedes.md.
  if (broker.maximumPacketSize > 0) {
    properties.maximumPacketSize = broker.maximumPacketSize
  }
  if (broker.receiveMaximum > 0) {
    properties.receiveMaximum = broker.receiveMaximum
  }
  return properties
}

// [#1091] Resolve the broker's Response Information for this client. The
// `responseInformation` broker option is either a static string or a
// `(client) => string | undefined` function. Returns undefined (⇒ the property
// is omitted) when not configured, the function opts out, or the function
// throws — a per-client lookup failure degrades to no property rather than
// breaking the CONNACK (runSeries has no per-action try/catch).
function resolveResponseInformation (client) {
  const ri = client.broker.responseInformation
  if (ri == null) return undefined
  try {
    const value = typeof ri === 'function' ? ri(client) : ri
    return value == null ? undefined : value
  } catch (err) {
    // Surface the resolver failure (a resolver that throws for every client
    // would otherwise omit the property forever, undiagnosably) but keep the
    // property omitted so the handshake proceeds. Use the broker `clientError`
    // event, NOT client.emit('error') — the latter routes to _onError which
    // destroys the connection, which would break the very CONNACK we're mid-way
    // through building.
    client.broker.emit('clientError', client, err)
    return undefined
  }
}

// [#838] A Server Reference is only meaningful with a redirect reason code
// (0x9C Use another server / 0x9D Server moved). Clamp anything else the hook
// set — pairing serverReference with e.g. 0x00 or 0x97 would otherwise emit a
// non-redirect CONNACK carrying a reference the spec binds only to 0x9C/0x9D.
function redirectReasonCode (err) {
  return err.reasonCode === ReasonCodes.SERVER_MOVED
    ? ReasonCodes.SERVER_MOVED
    : ReasonCodes.USE_ANOTHER_SERVER
}

class ClientPacketStatus {
  constructor (client, packet) {
    this.client = client
    this.packet = packet
  }
}

const connectActions = [
  authenticate,
  setKeepAlive,
  fetchSubs,
  restoreSubs,
  storeWill,
  registerClient,
  cleanIncoming,
  doConnack,
  emptyQueue
]

const errorMessages = [
  '',
  'unacceptable protocol version',
  'identifier rejected',
  'Server unavailable',
  'bad user name or password',
  'not authorized',
  'keep alive limit exceeded'
]

function handleConnect (client, packet, done) {
  clearTimeout(client._connectTimer)
  client._connectTimer = null
  client.connecting = true

  // before preConnect, so the hook never sees an array
  const invalid = packet.protocolVersion === 5 && propertyError(packet)
  if (invalid) {
    rejectConnect(client, { ...invalid, version: 5 }, function rejected (e) {
      client.connecting = false
      done(e)
    })
    return
  }

  client.broker.preConnect(client, packet, negate)

  function negate (err, successful) {
    if (!err && successful === true) {
      setImmediate(init, client, packet, done)
      return
    }
    // [#838] Connect-time server redirect: a preConnect error carrying a
    // serverReference redirects a v5 client to another server via a CONNACK
    // (default 0x9C Use another server; 0x9D Server moved via err.reasonCode).
    // client.version isn't assigned before init(), so key off the CONNECT.
    // Keep `connecting` true here so write() still emits the CONNACK; clear it
    // once the packet is on the wire.
    if (err && err.serverReference && packet.protocolVersion === 5) {
      rejectConnect(client, {
        error: err,
        reasonCode: redirectReasonCode(err),
        properties: { serverReference: err.serverReference },
        version: 5
      }, function redirected (e) {
        client.connecting = false
        done(e)
      })
      return
    }
    client.connecting = false
    if (!err) {
      // rejected without an error: there is no CONNACK, so nothing held may run or wait
      client.close(done)
      return
    }
    done(err)
  }
}

// Reject a CONNECT: send the rejection CONNACK and finish the connect with the
// error. Centralizes the near-identical rejection guards in init(). A v5
// `reasonCode` is also attached to the error (matching the `errorCode`
// convention for v3/v4 return codes) so a reject storm is diagnosable from the
// error alone, without parsing the message text. [observability]
function rejectConnect (client, { error, returnCode = 0, reasonCode, properties, version }, done) {
  if (reasonCode !== undefined) {
    error.reasonCode = reasonCode
  }
  doConnack(
    { client, returnCode, reasonCode, properties, sessionPresent: false, version },
    done.bind(null, error))
}

function init (client, packet, done) {
  const clientId = packet.clientId
  let returnCode = 0
  // [MQTT-3.1.2-2]
  if (packet.protocolVersion < 3 || packet.protocolVersion > 5) {
    returnCode = 1
  }
  // MQTT 3.1.0 allows <= 23 client id length
  if (packet.protocolVersion === 3 && clientId.length > client.broker.maxClientsIdLength) {
    returnCode = 2
  }
  // check if the client keepalive is compatible with broker settings.
  // v3/v4 reject; MQTT 5.0 instead imposes the limit via Server Keep Alive.
  if (client.broker.keepaliveLimit && packet.protocolVersion < 5 && (!packet.keepalive || packet.keepalive > client.broker.keepaliveLimit)) {
    returnCode = 6
  }
  // [MQTT-3.1.3-7/8] v3/v4: a zero-byte ClientId requires CleanSession = 1; a
  // zero-byte ClientId with CleanSession 0 must be rejected with return code
  // 0x02 (identifier rejected) and the connection closed. MQTT 5.0 is
  // intentionally different — it allows a zero-byte ClientId and assigns one
  // (reported via the Assigned Client Identifier property, see below) — so this
  // guard is gated on protocolVersion < 5.
  if (packet.protocolVersion < 5 && clientId.length === 0 && packet.clean === false) {
    returnCode = 2
  }
  if (returnCode > 0) {
    const error = new Error(errorMessages[returnCode])
    error.errorCode = returnCode
    // The client is rejected before it is fully accepted, so client.version
    // is intentionally left unset; pass the requested version explicitly so
    // the rejection CONNACK is still serialized with the right protocol.
    rejectConnect(client, { error, returnCode, version: packet.protocolVersion }, done)
    return
  }

  // [MQTT-3.1.2-22] A Receive Maximum of 0 is a Protocol Error; reject the
  // CONNECT with a 0x82 (Protocol Error) CONNACK rather than accepting it.
  if (packet.protocolVersion === 5 && packet.properties?.receiveMaximum === 0) {
    rejectConnect(client, {
      error: new Error('Receive Maximum must not be 0'),
      reasonCode: ReasonCodes.PROTOCOL_ERROR,
      version: 5
    }, done)
    return
  }

  // [MQTT-3.1.2-21 / §3.1.2.11.10] Authentication Data without an Authentication
  // Method is a Protocol Error.
  if (packet.protocolVersion === 5 && packet.properties?.authenticationData !== undefined &&
      packet.properties?.authenticationMethod === undefined) {
    rejectConnect(client, {
      error: new Error('authentication data without authentication method'),
      reasonCode: ReasonCodes.PROTOCOL_ERROR,
      version: 5
    }, done)
    return
  }

  // §4.12 Enhanced authentication (the AUTH packet flow) is not supported. A
  // CONNECT carrying an Authentication Method would otherwise be silently
  // downgraded to username/password auth; reject it with 0x8C instead.
  if (packet.protocolVersion === 5 && packet.properties?.authenticationMethod !== undefined) {
    rejectConnect(client, {
      error: new Error('bad authentication method'),
      reasonCode: ReasonCodes.BAD_AUTHENTICATION_METHOD,
      version: 5
    }, done)
    return
  }

  // the Will Topic is a Topic Name; v3/v4 have no return code for it: close without CONNACK [MQTT-3.1.4-1]
  const willErr = packet.will && validateTopicName(packet.will.topic, 'will', client.broker.maxTopicLevels)
  if (willErr) {
    if (packet.protocolVersion === 5) {
      rejectConnect(client, { error: willErr, reasonCode: ReasonCodes.TOPIC_NAME_INVALID, version: 5 }, done)
      return
    }
    client.connecting = false
    done(willErr)
    return
  }

  client.id = clientId || 'aedes_' + randomUUID()
  client.version = packet.protocolVersion
  // Cache the wire version used for outbound serialization (mqtt-packet only
  // serializes v3/v4/v5; anything else falls back to v4). Stable after CONNECT,
  // so write() reads it instead of recomputing per packet.
  client._wireVersion = (client.version === 3 || client.version === 5) ? client.version : 4
  // MQTT 5.0: when the broker generates the client identifier, report it back
  // to the client via the CONNACK Assigned Client Identifier property.
  client._assignedClientId = clientId ? undefined : client.id
  // MQTT 5.0 Server Keep Alive: when the client's keepalive is unset or above
  // the broker limit, impose the broker's limit instead of rejecting.
  if (packet.protocolVersion === 5 && client.broker.keepaliveLimit &&
      (!packet.keepalive || packet.keepalive > client.broker.keepaliveLimit)) {
    client._serverKeepAlive = client.broker.keepaliveLimit
  }
  // MQTT 5.0 decouples two axes that v3/v4 folded into the clean flag:
  //  - whether to resume a prior session (driven by Clean Start = packet.clean,
  //    still consulted directly by fetchSubs below), and
  //  - whether this session is persisted past disconnect (driven by the
  //    Session Expiry Interval). `client.clean` now tracks the persistence
  //    axis: a session that does not outlive the connection is "clean".
  const requestedSessionExpiry = sessionExpiryFromConnect(packet)
  // Remember the CONNECT value (pre-clamp) so a later DISCONNECT can enforce
  // [MQTT-3.14.4-3]: a non-zero Session Expiry on DISCONNECT is invalid when the
  // CONNECT declared 0.
  client._connectSessionExpiryInterval = requestedSessionExpiry
  client.sessionExpiryInterval = client.broker.clampSessionExpiry(requestedSessionExpiry)
  // [MQTT-3.2.2-3.2 / §3.2.2.3.2] If the broker applied a different Session
  // Expiry Interval than requested (here, clamped down), it must echo the
  // applied value in the CONNACK so the client knows its real session lifetime.
  client._sessionExpiryClamped = packet.protocolVersion === 5 &&
    client.sessionExpiryInterval !== requestedSessionExpiry
  client.clean = client.sessionExpiryInterval === 0
  // [MQTT-3.1.2-4] Clean Start discards any existing session. `client.clean`
  // tracks the *persistence* axis (does the new session outlive the connection),
  // which can be false here while Clean Start is true (clean start + non-zero
  // expiry). Keep the Clean Start flag so the prior session's queued messages
  // are dropped at connect, not delivered to the fresh session.
  client._cleanStart = packet.clean === true
  // MQTT 5.0 flow-control limits the client imposes on the broker. Both are
  // currently ADVISORY: the broker stores them but does not enforce them on the
  // delivery path — it will not split/skip an outbound PUBLISH that exceeds the
  // client's maximumPacketSize, nor cap outbound in-flight to receiveMaximum.
  // (Consistent posture; enforcement is a planned follow-up.)
  client.maximumPacketSize = packet.properties?.maximumPacketSize // bytes, broker->client
  client.receiveMaximum = packet.properties?.receiveMaximum ?? RECEIVE_MAXIMUM_DEFAULT // in-flight QoS 1/2
  // MQTT 5.0 Request Problem Information [MQTT-3.1.2-29]: when false the broker
  // must not send a Reason String or User Properties on packets other than
  // PUBLISH/CONNACK/DISCONNECT. mqtt-packet decodes the byte property as a
  // boolean; absent ⇒ true (allowed).
  client._requestProblemInformation = packet.properties?.requestProblemInformation !== false
  // MQTT 5.0 Request Response Information [§3.1.2.11.6]: the client asks the
  // broker to return Response Information in the CONNACK. Default (absent) is
  // false — the broker only returns it on explicit request.
  client._requestResponseInformation = packet.properties?.requestResponseInformation === true
  client._will = packet.will

  runSeries(
    new ClientPacketStatus(client, packet),
    connectActions,
    { returnCode: 0, sessionPresent: false }, // [MQTT-3.1.4-4], [MQTT-3.2.2-4]
    function (err) {
      this.client.connecting = false
      // a held packet may have closed the client
      if (!err && !this.client.closed) {
        this.client.connected = true
        this.client.broker.emit('clientReady', client)
        this.client.emit('connected')
      }
      done(err)
    })
}

function authenticate (arg, done) {
  const client = this.client
  client.pause()
  client.broker.authenticate(
    client,
    this.packet.username,
    this.packet.password,
    negate)

  function negate (err, successful) {
    if (client.closed || client.broker.closed) {
      // not registered: broker.close() may not have closed this client, so do it here
      client.close()
      return
    }
    if (!err && successful) {
      client._authorized = true
      return done()
    }

    if (err) {
      const errCode = err.returnCode
      if (errCode && (errCode >= 2 && errCode <= 5)) {
        arg.returnCode = errCode
      } else {
        arg.returnCode = 5
      }
      if (!err.message) {
        err.message = errorMessages[arg.returnCode]
      }
    } else {
      arg.returnCode = 5
      err = new Error(errorMessages[arg.returnCode])
    }
    // [#838] Server redirect: an authenticate error carrying a serverReference
    // redirects a v5 client to another server via the CONNACK — default 0x9C
    // (Use another server); the hook may set 0x9D (Server moved) via
    // err.reasonCode. §4.11
    if (client.version === 5 && err.serverReference) {
      arg.reasonCode = redirectReasonCode(err)
      arg.properties = { serverReference: err.serverReference }
      // Attach the redirect code to the emitted error too, matching the
      // preConnect path (rejectConnect) so the reason is diagnosable from the
      // connectionError alone, not just the CONNACK.
      err.reasonCode = arg.reasonCode
    }
    err.errorCode = arg.returnCode
    arg.client = client
    doConnack(arg,
      // [MQTT-3.2.2-5]
      client.close.bind(client, done.bind(this, err)))
  }
}

function setKeepAlive (arg, done) {
  const client = this.client
  // MQTT 5.0 Server Keep Alive (if set) overrides the client's requested value.
  const keepalive = client._serverKeepAlive ?? this.packet.keepalive
  if (keepalive > 0) {
    function keepaliveTimeout () {
      client.broker.emit('keepaliveTimeout', client)
      client.emit('error', new Error('keep alive timeout'))
    }
    // [MQTT-3.1.2-24]
    client._keepaliveInterval = (keepalive * 1500) + 1
    client._keepaliveTimer = setTimeout(keepaliveTimeout, client._keepaliveInterval)
  }
  done()
}

function fetchSubs (arg, done) {
  const client = this.client
  if (!this.packet.clean) {
    const subsClient = {
      id: client.id,
      done,
      arg
    }
    client.broker.persistence.subscriptionsByClient({ id: client.id })
      .then(subs => gotSubs(subs, subsClient), subsClient.done)
    return
  }
  arg.sessionPresent = false // [MQTT-3.2.2-1]
  client.broker.persistence.cleanSubscriptions(client)
    .then(() => done(null), done)
}

// [MQTT-3.1.2-6]: the inbound QoS 2 dedup store is session state too, but
// cleanSubscriptions runs before registerClient and this must run after it —
// the takeover of a previous client with the same id happens there, and its
// in-flight incomingStorePacket would otherwise land after the wipe.
function cleanIncoming (arg, done) {
  const client = this.client
  if (!this.packet.clean) {
    adoptInboundWindow(client)
    return done(null)
  }
  // the helper turns a synchronous throw into a rejection: runSeries has no try/catch
  cleanIncomingStore(client.broker.persistence, client)
    .then(() => done(null), done)
}

function gotSubs (subs, client) {
  client.arg.subs = subs.length > 0 ? subs : null
  client.done()
}

function restoreSubs (arg, done) {
  if (arg.subs) {
    handleSubscribe(this.client, { subscriptions: arg.subs }, true, done)
    arg.sessionPresent = !!arg.subs // cast to boolean, [MQTT-3.2.2-2]
    return
  }
  arg.sessionPresent = false // [MQTT-3.2.2-1], [MQTT-3.2.2-3]
  if (this.packet.clean) {
    return done()
  }
  // on sessionPresent 0 the client drops its state and never sends the PUBRELs that free the window
  hasRetainedInbound(this.client).then(retained => {
    arg.sessionPresent = retained
    done()
  })
}

function storeWill (arg, done) {
  const client = this.client
  client.will = client._will
  // delete any existing will messages from persistence
  client.broker.persistence.delWill(client)
    .finally(() => {
      if (client.will) {
        client.broker.persistence.putWill(client, client.will)
          .then(() => done(null, client), done)
      } else {
        done()
      }
    })
}

function registerClient (arg, done) {
  const client = this.client
  client.broker.registerClient(client)
  done()
}

function doConnack (arg, done) {
  const client = arg.client || this.client
  // arg.version is set for pre-acceptance rejections (when client.version is
  // not assigned yet); otherwise fall back to the negotiated client.version.
  const version = arg.version ?? client.version
  // Advertise broker capabilities and negotiated handshake values on a
  // successful v5 connection (never on a rejection carrying an explicit reason).
  // `arg.reasonCode === undefined` (not `!arg.reasonCode`): 0x00 SUCCESS is a
  // valid explicit reason code and must not be conflated with "none passed".
  if (version === 5 && arg.returnCode === 0 && arg.reasonCode === undefined && !arg.properties) {
    // connackProperties() returns a fresh object, so per-client overrides can be
    // written straight onto it — no defensive copy needed.
    arg.properties = connackProperties(client.broker)
    // [#1091] Response Information: returned only when the client asked for it
    // (requestResponseInformation) and the broker is configured to provide it
    // (server MAY, §3.2.2.3.15).
    const responseInformation = client._requestResponseInformation
      ? resolveResponseInformation(client)
      : undefined
    if (client._assignedClientId || client._serverKeepAlive || client._sessionExpiryClamped || responseInformation !== undefined) {
      if (client._assignedClientId) {
        arg.properties.assignedClientIdentifier = client._assignedClientId
      }
      if (client._serverKeepAlive) {
        arg.properties.serverKeepAlive = client._serverKeepAlive
      }
      if (client._sessionExpiryClamped) {
        arg.properties.sessionExpiryInterval = client.sessionExpiryInterval
      }
      if (responseInformation !== undefined) {
        arg.properties.responseInformation = responseInformation
      }
    }
  }
  const connack = new Connack(arg, version)
  write(client, connack, function (err) {
    if (!err) {
      client.broker.emit('connackSent', connack, client)
      client.connackSent = true
      // v5 CONNACKs carry only a reasonCode, v3/v4 only a returnCode
      if ((connack.reasonCode ?? connack.returnCode) === 0) {
        releaseHeldWrites(client)
      } else {
        client.connecting = false // nothing may follow a rejection
      }
    }
    done(err)
  }, version)
}

// push any queued messages (included retained messages) at the disconnected time
// when QoS > 0 and session is true
function emptyQueue (arg, done) {
  const client = this.client
  const persistence = client.broker.persistence
  const outgoing = persistence.outgoingStream(client)

  client.resume()
  // after resume(), so each released packet's nextBatch counts down the read batch
  client._releaseHeldPackets()
  // e.g. a held DISCONNECT: the queue stays stored, so failing to send it is not an error
  const closedByHeld = client.closed || client.conn.destroyed

  pipeline(
    outgoing,
    through(function clearQueue (data, enc, next) {
      // copy: one stored packet can serve subscribers with different SIs
      const si = subscriptionIdentifierFor(client, data.topic)
      if (si !== undefined) {
        data.properties = { ...data.properties, subscriptionIdentifier: si }
      } else if (data.properties?.subscriptionIdentifier !== undefined) {
        // stamped on an earlier resume for a subscription that no longer has one [MQTT-3.3.4-3]
        const { subscriptionIdentifier, ...properties } = data.properties
        data.properties = properties
      }
      // MQTT 5.0 Message Expiry Interval: update the remaining lifetime before
      // delivery (the expired/drop case is handled in emptyQueueFilter, after
      // a message id has been assigned). [MQTT-3.3.2-5]
      const now = Date.now()
      if (data.messageExpiry !== undefined && data.messageExpiry > now) {
        data.properties = data.properties || {}
        data.properties.messageExpiryInterval = Math.ceil((data.messageExpiry - now) / 1000)
      }
      const packet = new QoSPacket(data, client)
      // Here we are deliberatly passing only the error
      // This is because there is no destination stream so the "client"
      // Object filled the buffer up to the highWaterMark preventing stored messages
      // being sent
      packet.writeCallback = (error, _client) => next(error)
      const filter = (err) => emptyQueueFilter(err, client, packet)
      persistence.outgoingUpdate(client, packet)
        .then(() => filter(null, client, packet), err => filter(err, client, packet))
    }),
    err => done(closedByHeld ? null : err)
  )
}

// one SI per message, as on live delivery: any matching filter's SI is valid [MQTT-3.3.4-4]
function subscriptionIdentifierFor (client, topic) {
  if (topic === undefined) return // PUBREL entries carry no topic
  for (const filter in client.subscriptions) {
    const si = client.subscriptions[filter].si
    if (si !== undefined && topicMatches(filter, topic)) return si
  }
}

function emptyQueueFilter (err, client, packet) {
  const next = packet.writeCallback
  // [MQTT-3.1.2-4] On Clean Start the prior session is discarded, so its queued
  // messages must be dropped even when the new session is itself persistable
  // (clean start + non-zero Session Expiry → client.clean === false).
  const discard = client.clean || client._cleanStart

  // a message to discard may be gone already: sent by a hook and acknowledged
  if (err && !discard) {
    client.emit('error', err)
    return next()
  }

  const authorized = (packet.cmd === 'publish')
    ? client.broker.authorizeForward(client, packet)
    : true

  const persistence = client.broker.persistence

  // MQTT 5.0: drop a message whose expiry interval elapsed while it was queued.
  const expired = packet.messageExpiry !== undefined && packet.messageExpiry <= Date.now()

  if (discard || !authorized || expired) {
    persistence.outgoingClearMessageId(client, packet)
      .then(packet => next(null, packet), next)
  } else {
    write(client, packet, next)
  }
}

export default handleConnect
