'use strict';
const $ = id => document.getElementById(id);
const API = 'https://generativelanguage.googleapis.com';
const DEFAULT_MODEL = 'gemini-3.8-flash';
const S = {
  get key() { return localStorage.key_gemini || ''; },
  get lang() { return localStorage.lang || 'vi'; },
  get src() { return localStorage.srLang || 'ja-JP'; },
  get model() { const m = localStorage.model; if (!m || /^gemini-[12]\./.test(m)) { localStorage.model = DEFAULT_MODEL; return DEFAULT_MODEL; } return m; },
  get cap() { return localStorage.cap !== '0'; },
  get tr() { return localStorage.liveTr !== '0'; },
  get engine() { return localStorage.engine || 'fast'; },
  get voice() { return localStorage.voice === '1'; },
  get auto() { return +(localStorage.autoStop || 0); },
  get terms() { return (localStorage.terms || '').split('\n').map(s => s.trim()).filter(Boolean); },
};
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmt = s => { s = Math.max(0, Math.floor(s)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };

// ---------- Lưu trữ ----------
function openDb(name, store, opt) {
  return new Promise((res, rej) => { const r = indexedDB.open(name, 1); r.onupgradeneeded = () => r.result.createObjectStore(store, opt); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
function store(name, st, opt) {
  const dbp = openDb(name, st, opt);
  return async (mode, fn) => { const db = await dbp; return new Promise((res, rej) => { const t = db.transaction(st, mode), r = fn(t.objectStore(st)); t.oncomplete = () => res(r && r.result); t.onerror = t.onabort = () => rej(t.error); }); };
}
const tx = store('ghiamai', 'rec', { keyPath: 'id' }); // cùng kho với v4, bản ghi cũ vẫn mở được
const dbPut = o => tx('readwrite', s => s.put(o)), dbGet = id => tx('readonly', s => s.get(id)), dbAll = () => tx('readonly', s => s.getAll()), dbDel = id => tx('readwrite', s => s.delete(id));
// Kho tạm: âm thanh được ghi xuống máy mỗi 2 giây, app bị tắt đột ngột vẫn cứu lại được.
const px = store('ghiamai-parts', 'part', { autoIncrement: true });

// ---------- Cầu nối với ứng dụng iPhone ----------
const native = window.webkit?.messageHandlers?.recorder || null;
const nativeSend = (cmd, extra) => native.postMessage({ cmd, ...extra });
let nativeWait = {};
window.__native = (ev, d) => {
  if (ev === 'pcm') return onPcm(b64ToPcm(d), d);
  if (ev === 'interrupted') return warn('Có cuộc gọi hoặc ứng dụng khác đang chiếm micro. Ghi âm sẽ tự chạy tiếp khi xong.');
  if (ev === 'resumed') return warn('');
  if (ev === 'diskfull') return warn('Bộ nhớ iPhone đầy, không ghi thêm được. Hãy dừng để lưu phần đã ghi.');
  if (nativeWait[ev]) { nativeWait[ev](d); delete nativeWait[ev]; }
  if (ev === 'error' && nativeWait.fail) { nativeWait.fail(new Error(d)); delete nativeWait.fail; }
};
const nativeCall = (cmd, ev) => new Promise((res, rej) => { nativeWait[ev] = res; nativeWait.fail = rej; nativeSend(cmd); });

// ---------- Ghi âm ----------
let R = null; // phiên ghi hiện tại
const elapsed = () => R ? R.acc + (R.paused ? 0 : (Date.now() - R.t0) / 1000) : 0;
const warn = t => { $('recWarn').textContent = t; $('recWarn').classList.toggle('hidden', !t); };
function pickMime() { for (const m of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg']) if (window.MediaRecorder?.isTypeSupported?.(m)) return m; return ''; }
let wake;
async function lockWake() { try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch {} }

function onPcm(pcm, b64) {
  if (!R || R.paused) return;
  const v = rms(pcm);
  $('level').style.width = Math.min(100, Math.sqrt(v) * 220) + '%';
  if (v > 0.003) { R.heard = Date.now(); if (R.quiet) { R.quiet = false; warn(''); } }
  const silent = (Date.now() - R.heard) / 1000;
  if (silent > 45 && !R.quiet) { R.quiet = true; warn('45 giây qua không nghe thấy tiếng nói. Kiểm tra micro hoặc đặt máy gần người nói hơn.'); }
  if (S.auto && silent > S.auto * 60) { stopRec(); return; }
  if (R.live) R.live.push(b64 || pcmToB64(pcm));
}

async function webStart() {
  const wantSys = $('sysAudio').checked && !$('sysWrap').classList.contains('hidden');
  let sys = null;
  if (wantSys) {
    sys = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false }, systemAudio: 'include' });
    if (!sys.getAudioTracks().length) { sys.getTracks().forEach(t => t.stop()); throw new Error('Chưa bật chia sẻ âm thanh. Bấm Ghi âm lại, chọn thẻ hoặc màn hình rồi bật mục chia sẻ âm thanh.'); }
  }
  let mic;
  try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: wantSys, noiseSuppression: true, autoGainControl: true } }); }
  catch (e) { sys?.getTracks().forEach(t => t.stop()); throw e; }
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  await ctx.resume();
  const mix = ctx.createGain();
  ctx.createMediaStreamSource(mic).connect(mix);
  let out = mic;
  if (sys) {
    ctx.createMediaStreamSource(new MediaStream(sys.getAudioTracks())).connect(mix);
    const d = ctx.createMediaStreamDestination(); mix.connect(d); out = d.stream;
    sys.getAudioTracks()[0].onended = () => warn('Đã ngừng chia sẻ tiếng máy tính. Từ giờ chỉ còn thu tiếng micro.');
  }
  R.release = () => { [mic, sys].forEach(s => s?.getTracks().forEach(t => t.stop())); ctx.close().catch(() => {}); };
  const track = mic.getAudioTracks()[0];
  track.onmute = () => { if (R && !R.gapFrom) R.gapFrom = elapsed(); };
  track.onunmute = () => gapEnd();
  track.onended = () => { if (R && !R.stopping) { warn('Micro bị ngắt. Phần đã ghi được giữ lại.'); stopRec(); } };
  try { await tapPcm(ctx, mix, pcm => onPcm(pcm)); } catch { R.noTap = true; }
  // Giữ khoá để thẻ khác đang mở app không tưởng nhầm đây là bản ghi bị ngắt.
  navigator.locks?.request('dang-ghi', () => new Promise(res => { if (R) R.unlock = res; else res(); }));
  const mime = pickMime(), mr = new MediaRecorder(out, { ...(mime && { mimeType: mime }), audioBitsPerSecond: 48000 });
  R.ctx = ctx; R.mr = mr; R.chunks = [];
  await px('readwrite', s => s.clear());
  mr.ondataavailable = e => {
    if (!e.data.size) return;
    R?.chunks.push(e.data);
    px('readwrite', s => s.put(e.data)).catch(() => { if (R && !R.full) { R.full = true; warn('Bộ nhớ máy gần đầy, không lưu dự phòng được. Nên dừng và lưu bản ghi này.'); } });
    saveSession();
  };
  mr.start(2000);
}
function gapEnd() {
  if (!R || R.gapFrom == null) return;
  const a = R.gapFrom, b = elapsed(); R.gapFrom = null;
  if (b - a > 2) { R.gaps.push([a, b]); warn('Máy đã ngắt micro từ ' + fmt(a) + ' đến ' + fmt(b) + ', đoạn này không có tiếng. Giữ app mở khi ghi, hoặc dùng “Màn hình đen để bỏ túi”.'); }
}
function saveSession() {
  if (!R || native) return;
  localStorage.recSession = JSON.stringify({ created: R.created, mime: R.mr?.mimeType || '', dur: elapsed(), marks: R.marks, tpl: $('tpl').value, live: liveText() });
}

