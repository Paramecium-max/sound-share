const { createHash } = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const isTimed = (text) => typeof text === 'string' && text.length <= 1024 * 1024 &&
  /^\[\d+:\d\d(?:[.:]\d{1,3})?\]/m.test(text.trim());
const cachePattern = /^[0-9a-f]{64}\.lrc$/;
const KUWO_XOR_KEY = Buffer.from('yeelion', 'ascii');

function mergeReceiverTrack(previous, event, protocol) {
  let { title = '', artist = '', album = '' } = event;
  title = title?.trim() || '';
  artist = artist?.trim() || '';
  album = album?.trim() || '';
  const lyrics = isTimed(event.lyrics) ? event.lyrics : '';
  let lyricLine = event.lyric_line?.trim() || '';
  const id = event.track_id && !event.track_id.startsWith('metadata:') ? event.track_id : '';
  const sameProtocol = previous.protocol === protocol;
  const comparableIds = Boolean(sameProtocol && id && previous.id);
  const differentId = comparableIds && id !== previous.id;
  const legacy = protocol === 'miplay' && !lyrics && !lyricLine &&
    !/^(process|wav):/.test(album);
  const legacyTitle = legacy && [sameProtocol && !differentId ? previous.title : '', album]
    .find((name) => name && artist.startsWith(`${name}-`));
  if (legacyTitle) {
    artist = artist.slice(legacyTitle.length + 1).trim();
    const titleWithArtist = title.startsWith(legacyTitle) && /^\s*[-–—]\s*/.test(title.slice(legacyTitle.length));
    if (title && title !== legacyTitle && !titleWithArtist) {
      lyricLine = title;
    }
    title = legacyTitle;
  }
  const changed = !sameProtocol || (comparableIds ? differentId :
    Boolean((title && title !== previous.title) || (artist && previous.artist && artist !== previous.artist)));
  const retained = changed ? {} : previous;
  const position = event.position_ms;
  const placeholder = legacyTitle && position === 0 && !changed && retained.positionMs > 0;
  return {
    changed,
    track: {
      id: id || retained.id,
      protocol,
      title: title || retained.title || album,
      artist: artist || retained.artist || '',
      album: album || retained.album || '',
      artwork: event.artwork || retained.artwork,
      lyrics: lyrics || retained.lyrics || '',
      lyricLine: lyricLine || retained.lyricLine || '',
      durationMs: event.duration_ms > 0 ? event.duration_ms : (retained.durationMs ?? 0),
      positionMs: Number.isSafeInteger(position) && position >= 0 && !placeholder ? position : (retained.positionMs ?? 0),
    },
  };
}

function parseLrcTagMs(tag) {
  const colon = tag.indexOf(':');
  if (colon <= 0 || colon + 1 >= tag.length) return -1;
  const mins = Number(tag.slice(0, colon));
  if (!Number.isInteger(mins) || mins < 0 || mins > 9999) return -1;
  const rest = tag.slice(colon + 1);
  let dot = rest.indexOf('.');
  if (dot < 0) dot = rest.indexOf(':');
  let secs = 0;
  let fracMs = 0;
  if (dot < 0) {
    secs = Number(rest);
  } else {
    secs = Number(rest.slice(0, dot));
    const f = rest.slice(dot + 1);
    if (!f || !/^\d+$/.test(f)) return -1;
    if (f.length === 1) fracMs = Number(f) * 100;
    else if (f.length === 2) fracMs = Number(f) * 10;
    else fracMs = Number(f.slice(0, 3));
  }
  if (!Number.isInteger(secs) || secs < 0 || secs >= 60) return -1;
  return (mins * 60 + secs) * 1000 + fracMs;
}

