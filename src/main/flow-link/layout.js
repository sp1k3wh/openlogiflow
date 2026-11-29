/**
 * Disposición de pantallas de OpenLogiFlow (compartida por todos los equipos).
 *
 *   layout = { at, nodes: { [id]: { name, os, x, y } } }
 *
 * - x, y: casilla en una cuadrícula (enteros). null = equipo aún sin colocar.
 * - Varios equipos pueden ocupar la MISMA casilla: es la misma computadora con dos
 *   sistemas (p. ej. Ubuntu y Windows). El vecino es el que esté encendido.
 * - `at`: marca de tiempo; al sincronizar gana la disposición más reciente.
 */
const SIDES = ['left', 'right', 'top', 'bottom'];
const DELTA = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] };
const OPPOSITE = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };

function clone(l) { return JSON.parse(JSON.stringify(l || { at: 0, nodes: {} })); }

/** Garantiza que este equipo esté en la disposición (en 0,0 si no estaba colocado) */
function ensureSelf(layout, self) {
  const l = clone(layout);
  l.nodes ||= {};
  const me = l.nodes[self.id] || {};
  l.nodes[self.id] = { ...me, name: self.name, os: self.os };
  if (!placed(l.nodes[self.id])) Object.assign(l.nodes[self.id], freeCell(l, 0, 0));
  return l;
}

function placed(n) { return !!n && Number.isInteger(n.x) && Number.isInteger(n.y); }

function freeCell(l, x, y) {
  const taken = (cx, cy) => Object.values(l.nodes).some((n) => n.x === cx && n.y === cy);
  if (!taken(x, y)) return { x, y };
  for (let r = 1; r < 10; r++) {
    for (const [dx, dy] of [[r, 0], [-r, 0], [0, r], [0, -r]]) if (!taken(x + dx, y + dy)) return { x: x + dx, y: y + dy };
  }
  return { x: x + 10, y };
}

/** Registra un equipo visto en la red (sin colocarlo si es nuevo) */
function addNode(layout, peer) {
  const l = clone(layout);
  const cur = l.nodes[peer.id];
  if (cur && cur.name === peer.name && cur.os === peer.os) return null; // sin cambios
  l.nodes[peer.id] = { x: null, y: null, ...(cur || {}), name: peer.name, os: peer.os || cur?.os };
  return l;
}

/** Coloca un equipo en una casilla (x,y) o lo quita de la cuadrícula (null) */
function place(layout, id, x, y) {
  const l = clone(layout);
  if (!l.nodes[id]) return null;
  l.nodes[id].x = Number.isInteger(x) ? x : null;
  l.nodes[id].y = Number.isInteger(y) ? y : null;
  l.at = Date.now();
  return l;
}

/** Quita un equipo de la disposición (solo si no está conectado) */
function remove(layout, id) {
  const l = clone(layout);
  delete l.nodes[id];
  l.at = Date.now();
  return l;
}

/** Equipos en la casilla vecina por ese lado */
function neighbors(layout, selfId, side) {
  const me = layout.nodes?.[selfId];
  if (!placed(me)) return [];
  const [dx, dy] = DELTA[side];
  return Object.entries(layout.nodes)
    .filter(([id, n]) => id !== selfId && placed(n) && n.x === me.x + dx && n.y === me.y + dy)
    .map(([id]) => id);
}

/**
 * El vecino encendido por ese lado (o null).
 * @param {function} alive  (id) => número (última señal, ms) o 0 si está apagado
 */
function activeNeighbor(layout, selfId, side, alive) {
  let best = null, bestSeen = 0;
  for (const id of neighbors(layout, selfId, side)) {
    const seen = alive(id);
    if (seen > bestSeen) { best = id; bestSeen = seen; }
  }
  return best;
}

/** Lados de este equipo que llevan a un equipo encendido */
function activeSides(layout, selfId, alive) {
  return SIDES.filter((s) => activeNeighbor(layout, selfId, s, alive));
}

/** ¿Por qué lado de `fromId` queda `toId`? (null si no son vecinos) */
function sideOf(layout, fromId, toId) {
  const a = layout.nodes?.[fromId], b = layout.nodes?.[toId];
  if (!placed(a) || !placed(b)) return null;
  return SIDES.find((s) => a.x + DELTA[s][0] === b.x && a.y + DELTA[s][1] === b.y) || null;
}

/**
 * Migración desde la versión de dos equipos: el otro equipo estaba a `peerSide`.
 * Solo aplica si este equipo todavía no tiene a nadie colocado a su alrededor.
 */
function migrateLegacy(layout, selfId, peer, peerSide, at) {
  if (!SIDES.includes(peerSide)) return null;
  const l = clone(layout);
  const othersPlaced = Object.entries(l.nodes).some(([id, n]) => id !== selfId && placed(n));
  if (othersPlaced) return null;
  const me = l.nodes[selfId];
  const [dx, dy] = DELTA[peerSide];
  l.nodes[peer.id] = { ...(l.nodes[peer.id] || {}), name: peer.name, os: peer.os, x: me.x + dx, y: me.y + dy };
  l.at = Math.max(l.at || 0, at || 1);
  return l;
}

module.exports = {
  SIDES, DELTA, OPPOSITE, ensureSelf, addNode, place, remove, placed,
  neighbors, activeNeighbor, activeSides, sideOf, migrateLegacy,
};
