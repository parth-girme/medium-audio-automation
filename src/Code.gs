// ===== CONFIG =====
const CONTENT_NS = XmlService.getNamespace('http://purl.org/rss/1.0/modules/content/');
const DC_NS = XmlService.getNamespace('http://purl.org/dc/elements/1.1/');

const AUTHOR_FOLDERS = {
  'medium_username_1': 'Person A',
  'medium_username_2': 'Person B',
  'medium_username_3': 'Person C'
};

const MAX_RUN_SECONDS = 270;        // stop starting new posts after this (limit is 360)
const CHUNK_START_DEADLINE = 200;   // seconds: don't START a new chunk after this (hard limit is 360)

const TTS_MODEL = 'gemini-2.5-flash-preview-tts';
const TTS_VOICE = 'Kore';
const TTS_CHUNK = 2000;             // characters per request

// ===== RSS & TEXT PROCESSING =====
function fetchPosts(username) {
  const url = 'https://medium.com/feed/@' + username;
  const response = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' }
  });
  if (response.getResponseCode() !== 200) {
    throw new Error('Feed failed for ' + username + ': ' + response.getResponseCode());
  }
  const channel = XmlService.parse(response.getContentText()).getRootElement().getChild('channel');
  return channel.getChildren('item').map(function (item) {
    return {
      id: item.getChildText('guid'),
      title: item.getChildText('title'),
      link: item.getChildText('link'),
      date: item.getChildText('pubDate'),
      author: item.getChildText('creator', DC_NS) || username,
      html: item.getChildText('encoded', CONTENT_NS) || ''
    };
  });
}

function htmlToSpeech(html) {
  let t = html;
  t = t.replace(/<figure[\s\S]*?<\/figure>/gi, ' ');                 // images + captions
  t = t.replace(/<img[^>]*>/gi, ' ');
  t = t.replace(/<pre[\s\S]*?<\/pre>/gi, '\n\nCode snippet skipped\n\n'); // code blocks
  t = t.replace(/<\/?(a|strong|b|em|i|span|code|mark|u|s|sup|sub)(\s[^>]*)?>/gi, ''); // inline tags: no space
  t = t.replace(/<\/(p|h1|h2|h3|h4|li|blockquote|div)>/gi, '\n\n'); // paragraph breaks
  t = t.replace(/<br\s*\/?>/gi, '\n');
  t = t.replace(/<[^>]+>/g, ' ');                                     // any other tag
  t = t.replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
       .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
       .replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(n); })
       .replace(/&amp;/g, '&');

  return t.split('\n')
    .map(function (line) { return line.replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim(); })
    .filter(function (line) { return line.length > 0; })
    .map(function (line) { return /[.!?:;…"”')\]]$/.test(line) ? line : line + '.'; })
    .join('\n\n');
}

function buildSpeechText(post) {
  const title = /[.!?]$/.test(post.title.trim()) ? post.title.trim() : post.title.trim() + '.';
  const body = htmlToSpeech(post.html)
    .replace(/\b(?:https?:\/\/)?(?:[\w-]+\.)+(?:com|org|io|dev|net|ai|co)\b\S*/gi, 'link');
  return title + ' By ' + post.author + '.\n\n' + body;
}

function splitIntoChunks(text, maxLen) {
  const chunks = [];
  let current = '';
  text.split('\n\n').forEach(function (para) {
    const pieces = para.length > maxLen ? (para.match(/[^.!?]+[.!?]*\s*/g) || [para]) : [para];
    pieces.forEach(function (piece) {
      if (current && (current + '\n\n' + piece).length > maxLen) {
        chunks.push(current.trim());
        current = piece;
      } else {
        current = current ? current + '\n\n' + piece : piece;
      }
    });
  });
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

// ===== GEMINI TTS & AUDIO =====
// Sends one chunk to Gemini, returns base64 PCM audio. Retries on rate limits / empty replies.
function geminiSpeak(text) {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + TTS_MODEL + ':generateContent?key=' + key;
  const payload = JSON.stringify({
    contents: [{ parts: [{ text: text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } }
    }
  });
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: payload });
    const code = res.getResponseCode();
    if (code === 200) {
      const data = JSON.parse(res.getContentText());
      const c = data.candidates && data.candidates[0];
      const part = c && c.content && c.content.parts && c.content.parts[0];
      if (part && part.inlineData) return part.inlineData.data;
    } else if (code !== 429 && code < 500) {
      throw new Error('Gemini TTS failed: ' + code + ' ' + res.getContentText().substring(0, 400));
    }
    Logger.log('Attempt ' + attempt + ' failed (' + code + '), waiting...');
    Utilities.sleep(15000 * attempt);
  }
  throw new Error('Gemini TTS returned no audio after 4 attempts');
}

function b64Len(s) {
  const pad = s.endsWith('==') ? 2 : (s.endsWith('=') ? 1 : 0);
  return s.length * 3 / 4 - pad;
}

function wavHeader(dataLen, sampleRate) {
  const h = [];
  function str(s) { for (let i = 0; i < s.length; i++) h.push(s.charCodeAt(i)); }
  function u32(n) { h.push(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255); }
  function u16(n) { h.push(n & 255, (n >> 8) & 255); }
  str('RIFF'); u32(36 + dataLen); str('WAVE'); str('fmt '); u32(16);
  u16(1); u16(1); u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16);
  str('data'); u32(dataLen);
  return h;
}

