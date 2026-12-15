// Chạy lệnh shell / Claude Code và stream kết quả về Telegram.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Flusher } from './stream.js';
import { childEnv, PERM_FLAG } from './config.js';
import { ClaudeTrace } from './claudeStream.js';
import { htmlEscape } from './telegram.js';
import { listAgents } from './bgagents.js';

export const shellQuote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

// Claude báo phiên đang bị một background session giữ.
//
// CỐ Ý khớp lỏng: câu chữ đã đổi giữa các bản Claude Code, và bản mới KHÔNG còn
// kèm id nào nữa —
//   2.1.273: "Session <sid> is running as a background session (<bgid>)."
//   2.1.286: "That session is running in the background."
// Regex cũ đòi cả hai id nên bản mới không khớp, và người dùng nhận lại nguyên
// văn lỗi thay vì nút bấm. Nên: phát hiện bằng câu lỏng, còn id thì TRA từ
// `claude agents --json` — đó là giao diện máy, ổn định hơn câu thông báo.
const BG_BUSY_RE = /\brunning\b[^.]{0,40}\bbackground\b/i;

// Một số bản kèm id nền trong ngoặc — rút ra được thì khỏi phải gọi
// `claude agents`. Đã gặp cả ba dạng:
//   "Session <sid> is running as a background session (<bgid>)."
//   "That session is running in the background (<bgid>)."
//   "That session is running in the background."          <- không có id nào
const BG_ID_RE = /\bbackground[^(]{0,30}\(([0-9a-z]{6,})\)/i;

// Dừng một background session để giải phóng hội thoại.
export function claudeStop(cfg, id) {
  return new Promise((resolve) => {
    const c = spawn(cfg.claudeBin, ['stop', id], { env: childEnv(cfg), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('error', (e) => resolve({ ok: false, out: e.message }));
    c.on('close', (code) => resolve({ ok: code === 0, out: out.trim() }));
  });
}

// Sau khi tiến trình thoát, chờ nốt pipe bao lâu trước khi chốt kết quả.
const EXIT_GRACE_MS = 1500;

// Chạy `child`, stream stdout+stderr, kill cả process group khi signal bị abort.
function streamCmd({ tg, chatId, child, code, signal, sink }) {
  return new Promise((resolve) => {
    // sink mặc định gom byte thô; runClaude truyền ClaudeTrace để đọc stream-json.
    const f = sink || new Flusher(tg, chatId, code);
    let settled = false;
    let spawnErr = null;
    let graceTimer = null;

    child.stdout?.on('data', (d) => f.write(d));
    // Claude in log/cảnh báo ra stderr nhưng stdout mới là JSON — không trộn vào nhau.
    child.stderr?.on('data', (d) => (f.writeErr ? f.writeErr(d) : f.write(d)));

    const stopLoop = f.startLoop();

    const killGroup = () => {
      if (child.pid == null) return;
      // Diệt cả nhóm tiến trình để không sót tiến trình cháu.
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* đã chết */
        }
      }
    };

    if (signal.aborted) killGroup();
    else signal.addEventListener('abort', killGroup, { once: true });

    const settle = async (exitCode) => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      stopLoop();
      signal.removeEventListener('abort', killGroup);
      // Ngừng gom output nhưng vẫn xả pipe vào hư không: nếu để pipe đầy, tiến
      // trình nền còn sống sẽ bị block khi ghi stdout.
      for (const s of [child.stdout, child.stderr]) {
        s?.removeAllListeners('data');
        s?.resume();
      }
      child.unref();
      await f.drain(true);
      resolve({ flusher: f, exitCode, error: spawnErr });
    };

    child.on('error', (err) => {
      spawnErr = err;
      settle(null);
    });
    // 'close' chỉ đến khi MỌI bên giữ pipe đã đóng. Lệnh dạng `npm run dev &`
    // để tiến trình nền giữ stdout -> 'close' không bao giờ tới và cả phiên chat
    // bị kẹt ở trạng thái "đang chạy". Nên chốt theo 'exit' + một nhịp chờ.
    child.on('exit', (exitCode) => {
      graceTimer = setTimeout(() => settle(exitCode), EXIT_GRACE_MS);
    });
    child.on('close', (exitCode) => settle(exitCode));
  });
}

