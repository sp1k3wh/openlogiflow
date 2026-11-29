/**
 * FlowLink — red de OpenLogiFlow: descubre los otros equipos (todos los que usen el
 * mismo código de emparejamiento) y mueve los mensajes cifrados entre ellos.
 * No depende de Electron.
 *
 * Eventos:
 *   'peers'    (peers[])           cambió la lista de equipos conectados
 *   'peer-up'  (peer)              apareció un equipo
 *   'peer-down'(peer)              se perdió un equipo (4 s sin HELLO)
 *   'message'  ({type, payload, seq}, peer)  mensaje autenticado recibido
 *   'mismatch' (info)              hay un equipo con la app pero otro código
 */
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const { EventEmitter } = require('events');
const P = require('./protocol');

const HELLO_MS = 1000;
const PEER_TIMEOUT_MS = 4000;
const CANDIDATE_TTL_MS = 10000;

function broadcastAddresses() {
  const out = new Set();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((o, i) => (o | (~mask[i] & 255))).join('.'));
    }
  }
  return [...out];
}

function localAddresses() {
  const s = new Set();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4') s.add(a.address);
  }
  return s;
}

class FlowLink extends EventEmitter {
  /** @param {function} helloInfo  () => datos extra para el HELLO (canal del mouse, sistema) */
  constructor({ code, id, name = os.hostname(), peerAddress = null, helloInfo = () => ({}), log = console.log }) {
    super();
    this.key = P.deriveKey(code);
    this.check = P.keyCheck(this.key);
    this.id = id || crypto.randomUUID();
    this.name = name;
    this.manualPeer = peerAddress;
    this.helloInfo = helloInfo;
    this.log = log;

    this.session = crypto.randomBytes(4).readUInt32BE(0);
    this.seq = 0;
    this.peers = new Map();       // id → {id, name, address, lastSeen, host, os}
    this.candidates = new Map();  // dirección → visto por última vez (descubrimiento)
    this.remoteSeq = new Map();   // sesión remota → último seq
    this.pending = new Map();     // clave → envío confiable en curso
    this.timers = [];
  }

  start() {
    this.disc = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.disc.on('message', (m, r) => this._onDiscovery(m, r));
    this.disc.on('error', (e) => this.log(`[FlowLink] discovery: ${e.message}`));
    this.disc.bind(P.DISCOVERY_PORT, () => this.disc.setBroadcast(true));

    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', (m, r) => this._onInput(m, r));
    this.sock.on('error', (e) => this.log(`[FlowLink] input: ${e.message}`));
    this.sock.bind(P.INPUT_PORT);

    this.own = localAddresses();
    this.timers.push(setInterval(() => this._announce(), 2000));
    this.timers.push(setInterval(() => this._helloAll(), HELLO_MS));
    this.timers.push(setInterval(() => this._checkPeers(), 1000));
    this._announce();
    this.log(`[FlowLink] Iniciado id=${this.id.slice(0, 8)} huella=${this.check.slice(0, 8)}`);
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    for (const e of this.pending.values()) e.cancel();
    try { this.disc?.close(); } catch {}
    try { this.sock?.close(); } catch {}
    const had = this.peers.size;
    this.peers.clear();
    if (had) this.emit('peers', []);
  }

  getPeers() { return [...this.peers.values()].map((p) => ({ ...p })); }
  getPeer(id) { return this.peers.get(id) || null; }

  /** ¿El equipo respondió hace poco? (evita mandar el mouse a un equipo que se apagó) */
  alive(id, maxAge = 2500) {
    const p = this.peers.get(id);
    return !!p && Date.now() - p.lastSeen < maxAge;
  }

  /**
   * Envía un mensaje. `to` = id de un equipo; sin `to`, a todos.
   * Devuelve el seq del último envío (0 si no se mandó nada).
   */
  send(type, payload, to = null) {
    if (!this.sock) return 0;
    const targets = to ? [this.peers.get(to)].filter(Boolean) : [...this.peers.values()];
    if (!targets.length && !to && this.manualPeer) targets.push({ address: this.manualPeer });
    let seq = 0;
    const body = P.encodePayload(type, payload);
    for (const t of targets) {
      seq = ++this.seq;
      this.sock.send(P.seal(this.key, type, this.session, seq, body), P.INPUT_PORT, t.address);
    }
    return seq;
  }

