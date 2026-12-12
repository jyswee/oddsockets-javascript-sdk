const EventEmitter = require('eventemitter3');

/**
 * Direct link between two players in one channel (FEAT-2026-1204-0042).
 *
 * Setup messages (offer/answer/candidates) travel through the worker's
 * peer_signal event: targeted at one player, never stored, both players must be
 * subscribed to the channel. Once the link is up, game data flows player to
 * player (or through a relay) and never touches the channel.
 *
 * Two lanes, the same on every OddSockets SDK so a browser player can link with
 * a Unity or Godot player:
 *   - unreliable: data channel id 0, unordered, no retransmits (positions, ticks)
 *   - reliable:   data channel id 1, ordered, retransmitted (events)
 * Text frames carry JSON, binary frames carry raw bytes.
 *
 * Path reported through 'path':
 *   - 'channel': no link yet (or it dropped); sends go through OddSockets to that
 *                one player, never stored, and count as messages
 *   - 'direct':  link is up player to player
 *   - 'relay':   link is up through a relay
 *   - 'closed'
 */

const LANE_UNRELIABLE = 0;
const LANE_RELIABLE = 1;
const ICE_REQUEST_TIMEOUT_MS = 3000;
const SIGNAL_ACK_TIMEOUT_MS = 5000;
const DISCONNECT_GRACE_MS = 3000;
const MAX_ICE_RESTARTS = 3;
const STATS_INTERVAL_MS = 1000;

function isBinary(data) {
  return data instanceof ArrayBuffer || ArrayBuffer.isView(data);
}

