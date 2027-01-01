# VozTV · Estudio de voz en vivo para tu TV

Convierte tu celular en el micrófono de la pantalla grande. Escanea un código QR, habla o canta, y tu voz suena en la Mac o en la TV con efectos en tiempo real: **autotune, reverb, eco, robot, ardilla, monstruo, coro, megáfono, teléfono y distorsión**.

Todo funciona en tu **red Wi-Fi local**. No hace falta internet ni crear cuentas: el audio viaja del celular a tu Mac por la red de tu casa y sale por el altavoz que elijas (la Mac, una TV por AirPlay o un cable HDMI).

---

## Cómo funciona

```
  Celular (navegador)                 Mac (servidor local)               Pantalla / TV
 ┌──────────────────────┐            ┌──────────────────────┐          ┌──────────────────────┐
 │ Escanea el QR        │  Wi-Fi     │  HTTPS :3443         │  WebSocket│  Chrome a pantalla   │
 │ Captura el micrófono │ ─────────▶ │  Retransmite audio   │ ───────▶ │  completa            │
 │ Controla los efectos │ ◀───────── │  Sincroniza estado   │          │  Aplica efectos DSP  │
 └──────────────────────┘            └──────────────────────┘          └──────────────────────┘
```

- **Celular**: captura el micrófono en bloques PCM mono a 24 kHz de 128 muestras (~5,3 ms) y los envía por WebSocket. También muestra los controles de efectos.
- **Servidor (`server.js`)**: sirve la web por HTTPS (necesario para que el navegador permita usar el micrófono), genera el QR, retransmite el audio al ordenador y sincroniza el estado de los efectos entre todos los dispositivos.
- **Pantalla**: recibe el audio y lo procesa con Web Audio (AudioWorklet para afinación y tono, convolver para reverb, delays, filtros y saturadores para el resto). Cualquier cambio hecho en el celular se ve al instante en la pantalla, y viceversa.
- **Latencia baja**: el celular envía bloques cada ~5,3 ms y, si está en la misma red que la pantalla, el audio viaja **directo entre ambos por WebRTC (DataChannel)** sin dar la vuelta por Internet. La pantalla usa un colchón adaptativo que en una red estable mantiene ~10–20 ms de audio en espera (si detecta retrasos lo amplía hasta ~70 ms y vuelve a bajarlo solo al estabilizarse); los efectos de tono y autotune añaden solo ~25–32 ms. También compensa pequeñas diferencias de reloj entre dispositivos sin cortes.
- **Modo música**: en la pantalla puedes buscar canciones de YouTube y reproducirlas como pista de karaoke mientras cantas con el micrófono (este modo necesita internet; el resto funciona solo con la red local).

---

## Calidad de audio y latencia (v2025-01)

- **Frecuencia de muestreo:** 48 kHz (bloques de 256 muestras = 5,33 ms). Banda completa hasta 24 kHz.
- **Reproductor ring-buffer (AudioWorklet `voz-player`):** remuestreo continuo Catmull-Rom muestra a muestra, **sin descartes ni saltos de `playbackRate`**. Servo lento ±0,3 % con banda muerta; fundido cruzado de 10 ms en underruns; colchón extra auto-adaptativo (+12 ms por underrun, decaimiento lento).
- **Captura `voz-capture` a 48 kHz:** paso directo bit-a-bit si el AudioContext corre nativo a 48 kHz; remuestreo sinc/Blackman de alta calidad si no (p. ej. 44,1 → 48 kHz).
- **Cadena máster sin compresor:** eliminado `DynamicsCompressorNode` (añadía ~6 ms fijos y bombeo/coloración). Limitador suave `WaveShaper` (codo 0,85) solo en picos → **Original 100 % transparente**.
- **DataChannel WebRTC fiable y ordenado (`ordered: true`):** SCTP reintenta pérdidas en LAN (~1 ms); **nunca llegan desordenados**, eliminando huecos metálicos.
- **Negociación `pcmRate`:** celulares nuevos envían 48 kHz en `claim`/`rtc-mode`; compatibilidad total con remotos antiguos (24 kHz por defecto).
- **Colchón base adaptativo (host-audio):** `MIN_LEAD` 10 ms, `MAX_TARGET` 120 ms, reserva de pico (`PEAK_GAIN`), modo suave +8 ms con música YouTube.
- **WebRTC directo (LAN):** ~1 ms relay, colchón 10–14 ms → latencia percibida ~15–20 ms, **0 underruns / 0 drops** en pruebas E2E.
- **Relé WebSocket (nube/Cloudflare):** ~350 ms RTT → colchón adaptativo 80–180 ms + extra por underruns → **sin cortes audibles**.
- **Karaoke multicanal:** cada celular con su propio reproductor/colchón/efecto; mezcla `1/√n`; leadMs ~14–26 ms por micrófono.