async function startRec() {
  if (R) return;
  warn(''); $('recState').textContent = 'Đang mở micro...';
  R = { created: Date.now(), acc: 0, t0: Date.now(), paused: false, marks: [], gaps: [], gapFrom: null, heard: Date.now() };
  $('btnRec').disabled = true;
  await recovered; warn('');
  try { if (native) await nativeCall('start', 'started'); else await webStart(); }
  catch (e) {
    R?.release?.(); R = null; $('recState').textContent = 'Sẵn sàng';
    warn(e.name === 'NotAllowedError' ? 'Chưa được phép dùng micro. Mở cài đặt của trình duyệt hoặc điện thoại, cho phép micro rồi thử lại.' : 'Không ghi âm được: ' + e.message);
    return;
  } finally { $('btnRec').disabled = false; }
  R.t0 = R.heard = Date.now();
  R.tick = setInterval(tickUi, 500); lockWake();
  $('btnRec').classList.add('recording'); $('btnRec').setAttribute('aria-label', 'Dừng'); $('recState').textContent = 'Đang ghi';
  ['btnPause', 'btnMark', 'btnStop'].forEach(b => $(b).disabled = false);
  $('sysAudio').disabled = true; $('btnPocket').classList.toggle('hidden', !!native || !isPhone);
  capClear(); capStart();
}
function tickUi() {
  $('timer').textContent = fmt(elapsed());
  if (!$('pocket').classList.contains('hidden')) { const e = $('pocketT'), t = Date.now() / 8000 | 0; e.textContent = '● ' + fmt(elapsed()) + ' · chạm 2 lần để mở'; e.style.left = 10 + (t * 7) % 25 + '%'; e.style.top = 10 + (t * 13) % 75 + '%'; }
}
function pauseRec() {
  if (!R) return;
  if (!R.paused) { R.acc = elapsed(); R.paused = true; native ? nativeSend('pause') : R.mr.pause(); capStop(); $('btnPause').textContent = 'Tiếp tục'; $('recState').textContent = 'Tạm dừng'; $('level').style.width = 0; }
  else { R.t0 = R.heard = Date.now(); R.paused = false; native ? nativeSend('resume') : R.mr.resume(); capStart(); $('btnPause').textContent = 'Tạm dừng'; $('recState').textContent = 'Đang ghi'; }
}
async function stopRec() {
  if (!R || R.stopping) return;
  const r = R; r.stopping = true; r.acc = elapsed(); r.paused = true;
  gapEnd(); clearInterval(r.tick); capStop(); wake?.release().catch(() => {}); wake = null; pocket(false);
  $('recState').textContent = 'Đang lưu...'; $('btnRec').disabled = true;
  ['btnPause', 'btnMark', 'btnStop'].forEach(b => $(b).disabled = true);
  try {
    let blob, file;
    if (native) { file = await nativeCall('stop', 'stopped'); blob = await (await fetch('rec/' + file)).blob(); blob = new Blob([blob], { type: 'audio/mp4' }); }
    else {
      await new Promise(res => { if (r.mr.state === 'inactive') return res(); r.mr.onstop = res; r.mr.stop(); });
      blob = new Blob(r.chunks, { type: (r.mr.mimeType || r.chunks[0]?.type || 'audio/mp4').split(';')[0] });
    }
    // chờ vài giây cho câu phụ đề cuối, nhưng không giữ người dùng nếu không bật phụ đề
    if (r.hadLive) await new Promise(z => setTimeout(z, 1500));
    await saveNew(blob, r.acc, r.marks, undefined, liveText(), { gaps: r.gaps, tpl: $('tpl').value });
    if (native) nativeSend('delete', { file }); else { await px('readwrite', s => s.clear()); delete localStorage.recSession; }
  } catch (e) { warn('Chưa lưu được bản ghi: ' + e.message + '. Đóng app rồi mở lại để khôi phục.'); }
  r.release?.(); r.unlock?.(); R = null;
  $('btnRec').classList.remove('recording'); $('btnRec').setAttribute('aria-label', 'Ghi âm'); $('btnRec').disabled = false; $('sysAudio').disabled = false;
  $('btnPause').textContent = 'Tạm dừng'; $('btnMark').textContent = 'Đánh dấu'; $('recState').textContent = 'Sẵn sàng'; $('timer').textContent = '00:00'; $('level').style.width = 0; $('btnPocket').classList.add('hidden');
}
async function recover() {
  if (!native && navigator.locks && (await navigator.locks.query()).held.some(l => l.name === 'dang-ghi')) return 0;
  if (native) {
    const files = JSON.parse(await nativeCall('list', 'files') || '[]');
    for (const f of files) { const b = await (await fetch('rec/' + f.name)).blob(); await saveNew(new Blob([b], { type: 'audio/mp4' }), f.dur, [], 'Khôi phục ' + new Date(f.created).toLocaleString('vi-VN'), '', { quiet: true }); nativeSend('delete', { file: f.name }); }
    return files.length;
  }
  const j = localStorage.recSession; if (!j) return 0;
  const m = JSON.parse(j), parts = await px('readonly', s => s.getAll());
  if (parts.length) await saveNew(new Blob(parts, { type: (m.mime || parts[0].type).split(';')[0] }), m.dur, m.marks, 'Khôi phục ' + new Date(m.created).toLocaleString('vi-VN'), m.live, { tpl: m.tpl, quiet: true });
  await px('readwrite', s => s.clear()); delete localStorage.recSession;
  return parts.length ? 1 : 0;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !R) return;
  if (!native) { lockWake(); R.ctx?.resume().catch(() => {}); }
});
addEventListener('beforeunload', e => { if (R && !native) e.preventDefault(); });

