// Client Telegram Bot API tối giản — chỉ dùng `fetch` có sẵn của Node >= 18.
import fs from 'node:fs/promises';
import path from 'node:path';

export const TG_HARD_LIMIT = 4096; // giới hạn cứng 1 tin nhắn Telegram
const MAX_DOC_BYTES = 50 * 1024 * 1024; // giới hạn sendDocument của Bot API
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // giới hạn sendPhoto của Bot API
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // giới hạn getFile của Bot API
export { MAX_DOWNLOAD_BYTES };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `fetch` của Node chỉ nói "fetch failed" — nguyên nhân thật (ETIMEDOUT,
// ENOTFOUND, ECONNRESET…) nằm ở e.cause. Không bóc ra thì log vô dụng.
export function netError(e) {
  let out = e.message;
  for (let c = e.cause, d = 0; c && d < 4; c = c.cause, d++) {
    const bit = [c.code, c.message].filter(Boolean).join(' ');
    if (bit && !out.includes(bit)) out += ` <- ${bit}`;
  }
  return out;
}

export const htmlEscape = (s) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Hạ HTML về plain text — dùng khi Telegram từ chối parse_mode HTML, để người
// dùng thấy nội dung thật chứ không phải <pre> và &amp; lộ ra.
export const htmlToPlain = (s) =>
  s
    .replace(/<\/?(?:pre|code|b|i|u|s)>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

// "Chi phí" hiển thị của 1 ký tự sau khi escape HTML.
const costEscaped = (ch) => (ch === '&' ? 5 : ch === '<' || ch === '>' ? 4 : ch.length);
const costPlain = (ch) => ch.length;

// Chia chuỗi thành các đoạn sao cho tổng chi phí mỗi đoạn <= max.
export function splitByCost(s, max, cost) {
  const out = [];
  let buf = '';
  let cur = 0;
  for (const ch of s) {
    const c = cost(ch);
    if (cur + c > max && buf.length > 0) {
      out.push(buf);
      buf = '';
      cur = 0;
    }
    buf += ch;
    cur += c;
  }
  if (buf.length > 0) out.push(buf);
  return out;
}

// Cho phép trỏ sang Bot API server tự host (hoặc server giả khi test).
const API_BASE = process.env.TT_API_BASE || 'https://api.telegram.org';

export class Telegram {
  constructor(token) {
    this.token = token;
  }

  api(method) {
    return `${API_BASE}/bot${this.token}/${method}`;
  }

  async #post(method, params, extra = {}) {
    return fetch(this.api(method), {
      method: 'POST',
      body: new URLSearchParams(params),
      ...extra,
    });
  }

  // Long polling: giữ kết nối tới 50s, client timeout 70s.
  async getUpdates(offset) {
    const qs = new URLSearchParams({
      timeout: '50',
      offset: String(offset),
      allowed_updates: '["message","callback_query"]',
    });
    const res = await fetch(`${this.api('getUpdates')}?${qs}`, {
      signal: AbortSignal.timeout(70_000),
    });
    const body = await res.json();
    if (!body.ok) throw new Error(`telegram: ${body.description || res.status}`);
    return body.result || [];
  }

  // Gửi 1 tin nhắn. html=true -> parse_mode HTML; lỗi parse thì tự hạ xuống plain text.
  // Text vượt giới hạn được chia nhỏ thay vì bị Telegram từ chối rồi mất luôn.
  async send(chatId, text, html = false) {
    if (!text) return;
    if (text.length <= TG_HARD_LIMIT) return this.#sendOne(chatId, text, html);
    const plain = html ? htmlToPlain(text) : text;
    for (const c of splitByCost(plain, TG_HARD_LIMIT, costPlain)) {
      await this.#sendOne(chatId, c, false);
    }
  }

  async #sendOne(chatId, text, html) {
    let body = text;
    let useHtml = html;
    for (let attempt = 0; attempt < 3; attempt++) {
      const params = {
        chat_id: String(chatId),
        text: body,
        disable_web_page_preview: 'true',
      };
      if (useHtml) params.parse_mode = 'HTML';
      let res;
      try {
        res = await this.#post('sendMessage', params);
      } catch (e) {
        console.error('send:', netError(e));
        await sleep(1000);
        continue;
      }
      if (res.status === 429) {
        const info = await res.json().catch(() => ({}));
        const wait = info?.parameters?.retry_after || 1;
        await sleep(wait * 1000);
        continue;
      }
      if (res.status >= 400) {
        const detail = await res.text().catch(() => '');
        console.error(`send status ${res.status}: ${detail}`);
        if (useHtml) {
          // Thử lại dạng plain text — phải gỡ luôn markup, nếu không người dùng
          // sẽ thấy <pre>…</pre> và &lt; hiện nguyên xi.
          body = htmlToPlain(body);
          useHtml = false;
          continue;
        }
        return;
      }
      return;
    }
  }

  // Gửi tin kèm nút bấm. `buttons` là mảng các hàng, mỗi hàng là mảng
  // [{ text, data }] — `data` về lại qua callback_query.data.
  //
  // Telegram giới hạn callback_data 64 BYTE, nên data phải ngắn: dùng mã như
  // "y:all" chứ đừng nhồi cả prompt vào.
  async sendButtons(chatId, text, buttons, html = true) {
    const markup = {
      inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))),
    };
    for (const row of markup.inline_keyboard) {
      for (const b of row) {
        if (Buffer.byteLength(b.callback_data) > 64) throw new Error(`callback_data quá 64 byte: ${b.callback_data}`);
      }
    }
    const params = {
      chat_id: String(chatId),
      text,
      disable_web_page_preview: 'true',
      reply_markup: JSON.stringify(markup),
    };
    if (html) params.parse_mode = 'HTML';
    const res = await this.#post('sendMessage', params);
    if (res.status >= 400) {
      // Nút hỏng thì vẫn phải để người dùng thấy nội dung.
      console.error(`sendButtons ${res.status}: ${await res.text().catch(() => '')}`);
      return this.send(chatId, htmlToPlain(text), false);
    }
  }

  // Tắt spinner trên nút vừa bấm. Không gọi thì Telegram để nút xoay ~30s và
  // người dùng tưởng bot treo.
  async answerCallback(id, text = '') {
    try {
      await this.#post('answerCallbackQuery', { callback_query_id: String(id), text });
    } catch (e) {
      console.error('answerCallback:', netError(e));
    }
  }

  // Sửa lại tin đã gửi, đồng thời bỏ nút — chống bấm hai lần.
  async editText(chatId, messageId, text, html = true) {
    const params = {
      chat_id: String(chatId),
      message_id: String(messageId),
      text,
      disable_web_page_preview: 'true',
      reply_markup: JSON.stringify({ inline_keyboard: [] }),
    };
    if (html) params.parse_mode = 'HTML';
    try {
      await this.#post('editMessageText', params);
    } catch (e) {
      console.error('editText:', netError(e));
    }
  }

  async typing(chatId) {
    try {
      await this.#post('sendChatAction', { chat_id: String(chatId), action: 'typing' });
    } catch {
      /* không quan trọng */
    }
  }

  // Chia text thành nhiều tin nhắn vừa giới hạn. code=true -> bọc <pre> cho output shell.
  async sendChunked(chatId, text, code = false) {
    if (!text) return;
    if (code) {
      for (const c of splitByCost(text, TG_HARD_LIMIT - 20, costEscaped)) {
        await this.send(chatId, `<pre>${htmlEscape(c)}</pre>`, true);
      }
    } else {
      for (const c of splitByCost(text, TG_HARD_LIMIT - 10, costPlain)) {
        await this.send(chatId, c, false);
      }
    }
  }

  // Lấy đường dẫn nội bộ của file người dùng gửi lên. Bot API chỉ cho tải file
  // <= 20MB, và trả lỗi rõ ràng nếu quá — cứ để lỗi đó nổi lên.
  async getFile(fileId) {
    const res = await this.#post('getFile', { file_id: String(fileId) });
    const body = await res.json();
    if (!body.ok) throw new Error(body.description || `telegram ${res.status}`);
    return body.result;
  }

  // Tải file về đĩa. `filePath` là field file_path do getFile trả về.
  async downloadFile(filePath, destPath) {
    const res = await fetch(`${API_BASE}/file/bot${this.token}/${filePath}`);
    if (!res.ok) throw new Error(`tải file: telegram ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(destPath, buf);
    return buf.length;
  }

  // Gửi ảnh dạng photo (hiện inline trong chat). Telegram sẽ nén lại; muốn giữ
  // nguyên chất lượng thì dùng sendDocument.
  async sendPhoto(chatId, filePath, caption = '') {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_PHOTO_BYTES) {
      // Quá cỡ photo nhưng vẫn trong cỡ document -> gửi kiểu document thay vì
      // để người dùng mất trắng cái ảnh.
      return this.sendDocument(chatId, filePath);
    }
    const data = await fs.readFile(filePath);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) form.append('caption', caption);
    form.append('photo', new Blob([data]), path.basename(filePath));
    const res = await fetch(this.api('sendPhoto'), { method: 'POST', body: form });
    if (!res.ok) throw new Error(`telegram ${res.status}: ${await res.text()}`);
  }

  async sendDocument(chatId, filePath) {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error('không phải file');
    if (stat.size > MAX_DOC_BYTES) throw new Error('file > 50MB, Telegram không nhận');
    const data = await fs.readFile(filePath);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('document', new Blob([data]), path.basename(filePath));
    const res = await fetch(this.api('sendDocument'), { method: 'POST', body: form });
    if (!res.ok) throw new Error(`telegram ${res.status}: ${await res.text()}`);
  }
}
