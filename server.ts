import express from 'express';
import path from 'path';
import fs from 'fs';
import * as archiverModule from 'archiver';
const archiver: any = (archiverModule as any).default || archiverModule;
import { createServer as createViteServer } from 'vite';
import {
  getVideoMetadata,
  convertToMp3,
  conversionsCache,
  ensureYtDlp,
  extractVideoId,
  formatBytes,
  sanitizeFilename,
  hasCustomCookies,
  hasBrowserCookieSource,
  getCookieSourceLabel,
  saveCustomCookies,
  clearCustomCookies,
  generateSquareCoverArt,
  updateMp3Tags,
} from './server/downloader.ts';
import { startPotServer } from './server/potServer.ts';

const PORT = 3000;

async function startServer() {
  const app = express();

  // Middleware
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Ensure yt-dlp binary and PO-Token server are primed in the background
  ensureYtDlp().catch((err) => console.error('Error pre-warming yt-dlp:', err));
  startPotServer().catch((err) => console.error('Error starting POT server:', err));

  // 1. Health check
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // 2. Fetch video metadata
  app.get('/api/info', async (req, res) => {
    try {
      const url = req.query.url as string;
      if (!url) {
        return res.status(400).json({ error: 'Missing "url" query parameter.' });
      }

      const videoId = extractVideoId(url);
      if (!videoId) {
        return res.status(400).json({
          error: 'Invalid YouTube link format. Please provide a standard YouTube video link or Shorts URL.',
        });
      }

      const info = await getVideoMetadata(url);
      return res.json({ success: true, data: info });
    } catch (err: any) {
      console.error('Error fetching video metadata:', err);
      return res.status(500).json({
        error: err.message || 'Failed to fetch video details from YouTube.',
      });
    }
  });

  // 3. Convert video to MP3
  app.post('/api/convert', async (req, res) => {
    try {
      const { url, bitrate = '256', trimStart, trimEnd, customTitle, customArtist } = req.body;

      if (!url) {
        return res.status(400).json({ error: 'Missing "url" in request body.' });
      }

      const videoId = extractVideoId(url);
      if (!videoId) {
        return res.status(400).json({ error: 'Invalid YouTube link.' });
      }

      // Allowed bitrates
      const validBitrates = ['128', '192', '256', '320'];
      const chosenBitrate = validBitrates.includes(String(bitrate)) ? String(bitrate) : '256';

      console.log(`Starting conversion for URL: ${url} at ${chosenBitrate} kbps`);

      const result = await convertToMp3({
        url,
        bitrate: chosenBitrate as any,
        trimStart: trimStart?.trim() || undefined,
        trimEnd: trimEnd?.trim() || undefined,
        customTitle: customTitle?.trim() || undefined,
        customArtist: customArtist?.trim() || undefined,
      });

      return res.json({ success: true, data: result });
    } catch (err: any) {
      console.error('Conversion endpoint error:', err);
      return res.status(500).json({
        error: err.message || 'An error occurred during audio conversion.',
      });
    }
  });

  // 4. Download converted MP3 file with support for custom title & artist
  app.get('/api/download/:id', (req, res) => {
    const fileId = req.params.id;
    if (!/^[A-Za-z0-9_-]+$/.test(fileId)) return res.status(400).json({ error: 'Invalid file id.' });
    const item = conversionsCache.get(fileId);

    const downloadsDir = path.join(process.cwd(), 'downloads');
    const filePath = item?.filePath || path.join(downloadsDir, `${fileId}.mp3`);

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File expired or not found. Please convert again.' });
    }

    const titleOverride = (req.query.title as string)?.trim();
    const artistOverride = (req.query.artist as string)?.trim();
    let filename = item?.fileName || `${fileId}.mp3`;
    if (titleOverride || artistOverride) {
      const cleanT = titleOverride || item?.title || 'Track';
      const cleanA = artistOverride || item?.artist || 'Artist';
      filename = sanitizeFilename(`${cleanT} - ${cleanA}`) + '.mp3';
    }

    const encodedFilename = encodeURIComponent(filename).replace(/['()]/g, escape);

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encodedFilename}`
    );

    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(res);
  });

  // 4b. Update ID3 info in memory cache for completed track
  app.post('/api/update-tags', async (req, res) => {
    try {
      const { id, title, artist } = req.body;
      if (!id) return res.status(400).json({ error: 'Missing track id' });
      const item = conversionsCache.get(id);
      if (!item || !fs.existsSync(item.filePath)) {
        return res.status(404).json({ error: 'Track expired or not found.' });
      }
      const nextTitle = title ? String(title).trim() : item.title;
      const nextArtist = artist ? String(artist).trim() : item.artist;
      await updateMp3Tags(item.filePath, nextTitle, nextArtist);
      item.title = nextTitle;
      item.artist = nextArtist;
      item.fileName = sanitizeFilename(`${item.title} - ${item.artist}`) + '.mp3';
      conversionsCache.set(id, item);
      return res.json({ success: true, data: item });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to update MP3 metadata.' });
    }
  });

  // 5. In-browser audio streaming with HTTP 206 Partial Content range support
  app.get('/api/stream/:id', (req, res) => {
    const fileId = req.params.id;
    if (!/^[A-Za-z0-9_-]+$/.test(fileId)) return res.status(400).json({ error: 'Invalid file id.' });
    const item = conversionsCache.get(fileId);

    const downloadsDir = path.join(process.cwd(), 'downloads');
    const filePath = item?.filePath || path.join(downloadsDir, `${fileId}.mp3`);

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Audio file not found.' });
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
    const range = req.headers.range;

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      let start: number;
      let end: number;
      if (match[1] === '') {
        const suffixLength = parseInt(match[2], 10);
        if (!Number.isFinite(suffixLength) || suffixLength <= 0) return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        start = Math.max(0, total - suffixLength);
        end = total - 1;
      } else {
        start = parseInt(match[1], 10);
        end = match[2] ? parseInt(match[2], 10) : total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      end = Math.min(end, total - 1);
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'audio/mpeg',
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': total,
        'Content-Type': 'audio/mpeg',
      });
      fs.createReadStream(filePath).pipe(res);
    }
  });

  // 6. Conversion history
  app.get('/api/history', (req, res) => {
    const list = Array.from(conversionsCache.values()).reverse();
    res.json({ success: true, data: list });
  });

  // 7. Delete from history
  app.delete('/api/history/:id', (req, res) => {
    const fileId = req.params.id;
    if (!/^[A-Za-z0-9_-]+$/.test(fileId)) return res.status(400).json({ error: 'Invalid file id.' });
    const item = conversionsCache.get(fileId);
    if (item && fs.existsSync(item.filePath)) {
      try {
        fs.unlinkSync(item.filePath);
      } catch (err) {
        console.error('Error unlinking file:', err);
      }
    }
    conversionsCache.delete(fileId);
    res.json({ success: true });
  });

  // 7b. Serve 1:1 square cover art for Spotify/Apple Music
  app.get('/api/cover-1x1/:id', async (req, res) => {
    try {
      const id = req.params.id;
      const downloadsDir = path.join(process.cwd(), 'downloads');
      const directCoverPath = path.join(downloadsDir, `${id}_cover.jpg`);

      if (fs.existsSync(directCoverPath)) {
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return fs.createReadStream(directCoverPath).pipe(res);
      }

      // If id is a video ID or fileId starting with video ID
      const videoId = extractVideoId(id) || id.split('_')[0];
      if (videoId && videoId.length >= 11) {
        const coverPath = await generateSquareCoverArt(videoId, id);
        if (coverPath && fs.existsSync(coverPath)) {
          res.setHeader('Content-Type', 'image/jpeg');
          res.setHeader('Cache-Control', 'public, max-age=86400');
          return fs.createReadStream(coverPath).pipe(res);
        }
        return res.redirect(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`);
      }

      return res.status(404).send('Cover not found');
    } catch (err) {
      console.error('Error serving square cover art:', err);
      return res.status(500).send('Error generating cover');
    }
  });

  // 7c. Direct download 1:1 Spotify album artwork image
  app.get('/api/download-cover/:id', async (req, res) => {
    try {
      const fileId = req.params.id;
      const item = conversionsCache.get(fileId);
      const downloadsDir = path.join(process.cwd(), 'downloads');
      let coverPath = path.join(downloadsDir, `${fileId}_cover.jpg`);

      if (!fs.existsSync(coverPath)) {
        const videoId = extractVideoId(fileId) || fileId.split('_')[0];
        const generated = await generateSquareCoverArt(videoId, fileId, item?.thumbnail);
        if (generated && fs.existsSync(generated)) {
          coverPath = generated;
        }
      }

      if (!fs.existsSync(coverPath)) {
        return res.status(404).json({ error: 'Cover art not found.' });
      }

      const cleanTitle = item?.title || 'YouTube Audio';
      const cleanArtist = item?.artist || 'Spotify Album Cover';
      const filename = sanitizeFilename(`${cleanTitle} - ${cleanArtist} - Cover (1x1)`) + '.jpg';
      const encodedFilename = encodeURIComponent(filename).replace(/['()]/g, escape);

      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encodedFilename}`
      );

      fs.createReadStream(coverPath).pipe(res);
    } catch (err: any) {
      console.error('Download cover endpoint error:', err);
      res.status(500).json({ error: 'Failed to download cover art.' });
    }
  });

  // 8. Batch Download as ZIP
  app.post('/api/batch-zip', (req, res) => {
    try {
      const { ids, title = 'AudioArc-Batch' } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: 'No files specified for batch download.' });
      }

      const downloadsDir = path.join(process.cwd(), 'downloads');
      const validFiles: { filePath: string; fileName: string }[] = [];

      for (const id of ids) {
        const item = conversionsCache.get(id);
        const candidatePath = item?.filePath || path.join(downloadsDir, `${id}.mp3`);
        if (fs.existsSync(candidatePath)) {
          validFiles.push({
            filePath: candidatePath,
            fileName: item?.fileName || `${id}.mp3`,
          });
        }
        // Also include 1:1 square cover art in ZIP if available
        const candidateCover = path.join(downloadsDir, `${id}_cover.jpg`);
        if (fs.existsSync(candidateCover)) {
          const coverName = item
            ? sanitizeFilename(`${item.title} - ${item.artist} - Cover (1x1)`) + '.jpg'
            : `${id}_cover.jpg`;
          validFiles.push({
            filePath: candidateCover,
            fileName: coverName,
          });
        }
      }

      if (validFiles.length === 0) {
        return res.status(404).json({ error: 'None of the requested files were found on the server.' });
      }

      const zipFilename = `${title}-${Date.now()}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);

      const archive = archiver('zip', { zlib: { level: 6 } });
      archive.on('error', (err: any) => {
        console.error('Archive generation error:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to generate ZIP archive.' });
        }
      });

      archive.pipe(res);

      for (const f of validFiles) {
        archive.file(f.filePath, { name: f.fileName });
      }

      archive.finalize();
    } catch (err: any) {
      console.error('Batch ZIP endpoint error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: err.message || 'Internal server error while building ZIP.' });
      }
    }
  });

  // 9. Cookie management for restricted YouTube tracks
  app.get('/api/cookies', (req, res) => {
    res.json({
      success: true,
      hasCookies: hasCustomCookies(),
      automatic: hasBrowserCookieSource(),
      source: getCookieSourceLabel(),
    });
  });

  app.post('/api/cookies', (req, res) => {
    const { cookies } = req.body;
    if (!cookies || typeof cookies !== 'string' || cookies.trim().length < 10) {
      return res.status(400).json({ error: 'Please provide valid Netscape or cookies.txt text.' });
    }
    const success = saveCustomCookies(cookies);
    if (success) {
      res.json({ success: true, message: 'YouTube cookies saved successfully.' });
    } else {
      res.status(500).json({ error: 'Failed to save cookies to server.' });
    }
  });

  app.delete('/api/cookies', (req, res) => {
    clearCustomCookies();
    res.json({ success: true, message: 'YouTube cookies removed.' });
  });

  // Vite middleware setup
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
