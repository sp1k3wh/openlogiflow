const { app, ipcMain, BrowserWindow, shell, screen, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const Store = require('electron-store');
const { DeviceManager } = require('./device-manager');
const crypto = require('crypto');
const os = require('os');

const fs = require('fs');

// Wayland no deja posicionar ventanas ni leer el cursor: el sensor de borde necesita
// XWayland. La opción debe ir en la línea de comandos (app.commandLine llega tarde),
// así que si falta, la app se relanza a sí misma con ella.
if (process.platform === 'linux'
  && (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland')
  && !process.argv.some((a) => a.startsWith('--ozone-platform'))
  && !process.env.OPENLOGIFLOW_NO_RELAUNCH) {
  app.relaunch({
    execPath: process.env.APPIMAGE || process.execPath,
    args: [...process.argv.slice(1), '--ozone-platform=x11'],
  });
  app.exit(0);
}

// Una sola instancia: el arranque automático y abrirla a mano no deben chocar (puertos UDP)
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
const START_HIDDEN = process.argv.includes('--hidden');
const APP_ID = 'io.github.openlogiflow';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID); // notificaciones de Windows
let tray = null;
let quitting = false;

// Log a archivo (en Windows no hay consola cuando arranca oculta)
{
  const logDir = path.join(app.getPath('userData'), 'logs');
  try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
  const logFile = path.join(logDir, 'main.log');
  try { if (fs.statSync(logFile).size > 2 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1'); } catch {}
  for (const level of ['log', 'error', 'warn']) {
    const orig = console[level].bind(console);
    console[level] = (...a) => {
      orig(...a);
      try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${a.map((x) => (typeof x === 'string' ? x : require('util').inspect(x))).join(' ')}\n`); } catch {}
    };
  }
}

// Migración: versiones anteriores guardaban la configuración como "OpenFlow" o "logitech-flow"
{
  const newFile = path.join(app.getPath('userData'), 'openlogiflow.json');
  const oldFile = [
    path.join(app.getPath('appData'), 'OpenFlow', 'openflow.json'),
    path.join(app.getPath('appData'), 'logitech-flow', 'logitech-flow.json'),
  ].find((f) => fs.existsSync(f));
  try {
    if (!fs.existsSync(newFile) && oldFile) {
      fs.mkdirSync(path.dirname(newFile), { recursive: true });
      fs.copyFileSync(oldFile, newFile);
      console.log('[Config] Configuración anterior migrada a', newFile);
    }
  } catch (e) { console.error('[Config] Migración:', e.message); }
}

const store = new Store({ name: 'openlogiflow', cwd: app.getPath('userData') });

// === Inicio con la sesión ===
/** Comando para arrancar esta misma app (instalada o desde el código fuente) */
function launchCommand() {
  const exe = process.env.APPIMAGE || process.execPath;
  const args = app.isPackaged ? [] : [app.getAppPath()];
  if (process.platform === 'linux') args.push('--ozone-platform=x11');
  // Sin el sandbox SUID (AppImage o build sin instalar) hay que conservar esta opción
  if (process.argv.includes('--no-sandbox')) args.push('--no-sandbox');
  return { exe, args };
}
const LINUX_AUTOSTART = path.join(os.homedir(), '.config', 'autostart', 'openlogiflow.desktop');

function getStartOnLogin() {
  if (process.platform === 'win32') {
    const { exe, args } = launchCommand();
    return app.getLoginItemSettings({ path: exe, args: [...args, '--hidden'] }).openAtLogin;
  }
  return fs.existsSync(LINUX_AUTOSTART);
}

function setStartOnLogin(on) {
  const { exe, args } = launchCommand();
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: on, path: exe, args: [...args, '--hidden'] });
    return getStartOnLogin();
  }
  if (!on) { try { fs.unlinkSync(LINUX_AUTOSTART); } catch {} return false; }
  const q = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  fs.mkdirSync(path.dirname(LINUX_AUTOSTART), { recursive: true });
  fs.writeFileSync(LINUX_AUTOSTART, [
    '[Desktop Entry]', 'Type=Application', 'Name=OpenLogiFlow',
    'Comment=Inicia OpenLogiFlow oculto en la bandeja',
    `Exec=${[exe, ...args, '--hidden'].map(q).join(' ')}`,
    `Icon=${app.isPackaged && !process.env.APPIMAGE && fs.existsSync('/usr/share/icons/hicolor') ? 'openlogiflow' : path.join(__dirname, '../renderer/assets/icon.png')}`, 'Terminal=false', 'X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-Delay=5', '',
  ].join('\n'));
  return true;
}

let mainWindow = null;
let deviceManager = null;
let flowLink = null;     // FlowController (Flow OSS entre dos equipos con esta app)
const edgeSensors = new Map(); // lado → EdgeSensor (Linux)
let flowLinkError = null;
let optionsPlusDiscovery = null; // escucha anuncios de Logi Options+ (informativo)
let mouseService = null;         // ajustes del mouse Logitech (DPI, rueda, botones)
let fallbackInject = null;       // inyector propio si Flow no está configurado
let optionsPlusRunning = false;  // Windows: Logi Options+ se pelea por los botones

function getInject() {
  if (flowLink?.inject) return flowLink.inject;
  if (!fallbackInject) {
    try {
      fallbackInject = process.platform === 'win32'
        ? new (require('./flow-link/win-inject').WinInject)()
        : new (require('./flow-link/linux-inject').LinuxInject)({ screen: desktopBounds });
    } catch (e) { console.error('[Acciones] Sin inyector de teclado:', e.message); }
  }
  return fallbackInject;
}

function deviceSettings(key) { return (store.get('devices') || {})[key] || {}; }
function saveDeviceSettings(key, settings) {
  const all = store.get('devices') || {};
  all[key] = settings;
  store.set('devices', all);
}

function mouseStatus() {
  const st = mouseService ? mouseService.status() : { here: false, known: false };
  const key = st.modelKey;
  return {
    status: st,
    settings: key ? deviceSettings(key) : {},
    catalog: require('./devices/actions').catalog(),
    optionsPlusRunning,
    peerName: flowLink?.focusPeer ? flowLink.peerName(flowLink.focusPeer) : (flowLink?.peers?.[0]?.name || null),
  };
}
function sendMouseStatus() { mainWindow?.webContents.send('DEVICE_MOUSE_CHANGED', mouseStatus()); }

/** Aplica un cambio de ajustes del mouse, lo guarda y lo manda al otro equipo */
function updateMouseSettings(patch) {
  const key = mouseService?.status().modelKey;
  if (!key) return mouseStatus();
  const cur = deviceSettings(key);
  const next = { ...cur, ...patch, buttons: { ...(cur.buttons || {}), ...(patch.buttons || {}) }, at: Date.now() };
  saveDeviceSettings(key, next);
  mouseService.apply().catch((e) => console.error('[Mouse] aplicar:', e.message));
  flowLink?.sendDeviceSettings({ key, settings: next });
  return mouseStatus();
}

function startMouseService() {
  const { MouseService } = require('./devices/mouse-service');
  const { ActionRunner } = require('./devices/actions');
  mouseService = new MouseService({
    getSettings: deviceSettings,
    runner: new ActionRunner({ getInject }),
  });
  mouseService.lastInfo = store.get('mouseInfo') || null;
  mouseService.on('changed', (st) => {
    if (st.here && mouseService.info) store.set('mouseInfo', mouseService.info);
    sendMouseStatus();
  });
  mouseService.start();

  if (process.platform === 'win32') {
    const checkOptionsPlus = () => require('child_process').execFile('tasklist',
      ['/FI', 'IMAGENAME eq logioptionsplus_agent.exe', '/NH'], { windowsHide: true },
      (err, out) => {
        const running = !err && /logioptionsplus_agent/i.test(out || '');
        if (running !== optionsPlusRunning) { optionsPlusRunning = running; sendMouseStatus(); }
      });
    checkOptionsPlus();
    setInterval(checkOptionsPlus, 60000);
  }
}

const FLOW_OPTION_KEYS = ['enabled', 'clipboard', 'files', 'keyboard'];
function getFlowOptions() {
  const o = { enabled: true, clipboard: true, files: true, keyboard: true, ...store.get('flowLink.options', {}) };
  o.downloadDir = path.join(app.getPath('downloads'), 'OpenLogiFlow');
  return o;
}
function setFlowOptions(o = {}) {
  const cur = { enabled: true, clipboard: true, files: true, keyboard: true, ...store.get('flowLink.options', {}) };
  for (const k of FLOW_OPTION_KEYS) if (typeof o[k] === 'boolean') cur[k] = o[k];
  if (Array.isArray(o.sharedKeyboards)) cur.sharedKeyboards = o.sharedKeyboards.filter((n) => typeof n === 'string').slice(0, 10);
  store.set('flowLink.options', cur);
  store.set('flow', cur.enabled);
  flowLink?.setOptions(cur);
  sendFlowLinkStatus();
  return flowLinkStatus();
}
/** El sensor de borde solo existe con el otro equipo presente y Flow activado */
/** Linux: un sensor de 1 px por cada lado que lleva a un equipo encendido */
function syncEdgeSensors(sides = flowLink?.sides || []) {
  if (process.platform !== 'linux') return;
  const { EdgeSensor } = require('./flow-link/edge-sensor');
  for (const [side, sensor] of edgeSensors) {
    if (!sides.includes(side)) { try { sensor.stop(); } catch {} edgeSensors.delete(side); }
  }
  for (const side of sides) {
    if (edgeSensors.has(side)) continue;
    const sensor = new EdgeSensor({ side, onHit: (pos) => flowLink?.edgeHit(side, pos, 'borde') });
    sensor.start();
    edgeSensors.set(side, sensor);
  }
}

// === IPC Channels (replicando los de Logi Options+) ===

function setupIPC() {
  // --- Store/Settings ---
  ipcMain.handle('GET_SETTINGS', () => store.store);
  ipcMain.handle('SET_SETTINGS', (_, settings) => {
    Object.entries(settings).forEach(([key, value]) => store.set(key, value));
  });

  // --- Window Management ---
  ipcMain.handle('GET_SIZE', () => {
    if (!mainWindow) return { appx: 0, appy: 0, wdth: 0, hght: 0 };
    const [x, y] = mainWindow.getBounds();
    const [w, h] = mainWindow.getSize();
    return { appx: x, appy: y, wdth: w, hght: h };
  });

  ipcMain.handle('GET_SIZE_CC', () => ({ appx: 0, appy: 0, wdth: 800, hght: 600 }));

  ipcMain.on('MINIMIZE', () => mainWindow?.minimize());
  ipcMain.on('CLOSE_WINDOW', () => mainWindow?.close());
  ipcMain.on('FOCUS', () => mainWindow?.focus());
  ipcMain.on('CLOSE_VIEW', () => {
    // Close any secondary view (CC, marketplace)
  });

  // --- Theme ---
  ipcMain.on('SET_THEME', (_, theme) => {
    mainWindow?.webContents.send('THEME_CHANGED', theme);
  });

  // --- Device Discovery ---
  ipcMain.handle('GET_DEVICE_RECOMMENDATIONS', async () => {
    const devices = deviceManager?.getConnectedDevices() || [];
    return devices.map(d => ({
      name: d.productName,
      type: d.deviceType,
      vendorId: d.vendorId.toString(16),
      productId: d.productId.toString(16),
      connected: true,
    }));
  });

  // Lista de dispositivos para la UI
  ipcMain.handle('REFRESH_DEVICES', async () => {
    if (!deviceManager) return [];
    return deviceManager.scanDevices();
  });
  ipcMain.handle('SEND_DEVICE_REPORT', (_, key, reportId, data) =>
    deviceManager?.sendReport(key, reportId, data));
  ipcMain.handle('GET_DEVICE_REPORT', (_, key, reportId) =>
    deviceManager?.getReport(key, reportId));

  ipcMain.handle('GET_MEDIA_DEVICE_HASH', async (_, data) => {
    const crypto = require('crypto');
    return crypto.createHash('md5').update(JSON.stringify(data)).digest('hex');
  });

  // --- App Detection (base para Flow) ---
  ipcMain.handle('GET_ACTIVE_APP', async () => {
    // En Linux, detectar la app activa usando xdotool / Wayland protocols
    try {
      const { execSync } = require('child_process');
      // X11: get focused window
      const output = execSync('xdotool getwindowname 2>/dev/null || echo ""', { encoding: 'utf-8' }).trim();
      return { name: output, pid: null };
    } catch {
      return { name: '', pid: null };
    }
  });

  // --- Flow Services ---
  ipcMain.handle('GET_FEATURE_FLAGS', () => ({
    flow: getFlowOptions().enabled,
    analytics: store.get('analytics', true),
    sso: store.get('sso', true),
    update: store.get('update', true),
    backlight: store.get('backlight', true),
  }));

  // --- Deep Link ---
  ipcMain.handle('GET_INITIAL_DEEPLINK_URI', () => {
    const args = process.argv.filter(a => a.startsWith('--deeplink='));
    return args.length > 0 ? args[0].replace('--deeplink=', '') : null;
  });

  // --- External Actions ---
  ipcMain.on('OPEN_EXTERNAL', (_, url) => shell.openExternal(url));
  ipcMain.on('REVEAL_IN_FOLDER', (_, path) => shell.showItemInFolder(path));

  // --- File Dialogs ---
  ipcMain.handle('OPEN_DIALOG', async (_, options) => {
    const { dialog } = require('electron');
    return await dialog.showOpenDialog(mainWindow, options);
  });

  // --- Logging ---
  ipcMain.on('LOG_TO_FILE', (_, level, message) => {
    const fs = require('fs');
    const logDir = path.join(app.getPath('userData'), 'logs');
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, 'app.log');
    const entry = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    fs.appendFileSync(logFile, entry);
  });

  // --- Device Events (emitidos desde DeviceManager) ---
  ipcMain.handle('CONNECT_AGENT', async () => {
    if (!deviceManager) {
      deviceManager = new DeviceManager();
      await deviceManager.start();
    }
    return { status: 'connected' };
  });

  ipcMain.on('NOTIFY_DEVICE_CHANGED', (_, data) => {
    mainWindow?.webContents.send('DEVICE_CHANGED', data);
  });

  // --- Flow Edge Detection ---
  ipcMain.handle('GET_WINDOW_SIZE', () => {
    const primary = screen.getPrimaryDisplay();
    return primary.workArea;
  });

  // Interruptor general de Flow (pestaña Ajustes / tarjeta "Cambio de Host")
  ipcMain.on('FLOW_START_EDGE', () => setFlowOptions({ enabled: true }));
  // Equipos con Logi Options+ en la red (solo informativo: su protocolo es cerrado)
  ipcMain.handle('GET_FLOW_PEERS', () => (optionsPlusDiscovery ? optionsPlusDiscovery.getPeers() : []));

  // --- Flow OSS (esta app en los dos equipos) ---
  ipcMain.handle('FLOWLINK_STATUS', () => flowLinkStatus());
  ipcMain.handle('FLOWLINK_SET_CODE', (_, code) => {
    const clean = String(code || '').replace(/\s+/g, '');
    if (!/^\d{6,}$/.test(clean)) return { ok: false, error: 'El código debe tener al menos 6 dígitos' };
    store.set('flowLink.code', clean);
    startFlowLink();
    return { ok: true, status: flowLinkStatus() };
  });

  ipcMain.on('OPEN_MANUAL', () => openManualWindow());

  // --- Mouse Logitech: DPI, rueda, botones ---
  ipcMain.handle('DEVICE_MOUSE_STATUS', () => mouseStatus());
  ipcMain.handle('DEVICE_MOUSE_SET', (_, patch) => updateMouseSettings(patch || {}));
  ipcMain.handle('DEVICE_MOUSE_REFRESH', async () => { await mouseService?.check(); return mouseStatus(); });

  ipcMain.handle('FLOWLINK_GENERATE_CODE', () => String(crypto.randomInt(0, 1e6)).padStart(6, '0'));

  ipcMain.handle('APP_GET_SETTINGS', () => ({
    startOnLogin: getStartOnLogin(),
    closeToTray: store.get('app.closeToTray', true),
    version: app.getVersion(),
  }));
  ipcMain.handle('APP_SET_SETTINGS', (_, s = {}) => {
    if (typeof s.closeToTray === 'boolean') store.set('app.closeToTray', s.closeToTray);
    if (typeof s.startOnLogin === 'boolean') {
      try { setStartOnLogin(s.startOnLogin); } catch (e) { console.error('[Autostart]', e.message); }
    }
    return { startOnLogin: getStartOnLogin(), closeToTray: store.get('app.closeToTray', true) };
  });

  ipcMain.handle('FLOWLINK_SET_HOST', (_, host) => {
    const h = host === 'auto' || host === null ? null : Number(host);
    if (!flowLink) { store.set('flowLink.manualHost', h); if (h !== null) store.set('flowLink.myHost', h); return { ok: true, status: flowLinkStatus() }; }
    return { ok: flowLink.setMyHost(h), status: flowLinkStatus() };
  });

  // Disposición: colocar un equipo en la cuadrícula (x/y null = quitarlo) u olvidarlo
  ipcMain.handle('FLOWLINK_PLACE', (_, id, x, y) => ({ ok: !!flowLink?.placeNode(id, x, y), status: flowLinkStatus() }));
  // Teclados físicos de este equipo (Linux) para elegir cuáles siguen al cursor
  ipcMain.handle('FLOWLINK_KEYBOARDS', () => {
    if (process.platform !== 'linux') return { platform: process.platform, keyboards: [], shared: [] };
    let keyboards = [];
    try { keyboards = require('./flow-link/linux-capture').listKeyboards(); } catch {}
    const shared = getFlowOptions().sharedKeyboards || [];
    // Mostrar también los elegidos aunque ahora estén dormidos/desconectados
    for (const n of shared) if (!keyboards.some((k) => k.name === n)) keyboards.push({ name: n, absent: true, readable: true });
    return { platform: 'linux', keyboards, shared };
  });
  ipcMain.handle('FLOWLINK_FORGET', (_, id) => ({ ok: !!flowLink?.forgetNode(id), status: flowLinkStatus() }));


  ipcMain.on('FLOW_STOP_EDGE', () => setFlowOptions({ enabled: false }));
  ipcMain.handle('FLOWLINK_SET_OPTIONS', (_, o) => setFlowOptions(o));


  // --- Device Events from DeviceManager → renderer ---
  if (deviceManager) {
    deviceManager.on('devices-changed', (data) => {
      mainWindow?.webContents.send('DEVICE_CHANGED', data);
    });
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 700,
    minWidth: 600,
    minHeight: 500,
    title: 'OpenLogiFlow',
    icon: path.join(__dirname, '../renderer/assets/icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  mainWindow.once('ready-to-show', () => { if (!START_HIDDEN) mainWindow.show(); });

  // Cerrar la ventana no apaga Flow: la app sigue en la bandeja del sistema
  mainWindow.on('close', (e) => {
    if (quitting) return;
    if (!store.get('app.closeToTray', true)) { quitting = true; app.quit(); return; }
    e.preventDefault();
    mainWindow.hide();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showMainWindow() {
  if (!mainWindow) createMainWindow();
  mainWindow.show();
  mainWindow.focus();
}

function openManualWindow() {
  require('./manual').openManual(path.join(__dirname, '../renderer/assets/icon.png'));
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, '../renderer/assets/icon.png'))
    .resize({ width: process.platform === 'win32' ? 16 : 22 });
  tray = new Tray(img);
  tray.setToolTip('OpenLogiFlow');
  const update = () => {
    const st = flowLinkStatus();
    const estado = !st.hasCode ? 'Flow sin configurar'
      : st.peers?.length ? `Flow activo con ${st.peers.map((p) => p.name).join(', ')}` : 'Flow en espera (sin otros equipos)';
    tray.setToolTip(`OpenLogiFlow — ${estado}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: estado, enabled: false },
      { type: 'separator' },
      { label: 'Abrir OpenLogiFlow', click: showMainWindow },
      { label: 'Manual de uso', click: openManualWindow },
      { label: 'Salir', click: () => { quitting = true; app.quit(); } },
    ]));
  };
  update();
  tray.on('click', showMainWindow);
  setInterval(update, 3000);
}

