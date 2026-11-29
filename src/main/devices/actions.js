/**
 * Acciones que puede ejecutar un botón del mouse (botones "desviados" por HID++).
 *
 * Una acción es un objeto serializable:
 *   { type: 'default' }                         comportamiento original del botón
 *   { type: 'remap', cid }                      se comporta como otro botón del mouse (lo hace el mouse)
 *   { type: 'keys', keys: [evdev...] }          atajo de teclado (se presionan en orden y se sueltan al revés)
 *   { type: 'preset', id }                      acción predefinida (multimedia, escritorio, etc.)
 *   { type: 'run', command }                    ejecutar un programa o comando
 *   { type: 'gestures', click, up, down, left, right }   mantener el botón y mover el mouse
 *   { type: 'button', cid }                     simula un botón del mouse (clic medio, atrás, desplazar…)
 *   { type: 'none' }                            desactivado
 *
 * Las teclas usan códigos evdev (los mismos en Linux y Windows: win-inject traduce).
 */
const { spawn } = require('child_process');

const isWin = process.platform === 'win32';

// Códigos evdev
const K = {
  CTRL: 29, SHIFT: 42, ALT: 56, SUPER: 125, TAB: 15, ESC: 1, ENTER: 28, SPACE: 57,
  LEFT: 105, RIGHT: 106, UP: 103, DOWN: 108, PGUP: 104, PGDN: 109, HOME: 102, END: 107,
  C: 46, V: 47, X: 45, Z: 44, Y: 21, A: 30, D: 32, W: 17, T: 20, R: 19, L: 38, F: 33, S: 31,
  F4: 62, F5: 63, PRINT: 99, DELETE: 111, BACKSPACE: 14,
  MUTE: 113, VOLDOWN: 114, VOLUP: 115, NEXT: 163, PLAY: 164, PREV: 165, STOP: 166,
};

/** Acciones predefinidas: combinaciones por sistema */
const PRESETS = {
  'media.play':   { label: 'Reproducir / Pausa', group: 'Multimedia', keys: [K.PLAY] },
  'media.next':   { label: 'Pista siguiente', group: 'Multimedia', keys: [K.NEXT] },
  'media.prev':   { label: 'Pista anterior', group: 'Multimedia', keys: [K.PREV] },
  'media.volup':  { label: 'Subir volumen', group: 'Multimedia', keys: [K.VOLUP] },
  'media.voldown':{ label: 'Bajar volumen', group: 'Multimedia', keys: [K.VOLDOWN] },
  'media.mute':   { label: 'Silenciar', group: 'Multimedia', keys: [K.MUTE] },

  'edit.copy':    { label: 'Copiar', group: 'Edición', keys: [K.CTRL, K.C] },
  'edit.paste':   { label: 'Pegar', group: 'Edición', keys: [K.CTRL, K.V] },
  'edit.cut':     { label: 'Cortar', group: 'Edición', keys: [K.CTRL, K.X] },
  'edit.undo':    { label: 'Deshacer', group: 'Edición', keys: [K.CTRL, K.Z] },
  'edit.redo':    { label: 'Rehacer', group: 'Edición', keys: isWin ? [K.CTRL, K.Y] : [K.CTRL, K.SHIFT, K.Z] },
  'edit.selectall': { label: 'Seleccionar todo', group: 'Edición', keys: [K.CTRL, K.A] },

  'nav.back':     { label: 'Atrás (navegador)', group: 'Navegación', keys: [K.ALT, K.LEFT] },
  'nav.forward':  { label: 'Adelante (navegador)', group: 'Navegación', keys: [K.ALT, K.RIGHT] },
  'nav.newtab':   { label: 'Nueva pestaña', group: 'Navegación', keys: [K.CTRL, K.T] },
  'nav.closetab': { label: 'Cerrar pestaña', group: 'Navegación', keys: [K.CTRL, K.W] },
  'nav.reopentab':{ label: 'Reabrir pestaña cerrada', group: 'Navegación', keys: [K.CTRL, K.SHIFT, K.T] },
  'nav.nexttab':  { label: 'Pestaña siguiente', group: 'Navegación', keys: [K.CTRL, K.TAB] },
  'nav.prevtab':  { label: 'Pestaña anterior', group: 'Navegación', keys: [K.CTRL, K.SHIFT, K.TAB] },
  'nav.reload':   { label: 'Recargar', group: 'Navegación', keys: [K.F5] },
  'nav.zoomin':   { label: 'Acercar (zoom +)', group: 'Navegación', keys: [K.CTRL, 13 /* = / + */] },
  'nav.zoomout':  { label: 'Alejar (zoom −)', group: 'Navegación', keys: [K.CTRL, 12 /* - */] },

  'desk.showdesktop': { label: 'Mostrar escritorio', group: 'Escritorio', keys: isWin ? [K.SUPER, K.D] : [K.CTRL, K.SUPER, K.D] },
  'desk.taskview':    { label: 'Vista de tareas / actividades', group: 'Escritorio', keys: isWin ? [K.SUPER, K.TAB] : [K.SUPER] },
  'desk.switchapp':   { label: 'Cambiar de aplicación', group: 'Escritorio', keys: isWin ? [K.ALT, K.TAB] : [K.SUPER, K.TAB] },
  'desk.wsleft':      { label: 'Escritorio virtual anterior', group: 'Escritorio', keys: isWin ? [K.CTRL, K.SUPER, K.LEFT] : [K.CTRL, K.ALT, K.LEFT] },
  'desk.wsright':     { label: 'Escritorio virtual siguiente', group: 'Escritorio', keys: isWin ? [K.CTRL, K.SUPER, K.RIGHT] : [K.CTRL, K.ALT, K.RIGHT] },
  'desk.screenshot':  { label: 'Captura de pantalla', group: 'Escritorio', keys: isWin ? [K.SUPER, K.SHIFT, K.S] : [K.PRINT] },
  'desk.lock':        { label: 'Bloquear equipo', group: 'Escritorio', keys: [K.SUPER, K.L] },
  'desk.closewin':    { label: 'Cerrar ventana', group: 'Escritorio', keys: [K.ALT, K.F4] },
  'desk.maximize':    { label: 'Maximizar ventana', group: 'Escritorio', keys: [K.SUPER, K.UP] },
  'desk.minimize':    { label: 'Minimizar ventana', group: 'Escritorio', keys: isWin ? [K.SUPER, K.DOWN] : [K.SUPER, 35 /* H */] },
};