> **Límite físico:** La latencia «0» absoluta no existe. La salida del sistema (`AudioContext.outputLatency`) ronda **35 ms** en macOS/Chrome y el hardware de audio (DAC, altavoz/auricular) añade su propio retardo. Lo que se logra es **latencia mínima percibida**: en red local la voz y el efecto llegan casi al instante, sin cortes ni sonido robótico.

---

## Requisitos

- **macOS** (probado en macOS con Apple Silicon; también debería funcionar en Linux/Windows con OpenSSL instalado).
- **Node.js 18 o superior** y `npm`.
- **OpenSSL** (macOS ya lo incluye; se usa una sola vez para crear el certificado local).
- Un **navegador moderno** en la pantalla: Chrome, Edge, Safari o Firefox actualizados (se necesita AudioWorklet).
- Un **celular** (iPhone o Android) con un navegador actualizado. En Android funciona con Chrome, Edge, Firefox o Samsung Internet: la app captura el micrófono con `getUserMedia` + AudioWorklet (y si el navegador no soporta AudioWorklet, usa un respaldo con `ScriptProcessor` y remuestreo a 24 kHz).
  - Si abres el enlace desde el navegador integrado de WhatsApp, Instagram o Facebook, pulsa **«Abrir en Chrome»**: esos navegadores internos suelen bloquear el micrófono.
  - Debe ser una dirección **HTTPS** (la del servidor local `https://…:3443/m` o la de Cloudflare) y hay que aceptar el permiso de micrófono.
- La Mac y el celular conectados a **la misma red Wi-Fi** (evita redes de invitados o redes con "aislamiento de clientes").

---

## Instalación

```bash
cd voz-tv
npm install
```

Solo hay dos dependencias (`ws` para los WebSocket y `qrcode` para generar el QR). La primera vez necesitas internet o caché de npm; después todo funciona sin conexión.

---

## Uso rápido

### 1. Arranca el servidor en la Mac

```bash
npm start
```

o, para abrir la pantalla automáticamente en el navegador (macOS):

```bash
npm run start:open
```

Verás en la terminal las direcciones de la pantalla y del celular, por ejemplo:

```
  PANTALLA (abre esto en tu Mac / TV):
    https://localhost:3443/
    https://172.20.10.2:3443/

  CELULAR (escanea el QR que aparece en la pantalla):
    https://172.20.10.2:3443/m
```

La primera vez, macOS puede preguntar si `node` puede aceptar conexiones entrantes: elige **Permitir**.

### 2. Abre la pantalla en la Mac

Entra en **https://localhost:3443/** con Chrome (o el navegador que uses para la TV).

- El navegador avisará de que el certificado no es de confianza porque es **autofirmado y local**. Es normal:
  - **Chrome/Edge**: *Configuración avanzada* → *Continuar a localhost (no seguro)*.
  - **Safari**: *Mostrar detalles* → *Visitar este sitio web*.
- Pulsa **«Activar audio»**. Los navegadores solo permiten reproducir sonido después de un clic. Este paso también deja el audio listo para cuando se conecte el celular.
- Verás la pantalla de VozTV con el efecto activo, el **código QR** grande y el visualizador.

### 3. Conecta el celular

1. Abre la **cámara** del celular y apunta al QR de la pantalla. Toca el aviso que aparece para abrir el enlace (`https://172.20.10.2:3443/m`, la IP puede variar).
2. Acepta también el aviso de certificado en el celular (una vez por red).
3. Pulsa **«Activar micrófono»** y concede el permiso cuando el navegador lo pida.
4. ¡Listo! La pantalla mostrará **EN VIVO · iPhone** (o el nombre de tu Android) y tu voz saldrá por la Mac.

> **Importante:** el micrófono solo funciona desde la dirección `https://…:3443/m`. La dirección `http://…:3080` solo redirige a HTTPS; si abres el enlace en `http`, el micrófono no estará disponible.

---

## Efectos y controles

