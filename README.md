<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/f07979e2-1ea7-47fa-b9f5-e6ea3b650206

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`


## Performance and authentication

- AudioArc automatically tries browser cookies through yt-dlp; no manual cookie paste is required for local desktop use.
- Set `YTDLP_BROWSER` to choose the browser (`chrome`, `edge`, `firefox`, `brave`, `opera`, or `vivaldi`).
- A local Netscape `cookies.txt` can be supplied with `YTDLP_COOKIES_FILE` if browser-cookie extraction is unavailable.
- Batch conversion runs two tracks concurrently by default.
- yt-dlp uses concurrent fragments, limited retries, and direct best-audio selection to reduce download time.
- Converted MP3s receive ID3v2.3 metadata and embedded 800x800 JPEG cover art so Spotify Desktop Local Files can display artwork.

> Keep cookies private. Never commit `cookies.txt` or `.env` files to source control.


## Bundled YouTube cookies

This copy is configured with a local `bin/cookies.txt`, so you do not need to paste cookies into the UI. The server automatically uses this file for yt-dlp before trying browser cookies.

**Security:** `bin/cookies.txt` contains authenticated YouTube session cookies. Treat this ZIP as private. Do not upload it to GitHub, send it to other people, or publish it. If you share the project, remove `bin/cookies.txt` first. If these cookies are ever exposed, sign out/revoke the relevant YouTube/Google sessions and export fresh cookies.
