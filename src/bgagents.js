// Chạy nhiều phiên Claude song song bằng background session của chính Claude Code.
//
// Vì sao đi đường này thay vì bỏ khoá 1-lệnh-một-lúc trong bot: `claude --bg`
// trả về NGAY, nên tiến trình con thoát tức thì và khoá tự nhả — song song thật
// mà không phải sửa gì trong execGuarded, và phiên sống qua cả lúc restart bot.
//
// Ba chi tiết đã đo thực tế, đừng làm ngược lại:
//   1. `--bg` XUNG ĐỘT với `-p`. Prompt là positional: `claude --bg '<task>'`.
//      Dùng -p thì Claude từ chối vì job sẽ không attach được.
//   2. `claude logs <id>` trả OUTPUT TERMINAL thô (ANSI + khung TUI), và phiên
//      xong thì terminal đã bị xoá nên chỉ còn banner. KHÔNG lấy kết quả ở đây.
//   3. Kết quả thật nằm trong transcript JSONL: dòng type="assistant" cuối cùng.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childEnv } from './config.js';
import { projectDir } from './sessions.js';

const TIMEOUT_MS = 30_000;
const TAIL_BYTES = 512 * 1024; // đủ chứa lượt trả lời cuối, kể cả khi dài

function run(cfg, args) {
  return new Promise((resolve) => {
    execFile(
      cfg.claudeBin,
      args,
      { timeout: TIMEOUT_MS, env: childEnv(cfg), maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = `${stdout || ''}${stderr || ''}`.trim();
        resolve({ ok: !err, out });
      },
    );
  });
}

// Bắn một việc chạy nền. Trả về { id } hoặc { error }.
//
// Muốn nhiều việc song song mà không đạp lên nhau thì gọi hàm này với `cwd` là
// các git worktree khác nhau. Đã thử `claude --bg --worktree` (v2.1.273): nó in
// ra id, exit 0, rồi chết ngay — `claude logs` báo "job not found" và không có
// worktree nào được tạo. Nên tự tạo worktree rồi truyền cwd, đừng dựa vào cờ đó.
// resumeId -> đưa MỘT PHIÊN CÓ SẴN vào chạy nền. Ngữ cảnh cũ LUÔN được giữ,
// nhưng id thì tuỳ, đã đo hai trường hợp:
//   - phiên do foreground tạo, không bị job nền nào giữ -> chạy tiếp ĐÚNG phiên
//     đó: id nền = 8 ký tự đầu của session id, sessionId không đổi.
//   - phiên đang bị một job nền giữ (kể cả khi state đã là `done`, chừng nào
//     chưa `claude rm`) -> Claude tách một BẢN COPY, id và sessionId đều mới.
// Cờ `copy` trả về để chỗ gọi nói đúng cho người dùng biết là trường hợp nào.
export function startAgent(cfg, cwd, prompt, resumeId = '') {
  return new Promise((resolve) => {
    const args = ['--bg'];
    if (resumeId) args.push('--resume', resumeId);
    args.push(prompt);
    const c = spawn(cfg.claudeBin, args, {
      cwd: fs.existsSync(cwd) ? cwd : undefined,
      env: childEnv(cfg),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => c.kill('SIGKILL'), TIMEOUT_MS);
    c.on('error', (e) => {
      clearTimeout(timer);
      resolve({ error: e.message });
    });
    c.on('close', () => {
      clearTimeout(timer);
      // Dòng Claude in ra: "backgrounded · 85c10f36"
      const m = /backgrounded[^0-9a-f]*([0-9a-f]{6,})/i.exec(out);
      if (!m) return resolve({ error: out.split('\n')[0]?.slice(0, 300) || 'không đọc được id' });
      // Nối đúng phiên thì id nền là tiền tố của session id; khác đi tức là
      // Claude đã tách một bản copy vì phiên gốc đang chạy.
      const copy = Boolean(resumeId) && !resumeId.startsWith(m[1]);
      resolve({ id: m[1], copy });
    });
  });
}

// Danh sách phiên nền. `claude agents` đòi TTY, nên buộc phải dùng --json.
export async function listAgents(cfg) {
  const { ok, out } = await run(cfg, ['agents', '--json']);
  if (!ok) return { error: out.split('\n')[0]?.slice(0, 200) || 'không gọi được claude agents' };
  try {
    const all = JSON.parse(out);
    return { agents: all.filter((a) => a.kind === 'background' && a.id) };
  } catch {
    return { error: 'claude agents --json trả về dữ liệu không đọc được' };
  }
}

export const stopAgent = (cfg, id) => run(cfg, ['stop', id]);
export const removeAgent = (cfg, id) => run(cfg, ['rm', id]);

// Đọc câu trả lời cuối của một phiên từ transcript. Chỉ đọc phần CUỐI file:
// transcript có thể vài MB và ta chỉ cần lượt trả lời sau cùng.
export function lastAnswer(cwd, sessionId) {
  const file = path.join(projectDir(cwd), `${sessionId}.jsonl`);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const len = size - start;
    if (len <= 0) return '';
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, start);
    let best = '';
    for (const line of b.toString('utf8').split('\n')) {
      let d;
      try {
        d = JSON.parse(line); // dòng cụt ở mép lát cắt -> bỏ
      } catch {
        continue;
      }
      if (d.type !== 'assistant') continue;
      const blocks = d.message?.content;
      if (!Array.isArray(blocks)) continue;
      const txt = blocks
        .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
        .map((x) => x.text)
        .join('\n')
        .trim();
      if (txt) best = txt; // dòng sau ghi đè -> lượt trả lời cuối cùng
    }
    return best;
  } catch {
    return '';
  } finally {
    if (fd !== undefined)
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
  }
}

export const STATE_ICON = { working: '🔄', blocked: '⏸️', done: '✅', error: '⚠️' };

// Trạng thái nào là đã dừng hẳn — dùng để biết khi nào báo kết quả.
export const isFinished = (state) => state === 'done' || state === 'error';
