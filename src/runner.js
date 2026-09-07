// Chạy lệnh shell / Claude Code và stream kết quả về Telegram.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Flusher } from './stream.js';
import { childEnv } from './config.js';

export const shellQuote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

// Sau khi tiến trình thoát, chờ nốt pipe bao lâu trước khi chốt kết quả.
const EXIT_GRACE_MS = 1500;

// Chạy `child`, stream stdout+stderr, kill cả process group khi signal bị abort.
function streamCmd({ tg, chatId, child, code, signal }) {
  return new Promise((resolve) => {
    const f = new Flusher(tg, chatId, code);
    let settled = false;
    let spawnErr = null;
    let graceTimer = null;

    child.stdout?.on('data', (d) => f.write(d));
    child.stderr?.on('data', (d) => f.write(d));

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
export async function runClaude({ tg, chatId, cfg, session, prompt, signal }) {
  const args = ['-p', prompt];
  if (session.claudeStarted) args.push('--continue');
  args.push(...cfg.claudeArgs);

  const child = spawn(cfg.claudeBin, args, {
    cwd: existsSync(session.cwd) ? session.cwd : cfg.startDir,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(cfg),
  });

  const { flusher, exitCode, error } = await streamCmd({
    tg,
    chatId,
    child,
    code: false,
    signal,
  });
  // Chỉ đánh dấu "đã có hội thoại" khi thực sự chạy XONG và thành công — chạy
  // hỏng (chưa đăng nhập, sai bin, bị huỷ) mà đánh dấu thì lần sau `--continue`
  // sẽ trỏ vào một phiên không tồn tại và hỏng luôn từ đó về sau.
  if (!error && !signal.aborted && exitCode === 0) session.claudeStarted = true;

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
    await tg.send(chatId, `⚠️ claude thoát với mã ${exitCode}`, false);
  } else if (flusher.sent === 0) {
    await tg.send(chatId, '✓ (Claude không trả về nội dung)', false);
  }
}