function parseLrcLines(rawText) {
  const result = [];
  if (typeof rawText !== 'string' || !rawText) return result;
  const cleaned = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  let offsetMs = 0;
  const rawEntries = [];
  for (const line of cleaned.split(/\r?\n/)) {
    if (!line) continue;
    const times = [];
    let pos = 0;
    while (pos < line.length && line[pos] === '[') {
      const close = line.indexOf(']', pos + 1);
      if (close < 0) break;
      const tag = line.slice(pos + 1, close);
      const ts = parseLrcTagMs(tag);
      if (ts >= 0) {
        times.push(ts);
      } else if (tag.toLowerCase().startsWith('offset:')) {
        const parsedOff = Number(tag.slice(7).trim());
        if (Number.isFinite(parsedOff)) offsetMs = parsedOff;
      }
      pos = close + 1;
    }
    if (!times.length) continue;
    const lyric = line.slice(pos).replace(/<-?\d+,-?\d+>/g, '').trim();
    for (const t of times) rawEntries.push({ timeMs: t, text: lyric });
  }
  for (const e of rawEntries) {
    result.push({ timeMs: Math.max(0, e.timeMs - offsetMs), text: e.text });
  }
  result.sort((a, b) => a.timeMs - b.timeMs);
  return result;
}

function lrcLineAt(lines, positionMs) {
  if (!Array.isArray(lines) || !lines.length) return '';
  const pos = Math.max(0, Number(positionMs) || 0);
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].timeMs <= pos) lo = mid + 1;
    else hi = mid;
  }
  for (let idx = lo - 1; idx >= 0; idx--) {
    if (lines[idx].text) return lines[idx].text;
  }
  return '';
}