En el celular tienes una cuadrícula con los 15 efectos. Toca uno para aplicarlo al instante. Debajo aparecen los ajustes del efecto (intensidad y controles extra). En **«Más ajustes»** puedes cambiar el volumen de entrada (ganancia del micrófono), el volumen de salida, el volumen de la música (pista) y restablecer todo.

| Tecla | Efecto | Qué hace | Ajustes extra |
| :---: | --- | --- | --- |
| `1` | **Original** | Tu voz natural, sin efectos | — |
| `2` | **Autotune** | Corrige la afinación a la escala elegida | Tonalidad (Do–Si), escala (mayor/menor) y fuerza de afinación |
| `T` | **Trap** | Autotune duro y rápido al estilo trap: notas clavaditas con carácter metálico | Velocidad de retune (6–60 ms, «Hard ⚡») y dureza |
| `3` | **Reverb** | Espacio y cola tipo cámara/estadio | Tamaño de la sala |
| `4` | **Eco** | Repeticiones que rebotan | Tiempo entre ecos (80–650 ms) y repeticiones |
| `E` | **Estadio** | Reverb épica + eco de estadio, como en un concierto lleno | Solo intensidad |
| `5` | **Robot** | Voz metálica por modulación en anillo | Frecuencia del robot (20–90 Hz) |
| `6` | **Ardilla** | Voz aguda sin cambiar el ritmo | Tono (+3 a +12 semitonos) |
| `7` | **Monstruo** | Voz grave sin cambiar el ritmo | Tono (−12 a −3 semitonos) |
| `O` | **Octavas** | Tu voz con una sombra grave una octava abajo | Solo intensidad |
| `8` | **Coro** | Multiplica tu voz con pequeñas variaciones | Movimiento (velocidad del LFO) |
| `9` | **Megáfono** | Sonido comprimido y saturado de megáfono | — |
| `0` | **Teléfono** | Banda estrecha y saturación suave | — |
| `L` | **Lo-fi** | Cinta cálida con «wow» lento y sala pequeña | Solo intensidad |
| `D` | **Distorsión** | Saturación potente tipo rock | — |

La **intensidad** de cada efecto se ajusta con el deslizador del celular o con las flechas `←` / `→` en la pantalla. En *Original* no hay intensidad.

### Atajos de teclado en la pantalla

| Tecla | Acción |
| --- | --- |
| `1`–`9`, `0`, `D`, `T`, `O`, `E`, `L` | Elegir efecto |
| `←` / `→` | Bajar / subir la intensidad (−5 / +5) |
| `↑` / `↓` | Efecto anterior / siguiente |
| `S` | Abrir o cerrar el **modo música** (buscador de canciones de YouTube) |
| `K` | Alternar el modo **varios micros** (karaoke): mezcla las voces de varios celulares |
| `P` | Alternar el **efecto por micrófono**: cada celular elige su propio efecto |
| `V` | Abrir o cerrar el **mezclador** (volumen de voz y pista) |
| `M` | Silenciar o activar la salida **solo en esta pantalla** (el micrófono sigue activo) |
| `F` | Entrar o salir de pantalla completa |

El botón de altavoz (arriba a la derecha) hace lo mismo que `M`; el botón de dos micros hace lo mismo que `K`; el botón de deslizadores hace lo mismo que `P`; el botón de barras del mezclador hace lo mismo que `V`; el botón de esquinas hace lo mismo que `F`.

### Mezclador de voz y pista (tecla `V`)

El botón de **barras del mezclador** abre un panel con dos faders:

- **🎤 Voz**: volumen de todos los micrófonos en la pantalla (es el mismo ajuste que «Volumen en la pantalla» en el celular).
- **🎵 Pista**: volumen de la música de YouTube (también aparece en el celular, en «Más ajustes» → «Volumen de la música»).

Los faders y los controles del celular están **sincronizados en tiempo real**: sube o baja lo que necesites desde cualquier dispositivo.

### Cada micrófono elige su efecto (tecla `P`)

Con el botón de **deslizadores** en la pantalla (o la tecla `P`), cada celular puede llevar **su propio efecto al mismo tiempo**: uno canta con Trap y otro con Reverb. En la pantalla aparecen *chips* con el efecto de cada micrófono y el dock de efectos se bloquea (cada quién ajusta en su celular). Al desactivarlo, todos vuelven al efecto global. Queda genial combinado con el modo varios micros.

---

## Llevarlo a la TV

La pantalla de VozTV es una página web normal: lo único que necesitas es que la imagen y el sonido de tu Mac lleguen a la TV.

