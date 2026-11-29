# OpenLogiFlow

**Usa un mouse Logitech —y tu teclado— en varias computadoras con Linux y Windows,
como lo hace Logi Options+ Flow.** Llevas el cursor al borde de la pantalla y el mouse
cambia solo de canal a la computadora de al lado; el teclado, el portapapeles y los
archivos copiados la siguen. Además configura el mouse: DPI, rueda, botones y gestos.

> OpenLogiFlow es un proyecto independiente. **No está afiliado, respaldado ni
> patrocinado por Logitech.** "Logitech", "Logi Options+" y "Flow" son marcas de
> sus respectivos dueños. OpenLogiFlow no usa ni modifica Logi Options+: tiene su propio
> protocolo y habla con el mouse con comandos HID++ estándar.

> 📖 **Manual de uso paso a paso:** [docs/MANUAL.md](docs/MANUAL.md) (también dentro de la
> app: *Configuración → Manual de uso*, o en el menú de la bandeja).

## ¿Cuántas computadoras?

**Hasta 3 computadoras físicas**, porque el mouse tiene 3 canales Easy‑Switch y cada
computadora usa uno. Una computadora con **doble arranque** (por ejemplo Ubuntu y Windows)
cuenta como una sola: sus dos sistemas comparten el mismo canal y el mismo lugar en la
disposición, y recibe el mouse el que esté encendido.

```
  canal 1                    canal 2                  canal 3
[ PC: Ubuntu o Windows ]  [ Windows ]  [ Laptop Linux ]
```

## Qué hace

| Función | Cómo |
|---|---|
| **Cambio de computadora por el borde** | Al tocar un borde, OpenLogiFlow le ordena al mouse (HID++ `CHANGE_HOST`) pasar al canal de la computadora vecina por ese lado. El cursor aparece a la misma altura. El mouse **siempre se mueve en local**: nada del mouse viaja por la red, no hay lag. |
| **Disposición** | Una cuadrícula compartida: colocas cada computadora donde está en tu escritorio (en fila, arriba, abajo). Se sincroniza sola en todas. |
| **Teclado compartido** | El teclado sigue al cursor: escribes en la computadora donde esté. En Windows se comparte el teclado del equipo; en Linux eliges qué teclado externo (el interno de una laptop nunca). |
| **Portapapeles** | Texto, HTML e imágenes viajan con el cursor: copias en una computadora, pegas en otra. |
| **Archivos** | Copias archivos o carpetas en el Explorador/Nautilus, pasas el cursor, pegas con Ctrl+V. Se guardan en `Descargas/OpenLogiFlow`. Límite: 2 GB por envío. |
| **Ajustes del mouse** | Batería, DPI, invertir la rueda y reasignar botones: otro botón, multimedia, atajos de teclado, abrir programas o **gestos** (mantener un botón y mover). Se sincronizan entre todas las computadoras y se aplican cada vez que el mouse llega a una. |
| **Easy‑Switch a mano** | Si cambias de canal con el botón del mouse, las computadoras lo notan y el teclado sigue al mouse. |
| **Computadora apagada** | Su borde deja de hacer algo; se reactiva solo cuando vuelve. |

Todo el tráfico entre computadoras va **cifrado (AES‑256‑GCM)** con una llave derivada del
código de emparejamiento, y solo se acepta lo que viene de equipos con ese código.

## Requisitos

- **Un mouse Logitech con Easy‑Switch** y la función HID++ `CHANGE_HOST` (0x1814):
  MX Anywhere 2S/3/3S, MX Master 2S/3/3S, MX Vertical, etc. Conectado por **receptor
  Unifying/Bolt o Bluetooth**, un canal por computadora.
- **Linux**: escritorio con X11 o Wayland (probado en Ubuntu con GNOME/Wayland), x86‑64.
- **Windows 10/11** x86‑64.
- Todas las computadoras en la **misma red local**. Por cable o Wi‑Fi de 5 GHz funciona mejor.

## Instalación

Descarga los instaladores de la página de [Releases](../../releases).

### Linux (.deb — Ubuntu, Debian, Mint…)

```bash
sudo apt install ./openlogiflow_1.1.0_amd64.deb
```

El paquete instala los permisos necesarios (regla udev). Si el mouse ya estaba
conectado, cámbialo de canal o reconéctalo una vez.

### Linux (AppImage — otras distribuciones)

```bash
chmod +x OpenLogiFlow-1.1.0-x86_64.AppImage
./OpenLogiFlow-1.1.0-x86_64.AppImage
```

La AppImage no puede instalar permisos sola. Una vez, descarga
[`build/linux/`](build/linux) y ejecuta:

```bash
sudo sh install-permissions.sh
```

### Windows

Ejecuta `OpenLogiFlow-Setup-1.1.0.exe` (no necesita administrador). Como el instalador no
está firmado, Windows SmartScreen puede avisar: **Más información → Ejecutar de todas
formas**. La primera vez que abras OpenLogiFlow, Windows preguntará por el firewall:
permite el acceso en **redes privadas**.

