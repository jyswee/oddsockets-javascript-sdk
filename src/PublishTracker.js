/**
 * Matches every publish() to ITS OWN answer from the worker.
 *
 * Before: each publish() listened for any 'published' on its channel and any
 * 'error' at all, so concurrent publishes on one channel all resolved on the
 * first confirmation (same messageId) and a refusal was never reported to the
 * publish it refused.
 *
 * A worker that acknowledges publishes answers each one through a per-request
 * acknowledgement: success or refusal, exactly. An older worker only sends 'published' and
 * 'error' events; those settle the oldest pending publish of that channel (a
 * refusal that names no channel settles the oldest pending publish). Which kind
 * of worker a socket talks to is learned from its first answer: the worker sends
 * the 'published' event and then the ack, so the first event waits a moment for
 * an ack before the socket is treated as an older worker.
 */

const ACK_WAIT_MS = 50;
const PUBLISH_TIMEOUT_MS = 10000;
// Refusals an older worker sends for a publish, without naming the request.
const PUBLISH_REFUSALS = new Set(['RATE_LIMIT_EXCEEDED', 'INVALID_MESSAGE', 'PERMISSION_DENIED', 'PUBLISH_ERROR', 'MESSAGE_TOO_LARGE']);

const trackers = new WeakMap();

function refusalError(answer) {
  const err = new Error((answer && answer.message) || 'Publish refused');
  err.code = (answer && (answer.error || answer.type)) || 'PUBLISH_REFUSED';
  if (answer && answer.limitType) err.limitType = answer.limitType;
  if (answer && answer.retryAfter !== undefined) err.retryAfter = answer.retryAfter;
  err.details = answer;
  return err;
}

class PublishTracker {
  constructor(socket) {
    this.socket = socket;
    this.mode = 'unknown'; // 'unknown' | 'ack' | 'events'
    this.pending = []; // { channel, resolve, reject, timer }
    this.queued = []; // events held while the mode is unknown
    this.probe = null;

    socket.on('published', (data) => this._onEvent('published', data));
    socket.on('error', (data) => this._onEvent('error', data));
  }

  static for(socket) {
    let t = trackers.get(socket);
    if (!t) {
      t = new PublishTracker(socket);
      trackers.set(socket, t);
    }
    return t;
  }

  publish(payload) {
    return new Promise((resolve, reject) => {
      const entry = { channel: payload.channel, resolve, reject, timer: null };
      entry.timer = setTimeout(() => this._settle(entry, false, new Error('Publish timeout')), PUBLISH_TIMEOUT_MS);
      this.pending.push(entry);
      this.socket.emit('publish', payload, (answer) => this._onAck(entry, answer));
    });
  }

  _settle(entry, ok, value) {
    const i = this.pending.indexOf(entry);
    if (i === -1) return;
    this.pending.splice(i, 1);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(value);
    else entry.reject(value);
  }

  _onAck(entry, answer) {
    if (this.mode !== 'ack') {
      this.mode = 'ack';
      this.queued = [];
      clearTimeout(this.probe);
    }
    if (answer && answer.success) {
      const { success, ...data } = answer;
      this._settle(entry, true, data);
    } else {
      this._settle(entry, false, refusalError(answer));
    }
  }

  _onEvent(kind, data) {
    if (this.mode === 'ack') return;
    if (this.mode === 'unknown') {
      this.queued.push([kind, data]);
      if (!this.probe) {
        this.probe = setTimeout(() => {
          this.probe = null;
          if (this.mode !== 'unknown') return;
          this.mode = 'events';
          const queued = this.queued;
          this.queued = [];
          for (const [k, d] of queued) this._applyEvent(k, d);
        }, ACK_WAIT_MS);
      }
      return;
    }
    this._applyEvent(kind, data);
  }

  _applyEvent(kind, data) {
    if (kind === 'published') {
      const entry = this.pending.find((p) => data && p.channel === data.channel);
      if (entry) this._settle(entry, true, data);
      return;
    }
    if (!data || (data.event && data.event !== 'publish')) return;
    let entry;
    if (data.channel) entry = this.pending.find((p) => p.channel === data.channel);
    else if (PUBLISH_REFUSALS.has(data.type)) entry = this.pending[0];
    if (entry) this._settle(entry, false, refusalError(data));
  }
}

module.exports = PublishTracker;
