/**
 * Servicio del mouse Logitech (HID++ 2.0): información, batería, DPI, rueda y botones.
 *
 * Los ajustes de desvío de botones, rueda y DPI se pierden cuando el mouse se reconecta
 * o cambia de canal, así que se guardan en la app y se re-aplican cada vez que el mouse
 * llega a este equipo. Al cerrar la app, los botones vuelven a su función original.
 *
 * Eventos: 'changed' (estado para la UI)
 */
const { EventEmitter } = require('events');
const { HidppDevice } = require('./hidpp-device');
const { needsDivert } = require('./actions');

const F = {
  FW: 0x0003, NAME: 0x0005, BATTERY: 0x1000, BATTERY_UNIFIED: 0x1004,
  REPROG: 0x1b04, DPI: 0x2201, HIRES_WHEEL: 0x2121, CHANGE_HOST: 0x1814,
};
const CID_NAMES = {
  0x50: 'Clic izquierdo', 0x51: 'Clic derecho', 0x52: 'Botón medio', 0x53: 'Atrás',
  0x56: 'Adelante', 0x5b: 'Inclinar rueda a la izquierda', 0x5d: 'Inclinar rueda a la derecha',
  0xc3: 'Botón de gestos', 0xc4: 'Botón de modo de rueda', 0xd7: 'Easy-Switch',
};
const GESTURE_THRESHOLD = 60; // unidades del sensor para contar un gesto como movimiento

class MouseService extends EventEmitter {
  /**
   * @param {function} getSettings  (modelKey) => {dpi, invertWheel, buttons:{cid: action}}
   * @param {ActionRunner} runner
   */
  constructor({ getSettings, runner, log = console.log }) {
    super();
    this.log = log;
    this.getSettings = getSettings;
    this.runner = runner;
    this.dev = new HidppDevice({ log });
    this.info = null;          // lo leído del mouse (null = no está en este equipo)
    this.lastInfo = null;      // lo último conocido (para mostrarlo aunque esté en el otro equipo)
    this.pressed = new Set();
    this.gesture = null;       // {cid, action, dx, dy}
    this.diverted = new Set(); // CIDs desviados por nosotros
    this.dev.on('event', (e) => this._onEvent(e));
    this.dev.on('link', ({ online }) => { if (online) this.check(); else this._gone(); });
    this.dev.on('disconnected', () => this._gone());
  }

  start() {
    this.timer = setInterval(() => this.check(), 4000);
    this.batteryTimer = setInterval(() => this._refreshBattery(), 60000);
    this.check();
  }

  async stop() {
    clearInterval(this.timer);
    clearInterval(this.batteryTimer);
    await this._restoreButtons().catch(() => {});
    await this.dev.close();
  }

  status() {
    const info = this.info || this.lastInfo;
    return {
      here: !!this.info,
      known: !!info,
      ...(info || {}),
      permissionDenied: this.dev.denied.length > 0,
    };
  }

  /** Revisar si el mouse está aquí (cada pocos segundos, o al recibir el cursor de Flow) */
  async check() {
    if (this.checking) return;
    this.checking = true;
    try {
      if (this.info) {
        if (!(await this.dev.ping())) this._gone();
        return;
      }
      if (await this.dev.connect(F.DPI)) await this._arrived();
    } catch (e) {
      this.log(`[Mouse] ${e.message}`);
    } finally {
      this.checking = false;
    }
  }

  _gone() {
    if (!this.info) return;
    this.log('[Mouse] El mouse ya no está en este equipo');
    this.info = null;
    this.pressed.clear();
    this.gesture = null;
    this.diverted.clear();
    this.dev.close().catch(() => {});
    this.emit('changed', this.status());
  }

  async _arrived() {
    const info = await this._readInfo();
    if (!info) { await this.dev.close(); return; }
    this.info = info;
    this.lastInfo = info;
    this.log(`[Mouse] ${info.name} conectado aquí (batería ${info.battery ?? '?'}%, ${info.dpi} DPI)`);
    await this.apply();
    this.emit('changed', this.status());
  }