### Opción A · AirPlay (recomendada en Mac con Apple TV o TV compatible)

1. En la Mac, abre **Centro de control → Duplicar pantalla** y elige tu Apple TV o TV compatible con AirPlay.
2. Abre Chrome con `https://localhost:3443/` y pulsa `F` para pantalla completa.
3. Elige la TV como salida de sonido si macOS no lo hace automáticamente: **Ajustes → Sonido → Salida** (o el icono de sonido de la barra de menús).
4. Pulsa **«Activar audio»** en la pantalla (si ya lo habías pulsado, pulsa una tecla o toca la pantalla para reanudar si hiciera falta).

### Opción B · Cable HDMI

1. Conecta la Mac a la TV por HDMI y elige la TV como pantalla (duplicada o extendida).
2. Selecciona la TV como salida de sonido del sistema.
3. Abre Chrome con `https://localhost:3443/` en la pantalla de la TV y pulsa `F`.

> Abre Chrome **después** de elegir la salida de audio: Chrome reproduce por la salida que esté activa en el sistema. Si no se oye nada, revisa el icono de altavoz de macOS y el botón de silencio de la pantalla (`M`).

### Opción C · Televisores con navegador (control remoto)

Si tu TV tiene navegador propio (Samsung Tizen, LG webOS, Android TV / Google TV, Fire TV…), puedes abrir VozTV directamente en la TV y manejarla con el control remoto, sin Mac:

1. Publica VozTV en Cloudflare (`npm run cf:deploy`) o usa el servidor local si la TV entra a tu red.
2. En el navegador de la TV abre la URL terminada en **`/tv`**: `https://voztv.<tu-subdominio>.workers.dev/tv`. Esa ruta activa el **modo TV** aunque el navegador no se identifique como Smart TV (también puedes forzarlo con `?tv=1`; en la mayoría de TVs se detecta solo).
3. Pulsa **OK** en «Activar audio» y escanea el QR con el celular.

| Control | Acción |
| --- | --- |
| `◀` `▲` `▼` `▶` | Mover el foco entre botones, efectos y paneles |
| `OK` | Seleccionar o activar (aplicar efecto, abrir música o mezclador) |
| `◀` `▶` sobre un deslizador o selector | Bajar / subir volumen o cambiar la calidad del vídeo |
| `Atrás` / `Back` / `Esc` | Cerrar el panel abierto (música, mezclador, modo teatro) y volver |

El foco se marca con un anillo blanco y un halo de color para verlo desde el sofá. En modo TV las flechas mueven el foco y **OK** activa; los atajos de letras quedan solo para Mac/PC. En música, `▲` `▼` recorren los controles del reproductor (calidad, volumen, **Grande**, **Detener**) y `◀` `▶` ajustan el valor; **Grande** oculta los resultados y agranda el vídeo. La intensidad y los ajustes finos se cambian desde el celular.

> Algunos televisores antiguos no soportan AudioWorklet o el audio en segundo plano. Si la pantalla no activa el audio o no aparecen los efectos, usa AirPlay o HDMI desde la Mac.

### Control remoto desde el celular

La página del celular (`/m`) tiene dos pestañas: **🎤 Micrófono** y **🎮 Control remoto**. La pestaña de control funciona **sin activar el micrófono** y sirve para manejar la pantalla (la TV en `/tv`, la Mac o cualquier pantalla abierta) como si fuera un control remoto:

| Control en el celular | Acción en la pantalla |
| --- | --- |
| `▲` `▼` `◀` `▶` | Mover el foco entre botones, efectos, resultados y controles |
| `OK` | Seleccionar o activar |
| `↩ Atrás` | Cerrar el panel abierto (música, mezclador, modo grande) o volver |
| `🎵 Música` | Abrir el buscador de canciones de YouTube |
| `🎚️ Mezclador` | Abrir el mezclador de voz y pista |
| Campo de texto + **Escribir en la TV** | Rellena el campo que esté activo (o abre el buscador de música con ese texto) y pulsa `OK` para buscar |
| Campo de texto + **🔎 Buscar música** | Abre el modo música, escribe el texto y busca directamente en YouTube; deja el foco en el primer resultado |

