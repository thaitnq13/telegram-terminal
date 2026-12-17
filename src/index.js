#!/usr/bin/env node
// telegram-terminal (Node): điều khiển máy của bạn qua một bot Telegram.
//
// Gửi lệnh shell  -> nhận output (streaming, giữ cwd giữa các lệnh).
// Gửi prompt      -> chạy `claude -p` headless ngay trên máy đó.
//
// Không phụ thuộc package ngoài: chỉ dùng thư viện chuẩn của Node >= 18.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { Telegram, netError } from './telegram.js';
import { runShell, runClaude, shellQuote, claudeStop } from './runner.js';
import { listSessions } from './sessions.js';
import { startAgent, listAgents, stopAgent, removeAgent, lastAnswer, STATE_ICON, isFinished } from './bgagents.js';
import { listChromeProfiles, resolveProfile, chromeUrlCmd, profileLabel } from './chrome.js';
import { firstVideo, videoLabel, watchUrl, searchUrl, HOME_URL } from './youtube.js';
import { capture, countDisplays, SCREEN_PERM_HELP } from './screenshot.js';
import {
  readClipboard, writeClipboard, getVolume, setVolume, setMuted,
  status as sysStatus, lockScreen, sleepNow, startCaffeinate, stopCaffeinate,
} from './system.js';
import fsp from 'node:fs/promises';
import { togglePlay, nextVideo, closeYoutubeTabs, currentYoutubeUrl, NoTabError, NoAccessError, explainNoTab, ACCESS_HELP } from './ytcontrol.js';
import { PERM_LEVELS } from './config.js';
import { scan as scanJunk, clean as cleanJunk, TARGETS as JUNK_TARGETS, formatBytes } from './cleanup.js';
import { memStats, topApps, quitApp, diskStats } from './memory.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Tách token lệnh đầu (nếu bắt đầu bằng "/") khỏi phần còn lại.
function splitCmd(text) {
  if (!text.startsWith('/')) return ['', text];
  const i = text.search(/[\s]/);
  if (i < 0) return [stripBotName(text), ''];
  return [stripBotName(text.slice(0, i)), text.slice(i + 1).trim()];
}

// Phân biệt URL với tên app để `/open` đoán đúng ý: "youtube.com" mở trong
// browser mặc định, "Google Chrome" thì mở app. Tất cả đi qua shellQuote nên
// khoảng trắng hay ký tự lạ trong tên app/URL không phá được câu lệnh.
const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i;
const looksLikeDomain = /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i;

function openCmd(arg, profileDir) {
  if (hasScheme.test(arg)) return chromeUrlCmd(arg, profileDir);
  if (looksLikeDomain.test(arg)) return chromeUrlCmd(`https://${arg}`, profileDir);
  // Tên app thì profile vô nghĩa.
  return `open -a ${shellQuote(arg)}`;
}

// Rút file từ một tin nhắn Telegram. `photo` là mảng nhiều cỡ, phần tử cuối là
// cỡ lớn nhất — lấy cỡ đó, không ai muốn nhận về bản thumbnail.
function incomingFile(msg) {
  if (msg.document) return { id: msg.document.file_id, name: msg.document.file_name, size: msg.document.file_size };
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const big = msg.photo[msg.photo.length - 1];
    return { id: big.file_id, name: `photo-${msg.message_id}.jpg`, size: big.file_size };
  }
  if (msg.video) return { id: msg.video.file_id, name: msg.video.file_name || `video-${msg.message_id}.mp4`, size: msg.video.file_size };
  if (msg.audio) return { id: msg.audio.file_id, name: msg.audio.file_name || `audio-${msg.message_id}.m4a`, size: msg.audio.file_size };
  if (msg.voice) return { id: msg.voice.file_id, name: `voice-${msg.message_id}.ogg`, size: msg.voice.file_size };
  if (msg.video_note) return { id: msg.video_note.file_id, name: `videonote-${msg.message_id}.mp4`, size: msg.video_note.file_size };
  return null;
}

// Tên file do người khác đặt, không tin được: chỉ giữ phần basename và chặn tên
// rỗng / toàn dấu chấm, để không ai ghi được ra ngoài thư mục đích.
function safeName(name, fallback) {
  const base = path.basename(String(name || '')).replace(/[/\\]/g, '').trim();
  return base && !/^\.+$/.test(base) ? base : fallback;
}

