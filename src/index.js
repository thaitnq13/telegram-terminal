#!/usr/bin/env node
// telegram-terminal (Node): điều khiển máy của bạn qua một bot Telegram.
//
// Gửi lệnh shell  -> nhận output (streaming, giữ cwd giữa các lệnh).
// Gửi prompt      -> chạy `claude -p` headless ngay trên máy đó.
//
// Không phụ thuộc package ngoài: chỉ dùng thư viện chuẩn của Node >= 18.
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { Telegram } from './telegram.js';
import { runShell, runClaude } from './runner.js';
import { listSessions } from './sessions.js';
import { PERM_LEVELS } from './config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Tách token lệnh đầu (nếu bắt đầu bằng "/") khỏi phần còn lại.
function splitCmd(text) {
  if (!text.startsWith('/')) return ['', text];
  const i = text.search(/[\s]/);
  if (i < 0) return [stripBotName(text), ''];
  return [stripBotName(text.slice(0, i)), text.slice(i + 1).trim()];
}

// Bỏ hậu tố @tenbot mà Telegram thêm vào lệnh trong group chat.
const stripBotName = (c) => (c.includes('@') ? c.slice(0, c.indexOf('@')) : c);

class Bot {
  constructor(cfg) {
    this.cfg = cfg;
    this.tg = new Telegram(cfg.botToken);
    this.sessions = new Map();
    this.hostname = os.hostname();
    this.startedAt = Math.floor(Date.now() / 1000);
    this.stopping = false;
  }

  session(chatId) {
    let s = this.sessions.get(chatId);
    if (!s) {
      s = {
        cwd: this.cfg.startDir,
        claudeMode: false,
        claudeStarted: false, // đã có hội thoại Claude chưa (để dùng --continue)
        claudeSessionId: null, // phiên Claude cũ đã /resume vào (dùng --resume)
        sessionList: [], // kết quả /sessions gần nhất, để /resume <số> tra ra id
        sessionListCwd: null, // danh sách trên thuộc thư mục nào (đổi cwd -> phải quét lại)
        permMode: this.cfg.claudePermissionMode, // mức quyền Claude của phiên này
        lastPrompt: '', // prompt Claude gần nhất, để /yes chạy lại với quyền cao hơn
        trace: true, // tường thuật Claude gọi tool gì trong lúc chạy
        running: false,
        abort: null,
      };
      this.sessions.set(chatId, s);
    }
    return s;
  }

  // Mỗi chat chỉ chạy 1 lệnh tại một thời điểm; gắn signal huỷ được qua /cancel
  // và timeout (nếu có cấu hình).
  async execGuarded(chatId, sess, fn) {
    if (sess.running) {
      await this.tg.send(chatId, '⏳ Đang bận chạy lệnh khác. Gõ /cancel để huỷ.');
      return;
    }
    const ctrl = new AbortController();
    const timer =
      this.cfg.commandTimeout > 0
        ? setTimeout(() => ctrl.abort('timeout'), this.cfg.commandTimeout * 1000)
        : null;
    sess.running = true;
    sess.abort = () => ctrl.abort('cancel');
    try {
      this.tg.typing(chatId);
      await fn(ctrl.signal);
    } catch (e) {
      console.error('exec:', e);
      await this.tg.send(chatId, `⚠️ ${e.message}`);
    } finally {
      if (timer) clearTimeout(timer);
      sess.running = false;
      sess.abort = null;
    }
  }