function formatLrcTimestamp(secondsFloat) {
  const totalMs = Math.max(0, Math.round((Number(secondsFloat) || 0) * 1000));
  const mins = Math.floor(totalMs / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const centis = Math.floor((totalMs % 1000) / 10);
  return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}]`;
}

function decodeKuwoSearchLyricDat(rawContent) {
  try {
    const b64 = String(rawContent || '').trim();
    if (!b64 || b64.length > 512 * 1024) return null;
    const raw = Buffer.from(b64, 'base64');
    if (!raw.length) return null;
    const out = Buffer.allocUnsafe(raw.length);
    for (let i = 0; i < raw.length; i++) {
      out[i] = raw[i] ^ KUWO_XOR_KEY[i % KUWO_XOR_KEY.length];
    }
    const text = new TextDecoder('gb18030').decode(out);
    // Strip Kuwo word-by-word timing tags like <offset,dur> or <offset,dur,0> and [kuwo:...] headers
    const cleaned = text
      .replace(/<-?\d+(?:,-?\d+){1,3}>/g, '')
      .replace(/^\[kuwo:[^\]]*\]\r?\n?/gim, '');
    if (!isTimed(cleaned)) return null;
    const tiMatch = cleaned.match(/^\[ti:([^\]]*)\]/im);
    const arMatch = cleaned.match(/^\[ar:([^\]]*)\]/im);
    const alMatch = cleaned.match(/^\[al:([^\]]*)\]/im);
    return {
      title: tiMatch ? tiMatch[1].trim() : '',
      artist: arMatch ? arMatch[1].trim() : '',
      album: alMatch ? alMatch[1].trim() : '',
      lyrics: cleaned,
    };
  } catch {
    return null;
  }
}

function findKuwoDataRoot() {
  const candidates = [
    process.env.ALLUSERSPROFILE ? path.join(process.env.ALLUSERSPROFILE, 'Kuwodata', 'kwmusic2013') : '',
    'B:\\ProgramData\\Kuwodata\\kwmusic2013',
    'C:\\ProgramData\\Kuwodata\\kwmusic2013',
    'D:\\ProgramData\\Kuwodata\\kwmusic2013',
  ].filter(Boolean);
  return candidates.find((dir) => fsSync.existsSync(dir)) || '';
}

function normalizeName(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, '');
}

async function lookupKuwoLocalCache(track) {
  if (process.platform !== 'win32' || !track?.title) return null;
  const root = findKuwoDataRoot();
  if (!root) return null;
  const lyricDir = path.join(root, 'Res', 'cache', 'KW_SEARCH_LYRIC');
  try {
    const names = await fs.readdir(lyricDir);
    const datFiles = [];
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.dat')) continue;
      const full = path.join(lyricDir, name);
      try {
        const st = await fs.stat(full);
        if (st.isFile() && st.size > 32 && st.size <= 256 * 1024) {
          datFiles.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    datFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const wantTitle = normalizeName(track.title);
    const wantArtist = normalizeName(track.artist);
    for (const item of datFiles.slice(0, 50)) {
      try {
        const content = await fs.readFile(item.full, 'ascii');
        const decoded = decodeKuwoSearchLyricDat(content);
        if (!decoded) continue;
        const gotTitle = normalizeName(decoded.title);
        const gotArtist = normalizeName(decoded.artist);
        if (gotTitle && gotTitle === wantTitle && (!wantArtist || !gotArtist || gotArtist.includes(wantArtist) || wantArtist.includes(gotArtist))) {
          return decoded;
        }
      } catch {}
    }
  } catch {}
  return null;
}

async function fetchJsonWithLimit(url, options, maxBytes = 1024 * 1024) {
  const response = await fetch(url, options);
  if (!response.ok) return null;
  const reader = response.body.getReader();
  let length = 0;
  const chunks = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function lookupKuwoH5ByMusicId(musicId, track, signal) {
  const cleanId = String(musicId || '').replace(/^MUSIC_/i, '').trim();
  if (!/^\d+$/.test(cleanId)) return null;
  for (const scheme of ['https', 'http']) {
    try {
      const url = `${scheme}://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${cleanId}&httpsStatus=1`;
      const parsed = await fetchJsonWithLimit(url, {
        signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) SoundFlow/1.2.2' },
      });
      const data = parsed?.data;
      if (!data) continue;
      const info = data.songinfo || {};
      const lrclist = Array.isArray(data.lrclist) ? data.lrclist : [];
      const infoTitle = String(info.songName || '').trim();
      const infoArtist = String(info.artist || '').trim();
      const infoAlbum = String(info.album || '').trim();
      const durationMs = Number(info.duration) > 0 ? Number(info.duration) * 1000 : 0;

      // Strictly verify the cached MUSICRID matches the track title (and artist when available)
      // to avoid substring false positives (e.g. "飞" vs "飞（风浪没平息...）").
      if (track?.title && infoTitle) {
        const want = normalizeName(track.title);
        const got = normalizeName(infoTitle);
        if (want && got && got !== want) {
          return null;
        }
      }
      if (track?.artist && infoArtist) {
        const wantA = normalizeName(track.artist);
        const gotA = normalizeName(infoArtist);
        if (wantA && gotA && !gotA.includes(wantA) && !wantA.includes(gotA)) {
          return null;
        }
      }

      let lyrics = '';
      if (lrclist.length > 0) {
        const lines = [];
        if (infoTitle || track?.title) lines.push(`[ti:${infoTitle || track.title}]`);
        if (infoArtist || track?.artist) lines.push(`[ar:${infoArtist || track.artist}]`);
        if (infoAlbum) lines.push(`[al:${infoAlbum}]`);
        for (const item of lrclist) {
          const text = String(item?.lineLyric || '').trim();
          const t = Number(item?.time);
          if (Number.isFinite(t) && t >= 0) {
            lines.push(`${formatLrcTimestamp(t)}${text}`);
          }
        }
        const candidate = lines.join('\n');
        if (isTimed(candidate)) lyrics = candidate;
      }
      if (lyrics || durationMs > 0 || infoAlbum) {
        return {
          title: infoTitle || track?.title || '',
          artist: infoArtist || track?.artist || '',
          album: infoAlbum || track?.album || '',
          durationMs,
          lyrics,
        };
      }
    } catch {}
  }
  return null;
}

