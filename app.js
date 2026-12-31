// Use the anon / publishable key, never the secret one
const URL_ = 'https://bbsxnumyutakoipxfkrt.supabase.co';
const KEY = 'sb_publishable_rrW3jEcWfd7D2AVdeYIssA_renxlrvf';

const CHUNK = 90000;          // stays under Supabase's 256 KB broadcast limit
const MAX_DATA = 1500000;     // largest attachment, as encoded text
const MAX_SECONDS = 60;

const $ = id => document.getElementById(id);
const wait = ms => new Promise(r => setTimeout(r, ms));
const incoming = new Map();
let db, channel, me, replyTo, pending, recorder, recTimer, busy = false, starting = false;

function hint(text) { $('hint').textContent = text; $('hint').hidden = !text; }
function scrollDown() { $('log').scrollTop = $('log').scrollHeight; }

function media(kind, src) {
  const el = document.createElement(kind === 'image' ? 'img' : 'audio');
  if (kind === 'image') { el.alt = 'Shared image'; el.onload = scrollDown; }
  else { el.controls = true; el.preload = 'metadata'; }
  el.src = src;
  return el;
}

function setReply(r) {
  replyTo = r;
  $('replying').hidden = !r;
  $('replying').firstElementChild.textContent = r ? `Replying to ${r.name}: ${r.text}` : '';
}
$('noReply').onclick = () => setReply(null);

function cleanReply(r) {
  return r && typeof r.id === 'string'
    ? { id: r.id, name: String(r.name).slice(0, 20), text: String(r.text).slice(0, 100) }
    : null;
}

function jumpTo(id) {
  const el = [...$('log').children].find(c => c.dataset.id === id);
  if (!el) return hint("That message isn't on this device.");
  el.scrollIntoView({ block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1200);
}

function add({ id, reply, text = '', name, kind, data }, mine) {
  const el = document.createElement('div');
  el.className = name ? 'msg' + (mine ? ' me' : '') : 'note';
  if (name && !mine) {
    const s = document.createElement('small');
    s.textContent = name;
    el.append(s);
  }
  if (reply) {
    const q = document.createElement('button');
    q.type = 'button'; q.className = 'quote';
    q.textContent = `${reply.name}: ${reply.text}`;
    q.onclick = () => jumpTo(reply.id);
    el.append(q);
  }
  if (data) el.append(media(kind, data));
  if (text) el.append(text);
  if (name && id) {
    el.dataset.id = id;
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = 'Reply';
    b.onclick = () => {
      setReply({ id, name, text: (text || (kind === 'audio' ? 'Voice note' : 'Image')).slice(0, 100) });
      $('text').focus();
    };
    el.append(b);
  }
  $('log').append(el);
  scrollDown();
}

// Large attachments arrive in pieces; join them before showing
function receive(p) {
  if (!p || typeof p.id !== 'string' || !Number.isInteger(p.n) || p.n < 1 ||
      p.n > Math.ceil(MAX_DATA / CHUNK) || !Number.isInteger(p.i) || p.i < 0 || p.i >= p.n) return;
  let m = incoming.get(p.id);
  if (!m) {
    m = { parts: [], got: 0, timer: setTimeout(() => incoming.delete(p.id), 60000) };
    incoming.set(p.id, m);
  }
  if (m.parts[p.i] !== undefined) return;
  m.parts[p.i] = String(p.data || '');
  if (p.i === 0) Object.assign(m, { name: String(p.name || 'Someone'), text: String(p.text || ''), kind: p.kind, reply: cleanReply(p.reply) });
  if (++m.got < p.n) return;
  clearTimeout(m.timer);
  incoming.delete(p.id);
  const data = m.parts.join('');
  const safe = (m.kind === 'image' && data.startsWith('data:image/')) ||
               (m.kind === 'audio' && data.startsWith('data:audio/'));
  add({ id: p.id, reply: m.reply, name: m.name, text: m.text, kind: m.kind, data: safe ? data : '' });
}

function clearPending() {
  pending = null;
  $('preview').replaceChildren();
  $('preview').hidden = true;
}

function setPending(kind, data) {
  clearPending();
  if (data.length > MAX_DATA) return hint('That file is too large to send.');
  pending = { kind, data };
  const x = document.createElement('button');
  x.type = 'button'; x.className = 'alt'; x.textContent = 'Remove';
  x.onclick = clearPending;
  $('preview').append(media(kind, data), x);
  $('preview').hidden = false;
  hint('');
}

const readDataURL = blob => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});

// Shrink photos so they send quickly
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 1280 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.width * k));
    c.height = Math.max(1, Math.round(img.height * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.75);
  } finally { URL.revokeObjectURL(url); }
}

$('pic').onclick = () => $('file').click();
$('file').onchange = async () => {
  const file = $('file').files[0], room = channel;
  $('file').value = '';
  if (!file) return;
  try {
    const data = await shrink(file);
    if (room === channel) setPending('image', data);
  } catch { hint("Couldn't open that image. Try a JPG or PNG."); }
};