  async handle(update) {
    const msg = update.message;
    if (!msg?.from || !msg?.chat) return;
    const text = (msg.text || '').trim();
    if (!text) return;

    // Bỏ qua tin nhắn tồn đọng từ trước khi bot khởi động: tránh việc restart
    // xong là hàng loạt lệnh cũ chạy lại.
    if (msg.date && msg.date < this.startedAt - 60) return;

    const userId = msg.from.id;
    const chatId = msg.chat.id;

    if (!this.cfg.allowedUserIds.has(userId)) {
      if (this.cfg.allowedUserIds.size === 0) {
        // In ra log luôn: chạy nền (launchd/systemd) thì đây là cách duy nhất
        // lấy được ID mà không phải mở Telegram lên chép tay.
        console.log(`user ${userId} (@${msg.from.username || '?'}) nhắn tới — allowlist đang trống`);
        await this.tg.send(
          chatId,
          `Bot chưa cấu hình allowlist.\nUser ID của bạn: <b>${userId}</b>\nThêm ID này vào "allowed_user_ids" rồi khởi động lại bot.`,
          true,
        );
      } else {
        console.log(`từ chối user ${userId} (@${msg.from.username || '?'})`);
        await this.tg.send(chatId, '⛔ Bạn không có quyền dùng bot này.');
      }
      return;
    }

    const sess = this.session(chatId);
    const [cmd, arg] = splitCmd(text);

    switch (cmd) {
      case '/start':
      case '/help':
        return this.tg.send(chatId, this.helpText(), true);

      case '/id':
        return this.tg.send(chatId, `User ID: <b>${userId}</b> · Chat ID: <b>${chatId}</b>`, true);

      case '/pwd':
        return this.tg.send(chatId, `📁 ${sess.cwd}`);

      case '/reset':
        sess.cwd = this.cfg.startDir;
        sess.claudeMode = false;
        sess.claudeStarted = false;
        sess.claudeSessionId = null;
        return this.tg.send(chatId, `🔄 Đã reset. 📁 ${this.cfg.startDir}`);

      case '/cancel':
      case '/stop':
        if (sess.abort) {
          sess.abort();
          return this.tg.send(chatId, '🛑 Đang huỷ…');
        }
        return this.tg.send(chatId, 'Không có lệnh nào đang chạy.');

      case '/mode': {
        const named = sess.sessionList.find((s) => s.id === sess.claudeSessionId);
        const link = sess.claudeSessionId
          ? ` · nối phiên ${named?.title ? `🏷️ <b>${esc(named.title)}</b>` : `<code>${esc(sess.claudeSessionId.slice(0, 8))}</code>`}`
          : sess.claudeStarted
            ? ' · đang tiếp hội thoại mới nhất'
            : '';
        return this.tg.send(
          chatId,
          `Chế độ hiện tại: <b>${sess.claudeMode ? 'claude' : 'shell'}</b>${link}\n` +
            `🔐 quyền Claude: <b>${sess.permMode}</b> · 👁️ tường thuật: <b>${sess.trace ? 'bật' : 'tắt'}</b>\n📁 ${esc(sess.cwd)}`,
          true,
        );
      }

      case '/shell':
        sess.claudeMode = false;
        return this.tg.send(chatId, '🖥️ Đã chuyển sang chế độ shell.');

      case '/newchat':
        sess.claudeStarted = false;
        sess.claudeSessionId = null;
        return this.tg.send(chatId, '🆕 Bắt đầu hội thoại Claude mới.');

      case '/sessions': {
        const list = listSessions(sess.cwd);
        sess.sessionList = list;
        sess.sessionListCwd = sess.cwd;
        if (!list.length) {
          return this.tg.send(chatId, `Chưa có hội thoại Claude nào trong 📁 ${sess.cwd}`);
        }
        const lines = list.map((s, i) => {
          const d = new Date(s.mtime);
          const p2 = (n) => String(n).padStart(2, '0');
          const when = `${p2(d.getDate())}/${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
          const mark = s.id === sess.claudeSessionId ? ' ✅' : '';
          const bits = [];
          if (s.title) bits.push(`🏷️ <b>${esc(s.title)}</b>`);
          if (s.prompt) bits.push(esc(s.prompt.slice(0, s.title ? 45 : 65)));
          return `<b>${i + 1}.</b> ${when} — ${bits.join(' · ')}${mark}`;
        });
        return this.tg.send(
          chatId,
          `<b>Hội thoại Claude trong</b> 📁 ${esc(sess.cwd)}\n\n${lines.join('\n')}\n\nGõ <code>/resume &lt;số&gt;</code> hoặc <code>/resume &lt;tên&gt;</code> để nối lại.`,
          true,
        );
      }

      case '/resume': {
        if (!this.cfg.claudeEnabled) {
          return this.tg.send(chatId, 'Claude chưa được bật trong cấu hình (claude_enabled=false).');
        }
        if (!arg) {
          return this.tg.send(chatId, 'Dùng: /resume <số> · /resume <tên phiên> · /resume <session-id>');
        }
        // Danh sách phải thuộc đúng thư mục hiện tại — /sessions ở thư mục A rồi
        // cd sang B mà vẫn dùng số cũ thì sẽ nối nhầm phiên.
        if (sess.sessionListCwd !== sess.cwd || !sess.sessionList.length) {
          sess.sessionList = listSessions(sess.cwd);
          sess.sessionListCwd = sess.cwd;
        }
        let picked = null;
        if (/^\d+$/.test(arg)) {
          picked = sess.sessionList[Number(arg) - 1];
          if (!picked) {
            return this.tg.send(chatId, 'Số không hợp lệ. Gõ /sessions để xem danh sách.');
          }
        } else if (/^[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}$/.test(arg)) {
          picked = { id: arg, title: '', prompt: '' };
        } else {
          const q = arg.trim().toLowerCase();
          // Khớp tuyệt đối thắng khớp một phần: có phiên tên đúng "darkerp" thì
          // đừng bắt người dùng chọn lại chỉ vì còn "darkerp worktrees".
          const exact = sess.sessionList.filter((s) => (s.title || '').toLowerCase() === q);
          const hits = exact.length
            ? exact
            : sess.sessionList.filter((s) => (s.title || '').toLowerCase().includes(q));
          if (hits.length === 0) {
            return this.tg.send(chatId, `Không có phiên nào tên chứa "${esc(arg)}". Gõ /sessions để xem danh sách.`, true);
          }
          if (hits.length > 1) {
            const names = hits.map((s) => `• ${esc(s.title)}`).join('\n');
            return this.tg.send(chatId, `Có ${hits.length} phiên trùng tên:\n${names}\n\nGõ /sessions rồi /resume &lt;số&gt;.`, true);
          }
          picked = hits[0];
        }
        sess.claudeSessionId = picked.id;
        sess.claudeMode = true;
        sess.claudeStarted = true;
        return this.tg.send(
          chatId,
          `🔗 Đã nối vào hội thoại ` +
            (picked.title ? `🏷️ <b>${esc(picked.title)}</b>` : `<code>${esc(picked.id.slice(0, 8))}</code>`) +
            (picked.prompt ? `\n<i>${esc(picked.prompt.slice(0, 80))}</i>` : '') +
            '\n\nGửi prompt để nói tiếp · /newchat để bắt đầu hội thoại mới.',
          true,
        );
      }

      case '/trace': {
        if (arg === 'on' || arg === 'off') sess.trace = arg === 'on';
        else if (arg) return this.tg.send(chatId, 'Dùng: /trace on · /trace off');
        else sess.trace = !sess.trace; // gõ trơn = đảo trạng thái
        return this.tg.send(
          chatId,
          sess.trace
            ? '👁️ Tường thuật: <b>bật</b> — sẽ thấy Claude gọi tool gì, kèm thời lượng &amp; chi phí.'
            : '🙈 Tường thuật: <b>tắt</b> — chỉ nhận câu trả lời cuối.',
          true,
        );
      }

      case '/perm': {
        const nice = {
          ask: 'hỏi — Claude sẽ TỪ CHỐI khi cần quyền (an toàn nhất)',
          edits: 'tự duyệt sửa file &amp; chạy lệnh',
          all: '⚠️ duyệt TẤT CẢ, không hỏi gì',
        };
        if (!arg) {
          const lines = PERM_LEVELS.map(
            (l) => `${l === sess.permMode ? '▶' : ' '} <code>/perm ${l}</code> — ${nice[l]}`,
          );
          return this.tg.send(
            chatId,
            `<b>Mức quyền Claude:</b> <b>${sess.permMode}</b>\n\n${lines.join('\n')}`,
            true,
          );
        }
        if (!PERM_LEVELS.includes(arg)) {
          return this.tg.send(chatId, `Mức không hợp lệ. Chọn: ${PERM_LEVELS.join(' · ')}`);
        }
        sess.permMode = arg;
        const warn = arg === 'all' ? '\n\n⚠️ Claude được chạy mọi lệnh dưới user của bạn, không hỏi gì nữa.' : '';
        return this.tg.send(chatId, `🔐 Mức quyền: <b>${arg}</b> — ${nice[arg]}${warn}`, true);
      }

      case '/yes':
      case '/y': {
        if (!this.cfg.claudeEnabled) {
          return this.tg.send(chatId, 'Claude chưa được bật trong cấu hình (claude_enabled=false).');
        }
        if (!sess.lastPrompt) {
          return this.tg.send(chatId, 'Chưa có prompt nào để chạy lại. Gửi prompt cho Claude trước đã.');
        }
        // "Duyệt" = chạy lại ĐÚNG prompt vừa rồi với quyền cao hơn. Headless
        // không hỏi được, nên đây là chỗ bạn nói "yes" — chỉ cho lượt này.
        const once = arg === 'all' ? 'all' : 'edits';
        await this.tg.send(
          chatId,
          `👍 Chạy lại với quyền <b>${once}</b>:\n<i>${esc(sess.lastPrompt.slice(0, 90))}</i>`,
          true,
        );
        return this.execGuarded(chatId, sess, (signal) =>
          runClaude({
            tg: this.tg,
            chatId,
            cfg: this.cfg,
            session: sess,
            prompt: sess.lastPrompt,
            signal,
            permMode: once,
          }),
        );
      }

      case '/get': {
        if (!arg) return this.tg.send(chatId, 'Dùng: /get <đường dẫn file>');
        const p = path.resolve(sess.cwd, arg);
        try {
          await this.tg.sendDocument(chatId, p);
        } catch (e) {
          await this.tg.send(chatId, `⚠️ ${p}: ${e.message}`);
        }
        return;
      }

      case '/sh':
        if (!arg) return this.tg.send(chatId, 'Dùng: /sh <lệnh>');
        return this.execGuarded(chatId, sess, (signal) =>
          runShell({ tg: this.tg, chatId, cfg: this.cfg, session: sess, cmdline: arg, signal }),
        );

      case '/claude':
      case '/c':
        if (!this.cfg.claudeEnabled) {
          return this.tg.send(chatId, 'Claude chưa được bật trong cấu hình (claude_enabled=false).');
        }
        sess.claudeMode = true;
        if (!arg) {
          return this.tg.send(
            chatId,
            `🤖 Đã chuyển sang chế độ Claude (quyền: ${sess.permMode}). Gửi prompt bất kỳ.\n` +
              '/yes duyệt lại khi bị chặn · /perm đổi mức quyền · /newchat bắt đầu lại.',
          );
        }
        sess.lastPrompt = arg;
        return this.execGuarded(chatId, sess, (signal) =>
          runClaude({ tg: this.tg, chatId, cfg: this.cfg, session: sess, prompt: arg, signal }),
        );
    }

    // Lệnh lạ dạng "/tenlenh" — nhiều khả năng gõ nhầm, không đem đi chạy shell.
    // Đường dẫn tuyệt đối như /usr/bin/uptime vẫn chạy bình thường (có dấu / thứ hai).
    // Không xét thêm khoảng trắng: "/pdw ~" cũng là gõ nhầm, không phải lệnh shell.
    if (/^\/[A-Za-z][\w-]*$/.test(cmd)) {
      return this.tg.send(
        chatId,
        `Không rõ lệnh <code>${esc(cmd)}</code>. /help để xem danh sách.`,
        true,
      );
    }

    // Không phải lệnh của bot -> chạy theo chế độ hiện tại.
    if (sess.claudeMode && this.cfg.claudeEnabled) {
      sess.lastPrompt = text;
      return this.execGuarded(chatId, sess, (signal) =>
        runClaude({ tg: this.tg, chatId, cfg: this.cfg, session: sess, prompt: text, signal }),
      );
    }
    return this.execGuarded(chatId, sess, (signal) =>
      runShell({ tg: this.tg, chatId, cfg: this.cfg, session: sess, cmdline: text, signal }),
    );
  }

  helpText() {
    const claudeLine = this.cfg.claudeEnabled ? '✅ đã bật' : '❌ chưa bật';
    return `<b>telegram-terminal</b> @ <b>${esc(this.hostname)}</b>

Gửi bất kỳ dòng nào = chạy lệnh shell (giữ thư mục giữa các lệnh).

<b>Lệnh:</b>
/sh &lt;lệnh&gt; — chạy shell (kể cả khi đang ở chế độ claude)
/claude &lt;prompt&gt; — hỏi Claude Code (${claudeLine})
/c &lt;prompt&gt; — viết tắt của /claude
/shell — quay lại chế độ shell
/newchat — hội thoại Claude mới
/sessions — hội thoại Claude đã có ở thư mục này
/resume &lt;số|tên&gt; — nối lại một hội thoại cũ
/yes — Claude bị chặn quyền? chạy lại prompt vừa rồi và duyệt
/perm &lt;ask|edits|all&gt; — mức quyền Claude cho cả phiên
/trace &lt;on|off&gt; — xem Claude đang gọi tool gì
/get &lt;file&gt; — tải file về Telegram
/mode — xem chế độ hiện tại
/pwd — thư mục hiện tại
/cancel · /stop — huỷ lệnh đang chạy
/reset — reset thư mục &amp; chế độ
/id — xem User ID / Chat ID
/help — trợ giúp

Shell: <code>${esc(this.cfg.shell)}</code> · Claude: ${claudeLine}`;
  }

  async run() {
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => {
        if (this.stopping) process.exit(0); // nhấn lần hai = thoát ngay
        console.log('đang tắt…');
        this.stopping = true;
        // Tiến trình con nằm ở process group riêng nên KHÔNG chết theo bot.
        // Huỷ chúng trước, nếu không mỗi lần restart lại bỏ lại một cây tiến trình mồ côi.
        for (const s of this.sessions.values()) s.abort?.();
        setTimeout(() => process.exit(0), 500);
      });
    }
    let offset = 0;
    while (!this.stopping) {
      let updates;
      try {
        updates = await this.tg.getUpdates(offset);
      } catch (e) {
        if (this.stopping) return;
        console.error('getUpdates:', e.message);
        await sleep(3000);
        continue;
      }
      for (const u of updates) {
        if (u.update_id >= offset) offset = u.update_id + 1;
        this.handle(u).catch((e) => console.error('handle:', e));
      }
    }
  }
}

function main() {
  const { values } = parseArgs({
    options: { config: { type: 'string', short: 'c', default: '' } },
    allowPositionals: false,
  });

  let cfg;
  try {
    cfg = loadConfig(values.config);
  } catch (e) {
    console.error('config:', e.message);
    process.exit(1);
  }
  if (!cfg.botToken) {
    console.error('bot_token chưa được cấu hình (dùng file config hoặc biến môi trường TT_BOT_TOKEN)');
    process.exit(1);
  }

  const bot = new Bot(cfg);
  console.log(
    `telegram-terminal khởi động trên host "${bot.hostname}" — ${cfg.allowedUserIds.size} user được phép, shell=${cfg.shell}, claude=${cfg.claudeEnabled}`,
  );
  if (cfg.allowedUserIds.size === 0) {
    console.warn(
      'CẢNH BÁO: allowlist trống — bot sẽ trả về User ID cho bất kỳ ai nhắn, nhưng KHÔNG chạy lệnh cho tới khi bạn thêm ID.',
    );
  }
  bot.run();
}

main();