- El estado se muestra arriba: **Pantalla conectada**, *esperando a que abras VozTV en la TV/Mac* o *reconectando*. Si abres la pantalla después, el control se enlaza solo.
- En los botones del D-pad, las flechas `◀` `▶` sobre el mezclador o un deslizador suben y bajan el valor, igual que con el control físico.
- Si la TV muestra la portada **«Activar audio»**, los navegadores exigen un toque real en la pantalla: pulsa **OK** una vez con el control físico de la TV (o toca la pantalla). Después ya puedes moverte y escribir desde el celular.
- El texto enviado se limpia (máximo 120 caracteres) y el servidor solo lo retransmite a las pantallas conectadas; cualquier celular de la sala puede usarlo, igual que los efectos.

---

## En la nube: Cloudflare Workers (opcional)

Además del servidor local, VozTV se puede publicar en **Cloudflare Workers** con un **Durable Object** (sala única que retransmite el audio y guarda el estado):

- URL fija y HTTPS válido (`https://voztv.<tu-subdominio>.workers.dev`), sin avisos de certificado en el celular y sin abrir puertos en tu router.
- La pantalla (Mac/TV) abre esa URL y reproduce el audio; en una TV con navegador abre `https://voztv.<tu-subdominio>.workers.dev/tv` para usar el control remoto. Los celulares escanean el QR que genera la nube. Ambos pueden estar en redes distintas.
- **No uses Cloudflare Pages para VozTV**: Pages solo sirve archivos estáticos y no ejecuta el servidor WebSocket (falla con `Executing user build command` o la app queda sin conectar).

```bash
npx wrangler login     # inicia sesión en tu cuenta de Cloudflare (se abre el navegador)
npm run cf:deploy      # publica el Worker y muestra tu URL https://voztv.<subdominio>.workers.dev
npm run cf:dev         # prueba local con el runtime de Cloudflare en http://localhost:8787
```

> `wrangler` necesita **Node 22 o superior** (el servidor local funciona con Node 18). En la Mac con Homebrew: `PATH="/opt/homebrew/bin:$PATH" npm run cf:deploy`.
>
> La sala es un Durable Object con WebSockets abiertos casi siempre. `wrangler.jsonc` fija `code_update_strategy: immediate` para que cada `wrangler deploy` aplique el código nuevo enseguida; sin eso, Cloudflare puede mantener el código anterior hasta 5 minutos mientras el objeto sigue activo.

**Importante sobre latencia y cuotas:**

- **Audio directo en la misma red:** si el celular y la pantalla están en la misma Wi-Fi u hotspot, la app negocia un canal WebRTC directo (el SDP de la conexión viaja por Cloudflare, el audio no) y el retardo es el mismo que con el servidor local. Si la red bloquea la conexión directa (redes de invitados con aislamiento de clientes, cortafuegos…), el audio sigue automáticamente por el WebSocket del Durable Object.
- Cuando el audio va por el WebSocket (redes distintas o sin conexión directa), viaja *celular → Cloudflare → pantalla* y hay más latencia; si ambos están en tu misma Wi-Fi, lo recomendable es usar el servidor local o comprobar que la conexión directa se estableció.
- El plan gratuito de Workers incluye 100.000 solicitudes diarias al Durable Object; el audio entrante se cuenta a razón de 20 mensajes por solicitud (≈34.000 solicitudes por hora y micrófono). Con el audio directo por WebRTC casi no se consume cuota (solo la señalización). Para sesiones cortas alcanza; para fiestas largas conviene el plan pago (desde 5 USD/mes) o el servidor local.
- El reproductor de YouTube y la búsqueda (`/api/yt-search`) se ejecutan desde la nube; si YouTube cambiaría su página, la búsqueda devolvería error y se puede seguir pegando el enlace o usando el servidor local.

---

## Varios celulares (karaoke)

Puedes conectar varios celulares a la vez. Tienen dos formas de usarse:

- **Un micrófono (modo normal):** todos ven y controlan los mismos efectos, pero solo suena el **último celular que activa el micrófono**. Si otro lo toma, el celular anterior muestra un aviso con la opción **«Usar este micrófono»**.
- **Varios micros (modo karaoke):** pulsa el botón de **dos micros** en la pantalla (o la tecla `K`). A partir de ahí, cada celular que activa su micrófono **se suma a la mezcla**: varias personas pueden cantar o hablar a la vez y la pantalla reproduce todas las voces juntas, con nivel ajustado automáticamente para que no saturen. La píldora mostrará «EN VIVO · 2 mics» (o la cantidad).
  - Tocar el orbe de un celular silencia o reactiva **solo ese celular**; los demás siguen.
  - En el celular aparece un chip «KARAOKE» y el estado «EN VIVO · EN EL MIX».
  - Si desactivas el modo, el primer celular que entró a la mezcla queda como único micrófono y los demás se detienen con calma (pueden volver a unirse tocando el orbe).

