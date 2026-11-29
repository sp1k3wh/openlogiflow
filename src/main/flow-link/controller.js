/**
 * Controlador de OpenLogiFlow — varios equipos, modo "cambio de canal" (como Options+ Flow).
 *
 * El mouse Logitech NUNCA viaja por la red: al tocar un borde, el equipo donde está el
 * mouse le ordena por HID++ cambiar al canal del equipo vecino por ese lado (según la
 * disposición compartida) y le avisa (ENTER) a qué altura debe aparecer el cursor.
 *
 * El teclado sigue al cursor: mientras el cursor está en otro equipo, este equipo bloquea
 * su teclado y reenvía las teclas a ESE equipo. En Windows, el teclado del equipo; en Linux,
 * solo los teclados elegidos en la app (p. ej. un Corsair K65), nunca el teclado interno.
 *
 * focus = 'here' (el cursor está aquí) | 'there' (en focusPeer)
 *
 * Mensajes:
 *   ENTER {edge, pos}  "el cursor pasa a ti; aparece en ese borde tuyo, a esta altura"
 *   LEAVE {}           "ahora el cursor está en mí" (a todos: Easy-Switch, atajo, o tras un ENTER)
 *   KEY / KEYSTATE / RELEASE_ALL  teclado reenviado
 *   CONFIG {layout}    disposición de pantallas (gana la más reciente)
 *   DEVICE_SETTINGS    ajustes de dispositivos (DPI, botones…)
 *
 * Atajos en el teclado de Windows:
 *   Ctrl+Alt+<flecha>  pasar al equipo de ese lado sin tocar el borde
 *   Ctrl+Alt+Esc       el teclado vuelve a este equipo
 */
const { EventEmitter } = require('events');
const { FlowLink } = require('./link');
const { HidppMouse } = require('./hidpp');
const { MSG, EDGE } = require('./protocol');
const L = require('./layout');

const KEY_ESC = 1, KEY_LEFTCTRL = 29, KEY_RIGHTCTRL = 97, KEY_LEFTALT = 56, KEY_RIGHTALT = 100;
const ARROW_SIDE = { 105: 'left', 106: 'right', 103: 'top', 108: 'bottom' };
const SIDE_EDGE = { left: EDGE.LEFT, right: EDGE.RIGHT, top: EDGE.TOP, bottom: EDGE.BOTTOM };
const EDGE_SIDE = Object.fromEntries(Object.entries(SIDE_EDGE).map(([s, e]) => [e, s]));
const ENTER_INSET = 6;         // px desde el borde donde aparece el cursor al entrar
const RECLAIM_GRACE_MS = 1500; // ignorar movimientos sueltos justo después de cambiar de canal
const ALIVE_MS = 2500;         // un equipo sin señal hace más que esto no recibe el mouse

class FlowController extends EventEmitter {
  /**
   * @param {object} o.layout      disposición guardada ({at, nodes})
   * @param {object} o.legacy      config de la versión de 2 equipos: {peerSide, sideAt}
   * @param {number} o.myHost      canal del mouse (0..2) de este equipo
   * @param {number} o.manualHost  canal fijado a mano (null = automático)
   * @param {function} o.screen    () => {x,y,w,h} escritorio en px (Linux)
   * @param {object} o.clipboard   proveedor {snapshot, apply, currentHash} (solo en Electron)
   * @param {object} o.options     {enabled, clipboard, files, keyboard, maxFileBytes, downloadDir}
   */
  constructor({ code, id, name, peerAddress, layout, legacy = {}, myHost, manualHost = null, screen,
    clipboard = null, options = {}, log = console.log }) {
    super();
    this.log = log;
    this.isWin = process.platform === 'win32';
    this.osName = this.isWin ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
    this.myHost = Number.isInteger(myHost) ? myHost : (this.isWin ? 1 : 2);
    this.manualHost = Number.isInteger(manualHost) ? manualHost : null;
    if (this.manualHost !== null) this.myHost = this.manualHost;
    this.link = new FlowLink({
      code, id, name, peerAddress, log,
      helloInfo: () => ({ host: this.myHost, os: this.osName }),
    });
    this.selfId = this.link.id;
    this.legacy = legacy;
    this.layout = L.ensureSelf(layout, { id: this.selfId, name: this.link.name, os: this.osName });
    this.screenFn = screen;
    this.focus = 'here';
    this.focusPeer = null;
    this.focusAt = 0;
    this.held = new Map();      // teclas presionadas en este teclado (Windows) → último evento
    this.lastKeyMsgAt = 0;
    this.forwarding = false;
    this.pendingForward = false;
    this.mouse = new HidppMouse({ log });
    this.clipboard = clipboard;
    this.options = { enabled: true, clipboard: true, files: true, keyboard: true, sharedKeyboards: [], maxFileBytes: 2e9, downloadDir: null, ...options };
    this.clipSent = new Map();  // id de equipo → hash del último portapapeles que ya tiene
    this.transfer = null;
    this.lastTransfer = null;
    this.sides = [];
  }