$('btnRec').onclick = () => R ? stopRec() : startRec();
$('btnPause').onclick = pauseRec; $('btnStop').onclick = stopRec;
$('btnMark').onclick = () => { R.marks.push(Math.floor(elapsed())); $('btnMark').textContent = 'Đánh dấu (' + R.marks.length + ')'; };

// Màn hình đen: iPhone chạy bằng trình duyệt sẽ ngắt micro khi khoá máy, nên giữ máy sáng nhưng tô đen.
const isPhone = /iPhone|iPad|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
let lastTap = 0;
function pocket(on) { $('pocket').classList.toggle('hidden', !on); if (on) tickUi(); }
$('btnPocket').onclick = () => pocket(true);
$('pocket').onpointerdown = () => { const n = Date.now(); if (n - lastTap < 400) pocket(false); lastTap = n; };

// ---------- Phụ đề ----------
let src = [], tgt = [], interim = '', pipWin = null;
function capClear() { src = []; tgt = []; interim = ''; capShow(); }
function addPiece(list, text, max) {
  // Ghép các mẩu chữ thành câu; ngắt khi hết câu, quá dài, hoặc người nói nghỉ.
  let cur = list[list.length - 1]; const now = Date.now();
  if (!cur || cur.done || now - cur.at > 4000) { text = text.trimStart(); if (!text) return; cur = { t: fmt(elapsed()), s: '' }; list.push(cur); }
  cur.s += text; cur.at = now;
  if (/[。？！?!]\s*$|[^\d]\.\s*$/.test(cur.s) || cur.s.length > max) cur.done = true;
}
function paint(el, list, tail) {
  const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  const L = list.slice(-40).map(x => x.s).concat(tail ? [tail] : []);
  el.innerHTML = L.map((s, i) => '<p' + (i === L.length - 1 ? ' class="now"' : '') + '>' + esc(s) + '</p>').join('');
  if (near || L.length < 4) el.scrollTop = el.scrollHeight;
}
let painting = false;
function capShow() { if (painting) return; painting = true; setTimeout(() => { painting = false; paint($c('capSrc'), src, interim); paint($c('capTgt'), tgt, ''); }, 60); }
const $c = id => document.getElementById(id) || pipWin?.document.getElementById(id);
const liveNote = t => { $('liveNote').textContent = t; };
function liveText() {
  return src.map(x => ({ ...x, k: 0 })).concat(tgt.map(x => ({ ...x, k: 1 }))).sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : a.k - b.k)
    .map(x => (x.k ? '    → ' : '[' + x.t + '] ') + x.s).join('\n');
}
function capStart() {
  capStop(); capUi();
  if (!R || R.paused || !S.cap) return;
  if (!S.key) return liveNote('Chưa có khoá API Gemini nên chưa hiện được phụ đề. Âm thanh vẫn được ghi.');
  if (R.noTap) return srStart();
  const fast = S.tr && S.engine === 'fast' && S.src !== 'vi-VN';
  R.hadLive = true;
  R.live = new LiveCaption({ key: S.key, translate: fast, lang: S.src, terms: S.terms }, {
    onSource(t, isInterim) {
      if (isInterim) { interim = t; return capShow(); }
      interim = '';
      if (fast) addPiece(src, t, 90); else { const o = { t: fmt(elapsed()), s: t.trim(), done: true }; if (!o.s) return; src.push(o); trQueue(o); }
      capShow();
    },
    onTarget(t) { addPiece(tgt, t, 180); capShow(); },
    onVoice(b) { if (S.voice) speak(b); },
    onState(s, d) {
      if (s === 'ready') liveNote('');
      if (s === 'connecting') liveNote('Đang bật phụ đề...');
      if (s === 'reconnecting') liveNote('Mạng chập chờn, đang nối lại phụ đề. Âm thanh vẫn được ghi.');
      if (s === 'failed') { if (R) R.live = null; if (SR && !native) srStart(); else liveNote('Không bật được phụ đề' + (d ? ' (' + d.slice(0, 120) + ')' : '') + '. Âm thanh vẫn được ghi, văn bản đầy đủ sẽ có sau khi dừng.'); }
    },
  });
  R.live.start();
}
function capStop() { if (R?.live) { R.live.stop(); R.live = null; } srStop(); hush(); }
function capUi() {
  $('capOn').checked = S.cap; $('capVi').checked = S.tr; $('capVi').disabled = !S.cap;
  $c('cap').classList.toggle('one', !S.tr || S.src === 'vi-VN'); $c('cap').style.setProperty('--fs', (localStorage.capSize || 22) + 'px');
  $('screenNote').textContent = native ? 'Tắt màn hình vẫn ghi âm bình thường.' : isPhone ? 'Bản web: đừng khoá máy hoặc chuyển app khi đang ghi. Muốn bỏ túi, dùng nút “Màn hình đen để bỏ túi” hiện ra khi ghi.' : '';
}
$('capOn').onchange = () => { localStorage.cap = $('capOn').checked ? '1' : '0'; liveNote(''); capStart(); };
$('capVi').onchange = () => { localStorage.liveTr = $('capVi').checked ? '1' : '0'; capStart(); };
const capSize = d => { localStorage.capSize = Math.min(56, Math.max(16, +(localStorage.capSize || 22) + d)); capUi(); capShow(); };
$('capSmaller').onclick = () => capSize(-3); $('capBigger').onclick = () => capSize(3);
$('capFull').onclick = () => { const c = $c('cap'); if (c.requestFullscreen) c.requestFullscreen().catch(() => c.classList.add('full')); else c.classList.add('full'); };
$('cap').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); $('cap')?.classList.remove('full'); };
if ('documentPictureInPicture' in window) {
  $('capPip').classList.remove('hidden');
  $('capPip').onclick = async () => {
    if (pipWin) return pipWin.close();
    const cap = $('cap'), home = cap.parentNode, next = cap.nextSibling;
    pipWin = await documentPictureInPicture.requestWindow({ width: 640, height: 260 });
    const l = pipWin.document.createElement('link'); l.rel = 'stylesheet'; l.href = new URL('style.css?v=5', location.href); pipWin.document.head.append(l);
    cap.classList.add('full'); pipWin.document.body.append(cap); capShow();
    pipWin.addEventListener('pagehide', () => { cap.classList.remove('full'); home.insertBefore(cap, next); pipWin = null; capShow(); });
  };
}
// Đọc bản dịch
let vCtx, vAt = 0;
function speak(b64) {
  vCtx ||= new (window.AudioContext || window.webkitAudioContext)();
  const p = b64ToPcm(b64); if (!p.length) return;
  const buf = vCtx.createBuffer(1, p.length, 24000), ch = buf.getChannelData(0); for (let i = 0; i < p.length; i++) ch[i] = p[i] / 32768;
  const n = vCtx.createBufferSource(); n.buffer = buf; n.connect(vCtx.destination); vAt = Math.max(vAt, vCtx.currentTime + 0.1); n.start(vAt); vAt += buf.duration;
}
function hush() { vCtx?.close().catch(() => {}); vCtx = null; vAt = 0; }
// Dự phòng: nhận giọng có sẵn của trình duyệt
const SR = window.SpeechRecognition || window.webkitSpeechRecognition; let sr;
function srStart() {
  if (!SR) return liveNote('Máy này không hiện được phụ đề. Âm thanh vẫn được ghi.');
  liveNote('Đang dùng phụ đề dự phòng của trình duyệt, độ chính xác thấp hơn.');
  R.srOn = true;
  try {
    sr = new SR(); sr.lang = S.src; sr.continuous = sr.interimResults = true;
    sr.onresult = e => { interim = ''; for (let i = e.resultIndex; i < e.results.length; i++) { const r = e.results[i], x = r[0].transcript.trim(); if (r.isFinal) { if (x) { const o = { t: fmt(elapsed()), s: x, done: true }; src.push(o); trQueue(o); } } else interim += x; } capShow(); };
    sr.onerror = e => { if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error)) { if (R) R.srOn = false; liveNote('Không hiện được phụ đề trên máy này. Âm thanh vẫn được ghi.'); } };
    sr.onend = () => { if (R?.srOn && !R.paused) setTimeout(() => { try { if (R?.srOn) sr.start(); } catch {} }, 250); };
    sr.start();
  } catch { liveNote('Không hiện được phụ đề trên máy này. Âm thanh vẫn được ghi.'); }
}
function srStop() { if (R) R.srOn = false; try { sr?.stop(); } catch {} sr = null; }
// Dịch theo câu (chế độ tiết kiệm và dự phòng)
let trPend = [], trBusy = false, trTimer = null;
function trQueue(o) { if (!S.tr || !S.key || S.src === 'vi-VN') return; trPend.push(o); trTimer ||= setTimeout(trRun, 2500); }
async function trRun() {
  trTimer = null; if (trBusy || !trPend.length) return;
  const b = trPend.splice(0); trBusy = true;
  try { const ls = await translateLines(b.map(x => x.s)); b.forEach((x, i) => { if (ls[i]) tgt.push({ t: x.t, s: ls[i], done: true }); }); capShow(); }
  catch (e) { liveNote('Chưa dịch được: ' + e.message.slice(0, 120)); }
  finally { trBusy = false; if (trPend.length) trTimer ||= setTimeout(trRun, 2500); }
}
async function translateLines(lines) {
  const out = await gen([{ text: 'Dịch từng dòng sau sang tiếng Việt tự nhiên. Giữ nguyên số thứ tự ở đầu dòng, mỗi dòng gốc đúng một dòng dịch, không thêm gì khác.' + termsHint() + '\n\n' + lines.map((s, i) => (i + 1) + '. ' + s).join('\n') }]);
  const r = []; for (const l of out.split('\n')) { const m = l.match(/^\s*(\d+)[.)、:]\s*(.+)$/); if (m) r[m[1] - 1] = m[2].trim(); }
  return r;
}