> 💡 **Consejo contra el acople (pitidos):** si la pantalla suena por altavoces, aleja los celulares o usa audífonos/auriculares. Con varios micros en la misma habitación, los micrófonos también recogen lo que suena en la pantalla.

---

## Modo música (cantar con YouTube)

En la pantalla grande pulsa el botón de **nota musical** (o la tecla `S`) para abrir el modo música:

1. Escribe el nombre de una canción o artista y pulsa **Buscar**.
2. Toca un resultado y la canción se reproduce en la propia pantalla (API oficial de reproductores de YouTube).
3. Canta con tu celular: tu voz con efectos sale por los altavoces junto con la música.
4. **⛶ Grande** amplía el video al máximo para **leer las letras**; el botón de pantalla completa del propio reproductor (esquina inferior del video) lo pone a pantalla completa de verdad.
5. **Minimizar (—)** deja la canción sonando en un reproductor pequeño; **Detener** la cierra; `Esc` vuelve atrás.
6. El **deslizador de volumen** del panel controla solo la música.
7. **Selector de calidad (144p–1080p, por defecto 360p):** con internet por hotspot del celular, menos calidad de video = menos Wi-Fi consumido = **menos cortes en el micrófono**. Si tu voz se entrecorta con la música, baja a 240p/144p.

Mientras hay música sonando, la app activa sola un **modo suave**: el colchón de audio se amplía ~8 ms para absorber la contienda entre el video y el micrófono (sigues teniendo ~18–25 ms de colchón, casi imperceptible al cantar). Al detener la música vuelve a la latencia mínima (~10–15 ms).

Notas:

- Este modo necesita **internet** en la Mac y en el dispositivo con la pantalla (la búsqueda y el reproductor van contra YouTube). El resto de la app —micrófono, efectos y varios celulares— sigue funcionando solo con la red local.
- La búsqueda no requiere cuenta ni API key: usa los resultados públicos de YouTube.
- **Si un video no permite reproducirse fuera de YouTube** (algunos canales lo bloquean: «error 153», «101»…), la app lo detecta, te lo explica y ofrece **«Abrir en YouTube»**: se abre en una pestaña nueva donde sí funciona (y puedes verlo a pantalla completa para las letras). Prueba también las versiones «Official Video»/«Official Audio» de la misma canción.
- **Publicidad**: los anuncios los decide YouTube; ninguna app externa puede quitarlos (eso va contra sus reglas). Lo que sí hace la app: `modestbranding` (sin marcas externas) y `rel=0` (sin videos sugeridos al terminar).
- El volumen del sistema afecta a música y voz por igual; «Volumen en la pantalla» (ajustes) solo afecta a tu voz.
- Para evitar eco, lo ideal es que la música suene por altavoces y los celulares vayan con auriculares (o alejados de la pantalla).

---

## Solución de problemas

### El navegador no muestra el botón de micrófono o dice que no es una conexión segura

Estás en `http://` o el certificado no se aceptó. Escanea el QR de nuevo y acepta el aviso de certificado. La URL debe empezar por `https://`.

### El celular no abre la página del QR

- Comprueba que el celular y la Mac están en la **misma Wi-Fi** y que la red no es de invitados.
- En iPhone, si el QR se abre en Instagram/WhatsApp, pulsa **«Abrir en Safari»**; los navegadores integrados suelen bloquear el micrófono.
- Si macOS pregunta si `node` puede aceptar conexiones entrantes, elige **Permitir** (Ajustes → Red → Cortafuegos).
- Si tienes una **VPN** activa, puede cambiar la IP que aparece en el QR. Desactívala en la Mac o arranca con la IP correcta (ver *Configuración avanzada*).
- La pantalla actualiza el QR cada 25 segundos; si cambias de red, espera a que aparezca la nueva dirección (si la IP cambia, reinicia el servidor para que regenere el certificado con la nueva IP).

### Aviso de certificado en el celular

Es un certificado local autofirmado, no un error de la app. Acepta una vez por red. Si la IP de la Mac cambia, el aviso puede reaparecer.

### ¿Funciona un celular Android como micrófono?

