// Đọc danh sách hội thoại Claude Code đã có sẵn trên máy.
//
// Claude Code lưu mỗi hội thoại thành 1 file JSONL:
//   ~/.claude/projects/<cwd, ký tự lạ đổi thành "-">/<session-id>.jsonl
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const projectDir = (cwd) =>
  path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));

const HEAD_BYTES = 64 * 1024; // đủ gặp tin nhắn người dùng đầu tiên; file phiên có thể tới vài MB

function readSlice(file, atEnd) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = atEnd ? Math.max(0, size - HEAD_BYTES) : 0;
    const len = Math.min(HEAD_BYTES, size - start);
    if (len <= 0) return '';
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, start);
    return b.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

// Rút hai thứ nhận diện một phiên:
//  - title  : tên bạn tự đặt (claude -n / đổi tên trong phiên) -> dòng "custom-title"
//  - prompt : tin nhắn NGƯỜI DÙNG đầu tiên, dùng khi phiên chưa được đặt tên
// Dòng "custom-title" được Claude ghi lặp lại suốt file, nên đọc cả đầu lẫn cuối
// mới chắc lấy được tên MỚI NHẤT (trường hợp đổi tên giữa chừng).
function readMeta(file) {
  let title = '';
  let prompt = '';
  for (const chunk of [readSlice(file, false), readSlice(file, true)]) {
    for (const line of chunk.split('\n')) {
      let d;
      try { d = JSON.parse(line); } catch { continue; } // dòng cụt ở mép lát cắt
      if (d.type === 'custom-title' && d.customTitle) {
        title = String(d.customTitle); // dòng sau ghi đè dòng trước -> tên mới nhất
      } else if (!prompt && d.type === 'user') {
        const c = d.message?.content;
        const t =
          typeof c === 'string' ? c
          : Array.isArray(c) ? (c.find((x) => x?.type === 'text')?.text ?? '')
          : '';
        // Bỏ dòng bắt đầu bằng "<": caveat/lệnh Claude Code tự chèn, không tả được phiên.
        if (t && !t.startsWith('<')) prompt = t.replace(/\s+/g, ' ').trim();
      }
    }
  }
  return { title: title.trim(), prompt };
}

export function listSessions(cwd, limit = 10) {
  let names;
  try {
    names = fs.readdirSync(projectDir(cwd)).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return []; // thư mục chưa từng chạy Claude
  }
  const dir = projectDir(cwd);
  return names
    .map((f) => {
      try {
        return { id: path.basename(f, '.jsonl'), mtime: fs.statSync(path.join(dir, f)).mtimeMs, file: path.join(dir, f) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime)
    // Chỉ đọc nội dung của những phiên mới nhất — tránh quét cả thư mục vài chục MB.
    .slice(0, limit * 3)
    .map((s) => ({ ...s, ...readMeta(s.file) }))
    .filter((s) => s.title || s.prompt) // bỏ phiên rỗng / phụ trợ, không có gì để nhận diện
    .slice(0, limit);
}
