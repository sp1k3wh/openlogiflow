/**
 * Editor de disposición de pantallas (varios equipos), como en Logi Options+ Flow.
 *
 * Cuadrícula libre: haz clic en un equipo y luego en la casilla donde está físicamente.
 * Dos equipos en la misma casilla = la misma computadora con dos sistemas (p. ej.
 * Ubuntu y Windows): el que esté encendido es el que recibe el mouse.
 *
 * Expone window.LayoutEditor.render(status) para que app.js lo llame con cada estado.
 */
(function () {
  'use strict';

  const root = document.getElementById('layout-editor');
  if (!root) return;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const OS_ICON = { windows: '🪟', linux: '🐧', macos: '🍎' };
  let selected = null;
  let last = null;

  const isPlaced = (n) => Number.isInteger(n?.x) && Number.isInteger(n?.y);

  function render(st) {
    last = st;
    const layout = st?.layout;
    if (!layout?.nodes) { root.innerHTML = '<p class="layout-hint">Configura el código de emparejamiento para ver los equipos.</p>'; return; }
    const meId = st.me?.id || Object.keys(layout.nodes)[0];
    const online = new Map((st.peers || []).map((p) => [p.id, p]));
    const entries = Object.entries(layout.nodes);
    const placedNodes = entries.filter(([, n]) => isPlaced(n));
    const unplaced = entries.filter(([, n]) => !isPlaced(n));
    if (selected && !layout.nodes[selected]) selected = null;

    // Límites de la cuadrícula + una fila/columna libre alrededor
    const xs = placedNodes.map(([, n]) => n.x), ys = placedNodes.map(([, n]) => n.y);
    const minX = Math.min(0, ...xs) - 1, maxX = Math.max(0, ...xs) + 1;
    const minY = Math.min(0, ...ys) - 1, maxY = Math.max(0, ...ys) + 1;

    const card = (id, n) => {
      const me = id === meId;
      const peer = online.get(id);
      const isOn = me || !!peer;
      const host = me ? st.myHost : peer?.host;
      const cursorHere = (me && st.state === 'local') || (st.focusPeer?.id === id);
      return `<button class="node-card${me ? ' me' : ''}${isOn ? ' on' : ''}${selected === id ? ' selected' : ''}" data-id="${esc(id)}" title="${esc(n.name)}">
        <span class="node-os">${OS_ICON[n.os] || '🖥️'}</span>
        <span class="node-name">${esc(n.name || 'Equipo')}</span>
        <span class="node-meta">${me ? 'este equipo' : isOn ? 'conectado' : 'apagado'}${Number.isInteger(host) ? ` · canal ${host + 1}` : ''}${cursorHere ? ' · 🖱️' : ''}</span>
      </button>`;
    };

    let grid = '';
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const here = placedNodes.filter(([, n]) => n.x === x && n.y === y);
        const target = selected ? ' target' : '';
        grid += `<div class="grid-cell${here.length ? ' filled' : ''}${target}" data-x="${x}" data-y="${y}">
          ${here.map(([id, n]) => card(id, n)).join('')}
          ${!here.length && selected ? '<span class="cell-hint">Colocar aquí</span>' : ''}
          ${here.length && selected && !here.some(([id]) => id === selected) ? '<span class="cell-hint stack">+ misma computadora</span>' : ''}
        </div>`;
      }
    }

    const sel = selected && layout.nodes[selected];
    const selOnline = selected && (selected === meId || online.has(selected));
    root.innerHTML = `
      <div class="layout-grid" style="grid-template-columns: repeat(${maxX - minX + 1}, minmax(110px, 1fr))">${grid}</div>
      ${unplaced.length ? `<div class="unplaced"><span>Sin colocar:</span>${unplaced.map(([id, n]) => card(id, n)).join('')}</div>` : ''}
      <div class="layout-actions">
        ${sel ? `<span>Seleccionado: <b>${esc(sel.name)}</b> — haz clic en una casilla para moverlo.</span>
          ${selected !== meId ? '<button class="btn" id="layout-unplace">Quitar de la cuadrícula</button>' : ''}
          ${!selOnline ? '<button class="btn" id="layout-forget">Olvidar este equipo</button>' : ''}
          <button class="btn" id="layout-cancel">Cancelar</button>`
        : '<span>Haz clic en un equipo y luego en la casilla donde está físicamente. Dos equipos en la misma casilla = la misma computadora con dos sistemas.</span>'}
      </div>`;

    root.querySelectorAll('.node-card').forEach((b) => b.addEventListener('click', (e) => {
      // Con otro equipo seleccionado, clic sobre un equipo de la cuadrícula = apilarlo ahí
      // (la misma computadora con otro sistema); la casilla recibe el clic
      if (selected && selected !== b.dataset.id && b.closest('.grid-cell')) return;
      e.stopPropagation();
      selected = selected === b.dataset.id ? null : b.dataset.id;
      render(last);
    }));
    root.querySelectorAll('.grid-cell').forEach((c) => c.addEventListener('click', async () => {
      if (!selected) return;
      const id = selected;
      selected = null;
      const r = await logiAPI.placeNode(id, Number(c.dataset.x), Number(c.dataset.y));
      if (r?.status) window.renderFlowLink?.(r.status); else render(last);
    }));
    document.getElementById('layout-unplace')?.addEventListener('click', async () => {
      const id = selected; selected = null;
      const r = await logiAPI.placeNode(id, null, null);
      if (r?.status) window.renderFlowLink?.(r.status);
    });
    document.getElementById('layout-forget')?.addEventListener('click', async () => {
      const id = selected; selected = null;
      const r = await logiAPI.forgetNode(id);
      if (r?.status) window.renderFlowLink?.(r.status);
    });
    document.getElementById('layout-cancel')?.addEventListener('click', () => { selected = null; render(last); });
  }

  window.LayoutEditor = { render };
})();
