# ClipScout web

Versión web de ClipScout para iPad. Se publica en GitHub Pages y se usa desde Safari.

## Publicar en GitHub Pages

1. Crea un repositorio público o privado en GitHub (por ejemplo `clipscout-web`).
2. Sube `index.html`, `core.js`, `app.js` y `README.md` a la raíz de la rama `main`.
3. En el repositorio, ve a **Settings > Pages**.
4. En **Build and deployment**, elige **Deploy from a branch**, rama `main`, carpeta `/ (root)`.
5. Espera un minuto. La URL será `https://TU_USUARIO.github.io/clipscout-web/`.

## Usar en el iPad

1. Abre la URL en Safari.
2. En **Ajustes**, pega tu clave de Gemini y pulsa **Guardar ajustes**.
3. Genera la transcripción en tu PC con el paso 1 y pasa el `.transcript.json` al iPad (AirDrop no existe desde Linux; usa Google Drive, iCloud Drive vía web o un correo a ti mismo).
4. Elige el archivo, define formato y duración, y pulsa **Generar hoja de ruta**.
5. Descarga el `.md` (se guarda en Archivos) o cópialo.
6. Opcional: en Safari, **Compartir > Añadir a pantalla de inicio** para abrirla como app.

## Notas

- La clave se guarda solo en el navegador de este iPad. No la pongas en el código.
- Con el plan gratuito de Gemini, Google puede usar lo que envías para mejorar sus productos. Revisa las condiciones en AI Studio antes de subir material que no quieras compartir.
- Si al generar aparece un error de "CORS" o "Sin conexión", revisa primero la clave y la conexión. Si persiste, dímelo con el mensaje exacto.