  // ---------------------------------------------------------------- lectura
  async _readInfo() {
    const d = this.dev;
    const info = { modelKey: null, name: null, firmware: null, battery: null, charging: false };

    // Nombre (0x0005)
    const len = (await d.request(F.NAME, 0))?.[0];
    if (len) {
      let name = '';
      while (name.length < len) {
        const c = await d.request(F.NAME, 1, [name.length]);
        if (!c) break;
        const chunk = Buffer.from(c).toString('latin1').replace(/\0.*$/s, '');
        if (!chunk) break;
        name += chunk;
      }
      info.name = name.slice(0, len).replace(/^Wireless Mobile Mouse /, '').trim();
    }
    info.modelKey = info.name || 'mouse';

    // Firmware (0x0003)
    const fw = await d.request(F.FW, 1, [0]);
    if (fw) info.firmware = `${Buffer.from(fw.subarray(1, 4)).toString('ascii')} ${fw[4].toString(16)}.${fw[5].toString(16).padStart(2, '0')}`;

    await this._readBattery(info);

    // DPI (0x2201): lista de valores o rangos con paso
    const list = await d.request(F.DPI, 1, [0]);
    if (list) {
      const vals = [];
      for (let i = 1; i + 1 < list.length; i += 2) {
        const v = (list[i] << 8) | list[i + 1];
        if (!v) break;
        vals.push(v);
      }
      // Formato con rango: [min, 0xE000|paso, max]
      const stepIdx = vals.findIndex((v) => v >= 0xe000);
      if (stepIdx > 0 && vals[stepIdx + 1]) {
        info.dpiRange = { min: vals[stepIdx - 1], max: vals[stepIdx + 1], step: vals[stepIdx] & 0x1fff };
      } else {
        info.dpiValues = vals.filter((v) => v < 0xe000);
      }
      const cur = await d.request(F.DPI, 2, [0]);
      if (cur) { info.dpi = (cur[1] << 8) | cur[2]; info.dpiDefault = (cur[3] << 8) | cur[4] || info.dpi; }
    }

    // Rueda de alta resolución (0x2121): solo usamos "invertir"
    const wc = await d.request(F.HIRES_WHEEL, 0);
    if (wc) {
      info.wheel = { canInvert: !!(wc[1] & 0x08) };
      const wm = await d.request(F.HIRES_WHEEL, 1);
      if (wm) { info.wheel.mode = wm[0]; info.wheel.inverted = !!(wm[0] & 0x04); }
    }

    // Botones reprogramables (0x1b04)
    const n = (await d.request(F.REPROG, 0))?.[0] || 0;
    info.buttons = [];
    for (let i = 0; i < n; i++) {
      const r = await d.request(F.REPROG, 1, [i]);
      if (!r) continue;
      const cid = (r[0] << 8) | r[1];
      const flags = r[4], flags2 = r[8];
      const reprogrammable = !!(flags & 0x10) && !!(flags & 0x20) && !(flags & 0x80);
      if (!reprogrammable) continue; // clic izquierdo/derecho, Easy-Switch: no se tocan
      info.buttons.push({ cid, name: CID_NAMES[cid] || `Botón 0x${cid.toString(16)}`, rawXY: !!(flags2 & 0x01), group: r[6], gmask: r[7] });
    }
    return info;
  }

  async _readBattery(info) {
    const b = await this.dev.request(F.BATTERY, 0);
    if (b) { info.battery = b[0]; info.charging = b[2] >= 1 && b[2] <= 3; }
  }

  async _refreshBattery() {
    if (!this.info) return;
    const before = this.info.battery;
    await this._readBattery(this.info).catch(() => {});
    if (this.info && this.info.battery !== before) this.emit('changed', this.status());
  }

  // ---------------------------------------------------------------- escritura
  /** Aplica los ajustes guardados al mouse (DPI, rueda, botones) */
  async apply() {
    if (!this.info) return;
    const s = this.getSettings(this.info.modelKey) || {};
    const d = this.dev;

    if (s.dpi && (this.info.dpiRange || this.info.dpiValues) && s.dpi !== this.info.dpi) {
      const r = await d.request(F.DPI, 3, [0, s.dpi >> 8, s.dpi & 0xff]);
      if (r) this.info.dpi = (r[1] << 8) | r[2] || s.dpi;
    }

    if (this.info.wheel?.canInvert && typeof s.invertWheel === 'boolean' && s.invertWheel !== this.info.wheel.inverted) {
      // Solo el bit de invertir: el de alta resolución lo controla el sistema operativo
      const mode = (this.info.wheel.mode & ~0x04) | (s.invertWheel ? 0x04 : 0);
      if (await d.request(F.HIRES_WHEEL, 2, [mode])) {
        this.info.wheel.mode = mode;
        this.info.wheel.inverted = s.invertWheel;
      }
    }

    const buttons = s.buttons || {};
    for (const b of this.info.buttons || []) {
      const action = buttons[b.cid] || buttons[String(b.cid)] || { type: 'default' };
      await this._setReporting(b, action);
    }
    this.emit('changed', this.status());
  }