// ---------- Nhập file, lưu ----------
const guessType = n => ({ m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mp3', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg', webm: 'audio/webm', flac: 'audio/flac' }[n.split('.').pop().toLowerCase()] || 'audio/mp4');
function durationOf(blob) {
  return new Promise(res => {
    const a = new Audio(), u = URL.createObjectURL(blob), end = v => { clearTimeout(t); URL.revokeObjectURL(u); res(v); };
    const t = setTimeout(() => end(0), 8000);
    a.onloadedmetadata = () => end(isFinite(a.duration) ? a.duration : 0); a.onerror = () => end(0); a.src = u;
  });
}
$('fileIn').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const b = new Blob([f], { type: f.type || guessType(f.name) });
  await saveNew(b, await durationOf(b), [], f.name.replace(/\.[^.]+$/, '')); e.target.value = '';
};
async function saveNew(blob, dur, marks, title, live, o = {}) {
  const d = new Date(); let id = d.getTime(); while (await dbGet(String(id))) id++;
  const r = { id: String(id), title: title || 'Ghi âm ' + d.toLocaleString('vi-VN'), created: id, dur, marks: marks || [], tpl: o.tpl || $('tpl').value, gaps: o.gaps || [], audio: blob, transcript: '', summary: '', qa: [], live: live || '' };
  await dbPut(r); render();
  if (!o.quiet) { openDetail(r.id); process(r.id); }
}

