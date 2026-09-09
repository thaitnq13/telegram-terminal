// Đọc config từ file JSON, cho phép biến môi trường ghi đè (tiện cho systemd/launchd).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const expandHome = (p) =>
  p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;

function defaultShell() {
  if (process.platform === 'darwin') return '/bin/zsh';
  return '/bin/bash';
}

// Mức quyền cho Claude, ánh xạ sang --permission-mode của CLI.
// ask   -> không truyền cờ; Claude tự TỪ CHỐI khi cần quyền (headless không hỏi được)
// edits -> acceptEdits: tự duyệt sửa file và chạy lệnh
// all   -> bypassPermissions: duyệt tất cả, không hỏi gì
export const PERM_LEVELS = ['ask', 'edits', 'all'];
export const PERM_FLAG = { ask: null, edits: 'acceptEdits', all: 'bypassPermissions' };

function parseIds(raw) {
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isSafeInteger(n));
}

export function loadConfig(cfgPath) {
  let c = {};
  if (cfgPath) {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    try {
      c = JSON.parse(raw);
    } catch (e) {
      throw new Error(`config ${cfgPath}: JSON không hợp lệ — ${e.message}`);
    }
  }

  const env = process.env;
  if (env.TT_BOT_TOKEN) c.bot_token = env.TT_BOT_TOKEN;
  if (env.TT_ALLOWED_USER_IDS) c.allowed_user_ids = parseIds(env.TT_ALLOWED_USER_IDS);
  if (env.TT_SHELL) c.shell = env.TT_SHELL;
  if (env.TT_START_DIR) c.start_dir = env.TT_START_DIR;
  if (env.TT_CLAUDE_BIN) {
    c.claude_bin = env.TT_CLAUDE_BIN;
    c.claude_enabled = true;
  }
  // Đặt sau TT_CLAUDE_BIN để env vẫn tắt được Claude (0/false/no/off).
  if (env.TT_CLAUDE_ENABLED != null && env.TT_CLAUDE_ENABLED !== '') {
    c.claude_enabled = ['1', 'true', 'yes', 'on'].includes(
      env.TT_CLAUDE_ENABLED.trim().toLowerCase(),
    );
  }
  if (env.TT_TIMEOUT) c.command_timeout_seconds = Number(env.TT_TIMEOUT);
  if (env.TT_CLAUDE_PERM) c.claude_permission_mode = env.TT_CLAUDE_PERM;
  if (env.TT_CHROME_PROFILE) c.chrome_profile = env.TT_CHROME_PROFILE;

  const startDir = expandHome(c.start_dir) || os.homedir();
  // Giá trị rác (chữ, âm, NaN) -> coi như không giới hạn, đừng để NaN lọt xuống.
  const timeout = Number(c.command_timeout_seconds);

  return {
    botToken: c.bot_token || '',
    // Lọc ID hỏng ngay từ đầu — NaN trong Set sẽ không bao giờ khớp và làm việc
    // chẩn đoán "sao bot không nhận tôi" trở nên rất khó.
    allowedUserIds: new Set(
      (Array.isArray(c.allowed_user_ids) ? c.allowed_user_ids : [])
        .map(Number)
        .filter(Number.isSafeInteger),
    ),
    shell: c.shell || defaultShell(),
    // ["-c"] mặc định; đặt ["-lc"] nếu muốn shell đăng nhập (có alias, nvm, rbenv…)
    shellArgs: Array.isArray(c.shell_args) && c.shell_args.length ? c.shell_args : ['-c'],
    startDir: fs.existsSync(startDir) ? startDir : os.homedir(),
    extraPath: (c.extra_path || []).map(expandHome).filter(Boolean),
    claudeEnabled: Boolean(c.claude_enabled),
    claudeBin: expandHome(c.claude_bin) || 'claude',
    claudeArgs: Array.isArray(c.claude_args) ? c.claude_args : [],
    // Giá trị lạ -> quay về 'ask' (mức an toàn nhất), không im lặng mở quyền.
    claudePermissionMode: PERM_LEVELS.includes(c.claude_permission_mode)
      ? c.claude_permission_mode
      : 'ask',
    // Thư mục profile Chrome ('Default', 'Profile 1'…) cho /open & /yt. Rỗng = để Chrome tự quyết.
    chromeProfile: typeof c.chrome_profile === 'string' ? c.chrome_profile : '',
    commandTimeout: Number.isFinite(timeout) && timeout > 0 ? timeout : 0, // giây, 0 = không giới hạn
  };
}

// PATH cho tiến trình con: extra_path được ưu tiên trước PATH hiện tại.
// Cần thiết khi chạy dưới launchd/systemd (PATH tối thiểu, không thấy `claude`).
export function childEnv(cfg) {
  const extra = cfg.extraPath.filter((p) => fs.existsSync(p));
  if (extra.length === 0) return { ...process.env };
  const current = process.env.PATH || '';
  const merged = [...extra, ...current.split(':')].filter(
    (p, i, arr) => p && arr.indexOf(p) === i,
  );
  return { ...process.env, PATH: merged.join(':') };
}