  /**
   * Envío confiable a UN equipo: reenvía cada 150 ms hasta recibir su ACK (máx. `timeout`).
   * Un envío nuevo del mismo tipo al mismo equipo cancela el anterior. Resuelve true si se confirmó.
   */
  sendReliable(type, payload, to, timeout = 2500) {
    if (!to) return Promise.all(this.getPeers().map((p) => this.sendReliable(type, payload, p.id, timeout)))
      .then((r) => r.length > 0 && r.every(Boolean));
    const k = `${type}:${to}`;
    this.pending.get(k)?.cancel();
    return new Promise((resolve) => {
      const seqs = new Set();
      const started = Date.now();
      const entry = { seqs, cancel: () => finish(false) };
      const tick = () => {
        if (Date.now() - started > timeout || !this.peers.has(to)) return finish(false);
        const s = this.send(type, payload, to);
        if (s) seqs.add(s);
      };
      const timer = setInterval(tick, 150);
      const finish = (ok) => {
        clearInterval(timer);
        if (this.pending.get(k) === entry) this.pending.delete(k);
        resolve(ok);
      };
      entry.finish = finish;
      this.pending.set(k, entry);
      tick();
    });
  }

  // --- descubrimiento (texto plano: solo dice "aquí estoy" y la huella del código)
  _announce() {
    if (!this.disc) return;
    const msg = Buffer.from(JSON.stringify({
      app: 'logi-flow-oss', v: P.VERSION, id: this.id, name: this.name, check: this.check,
    }));
    const targets = broadcastAddresses();
    if (this.manualPeer) targets.push(this.manualPeer);
    for (const t of targets) this.disc.send(msg, P.DISCOVERY_PORT, t, () => {});
  }

  _onDiscovery(buf, rinfo) {
    if (this.own.has(rinfo.address)) return;
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (m.app !== 'logi-flow-oss' || m.id === this.id) return;
    if (m.check !== this.check) {
      this.emit('mismatch', { address: rinfo.address, name: m.name });
      return;
    }
    // Solo es candidato; queda emparejado al recibir un HELLO autenticado
    const known = this.peers.get(m.id);
    if (!known || known.address !== rinfo.address) {
      this.candidates.set(rinfo.address, Date.now());
      this._hello(rinfo.address);
    }
  }

  _hello(address) {
    if (!address || !this.sock) return;
    const pkt = P.seal(this.key, P.MSG.HELLO, this.session, ++this.seq,
      P.encodePayload(P.MSG.HELLO, { id: this.id, name: this.name, ...this.helloInfo() }));
    this.sock.send(pkt, P.INPUT_PORT, address);
  }

  _helloAll() {
    const now = Date.now();
    const addrs = new Set([...this.peers.values()].map((p) => p.address));
    for (const [a, t] of this.candidates) {
      if (now - t > CANDIDATE_TTL_MS) this.candidates.delete(a); else addrs.add(a);
    }
    if (this.manualPeer) addrs.add(this.manualPeer);
    for (const a of addrs) this._hello(a);
  }

  // --- canal de entrada cifrado
  _onInput(buf, rinfo) {
    const m = P.open(this.key, buf);
    if (!m) return; // no autentica: se ignora

    const last = this.remoteSeq.get(m.session) ?? -1;
    if (m.seq <= last) return; // repetido o reenviado
    this.remoteSeq.set(m.session, m.seq);
    if (this.remoteSeq.size > 32) this.remoteSeq.delete(this.remoteSeq.keys().next().value);

    if (m.type === P.MSG.HELLO) {
      const { id, name, ...extra } = m.payload || {};
      if (!id || id === this.id) return;
      const prev = this.peers.get(id);
      const peer = { ...(prev || {}), ...extra, id, name, address: rinfo.address, lastSeen: Date.now() };
      this.peers.set(id, peer);
      this.candidates.delete(rinfo.address);
      if (!prev) {
        this.log(`[FlowLink] Emparejado con ${name} (${rinfo.address})`);
        this._hello(rinfo.address); // responder rápido
        this.emit('peer-up', { ...peer });
        this.emit('peers', this.getPeers());
      } else if (prev.address !== rinfo.address || prev.host !== peer.host || prev.name !== name) {
        this.emit('peers', this.getPeers());
      }
      return;
    }
    const peer = [...this.peers.values()].find((p) => p.address === rinfo.address) || null;
    if (peer) peer.lastSeen = Date.now();
    if (m.type === P.MSG.ACK) {
      for (const entry of this.pending.values()) {
        if (entry.seqs.has(m.payload.ref)) entry.finish(true);
      }
      return;
    }
    this.emit('message', m, peer ? { ...peer } : null);
  }

  _checkPeers() {
    const now = Date.now();
    for (const [id, p] of this.peers) {
      if (now - p.lastSeen > PEER_TIMEOUT_MS) {
        this.peers.delete(id);
        this.log(`[FlowLink] Equipo perdido: ${p.name}`);
        this.emit('peer-down', { ...p });
        this.emit('peers', this.getPeers());
      }
    }
  }
}

module.exports = { FlowLink };
