// Flusher: gom stdout/stderr của tiến trình con rồi đẩy dần ra Telegram.
import { StringDecoder } from 'node:string_decoder';

const FLUSH_EVERY = 1200; // ms — nhịp gửi output ra Telegram khi đang stream
const CHUNK_BUDGET = 3000; // ép flush khi buffer vượt mức này mà chưa có newline
const MAX_OUTPUT = 100_000; // tối đa số ký tự output mỗi lệnh, tránh spam

export class Flusher {
  constructor(tg, chatId, code) {
    this.tg = tg;
    this.chatId = chatId;
    this.code = code; // true -> bọc <pre>
    this.parts = [];
    this.len = 0;
    this.sent = 0; // số ký tự đã gửi, dùng để biết "có output hay không"
    this.truncated = false;
    this.decoder = new StringDecoder('utf8');
    this.queue = Promise.resolve(); // nối tiếp các lần drain để giữ đúng thứ tự
  }

  write(buf) {
    if (this.truncated) return;
    this.parts.push(buf);
    this.len += buf.length;
  }

  startLoop() {
    const t = setInterval(() => {
      this.drain(false);
    }, FLUSH_EVERY);
    return () => clearInterval(t);
  }

  drain(all) {
    this.queue = this.queue
      .then(() => this.#drain(all))
      .catch((e) => console.error('drain:', e.message));
    return this.queue;
  }

  async #drain(all) {
    if (this.truncated) return;
    // Lần drain cuối vẫn phải chạy dù buffer rỗng: StringDecoder có thể đang giữ
    // vài byte lẻ của một ký tự UTF-8 bị cắt đôi ở lần flush trước.
    if (this.len === 0 && !all) return;
    const buf = Buffer.concat(this.parts, this.len);
    let slice;
    if (all) {
      slice = buf;
      this.parts = [];
      this.len = 0;
    } else {
      // Cắt tại newline cuối để không xé ngang dòng; giữ phần dư lại.
      const i = buf.lastIndexOf(0x0a);
      if (i < 0) {
        if (this.len < CHUNK_BUDGET) {
          this.parts = [buf];
          return;
        }
        slice = buf;
        this.parts = [];
        this.len = 0;
      } else {
        slice = buf.subarray(0, i + 1);
        const rest = buf.subarray(i + 1);
        this.parts = rest.length ? [rest] : [];
        this.len = rest.length;
      }
    }

    // StringDecoder giữ lại byte lẻ của ký tự UTF-8 bị cắt đôi.
    let out = this.decoder.write(slice);
    if (all) out += this.decoder.end();
    if (!out) return;

    if (this.sent + out.length > MAX_OUTPUT) {
      out = out.slice(0, Math.max(0, MAX_OUTPUT - this.sent));
      this.truncated = true;
      this.parts = [];
      this.len = 0;
    }
    this.sent += out.length;

    if (out) await this.tg.sendChunked(this.chatId, out, this.code);
    if (this.truncated) {
      await this.tg.send(this.chatId, '… (output quá dài, đã cắt bớt)', false);
    }
  }
}
