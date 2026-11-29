/**
 * Dispositivo HID++ 2.0 genérico (mouse/teclado Logitech) sobre node-hid asíncrono.
 *
 * - Busca el dispositivo por receptor (Unifying/Bolt, índice 1..6) o Bluetooth (0xFF).
 * - Resuelve índices de funciones con IRoot y los VERIFICA con IFeatureSet: Solaar,
 *   Logi Options+ o la parte de Flow pueden estar hablando con el mismo mouse.
 * - Emite 'event' para las notificaciones del dispositivo (botones desviados, etc.).
 *
 * Usa el identificador de software 0x0F; hidpp.js (Flow) usa 0x02..0x0E.
 */
const HID = require('node-hid');
const fs = require('fs');
const { EventEmitter } = require('events');

const LONG = 0x11;
const SW_ID = 0x0f;
const FEAT_ROOT = 0x0000;
const FEAT_FEATURE_SET = 0x0001;
const RECEIVER_PIDS = new Set([0xc52b, 0xc532, 0xc534, 0xc539, 0xc53f, 0xc547, 0xc548]);

function pad(msg) { while (msg.length < 20) msg.push(0); return msg; }

class HidppDevice extends EventEmitter {
  constructor({ log = console.log } = {}) {
    super();
    this.log = log;
    this.handle = null;
    this.dev = null;
    this.path = null;
    this.receiver = false;
    this.features = new Map(); // featureId → índice
    this.waiters = new Set();
    this.queue = Promise.resolve();
    this.denied = [];
  }

  get connected() { return !!this.handle; }

  _candidates() {
    const list = HID.devices().filter((d) => d.vendorId === 0x046d
      && ((d.usagePage === 0xff00 && d.usage === 2) || (d.usagePage === 0xff43 && (d.usage & 0xff) === 2)));
    list.sort((a, b) => (RECEIVER_PIDS.has(b.productId) ? 1 : 0) - (RECEIVER_PIDS.has(a.productId) ? 1 : 0));
    const seen = new Set();
    return list.filter((d) => !seen.has(d.path) && seen.add(d.path));
  }

  _onData(h, r) {
    if (h !== this.handle && !this.probing) return;
    for (const w of [...this.waiters]) if (w.h === h) w.onData(r);
    if (h !== this.handle || !r || r.length < 4) return;
    // Notificación del dispositivo: reporte largo/corto con sw id 0 en el índice de una función
    if ((r[0] === LONG || r[0] === 0x10) && (this.dev === 0xff || r[1] === this.dev) && (r[3] & 0x0f) === 0 && r[2] !== 0xff) {
      this.emit('event', { feat: r[2], fn: r[3] >> 4, data: Buffer.from(r).subarray(4) });
    }
    // Receptor: aviso de conexión/desconexión del dispositivo (HID++ 1.0, 0x41)
    if (r[0] === 0x10 && r[2] === 0x41 && r[1] === this.dev) this.emit('link', { online: !(r[4] & 0x40) });
  }

  async _open(path) {
    const h = await HID.HIDAsync.open(path);
    // Bucle de lectura propio: en Windows los eventos 'data' de HIDAsync no siempre
    // llegan, mientras que read(timeout) funciona en todos los sistemas.
    h.reading = true;
    h.reader = (async () => {
      while (h.reading) {
        let r;
        try { r = await h.read(250); } catch {
          if (h.reading && h === this.handle) this._lost();
          break;
        }
        if (r && r.length) this._onData(h, r);
      }
    })();
    return h;
  }

  async _closeHandle(h) {
    if (!h) return;
    h.reading = false;
    try { await h.reader; } catch {}
    try { await h.close(); } catch {}
  }