Sí. En Android, abre `https://<tu-servidor>/m` en **Chrome** (o Edge/Firefox/Samsung Internet), pulsa **Activar micrófono** y acepta el permiso. La app usa `AudioWorklet` para capturar y enviar bloques de ~5,3 ms; si el navegador no lo soporta, recurre automáticamente a `ScriptProcessor` con remuestreo a 24 kHz. Lo único que suele fallar es abrir el enlace dentro de WhatsApp/Instagram/Facebook (su navegador interno bloquea el micrófono): usa el menú **«Abrir en Chrome»**. La pestaña **Control remoto** también funciona en Android sin dar permiso de micrófono.

### El micrófono no funciona aunque todo esté conectado

- Concede el permiso de micrófono cuando lo pida el navegador.
- Si lo denegaste antes: en Chrome, toca el candado junto a la dirección → *Permisos* → *Micrófono* → *Permitir*; en iPhone, *Ajustes → Safari → Micrófono* o el menú `aA` → *Ajustes del sitio web* → *Micrófono* → *Permitir*. Recarga la página.
- Cierra otras apps que estén usando el micrófono (llamadas, grabadoras, videollamadas).
- En el celular, pulsa el orbe del micrófono: puede estar silenciado o en pausa.

### No se oye nada en la Mac / TV

- Pulsa el botón grande **«Activar audio»** de la pantalla principal. Sin ese clic, Chrome bloquea el audio.
- Comprueba la salida de sonido del sistema y el volumen de la Mac.
- Pulsa `M` o el botón de altavoz de la pantalla: el icono de silencio local puede estar activo (silencia solo la pantalla, no el micrófono).
- Revisa que la píldora de estado diga **EN VIVO**. Si dice «Micrófono en silencio», pulsa el orbe en el celular. Si dice «Esperando micrófono», activa el micrófono en el celular.
- Sube el **volumen de salida** en *Más ajustes* y la **ganancia de entrada** si hablas muy bajo.

### Una canción no se reproduce en el modo música («error 153» u otro)

- Algunos videos no permiten reproducirse fuera de YouTube (el dueño los bloquea) o son privados/limitados por edad. La app lo detecta y muestra el botón **«Abrir en YouTube»**: se abre en una pestaña nueva, donde sí funciona y puedes verlo a pantalla completa para leer las letras.
- Prueba también la versión «Official Video» o «Official Audio» de la misma canción: suelen permitir reproducción embebida.
- Si internet va mal, la búsqueda puede tardar; la app espera hasta 9 segundos y avisa si falla.

### El audio se corta o suena entrecortado

- Acerca el celular a la Mac o al router y evita redes saturadas.
- Mantén la pantalla del celular encendida y el navegador en primer plano; algunos celulares suspenden el micrófono en segundo plano. (Mientras cantas, la app pide mantener la pantalla despierta automáticamente, pero si bloqueas el celular o cambias de app el audio puede pausarse hasta que vuelvas.)
- Cierra descargas o videollamadas que consuman la Wi-Fi.
- El celular usa una cola de envío muy corta (~40 ms) para no acumular retardo; si la red se congestiona, descarta los bloques más viejos en vez de arrastrar audio atrasado. La pantalla además aplica un micro-fundido al recolocar después de un corte, para que no suenen clicazos.
- El sistema usa baja latencia: bloques de captura de ~5,3 ms y un colchón adaptativo que en una Wi-Fi estable mantiene ~10–20 ms de audio en espera. Si detecta retrasos, amplía el colchón (hasta ~70 ms) y **absorbe las ráfagas sin saltos**; cuando la red se estabiliza, vuelve solo a la latencia mínima. Si la red se corta mucho, sonarán microcortes.
- Si usas la URL de Cloudflare con el celular y la pantalla en la **misma red**, el audio va directo por WebRTC y no depende de la velocidad de Internet. Si están en redes distintas, el audio pasa por Cloudflare (más latencia); en ese caso usa el servidor local si puedes.
- Los efectos de tono, autotune, trap, ardilla, monstruo y octavas usan un procesado por fases optimizado (ventanas de ~10,7 ms) con ~25–32 ms de retardo adicional (antes ~64–192 ms); que la voz suene «inmediata» depende sobre todo del colchón (10–20 ms) y del altavoz (el sistema añade ~35–40 ms de salida).
- Si usas el **modo música** a la vez, el video de YouTube consume Wi-Fi y CPU: baja su calidad (engranaje del reproductor → 360p/480p), cierra otras pestañas y, si puedes, conecta la Mac a un router normal en vez del hotspot del celular (así el video y el micrófono no pelean por la misma radio).