function wavFromBase64List(b64List, fileName) {
  let total = 0;
  b64List.forEach(function (s) { total += b64Len(s); });
  const out = wavHeader(total, 24000);
  b64List.forEach(function (s) {
    const bytes = Utilities.base64Decode(s);
    for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  });
  return Utilities.newBlob(out, 'audio/wav', fileName);
}

// ===== DRIVE FOLDERS & CHECKPOINT CONVERSION =====
function getAudioFolder() {
  const name = 'Medium Audio';
  const folders = DriveApp.getFoldersByName(name);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(name);
}

function getWorkFolder(post, text) {
  const hash = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, text)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); })
    .join('').substring(0, 8);                  // if the author edits the post, the hash changes -> fresh folder
  const root = getAudioFolder();
  const w = root.getFoldersByName('_work');
  const workRoot = w.hasNext() ? w.next() : root.createFolder('_work');
  const name = shortId(post) + '_' + hash;
  const f = workRoot.getFoldersByName(name);
  return f.hasNext() ? f.next() : workRoot.createFolder(name);
}

function getPersonFolder(post) {
  const name = AUTHOR_FOLDERS[post.username] || post.author;
  const root = getAudioFolder();
  const f = root.getFoldersByName(name);
  return f.hasNext() ? f.next() : root.createFolder(name);
}

