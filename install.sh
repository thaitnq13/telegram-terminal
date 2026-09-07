#!/usr/bin/env bash
# Cài telegram-terminal chạy nền:
#   macOS  -> LaunchAgent (chạy dưới user hiện tại, khởi động cùng phiên đăng nhập)
#   Linux  -> systemd service
#
#   ./install.sh              # macOS: chạy thẳng, không cần sudo
#   sudo ./install.sh [user]  # Linux
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { echo "Không tìm thấy node trong PATH. Cài Node >= 18 trước."; exit 1; }

NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || { echo "Cần Node >= 18 (đang có $("$NODE_BIN" -v))."; exit 1; }

case "$(uname -s)" in
  Darwin) PLATFORM=macos ;;
  Linux)  PLATFORM=linux ;;
  *) echo "Chỉ hỗ trợ macOS và Linux."; exit 1 ;;
esac

if [ "$PLATFORM" = macos ]; then
  LABEL=com.telegram-terminal
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

  [ -f "$DIR/config.json" ] || {
    cp "$DIR/config.example.json" "$DIR/config.json"
    chmod 600 "$DIR/config.json"
    echo "Đã tạo $DIR/config.json — điền bot_token + allowed_user_ids rồi chạy lại."
    exit 0
  }
  chmod 600 "$DIR/config.json"

  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  sed -e "s|__NODE__|$NODE_BIN|g" -e "s|__DIR__|$DIR|g" -e "s|__HOME__|$HOME|g" \
    "$DIR/service/$LABEL.plist" > "$PLIST"

  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "✅ Đã cài LaunchAgent."
  echo "   Log:    tail -f ~/Library/Logs/telegram-terminal.log"
  echo "   Dừng:   launchctl bootout gui/$(id -u)/$LABEL"
  echo "   Chạy:   launchctl bootstrap gui/$(id -u) $PLIST"
  exit 0
fi

# ---------------------------------------------------------------- Linux
[ "$(id -u)" -eq 0 ] || { echo "Trên Linux hãy chạy: sudo ./install.sh [user]"; exit 1; }

RUN_USER="${1:-${SUDO_USER:-root}}"
id "$RUN_USER" >/dev/null 2>&1 || { echo "User $RUN_USER không tồn tại."; exit 1; }
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"

install -d -m 755 /opt/telegram-terminal
cp -R "$DIR/src" /opt/telegram-terminal/
cp "$DIR/package.json" /opt/telegram-terminal/

install -d -m 750 -o "$RUN_USER" -g "$RUN_USER" /etc/telegram-terminal
if [ ! -f /etc/telegram-terminal/config.json ]; then
  install -m 600 -o "$RUN_USER" -g "$RUN_USER" "$DIR/config.example.json" /etc/telegram-terminal/config.json
  echo "Đã tạo /etc/telegram-terminal/config.json — nhớ điền bot_token + allowed_user_ids."
fi

sed -e "s|__USER__|$RUN_USER|g" -e "s|__HOME__|$RUN_HOME|g" -e "s|__NODE__|$NODE_BIN|g" \
  "$DIR/service/telegram-terminal.service" > /etc/systemd/system/telegram-terminal.service
systemctl daemon-reload

echo "✅ Đã cài. Tiếp theo:"
echo "   sudo nano /etc/telegram-terminal/config.json"
echo "   sudo systemctl enable --now telegram-terminal"
echo "   journalctl -u telegram-terminal -f"
