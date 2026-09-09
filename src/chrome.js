// Chọn profile Chrome để mở URL. macOS: mọi thứ đi qua `open`.
//
// Vì sao cần: `open <url>` chỉ chuyển URL cho tiến trình Chrome đang chạy, rồi
// Chrome mở ở cửa sổ profile được focus gần nhất — nên URL rơi vào profile nào
// là chuyện may rủi. Truyền --profile-directory thì mới chắc chắn đúng profile.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shellQuote } from './runner.js';

// "Local State" là nơi Chrome lưu danh sách profile kèm tên và email — nhờ nó
// người dùng chọn được "Work" thay vì phải nhớ thư mục "Profile 1".
const LOCAL_STATE_PATHS = [
  'Library/Application Support/Google/Chrome/Local State', // macOS
  '.config/google-chrome/Local State', // Linux
];

export function listChromeProfiles() {
  for (const rel of LOCAL_STATE_PATHS) {
    const p = path.join(os.homedir(), rel);
    let raw;
    try {
      raw = fs.readFileSync(p, 'utf8');
    } catch {
      continue; // không có Chrome ở đường dẫn này
    }
    try {
      const d = JSON.parse(raw);
      const cache = d?.profile?.info_cache || {};
      const last = d?.profile?.last_used || '';
      return Object.entries(cache).map(([dir, info]) => ({
        dir,
        name: info?.name || dir,
        email: info?.user_name || '',
        lastUsed: dir === last,
      }));
    } catch {
      return []; // Local State hỏng — đừng làm sập bot vì chuyện này
    }
  }
  return [];
}

// Khớp lựa chọn của người dùng theo nhiều cách, vì gõ trên điện thoại rất mệt:
// số thứ tự, tên thư mục, tên hiển thị, email, hoặc một phần của hai cái sau.
// Khớp tuyệt đối luôn thắng khớp một phần.
export function resolveProfile(profiles, q) {
  const s = String(q).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return profiles[Number(s) - 1] || null;
  const low = s.toLowerCase();
  const eq = (v) => (v || '').toLowerCase() === low;
  const has = (v) => (v || '').toLowerCase().includes(low);
  return (
    profiles.find((p) => eq(p.dir)) ||
    profiles.find((p) => eq(p.name)) ||
    profiles.find((p) => eq(p.email)) ||
    profiles.find((p) => has(p.name)) ||
    profiles.find((p) => has(p.email)) ||
    null
  );
}

// Không chọn profile -> giữ hành vi cũ (Chrome tự quyết cửa sổ nào).
// Có chọn -> ép đúng profile. Lưu ý thứ tự: --profile-directory và URL đều PHẢI
// nằm sau --args, nếu không Chrome bỏ qua chúng.
export function chromeUrlCmd(url, profileDir) {
  if (!profileDir) return `open ${shellQuote(url)}`;
  return (
    `open -na ${shellQuote('Google Chrome')} --args ` +
    `--profile-directory=${shellQuote(profileDir)} ${shellQuote(url)}`
  );
}

// Dòng mô tả 1 profile để in ra Telegram.
export const profileLabel = (p) =>
  `${p.name}${p.email ? ` · ${p.email}` : ''}${p.dir === p.name ? '' : ` (${p.dir})`}`;