// Returns { blob, made, work }. blob is null while chunks are still missing.
function convertWithCheckpoints(post, started) {
  const text = buildSpeechText(post);
  const parts = splitIntoChunks(text, TTS_CHUNK);
  const work = getWorkFolder(post, text);

  const files = {};
  const it = work.getFiles();
  while (it.hasNext()) { const f = it.next(); files[f.getName()] = f; }

  let made = 0;
  for (let i = 0; i < parts.length; i++) {
    const name = 'part_' + ('000' + (i + 1)).slice(-3) + '.txt';
    if (files[name]) continue;
    if (Date.now() - started > CHUNK_START_DEADLINE * 1000) break;
    if (made > 0) Utilities.sleep(10000);
    files[name] = work.createFile(name, geminiSpeak(parts[i]), 'text/plain');
    made++;
    Logger.log('Chunk ' + (i + 1) + '/' + parts.length + ' saved');
  }

  const names = parts.map(function (_, i) { return 'part_' + ('000' + (i + 1)).slice(-3) + '.txt'; });
  const complete = names.every(function (n) { return files[n]; });
  if (!complete || Date.now() - started > 280 * 1000) {   // not finished, or too late to assemble safely
    return { blob: null, made: made, work: work };
  }
  const b64List = names.map(function (n) { return files[n].getBlob().getDataAsString(); });
  const safeTitle = post.title.replace(/[\\/:*?"<>|]/g, '').trim();
  return { blob: wavFromBase64List(b64List, post.author + ' - ' + safeTitle + '.wav'), made: made, work: work };
}

// ===== "SEEN POSTS" MEMORY =====
function shortId(post) {
  const m = post.link.split('?')[0].match(/([0-9a-f]{10,12})$/);
  return m ? m[1] : post.id;
}

function getSeen() {
  const raw = PropertiesService.getScriptProperties().getProperty('SEEN');
  return raw ? JSON.parse(raw) : [];
}

function saveSeen(list) {
  PropertiesService.getScriptProperties().setProperty('SEEN', JSON.stringify(list.slice(-400)));
}

// Run ONCE (and again after adding authors): marks all current posts as already seen
function initSeen() {
  const seen = getSeen();
  AUTHORS.forEach(function (a) {
    try {
      fetchPosts(a).forEach(function (p) {
        const id = shortId(p);
        if (seen.indexOf(id) === -1) seen.push(id);
      });
    } catch (e) { Logger.log('Feed error for ' + a + ': ' + e.message); }
  });
  saveSeen(seen);
  Logger.log('Seen list now has ' + seen.length + ' posts');
}

// For testing: makes your newest post look "new" again
function forgetLatestPost() {
  const id = shortId(fetchPosts(AUTHORS[0])[0]);
  saveSeen(getSeen().filter(function (x) { return x !== id; }));
  Logger.log('Forgot ' + id + '. Now run checkNewPosts.');
}

// ===== EMAIL =====
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sendAudioEmail(post, file) {
  const to = Session.getEffectiveUser().getEmail();
  MailApp.sendEmail({
    to: to,
    subject: '🎧 New Medium audio: ' + post.title,
    body: post.title + ' by ' + post.author + '\nListen: ' + file.getUrl() + '\nRead: ' + post.link,
    htmlBody: '<p>A new Medium post is ready to listen to.</p>' +
      '<p><b>' + esc(post.title) + '</b><br>by ' + esc(post.author) + '</p>' +
      '<p>🎧 <a href="' + file.getUrl() + '">Listen (Google Drive)</a><br>' +
      '📖 <a href="' + post.link + '">Read on Medium</a></p>'
  });
}

// ===== MAIN & TRIGGER =====
function processPost(post, seen, started) {
  const props = PropertiesService.getScriptProperties();
  const id = shortId(post);
  const key = 'TRIES_' + id;
  const tries = Number(props.getProperty(key) || 0) + 1;
  props.setProperty(key, String(tries));       // counted before starting, so a crash still counts

  if (tries > 4) {
    seen.push(id); saveSeen(seen); props.deleteProperty(key);
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(),
      'Medium Audio: could not convert "' + post.title + '"',
      'I made no progress after several tries and gave up.\nRead it here: ' + post.link);
    return;
  }

  try {
    const r = convertWithCheckpoints(post, started);
    if (r.made > 0) props.setProperty(key, '0');            // progress was made, so this wasn't a failure
    if (!r.blob) { Logger.log('Partial: "' + post.title + '" will continue next run'); return; }

    const file = getPersonFolder(post).createFile(r.blob);
    seen.push(id); saveSeen(seen);
    props.deleteProperty(key);
    r.work.setTrashed(true);                                // clean up temporary parts
    Logger.log('Audio saved: ' + post.title);
    try { sendAudioEmail(post, file); } catch (e) { Logger.log('Email failed: ' + e.message); }
  } catch (e) {
    Logger.log('Attempt ' + tries + ' failed for "' + post.title + '": ' + e.message);
  }
}

function checkNewPosts() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { Logger.log('Another run is still active'); return; }
  const started = Date.now();
  try {
    const seen = getSeen();
    const fresh = [];
    AUTHORS.forEach(function (a) {
      try {
        fetchPosts(a).forEach(function (p) {
          if (seen.indexOf(shortId(p)) === -1) fresh.push(p);
        });
      } catch (e) { Logger.log('Feed error for ' + a + ': ' + e.message); }
    });
    if (!fresh.length) { Logger.log('No new posts'); return; }

    fresh.sort(function (x, y) { return new Date(x.date) - new Date(y.date); });
    Logger.log('New posts: ' + fresh.length);
    fresh.forEach(function (post) {
      if (Date.now() - started > MAX_RUN_SECONDS * 1000) {
        Logger.log('Out of time, leaving "' + post.title + '" for the next run');
        return;
      }
      processPost(post, seen, started);
    });
  } finally {
    lock.releaseLock();
  }
}

// ⚠️ Deletes existing checkNewPosts triggers to avoid duplicate runs - verify you don't need any of them.
// Run ONCE: creates the every-10-minutes timer
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'checkNewPosts') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkNewPosts').timeBased().everyMinutes(10).create();
  Logger.log('Trigger created: checkNewPosts every 10 minutes');
}
