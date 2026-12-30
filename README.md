# waST

Bot de WhatsApp que convierte imágenes, GIF y videos en stickers. Los videos salen con su sonido, y también se puede armar un sticker con el audio que quieras. Quita el fondo con IA y pone textos.

## Comandos

Envía una imagen, GIF o video con uno de estos textos, o responde a uno que ya esté en el chat. Si mandas el comando solo, el bot te pide el archivo.

| Comando | Qué hace |
|---|---|
| `!s` | Lo convierte en sticker (los videos salen con sonido) |
| `!mudo` | Sticker de video sin sonido |
| `!largo` | Video completo (hasta 15 s), bajando la calidad si pesa mucho |
| `!sinfondo` | Quita el fondo con IA |
| `!texto Hola` | Sticker con un texto abajo (máx. 40 caracteres) |
| `!sinfondo Hola` | Sin fondo y con texto |
| `!audio` | Sticker con sonido paso a paso: pide la imagen/GIF/video y luego el audio, nota de voz o un sticker con sonido (usa el suyo) |
| `!mp3` | Manda solo el sonido de un link como archivo MP3 (hasta 40 s) |
| `!largo !mudo !full` | Los comandos se pueden combinar, en cualquier orden |
| `!cancelar` | Cancela el paso pendiente |
| `!ayuda` | Lista los comandos |

El bot solo responde a estos comandos. Imágenes y videos se recortan en cuadrado desde el centro; videos y audios duran máximo 6 segundos.

## Chat

Si le escriben sin comando en privado, o lo etiquetan o le responden en un grupo, contesta como un amigo grosero y sarcástico. Usa un modelo local (Qwen2.5-3B en Ollama): marca leído, muestra "escribiendo…" mientras piensa y junta los mensajes seguidos.

## Cómo funciona

- **Conexión**: [Baileys](https://github.com/WhiskeySockets/Baileys) (sin navegador). La sesión queda en `auth/`.
- **Imágenes**: `sharp` las ajusta a 512x512 con fondo transparente y baja la calidad del WebP hasta que pese menos de 100 KB.
- **Videos y GIF**: `ffmpeg` genera un WebP animado y reduce FPS y calidad hasta quedar bajo 500 KB.
- **Sonido**: el audio se pasa a Ogg/Opus y se envía junto al WebP animado en el formato de stickers con sonido de WhatsApp. Baileys aún no lo trae, así que se arma a mano (`src/sound-sticker.js`, basado en [whatsapp-figurinhas-com-som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som), MIT). Si falla, se manda sin sonido.
- **Quitar fondo**: modelo ONNX de `@imgly/background-removal-node`, en local.
- **Etiqueta**: por defecto los stickers van sin nombre de paquete ni autor. Con `PACK_NAME` y `PACK_AUTHOR` se guardan en el EXIF del WebP.

## Uso

```bash
cp .env.example .env     # pon PHONE_NUMBER para vincular con código en vez de QR
npm install
npm start
```

Con `PHONE_NUMBER` el bot imprime un código de 8 caracteres: en WhatsApp ve a *Dispositivos vinculados → Vincular dispositivo → Vincular con número de teléfono*. Sin él, muestra un QR.

### En un servidor (Docker)

```bash
docker compose up -d --build
docker compose logs -f bot   # aquí sale el código o el QR la primera vez
```

## Pruebas

```bash
npm test              # comandos, imagen, video, audio y EXIF
TEST_IA=1 npm test    # además, quitar el fondo con IA
```

## Estructura

```
index.js               conexión con WhatsApp, pasos guiados y manejo de mensajes
src/commands.js        interpretación de comandos
src/stickers.js        conversión de imágenes, videos y audio
src/sound-sticker.js   envío de stickers con sonido
src/webp.js            nombre del paquete (EXIF)
test/                  pruebas con node:test
```

## Licencia

AGPL-3.0, porque la librería de quitar fondos (`@imgly/background-removal-node`) usa esa licencia.