  // ================================================================ estado
  get peers() { return this.link.getPeers(); }
  get peer() { return this.focusPeer ? this.link.getPeer(this.focusPeer) : this.link.getPeers()[0] || null; }
  peerName(id) { return this.link.getPeer(id)?.name || this.layout.nodes[id]?.name || 'el otro equipo'; }
  _seen(id) { return this.link.alive(id, ALIVE_MS) ? this.link.getPeer(id).lastSeen : 0; }

  status() {
    const peers = this.peers;
    const fp = this.focusPeer ? this.link.getPeer(this.focusPeer) : null;
    return {
      state: this.focus === 'here' ? 'local' : 'remote',
      me: { id: this.selfId, name: this.link.name, os: this.osName, host: this.myHost },
      focusPeer: fp ? { id: fp.id, name: fp.name } : null,
      peers: peers.map((p) => ({ id: p.id, name: p.name, address: p.address, host: p.host, os: p.os })),
      layout: this.layout,
      sides: this.sides,
      myHost: this.myHost,
      manualHost: this.manualHost,
      forwardingKeys: this.forwarding,
      active: peers.length > 0 && this.options.enabled,
      options: { ...this.options },
      transfer: this.transfer,
      lastTransfer: this.lastTransfer,
      // compatibilidad con la interfaz de dos equipos
      peer: fp ? { name: fp.name, address: fp.address } : peers[0] ? { name: peers[0].name, address: peers[0].address } : null,
      peerHost: (fp || peers[0])?.host,
      mismatch: this.mismatch || null,
      permissionErrors: [...(this.permissionErrors || []), ...(this.mouse.denied || [])],
      injectError: this.injectError || null,
    };
  }

  _changed() { this.emit('status', this.status()); }

  _save() {
    this.emit('config', { layout: this.layout, myHost: this.myHost, manualHost: this.manualHost });
  }

  // ================================================================ ciclo de vida
  start() {
    this.link.on('peer-up', (p) => this._onPeerUp(p));
    this.link.on('peer-down', (p) => this._onPeerDown(p));
    this.link.on('peers', () => { this._updateEdges(); this._changed(); });
    this.link.on('mismatch', (m) => {
      if (!this.mismatch) this.log(`[Flow] ${m.name} (${m.address}) usa otro código de emparejamiento`);
      this.mismatch = m;
      this._changed();
    });
    this.link.on('message', (m, peer) => this._onMessage(m, peer));
    this.link.start();
    this._startCapture();
    this._startKeyboardCapture();
    this._startInject();
    this._startTransfer();
    this.keyWatchdog = setInterval(() => {
      if (this.inject?.pressedKeys?.size && Date.now() - this.lastKeyMsgAt > 1500) {
        this.log('[Flow] Sin noticias del teclado remoto: suelto las teclas');
        this.inject.releaseAll();
      }
    }, 500);
    this.edgeTimer = setInterval(() => this._updateEdges(), 2000);
    // Precalentar HID++ (por Bluetooth la primera consulta tarda ~1 s) y confirmar el canal
    setTimeout(() => this._learnMyHost(), 1500);
    this._updateEdges();
  }

  stop() {
    clearInterval(this.keyWatchdog);
    clearInterval(this.edgeTimer);
    this._stopForwarding();
    this.transferServer?.stop();
    try { this.capture?.stop(); } catch {}
    try { this.kbd?.stop(); } catch {}
    try { this.inject?.releaseAll(); this.inject?.close?.(); } catch {}
    this.mouse.close().catch(() => {});
    this.link.stop();
  }