// ---------- Gemini ----------
const TPL = { meeting: 'cuộc họp', kaigo: 'buổi họp bàn giao trong viện dưỡng lão (申し送り, kaigo): chú ý tình trạng từng người được chăm sóc, thuốc, ăn uống, bài tiết, ngã, việc cần theo dõi', interview: 'buổi phỏng vấn', lecture: 'bài giảng' };
const LANG = { vi: 'tiếng Việt', ja: 'tiếng Nhật', both: 'tiếng Việt, sau đó lặp lại toàn bộ bằng tiếng Nhật' };
const termsHint = () => S.terms.length ? '\nCác tên riêng và từ chuyên môn có thể xuất hiện, hãy viết đúng như sau: ' + S.terms.join(', ') + '.' : '';
const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
async function audioPart(blob, reuse) {
  const mime = blob.type || 'audio/mp4';
  if (!reuse && blob.size < 14e6) return { inline_data: { mime_type: mime, data: await b64(blob) } };
  const st = await fetch(API + '/upload/v1beta/files', { method: 'POST', headers: { 'x-goog-api-key': S.key, 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': blob.size, 'X-Goog-Upload-Header-Content-Type': mime, 'Content-Type': 'application/json' }, body: JSON.stringify({ file: { display_name: 'rec' } }) });
  if (!st.ok) throw new Error('Tải file lên bị lỗi: ' + (await st.text()).slice(0, 200));
  const up = await fetch(st.headers.get('x-goog-upload-url'), { method: 'POST', headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: blob });
  if (!up.ok) throw new Error('Tải file lên bị lỗi ' + up.status);
  let f = (await up.json()).file;
  while (f.state === 'PROCESSING') { await new Promise(r => setTimeout(r, 3000)); f = await (await fetch(API + '/v1beta/' + f.name, { headers: { 'x-goog-api-key': S.key } })).json(); }
  if (f.state === 'FAILED') throw new Error('Google không xử lý được file');
  return { file_data: { mime_type: f.mimeType || mime, file_uri: f.uri } };
}
async function pickModel() {
  const j = await (await fetch(API + '/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': S.key } })).json();
  const ms = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace('models/', '')).filter(n => /^gemini-[\d.]+-flash$/.test(n));
  return ms.sort((a, b) => parseFloat(b.slice(7)) - parseFloat(a.slice(7)))[0];
}
async function gen(parts, tries = 0) {
  if (!S.key) throw new Error('Chưa có khoá API. Vào Cài đặt để nhập.');
  const r = await fetch(API + '/v1beta/models/' + S.model + ':generateContent', { method: 'POST', headers: { 'x-goog-api-key': S.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts }] }) });
  const j = await r.json().catch(() => ({})), msg = j.error?.message || '';
  if (!r.ok) {
    if (tries < 1 && (r.status === 404 || /no longer available|not found|not supported/i.test(msg))) { const m = await pickModel().catch(() => null); if (m && m !== S.model) { localStorage.model = m; return gen(parts, tries + 1); } }
    if (tries < 3 && [500, 502, 503].includes(r.status)) { await new Promise(z => setTimeout(z, 2000 * 2 ** tries)); return gen(parts, tries + 1); }
    if (r.status === 429) throw new Error('Đã hết hạn mức của khoá Gemini, thử lại sau. ' + msg.slice(0, 120));
    throw new Error(msg || 'mã ' + r.status);
  }
  const c = j.candidates?.[0];
  if (c?.finishReason === 'MAX_TOKENS') throw new Error('Câu trả lời quá dài nên bị cắt');
  const t = (c?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  if (!t) throw new Error('Google trả về nội dung trống' + (c?.finishReason ? ' (' + c.finishReason + ')' : ''));
  return t;
}
const WINDOW = 15 * 60; // chép từng khúc 15 phút để họp dài không bị cụt chữ
async function process(id) {
  if (statuses[id]?.startsWith('Đang')) return;
  const r = await dbGet(id);
  try {
    setStatus(id, 'Đang gửi âm thanh...');
    const n = r.dur > WINDOW * 1.3 ? Math.ceil(r.dur / WINDOW) : 1, ap = await audioPart(r.audio, n > 1);
    const texts = [];
    for (let i = 0; i < n; i++) {
      setStatus(id, 'Đang chép lời' + (n > 1 ? ' (phần ' + (i + 1) + '/' + n + ')' : '') + '...');
      const range = n > 1 ? `\nChỉ chép đoạn từ ${fmt(i * WINDOW)} đến ${i === n - 1 ? 'hết' : fmt((i + 1) * WINDOW)}. Mốc thời gian vẫn tính từ đầu file.` : '';
      texts.push(await gen([ap, { text: `Đây là bản ghi âm một ${TPL[r.tpl]}.
Chép lại nguyên văn lời nói bằng ngôn ngữ gốc (thường là tiếng Nhật), kể cả khi người nói đổi ngôn ngữ giữa chừng. Mỗi lượt nói một dòng, đúng dạng:
[mm:ss] 話者1: nội dung
Số phút có thể lớn hơn 60. Dùng cùng một số cho cùng một giọng. Chỗ nghe không rõ ghi (?) ngay sau từ đó. Không đoán, không tóm tắt, không thêm lời dẫn. Nếu không có tiếng nói, chỉ trả về: (không có tiếng nói)${range}${termsHint()}` + (i ? '\nCác dòng cuối của phần trước, để giữ đúng số người nói:\n' + texts[i - 1].trim().split('\n').slice(-12).join('\n') : '') }]));
    }
    r.transcript = texts.map(t => t.trim()).join('\n'); r.trans = null;
    setStatus(id, 'Đang tóm tắt...');
    const mk = r.marks.length ? '\nNgười dùng đánh dấu quan trọng tại: ' + r.marks.map(fmt).join(', ') + '. Chú ý nội dung quanh các mốc này.' : '';
    r.summary = (await gen([{ text: `Dưới đây là bản chép lời một ${TPL[r.tpl]}. Viết biên bản bằng ${LANG[S.lang]}, gồm các mục:
## Tóm tắt
## Đã chốt
## Mới đề xuất, chưa chốt
## Việc cần làm (ai, việc gì, hạn)
## Cần kiểm tra lại (tên, con số, ngày tháng nghe không chắc)
Quy tắc: mỗi gạch đầu dòng kết thúc bằng mốc [mm:ss] lấy từ bản chép lời làm căn cứ. Chỉ xếp vào "Đã chốt" khi có người đồng ý rõ ràng; câu như 検討します hoặc 持ち帰ります là chưa chốt. Không bịa. Mục nào không có thì ghi "Không có".${mk}${termsHint()}

BẢN CHÉP LỜI:
${r.transcript}` }])).trim();
    await merge(r, ['transcript', 'summary', 'trans']); setStatus(id, '');
  } catch (e) {
    if (r.transcript) await merge(r, ['transcript', 'trans']);
    setStatus(id, 'Lỗi: ' + e.message + '. Âm thanh vẫn còn, bấm “Xử lý lại”.');
  }
  render(); if (cur === id) fill(await dbGet(id));
}
// Chỉ ghi đè các trường vừa tạo, để không mất tên người dùng sửa trong lúc chờ.
async function merge(r, keys) { const o = await dbGet(r.id); if (!o) return; keys.forEach(k => o[k] = r[k]); await dbPut(o); }