// Chạy lệnh shell, giữ cwd giữa các lần gọi.
export async function runShell({ tg, chatId, cfg, session, cmdline, signal }) {
  let oldCwd = session.cwd;
  if (!existsSync(oldCwd)) {
    // Thư mục đang đứng đã bị xoá/unmount — quay về thư mục khởi đầu.
    oldCwd = cfg.startDir || os.homedir();
    session.cwd = oldCwd;
    await tg.send(chatId, `⚠️ Thư mục cũ không còn, quay về 📁 ${oldCwd}`, false);
  }
  const metaPath = path.join(os.tmpdir(), `tt-meta-${crypto.randomUUID()}`);

  // Trap EXIT ghi PWD + exit code ra file meta ngay trước khi shell thoát — nhờ
  // vậy `cd` của user được giữ lại, và lệnh có `exit N` vẫn báo đúng mã lỗi.
  const script =
    `__tt_save() { __tt_ec=$?; printf '%s\\n%d\\n' "$PWD" "$__tt_ec" > ${shellQuote(metaPath)} 2>/dev/null; }\n` +
    `trap __tt_save EXIT\n` +
    `${cmdline}\n`;

  const child = spawn(cfg.shell, [...cfg.shellArgs, script], {
    cwd: oldCwd,
    detached: true, // tạo process group riêng -> kill được cả cây tiến trình
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(cfg),
  });

  const { flusher, error } = await streamCmd({ tg, chatId, child, code: true, signal });

  let newCwd = oldCwd;
  let exitCode = 0;
  let haveMeta = false;
  try {
    const raw = await fs.readFile(metaPath, 'utf8');
    const lines = raw.replace(/\n+$/, '').split('\n');
    if (lines.length >= 2) {
      if (lines[0].trim()) newCwd = lines[0];
      const ec = Number.parseInt(lines[1].trim(), 10);
      if (Number.isFinite(ec)) {
        exitCode = ec;
        haveMeta = true;
      }
    }
  } catch {
    /* lệnh bị kill trước khi ghi meta */
  }
  fs.unlink(metaPath).catch(() => {});

  if (newCwd !== oldCwd) session.cwd = newCwd;

  const parts = [];
  if (signal.reason === 'timeout') parts.push('⏱️ hết thời gian, đã huỷ');
  else if (signal.aborted) parts.push('🛑 đã huỷ');
  else {
    if (!haveMeta && error) parts.push(`⚠️ ${error.message}`);
    if (flusher.sent === 0 && haveMeta && exitCode === 0) parts.push('✓ (không có output)');
    if (exitCode !== 0) parts.push(`exit ${exitCode}`);
  }
  if (newCwd !== oldCwd) parts.push(`📁 ${newCwd}`);
  if (parts.length) await tg.send(chatId, parts.join(' · '), false);
}