  /**
   * ¿El mouse puede reasignar este botón a `targetCid` por sí mismo? Solo si el grupo del
   * destino está en la máscara del botón (p. ej. el botón medio no puede ser "Atrás").
   */
  _hardwareRemapAllowed(button, targetCid) {
    if (targetCid === button.cid) return true;
    const target = (this.info?.buttons || []).find((b) => b.cid === targetCid);
    return !!target && target.group > 0 && !!(button.gmask & (1 << (target.group - 1)));
  }

  /** Acción efectiva: una reasignación que el mouse no permite la simula la app */
  _effective(button, action) {
    if (action?.type === 'remap') {
      if (action.cid === button.cid) return { type: 'default' };
      if (!this._hardwareRemapAllowed(button, action.cid)) return { type: 'button', cid: action.cid };
    }
    return action || { type: 'default' };
  }

  /** setCidReporting: desvío a la app, gestos (rawXY) o reasignación hecha por el mouse */
  async _setReporting(button, requested) {
    const action = this._effective(button, requested);
    const divert = needsDivert(action);
    const rawXY = divert && action.type === 'gestures' && button.rawXY;
    let flags = 0x02 /* dvalid */ | (divert ? 0x01 : 0);
    if (button.rawXY) flags |= 0x20 /* rvalid */ | (rawXY ? 0x10 : 0);
    const remap = action.type === 'remap' && action.cid ? action.cid : button.cid;
    const r = await this.dev.request(F.REPROG, 3, [button.cid >> 8, button.cid & 0xff, flags, remap >> 8, remap & 0xff]);
    if (!r) this.log(`[Mouse] No se pudo configurar ${button.name}`);
    if (divert) this.diverted.add(button.cid); else this.diverted.delete(button.cid);
  }

  /** Devolver todos los botones a su función original (al cerrar la app) */
  async _restoreButtons() {
    if (!this.info) return;
    for (const b of this.info.buttons || []) {
      if (this.diverted.has(b.cid)) await this._setReporting(b, { type: 'default' });
    }
  }

  // ---------------------------------------------------------------- eventos
  async _onEvent({ feat, fn, data }) {
    if (!this.info) return;
    const reprogIdx = this.dev.features.get(F.REPROG);
    if (feat !== reprogIdx) return;
    const s = this.getSettings(this.info.modelKey) || {};
    const actions = s.buttons || {};

    if (fn === 0) {
      // Botones desviados presionados ahora mismo (hasta 4 CIDs)
      const now = new Set();
      for (let i = 0; i + 1 < 8; i += 2) {
        const cid = (data[i] << 8) | data[i + 1];
        if (cid) now.add(cid);
      }
      for (const cid of now) {
        if (this.pressed.has(cid)) continue;
        const button = (this.info.buttons || []).find((b) => b.cid === cid);
        const action = button ? this._effective(button, actions[cid] || actions[String(cid)]) : null;
        if (!action || !needsDivert(action)) continue;
        if (action.type === 'gestures') this.gesture = { cid, action, dx: 0, dy: 0 };
        else this.runner.run(action);
      }
      for (const cid of this.pressed) {
        if (!now.has(cid) && this.gesture?.cid === cid) this._finishGesture();
      }
      this.pressed = now;
      return;
    }
    if (fn === 1 && this.gesture) {
      // Movimiento crudo mientras se mantiene el botón de gestos
      this.gesture.dx += data.readInt16BE(0);
      this.gesture.dy += data.readInt16BE(2);
    }
  }

  _finishGesture() {
    const g = this.gesture;
    this.gesture = null;
    const { dx, dy, action } = g;
    let dir = 'click';
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= GESTURE_THRESHOLD) {
      dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
    }
    const sub = action[dir];
    if (sub && sub.type !== 'none') this.runner.run(sub);
  }
}

module.exports = { MouseService, CID_NAMES };