  /**
   * Linux: los teclados elegidos (p. ej. un Corsair K65) siguen al cursor. Se escuchan sin
   * agarrar (para los atajos) y se agarran en exclusiva mientras el cursor está en otro equipo.
   */
  _startKeyboardCapture() {
    if (this.isWin) return;
    const wasForwarding = this.forwarding;
    if (wasForwarding) this._stopForwarding();
    try { this.kbd?.stop(); } catch {}
    this.kbd = null;
    const names = this.options.sharedKeyboards || [];
    if (!names.length) { this._changed(); return; }
    const { LinuxCapture, baseName } = require('./linux-capture');
    this.kbd = new LinuxCapture({ log: this.log, only: (d) => (d.isKeyboard || d.hasKeys) && names.includes(baseName(d.name)) });
    this.kbd.on('permission-error', (d) => (this.permissionErrors ||= []).push(d.path));
    this.kbd.on('key', (e) => this._onLocalKey(e));
    this.kbd.start();
    this.log(`[Flow] Teclados que siguen al cursor: ${names.join(', ')}`);
    if (wasForwarding || this.focus === 'there') this._startForwarding();
    this._changed();
  }

  /** Bloquear (o soltar) el teclado local mientras se reenvía */
  _grabKeys(on) {
    if (this.isWin) this.capture?.keysOnly?.(on);
    else this.kbd?.grab(on);
  }

  _canForwardKeys() {
    if (!this.options.keyboard) return false;
    return this.isWin ? !!this.capture?.keysOnly : !!this.kbd;
  }

  /** Mandar los ajustes de un dispositivo a todos los equipos (cada uno confirma) */
  sendDeviceSettings(data) {
    return this.link.sendReliable(MSG.DEVICE_SETTINGS, data);
  }

  setOptions(o) {
    const kbdChanged = o.sharedKeyboards && JSON.stringify(o.sharedKeyboards) !== JSON.stringify(this.options.sharedKeyboards);
    Object.assign(this.options, o);
    if (!this.options.keyboard) this._stopForwarding();
    if (kbdChanged) this._startKeyboardCapture();
    this._updateEdges();
    this._changed();
  }

  // ================================================================ equipos y disposición
  _onPeerUp(peer) {
    let l = L.addNode(this.layout, peer) || this.layout;
    // Migración desde la versión de dos equipos (una sola vez). Solo con EL equipo de
    // antes: el que usa el canal del mouse que tenía guardado (si hay un equipo nuevo en
    // la red, no hay que confundirlo con el de siempre).
    const legacyMatch = this.legacy?.peerSide
      && (!Number.isInteger(this.legacy.peerHost) || !Number.isInteger(peer.host) || peer.host === this.legacy.peerHost);
    if (legacyMatch) {
      const m = L.migrateLegacy(l, this.selfId, peer, this.legacy.peerSide, this.legacy.sideAt);
      if (m) { l = m; this.log(`[Flow] Disposición migrada: ${peer.name} a la ${this.legacy.peerSide}`); }
      this.legacy = null;
      this.emit('legacy-migrated');
    } else if (!this.legacy?.peerSide && !L.placed(l.nodes[peer.id])) {
      // Equipo nuevo y este equipo está solo: colocarlo al lado por defecto (cualquier
      // disposición elegida por el usuario es más nueva y la reemplaza)
      const othersPlaced = Object.entries(l.nodes).some(([id, n]) => id !== this.selfId && id !== peer.id && L.placed(n));
      if (!othersPlaced) l = L.migrateLegacy(l, this.selfId, peer, this.isWin ? 'right' : 'left', 1) || l;
    }
    this._setLayout(l, { broadcast: false });
    this.link.send(MSG.CONFIG, { layout: this.layout }, peer.id); // el más nuevo gana en cada lado
  }

  _onPeerDown(peer) {
    if (this.focusPeer === peer.id && (this.forwarding || this.pendingForward)) {
      this.log(`[Flow] Se perdió ${peer.name}: el teclado vuelve a este equipo`);
      this._stopForwarding();
    }
    this.inject?.releaseAll();
    this._updateEdges();
    this._changed();
  }

  _setLayout(l, { broadcast = true } = {}) {
    this.layout = L.ensureSelf(l, { id: this.selfId, name: this.link.name, os: this.osName });
    this._save();
    if (broadcast) this.link.send(MSG.CONFIG, { layout: this.layout });
    this._updateEdges();
    this._changed();
  }

