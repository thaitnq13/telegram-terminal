# telegram-terminal (Node)

Biến một bot Telegram thành "terminal" cho máy của bạn. Gửi lệnh shell → nhận
output (stream, giữ thư mục giữa các lệnh). Gửi prompt → chạy **Claude Code**
headless (`claude -p`) ngay trên máy đó.

Viết bằng Node thuần — **không có package ngoài**, không cần `npm install`. Chạy
được cả **macOS** (LaunchAgent) và **Linux/Ubuntu** (systemd).

> ⚠️ Đây là công cụ remote-admin cho **máy của chính bạn**. Ai vào được bot là có
> quyền chạy lệnh tùy ý dưới user chạy bot. Bảo vệ bot token như mật khẩu và LUÔN
> giới hạn `allowed_user_ids`.

## Tính năng

- Chạy lệnh shell, **giữ `cwd`** giữa các lệnh (`cd` hoạt động như terminal thật).
- **Stream output** theo thời gian thực, tự chia nhỏ tin > 4096 ký tự (chia theo
  chi phí sau khi escape HTML nên không bao giờ vỡ tin nhắn).
- `/cancel` để **kill** lệnh đang chạy — diệt cả process group, không sót tiến trình cháu.
- Chế độ **Claude**: gửi prompt → `claude -p`, giữ mạch hội thoại bằng `--continue`.
- `/get <file>` tải file từ máy về Telegram.
- Allowlist theo Telegram User ID. Timeout lệnh tùy chọn. Mỗi chat chỉ chạy 1 lệnh một lúc.
- Bỏ qua tin nhắn tồn đọng cũ hơn lúc bot khởi động → restart không bị chạy lại lệnh cũ.

## 1. Tạo bot Telegram