### «El puerto ya está ocupado»

Otra instancia del servidor sigue abierta. Ciérrala o usa otros puertos:

```bash
PORT=3444 HTTP_PORT=3081 npm start
```

Las direcciones y el QR se actualizarán solos con el nuevo puerto.

### Falta OpenSSL al crear el certificado

En macOS viene instalado. En Linux instálalo (`sudo apt install openssl`). Si lo tienes en una ruta especial: `OPENSSL_BIN=/ruta/a/openssl npm start`. Los certificados se guardan en `certs/`; si cambias de red, el servidor los regenera automáticamente en el siguiente arranque.

### Chrome no reproduce el audio de la pantalla

Asegúrate de usar una versión reciente de Chrome, Edge, Safari o Firefox. La pantalla necesita **AudioWorklet**; si el botón «Activar audio» muestra un error, recarga la página y vuelve a pulsarlo.

---

## Configuración avanzada

Variables de entorno opcionales:

| Variable | Por defecto | Uso |
| --- | --- | --- |
| `PORT` | `3443` | Puerto HTTPS/WSS (el que usan pantalla y celular) |
| `HTTP_PORT` | `3080` | Puerto HTTP que solo redirige a HTTPS |
| `PUBLIC_URL` | detectado | Fuerza la URL pública del QR, p. ej. `PUBLIC_URL=https://192.168.1.50:3443` |
| `OPENSSL_BIN` | `openssl` | Ruta al binario de OpenSSL para generar el certificado |

Endpoints útiles:

- `GET /api/health` → estado del servidor.
- `GET /api/info` → IPs de la red, URL del celular y del host, y el QR en SVG.
- `GET /` → pantalla (host). `GET /tv` → pantalla en modo TV (control remoto). `GET /m` → control remoto del celular.

---

## Estructura del proyecto

```
voz-tv/
├── server.js                  Servidor local HTTPS + WebSocket + QR + estado
├── wrangler.jsonc             Configuración de Cloudflare Workers
├── worker/                    Versión para Cloudflare Workers (nube)
│   ├── index.js               Rutas: API, /ws, estáticos y QR
│   ├── room.js                Durable Object: sala, estado y audio
│   ├── shared.js              Estado por defecto y validación
│   └── yt.js                  Búsqueda en YouTube
├── package.json
├── certs/                     Certificado local autofirmado (se genera solo)
├── tools/
│   └── test-worklets.js       Pruebas offline de los procesadores de audio
└── public/
    ├── index.html             Pantalla principal (Mac / TV)
    ├── remote.html            Control remoto del celular
    ├── favicon.svg
    ├── css/
    │   ├── host.css
    │   └── remote.css
    ├── js/
    │   ├── effects.js         Metadatos compartidos de efectos
    │   ├── host-audio.js      Motor de audio y cadena de efectos (Web Audio)
    │   ├── host.js            Lógica de la pantalla (WebSocket, audio directo WebRTC, QR, visualizador, modo TV)
    │   └── remote.js          Lógica del celular (micrófono, audio directo WebRTC, controles, visualizador)
    └── worklets/
        ├── capture.js         Captura del micrófono → PCM 24 kHz
        └── voz-fx.js          AudioWorklets de autotune y cambio de tono
```

---

## Pruebas

Para comprobar los procesadores de audio sin abrir el navegador:

```bash
node tools/test-worklets.js
```

Ejecuta 14 pruebas offline (captura, bloques de baja latencia, cambio de tono, autotune —incluido el trap de retune rápido— y niveles) y muestra el resultado de cada una.

---

## Privacidad

- El audio del micrófono viaja **solo** entre tu celular y la pantalla. Con el servidor local nunca sale de tu red. Con la URL de Cloudflare, si ambos están en la misma red se envía directo por WebRTC (cifrado DTLS) y solo la señalización pasa por Cloudflare; si la conexión directa no es posible, el Durable Object lo retransmite mientras dura la sesión.
- El servidor no graba ni almacena audio: únicamente lo retransmite a la pantalla conectada mientras el micrófono está activo.
- No hay telemetría, ni CDN, ni fuentes externas: todo el contenido (HTML, CSS, JS y efectos) se sirve desde tu Mac.
- El certificado HTTPS es local y autofirmado; no se comparte con terceros.
