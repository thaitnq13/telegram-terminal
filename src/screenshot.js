// Chụp màn hình bằng `screencapture` có sẵn của macOS.
//
// Cạm bẫy cần biết: thiếu quyền Screen Recording thì screencapture VẪN exit 0
// và vẫn tạo ra file — chỉ là trong ảnh không có cửa sổ nào, chỉ còn hình nền.
// Không có cách nào phát hiện chắc chắn từ dòng lệnh, nên nếu ảnh nhận được
// trống trơn thì đó là dấu hiệu thiếu quyền, không phải lỗi chụp.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const CAPTURE_TIMEOUT_MS = 20_000;

function run(cmd, args, signal) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: CAPTURE_TIMEOUT_MS, signal }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr).trim() || err.message));
      resolve(String(stdout).trim());
    });
  });
}

// Đếm màn hình. `count of desktops` chạy ~0.2s, nhanh hơn system_profiler
// (mất vài giây) rất nhiều. Không đọc được thì coi như 1 màn hình.
export async function countDisplays(signal) {
  try {
    const n = Number(
      await run('/usr/bin/osascript', ['-e', 'tell application "System Events" to return count of desktops'], signal),
    );
    return Number.isSafeInteger(n) && n > 0 ? n : 1;
  } catch {
    return 1;
  }
}

// Chụp 1 màn hình, trả về đường dẫn file tạm. Người gọi có trách nhiệm xoá.
//
// -x  : không phát tiếng chụp (đang điều khiển từ xa, đừng làm máy kêu)
// -D n: chỉ chụp màn hình n. BẮT BUỘC phải chỉ định: không có -D thì
//       screencapture chỉ chụp màn hình chính, các màn còn lại bị bỏ qua.
export async function capture({ display = 1, jpeg = true, signal } = {}) {
  const ext = jpeg ? 'jpg' : 'png';
  const file = path.join(os.tmpdir(), `tt-shot-${crypto.randomUUID()}.${ext}`);
  const args = ['-x', '-D', String(display)];
  if (jpeg) args.push('-t', 'jpg');
  args.push(file);
  await run('/usr/sbin/screencapture', args, signal);
  // screencapture có thể im lặng không tạo file (số màn hình không tồn tại).
  const stat = await fs.stat(file).catch(() => null);
  if (!stat || stat.size === 0) {
    await fs.unlink(file).catch(() => {});
    throw new Error(`không chụp được màn hình ${display}`);
  }
  return file;
}

export const SCREEN_PERM_HELP =
  'Nếu ảnh chỉ có hình nền mà không có cửa sổ nào: cấp <b>Screen Recording</b> ở ' +
  'System Settings → Privacy &amp; Security cho app dùng để chạy bot ' +
  '(Terminal / iTerm / VS Code) — quyền thuộc app đó, không phải node.';