  /** Colocar un equipo en la cuadrícula (desde la UI). x/y null = quitarlo de la cuadrícula. */
  placeNode(id, x, y) {
    const l = L.place(this.layout, id, x, y);
    if (!l) return false;
    this._setLayout(l);
    return true;
  }

  /** Olvidar un equipo que ya no existe (no se puede si está conectado) */
  forgetNode(id) {
    if (id === this.selfId || this.link.getPeer(id)) return false;
    this._setLayout(L.remove(this.layout, id));
    return true;
  }

  /** Lados con un equipo encendido: ahí se vigila el borde */
  _updateEdges() {
    const sides = this.options.enabled && this.link.getPeers().length
      ? L.activeSides(this.layout, this.selfId, (id) => this._seen(id)) : [];
    if (sides.join() === this.sides.join()) return;
    this.sides = sides;
    this.capture?.watchEdges?.(sides);
    this.emit('edges', sides);
  }

  // ================================================================ canal del mouse
  setMyHost(host) {
    if (host !== null && ![0, 1, 2].includes(host)) return false;
    this.manualHost = host;
    if (host === null) {
      this.log('[Flow] Canal de este equipo: automático');
      this._learnMyHost();
    } else {
      this.myHost = host;
      this.log(`[Flow] Canal de este equipo fijado a mano: ${host + 1}`);
    }
    this._save();
    this._changed();
    return true;
  }

  async _learnMyHost() {
    if (this.manualHost !== null) { this.mouse.find().catch(() => {}); return; }
    const info = await this.mouse.hostInfo().catch(() => null);
    if (!info || info.current === this.myHost) return;
    this.log(`[Flow] Este equipo es el canal ${info.current + 1} del mouse`);
    this.myHost = info.current; // los demás lo sabrán por el siguiente HELLO
    this._save();
    this._changed();
  }

  // ================================================================ entrada local
  _startCapture() {
    if (this.isWin) {
      const { WinCapture } = require('./win-capture');
      this.capture = new WinCapture({ log: this.log });
      this.capture.on('edge', ({ side, pos }) => this.edgeHit(side, pos, 'borde'));
      this.capture.on('reclaim', () => this._reclaim('el mouse volvió a moverse en Windows'));
      this.capture.on('key', (e) => this._onLocalKey(e));
      this.capture.start();
    } else {
      // Linux: solo se escucha (sin agarrar) el mouse Logitech, para notar si vuelve
      // a este equipo con el botón Easy-Switch. El teclado de Linux no se toca.
      const { LinuxCapture } = require('./linux-capture');
      this.capture = new LinuxCapture({ log: this.log, only: (d) => d.isMouse && d.vendor === 0x046d });
      this.permissionErrors = [];
      this.capture.on('permission-error', (d) => this.permissionErrors.push(d.path));
      this.capture.start();
      let moves = 0;
      this.capture.on('move', () => {
        if (this.focus !== 'there' || Date.now() - this.focusAt < RECLAIM_GRACE_MS) { moves = 0; return; }
        if (++moves >= 5) { moves = 0; this._reclaim('el mouse volvió a moverse aquí'); }
      });
    }
  }

  _startInject() {
    try {
      if (this.isWin) {
        const { WinInject } = require('./win-inject');
        this.inject = new WinInject({ log: this.log });
      } else {
        const { LinuxInject } = require('./linux-inject');
        this.inject = new LinuxInject({ log: this.log, screen: () => this._screen() });
      }
    } catch (e) {
      this.injectError = e.message;
      this.log(`[Flow] No se puede colocar el cursor ni recibir teclas: ${e.message}`);
    }
  }

  _screen() {
    if (this.isWin) return this.inject.screen();
    return this.screenFn ? this.screenFn() : { x: 0, y: 0, w: 1920, h: 1080 };
  }

