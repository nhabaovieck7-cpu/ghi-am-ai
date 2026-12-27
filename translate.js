'use strict';
// Dịch phụ đề theo ngữ cảnh. Mỗi câu được dịch cùng các câu trước đó, chữ dịch hiện dần khi mô hình viết.
// Câu đang nói dở được dịch tạm; sau đó cứ vài câu lại soát một lượt để sửa chỗ nghe nhầm và dịch lệch.
class CaptionTranslator {
  // cb: stream(prompt, {model, fast, json}, onText) -> Promise<string>, changed(), throttled(), error(msg)
  constructor(terms, cb) { this.terms = terms; this.cb = cb; this.pairs = []; this.queue = []; this.draft = ''; this.lastDraft = ''; this.gap = 0; this.limited = 0; this.sinceReview = 0; this.stopped = false; }

  add(src) { this.draft = ''; this.lastDraft = ''; this.queue.push(src); this.pump(); }
  // Chữ đang nghe dở. Chỉ dịch tạm khi đã đủ dài và đang không bị giới hạn lượt gọi.
  interim(text) { if (this.limited || text.length < 16 || Math.abs(text.length - this.lastDraft.length) < 12) return; this.draft = text; this.pump(); }

  prompt(text) {
    const ctx = this.pairs.slice(-8).map(p => p.src.map(o => o.s).join('') + (p.vi.s ? ' => ' + p.vi.s : '')).join('\n');
    return 'Bạn là phiên dịch hội nghị Nhật - Việt. Dịch PHẦN MỚI sang tiếng Việt tự nhiên, đúng ý, giữ nguyên tên riêng, con số, ngày giờ và mức độ chắc chắn (đề xuất, sẽ xem xét, đã chốt). '
      + 'Chữ gốc do máy nghe nên có thể nhầm từ đồng âm: dựa vào ngữ cảnh để hiểu đúng, nhưng không thêm ý không có. Bỏ từ đệm như えーと, あの. Tên người Nhật viết bằng chữ Latinh. Chỉ trả về bản dịch, không giải thích.'
      + (this.terms.length ? '\nTên và thuật ngữ hay gặp: ' + this.terms.join(', ') : '') + (ctx ? '\n\nCÁC CÂU TRƯỚC (chỉ để hiểu ngữ cảnh, không dịch lại):\n' + ctx : '') + '\n\nPHẦN MỚI:\n' + text;
  }

  async pump() {
    if (this.busy || this.stopped) return;
    const wait = (this.last || 0) + this.gap - Date.now();
    if (wait > 0) { clearTimeout(this.timer); this.timer = setTimeout(() => this.pump(), wait); return; }
    let src = this.queue.splice(0), draft = '';
    if (!src.length) { draft = this.draft; this.draft = ''; if (!draft) return; this.lastDraft = draft; }
    this.busy = true; this.last = Date.now();
    const pair = src.length ? { src, vi: { t: src[0].t, s: '', done: true } } : null;
    try {
      const out = await this.cb.stream(this.prompt(pair ? src.map(o => o.s).join('') : draft), { fast: true }, t => {
        if (pair) { if (!pair.shown) this.show(pair); pair.vi.s = t; this.cb.changed(''); }
        else if (!this.queue.length && this.lastDraft === draft) this.cb.changed(t);
      });
      if (pair) { if (!pair.shown) this.show(pair); pair.vi.s = out.trim(); this.cb.changed(''); this.sinceReview += src.length; if (!this.limited && this.sinceReview >= 6) this.review(); }
      this.limited = 0; this.gap = Math.max(0, this.gap - 500);
    } catch (e) {
      if (pair) this.queue.unshift(...src); // không bỏ câu nào
      if (pair?.shown) { this.pairs = this.pairs.filter(p => p !== pair); this.cb.drop(pair.vi); }
      if (e.status === 429) { this.limited++; this.gap = Math.min(15000, Math.max(3000, this.gap * 2)); if (this.limited >= 2) this.cb.throttled(); }
      else { this.errs = (this.errs || 0) + 1; this.gap = Math.min(10000, 1000 * 2 ** this.errs); if (this.errs === 3) this.cb.error(e.message); }
    }
    this.busy = false;
    if (this.queue.length || this.draft) this.pump();
  }
  show(p) { p.shown = true; this.errs = 0; this.pairs.push(p); this.cb.added(p.vi); }

  // Soát lại cụm câu gần nhất với mô hình mạnh hơn.
  async review() {
    if (this.reviewing) return;
    this.reviewing = true; this.sinceReview = 0;
    const L = this.pairs.slice(-10).filter(p => p.vi.s);
    try {
      const p = 'Dưới đây là phụ đề cuộc họp do máy nghe (ja) và bản dịch nháp (vi). Soát lại theo ngữ cảnh cả đoạn. Sửa ja chỉ khi chắc chắn máy nghe nhầm từ đồng âm hoặc sai tên trong danh sách; sửa vi khi dịch sai nghĩa. Không thêm nội dung. Chỉ trả về các mục cần sửa, dạng JSON [{"i":số,"ja":"...","vi":"..."}], không có gì để sửa thì trả [].'
        + (this.terms.length ? '\nTên và thuật ngữ: ' + this.terms.join(', ') : '') + '\n\n' + JSON.stringify(L.map((x, i) => ({ i, ja: x.src.map(o => o.s).join(''), vi: x.vi.s })));
      const fix = JSON.parse(await this.cb.stream(p, { json: true }));
      for (const f of Array.isArray(fix) ? fix : []) {
        const x = L[f.i]; if (!x) continue;
        if (typeof f.vi === 'string' && f.vi.trim()) x.vi.s = f.vi.trim();
        const old = x.src.map(o => o.s).join('');
        // Bản sửa khác quá nhiều về độ dài là dấu hiệu mô hình tự viết lại, bỏ qua.
        if (typeof f.ja === 'string' && f.ja.trim() && Math.abs(f.ja.length - old.length) <= Math.max(4, old.length * 0.25)) { x.src[0].s = f.ja.trim(); x.src.slice(1).forEach(o => o.s = ''); }
      }
      this.cb.changed('');
    } catch { /* soát lỗi là phần thêm, hỏng thì giữ bản nháp */ }
    this.reviewing = false;
  }
  stop() { this.stopped = true; clearTimeout(this.timer); }
}
