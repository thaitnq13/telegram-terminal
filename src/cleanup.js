// Dọn rác macOS: cache, log, build Xcode, cache npm, Thùng rác.
//
// Chỉ xoá NỘI DUNG bên trong các thư mục đã biết là tái tạo được — không bao
// giờ xoá chính thư mục, và không nhận đường dẫn từ người dùng, nên một tin nhắn
// gõ nhầm không thể biến thành `rm -rf` ở chỗ khác.
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();

export const TARGETS = [
  { key: 'caches', label: '🗂️ Cache ứng dụng', dir: path.join(HOME, 'Library/Caches') },
  { key: 'logs', label: '📜 Log', dir: path.join(HOME, 'Library/Logs') },
  { key: 'xcode', label: '🔨 Xcode DerivedData', dir: path.join(HOME, 'Library/Developer/Xcode/DerivedData') },
  { key: 'npm', label: '📦 Cache npm', dir: path.join(HOME, '.npm/_cacache') },
  // Cache dev tool: tự tải/tạo lại ở lần build hoặc mở project kế tiếp (lần đó chậm hơn).
  // Không đụng ~/.gradle/wrapper (bản Gradle đã tải) hay SDK Android.
  { key: 'gradle', label: '🐘 Cache Gradle', dir: path.join(HOME, '.gradle/caches') },
  { key: 'dart', label: '🎯 Cache phân tích Dart/Flutter', dir: path.join(HOME, '.dartServer/.analysis-driver') },
  // ~/.Trash bị TCC chặn (đã kiểm trên máy này: "Operation not permitted") nếu
  // không cấp Full Disk Access, nên nhờ Finder đọc và đổ thay.
  { key: 'trash', label: '🗑️ Thùng rác', finder: true },
];

// du trả mã lỗi khi gặp file không đọc được nhưng vẫn in tổng — đừng vứt kết quả đó.
function duBytes(dir, signal) {
  return new Promise((resolve) => {
    execFile('/usr/bin/du', ['-sk', dir], { timeout: 120_000, signal }, (_err, stdout) => {
      const kb = Number(String(stdout).trim().split(/\s+/)[0]);
      resolve(Number.isFinite(kb) ? kb * 1024 : null);
    });
  });
}

function osa(script, signal) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 120_000, signal }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr).trim() || err.message));
      resolve(String(stdout).trim());
    });
  });
}

const exists = (p) => fsp.access(p).then(() => true, () => false);

async function measure(t, signal) {
  if (t.finder) {
    const n = Number(await osa('tell application "Finder" to count items of trash', signal).catch(() => NaN));
    return Number.isFinite(n) ? { items: n } : null;
  }
  if (!(await exists(t.dir))) return null;
  return { bytes: await duBytes(t.dir, signal) };
}

// Quét mọi mục, bỏ qua mục không có trên máy (chưa cài Xcode, chưa dùng npm…).
export async function scan(signal) {
  const res = await Promise.all(TARGETS.map(async (t) => {
    const m = await measure(t, signal);
    return m && { ...t, ...m };
  }));
  return res.filter(Boolean);
}

// Xoá từng phần tử con, phần tử nào lỗi (app đang giữ, SIP…) thì bỏ qua và đếm.
async function emptyDir(dir, signal) {
  let failed = 0;
  const names = await fsp.readdir(dir).catch(() => []);
  for (const name of names) {
    if (signal?.aborted) break;
    await fsp.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => failed++);
  }
  return failed;
}

// Trả về { label, freed (byte, có thể null), failed, items }.
export async function clean(key, signal) {
  const t = TARGETS.find((x) => x.key === key);
  if (!t) throw new Error(`Không có mục dọn "${key}"`);
  if (t.finder) {
    const before = await measure(t, signal);
    if (before?.items) await osa('tell application "Finder" to empty trash', signal);
    return { label: t.label, items: before?.items ?? 0 };
  }
  if (!(await exists(t.dir))) return { label: t.label, freed: 0, failed: 0 };
  const before = await duBytes(t.dir, signal);
  const failed = await emptyDir(t.dir, signal);
  const after = await duBytes(t.dir, signal);
  return { label: t.label, freed: before != null && after != null ? Math.max(0, before - after) : null, failed };
}

export function formatBytes(n) {
  if (n == null) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}