  /**
   * El cursor tocó el borde `side` (sensor en Linux, hook en Windows): el mouse cambia
   * al canal del vecino encendido por ese lado y ese equipo coloca el cursor.
   */
  async edgeHit(side, pos, why = 'borde') {
    const refuse = (reason) => { this.log(`[Flow] Borde ${side} ignorado: ${reason}`); return false; };
    if (!this.options.enabled) return refuse('Flow está desactivado');
    const target = L.activeNeighbor(this.layout, this.selfId, side, (id) => this._seen(id));
    if (!target) return refuse('no hay un equipo encendido de ese lado');
    const peer = this.link.getPeer(target);
    if (!Number.isInteger(peer?.host)) return refuse(`no sé en qué canal del mouse está ${peer?.name}`);
    if (peer.host === this.myHost) return refuse(`${peer.name} dice usar el mismo canal (${peer.host + 1}) que este equipo`);
    if (this.switching) return false;
    this.switching = true;
    let ok = false;
    try {
      if (this.focus !== 'here') {
        // Creíamos que el cursor estaba en otro equipo (se perdió un aviso). Si el mouse
        // está conectado aquí, el cursor está aquí: corregir y seguir.
        if (!(await this.mouse.find())) return refuse('el mouse no está conectado a este equipo');
        this._takeFocus('el mouse está aquí');
      }
      ok = await this.mouse.setHost(peer.host);
    } finally { this.switching = false; }
    if (!ok) return refuse('el mouse no está conectado a este equipo');
    if (this.focus !== 'here') return false;
    // Se reenvía hasta que el otro equipo confirme (la Wi-Fi puede perder paquetes)
    this.link.sendReliable(MSG.ENTER, { edge: SIDE_EDGE[L.OPPOSITE[side]], pos }, target)
      .then((c) => { if (!c) this.log(`[Flow] ${peer.name} no confirmó el cambio`); });
    this._setFocus('there', target, why);
    this._startForwarding();
    this._pushClipboard(target); // el portapapeles viaja con el cursor
    return true;
  }

  _setFocus(focus, peerId, why) {
    const changed = this.focus !== focus || this.focusPeer !== peerId;
    this.focus = focus;
    this.focusPeer = focus === 'there' ? peerId : null;
    if (!changed) return;
    this.focusAt = Date.now();
    this.log(focus === 'there' ? `[Flow] → cursor en ${this.peerName(peerId)} (${why})` : `[Flow] ← cursor aquí (${why})`);
    this._changed();
  }

  /** El cursor pasa a estar aquí: avisar a todos los demás equipos */
  _takeFocus(why, except = null) {
    this._stopForwarding();
    this._setFocus('here', null, why);
    for (const p of this.peers) if (p.id !== except) this.link.sendReliable(MSG.LEAVE, {}, p.id);
  }

  /** El mouse apareció aquí sin pasar por el borde (botón Easy-Switch) */
  _reclaim(why) {
    if (this.focus !== 'there') return;
    this._takeFocus(why); // el equipo que tenía el cursor nos enviará su portapapeles
    setTimeout(() => this._learnMyHost(), 300);
  }

  // ================================================================ teclado compartido
  _onLocalKey(e) {
    if (e.down) this.held.set(e.code, Date.now()); else this.held.delete(e.code);
    if (this.pendingForward) {
      if (this.held.size === 0) { this.pendingForward = false; this._beginForwarding(); }
      return;
    }
    const ctrl = this.held.has(KEY_LEFTCTRL) || this.held.has(KEY_RIGHTCTRL);
    const alt = this.held.has(KEY_LEFTALT) || this.held.has(KEY_RIGHTALT);

    if (this.forwarding) {
      if (ctrl && alt && e.code === KEY_ESC && e.down) {
        this.log('[Flow] Ctrl+Alt+Esc: el teclado vuelve a este equipo');
        this._takeFocus('atajo');
        return;
      }
      this.link.send(MSG.KEY, { code: e.code, down: e.down }, this.focusPeer);
      if (!e.down) this.link.send(MSG.KEY, { code: e.code, down: false }, this.focusPeer); // soltar va duplicado
      return;
    }
    if (ctrl && alt && e.down && ARROW_SIDE[e.code]) this.edgeHit(ARROW_SIDE[e.code], 0.5, 'atajo');
  }

  _startForwarding() {
    if (!this._canForwardKeys()) return;
    // Si hay teclas presionadas, bloquear ahora dejaría su "soltar" sin llegar a Windows
    this._liveKeys();
    if (this.held.size > 0) { this.pendingForward = true; this._startKeyState(); }
    else this._beginForwarding();
  }

  _beginForwarding() {
    if (this.focus !== 'there' || !this.focusPeer) return;
    this.forwarding = true;
    this._grabKeys(true);
    this._startKeyState();
    this._changed();
  }

  /** Teclas presionadas de verdad: un "soltar" perdido no puede dejar una tecla pegada */
  _liveKeys() {
    const now = Date.now();
    for (const [code, t] of this.held) {
      if (now - t > 1200) {
        this.held.delete(code);
        if (this.forwarding) this.link.send(MSG.KEY, { code, down: false }, this.focusPeer);
      }
    }
    return [...this.held.keys()];
  }