app.on('second-instance', showMainWindow);
app.on('before-quit', () => { quitting = true; });

// Handle deep links (Linux)
app.on('open-url', (_, url) => {
  console.log('Deep link:', url);
});

app.whenReady().then(async () => {
  setupIPC();
  createMainWindow();
  try { createTray(); } catch (e) { console.error('[Tray]', e.message); }

  // Auto-start device manager
  deviceManager = new DeviceManager();
  deviceManager.on('devices-changed', (data) => {
    mainWindow?.webContents.send('DEVICE_CHANGED', data);
  });
  await deviceManager.start();

  startFlowLink();
  try { startMouseService(); } catch (e) { console.error('[Mouse]', e.message); }

  try {
    const { FlowDiscovery } = require('./flow-discovery');
    optionsPlusDiscovery = new FlowDiscovery();
    optionsPlusDiscovery.on('peers-changed', (peers) => mainWindow?.webContents.send('FLOW_PEERS_UPDATED', peers));
    optionsPlusDiscovery.on('error', () => {});
    optionsPlusDiscovery.start();
  } catch (e) { console.error('[Options+]', e.message); }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

/** Rectángulo que cubre todas las pantallas (para colocar el cursor al recibir control) */
function desktopBounds() {
  const ds = screen.getAllDisplays().map((d) => d.bounds);
  const x = Math.min(...ds.map((d) => d.x)), y = Math.min(...ds.map((d) => d.y));
  const r = Math.max(...ds.map((d) => d.x + d.width)), b = Math.max(...ds.map((d) => d.y + d.height));
  return { x, y, w: r - x, h: b - y };
}

function flowLinkStatus() {
  const base = { hasCode: !!store.get('flowLink.code'), layout: store.get('flowLink.layout') || null, peers: [] };
  if (flowLinkError) return { running: false, error: flowLinkError, ...base };
  if (!flowLink) return { running: false, ...base };
  return { running: true, hasCode: true, ...flowLink.status() };
}

function sendFlowLinkStatus() {
  mainWindow?.webContents.send('FLOWLINK_STATUS', flowLinkStatus());
}

function startFlowLink() {
  stopFlowLink();
  flowLinkError = null;
  const code = store.get('flowLink.code');
  if (!code) return sendFlowLinkStatus();

  let id = store.get('flowLink.id');
  if (!id) { id = crypto.randomUUID(); store.set('flowLink.id', id); }

  try {
    const { FlowController } = require('./flow-link/controller');
    const savedLayout = store.get('flowLink.layout');
    flowLink = new FlowController({
      code, id, name: os.hostname(),
      peerAddress: store.get('flowLink.peerAddress', null),
      layout: savedLayout,
      // Versión de dos equipos: "el otro está a la izquierda" se convierte en disposición
      legacy: savedLayout ? null : { peerSide: store.get('flowLink.peerSide'), sideAt: store.get('flowLink.sideAt', 0), peerHost: store.get('flowLink.peerHost') },
      myHost: store.get('flowLink.myHost'),
      manualHost: store.get('flowLink.manualHost', null),
      screen: desktopBounds,
      clipboard: require('./flow-link/clipboard-sync'),
      options: getFlowOptions(),
    });
    flowLink.on('status', () => sendFlowLinkStatus());
    flowLink.on('edges', (sides) => syncEdgeSensors(sides));
    flowLink.on('device-settings', ({ key, settings } = {}) => {
      if (!key || !settings) return;
      if ((settings.at || 0) <= (deviceSettings(key).at || 0)) return; // el mío es igual o más nuevo
      saveDeviceSettings(key, settings);
      console.log(`[Mouse] Ajustes de ${key} recibidos de otro equipo`);
      mouseService?.apply().catch(() => {});
      sendMouseStatus();
    });
    flowLink.on('mouse-arriving', () => {
      // El mouse está cambiando de canal hacia aquí: revisarlo apenas llegue
      setTimeout(() => mouseService?.check(), 1200);
      setTimeout(() => mouseService?.check(), 3000);
    });
    flowLink.link.on('peer-up', (peer) => {
      // Equipo recién conectado: mandarle los ajustes de dispositivos (gana el más nuevo)
      for (const [key, settings] of Object.entries(store.get('devices') || {})) {
        flowLink?.link.sendReliable(require('./flow-link/protocol').MSG.DEVICE_SETTINGS, { key, settings }, peer.id);
      }
    });
    flowLink.on('files-received', ({ count, dir, from }) => {
      const { Notification } = require('electron');
      if (!Notification.isSupported()) return;
      const n = new Notification({
        title: 'OpenLogiFlow',
        body: `${count} elemento(s) recibido(s) de ${from || 'otro equipo'}. Ya están en el portapapeles: pega con Ctrl+V.`,
        icon: path.join(__dirname, '../renderer/assets/icon.png'),
      });
      n.on('click', () => shell.openPath(dir));
      n.show();
    });
    flowLink.on('config', ({ layout, myHost, manualHost }) => {
      store.set('flowLink.layout', layout);
      store.set('flowLink.myHost', myHost);
      store.set('flowLink.manualHost', manualHost);
    });
    flowLink.start();
  } catch (err) {
    console.error('[FlowLink] No se pudo iniciar:', err);
    flowLinkError = err.message;
    flowLink = null;
  }
  sendFlowLinkStatus();
}

function stopFlowLink() {
  for (const sensor of edgeSensors.values()) { try { sensor.stop(); } catch {} }
  edgeSensors.clear();
  try { flowLink?.stop(); } catch {}
  flowLink = null;
}

let cleanedUp = false;
app.on('before-quit', (e) => {
  if (cleanedUp) return;
  e.preventDefault();
  cleanedUp = true;
  // Devolver los botones del mouse a su función original antes de salir (máx. 2 s)
  Promise.race([mouseService?.stop(), new Promise((r) => setTimeout(r, 2000))])
    .catch(() => {})
    .finally(() => {
      stopFlowLink();
      optionsPlusDiscovery?.stop();
      app.quit();
    });
});

// Flow sigue corriendo en la bandeja aunque no haya ventanas
app.on('window-all-closed', () => {});

module.exports = { app, ipcMain, BrowserWindow, shell, screen, store, deviceManager };