  _rawRequest(h, dev, feat, fn, params = [], timeout = 1000) {
    return new Promise((resolve) => {
      const w = {
        h,
        onData: (r) => {
          if (dev !== 0xff && r[1] !== dev) return;
          if ((r[2] === 0xff && r[3] === feat && (r[4] & 0x0f) === SW_ID) || (r[2] === 0x8f && r[3] === feat)) return done(null);
          if (r[2] === feat && (r[3] & 0x0f) === SW_ID && (r[3] >> 4) === fn) done(Buffer.from(r).subarray(4));
        },
      };
      const timer = setTimeout(() => done(null), timeout);
      const done = (v) => { clearTimeout(timer); this.waiters.delete(w); resolve(v); };
      this.waiters.add(w);
      h.write(pad([LONG, dev, feat, (fn << 4) | SW_ID, ...params])).catch(() => done(null));
    });
  }

  /** Busca un dispositivo que tenga `requiredFeature`. true si está conectado a este equipo. */
  async connect(requiredFeature) {
    if (this.handle && await this.ping()) return true;
    await this.close();
    this.denied = [];
    this.probing = true;
    try {
      for (const d of this._candidates()) {
        if (process.platform === 'linux') {
          try { fs.accessSync(d.path, fs.constants.R_OK | fs.constants.W_OK); } catch { this.denied.push(d.path); continue; }
        }
        let h;
        try { h = await this._open(d.path); } catch { continue; }
        const receiver = RECEIVER_PIDS.has(d.productId);
        for (const dev of receiver ? [1, 2, 3, 4, 5, 6] : [0xff]) {
          const idx = await this._resolve(h, dev, requiredFeature, receiver ? 400 : 1500);
          if (idx) {
            Object.assign(this, { handle: h, dev, path: d.path, receiver });
            this.features = new Map([[requiredFeature, idx]]);
            return true;
          }
        }
        await this._closeHandle(h);
      }
    } finally { this.probing = false; }
    return false;
  }

  async _resolve(h, dev, featureId, timeout) {
    const r = await this._rawRequest(h, dev, FEAT_ROOT, 0, [featureId >> 8, featureId & 0xff], timeout);
    if (!r || !r[0]) return 0;
    const fsx = await this._rawRequest(h, dev, FEAT_ROOT, 0, [FEAT_FEATURE_SET >> 8, FEAT_FEATURE_SET & 0xff], timeout);
    if (!fsx || !fsx[0]) return 0;
    const v = await this._rawRequest(h, dev, fsx[0], 1, [r[0]], timeout);
    return v && ((v[0] << 8) | v[1]) === featureId ? r[0] : 0;
  }

  /** Índice verificado de una función (0 si el dispositivo no la tiene) */
  async feature(featureId) {
    if (!this.handle) return 0;
    if (this.features.has(featureId)) return this.features.get(featureId);
    const idx = await this._resolve(this.handle, this.dev, featureId, this.receiver ? 600 : 1500);
    this.features.set(featureId, idx);
    return idx;
  }

  /** Petición a una función por su id. Devuelve los bytes de respuesta o null. Serializada. */
  request(featureId, fn, params = [], timeout) {
    const run = async () => {
      const idx = await this.feature(featureId);
      if (!idx) return null;
      return this._rawRequest(this.handle, this.dev, idx, fn, params, timeout ?? (this.receiver ? 800 : 1500));
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async ping() {
    if (!this.handle) return false;
    const fsIdx = this.features.get(FEAT_FEATURE_SET) || await this.feature(FEAT_FEATURE_SET);
    if (!fsIdx) return false;
    const r = await this._rawRequest(this.handle, this.dev, fsIdx, 0, [], this.receiver ? 500 : 1500);
    if (!r) return false;
    return true;
  }

  _lost() {
    const h = this.handle;
    this.handle = null;
    this.features.clear();
    if (h) { h.reading = false; h.close().catch(() => {}); }
    this.emit('disconnected');
  }

  async close() {
    const h = this.handle;
    this.handle = null;
    this.features.clear();
    await this._closeHandle(h);
  }
}

module.exports = { HidppDevice, SW_ID };