// Chạy Claude Code ở chế độ headless (`claude -p`), giữ mạch hội thoại bằng --continue.
export async function runClaude({ tg, chatId, cfg, session, prompt, signal, permMode, fork }) {
  // permMode: mức quyền dùng RIÊNG cho lượt này (lệnh /yes). Không có thì lấy
  // mức của phiên.
  const level = permMode || session.permMode || cfg.claudePermissionMode;
  // stream-json: thấy được Claude gọi tool gì theo thời gian thực, và bắt được
  // sự kiện permission_denied. --verbose là bắt buộc khi dùng chung với -p.
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
  if (PERM_FLAG[level]) args.push('--permission-mode', PERM_FLAG[level]);
  // Đã /resume vào một phiên cụ thể -> bám đúng phiên đó. Không thì --continue
  // (nối phiên gần nhất của thư mục hiện tại).
  if (session.claudeSessionId) args.push('--resume', session.claudeSessionId);
  else if (session.claudeStarted) args.push('--continue');
  // Phiên đích đang bị một background session giữ -> tách ra một bản copy thay
  // vì đâm vào nhau. Fork sinh ID MỚI, nên phải lưu lại ID mà stream trả về.
  if (fork && (session.claudeSessionId || session.claudeStarted)) args.push('--fork-session');
  args.push(...cfg.claudeArgs);

  const child = spawn(cfg.claudeBin, args, {
    cwd: existsSync(session.cwd) ? session.cwd : cfg.startDir,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(cfg),
  });

  const trace = new ClaudeTrace(tg, chatId, session.trace !== false);
  const { exitCode, error } = await streamCmd({
    tg,
    chatId,
    child,
    code: false,
    signal,
    sink: trace,
  });
  // Chỉ đánh dấu "đã có hội thoại" khi thực sự chạy XONG và thành công — chạy
  // hỏng (chưa đăng nhập, sai bin, bị huỷ) mà đánh dấu thì lần sau `--continue`
  // sẽ trỏ vào một phiên không tồn tại và hỏng luôn từ đó về sau.
  if (!error && !signal.aborted && exitCode === 0) session.claudeStarted = true;
  // Bám đúng phiên mà Claude thực sự dùng. Không làm việc này thì --continue sẽ
  // tự chọn phiên MỚI NHẤT trong thư mục ở lượt sau — có thể là phiên của một
  // background agent, và ta lại đâm vào nó.
  if (trace.sessionId && exitCode === 0 && !signal.aborted) {
    session.claudeSessionId = trace.sessionId;
  }

  if (signal.reason === 'timeout') {
    await tg.send(chatId, '⏱️ Claude hết thời gian, đã huỷ.', false);
  } else if (signal.aborted) {
    await tg.send(chatId, '🛑 Đã huỷ.', false);
  } else if (error) {
    await tg.send(
      chatId,
      `⚠️ claude: ${error.message}\n(kiểm tra: đã cài \`claude\` và đăng nhập cho user này chưa? Nếu chạy dưới dịch vụ nền, thêm đường dẫn vào "extra_path".)`,
      false,
    );
  } else if (exitCode !== 0) {
    if (BG_BUSY_RE.test(trace.stderr)) {
      // Tra id phiên nền đang giữ hội thoại này. Biết id thì mới đưa được nút
      // "dừng nền rồi tiếp"; không biết thì vẫn còn fork và mở mới.
      // Ưu tiên id in ngay trong thông báo; không có thì tra qua session id.
      let bgId = BG_ID_RE.exec(trace.stderr)?.[1] || '';
      const want = session.claudeSessionId || trace.sessionId || '';
      if (!bgId && want) {
        const { agents } = await listAgents(cfg);
        bgId = (agents || []).find((a) => a.sessionId === want)?.id || '';
      }
      const rows = [[{ text: '🍴 Tách bản copy', data: 'f:fork' }]];
      if (bgId) rows.push([{ text: 'Dừng nền rồi tiếp', data: `f:stop:${bgId}` }]);
      rows.push([{ text: '🆕 Hội thoại mới', data: 'f:new' }]);
      await tg.sendButtons(
        chatId,
        `⛔ Hội thoại này đang bị một <b>background session</b> giữ` +
          (bgId ? ` (<code>${htmlEscape(bgId)}</code>)` : '') +
          '.\n\nChọn cách đi tiếp:' +
          (bgId ? '' : '\n<i>Không tra được id phiên nền — gõ /agents để xem.</i>'),
        rows,
      );
    } else {
      const detail = trace.stderr.trim().split('\n').pop() || '';
      await tg.send(chatId, `⚠️ claude thoát với mã ${exitCode}${detail ? `\n${detail}` : ''}`, false);
    }
  } else if (trace.sent === 0 && !trace.denied.length) {
    await tg.send(chatId, '✓ (Claude không trả về nội dung)', false);
  }

  // Bị chặn quyền -> đưa nút bấm ngay, khỏi phải gõ /yes. Vẫn nhắc lệnh gõ tay
  // vì nút có thể hỏng (Telegram cũ, bot bị restart giữa lúc chờ).
  if (trace.denied.length && !signal.aborted) {
    const names = [...new Set(trace.denied)].join(', ');
    await tg.sendButtons(
      chatId,
      `⛔ Claude bị chặn ở: <b>${names}</b>\n\nDuyệt rồi chạy lại prompt vừa rồi?`,
      [
        [
          { text: '✅ Duyệt sửa file & lệnh', data: 'y:edits' },
          { text: '⚠️ Duyệt tất cả', data: 'y:all' },
        ],
        [{ text: '✖️ Thôi', data: 'y:no' }],
      ],
    );
  }

  // Tóm tắt chi phí/thời lượng — chỉ khi đang bật tường thuật.
  const r = trace.result;
  if (r && session.trace !== false && !signal.aborted) {
    const bits = [];
    if (typeof r.duration_ms === 'number') bits.push(`⏱️ ${(r.duration_ms / 1000).toFixed(1)}s`);
    if (typeof r.num_turns === 'number') bits.push(`${r.num_turns} lượt`);
    if (typeof r.total_cost_usd === 'number') bits.push(`$${r.total_cost_usd.toFixed(4)}`);
    if (bits.length) await tg.send(chatId, bits.join(' · '), false);
  }
}
