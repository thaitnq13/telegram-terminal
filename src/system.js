// Tiện ích hệ thống macOS: clipboard, âm lượng, trạng thái máy, khoá/ngủ/chống ngủ.
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';

const TIMEOUT_MS = 15_000;

function run(cmd, args, signal) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: TIMEOUT_MS, signal, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr).trim() || err.message));
      resolve(String(stdout));
    });
  });
}

const osa = (script, signal) => run('/usr/bin/osascript', ['-e', script], signal).then((s) => s.trim());
const quiet = (p) => p.then((v) => v, () => null); // nguồn nào lỗi thì bỏ, đừng làm sập /status

// ---------- clipboard ----------

export const readClipboard = (signal) => run('/usr/bin/pbpaste', [], signal);

// Đẩy text qua STDIN của pbcopy, không nhúng vào dòng lệnh — nhờ vậy text dài,
// nhiều dòng, hay chứa dấu nháy/backtick đều an toàn, không phải escape gì.
export function writeClipboard(text) {
  return new Promise((resolve, reject) => {
    const p = spawn('/usr/bin/pbcopy');
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`pbcopy thoát ${code}`))));
    p.stdin.end(text);
  });
}

// ---------- âm lượng ----------

export async function getVolume(signal) {
  // Trả về dạng: "output volume:13, input volume:59, alert volume:100, output muted:false"
  const out = await osa('get volume settings', signal);
  const v = /output volume:(\d+)/.exec(out);
  const m = /output muted:(true|false)/.exec(out);
  return { volume: v ? Number(v[1]) : null, muted: m ? m[1] === 'true' : null };
}

export const setVolume = (n, signal) =>
  osa(`set volume output volume ${Math.max(0, Math.min(100, Math.round(n)))}`, signal);

export const setMuted = (on, signal) =>
  osa(`set volume output muted ${on ? 'true' : 'false'}`, signal);

// ---------- trạng thái máy ----------

export async function status(signal) {
  const [batt, disk, vol, ssid, ip, ts] = await Promise.all([
    quiet(run('/usr/bin/pmset', ['-g', 'batt'], signal)),
    quiet(run('/bin/df', ['-h', '/'], signal)),
    quiet(getVolume(signal)),
    quiet(run('/usr/sbin/ipconfig', ['getsummary', 'en0'], signal)),
    quiet(run('/usr/sbin/ipconfig', ['getifaddr', 'en0'], signal)),
    quiet(run('/Applications/Tailscale.app/Contents/MacOS/Tailscale', ['ip', '-4'], signal)),
  ]);

  const battLine = batt?.trim().split('\n').pop() || '';
  const pct = /(\d+)%/.exec(battLine)?.[1];
  const state = /(charging|discharging|charged|AC attached)/i.exec(battLine)?.[1];
  const left = /(\d+:\d\d) remaining/.exec(battLine)?.[1];

  const dfCols = disk?.trim().split('\n').pop().split(/\s+/) || [];

  return {
    hostname: os.hostname(),
    uptime: formatUptime(os.uptime()),
    load: os.loadavg().map((n) => n.toFixed(2)).join(' '),
    battery: pct ? `${pct}%${state ? ` · ${state}` : ''}${left ? ` · còn ${left}` : ''}` : null,
    disk: dfCols.length >= 5 ? `${dfCols[3]} trống / ${dfCols[1]} (đã dùng ${dfCols[4]})` : null,
    volume: vol?.volume,
    muted: vol?.muted,
    ssid: /\bSSID\s*:\s*(.+)/.exec(ssid || '')?.[1]?.trim() || null,
    ip: ip?.trim() || null,
    tailscale: ts?.trim().split('\n')[0] || null,
  };
}

function formatUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return [d ? `${d} ngày` : '', h ? `${h} giờ` : '', `${m} phút`].filter(Boolean).join(' ');
}

// ---------- khoá / ngủ / chống ngủ ----------

// macOS mới đã bỏ CGSession (đã kiểm trên máy này: không tồn tại), nên khoá màn
// hình bằng đúng phím tắt Lock Screen của hệ thống. Cần quyền Accessibility,
// giống /pause — và cùng một lý do: keystroke do app cha của bot gửi.
export const lockScreen = (signal) =>
  osa('tell application "System Events" to keystroke "q" using {command down, control down}', signal);

export const sleepNow = (signal) => run('/usr/bin/pmset', ['sleepnow'], signal);

// Chống ngủ. Trả về pid để /awake off chỉ giết ĐÚNG tiến trình này — trên máy
// có thể còn caffeinate của công cụ khác, `pkill caffeinate` sẽ giết oan.
export function startCaffeinate(minutes) {
  const args = ['-dimsu'];
  if (minutes > 0) args.push('-t', String(Math.round(minutes * 60)));
  const p = spawn('/usr/bin/caffeinate', args, { detached: true, stdio: 'ignore' });
  p.unref();
  return p.pid;
}

export function stopCaffeinate(pid) {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false; // đã tự hết hạn hoặc đã chết
  }
}