> Si tu red está marcada como **Pública**, cámbiala a Privada
> (Configuración → Red e Internet → propiedades de la red) o OpenLogiFlow no podrá
> recibir conexiones.

**Actualizar**: instala la versión nueva encima de la anterior; la configuración se conserva.
Todas las computadoras deben tener la misma versión.

## Configuración (una sola vez)

1. **Empareja los canales del mouse**: con el botón Easy‑Switch, empareja un canal con cada
   computadora (Logi Options+, Solaar o el Bluetooth del sistema). En una computadora con
   doble arranque, empareja **el mismo canal** desde cada sistema.
2. Abre OpenLogiFlow en todas → pestaña **Flow**.
3. En una pulsa **Generar código**; escribe el **mismo código** en las demás y pulsa
   **Guardar** en cada una.
4. En **Disposición de pantallas**, haz clic en una computadora y luego en la casilla donde
   está físicamente. Para un doble arranque, pon sus dos sistemas en la **misma casilla**.
   Basta con hacerlo en una: las demás se actualizan solas.
5. **Canal del mouse**: déjalo en *Automático* (OpenLogiFlow le pregunta al mouse en qué canal
   está cada computadora) o fíjalo a mano si hace falta.
6. En **Configuración**, activa **Iniciar OpenLogiFlow al iniciar sesión**.

Listo: lleva el cursor al borde. Los ajustes del mouse (DPI, botones, gestos) están en la
pestaña **Dispositivos**.

### Atajos (en un teclado compartido)

| Atajo | Acción |
|---|---|
| `Ctrl+Alt+flecha` hacia otra computadora | Pasar a ella sin tocar el borde |
| `Ctrl+Alt+Esc` | Devolver el teclado a su computadora |

## Problemas frecuentes

| Síntoma | Qué revisar |
|---|---|
| "Flow en espera: no se encuentran otros equipos" | Todas con OpenLogiFlow abierto, la misma versión y el mismo código; firewall de Windows en red privada; misma red. |
| "Otro código de emparejamiento" | El código no es igual en todas las computadoras. |
| El cursor no pasa a otra computadora | *Disposición*: ¿está colocada al lado correcto? *Canal del mouse*: cada computadora debe tener el suyo. En Linux, faltan permisos si la app lo avisa (ver instalación). |
| El mouse va al canal equivocado | Fija el canal a mano en *Canal del mouse*. |
| Un botón reasignado no responde | Las acciones que simula la app necesitan OpenLogiFlow abierto (bandeja). En Windows, cierra Logi Options+. |
| Una tecla quedó repitiéndose | Se suelta sola en menos de 1 s; si la red se corta, en 1.5 s. |
| Logs | Linux: `~/.config/OpenLogiFlow/logs/main.log` · Windows: `%APPDATA%\OpenLogiFlow\logs\main.log` |

Solaar (Linux) y Logi Options+ (Windows) pueden seguir instalados; OpenLogiFlow verifica cada
respuesta del mouse para no confundirse con las de ellos. Desactiva el *Flow* de Options+
para que no compitan.

## Desarrollo

```bash
git clone https://github.com/sp1k3wh/openlogiflow.git
cd openlogiflow
npm ci
npm start                      # ejecutar desde el código
npm run dist:linux             # → dist/*.deb y dist/*.AppImage
npm run dist:win               # → dist/OpenLogiFlow-Setup-*.exe (ejecutar en Windows)
```

Desde el código en Linux, instala los permisos con `sudo sh build/linux/install-permissions.sh`.

Al publicar un tag `v*`, GitHub Actions compila los instaladores de Linux y Windows y los
adjunta a un Release (ver `.github/workflows/release.yml`).

### Estructura

```
src/main/index.js                proceso principal (ventana, bandeja, IPC, inicio con la sesión)
src/main/flow-link/
  controller.js                  lógica de Flow (cambio de canal, teclado, portapapeles)
  layout.js                      disposición en cuadrícula compartida
  hidpp.js                       HID++ 2.0: CHANGE_HOST por receptor o Bluetooth
  link.js, protocol.js           descubrimiento + canal UDP cifrado (malla de equipos)
  transfer.js, clipboard-sync.js portapapeles y archivos (TCP cifrado)
  edge-sensor.js                 Linux: sensores de 1 px en los bordes (Wayland/X11)
  linux-capture.js, linux-inject.js   Linux: evdev y uinput
  win-capture.js + .cs, win-inject.js Windows: hooks de bajo nivel y SendInput
src/main/devices/
  hidpp-device.js                HID++ 2.0 genérico (con verificación de respuestas)
  mouse-service.js               batería, DPI, rueda, botones y gestos
  actions.js                     acciones de los botones
src/renderer/                    interfaz (incluye editor de disposición y panel del mouse)
build/linux/                     regla udev y scripts del paquete .deb
docs/MANUAL.md                   manual de uso
docs/PROTOCOL.md                 protocolo de red
```

## Licencia

[MIT](LICENSE)
