// RAM macOS: đo bộ nhớ/swap, xếp hạng app theo RAM, thoát app để giải phóng.
//
// `purge` cần sudo (đã kiểm trên máy này: "a password is required"), nên cách
// giải phóng RAM thật sự là đóng app nặng. Chỉ đóng app giao diện (Foreground)
// bằng lệnh quit bình thường — app vẫn hỏi lưu file nếu có thay đổi chưa lưu,
// không bao giờ kill -9.
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';

function run(cmd, args, signal) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30_000, signal, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr).trim() || err.message));
      resolve(String(stdout));
    });
  });
}

// App không bao giờ đề nghị đóng: Finder tự mở lại, đóng cũng vô ích.
const NEVER_QUIT = new Set(['com.apple.finder']);

export async function memStats(signal) {
  const [vm, total, swap, pressure] = await Promise.all([
    run('/usr/bin/vm_stat', [], signal),
    run('/usr/sbin/sysctl', ['-n', 'hw.memsize'], signal),
    run('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], signal).catch(() => ''),
    run('/usr/bin/memory_pressure', ['-Q'], signal).catch(() => ''),
  ]);
  const pageSize = Number(/page size of (\d+)/.exec(vm)?.[1] || 16384);
  const pages = (label) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(vm)?.[1] || 0) * pageSize;
  const app = pages('Anonymous pages') - pages('Pages purgeable');
  const wired = pages('Pages wired down');
  const compressed = pages('Pages occupied by compressor');
  const mb = (k) => {
    const m = new RegExp(`${k} = ([\\d.]+)M`).exec(swap);
    return m ? Number(m[1]) * 1024 * 1024 : null;
  };
  const freePct = Number(/free percentage: (\d+)%/.exec(pressure)?.[1]);
  return {
    total: Number(total.trim()),
    used: app + wired + compressed, // giống "Memory Used" trong Activity Monitor
    app,
    wired,
    compressed,
    cached: pages('File-backed pages') + pages('Pages purgeable'),
    swapUsed: mb('used'),
    swapTotal: mb('total'),
    freePct: Number.isFinite(freePct) ? freePct : null,
  };
}

// Ổ đĩa: đo volume Data (APFS dùng chung container, nên "đã dùng" = tổng − còn trống).
export async function diskStats() {
  const s = await fsp.statfs('/System/Volumes/Data').catch(() => fsp.statfs('/'));
  const total = s.blocks * s.bsize;
  const free = s.bavail * s.bsize;
  return { total, free, used: total - free };
}

// App giao diện đang chạy: [{ name, bundleId, bundlePath }].
async function foregroundApps(signal) {
  const out = await run('/usr/bin/lsappinfo', ['list'], signal);
  const apps = [];
  for (const block of out.split(/\n\s*\d+\) /)) {
    if (!/type="Foreground"/.test(block)) continue;
    const name = /^"([^"]*)"/.exec(block.trim())?.[1];
    const bundleId = /bundleID="([^"]+)"/.exec(block)?.[1];
    const bundlePath = /bundle path="([^"]+)"/.exec(block)?.[1];
    // Chrome có thể đăng ký nhiều ASN cùng một bundle — chỉ lấy một.
    if (apps.some((a) => a.bundleId === bundleId)) continue;
    if (name && bundleId && bundlePath?.endsWith('.app')) apps.push({ name: name.replace(/^‎/, ''), bundleId, bundlePath });
  }
  return apps;
}

// Xếp hạng app theo tổng RSS của mọi tiến trình nằm trong bundle (gồm Helper,
// Renderer…). RSS tính trùng bộ nhớ dùng chung nên chỉ là ước lượng.
export async function topApps(limit, signal) {
  const [apps, ps] = await Promise.all([foregroundApps(signal), run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,comm='], signal)]);
  const procs = ps.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], rss: +m[3] * 1024, comm: m[4] }));

  // Đừng đề nghị đóng app đang chạy chính bot này (vd Terminal mở `npm start`).
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const ancestors = [];
  for (let p = byPid.get(process.pid); p && p.pid > 1; p = byPid.get(p.ppid)) ancestors.push(p.comm);

  return apps
    .filter((a) => !NEVER_QUIT.has(a.bundleId) && !ancestors.some((c) => c.startsWith(`${a.bundlePath}/`)))
    .map((a) => {
      const own = procs.filter((p) => p.comm.startsWith(`${a.bundlePath}/`));
      return { ...a, bytes: own.reduce((n, p) => n + p.rss, 0), procs: own.length };
    })
    .filter((a) => a.procs > 0)
    .sort((x, y) => y.bytes - x.bytes)
    .slice(0, limit);
}

const isRunning = (bundleId, signal) =>
  run('/usr/bin/osascript', ['-e', `application id "${bundleId}" is running`], signal).then((s) => s.trim() === 'true');

// Thoát app một cách bình thường. Trả về true nếu app đã đóng hẳn sau ~10 giây;
// false nghĩa là app còn chạy (thường đang chờ hộp thoại "Lưu thay đổi?").
export async function quitApp(bundleId, signal) {
  if (!/^[\w.-]+$/.test(bundleId)) throw new Error('bundle id không hợp lệ');
  if (NEVER_QUIT.has(bundleId)) throw new Error('Không đóng app này');
  if (!(await isRunning(bundleId, signal))) return true;
  await run('/usr/bin/osascript', ['-e', `tell application id "${bundleId}" to quit`], signal).catch(() => {});
  for (let i = 0; i < 20; i++) {
    if (signal?.aborted) break;
    await new Promise((r) => setTimeout(r, 500));
    if (!(await isRunning(bundleId, signal).catch(() => true))) return true;
  }
  return false;
}