function stopRecording() {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}

$('mic').onclick = async () => {
  if (recorder) return stopRecording();
  if (starting) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
    return hint('Voice notes need HTTPS and a recent browser.');
  starting = true;
  const room = channel;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (room !== channel) return stream.getTracks().forEach(t => t.stop());
    const type = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm']
      .find(t => MediaRecorder.isTypeSupported(t));
    const rec = new MediaRecorder(stream, { audioBitsPerSecond: 32000, ...(type && { mimeType: type }) });
    const chunks = [];
    rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      clearTimeout(recTimer);
      stream.getTracks().forEach(t => t.stop());
      recorder = null;
      $('mic').className = 'alt';
      $('mic').textContent = '🎤';
      if (room !== channel) return;
      hint('');
      try {
        const blob = new Blob(chunks, { type: (rec.mimeType || type || 'audio/webm').split(';')[0] });
        if (blob.size) setPending('audio', await readDataURL(blob));
        else hint('Nothing was recorded. Try again.');
      } catch { hint("Couldn't save the recording. Try again."); }
    };
    rec.start();
    recorder = rec;
    $('mic').className = 'on';
    $('mic').textContent = '⏹';
    hint('Recording… tap ⏹ to stop (up to 1 minute).');
    recTimer = setTimeout(stopRecording, MAX_SECONDS * 1000);
  } catch {
    stream?.getTracks().forEach(t => t.stop());
    hint('Allow microphone access to record a voice note.');
  } finally { starting = false; }
};

async function leave() {
  const old = channel;
  channel = null;
  stopRecording();
  clearPending();
  setReply(null);
  incoming.forEach(m => clearTimeout(m.timer));
  incoming.clear();
  $('log').replaceChildren();
  $('text').value = '';
  hint('');
  $('chat').hidden = true;
  $('join').hidden = false;
  $('joinBtn').disabled = false;
  if (old) await db.removeChannel(old);
}
$('leave').onclick = () => { $('status').textContent = ''; leave(); };

$('joinForm').onsubmit = e => {
  e.preventDefault();
  if (!window.supabase) return $('status').textContent = "Can't load chat. Check your internet and reload.";
  me = $('name').value.trim();
  const room = $('room').value.trim().toLowerCase();
  if (!me || !room || channel) return;
  db ||= supabase.createClient(URL_, KEY);
  $('status').textContent = 'Joining…';
  $('joinBtn').disabled = true;

  const ch = channel = db.channel('room:' + room, { config: { broadcast: { ack: true } } });
  let joined = false;
  ch.on('broadcast', { event: 'msg' }, ({ payload }) => { if (ch === channel) receive(payload); })
    .on('presence', { event: 'sync' }, () => {
      if (ch === channel) $('count').textContent = Object.keys(ch.presenceState()).length + ' online';
    })
    .subscribe(async state => {
      if (ch !== channel) return;
      if (state === 'SUBSCRIBED') {
        joined = true;
        $('join').hidden = true;
        $('chat').hidden = false;
        $('title').textContent = room;
        $('status').textContent = '';
        hint('');
        await ch.track({ name: me });
      } else if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT') {
        if (joined) return hint('Connection lost. Trying again…');
        $('status').textContent = "Couldn't join. Check your internet and try again.";
        leave();
      }
    });
};

$('send').onsubmit = async e => {
  e.preventDefault();
  const text = $('text').value.trim(), att = pending, reply = replyTo, ch = channel;
  if (busy || !ch || recorder || (!text && !att)) return;
  busy = true;
  $('sendBtn').disabled = true;
  $('text').value = '';
  clearPending();
  setReply(null);
  const data = att?.data || '';
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  const n = Math.max(1, Math.ceil(data.length / CHUNK));
  let ok = true;
  try {
    for (let i = 0; ok && i < n; i++) {
      if (n > 1) hint(`Sending… ${Math.round(i / n * 100)}%`);
      const payload = { id, i, n, data: data.slice(i * CHUNK, (i + 1) * CHUNK) };
      if (i === 0) Object.assign(payload, { name: me, text, reply, kind: att?.kind });
      ok = ch === channel && await ch.send({ type: 'broadcast', event: 'msg', payload }) === 'ok';
      if (i < n - 1) await wait(150);
    }
  } catch { ok = false; }
  busy = false;
  $('sendBtn').disabled = false;
  if (ch !== channel) return;
  if (ok) { hint(''); add({ id, reply, name: me, text, kind: att?.kind, data }, true); }
  else {
    if (att) setPending(att.kind, att.data);
    $('text').value ||= text;
    if (!replyTo) setReply(reply);
    hint('Not sent. Check your connection and tap Send again.');
  }
};

let installEvent;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; $('install').hidden = false; });
$('install').onclick = async () => {
  $('install').hidden = true;
  await installEvent?.prompt();
  installEvent = null;
};
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