// ---------- Giao diện ----------
let cur = null, statuses = {}, url;
function setStatus(id, t) { statuses[id] = t; if (cur === id) $('dStatus').textContent = t; render(); }
async function render() {
  const q = $('search').value.toLowerCase(), all = (await dbAll()).sort((a, b) => b.created - a.created);
  const hit = all.filter(r => !q || (r.title + r.transcript + r.summary).toLowerCase().includes(q));
  $('list').innerHTML = hit.map(r => `<li><button data-id="${esc(r.id)}"><b>${esc(r.title)}</b><small>${new Date(r.created).toLocaleString('vi-VN')}${r.dur ? ' · ' + fmt(r.dur) : ''}${statuses[r.id] ? ' · ' + esc(statuses[r.id].slice(0, 34)) : r.summary ? ' · Đã tóm tắt' : ' · Chưa tóm tắt'}</small></button></li>`).join('')
    || `<li class="small">${all.length ? 'Không tìm thấy bản ghi nào.' : 'Chưa có bản ghi. Bấm nút đỏ để ghi cuộc họp đầu tiên.'}</li>`;
}
$('list').onclick = e => { const b = e.target.closest('button'); if (b) openDetail(b.dataset.id); };
$('search').oninput = render;
async function openDetail(id) {
  cur = id; const r = await dbGet(id); if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(r.audio); $('dAudio').src = url; fill(r); showTab('summary'); if (!$('detail').open) $('detail').showModal();
}
const secs = t => t.split(':').reduce((a, b) => a * 60 + +b, 0);
const withTs = h => h.replace(/\[((?:\d{1,2}:)?\d{1,3}:\d{2})\]/g, (_, t) => `<button class="ts" data-s="${secs(t)}">${t}</button>`);
function md(t) {
  let h = '', ul = false; const inl = s => withTs(esc(s)).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  for (const l of t.split('\n')) {
    const b = l.match(/^\s*[-*•]\s+(.*)/); if (b) { if (!ul) h += '<ul>'; ul = true; h += '<li>' + inl(b[1]) + '</li>'; continue; }
    if (ul) { h += '</ul>'; ul = false; }
    const x = l.match(/^#+\s*(.*)/); if (x) h += '<h3>' + inl(x[1]) + '</h3>'; else if (l.trim()) h += '<p>' + inl(l) + '</p>';
  }
  return h + (ul ? '</ul>' : '');
}
let curLines = [];
function fill(r) {
  $('dTitle').value = r.title; $('dStatus').textContent = statuses[r.id] || '';
  const gaps = (r.gaps || []).length ? '<p class="warn">Mất tiếng: ' + r.gaps.map(g => fmt(g[0]) + '–' + fmt(g[1])).join(', ') + '</p>' : '';
  $('tab-summary').innerHTML = gaps + (r.summary ? md(r.summary) : '<p class="small">Chưa có tóm tắt.</p>');
  curLines = r.transcript.split('\n').filter(s => s.trim());
  $('lines').innerHTML = curLines.map((l, i) => { const m = l.match(/^\s*\[((?:\d{1,2}:)?\d{1,3}:\d{2})\]/); return `<div class="ln"${m ? ` data-s="${secs(m[1])}"` : ''}>${withTs(esc(l))}${r.trans?.[i] ? `<span class="v">${esc(r.trans[i])}</span>` : ''}</div>`; }).join('') || '<p class="small">Chưa có văn bản.</p>';
  const spk = [...new Set(curLines.map(l => l.match(/^\s*\[[\d:]+\]\s*([^:：]{1,30})[:：]/)?.[1].trim()).filter(Boolean))];
  $('dSpk').innerHTML = spk.map(s => `<button class="spk" data-n="${esc(s)}" title="Đổi tên">${esc(s)}</button>`).join('');
  $('dTrans').classList.toggle('hidden', !r.transcript);
  $('tab-live').textContent = r.live || 'Không có phụ đề.';
  $('dMarks').innerHTML = r.marks.map(s => `<button class="mark" data-s="${Math.max(0, s - 5)}">Đánh dấu ${fmt(s)}</button>`).join('');
  $('answers').innerHTML = ''; (r.qa || []).forEach(x => addQA(x.q, x.a));
}
$('detail').addEventListener('click', e => {
  const t = e.target.closest('button[data-s]'); if (t) { $('dAudio').currentTime = +t.dataset.s; $('dAudio').play().catch(() => {}); }
  const s = e.target.closest('.spk'); if (s) renameSpk(s.dataset.n);
});
$('dAudio').ontimeupdate = () => {
  if ($('tab-transcript').classList.contains('hidden')) return;
  const t = $('dAudio').currentTime; let on = null; for (const l of $('lines').children) if (l.dataset.s != null && +l.dataset.s <= t) on = l;
  const old = $('lines').querySelector('.on'); if (on === old) return; old?.classList.remove('on'); on?.classList.add('on'); if (!$('dAudio').paused) on?.scrollIntoView({ block: 'nearest' });
};
async function renameSpk(old) {
  const id = cur, name = (prompt('Đổi “' + old + '” thành tên:', old) || '').replace(/[:：\n]/g, ' ').trim(); if (!name || name === old) return;
  const r = await dbGet(id), re = new RegExp(old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?!\\d)', 'g');
  r.transcript = r.transcript.replace(re, () => name); r.summary = r.summary.replace(re, () => name); if (r.trans) r.trans = r.trans.map(x => x && x.replace(re, () => name));
  await dbPut(r); fill(r); render();
}
$('dTrans').onclick = async () => {
  const id = cur, b = $('dTrans'); b.disabled = true;
  try {
    const r = await dbGet(id), L = r.transcript.split('\n').filter(s => s.trim()), body = L.map(l => l.replace(/^\s*\[[\d:]+\]\s*(?:[^:：]{1,30}[:：])?\s*/, '')); r.trans = [];
    for (let i = 0; i < L.length; i += 50) { b.textContent = 'Đang dịch ' + Math.round(i / L.length * 100) + '%'; const o = await translateLines(body.slice(i, i + 50)); for (let k = 0; k < Math.min(50, L.length - i); k++) r.trans[i + k] = o[k] || ''; await merge(r, ['trans']); if (cur === id) fill(await dbGet(id)); }
  } catch (e) { alert('Chưa dịch được: ' + e.message); }
  b.disabled = false; b.textContent = 'Dịch toàn bộ sang tiếng Việt';
};
function addQA(q, a) { const d = document.createElement('div'); d.innerHTML = '<h3></h3>' + md(a); d.firstChild.textContent = q; $('answers').prepend(d); }
function showTab(t) { document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === t)); ['summary', 'transcript', 'live', 'ask'].forEach(x => $('tab-' + x).classList.toggle('hidden', x !== t)); }
document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => showTab(b.dataset.t));
$('detail').onclose = () => { cur = null; $('dAudio').pause(); };
$('dClose').onclick = () => $('detail').close();
$('dTitle').onchange = async () => { const r = await dbGet(cur); r.title = $('dTitle').value || r.title; await dbPut(r); render(); };
$('dRedo').onclick = () => process(cur);
$('dDel').onclick = async () => { if (!confirm('Xoá bản ghi này? Âm thanh và văn bản sẽ mất hẳn.')) return; await dbDel(cur); $('detail').close(); render(); };
async function asText() { const r = await dbGet(cur), L = r.transcript.split('\n').filter(s => s.trim()); return r.title + '\n\n【TÓM TẮT】\n' + r.summary + '\n\n【VĂN BẢN】\n' + L.map((l, i) => l + (r.trans?.[i] ? '\n    → ' + r.trans[i] : '')).join('\n'); }
$('dCopy').onclick = async () => { const t = await asText(); try { if (native) nativeSend('copy', { text: t }); else await navigator.clipboard.writeText(t); $('dStatus').textContent = 'Đã sao chép.'; } catch { alert('Không sao chép được'); } };
$('dShare').onclick = async () => { const t = await asText(); if (native) nativeSend('share', { text: t }); else if (navigator.share) navigator.share({ title: $('dTitle').value, text: t }).catch(() => {}); else $('dCopy').onclick(); };
$('dExport').onclick = async () => { const t = await asText(); if (native) return nativeSend('share', { text: t, name: $('dTitle').value }); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([t], { type: 'text/plain' })); a.download = $('dTitle').value.replace(/[\\/:*?"<>|]/g, '-') + '.txt'; a.click(); };
$('btnAsk').onclick = async () => {
  const q = $('q').value.trim(), id = cur; if (!q) return; const r = await dbGet(id); if (!r.transcript) return alert('Chưa có văn bản để hỏi.'); $('btnAsk').disabled = true;
  try { const a = await gen([{ text: 'Dựa vào bản ghi sau, trả lời bằng tiếng Việt (trừ khi được hỏi bằng ngôn ngữ khác). Kèm mốc [mm:ss] làm căn cứ. Nếu bản ghi không có thông tin thì nói rõ.\n\nBẢN GHI:\n' + r.transcript + '\n\nCÂU HỎI: ' + q }]); r.qa = (r.qa || []).concat({ q, a }); await merge(r, ['qa']); if (cur === id) addQA(q, a); $('q').value = ''; }
  catch (e) { alert('Lỗi: ' + e.message); } $('btnAsk').disabled = false;
};
// Cài đặt
function openSettings() { $('sKey').value = S.key; $('sLang').value = S.lang; $('sModel').value = S.model; $('sSr').value = S.src; $('sEngine').value = S.engine; $('sVoice').checked = S.voice; $('sTerms').value = localStorage.terms || ''; $('sAuto').value = S.auto; $('settings').showModal(); }
$('btnSettings').onclick = openSettings;
$('sSave').onclick = () => {
  Object.assign(localStorage, { key_gemini: $('sKey').value.trim(), lang: $('sLang').value, srLang: $('sSr').value, engine: $('sEngine').value, voice: $('sVoice').checked ? '1' : '0', terms: $('sTerms').value, autoStop: $('sAuto').value, model: $('sModel').value.trim() || DEFAULT_MODEL });
  $('settings').close(); capUi(); if (R) capStart();
};
$('sClose').onclick = () => $('settings').close();
// Khởi động
if (!native && !isPhone && navigator.mediaDevices?.getDisplayMedia) $('sysWrap').classList.remove('hidden');
navigator.storage?.persist?.();
if (!native && 'serviceWorker' in navigator) {
  const had = !!navigator.serviceWorker.controller; let rl = false;
  // Có bản mới thì tải lại trang, nhưng không bao giờ giữa lúc đang ghi.
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && !rl && !R) { rl = true; location.reload(); } });
  navigator.serviceWorker.register('sw.js?v=5', { updateViaCache: 'none' }).then(reg => { reg.update().catch(() => {}); document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !R) reg.update().catch(() => {}); }); }).catch(() => {});
}
capUi(); render();
const recovered = recover().then(n => { if (n) warn('Đã khôi phục ' + n + ' bản ghi bị ngắt lần trước. Mở trong danh sách và bấm “Xử lý lại” để tóm tắt.'); }).catch(e => warn('Chưa khôi phục được bản ghi lần trước: ' + e.message));
if (!S.key) setTimeout(openSettings, 300);