function parseLrcMeta(rawText) {
  const meta = { title: '', artist: '', album: '' };
  if (typeof rawText !== 'string' || !rawText) return meta;
  const ti = rawText.match(/^\[ti:([^\]]*)\]/im);
  const ar = rawText.match(/^\[ar:([^\]]*)\]/im);
  const al = rawText.match(/^\[al:([^\]]*)\]/im);
  if (ti) meta.title = ti[1].trim();
  if (ar) meta.artist = ar[1].trim();
  if (al) meta.album = al[1].trim();
  return meta;
}

function injectLrcMetaHeaders(rawText, track) {
  if (typeof rawText !== 'string' || !rawText) return rawText;
  const existing = parseLrcMeta(rawText);
  const headers = [];
  if (!existing.title && track?.title) headers.push(`[ti:${String(track.title).trim()}]`);
  if (!existing.artist && track?.artist) headers.push(`[ar:${String(track.artist).trim()}]`);
  if (!existing.album && track?.album) headers.push(`[al:${String(track.album).trim()}]`);
  return headers.length ? `${headers.join('\n')}\n${rawText}` : rawText;
}

async function fetchArtworkDataUrl(picUrl, signal) {
  const rawUrl = String(picUrl || '').trim();
  if (!/^https?:\/\//i.test(rawUrl)) return '';
  try {
    const parsedUrl = new URL(rawUrl);
    if (/\.music\.126\.net$/i.test(parsedUrl.hostname) && !parsedUrl.searchParams.has('param')) {
      parsedUrl.searchParams.set('param', '512y512');
    }
    const response = await fetch(parsedUrl.toString(), {
      signal,
      headers: {
        Referer: 'https://music.163.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) SoundFlow/1.2.3',
      },
    });
    if (!response.ok) return '';
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    const mime = ct.startsWith('image/') ? ct.split(';')[0].trim() : 'image/jpeg';
    const reader = response.body.getReader();
    let total = 0;
    const maxBytes = 512 * 1024;
    const chunks = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) return '';
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    if (total < 128) return '';
    const buf = Buffer.concat(chunks);
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

async function lookupNeteaseById(songId, track, signal) {
  const cleanId = String(songId || '').trim();
  if (!/^\d+$/.test(cleanId)) return null;
  const headers = {
    Referer: 'https://music.163.com',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  };
  let lyrics = '';
  let title = track?.title || '';
  let artist = track?.artist || '';
  let album = track?.album || '';
  let picUrl = track?.picUrl || '';
  let durationMs = Number(track?.durationMs) > 0 ? Number(track.durationMs) : 0;

  try {
    const lyricUrl = `https://music.163.com/api/song/lyric?os=pc&id=${cleanId}&lv=-1&tv=-1`;
    const lyricJson = await fetchJsonWithLimit(lyricUrl, { signal, headers });
    const rawLrc = lyricJson?.lrc?.lyric;
    if (isTimed(rawLrc)) lyrics = rawLrc;
  } catch {}

  if (!album || !picUrl || durationMs <= 0) {
    try {
      const detailUrl = `https://music.163.com/api/song/detail/?id=${cleanId}&ids=%5B${cleanId}%5D`;
      const detailJson = await fetchJsonWithLimit(detailUrl, { signal, headers });
      const song = Array.isArray(detailJson?.songs) ? detailJson.songs[0] : null;
      if (song) {
        if (!title && song.name) title = song.name;
        if (!artist && Array.isArray(song.artists) && song.artists.length) {
          artist = song.artists.map((a) => a?.name).filter(Boolean).join(' / ');
        }
        if (!album && song.album?.name) album = song.album.name;
        if (!picUrl && song.album?.picUrl) picUrl = song.album.picUrl;
        if (durationMs <= 0 && Number(song.duration) > 0) durationMs = Number(song.duration);
      }
    } catch {}
  }

  if (!lyrics && !album && !picUrl && durationMs <= 0) return null;
  return { title, artist, album, picUrl, durationMs, lyrics, lyricSource: 'netease-id', songId: cleanId };
}

async function lookupNeteaseOnline(track, signal, strict = false) {
  if (!track?.title?.trim()) return null;
  try {
    const q = [track.title.trim(), (track.artist || '').trim()].filter(Boolean).join(' ');
    const searchUrl = `https://music.163.com/api/cloudsearch/pc?s=${encodeURIComponent(q)}&type=1&limit=5`;
    const searchJson = await fetchJsonWithLimit(searchUrl, {
      method: 'POST',
      signal,
      headers: {
        Referer: 'https://music.163.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      },
    });
    const songs = searchJson?.result?.songs;
    if (!Array.isArray(songs) || !songs.length) return null;
    const wantTitle = normalizeName(track.title);
    const wantArtist = normalizeName(track.artist);
    const matches = songs.filter((s) => {
      const sTitle = normalizeName(s?.name);
      const artists = Array.isArray(s?.ar) ? s.ar.map((a) => normalizeName(a?.name)) : [];
      if (sTitle !== wantTitle) return false;
      if (!strict) return !wantArtist || artists.join(',').includes(wantArtist);
      return wantArtist && (artists.includes(wantArtist) || artists.join('/') === wantArtist) &&
        (!track.album || normalizeName(s.al?.name) === normalizeName(track.album)) &&
        (!track.durationMs || Math.abs(Number(s.dt) - track.durationMs) <= 2000);
    });
    const matched = strict ? (matches.length === 1 ? matches[0] : null)
      : matches[0] || songs.find((s) => normalizeName(s?.name) === wantTitle);
    if (!matched?.id) return null;

    const lyricUrl = `https://music.163.com/api/song/lyric?os=pc&id=${matched.id}&lv=-1&tv=-1`;
    const lyricJson = await fetchJsonWithLimit(lyricUrl, {
      signal,
      headers: {
        Referer: 'https://music.163.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      },
    });
    const rawLrc = lyricJson?.lrc?.lyric;
    const validLrc = isTimed(rawLrc) ? rawLrc : '';
    const album = matched.al?.name || track.album || '';
    const picUrl = matched.al?.picUrl || track.picUrl || '';
    const durationMs = Number(matched.dt) > 0 ? Number(matched.dt) : (Number(track.durationMs) || 0);
    if (!validLrc && !album && !picUrl) return null;
    return {
      title: matched.name || track.title,
      artist: (Array.isArray(matched.ar) && matched.ar.map((a) => a?.name).filter(Boolean).join(' / ')) || track.artist || '',
      album,
      picUrl,
      durationMs,
      lyrics: validLrc,
      lyricSource: 'netease-search',
      songId: String(matched.id),
    };
  } catch {
    return null;
  }
}

class DesktopLyrics {
  constructor(directory) {
    this.directory = directory;
    this.mutation = Promise.resolve();
  }

  file(track) {
    if (!track.title?.trim()) return null;
    const normalized = [track.title, track.artist || ''].map((part) => part.trim().toLowerCase());
    const identity = /^\d+$/.test(String(track.neteaseSongId || '')) ? ['netease-id', String(track.neteaseSongId)]
      : track.source === 'cloudmusic' ? ['netease-title', ...normalized, normalizeName(track.album), track.durationMs || 0]
        : normalized;
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return path.join(this.directory, key + '.lrc');
  }

  async read(track) {
    const file = this.file(track);
    if (!file) return '';
    try {
      if ((await fs.stat(file)).size > 1024 * 1024) return '';
      const text = await fs.readFile(file, 'utf8');
      return isTimed(text) ? text : '';
    } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw error;
    }
  }

  mutate(action) {
    const result = this.mutation.then(action);
    this.mutation = result.catch(() => {});
    return result;
  }

  async write(track, text) {
    if (!isTimed(text)) throw new Error('没有找到有效的 LRC 时间戳');
    const file = this.file(track);
    if (!file) return;
    const enrichedText = injectLrcMetaHeaders(text, track);
    return this.mutate(async () => {
      await fs.mkdir(this.directory, { recursive: true });
      const temporary = file + '.tmp';
      await fs.writeFile(temporary, enrichedText, 'utf8');
      await fs.rename(temporary, file);
    });
  }

  async files() {
    try { return (await fs.readdir(this.directory)).filter((name) => cachePattern.test(name)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }

  async clear() {
    return this.mutate(async () => {
      for (const file of await this.files()) await fs.unlink(path.join(this.directory, file));
    });
  }

  async lookupRich(track, signal) {
    if (!track?.title?.trim() && !track?.kuwoMusicId && !track?.neteaseSongId) return null;

    if (track.neteaseSongId) {
      return lookupNeteaseById(track.neteaseSongId, track, signal);
    }
    if (track.source === 'cloudmusic') {
      return lookupNeteaseOnline(track, signal, true);
    }

    // 1. Local Kuwo KW_SEARCH_LYRIC encrypted .dat cache (offline instant)
    const localKuwo = await lookupKuwoLocalCache(track);
    if (localKuwo?.lyrics) {
      if (track.kuwoMusicId) {
        const h5Meta = await lookupKuwoH5ByMusicId(track.kuwoMusicId, track, signal);
        if (h5Meta) {
          return {
            ...h5Meta,
            lyrics: localKuwo.lyrics,
            album: localKuwo.album || h5Meta.album || '',
          };
        }
      }
      return localKuwo;
    }

    // 2. Official Kuwo H5 songinfoandlrc API by MUSICRID (exact match for Kuwo PC v9.1.0.0)
    if (track.kuwoMusicId) {
      const h5 = await lookupKuwoH5ByMusicId(track.kuwoMusicId, track, signal);
      if (h5?.lyrics) return h5;
    }

    // 3. NetEase Cloud Music search + lyric fallback (also returns album/picUrl/durationMs)
    const netease = await lookupNeteaseOnline(track, signal);
    if (netease?.lyrics) return netease;

    // 4. International lrclib.net fallback
    const lrclibText = await this.lookupLrclib(track, signal);
    if (lrclibText) {
      return {
        title: track.title || '',
        artist: track.artist || '',
        album: netease?.album || track.album || '',
        picUrl: netease?.picUrl || track.picUrl || '',
        durationMs: netease?.durationMs || track.durationMs || 0,
        lyrics: lrclibText,
      };
    }
    return netease || null;
  }

  async lookupLrclib(track, signal) {
    if (!track.title?.trim() || !track.artist?.trim()) return '';
    try {
      const url = new URL('https://lrclib.net/api/get');
      url.searchParams.set('track_name', track.title.slice(0, 256));
      url.searchParams.set('artist_name', track.artist.slice(0, 256));
      if (track.album) url.searchParams.set('album_name', track.album.slice(0, 256));
      if (track.durationMs > 10000) url.searchParams.set('duration', String(Math.round(track.durationMs / 1000)));
      const parsed = await fetchJsonWithLimit(url, {
        signal, redirect: 'error', headers: { 'User-Agent': 'SoundFlow/1.2.2' },
      });
      const value = parsed?.syncedLyrics;
      return isTimed(value) ? value : '';
    } catch {
      return '';
    }
  }

  async lookup(track, signal) {
    const rich = await this.lookupRich(track, signal);
    return rich?.lyrics && isTimed(rich.lyrics) ? rich.lyrics : '';
  }
}

module.exports = {
  DesktopLyrics,
  isTimed,
  mergeReceiverTrack,
  parseLrcLines,
  parseLrcMeta,
  lrcLineAt,
  decodeKuwoSearchLyricDat,
  fetchArtworkDataUrl,
};
