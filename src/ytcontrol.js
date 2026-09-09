// Điều khiển tab YouTube đang mở: tạm dừng / phát lại, bài tiếp theo, đóng tab.
//
// Cách làm: focus đúng tab YouTube qua AppleScript, rồi gửi shortcut bàn phím
// của YouTube (k = play/pause, Shift+N = bài tiếp). Đã cân nhắc hai hướng khác
// và loại cả hai:
//
//   - `execute javascript` của Chrome: chính xác hơn và không cần chiếm focus,
//     NHƯNG bắt bật "Allow JavaScript from Apple Events" — setting đó cho mọi
//     app gửi được Apple Event chạy JS trên trang bạn đang đăng nhập. Không
//     đáng để đổi lấy tính năng này.
//   - Media key hệ thống (NX_KEYTYPE_PLAY qua JXA): không cần focus, nhưng thử
//     thực tế thì macOS không chuyển tới Chrome — playback chạy tiếp.
//
// Cần quyền Accessibility cho app KHỞI ĐỘNG bot (Terminal/iTerm/VS Code…), vì
// keystroke là do process con của app đó gửi.
import { execFile } from 'node:child_process';

const OSA_TIMEOUT_MS = 15_000;

export class NoTabError extends Error {
  constructor() {
    super('không thấy tab YouTube nào');
  }
}

export class NoAccessError extends Error {
  constructor() {
    super('chưa được cấp quyền Accessibility');
  }
}

function osa(script, signal) {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/osascript',
      ['-e', script],
      { timeout: OSA_TIMEOUT_MS, signal },
      (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout).trim());
        // osascript để lý do thật ở stderr; err.message chỉ nói "exit code 1".
        const detail = String(stderr).trim() || err.message;
        // -25211 / -1719: chưa cấp Accessibility cho app cha.
        if (/assistive access|-25211|-1719/i.test(detail)) return reject(new NoAccessError());
        reject(new Error(detail));
      },
    );
  });
}

// Chọn tab nào khi có nhiều tab YouTube: ưu tiên tab đang active của cửa sổ
// trước nhất — đó là tab /yt vừa mở, cũng là thứ người dùng vừa nói tới. Không
// có thì mới quét toàn bộ. Thiếu bước ưu tiên này, lệnh sẽ bám vào một tab
// YouTube cũ còn sót và trông như "không có tác dụng".
const FOCUS_SCRIPT = `tell application "Google Chrome"
  if (count of windows) is 0 then return "NO_TAB"
  set w to window 1
  try
    if (URL of active tab of w) contains "youtube.com" then
      set index of w to 1
      activate
      return "FOCUSED"
    end if
  end try
  repeat with w2 in windows
    set ts to tabs of w2
    repeat with i from 1 to (count of ts)
      if (URL of item i of ts) contains "youtube.com" then
        set active tab index of w2 to i
        set index of w2 to 1
        activate
        return "FOCUSED"
      end if
    end repeat
  end repeat
end tell
return "NO_TAB"`;

async function focusYoutubeTab(signal) {
  if ((await osa(FOCUS_SCRIPT, signal)) === 'NO_TAB') throw new NoTabError();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `activate` là bất đồng bộ: Chrome mất một nhịp mới thành key window, và trước
// khi đó keystroke bay vào app cũ. Đo thực tế: ngủ cứng 700ms thì trượt khoảng
// 1/4 lần. Nên chờ ĐÚNG điều kiện Chrome đã lên trước, thay vì đoán một khoảng.
const FRONT_TIMEOUT_MS = 5000;
const FRONT_POLL_MS = 200;

async function waitChromeFrontmost(signal) {
  const q = 'tell application "System Events" to return name of first process whose frontmost is true';
  for (let t = 0; t < FRONT_TIMEOUT_MS; t += FRONT_POLL_MS) {
    if ((await osa(q, signal)) === 'Google Chrome') return true;
    await sleep(FRONT_POLL_MS);
  }
  return false;
}

async function sendKey(keyExpr, signal) {
  await focusYoutubeTab(signal);
  if (!(await waitChromeFrontmost(signal))) throw new Error('Chrome không lên được foreground');
  // Chrome đã là app trước; chờ thêm một nhịp ngắn cho web content nhận focus.
  await sleep(250);
  await osa(`tell application "System Events" to keystroke ${keyExpr}`, signal);
}

// k = play/pause, Shift+N = bài tiếp theo (chỉ có tác dụng trong playlist/mix).
export const togglePlay = (signal) => sendKey('"k"', signal);
export const nextVideo = (signal) => sendKey('"n" using {shift down}', signal);

// Đọc URL tab YouTube đang được chọn — dùng để báo lại đã đổi sang bài nào.
export function currentYoutubeUrl(signal) {
  return osa(
    `tell application "Google Chrome"
  repeat with w in windows
    try
      if (URL of active tab of w) contains "youtube.com" then return URL of active tab of w
    end try
  end repeat
  repeat with w in windows
    repeat with t in tabs of w
      if (URL of t) contains "youtube.com" then return URL of t
    end repeat
  end repeat
end tell
return ""`,
    signal,
  );
}

// Đóng tab: duyệt ngược vì đóng tab làm lệch chỉ số của các tab phía sau.
export async function closeYoutubeTabs(signal) {
  const out = await osa(
    `tell application "Google Chrome"
  set n to 0
  repeat with w in windows
    set ts to tabs of w
    repeat with i from (count of ts) to 1 by -1
      set t to item i of ts
      if (URL of t) contains "youtube.com" then
        close t
        set n to n + 1
      end if
    end repeat
  end repeat
  return n
end tell`,
    signal,
  );
  return Number(out) || 0;
}

// Đếm tiến trình Chrome, tách ra cái nào là Chrome tạm của công cụ dev.
export function chromeInstances() {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-Ao', 'pid=,command='], (err, stdout) => {
      if (err) return resolve([]);
      const out = [];
      for (const line of String(stdout).split('\n')) {
        if (!line.includes('Google Chrome.app/Contents/MacOS/Google Chrome')) continue;
        if (line.includes('Helper')) continue;
        const pid = Number(line.trim().split(/\s+/)[0]);
        if (!Number.isSafeInteger(pid)) continue;
        const m = line.match(/--user-data-dir=(\S+)/);
        out.push({ pid, userDataDir: m ? m[1] : '', temp: Boolean(m) });
      }
      resolve(out);
    });
  });
}

// Không thấy tab: nguyên nhân hay gặp nhất KHÔNG phải "chưa mở YouTube" mà là
// Apple Event bị một Chrome tạm chiếm — nói thẳng ra để khỏi phải đoán.
export async function explainNoTab() {
  const inst = await chromeInstances();
  const temp = inst.filter((i) => i.temp);
  if (temp.length) {
    return (
      `Đang có ${inst.length} tiến trình Chrome, trong đó ${temp.length} cái là Chrome tạm của ` +
      `công cụ dev (pid ${temp.map((i) => i.pid).join(', ')} — thường do \`flutter run -d chrome\`). ` +
      'AppleScript chỉ tới được một instance và đang trúng cái tạm đó. Tắt hẳn tiến trình đó ' +
      '(đóng cửa sổ là chưa đủ) rồi thử lại.'
    );
  }
  return 'Mở một video bằng /yt trước đã.';
}

export const ACCESS_HELP =
  'Cấp quyền ở <b>System Settings → Privacy &amp; Security → Accessibility</b> cho app mà bạn ' +
  'dùng để chạy bot (Terminal / iTerm / VS Code). Keystroke do process con của app đó gửi nên ' +
  'quyền phải thuộc app đó, không phải node.';
