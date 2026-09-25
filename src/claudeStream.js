// Đọc luồng --output-format stream-json của Claude Code và tường thuật ra Telegram.
//
// Nhờ đó thấy được Claude đang LÀM GÌ (gọi tool nào, lệnh gì) trong lúc chạy,
// thay vì ngồi chờ một cục text ở cuối. Cũng là chỗ duy nhất bắt được sự kiện
// "permission_denied" — tín hiệu máy đọc được để gợi ý /yes.
import { StringDecoder } from 'node:string_decoder';
import { htmlEscape } from './telegram.js';

const MAX_LINE = 8 * 1024 * 1024; // 1 dòng JSON dị thường không được ăn hết RAM
const BRIEF_LEN = 220; // độ dài tối đa phần tóm tắt tham số tool

// Trong input của mỗi tool, trường nào đáng xem nhất.
function toolBrief(name, input) {
  if (!input || typeof input !== 'object') return '';
  const pick = {
    Bash: input.command,
    Read: input.file_path,
    Write: input.file_path,
    Edit: input.file_path,
    NotebookEdit: input.notebook_path,
    Glob: input.pattern,
    Grep: input.pattern,
    WebFetch: input.url,
    WebSearch: input.query,
    Task: input.description,
    TodoWrite: '',
  }[name];
  if (pick !== undefined) return String(pick ?? '');
  const s = JSON.stringify(input);
  return !s || s === '{}' ? '' : s;
}

export class ClaudeTrace {
  constructor(tg, chatId, trace = true) {
    this.tg = tg;
    this.chatId = chatId;
    this.trace = trace; // false -> chỉ gửi câu trả lời, không tường thuật tool
    this.decoder = new StringDecoder('utf8');
    this.line = '';
    this.queue = Promise.resolve(); // nối tiếp để tin nhắn ra đúng thứ tự
    this.sent = 0; // ĐỘ DÀI CÂU TRẢ LỜI (không tính dòng tường thuật)
    this.stderr = '';
    this.denied = []; // tên các tool bị chặn quyền
    this.result = null; // sự kiện result cuối cùng
    this.sawJson = false; // đã gặp dòng JSON hợp lệ nào chưa
    // session_id thật của lượt chạy này. Bắt lại là bắt buộc khi có --fork-session:
    // fork sinh ra ID MỚI, không lưu thì lượt sau lại fork từ gốc cũ và mất mạch
    // hội thoại. Cũng giúp thoát khỏi việc --continue tự chọn phiên mới nhất
    // trong thư mục — có thể là phiên của một background agent.
    this.sessionId = null;
  }

  // --- sink interface (dùng chung với Flusher trong runner.js)
  write(chunk) {
    this.line += this.decoder.write(chunk);
    let i;
    while ((i = this.line.indexOf('\n')) >= 0) {
      const raw = this.line.slice(0, i);
      this.line = this.line.slice(i + 1);
      this.#line(raw);
    }
    if (this.line.length > MAX_LINE) this.line = ''; // dòng hỏng, bỏ qua
  }

  writeErr(chunk) {
    if (this.stderr.length < 8192) this.stderr += chunk.toString('utf8');
  }

  startLoop() {
    return () => {}; // gửi ngay theo sự kiện, không cần nhịp định kỳ
  }

  drain(all) {
    if (all) {
      const rest = this.line + this.decoder.end();
      this.line = '';
      if (rest.trim()) this.#line(rest);
    }
    return this.queue;
  }

  // --- nội bộ
  #line(raw) {
    const s = raw.trim();
    if (!s) return;
    let d;
    try {
      d = JSON.parse(s);
    } catch {
      // Không phải JSON -> CLI cũ hoặc lỗi bất thường; đừng nuốt, cứ đưa ra.
      this.#text(raw);
      return;
    }
    this.sawJson = true;
    this.#event(d);
  }

  #event(d) {
    if (typeof d.session_id === 'string' && d.session_id) this.sessionId = d.session_id;
    if (d.type === 'system' && d.subtype === 'permission_denied') {
      this.denied.push(d.tool_name || '?');
      return this.#push(`⛔ Bị chặn quyền: <b>${htmlEscape(String(d.tool_name || '?'))}</b>`, true);
    }
    if (d.type === 'result') {
      this.result = d;
      return;
    }
    if (d.type !== 'assistant') return; // init / rate_limit / tool_result: bỏ qua
    for (const b of d.message?.content || []) {
      if (b?.type === 'text' && b.text?.trim()) {
        this.#text(b.text);
      } else if (b?.type === 'tool_use' && this.trace) {
        const brief = toolBrief(b.name, b.input);
        this.#push(
          `🔧 <b>${htmlEscape(String(b.name))}</b>` +
            (brief ? `\n<code>${htmlEscape(brief.slice(0, BRIEF_LEN))}</code>` : ''),
          true,
        );
      }
    }
  }

  #text(t) {
    this.sent += t.length;
    this.queue = this.queue
      .then(() => this.tg.sendChunked(this.chatId, t, false))
      .catch((e) => console.error('trace text:', e.message));
  }

  #push(html, isHtml) {
    this.queue = this.queue
      .then(() => this.tg.send(this.chatId, html, isHtml))
      .catch((e) => console.error('trace:', e.message));
  }
}