// Không ghi đè file có sẵn — chèn -1, -2… trước phần mở rộng.
async function freePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 100; i++) {
    const p = path.join(dir, i === 0 ? name : `${stem}-${i}${ext}`);
    try {
      await fsp.access(p);
    } catch {
      return p;
    }
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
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
    // id phiên nền -> { chatId, state } để báo kết quả về đúng chat khi xong.
    this.watched = new Map();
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
        chromeProfile: this.cfg.chromeProfile, // thư mục profile Chrome cho /open, /yt ('' = để Chrome tự quyết)
        caffeinatePid: null, // tiến trình caffeinate của /awake, để /awake off giết đúng nó
        running: false,
        abort: null,
      };
      this.sessions.set(chatId, s);
    }
    return s;
  }

  // Báo cáo RAM + nút đóng các app ngốn RAM nhất.
  async sendRam(chatId, signal) {
    const [m, apps] = await Promise.all([memStats(signal), topApps(8, signal)]);
    const pct = Math.round((m.used / m.total) * 100);
    const level = m.freePct == null ? '' : m.freePct < 15 ? ' 🔴' : m.freePct < 35 ? ' 🟡' : ' 🟢';
    const lines = [
      `🧠 <b>RAM</b>: ${formatBytes(m.used)} / ${formatBytes(m.total)} (${pct}%)${level}`,
      `• App: ${formatBytes(m.app)} · Wired: ${formatBytes(m.wired)} · Nén: ${formatBytes(m.compressed)}`,
      `• Cache file: ${formatBytes(m.cached)} (macOS tự nhả khi cần)`,
    ];
    if (m.swapUsed != null) lines.push(`• Swap: ${formatBytes(m.swapUsed)}${m.swapUsed > m.total / 2 ? ' ⚠️ cao — máy đang phải dùng ổ đĩa thay RAM' : ''}`);
    if (m.freePct != null) lines.push(`• Mức trống theo hệ thống: ${m.freePct}%`);
    if (apps.length) {
      lines.push('', '<b>App ngốn RAM nhất</b> (ước lượng):');
      for (const a of apps) lines.push(`${esc(a.name)}: <b>${formatBytes(a.bytes)}</b>`);
      lines.push('', 'Bấm để đóng app (app sẽ hỏi lưu nếu có thay đổi). Mở lại sau để giải phóng RAM bị giữ lâu.');
    }
    const buttons = apps
      .filter((a) => Buffer.byteLength(`rm:${a.bundleId}`) <= 64)
      .map((a) => [{ text: `✖️ Đóng ${a.name} · ${formatBytes(a.bytes)}`, data: `rm:${a.bundleId}` }]);
    buttons.push([{ text: '🔄 Làm mới', data: 'rm:!r' }]);
    await this.tg.sendButtons(chatId, lines.join('\n'), buttons);
  }

  // Tổng hợp RAM + ổ đĩa + rác, kèm nút đóng app nặng và dọn rác ở cùng một chỗ.
  // Nút dùng lại handler của /ram (rm:) và /clean (cl:).
  async sendOptimize(chatId, signal) {
    const [m, disk, apps, junk] = await Promise.all([memStats(signal), diskStats(), topApps(5, signal), scanJunk(signal)]);
    const ramPct = Math.round((m.used / m.total) * 100);
    const diskPct = Math.round((disk.used / disk.total) * 100);
    const junkBytes = junk.reduce((n, t) => n + (t.bytes || 0), 0);
    const trash = junk.find((t) => t.items != null)?.items || 0;
    const swapHigh = m.swapUsed != null && m.swapUsed > m.total / 2;
    const diskLow = disk.free < 20 * 2 ** 30 || diskPct >= 90;

    const lines = [
      '⚡ <b>Tối ưu máy</b>',
      '',
      `🧠 <b>RAM</b>: ${formatBytes(m.used)} / ${formatBytes(m.total)} (${ramPct}%)` +
        (m.swapUsed != null ? ` · Swap ${formatBytes(m.swapUsed)}${swapHigh ? ' ⚠️' : ''}` : ''),
      `💾 <b>Ổ đĩa</b>: ${formatBytes(disk.used)} / ${formatBytes(disk.total)} (${diskPct}%) · còn trống <b>${formatBytes(disk.free)}</b>${diskLow ? ' ⚠️' : ''}`,
      `🧹 <b>Rác</b>: khoảng <b>${formatBytes(junkBytes)}</b>${trash ? ` + ${trash} mục trong Thùng rác` : ''}`,
    ];
    const tips = [];
    if (swapHigh) tips.push('Swap cao: máy đang dùng ổ đĩa thay RAM → đóng bớt app nặng bên dưới.');
    if (diskLow) tips.push('Ổ đĩa gần đầy: macOS cần chỗ trống cho swap, ổ đầy làm máy chậm hẳn → dọn rác.');
    if (tips.length) lines.push('', ...tips.map((t) => `💡 ${t}`));
    if (apps.length) {
      lines.push('', '<b>App ngốn RAM nhất</b>:');
      for (const a of apps) lines.push(`${esc(a.name)}: <b>${formatBytes(a.bytes)}</b>`);
    }

    const buttons = apps
      .filter((a) => Buffer.byteLength(`rm:${a.bundleId}`) <= 64)
      .map((a) => [{ text: `✖️ Đóng ${a.name} · ${formatBytes(a.bytes)}`, data: `rm:${a.bundleId}` }]);
    if (junk.length) buttons.push([{ text: `🧹 Dọn tất cả rác · ${formatBytes(junkBytes)}`, data: 'cl:all' }]);
    buttons.push([{ text: '🔄 Làm mới', data: 'op:!r' }]);
    await this.tg.sendButtons(chatId, lines.join('\n'), buttons);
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

  // "Duyệt" = chạy lại ĐÚNG prompt vừa rồi với quyền cao hơn, chỉ cho lượt này.
  // Headless không hỏi giữa lúc chạy được, nên đây là chỗ bạn nói "yes".
  // Dùng chung cho lệnh /yes gõ tay và nút bấm.
  async approveAndRerun(chatId, sess, level, fork = false) {
    if (!this.cfg.claudeEnabled) {
      return this.tg.send(chatId, 'Claude chưa được bật trong cấu hình (claude_enabled=false).');
    }
    if (!sess.lastPrompt) {
      return this.tg.send(chatId, 'Chưa có prompt nào để chạy lại. Gửi prompt cho Claude trước đã.');
    }
    await this.tg.send(
      chatId,
      `👍 Chạy lại với quyền <b>${level}</b>:\n<i>${esc(sess.lastPrompt.slice(0, 90))}</i>`,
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
        permMode: level,
        fork,
      }),
    );
  }

  // Người dùng bấm nút. Phải answerCallback SỚM và luôn luôn, kể cả khi từ chối:
  // không gọi thì Telegram để nút xoay ~30s và trông như bot treo.
  async handleCallback(cb) {
    const chatId = cb.message?.chat?.id;
    const userId = cb.from?.id;
    if (chatId == null || userId == null) return;

    if (!this.cfg.allowedUserIds.has(userId)) {
      console.log(`từ chối callback từ user ${userId} (@${cb.from.username || '?'})`);
      return this.tg.answerCallback(cb.id, 'Bạn không có quyền dùng bot này.');
    }

    const data = String(cb.data || '');
    const sess = this.session(chatId);

    // --- xử lý xung đột với background session ---
    if (data === 'f:fork' || data === 'f:new' || data.startsWith('f:stop:')) {
      if (!sess.lastPrompt) {
        await this.tg.answerCallback(cb.id, 'Không còn prompt để chạy lại');
        return this.tg.editText(chatId, cb.message.message_id, 'Phiên đã mất prompt cũ (bot khởi động lại?). Gửi lại prompt.');
      }
      if (data === 'f:fork') {
        await this.tg.answerCallback(cb.id, 'Tách bản copy');
        await this.tg.editText(chatId, cb.message.message_id, '🍴 Tách một bản copy của hội thoại rồi chạy lại.');
        return this.approveAndRerun(chatId, sess, sess.permMode, true);
      }
      if (data === 'f:new') {
        await this.tg.answerCallback(cb.id, 'Hội thoại mới');
        sess.claudeStarted = false;
        sess.claudeSessionId = null;
        await this.tg.editText(chatId, cb.message.message_id, '🆕 Bắt đầu hội thoại mới rồi chạy lại.');
        return this.approveAndRerun(chatId, sess, sess.permMode);
      }
      const bgId = data.slice('f:stop:'.length);
      await this.tg.answerCallback(cb.id, `Dừng ${bgId}`);
      const r = await claudeStop(this.cfg, bgId);
      if (!r.ok) {
        return this.tg.editText(
          chatId,
          cb.message.message_id,
          `⚠️ Không dừng được <code>${esc(bgId)}</code>:\n${esc(r.out.slice(0, 300))}`,
        );
      }
      await this.tg.editText(chatId, cb.message.message_id, `🛑 Đã dừng <code>${esc(bgId)}</code>, chạy lại.`);
      return this.approveAndRerun(chatId, sess, sess.permMode);
    }

    if (data === 'op:!r') {
      await this.tg.answerCallback(cb.id, 'Đang đo lại…');
      return this.execGuarded(chatId, sess, (signal) => this.sendOptimize(chatId, signal));
    }

    // --- RAM: rm:<bundleId> (đóng app) | rm:!r (làm mới) ---
    if (data.startsWith('rm:')) {
      const id = data.slice(3);
      if (id === '!r') {
        await this.tg.answerCallback(cb.id, 'Đang đo lại…');
        return this.execGuarded(chatId, sess, (signal) => this.sendRam(chatId, signal));
      }
      await this.tg.answerCallback(cb.id, 'Đang đóng app…');
      return this.execGuarded(chatId, sess, async (signal) => {
        const before = await memStats(signal);
        const closed = await quitApp(id, signal);
        if (!closed) {
          return this.tg.send(chatId, `⚠️ <code>${esc(id)}</code> chưa đóng — có thể app đang hỏi lưu file. Xử lý trên máy rồi bấm 🔄.`, true);
        }
        await sleep(1500); // để hệ thống kịp thu hồi bộ nhớ
        const after = await memStats(signal);
        await this.tg.send(chatId, `✅ Đã đóng <code>${esc(id)}</code> — RAM đang dùng ${formatBytes(before.used)} → <b>${formatBytes(after.used)}</b>`, true);
        return this.sendRam(chatId, signal);
      });
    }

    // --- dọn rác: cl:<key> | cl:all | cl:no ---
    if (data.startsWith('cl:')) {
      const key = data.slice(3);
      if (key === 'no') {
        await this.tg.answerCallback(cb.id, 'Đã huỷ');
        return this.tg.editText(chatId, cb.message.message_id, '✖️ Đã huỷ dọn rác.');
      }
      const keys = key === 'all' ? JUNK_TARGETS.map((t) => t.key) : [key];
      if (!keys.every((k) => JUNK_TARGETS.some((t) => t.key === k))) {
        return this.tg.answerCallback(cb.id, 'Nút này đã hết hiệu lực.');
      }
      await this.tg.answerCallback(cb.id, 'Đang dọn…');
      await this.tg.editText(chatId, cb.message.message_id, '🧹 Đang dọn…');
      return this.execGuarded(chatId, sess, async (signal) => {
        let total = 0;
        const lines = [];
        for (const k of keys) {
          const r = await cleanJunk(k, signal);
          if (r.items != null) {
            lines.push(`${r.label}: ${r.items ? `đã đổ ${r.items} mục` : 'trống'}`);
            continue;
          }
          total += r.freed || 0;
          lines.push(`${r.label}: <b>${formatBytes(r.freed)}</b>${r.failed ? ` (${r.failed} mục đang bị giữ, bỏ qua)` : ''}`);
        }
        await this.tg.send(chatId, `✅ Dọn xong — giải phóng <b>${formatBytes(total)}</b>\n${lines.join('\n')}`, true);
      });
    }

    if (data === 'y:no') {
      await this.tg.answerCallback(cb.id, 'Đã bỏ qua');
      return this.tg.editText(chatId, cb.message.message_id, '✖️ Đã bỏ qua yêu cầu quyền.');
    }
    if (data === 'y:edits' || data === 'y:all') {
      const level = data === 'y:all' ? 'all' : 'edits';
      await this.tg.answerCallback(cb.id, level === 'all' ? 'Duyệt tất cả' : 'Đã duyệt');
      // Bỏ nút ngay để không bấm được lần hai trong lúc đang chạy lại.
      await this.tg.editText(
        chatId,
        cb.message.message_id,
        `⛔→✅ Đã duyệt ở mức <b>${level}</b>.`,
      );
      return this.approveAndRerun(chatId, sess, level);
    }

    await this.tg.answerCallback(cb.id, 'Nút này đã hết hiệu lực.');
  }

  async saveIncoming(chatId, sess, file) {
    return this.execGuarded(chatId, sess, async () => {
      let info;
      try {
        info = await this.tg.getFile(file.id);
      } catch (e) {
        // Bot API không cho tải file > 20MB — nói thẳng giới hạn thay vì để
        // người dùng đoán vì sao "gửi mà không thấy gì".
        await this.tg.send(chatId, `⚠️ Không lấy được file: ${esc(e.message)}\n(Bot API chỉ tải được file ≤ 20MB.)`, true);
        return;
      }
      const name = safeName(file.name || info.file_path, `file-${Date.now()}`);
      const dest = await freePath(sess.cwd, name);
      const bytes = await this.tg.downloadFile(info.file_path, dest);
      await this.tg.send(
        chatId,
        `📥 Đã lưu <code>${esc(path.basename(dest))}</code> (${(bytes / 1024).toFixed(0)} KB)\n📁 ${esc(sess.cwd)}`,
        true,
      );
    });
  }

  // Gói các lệnh điều khiển YouTube: lỗi hay gặp không phải "bug" mà là thiếu
  // điều kiện (Chrome tạm chiếm Apple Event, hoặc chưa bật JS from Apple Events)
  // — nên dịch thành chỉ dẫn làm được thay vì ném nguyên văn osascript ra.
  async ytAction(chatId, fn) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof NoTabError) {
        await this.tg.send(chatId, `⚠️ ${e.message}.\n${await explainNoTab()}`);
        return null;
      }
      if (e instanceof NoAccessError) {
        await this.tg.send(chatId, `⚠️ ${e.message}.\n${ACCESS_HELP}`, true);
        return null;
      }
      throw e;
    }
  }

  async handle(update) {
    const msg = update.message;
    if (!msg?.from || !msg?.chat) return;
    const text = (msg.text || msg.caption || '').trim();
    const file = incomingFile(msg);
    // Tin không có chữ và cũng không có file (sticker, join/leave…) -> bỏ qua.
    if (!text && !file) return;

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

    // Có file gửi lên -> lưu vào thư mục hiện tại của phiên. Caption (nếu có)
    // KHÔNG được coi là lệnh, để khỏi vô tình chạy shell khi gửi kèm chú thích.
    if (file) return this.saveIncoming(chatId, sess, file);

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
      case '/y':
        return this.approveAndRerun(chatId, sess, arg === 'all' ? 'all' : 'edits');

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

      case '/profile': {
        const profiles = listChromeProfiles();
        if (!profiles.length) {
          return this.tg.send(chatId, 'Không đọc được danh sách profile Chrome (chưa cài Chrome, hoặc chưa mở lần nào?).');
        }
        if (!arg) {
          const lines = profiles.map((pr, i) => {
            const mark = pr.dir === sess.chromeProfile ? '▶' : ' ';
            return `${mark} <b>${i + 1}.</b> ${esc(profileLabel(pr))}${pr.lastUsed ? ' · <i>dùng gần nhất</i>' : ''}`;
          });
          const cur = sess.chromeProfile
            ? `<code>${esc(sess.chromeProfile)}</code>`
            : '<i>chưa chọn — Chrome tự quyết cửa sổ nào</i>';
          return this.tg.send(
            chatId,
            `<b>Profile Chrome</b> — đang dùng: ${cur}\n\n${lines.join('\n')}\n\n` +
              'Chọn: <code>/profile &lt;số|tên|email&gt;</code> · bỏ chọn: <code>/profile off</code>',
            true,
          );
        }
        if (arg === 'off' || arg === 'none') {
          sess.chromeProfile = '';
          return this.tg.send(chatId, '🌐 Đã bỏ chọn profile — Chrome sẽ tự quyết cửa sổ nào.');
        }
        const picked = resolveProfile(profiles, arg);
        if (!picked) {
          return this.tg.send(chatId, `Không có profile nào khớp "${esc(arg)}". Gõ /profile để xem danh sách.`, true);
        }
        sess.chromeProfile = picked.dir;
        return this.tg.send(chatId, `🌐 Profile Chrome: <b>${esc(profileLabel(picked))}</b>`, true);
      }

      // Mở URL hoặc app trên máy chạy bot. Cần phiên GUI (Aqua) — chạy qua
      // ssh hay daemon không có session thì `open` sẽ báo lỗi.
      case '/open': {
        if (!arg) {
          return this.tg.send(
            chatId,
            'Dùng: <code>/open &lt;url&gt;</code> hoặc <code>/open &lt;tên app&gt;</code>\n' +
              'VD: <code>/open youtube.com</code> · <code>/open Google Chrome</code>',
            true,
          );
        }
        return this.execGuarded(chatId, sess, (signal) =>
          runShell({ tg: this.tg, chatId, cfg: this.cfg, session: sess, cmdline: openCmd(arg, sess.chromeProfile), signal }),
        );
      }

      case '/yt': {
        // Không có từ khoá -> mở trang chủ.
        if (!arg) {
          await this.tg.send(chatId, '▶️ Mở YouTube');
          return this.execGuarded(chatId, sess, (signal) =>
            runShell({ tg: this.tg, chatId, cfg: this.cfg, session: sess, cmdline: chromeUrlCmd(HOME_URL, sess.chromeProfile), signal }),
          );
        }
        // Có từ khoá -> tra videoId của kết quả đầu rồi mở thẳng trang phát,
        // khỏi phải bấm chọn bằng tay trên trang kết quả.
        return this.execGuarded(chatId, sess, async (signal) => {
          let url;
          try {
            const v = await firstVideo(arg, signal);
            url = watchUrl(v.id);
            const meta = videoLabel(v);
            await this.tg.send(
              chatId,
              `▶️ <b>${esc(v.title || arg)}</b>${meta ? `\n${esc(meta)}` : ''}`,
              true,
            );
          } catch (e) {
            // Bóc không được (YouTube đổi layout, mạng lỗi, bị huỷ) -> vẫn mở
            // trang kết quả để việc không đứt hẳn.
            if (signal.aborted) return;
            url = searchUrl(arg);
            await this.tg.send(
              chatId,
              `⚠️ Không lấy được bài đầu (${esc(e.message)}) — mở trang kết quả.`,
              true,
            );
          }
          await runShell({ tg: this.tg, chatId, cfg: this.cfg, session: sess, cmdline: chromeUrlCmd(url, sess.chromeProfile), signal });
        });
      }

      case '/paste': {
        return this.execGuarded(chatId, sess, async (signal) => {
          const clip = await readClipboard(signal);
          if (!clip.trim()) return this.tg.send(chatId, 'Clipboard đang trống.');
          await this.tg.sendChunked(chatId, clip, true);
        });
      }

      case '/copy': {
        if (!arg) return this.tg.send(chatId, 'Dùng: /copy <text> — đẩy text lên clipboard của máy.');
        return this.execGuarded(chatId, sess, async () => {
          await writeClipboard(arg);
          await this.tg.send(chatId, `📋 Đã copy ${arg.length} ký tự vào clipboard của máy.`);
        });
      }

      case '/vol': {
        return this.execGuarded(chatId, sess, async (signal) => {
          if (arg) {
            const n = Number(arg);
            if (!Number.isFinite(n) || n < 0 || n > 100) {
              return this.tg.send(chatId, 'Dùng: /vol <0-100>, hoặc /vol để xem mức hiện tại.');
            }
            await setVolume(n, signal);
          }
          const { volume, muted } = await getVolume(signal);
          await this.tg.send(chatId, `🔊 Âm lượng: <b>${volume}</b>${muted ? ' · đang tắt tiếng' : ''}`, true);
        });
      }

      case '/mute':
      case '/unmute': {
        return this.execGuarded(chatId, sess, async (signal) => {
          const on = cmd === '/mute';
          await setMuted(on, signal);
          await this.tg.send(chatId, on ? '🔇 Đã tắt tiếng.' : '🔊 Đã bật tiếng.');
        });
      }

      case '/status': {
        return this.execGuarded(chatId, sess, async (signal) => {
          const st = await sysStatus(signal);
          const row = (k, v) => (v == null ? '' : `${k}: <b>${esc(String(v))}</b>\n`);
          await this.tg.send(
            chatId,
            `<b>${esc(st.hostname)}</b>\n` +
              row('🔋 Pin', st.battery) +
              row('💾 Đĩa', st.disk) +
              row('🔊 Âm lượng', st.volume == null ? null : `${st.volume}${st.muted ? ' (tắt tiếng)' : ''}`) +
              row('📶 WiFi', st.ssid) +
              row('🌐 IP', st.ip) +
              row('🔗 Tailscale', st.tailscale) +
              row('⏱️ Uptime', st.uptime) +
              row('📈 Load', st.load) +
              `📁 ${esc(sess.cwd)}`,
            true,
          );
        });
      }

      case '/optimize': {
        return this.execGuarded(chatId, sess, async (signal) => {
          await this.tg.send(chatId, '🔍 Đang đo RAM, ổ đĩa và quét rác…');
          return this.sendOptimize(chatId, signal);
        });
      }

      case '/ram': {
        return this.execGuarded(chatId, sess, (signal) => this.sendRam(chatId, signal));
      }

      case '/clean': {
        return this.execGuarded(chatId, sess, async (signal) => {
          await this.tg.send(chatId, '🔍 Đang quét rác…');
          const found = await scanJunk(signal);
          if (!found.length) return this.tg.send(chatId, 'Không tìm thấy gì để dọn.');
          const size = (t) => (t.items != null ? `${t.items} mục` : formatBytes(t.bytes));
          const total = found.reduce((n, t) => n + (t.bytes || 0), 0);
          const buttons = found.map((t) => [{ text: `${t.label} · ${size(t)}`, data: `cl:${t.key}` }]);
          buttons.push([{ text: '🧹 Dọn tất cả', data: 'cl:all' }, { text: '✖️ Huỷ', data: 'cl:no' }]);
          await this.tg.sendButtons(
            chatId,
            `🧹 <b>Rác trên máy</b> — khoảng <b>${formatBytes(total)}</b>\n` +
              found.map((t) => `${t.label}: <b>${size(t)}</b>`).join('\n') +
              '\n\nChọn mục cần dọn. Cache sẽ được tạo lại khi cần (build Gradle/Flutter lần sau sẽ chậm hơn).',
            buttons,
          );
        });
      }

      case '/lock': {
        return this.execGuarded(chatId, sess, async (signal) => {
          await this.tg.send(chatId, '🔒 Đang khoá máy…');
          await lockScreen(signal);
        });
      }

      case '/sleep': {
        return this.execGuarded(chatId, sess, async (signal) => {
          // Gửi tin TRƯỚC khi ngủ: máy ngủ rồi thì không gửi được nữa.
          await this.tg.send(chatId, '😴 Cho máy ngủ…');
          await sleepNow(signal);
        });
      }

      case '/awake': {
        if (arg === 'off') {
          if (!sess.caffeinatePid) return this.tg.send(chatId, 'Không có chế độ chống ngủ nào đang bật.');
          const ok = stopCaffeinate(sess.caffeinatePid);
          sess.caffeinatePid = null;
          return this.tg.send(chatId, ok ? '💤 Đã tắt chống ngủ.' : 'Chống ngủ đã tự hết hạn trước đó.');
        }
        const mins = arg ? Number(arg) : 0;
        if (arg && (!Number.isFinite(mins) || mins <= 0)) {
          return this.tg.send(chatId, 'Dùng: /awake <số phút> · /awake (không giới hạn) · /awake off');
        }
        // Chỉ giữ 1 tiến trình cho mỗi phiên, tránh nuôi cả đàn caffeinate.
        if (sess.caffeinatePid) stopCaffeinate(sess.caffeinatePid);
        sess.caffeinatePid = startCaffeinate(mins);
        return this.tg.send(
          chatId,
          mins > 0 ? `☕ Chống ngủ ${mins} phút (pid ${sess.caffeinatePid}).` : `☕ Chống ngủ đến khi /awake off (pid ${sess.caffeinatePid}).`,
        );
      }

      // Chạy Claude song song: bắn việc rồi trả về ngay, KHÔNG giữ khoá của phiên.
      case '/bg': {
        if (!this.cfg.claudeEnabled) {
          return this.tg.send(chatId, 'Claude chưa được bật trong cấu hình (claude_enabled=false).');
        }
        if (!arg) {
          return this.tg.send(
            chatId,
            'Dùng: <code>/bg &lt;việc cần làm&gt;</code> — chạy nền, trả về ngay.\n' +
              'Đang nối phiên nào (sau <code>/c</code> hoặc <code>/resume</code>) thì /bg đưa ' +
              'CHÍNH phiên đó vào chạy nền, giữ nguyên ngữ cảnh. Muốn phiên mới: <code>/newchat</code> trước.\n' +
              'Việc chạy trong thư mục hiện tại, nên muốn song song mà không đạp lên nhau thì ' +
              '<code>cd</code> sang worktree khác trước mỗi lần /bg.\n' +
              'Xem: <code>/agents</code> · kết quả: <code>/result &lt;id&gt;</code>',
            true,
          );
        }
        // Có phiên đang nối (sau /c hoặc /resume) -> đưa CHÍNH phiên đó vào
        // chạy nền, giữ nguyên ngữ cảnh. Muốn phiên mới thì /newchat trước.
        const resumeId = sess.claudeSessionId || '';
        const r = await startAgent(this.cfg, sess.cwd, arg, resumeId);
        if (r.error) return this.tg.send(chatId, `⚠️ Không bắn được việc: ${esc(r.error)}`, true);
        // Nhớ ai bắn việc gì để báo kết quả về đúng chat khi xong.
        this.watched.set(r.id, { chatId, state: null });
        // Nói rõ đang nối phiên cũ hay mở phiên mới — đừng để phải đoán.
        const named = sess.sessionList.find((x) => x.id === resumeId);
        const how = !resumeId
          ? '🆕 phiên mới'
          : r.copy
            ? `🍴 bản copy của <code>${esc(resumeId.slice(0, 8))}</code> (ngữ cảnh vẫn giữ)`
            : `🔗 nối tiếp ${named?.title ? `🏷️ <b>${esc(named.title)}</b>` : `<code>${esc(resumeId.slice(0, 8))}</code>`}`;
        return this.tg.send(
          chatId,
          `🚀 Đã bắn nền <code>${esc(r.id)}</code> · ${how}\n📁 ${esc(sess.cwd)}\n<i>${esc(arg.slice(0, 120))}</i>\n\n` +
            'Bot sẽ báo khi xong. <code>/agents</code> để xem, <code>/result ' + esc(r.id) + '</code> để lấy kết quả.',
          true,
        );
      }

      case '/agents': {
        const { agents, error } = await listAgents(this.cfg);
        if (error) return this.tg.send(chatId, `⚠️ ${esc(error)}`, true);
        if (!agents.length) return this.tg.send(chatId, 'Không có phiên nền nào. Bắn việc bằng /bg <việc>.');
        const lines = agents.map((a) => {
          const ic = STATE_ICON[a.state] || '•';
          const dir = path.basename(a.cwd || '');
          return `${ic} <code>${esc(a.id)}</code> · ${esc(String(a.state))} · 📁${esc(dir)}\n   <i>${esc(String(a.name || '').slice(0, 60))}</i>`;
        });
        return this.tg.send(
          chatId,
          `<b>${agents.length} phiên nền</b>\n${lines.join('\n')}\n\n<code>/result &lt;id&gt;</code> · <code>/stopagent &lt;id&gt;</code>`,
          true,
        );
      }

      case '/result': {
        if (!arg) return this.tg.send(chatId, 'Dùng: /result <id> — lấy câu trả lời cuối của phiên nền.');
        const { agents, error } = await listAgents(this.cfg);
        if (error) return this.tg.send(chatId, `⚠️ ${esc(error)}`, true);
        const a = agents.find((x) => x.id === arg || x.id.startsWith(arg));
        if (!a) return this.tg.send(chatId, `Không thấy phiên nền <code>${esc(arg)}</code>. Gõ /agents để xem.`, true);
        const txt = lastAnswer(a.cwd, a.sessionId);
        if (!txt) {
          return this.tg.send(
            chatId,
            `${STATE_ICON[a.state] || '•'} <code>${esc(a.id)}</code> · ${esc(String(a.state))} — chưa có câu trả lời nào trong transcript.`,
            true,
          );
        }
        await this.tg.send(chatId, `${STATE_ICON[a.state] || '•'} <code>${esc(a.id)}</code> · ${esc(String(a.state))}`, true);
        return this.tg.sendChunked(chatId, txt, false);
      }

      case '/stopagent': {
        if (!arg) return this.tg.send(chatId, 'Dùng: /stopagent <id> · /stopagent <id> rm (xoá hẳn)');
        const [id, sub] = arg.split(/\s+/);
        const r = sub === 'rm' ? await removeAgent(this.cfg, id) : await stopAgent(this.cfg, id);
        this.watched.delete(id);
        return this.tg.send(
          chatId,
          r.ok ? `🛑 ${esc(r.out || id)}` : `⚠️ ${esc(r.out.slice(0, 300))}`,
          true,
        );
      }

      case '/screenshot':
      case '/ss': {
        return this.execGuarded(chatId, sess, async (signal) => {
          // "full" -> PNG gửi dạng document, không bị Telegram nén lại.
          const asDoc = /^(full|doc)$/i.test(arg);
          const pick = /^\d+$/.test(arg) ? Number(arg) : 0;
          const total = await countDisplays(signal);
          if (pick && (pick < 1 || pick > total)) {
            return this.tg.send(chatId, `Máy này có ${total} màn hình. Dùng /ss 1…${total}, hoặc /ss để chụp hết.`);
          }
          const targets = pick ? [pick] : Array.from({ length: total }, (_, i) => i + 1);
          for (const d of targets) {
            const file = await capture({ display: d, jpeg: !asDoc, signal });
            try {
              const cap = total > 1 ? `🖼️ Màn hình ${d}/${total}` : '🖼️ Màn hình';
              if (asDoc) await this.tg.sendDocument(chatId, file);
              else await this.tg.sendPhoto(chatId, file, cap);
            } finally {
              await fsp.unlink(file).catch(() => {});
            }
          }
        });
      }

      case '/pause':
      case '/play': {
        return this.execGuarded(chatId, sess, async (signal) => {
          const ok = await this.ytAction(chatId, async () => {
            await togglePlay(signal);
            return true;
          });
          // "k" là phím ĐẢO trạng thái nên không tự biết chiều nào. Đã thử suy
          // ra bằng power assertion "Playing audio" của Chrome nhưng nó nhả trễ
          // vài giây -> báo sai chiều. Thà báo trung tính còn hơn báo sai.
          if (ok) await this.tg.send(chatId, '⏯️ Đã đảo phát/tạm dừng.');
        });
      }

      case '/next': {
        return this.execGuarded(chatId, sess, async (signal) => {
          const before = await this.ytAction(chatId, () => currentYoutubeUrl(signal));
          if (before == null) return;
          const ok = await this.ytAction(chatId, async () => {
            await nextVideo(signal);
            return true;
          });
          if (!ok) return;
          // Chờ YouTube đổi URL; không đổi thì gần như chắc là video lẻ.
          let after = before;
          for (let i = 0; i < 8 && after === before; i++) {
            await sleep(1000);
            after = await currentYoutubeUrl(signal).catch(() => after);
          }
          await this.tg.send(
            chatId,
            after !== before
              ? '⏭️ Đã chuyển bài tiếp theo.'
              : '⚠️ Không đổi bài — video lẻ không có bài tiếp. Mở bằng playlist/mix thì /next mới có tác dụng.',
          );
        });
      }

      case '/ytclose': {
        return this.execGuarded(chatId, sess, async (signal) => {
          const n = await this.ytAction(chatId, () => closeYoutubeTabs(signal));
          if (n == null) return;
          await this.tg.send(chatId, n > 0 ? `✖️ Đã đóng ${n} tab YouTube.` : 'Không có tab YouTube nào đang mở.');
        });
      }

      case '/quit': {
        if (!arg) return this.tg.send(chatId, 'Dùng: /quit <tên app>');
        // Quit "tử tế" qua AppleScript để app kịp lưu, khác hẳn kill -9.
        const script = `quit app "${arg.replaceAll('"', '')}"`;
        return this.execGuarded(chatId, sess, (signal) =>
          runShell({
            tg: this.tg,
            chatId,
            cfg: this.cfg,
            session: sess,
            cmdline: `osascript -e ${shellQuote(script)}`,
            signal,
          }),
        );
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
Gửi file/ảnh vào đây = lưu xuống thư mục hiện tại của máy.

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
/open &lt;url|app&gt; — mở URL trong browser, hoặc mở app
/yt &lt;từ khoá&gt; — phát luôn bài đầu tiên (bỏ trống = trang chủ)
/ss [số|full] — chụp màn hình (bỏ trống = chụp hết, full = PNG gốc)
/paste — lấy clipboard của máy về chat
/copy &lt;text&gt; — đẩy text lên clipboard của máy
/vol [0-100] · /mute · /unmute — âm lượng
/status — pin, đĩa, wifi, IP, uptime
/bg &lt;việc&gt; — chạy nền: nối phiên đang mở, hoặc /newchat để mở phiên mới
/agents — xem các phiên nền &amp; trạng thái
/result &lt;id&gt; — lấy câu trả lời của phiên nền
/stopagent &lt;id&gt; [rm] — dừng (hoặc xoá) phiên nền
/clean — quét &amp; dọn rác (cache app, Gradle, Dart, log, Thùng rác…)
/ram — xem RAM, swap &amp; đóng app ngốn RAM
/optimize — tổng hợp RAM + ổ đĩa + rác, tối ưu trong một chỗ
/lock · /sleep — khoá máy · cho máy ngủ
/awake [phút] · /awake off — chống ngủ
/pause · /play — tạm dừng / phát lại video YouTube
/next — bài tiếp theo
/ytclose — đóng mọi tab YouTube
/quit &lt;app&gt; — đóng app
/profile &lt;số|tên&gt; — chọn profile Chrome cho /open &amp; /yt
/mode — xem chế độ hiện tại
/pwd — thư mục hiện tại
/cancel · /stop — huỷ lệnh đang chạy
/reset — reset thư mục &amp; chế độ
/id — xem User ID / Chat ID
/help — trợ giúp

Shell: <code>${esc(this.cfg.shell)}</code> · Claude: ${claudeLine}`;
  }

  // Theo dõi các phiên nền do bot bắn ra và báo khi chúng xong hoặc bị chặn.
  // Chỉ gọi `claude agents` khi thực sự có việc đang theo dõi — đừng gọi mỗi 20s
  // suốt ngày chỉ để nhận về danh sách rỗng.
  async watchAgents() {
    const POLL_MS = 20_000;
    while (!this.stopping) {
      await sleep(POLL_MS);
      if (this.stopping || this.watched.size === 0) continue;
      try {
        const { agents, error } = await listAgents(this.cfg);
        if (error) continue; // lỗi tạm -> thử lại lượt sau, đừng spam người dùng
        for (const [id, info] of [...this.watched]) {
          const a = agents.find((x) => x.id === id);
          if (!a) {
            // Bị xoá ngoài bot (claude rm) -> thôi theo dõi, không báo gì.
            this.watched.delete(id);
            continue;
          }
          if (a.state === info.state) continue;
          info.state = a.state;
          if (isFinished(a.state)) {
            this.watched.delete(id);
            const txt = lastAnswer(a.cwd, a.sessionId);
            await this.tg.send(
              info.chatId,
              `${STATE_ICON[a.state] || '•'} Phiên nền <code>${esc(id)}</code> ${a.state === 'done' ? 'đã xong' : 'lỗi'}\n<i>${esc(String(a.name || '').slice(0, 80))}</i>`,
              true,
            );
            if (txt) await this.tg.sendChunked(info.chatId, txt, false);
          } else if (a.state === 'blocked') {
            await this.tg.send(
              info.chatId,
              `⏸️ Phiên nền <code>${esc(id)}</code> đang chờ bạn (blocked).\n` +
                `Mở bằng <code>claude attach ${esc(id)}</code> trên máy, hoặc <code>/stopagent ${esc(id)}</code>.`,
              true,
            );
          }
        }
      } catch (e) {
        console.error('watchAgents:', e.message);
      }
    }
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
    this.watchAgents().catch((e) => console.error('watchAgents:', e));
    let offset = 0;
    while (!this.stopping) {
      let updates;
      try {
        updates = await this.tg.getUpdates(offset);
      } catch (e) {
        if (this.stopping) return;
        console.error('getUpdates:', netError(e));
        await sleep(3000);
        continue;
      }
      for (const u of updates) {
        if (u.update_id >= offset) offset = u.update_id + 1;
        if (u.callback_query) {
          this.handleCallback(u.callback_query).catch((e) => console.error('callback:', e));
        } else {
          this.handle(u).catch((e) => console.error('handle:', e));
        }
      }
    }
  }
}

// Node bật Happy Eyeballs mặc định và chỉ cho MỖI địa chỉ 250ms để bắt tay TCP.
// api.telegram.org đặt ở châu Âu: RTT thực ~220ms, chỉ cần jitter là quá hạn ->
// undici báo ETIMEDOUT, nổi lên thành "fetch failed" khoảng 1/4 số lần gọi.
// Máy có IPv6 route chết (Tailscale, VPN) càng dễ gặp vì tốn thêm một lượt thử.
function tuneConnectTimeout() {
  const ms = Number(process.env.TT_CONNECT_ATTEMPT_TIMEOUT) || 5000;
  net.setDefaultAutoSelectFamilyAttemptTimeout?.(ms);
}

function main() {
  tuneConnectTimeout();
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