1. Nhắn [@BotFather](https://t.me/BotFather) → `/newbot` → lấy **token**.
2. Chưa biết User ID? Cứ chạy bot với allowlist trống, nhắn cho bot — nó trả về
   User ID của bạn (hoặc gõ `/id`). Rồi điền vào config.

## 2. Chạy thử (macOS / Linux)

```bash
cp config.example.json config.json
chmod 600 config.json
# điền bot_token, để allowed_user_ids = [] cho lần đầu
node src/index.js --config config.json
```

Nhắn cho bot → nó trả về User ID → thêm vào `allowed_user_ids` → chạy lại.

## 3. Chạy nền

**macOS** (LaunchAgent, khởi động cùng phiên đăng nhập):

```bash
./install.sh
tail -f ~/Library/Logs/telegram-terminal.log
launchctl bootout gui/$(id -u)/com.telegram-terminal   # dừng
```

**Ubuntu/Linux** (systemd):

```bash
sudo ./install.sh              # dùng user hiện tại làm user chạy bot
# hoặc chỉ định user:  sudo ./install.sh tenuser
sudo nano /etc/telegram-terminal/config.json
sudo systemctl enable --now telegram-terminal
journalctl -u telegram-terminal -f
```

## 4. Cấu hình

| Khóa | Ý nghĩa |
|------|---------|
| `bot_token` | Token từ BotFather (**bắt buộc**) |
| `allowed_user_ids` | Telegram User ID được phép (để trống = chỉ trả về ID, không chạy lệnh) |
| `shell` | Shell chạy lệnh. Mặc định `/bin/zsh` trên macOS, `/bin/bash` trên Linux |
| `shell_args` | Mặc định `["-c"]`. Đặt `["-lc"]` nếu cần alias / nvm / rbenv trong `.zshrc` |
| `start_dir` | Thư mục khởi đầu, mặc định HOME |
| `extra_path` | Thư mục thêm vào đầu `PATH` của tiến trình con — **cần cho launchd/systemd** để thấy `claude`, `node`, `brew`… |
| `command_timeout_seconds` | Timeout mỗi lệnh; `0` = không giới hạn |
| `claude_enabled` | Bật chế độ Claude |
| `claude_bin` | Đường dẫn tới `claude`, mặc định `claude` (theo PATH) |
| `claude_args` | Args thêm, VD `["--dangerously-skip-permissions"]` |

Ghi đè bằng biến môi trường: `TT_BOT_TOKEN`, `TT_ALLOWED_USER_IDS` (phân tách bằng
dấu phẩy), `TT_SHELL`, `TT_START_DIR`, `TT_CLAUDE_BIN`, `TT_CLAUDE_ENABLED=1`,
`TT_TIMEOUT`.

## 5. Lệnh trong Telegram

| Lệnh | Tác dụng |
|------|----------|
| *(gõ trực tiếp)* | Chạy lệnh shell (hoặc gửi cho Claude nếu đang ở chế độ claude) |
| `/sh <lệnh>` | Chạy shell kể cả khi đang ở chế độ claude |
| `/claude <prompt>` · `/c` | Hỏi Claude Code |
| `/shell` | Quay lại chế độ shell |
| `/newchat` | Bắt đầu hội thoại Claude mới |
| `/get <file>` | Gửi file về Telegram (≤ 50MB) |
| `/mode` | Xem chế độ hiện tại |
| `/pwd` | Thư mục hiện tại |
| `/cancel` | Hủy lệnh đang chạy |
| `/reset` | Reset thư mục & chế độ |
| `/id` | Xem User ID / Chat ID |
| `/help` | Trợ giúp |

## Dùng Claude Code từ Telegram — lưu ý

- Máy phải **cài sẵn `claude`** và đã **đăng nhập cho user chạy bot** (thử
  `claude -p "hello"` bằng chính user đó một lần).
- Chạy nền (launchd/systemd) có `PATH` tối thiểu → thêm thư mục chứa `claude` vào
  `extra_path`, ví dụ `~/.local/bin`, `/opt/homebrew/bin`.
- Ở chế độ headless, Claude cần vượt permission prompt để tự thao tác file/lệnh.
  Trên máy riêng thường đặt `"claude_args": ["--dangerously-skip-permissions"]`.
  **Hiểu rủi ro**: khi đó Claude được toàn quyền chạy lệnh dưới user đó.
- Mỗi chat giữ mạch hội thoại riêng qua `--continue`; `/newchat` để bắt đầu lại.
  `cd` ở chế độ shell sẽ đổi luôn thư mục Claude chạy.

## Bảo mật — nên làm

- Luôn set `allowed_user_ids`. Không để trống ở môi trường thật.
- Chạy bot dưới **user thường**, không phải root.
- Giữ `config.json` ở quyền `0600` (`.gitignore` đã loại nó khỏi git).
- Token lộ = mất máy: thu hồi/tạo lại token qua BotFather nếu nghi ngờ.

## Cấu trúc

```
src/config.js     đọc config + env, dựng PATH cho tiến trình con
src/telegram.js   client Bot API (long polling, retry 429, chia tin nhắn)
src/stream.js     gom stdout/stderr, flush theo nhịp 1.2s, cắt tại newline
src/runner.js     chạy shell (giữ cwd qua file meta) & claude, kill process group
src/index.js      session theo chat, phân loại lệnh, vòng lặp polling
```

## Gỡ cài

```bash
# macOS
launchctl bootout gui/$(id -u)/com.telegram-terminal
rm ~/Library/LaunchAgents/com.telegram-terminal.plist

# Linux
sudo systemctl disable --now telegram-terminal
sudo rm /etc/systemd/system/telegram-terminal.service
sudo rm -rf /opt/telegram-terminal /etc/telegram-terminal
sudo systemctl daemon-reload
```

## Khác gì bản Go gốc

Ý tưởng và bộ lệnh lấy từ [thehao1505/telegram-terminal](https://github.com/thehao1505/telegram-terminal)
(Go, chỉ stdlib, systemd). Bản này viết lại bằng Node zero-dependency, thêm:
macOS/launchd, `extra_path` cho dịch vụ nền, `shell_args` login shell, `/get`,
`/id`, bỏ qua tin nhắn tồn đọng khi restart.