/** Botones del mouse a los que se puede "remapear" con el propio mouse */
const MOUSE_BUTTONS = {
  0x52: 'Clic medio',
  0x53: 'Atrás',
  0x56: 'Adelante',
  0x5b: 'Desplazar a la izquierda',
  0x5d: 'Desplazar a la derecha',
};

/** Catálogo para la interfaz */
function catalog() {
  return {
    presets: Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label, group: p.group })),
    mouseButtons: Object.entries(MOUSE_BUTTONS).map(([cid, label]) => ({ cid: Number(cid), label })),
  };
}

/** ¿Hace falta que el mouse avise a la app de este botón (desvío) o lo resuelve el mouse? */
function needsDivert(action) {
  return !!action && !['default', 'remap'].includes(action.type);
}

function describe(action) {
  if (!action || action.type === 'default') return 'Predeterminado';
  switch (action.type) {
    case 'remap': return MOUSE_BUTTONS[action.cid] || 'Otro botón';
    case 'preset': return PRESETS[action.id]?.label || 'Acción';
    case 'keys': return `Atajo: ${(action.label || action.keys.join('+'))}`;
    case 'run': return `Abrir: ${action.command}`;
    case 'gestures': return 'Gestos';
    case 'button': return MOUSE_BUTTONS[action.cid] || 'Botón';
    case 'none': return 'Desactivado';
    default: return '?';
  }
}

class ActionRunner {
  /** @param {object} o.inject  inyector de teclado del sistema (LinuxInject / WinInject) con key(code, down) */
  constructor({ getInject, log = console.log }) {
    this.getInject = getInject;
    this.log = log;
  }

  /** Ejecuta una acción "de un toque" (presionar y soltar) */
  run(action) {
    if (!action) return;
    try {
      switch (action.type) {
        case 'preset': return this._tap(PRESETS[action.id]?.keys);
        case 'keys': return this._tap(action.keys);
        case 'run': return this._spawn(action.command);
        case 'button': return this._button(action.cid);
        default:
      }
    } catch (e) {
      this.log(`[Acción] ${describe(action)}: ${e.message}`);
    }
  }

  _tap(keys) {
    const inj = this.getInject();
    if (!inj || !keys?.length) return;
    for (const k of keys) inj.key(k, true);
    for (const k of [...keys].reverse()) inj.key(k, false);
  }

  /** Simula un botón del mouse con el mouse virtual del sistema */
  _button(cid) {
    const inj = this.getInject();
    if (!inj) return;
    const BTN = { 0x52: 3, 0x53: 4, 0x56: 5 }; // protocolo: 3 medio, 4 atrás, 5 adelante
    if (BTN[cid]) { inj.button(BTN[cid], true); inj.button(BTN[cid], false); return; }
    if (cid === 0x5b) inj.wheel(0, -120);
    if (cid === 0x5d) inj.wheel(0, 120);
  }

  _spawn(command) {
    if (!command) return;
    const child = isWin
      ? spawn('cmd.exe', ['/c', 'start', '""', command], { detached: true, stdio: 'ignore', windowsHide: true })
      : spawn('/bin/sh', ['-c', command], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => this.log(`[Acción] No se pudo abrir "${command}": ${e.message}`));
    child.unref();
  }
}

module.exports = { ActionRunner, PRESETS, MOUSE_BUTTONS, catalog, needsDivert, describe, K };
