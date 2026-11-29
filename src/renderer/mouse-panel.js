/**
 * Panel del mouse Logitech: información, batería, DPI, rueda y botones (con gestos).
 * Los cambios se guardan en la app, se aplican al mouse y se sincronizan con el otro equipo.
 */
(function () {
  'use strict';

  const panel = document.getElementById('mouse-panel');
  if (!panel || !window.logiAPI?.getMouse) return;

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let state = null;
  let recording = null; // {cid, path} mientras se graba un atajo

  // KeyboardEvent.code → código evdev (lo que entienden los inyectores de Linux y Windows)
  const EVDEV = {
    Escape: 1, Digit1: 2, Digit2: 3, Digit3: 4, Digit4: 5, Digit5: 6, Digit6: 7, Digit7: 8, Digit8: 9, Digit9: 10, Digit0: 11,
    Minus: 12, Equal: 13, Backspace: 14, Tab: 15, KeyQ: 16, KeyW: 17, KeyE: 18, KeyR: 19, KeyT: 20, KeyY: 21, KeyU: 22,
    KeyI: 23, KeyO: 24, KeyP: 25, BracketLeft: 26, BracketRight: 27, Enter: 28, ControlLeft: 29, KeyA: 30, KeyS: 31,
    KeyD: 32, KeyF: 33, KeyG: 34, KeyH: 35, KeyJ: 36, KeyK: 37, KeyL: 38, Semicolon: 39, Quote: 40, Backquote: 41,
    ShiftLeft: 42, Backslash: 43, KeyZ: 44, KeyX: 45, KeyC: 46, KeyV: 47, KeyB: 48, KeyN: 49, KeyM: 50, Comma: 51,
    Period: 52, Slash: 53, ShiftRight: 54, AltLeft: 56, Space: 57, CapsLock: 58, F1: 59, F2: 60, F3: 61, F4: 62, F5: 63,
    F6: 64, F7: 65, F8: 66, F9: 67, F10: 68, F11: 87, F12: 88, IntlBackslash: 86, ControlRight: 97, AltRight: 100,
    Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109,
    Insert: 110, Delete: 111, MetaLeft: 125, MetaRight: 126, PrintScreen: 99,
  };
  const MODIFIERS = new Set([29, 97, 42, 54, 56, 100, 125, 126]);
  const KEYNAME = { 29: 'Ctrl', 97: 'Ctrl', 42: 'Mayús', 54: 'Mayús', 56: 'Alt', 100: 'AltGr', 125: 'Super', 126: 'Super' };
  const keyLabel = (code, ev) => KEYNAME[code] || (ev && ev.key && ev.key.length === 1 ? ev.key.toUpperCase() : (ev?.code || `#${code}`).replace(/^Key|^Digit|^Arrow/, ''));

  // ------------------------------------------------------------------ opciones
  function actionOptions(cid, { forGesture = false } = {}) {
    const c = state.catalog;
    const groups = {};
    for (const p of c.presets) (groups[p.group] ||= []).push(`<option value="preset:${p.id}">${esc(p.label)}</option>`);
    const mouse = c.mouseButtons
      .map((b) => `<option value="${forGesture ? 'button' : 'remap'}:${b.cid}">${esc(b.label)}</option>`).join('');
    return [
      forGesture ? '<option value="none">Ninguna</option>' : '<option value="default">Predeterminado</option>',
      forGesture ? `<option value="button:${cid}">Función original del botón</option>` : '',
      `<optgroup label="Botones del mouse">${mouse}</optgroup>`,
      ...Object.entries(groups).map(([g, opts]) => `<optgroup label="${esc(g)}">${opts.join('')}</optgroup>`),
      '<optgroup label="Personalizado">',
      '<option value="keys">Atajo de teclado…</option>',
      '<option value="run">Abrir programa o comando…</option>',
      forGesture ? '' : '<option value="gestures">Gestos (mantener y mover)…</option>',
      forGesture ? '' : '<option value="none">Desactivado</option>',
      '</optgroup>',
    ].join('');
  }

  function actionValue(a, cid) {
    if (!a) return null;
    switch (a.type) {
      case 'default': return cid != null ? `remap:${cid}` : 'default';
      case 'preset': return `preset:${a.id}`;
      case 'remap': return `remap:${a.cid}`;
      case 'button': return `button:${a.cid}`;
      default: return a.type;
    }
  }

  function parseValue(v, prev) {
    const [type, arg] = v.split(':');
    if (type === 'preset') return { type, id: arg };
    if (type === 'remap' || type === 'button') return { type, cid: Number(arg) };
    // (elegir la propia función de un botón = predeterminado: lo resuelve el servicio)
    if (type === 'keys') return prev?.type === 'keys' ? prev : { type: 'keys', keys: [], label: '' };
    if (type === 'run') return prev?.type === 'run' ? prev : { type: 'run', command: '' };
    if (type === 'gestures') return prev?.type === 'gestures' ? prev : null; // se arma con los valores por defecto
    return { type };
  }

  function defaultGestures(cid) {
    return {
      type: 'gestures',
      click: { type: 'button', cid },
      up: { type: 'preset', id: 'desk.taskview' },
      down: { type: 'preset', id: 'desk.showdesktop' },
      left: { type: 'preset', id: 'desk.wsleft' },
      right: { type: 'preset', id: 'desk.wsright' },
    };
  }

  // ------------------------------------------------------------------ render
  function extraFor(action, path) {
    if (action?.type === 'keys') {
      const txt = action.keys?.length ? action.label : 'Haz clic y presiona la combinación';
      return `<div class="btn-extra"><input type="text" readonly class="key-capture" data-path="${path}" value="${esc(txt)}"></div>`;
    }
    if (action?.type === 'run') {
      return `<div class="btn-extra"><input type="text" class="run-cmd" data-path="${path}" placeholder="${navigator.platform.startsWith('Win') ? 'notepad.exe  o  https://…' : 'gnome-calculator  o  xdg-open https://…'}" value="${esc(action.command)}"></div>`;
    }
    return '';
  }

  function render() {
    const { status: st, settings: s } = state;
    if (!st.known) { panel.classList.add('hidden'); return; }
    panel.classList.remove('hidden');

    const where = st.here
      ? `Conectado a este equipo${st.firmware ? ` · firmware ${esc(st.firmware)}` : ''}`
      : `Ahora está en ${esc(state.peerName || 'el otro equipo')} — los cambios se aplican allá y aquí cuando vuelva`;
    const battery = st.here && st.battery != null
      ? `<div class="mouse-battery"><b>${st.battery}%</b>${st.charging ? 'cargando' : 'batería'}</div>` : '';

    const notes = [];
    if (state.optionsPlusRunning) notes.push('<div class="mouse-note warn"><b>Logi Options+ está abierto.</b> Puede quitarle los botones a OpenLogiFlow. Ciérralo (o desinstálalo) para que tus asignaciones funcionen siempre.</div>');
    if (st.permissionDenied) notes.push('<div class="mouse-note warn"><b>Faltan permisos en Linux</b> para hablar con el mouse. Ejecuta <code>sudo sh install-permissions.sh</code> (ver el manual).</div>');

    // DPI
    let dpiHtml = '';
    const curDpi = s.dpi || st.dpi;
    if (st.dpiRange) {
      const { min, max, step } = st.dpiRange;
      const presets = [400, 800, 1000, 1600, 2400, 3200, 4000].filter((v) => v >= min && v <= max);
      dpiHtml = `
        <div class="mouse-section"><h4>Sensibilidad (DPI)</h4>
          <div class="dpi-row">
            <input type="range" id="dpi-slider" min="${min}" max="${max}" step="${step}" value="${curDpi}">
            <span class="dpi-value" id="dpi-value">${curDpi} DPI</span>
          </div>
          <div class="dpi-presets">${presets.map((v) => `<button class="chip${v === curDpi ? ' active' : ''}" data-dpi="${v}">${v}</button>`).join('')}
            ${st.dpiDefault ? `<button class="chip" data-dpi="${st.dpiDefault}">Predeterminado (${st.dpiDefault})</button>` : ''}</div>
        </div>`;
    }

    // Rueda
    let wheelHtml = '';
    if (st.wheel?.canInvert) {
      const inv = typeof s.invertWheel === 'boolean' ? s.invertWheel : !!st.wheel.inverted;
      wheelHtml = `
        <div class="mouse-section"><h4>Rueda</h4>
          <div class="setting-item" style="padding:0">
            <label for="wheel-invert">Invertir dirección de desplazamiento ("natural")</label>
            <label class="toggle"><input type="checkbox" id="wheel-invert" ${inv ? 'checked' : ''}><span class="toggle-slider"></span></label>
          </div>
          <p class="mouse-sub" style="margin:6px 0 0">Presionar la rueda cambia entre giro libre y por pasos (lo hace el mouse; no se puede reasignar).</p>
        </div>`;
    }

    // Botones
    const buttons = st.buttons || [];
    const rows = buttons.map((b) => {
      const action = s.buttons?.[b.cid] || s.buttons?.[String(b.cid)] || { type: 'default' };
      let html = `<label>${esc(b.name)}</label>
        <select data-cid="${b.cid}" class="btn-action">${actionOptions(b.cid)}</select>${extraFor(action, `${b.cid}`)}`;
      if (action.type === 'gestures') {
        const dirs = [['click', 'Clic (sin mover)'], ['up', '↑ Arriba'], ['down', '↓ Abajo'], ['left', '← Izquierda'], ['right', '→ Derecha']];
        html += `<div class="gesture-grid">${dirs.map(([d, label]) => `
          <div><span>${label}</span><select class="gesture-action" data-cid="${b.cid}" data-dir="${d}">${actionOptions(b.cid, { forGesture: true })}</select>
          ${extraFor(action[d], `${b.cid}.${d}`)}</div>`).join('')}</div>`;
      }
      return html;
    }).join('');

    panel.innerHTML = `
      <div class="mouse-head">
        <div class="mouse-icon">🖱️</div>
        <div><h3>${esc(st.name || 'Mouse Logitech')}</h3><div class="mouse-sub">${where}</div></div>
        ${battery}
      </div>
      ${notes.join('')}
      ${dpiHtml}${wheelHtml}
      ${buttons.length ? `<div class="mouse-section"><h4>Botones</h4><div class="btn-map">${rows}</div>
        <p class="mouse-sub" style="margin:10px 0 0">Las asignaciones funcionan mientras OpenLogiFlow esté abierto (en la bandeja). Al cerrarlo, los botones vuelven a su función original.</p></div>` : ''}
    `;

    // Seleccionar valores actuales
    panel.querySelectorAll('select.btn-action').forEach((sel) => {
      const a = s.buttons?.[sel.dataset.cid] || { type: 'default' };
      // "Predeterminado" se muestra como la propia función del botón si existe en la lista
      sel.value = a.type === 'default' ? 'default' : (actionValue(a) || 'default');
    });
    panel.querySelectorAll('select.gesture-action').forEach((sel) => {
      const a = s.buttons?.[sel.dataset.cid]?.[sel.dataset.dir] || { type: 'none' };
      sel.value = actionValue(a) || 'none';
    });
    bind();
  }

  // ------------------------------------------------------------------ cambios
  async function save(patch) {
    state = await logiAPI.setMouse(patch);
    render();
  }

  function getAction(path) {
    const [cid, dir] = path.split('.');
    const a = state.settings.buttons?.[cid];
    return dir ? a?.[dir] : a;
  }

  function setAction(path, action) {
    const [cid, dir] = path.split('.');
    if (!dir) return save({ buttons: { [cid]: action } });
    const g = { ...(state.settings.buttons?.[cid] || defaultGestures(Number(cid))), [dir]: action };
    return save({ buttons: { [cid]: g } });
  }

  function bind() {
    const slider = document.getElementById('dpi-slider');
    if (slider) {
      slider.addEventListener('input', () => { document.getElementById('dpi-value').textContent = `${slider.value} DPI`; });
      slider.addEventListener('change', () => save({ dpi: Number(slider.value) }));
    }
    panel.querySelectorAll('[data-dpi]').forEach((b) => b.addEventListener('click', () => save({ dpi: Number(b.dataset.dpi) })));
    document.getElementById('wheel-invert')?.addEventListener('change', (e) => save({ invertWheel: e.target.checked }));

    panel.querySelectorAll('select.btn-action').forEach((sel) => sel.addEventListener('change', () => {
      const cid = sel.dataset.cid;
      const prev = getAction(cid);
      const next = parseValue(sel.value, prev) || defaultGestures(Number(cid));
      setAction(cid, next);
    }));
    panel.querySelectorAll('select.gesture-action').forEach((sel) => sel.addEventListener('change', () => {
      const path = `${sel.dataset.cid}.${sel.dataset.dir}`;
      setAction(path, parseValue(sel.value, getAction(path)) || { type: 'none' });
    }));
    panel.querySelectorAll('.run-cmd').forEach((inp) => inp.addEventListener('change', () => {
      setAction(inp.dataset.path, { type: 'run', command: inp.value.trim() });
    }));
    panel.querySelectorAll('.key-capture').forEach((inp) => inp.addEventListener('click', () => startRecording(inp)));
  }

  // ------------------------------------------------------------------ grabar atajo
  function startRecording(inp) {
    stopRecording();
    recording = { path: inp.dataset.path, input: inp, keys: [], labels: [] };
    inp.classList.add('recording');
    inp.value = 'Presiona la combinación… (Esc para cancelar)';
  }

  function stopRecording() {
    if (!recording) return;
    recording.input.classList.remove('recording');
    recording = null;
  }

  document.addEventListener('keydown', (ev) => {
    if (!recording) return;
    ev.preventDefault();
    ev.stopPropagation();
    const code = EVDEV[ev.code];
    if (ev.code === 'Escape' && !recording.keys.length) { stopRecording(); render(); return; }
    if (!code || recording.keys.includes(code)) return;
    recording.keys.push(code);
    recording.labels.push(keyLabel(code, ev));
    recording.input.value = recording.labels.join(' + ');
    if (!MODIFIERS.has(code)) {
      // Una tecla normal cierra la combinación
      const r = recording;
      stopRecording();
      setAction(r.path, { type: 'keys', keys: r.keys, label: r.labels.join(' + ') });
    }
  }, true);

  // Un atajo de solo modificadores (p. ej. Super) se cierra al soltar la tecla
  document.addEventListener('keyup', (ev) => {
    if (!recording || !recording.keys.length) return;
    ev.preventDefault();
    if (recording.keys.every((k) => MODIFIERS.has(k))) {
      const r = recording;
      stopRecording();
      setAction(r.path, { type: 'keys', keys: r.keys, label: r.labels.join(' + ') });
    }
  }, true);

  // ------------------------------------------------------------------ arranque
  logiAPI.onMouseChanged((s) => { state = s; if (!recording) render(); });
  logiAPI.getMouse().then((s) => { state = s; render(); }).catch((e) => console.error('[Mouse]', e));
})();