  _startKeyState() {
    clearInterval(this.keyStateTimer);
    this.keyStateTimer = setInterval(() => {
      const codes = this._liveKeys();
      if (this.pendingForward && this.held.size === 0) { this.pendingForward = false; this._beginForwarding(); }
      if (this.forwarding) this.link.send(MSG.KEYSTATE, { codes }, this.focusPeer);
    }, 300);
  }

  _stopForwarding() {
    this.pendingForward = false;
    clearInterval(this.keyStateTimer);
    if (!this.forwarding) return;
    this.forwarding = false;
    this._grabKeys(false);
    this.link.send(MSG.RELEASE_ALL, {});
    this.link.send(MSG.RELEASE_ALL, {});
    this._changed();
  }

  // ================================================================ mensajes
  _entryPoint(side, pos) {
    const s = this._screen();
    const p = Math.min(Math.max(pos, 0), 1);
    switch (side) {
      case 'left': return [s.x + ENTER_INSET, s.y + p * (s.h - 1)];
      case 'right': return [s.x + s.w - 1 - ENTER_INSET, s.y + p * (s.h - 1)];
      case 'top': return [s.x + p * (s.w - 1), s.y + ENTER_INSET];
      default: return [s.x + p * (s.w - 1), s.y + s.h - 1 - ENTER_INSET];
    }
  }

  _onMessage({ type, payload, seq }, peer) {
    if (!peer) return;
    if (type === MSG.ENTER || type === MSG.LEAVE || type === MSG.DEVICE_SETTINGS) {
      this.link.send(MSG.ACK, { ref: seq }, peer.id); // confirmar siempre (aunque sea repetido)
    }
    switch (type) {
      case MSG.DEVICE_SETTINGS:
        this.emit('device-settings', payload);
        return;

      case MSG.CONFIG: {
        const theirs = payload?.layout;
        if (!theirs?.nodes) return;
        if ((theirs.at || 0) > (this.layout.at || 0)) {
          // Adoptar la suya, sin perder equipos que solo conocemos nosotros
          const merged = JSON.parse(JSON.stringify(theirs));
          for (const [id, n] of Object.entries(this.layout.nodes)) if (!merged.nodes[id]) merged.nodes[id] = { ...n, x: null, y: null };
          this.log(`[Flow] Disposición actualizada desde ${peer.name}`);
          this._setLayout(merged, { broadcast: false });
        } else if ((theirs.at || 0) < (this.layout.at || 0)) {
          this.link.send(MSG.CONFIG, { layout: this.layout }, peer.id); // la mía es más nueva
        }
        return;
      }

      case MSG.ENTER: { // el mouse viene hacia aquí desde `peer`
        if (Date.now() - (this.lastEnterRx || 0) < 3000 && this.focus === 'here') return; // reenvío
        this.lastEnterRx = Date.now();
        const side = EDGE_SIDE[payload.edge] || L.sideOf(this.layout, this.selfId, peer.id) || 'left';
        if (this.inject) {
          const [x, y] = this._entryPoint(side, payload.pos);
          this.inject.warp(x, y);
        }
        this._takeFocus(`desde ${peer.name}`, peer.id); // avisar a los demás equipos
        setTimeout(() => this._learnMyHost(), 1500);     // confirmar el canal cuando el mouse llegue
        this.emit('mouse-arriving');
        return;
      }

      case MSG.LEAVE: { // el cursor está ahora en `peer`
        const wasHere = this.focus === 'here';
        if (!wasHere && this.focusPeer === peer.id) return;
        this.inject?.releaseAll();
        const oldTarget = this.focusPeer;
        if (this.forwarding && oldTarget && oldTarget !== peer.id) this.link.send(MSG.RELEASE_ALL, {}, oldTarget);
        this._setFocus('there', peer.id, wasHere ? `${peer.name} recuperó el mouse` : `el cursor pasó a ${peer.name}`);
        if (!this.forwarding) this._startForwarding();
        if (wasHere) this._pushClipboard(peer.id);
        return;
      }

      case MSG.KEY:
        this.lastKeyMsgAt = Date.now();
        if (this.focus === 'here') this.inject?.key(payload.code, payload.down);
        return;

      case MSG.KEYSTATE: {
        this.lastKeyMsgAt = Date.now();
        if (!this.inject?.pressedKeys) return;
        const live = new Set(payload.codes);
        for (const code of [...this.inject.pressedKeys]) if (!live.has(code)) this.inject.key(code, false);
        return;
      }

      case MSG.RELEASE_ALL:
        this.inject?.releaseAll();
    }
  }

