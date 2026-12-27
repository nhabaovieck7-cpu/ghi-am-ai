'use strict';
// Phụ đề trực tiếp qua Gemini Live API.
// - Chép chữ: gemini-transcribe-live-1, phần dịch do translate.js lo (chính xác hơn vì có ngữ cảnh)
// - Dịch tức thì: gemini-4-live-translate (chữ gốc và chữ dịch cùng lúc)
// Kết nối chép chữ chỉ sống khoảng 10 phút, nên cứ 8,5 phút mở kết nối mới rồi mới đóng cái cũ.
class LiveCaption {
  static URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  static ROTATE_MS = 8.5 * 60000; // bản dịch tức thì giữ được 60 phút
  static MAX_QUEUE = 300; // 30 giây âm thanh, đủ qua một lần rớt mạng ngắn

  // cb: onSource(text, isInterim), onTarget(text), onVoice(base64), onState(state, detail)
  constructor(opt, cb) {
    this.opt = opt; this.cb = cb;
    this.queue = []; this.ws = null; this.stopped = false; this.fails = 0; this.shape = 0;
  }

  // Các cách khai báo, thử lần lượt: mô hình mới trước, bản cũ làm dự phòng.
  variants() {
    const o = this.opt;
    if (!o.translate) {
      const tr = { languageCodes: o.lang ? [o.lang] : [] };
      if (o.terms.length) tr.customVocabulary = o.terms.slice(0, 100);
      return ['gemini-transcribe-live-1', 'gemini-3.5-transcribe-live'].map(m => ({ model: 'models/' + m, generationConfig: { responseModalities: ['TEXT'] }, inputAudioTranscription: tr }));
    }
    const gen = { responseModalities: ['AUDIO'], translationConfig: { targetLanguageCode: 'vi' } }, text = { inputAudioTranscription: {}, outputAudioTranscription: {} };
    return [
      { model: 'models/gemini-4-live-translate', generationConfig: gen, ...text },
      { model: 'models/gemini-3.5-live-translate-preview', generationConfig: { ...gen, ...text } },
    ];
  }
  setup() { const v = this.variants(); return { setup: v[this.shape % v.length] }; }

  start() { this.cb.onState('connecting'); this.open(); }

  open() {
    if (this.stopped) return;
    clearTimeout(this.retry);
    const ws = new WebSocket(LiveCaption.URL + '?key=' + encodeURIComponent(this.opt.key));
    ws.binaryType = 'arraybuffer';
    this.next = ws;
    let ready = false;
    ws.onopen = () => ws.send(JSON.stringify(this.setup()));
    ws.onmessage = e => {
      let m;
      try { m = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data)); } catch { return; }
      if (m.setupComplete) {
        ready = true;
        const old = this.ws;
        this.ws = ws; this.next = null; this.fails = 0;
        if (old) this.retire(old);
        this.queue.splice(0).forEach(c => this.sendTo(ws, c));
        clearTimeout(this.rot);
        this.rot = setTimeout(() => this.open(), this.opt.translate ? 50 * 60000 : LiveCaption.ROTATE_MS);
        this.cb.onState('ready');
        return;
      }
      if (m.goAway && this.ws === ws && !this.next) this.open();
      const c = m.serverContent;
      if (!c || this.closed) return;
      if (c.interimInputTranscription?.text) this.cb.onSource(c.interimInputTranscription.text, true);
      if (c.inputTranscription?.text) this.cb.onSource(c.inputTranscription.text, false);
      if (c.outputTranscription?.text) this.cb.onTarget(c.outputTranscription.text);
      for (const p of c.modelTurn?.parts || []) if (p.inlineData?.data) this.cb.onVoice(p.inlineData.data);
    };
    ws.onclose = e => {
      if (ws.retired || this.stopped) return;
      if (this.ws === ws) this.ws = null;
      if (this.next === ws) this.next = null;
      if (!ready) {
        this.fails++;
        if (e.code !== 1006) this.shape++; // 1006 là lỗi mạng, không phải do mô hình
        // Sai khoá, hết hạn mức hoặc bị từ chối nhiều lần: báo lên để chuyển cách khác.
        if (this.fails >= 4 && navigator.onLine !== false) { this.stop(); this.cb.onState('failed', e.reason || ''); return; }
      }
      if (this.ws || this.next) return;
      this.cb.onState('reconnecting', e.reason || '');
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.open(), Math.min(500 * 2 ** this.fails, 8000));
    };
  }

  retire(ws) {
    ws.retired = true;
    try { ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch {}
    setTimeout(() => ws.close(), 4000); // chờ câu cuối về nốt
  }

  sendTo(ws, b64) { ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } } })); }

  push(b64) {
    if (this.stopped) return;
    if (this.ws && this.ws.readyState === 1) return this.sendTo(this.ws, b64);
    this.queue.push(b64);
    if (this.queue.length > LiveCaption.MAX_QUEUE) this.queue.shift();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.rot); clearTimeout(this.retry);
    if (this.next) { this.next.retired = true; this.next.close(); }
    if (this.ws) this.retire(this.ws);
    setTimeout(() => { this.closed = true; }, 4000);
  }
}

// Đổi micro của trình duyệt thành PCM 16 kHz, mỗi gói 100 ms.
const PCM_WORKLET = `registerProcessor('pcm16k', class extends AudioWorkletProcessor {
  constructor() { super(); this.pos = 0; this.sum = 0; this.n = 0; this.out = new Int16Array(1600); this.k = 0; }
  process(inputs) {
    const ch = inputs[0]; if (!ch || !ch.length) return true;
    const step = sampleRate / 16000;
    for (let i = 0; i < ch[0].length; i++) {
      let v = 0; for (const c of ch) v += c[i]; v /= ch.length;
      this.sum += v; this.n++; this.pos++;
      if (this.pos >= step) {
        this.pos -= step;
        const s = Math.max(-1, Math.min(1, this.sum / this.n)); this.sum = 0; this.n = 0;
        this.out[this.k++] = s * 32767;
        if (this.k === 1600) { this.port.postMessage(this.out.buffer, [this.out.buffer]); this.out = new Int16Array(1600); this.k = 0; }
      }
    }
    return true;
  }
});`;
async function tapPcm(ctx, node, onPcm) {
  const u = URL.createObjectURL(new Blob([PCM_WORKLET], { type: 'text/javascript' }));
  await ctx.audioWorklet.addModule(u); URL.revokeObjectURL(u);
  const w = new AudioWorkletNode(ctx, 'pcm16k', { numberOfOutputs: 1 });
  w.port.onmessage = e => onPcm(new Int16Array(e.data));
  node.connect(w); w.connect(ctx.destination); // đầu ra im lặng, chỉ để trình duyệt chịu chạy
  return w;
}
function pcmToB64(pcm) {
  const b = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength); let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return btoa(s);
}
function b64ToPcm(b64) {
  const s = atob(b64), b = new Uint8Array(s.length & ~1);
  for (let i = 0; i < b.length; i++) b[i] = s.charCodeAt(i);
  return new Int16Array(b.buffer);
}
const rms = pcm => { let s = 0; for (const v of pcm) s += v * v; return Math.sqrt(s / (pcm.length || 1)) / 32768; };

// Gói PCM 16 kHz thành file WAV.
function pcmToWav(chunks) {
  const n = chunks.reduce((a, c) => a + c.length, 0), h = new DataView(new ArrayBuffer(44)), w = (o, t) => [...t].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); h.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, 16000, true); h.setUint32(28, 32000, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, n * 2, true);
  return new Blob([h.buffer, ...chunks], { type: 'audio/wav' });
}