function toBytes(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function bytesToBase64(bytes) {
  if (typeof btoa === 'function') {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(b64) {
  if (typeof atob === 'function') {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

class Peer extends EventEmitter {
  /**
   * Use channel.peer(userId) rather than constructing this directly.
   * @param {Channel} channel - Subscribed channel both players are in
   * @param {string} userId - The other player's userId
   * @param {Object} [options]
   * @param {Array} [options.iceServers] - ICE servers to use. When omitted the
   *   worker is asked for them (peer_ice); without an answer only direct paths
   *   on the same network can form, and everything else stays on 'channel'.
   * @param {boolean} [options.relayOnly=false] - Only connect through a relay, so
   *   neither player sees the other's network address.
   * @param {Function} [options.RTCPeerConnection] - WebRTC implementation outside
   *   the browser. Defaults to the global RTCPeerConnection.
   * @private
   */
  constructor(channel, userId, options = {}) {
    super();

    const RTC = options.RTCPeerConnection || (typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null);
    if (!RTC) {
      throw new Error('WebRTC is not available here; pass options.RTCPeerConnection');
    }

    this.channel = channel;
    this.client = channel.client;
    this.userId = String(userId);
    this.options = { relayOnly: false, ...options };
    // A link the other player opened waits for their offer before it ever
    // offers itself; two first offers would cross. Restarts later may come
    // from either side.
    this._incoming = !!options._incoming;
    this._negotiatedOnce = false;
    this.path = 'channel';
    this.roundTripMs = null;

    this._RTC = RTC;
    this._pc = null;
    this._lanes = [null, null];
    this._remoteConn = null;
    // Ids of this link and of the other player's link: messages of a link that
    // has since closed must not land in the next one between the same players.
    this._sid = Math.random().toString(36).slice(2, 10);
    this._remoteSid = null;
    // A reset and the offer after it carry one reset id; messages can arrive
    // out of order, so whichever lands first applies the reset.
    this._lastResetId = null;
    this._makingOffer = false;
    this._ignoreOffer = false;
    this._closed = false;
    this._iceRestarts = 0;
    this._disconnectTimer = null;
    this._statsTimer = null;
    this._queue = Promise.resolve();
    this._reliableTail = Promise.resolve();
    this._pendingCandidates = [];
    this._reliablePending = 0;

    this._onNetworkChange = () => this._restartIce('network change');
    this._ready = this._init();
  }

  /**
   * Send on the unreliable lane (latest-wins data such as positions).
   * @param {*} data - JSON-serialisable value, or ArrayBuffer / typed array
   * @returns {string} The path the data went on
   */
  sendUnreliable(data) {
    return this._send(data, LANE_UNRELIABLE);
  }

  /**
   * Send on the reliable lane (events that must arrive, in order).
   * @param {*} data - JSON-serialisable value, or ArrayBuffer / typed array
   * @returns {string} The path the data went on
   */
  sendReliable(data) {
    return this._send(data, LANE_RELIABLE);
  }

  /**
   * Close the link. The other player's peer closes too.
   */
  close() {
    if (this._closed) return;
    this._signal({ k: 'bye' }).catch(() => {});
    this._shutdown('closed');
  }

  /**
   * Current link details from the WebRTC stats.
   * @returns {Promise<{path:string, roundTripMs:(number|null), localCandidateType:(string|null), remoteCandidateType:(string|null)}>}
   */
  async getStats() {
    const pair = await this._selectedPair();
    return {
      path: this.path,
      roundTripMs: pair ? pair.roundTripMs : null,
      localCandidateType: pair ? pair.localType : null,
      remoteCandidateType: pair ? pair.remoteType : null
    };
  }

  // ---------------------------------------------------------------- internal

  async _init() {
    this._iceServers = await this._resolveIceServers();
    if (this._closed) return;
    this._createPc();

    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', this._onNetworkChange);
    }
    const net = typeof navigator !== 'undefined' && navigator.connection;
    if (net && net.addEventListener) net.addEventListener('change', this._onNetworkChange);
  }

  _createPc() {
    const pc = new this._RTC({
      iceServers: this._iceServers,
      iceTransportPolicy: this.options.relayOnly ? 'relay' : 'all'
    });
    this._pc = pc;

    // Negotiated lanes: both sides create the same ids, so neither waits for
    // the other to announce them and a browser, Unity or Godot player all match.
    this._lanes[LANE_UNRELIABLE] = this._setupLane(pc.createDataChannel('os-unreliable', {
      negotiated: true, id: LANE_UNRELIABLE, ordered: false, maxRetransmits: 0
    }), LANE_UNRELIABLE);
    this._lanes[LANE_RELIABLE] = this._setupLane(pc.createDataChannel('os-reliable', {
      negotiated: true, id: LANE_RELIABLE, ordered: true
    }), LANE_RELIABLE);

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this._signal({ k: 'cand', d: candidate.toJSON ? candidate.toJSON() : candidate }).catch(() => {});
    };

    // Either side may start (or restart) negotiation; collisions are settled by
    // the polite/impolite rule in _onDescription.
    pc.onnegotiationneeded = async () => {
      if (this._closed || pc.signalingState !== 'stable') return;
      if (this._incoming && !this._negotiatedOnce) return;
      try {
        this._makingOffer = true;
        if (!(await this._setLocal())) return;
        // A colliding offer may have rolled this one back meanwhile; the answer
        // to it was already sent, so don't send it twice.
        if (pc.signalingState !== 'have-local-offer') return;
        const local = pc.localDescription;
        await this._signal({ k: 'desc', d: { type: local.type, sdp: local.sdp } });
      } catch (error) {
        this.emit('error', error);
      } finally {
        this._makingOffer = false;
      }
    };

    pc.onconnectionstatechange = () => this._onConnectionState();
  }

  // The other player started over on a fresh connection (a Godot player can't
  // restart ICE): drop ours and wait for their offer.
  _resetPc() {
    const old = this._pc;
    if (old) {
      old.onicecandidate = null;
      old.onnegotiationneeded = null;
      old.onconnectionstatechange = null;
      this._lanes.forEach((dc) => { if (dc) { dc.onopen = dc.onclose = dc.onmessage = null; } });
      old.close();
    }
    this._incoming = true;
    this._negotiatedOnce = false;
    this._makingOffer = false;
    this._ignoreOffer = false;
    this._pendingCandidates = [];
    this._iceRestarts = 0;
    clearTimeout(this._disconnectTimer);
    this._createPc();
    this._updatePath();
  }

  async _resolveIceServers() {
    if (Array.isArray(this.options.iceServers)) return this.options.iceServers;
    const socket = this.client._getSocket();
    if (!socket || this.client._peerIceUnsupported) return [];
    try {
      const res = await socket.timeout(ICE_REQUEST_TIMEOUT_MS).emitWithAck('peer_ice', { channel: this.channel.name });
      if (res && res.ok && Array.isArray(res.iceServers)) return res.iceServers;
    } catch (_) {
      // This worker does not hand out ICE servers; don't wait again. Only
      // same-network direct paths can form.
      this.client._peerIceUnsupported = true;
    }
    return [];
  }

  _setupLane(dc, lane) {
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => this._updatePath();
    dc.onclose = () => this._updatePath();
    dc.onmessage = (event) => {
      let data = event.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (_) { return; }
      } else {
        data = new Uint8Array(data);
      }
      this._deliver(data, lane, this.path);
    };
    return dc;
  }

  _send(data, lane) {
    if (this._closed) throw new Error('Peer is closed');
    const dc = this._lanes[lane];
    // Reliable data still queued on the channel goes first, so the lane stays in order.
    const queued = lane === LANE_RELIABLE && this._reliablePending > 0;
    if (!queued && dc && dc.readyState === 'open' && (this.path === 'direct' || this.path === 'relay')) {
      dc.send(isBinary(data) ? data : JSON.stringify(data));
      return this.path;
    }
    // No link yet: through OddSockets to this one player.
    const env = { k: 'msg', l: lane };
    if (isBinary(data)) env.b = bytesToBase64(toBytes(data));
    else env.d = data;
    if (lane === LANE_RELIABLE) {
      // The worker handles each message on its own, so two in flight can
      // overtake each other: reliable ones go one at a time.
      this._reliablePending++;
      this._reliableTail = this._reliableTail
        .then(() => this._signal(env))
        .catch((error) => this.emit('error', error))
        .finally(() => { this._reliablePending--; });
    } else {
      this._signal(env).catch((error) => this.emit('error', error));
    }
    return 'channel';
  }

  _deliver(data, lane, path) {
    this.emit('message', data, { reliable: lane === LANE_RELIABLE, path, from: this.userId });
  }

  /** Send one setup message (or channel-lane message) to the other player. */
  async _signal(data) {
    const socket = this.client._getSocket();
    if (!socket || !this.client._isConnected()) throw new Error('Client is not connected');
    data = { ...data, s: this._sid };
    const body = { channel: this.channel.name, to: this.userId, data };
    if (this._remoteConn) body.toConn = this._remoteConn;
    const sentOn = socket.id;
    let res;
    try {
      res = await socket.timeout(SIGNAL_ACK_TIMEOUT_MS).emitWithAck('peer_signal', body);
    } catch (_) {
      // The connection it went out on dropped. A lost setup message is
      // recovered by the reconnect (a 'conn' notice, and an ICE restart if the
      // link is down); lost channel-lane data is reported.
      const now = this.client._getSocket();
      if (data.k !== 'msg' && (!now || now.id !== sentOn)) return null;
      throw new Error(`peer_signal (${data.k}) timed out`);
    }
    if (!res || !res.ok) {
      // A candidate refused because the other player is briefly out of the
      // channel (their reconnect) is recovered by that reconnect.
      if (data.k === 'cand' && res && res.error === 'PEER_NOT_FOUND') return null;
      const error = new Error(`peer_signal (${data.k}): ${(res && res.message) || 'failed'}`);
      error.code = res && res.error;
      if (res && res.retryAfter) error.retryAfter = res.retryAfter;
      throw error;
    }
    return res;
  }

  /** Called by the channel for every peer_signal from this player. */
  _handleSignal(signal) {
    this._queue = this._queue.then(async () => {
      await this._ready;
      if (this._closed) return;
      await this._process(signal);
    }).catch((error) => this.emit('error', error));
  }

  async _process(signal) {
    const msg = signal.data || {};

    // Bind to the other player's connection. A fresh offer or a 'conn' notice
    // rebinds it (their reconnect, or a restart from a new tab); anything else
    // from another of their connections is stale and dropped.
    const rebinds = msg.k === 'conn' || msg.k === 'reset' || (msg.k === 'desc' && msg.d && msg.d.type === 'offer');
    if (!this._remoteConn || rebinds) this._remoteConn = signal.fromConn;
    else if (signal.fromConn !== this._remoteConn) return;
    if (msg.s) {
      if (!this._remoteSid || rebinds) this._remoteSid = msg.s;
      else if (msg.s !== this._remoteSid) return;
    }

    switch (msg.k) {
      case 'desc':
        if (msg.r && msg.r !== this._lastResetId) {
          // The offer of a reset that hasn't arrived yet: apply the reset now.
          this._lastResetId = msg.r;
          this._resetPc();
        }
        await this._onDescription(msg.d);
        break;
      case 'cand':
        // A candidate can overtake the description it belongs to; hold it until
        // that description is set.
        if (!this._pc.remoteDescription) {
          this._pendingCandidates.push(msg.d);
          break;
        }
        try {
          await this._pc.addIceCandidate(msg.d);
        } catch (error) {
          if (!this._ignoreOffer) throw error;
        }
        break;
      case 'msg':
        this._deliver(msg.b !== undefined ? base64ToBytes(msg.b) : msg.d, msg.l === LANE_RELIABLE ? LANE_RELIABLE : LANE_UNRELIABLE, 'channel');
        break;
      case 'conn':
        if (this._pc.connectionState !== 'connected') this._restartIce('other player reconnected');
        break;
      case 'reset':
        if (msg.r && msg.r === this._lastResetId) break; // already applied by its offer
        this._lastResetId = msg.r || null;
        this._resetPc();
        break;
      case 'bye':
        this._shutdown('closed by the other player');
        break;
      default:
        break;
    }
  }

  async _onDescription(desc) {
    const pc = this._pc;
    // An answer means something only while this side waits for one: a late
    // answer to an offer since replaced (a collision or a restart) can't apply.
    if (desc.type === 'answer' && pc.signalingState !== 'have-local-offer') return;
    const offerCollision = desc.type === 'offer' && (this._makingOffer || pc.signalingState !== 'stable');
    // Polite side yields on a collision. Both sides compare the same two
    // connection ids, so exactly one of them is polite.
    const polite = String(this.client._getSocket().id) < String(this._remoteConn);
    this._ignoreOffer = !polite && offerCollision;
    if (this._ignoreOffer) return;

    if (offerCollision) await pc.setLocalDescription({ type: 'rollback' });
    await pc.setRemoteDescription(desc);
    // Held candidates may belong to an offer that was since rolled back; those
    // are expected to be refused.
    const held = this._pendingCandidates.splice(0);
    for (const candidate of held) {
      await pc.addIceCandidate(candidate).catch(() => {});
    }
    if (desc.type === 'offer') {
      await this._setLocal();
      const local = pc.localDescription;
      await this._signal({ k: 'desc', d: { type: local.type, sdp: local.sdp } });
    }
    this._negotiatedOnce = true;
  }

  // Explicit create-then-set: some WebRTC stacks lack the parameterless
  // setLocalDescription(). An ICE restart requested with restartIce() is
  // carried by the next createOffer().
  // Returns false when the state moved on while the description was being made
  // (an offer from the other player landed); that offer's handling wins.
  async _setLocal() {
    const pc = this._pc;
    const state = pc.signalingState;
    const desc = state === 'have-remote-offer' ? await pc.createAnswer() : await pc.createOffer();
    if (pc.signalingState !== state) return false;
    await pc.setLocalDescription(desc);
    return true;
  }

  _onConnectionState() {
    const state = this._pc.connectionState;
    clearTimeout(this._disconnectTimer);
    if (state === 'connected') {
      this._iceRestarts = 0;
    } else if (state === 'disconnected') {
      // Often recovers by itself; restart only if it doesn't.
      this._disconnectTimer = setTimeout(() => {
        if (this._pc && this._pc.connectionState === 'disconnected') this._restartIce('link lost');
      }, DISCONNECT_GRACE_MS);
    } else if (state === 'failed') {
      this._restartIce('link failed');
    }
    this._updatePath();
  }

  _restartIce(reason) {
    if (this._closed || !this._pc || this._pc.connectionState === 'closed') return;
    if (this._iceRestarts >= MAX_ICE_RESTARTS) return;
    this._iceRestarts++;
    this.emit('restart', { reason, attempt: this._iceRestarts });
    this._pc.restartIce();
  }

  /** The client got a new socket: tell the other player where we are now. */
  _onReconnected() {
    if (this._closed) return;
    this._signal({ k: 'conn' }).catch((error) => this.emit('error', error));
    if (this._pc && this._pc.connectionState !== 'connected') this._restartIce('reconnected');
  }

  async _updatePath() {
    if (this._closed) return;
    const pc = this._pc;
    const linked = pc && pc.connectionState === 'connected'
      && this._lanes.every((dc) => dc && dc.readyState === 'open');
    let path = 'channel';
    if (linked) {
      const pair = await this._selectedPair();
      if (this._closed) return;
      path = pair && (pair.localType === 'relay' || pair.remoteType === 'relay') ? 'relay' : 'direct';
      if (pair) this.roundTripMs = pair.roundTripMs;
    }
    this._setPath(path);
  }

  _setPath(path) {
    if (path === 'direct' || path === 'relay') this._startStats();
    else this._stopStats();
    if (path === this.path) return;
    this.path = path;
    this.emit('path', path);
  }

  _startStats() {
    if (this._statsTimer) return;
    this._statsTimer = setInterval(async () => {
      const pair = await this._selectedPair();
      if (!pair || this._closed) return;
      this.roundTripMs = pair.roundTripMs;
      const path = pair.localType === 'relay' || pair.remoteType === 'relay' ? 'relay' : 'direct';
      if (path !== this.path && (this.path === 'direct' || this.path === 'relay')) {
        this.path = path;
        this.emit('path', path);
      }
    }, STATS_INTERVAL_MS);
  }

  _stopStats() {
    clearInterval(this._statsTimer);
    this._statsTimer = null;
  }

  async _selectedPair() {
    if (!this._pc) return null;
    let stats;
    try {
      stats = await this._pc.getStats();
    } catch (_) {
      return null;
    }
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) {
      stats.forEach((s) => {
        if (!pair && s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
      });
    }
    if (!pair) return null;
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    return {
      roundTripMs: typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null,
      localType: local ? local.candidateType : null,
      remoteType: remote ? remote.candidateType : null
    };
  }

  _shutdown(reason) {
    if (this._closed) return;
    this._closed = true;
    clearTimeout(this._disconnectTimer);
    this._stopStats();
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('online', this._onNetworkChange);
    }
    const net = typeof navigator !== 'undefined' && navigator.connection;
    if (net && net.removeEventListener) net.removeEventListener('change', this._onNetworkChange);
    if (this._pc) {
      this._pc.onicecandidate = null;
      this._pc.onnegotiationneeded = null;
      this._pc.onconnectionstatechange = null;
      this._pc.close();
    }
    this.channel._removePeer(this);
    if (this._remoteSid) this.channel._retirePeerSid(this._remoteSid);
    this.path = 'closed';
    this.emit('path', 'closed');
    this.emit('close', { reason });
  }
}

Peer.LANE_UNRELIABLE = LANE_UNRELIABLE;
Peer.LANE_RELIABLE = LANE_RELIABLE;

module.exports = Peer;