  // ================================================================ portapapeles y archivos
  _startTransfer() {
    if (!this.clipboard) return;
    const { TransferServer } = require('./transfer');
    const os = require('os');
    const path = require('path');
    this.transferServer = new TransferServer({
      key: this.link.key,
      destDir: () => this.options.downloadDir || path.join(os.homedir(), 'Downloads', 'OpenLogiFlow'),
      isPeer: (addr) => this.peers.some((p) => p.address === addr),
      maxBytes: this.options.maxFileBytes,
      log: this.log,
    });
    this.transferServer.on('progress', ({ received, total, files }) => {
      this._setTransfer({ dir: 'in', files, pct: total ? Math.round((received / total) * 100) : 100 });
    });
    this.transferServer.on('clipboard', async (data) => {
      const from = this.peers.find((p) => p.address === data.address) || this.peer;
      const accept = this.options.clipboard && (!data.files.length || this.options.files);
      if (accept) {
        try {
          await this.clipboard.apply(data);
          // El equipo que lo mandó ya lo tiene: no devolvérselo
          if (from) this.clipSent.set(from.id, await this.clipboard.currentHash());
        } catch (e) { this.log(`[Flow] No se pudo escribir el portapapeles: ${e.message}`); }
      }
      const what = data.files.length ? `${data.files.length} elemento(s) en ${data.dir}` : data.image ? 'una imagen' : 'texto';
      this.lastTransfer = `Recibido de ${from?.name || 'otro equipo'}: ${what}`;
      this.log(`[Flow] Portapapeles recibido: ${what}`);
      if (data.files.length) this.emit('files-received', { count: data.files.length, dir: data.dir, from: from?.name });
      this._setTransfer(null);
    });
    this.transferServer.start();
  }

  _setTransfer(t) {
    this.transfer = t;
    const now = Date.now();
    if (!t || now - (this._lastTransferEmit || 0) > 250) { this._lastTransferEmit = now; this._changed(); }
  }

  /** Manda el portapapeles al equipo `targetId`, si no tiene ya este contenido */
  async _pushClipboard(targetId) {
    const target = targetId && this.link.getPeer(targetId);
    if (!target || !this.clipboard || !this.options.clipboard || this.pushing) return;
    this.pushing = true;
    try {
      const snap = await this.clipboard.snapshot();
      if (snap.empty || snap.hash === this.clipSent.get(target.id)) return;
      const { sendClipboard, collectFiles } = require('./transfer');
      let files = [];
      if (snap.files.length) {
        if (!this.options.files) return;
        files = collectFiles(snap.files);
        const total = files.reduce((a, f) => a + f.size, 0);
        if (total > this.options.maxFileBytes) {
          this.lastTransfer = `No se enviaron los archivos: ${(total / 1e9).toFixed(1)} GB supera el límite`;
          this.log(`[Flow] ${this.lastTransfer}`);
          this._changed();
          return;
        }
      }
      const total = files.reduce((a, f) => a + f.size, 0);
      if (files.length) this._setTransfer({ dir: 'out', files: files.length, pct: 0 });
      await sendClipboard({
        key: this.link.key, address: target.address,
        text: snap.text, html: snap.html, image: snap.image, files, log: this.log,
        onProgress: ({ sent }) => this._setTransfer({ dir: 'out', files: files.length, pct: total ? Math.round((sent / total) * 100) : 100 }),
      });
      this.clipSent.set(target.id, snap.hash);
      const what = files.length ? `${files.length} archivo(s)` : snap.image ? 'una imagen' : 'texto';
      this.lastTransfer = `Enviado a ${target.name}: ${what}`;
      this.log(`[Flow] Portapapeles enviado a ${target.name}: ${what}`);
    } catch (e) {
      this.lastTransfer = `Error al enviar el portapapeles: ${e.message}`;
      this.log(`[Flow] ${this.lastTransfer}`);
    } finally {
      this.pushing = false;
      this._setTransfer(null);
    }
  }
}

module.exports = { FlowController };
