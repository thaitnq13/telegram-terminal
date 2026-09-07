#!/usr/bin/env bash
# Quản lý telegram-terminal khi chạy nền.
#   macOS -> launchctl (LaunchAgent)   |   Linux -> systemctl
# Dùng qua npm: npm run service:start | service:stop | service:restart | service:status | logs
set -uo pipefail

LABEL=com.telegram-terminal
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/telegram-terminal.log"
UNIT=telegram-terminal

case "$(uname -s)" in
  Darwin) OS=macos ;;
  Linux)  OS=linux ;;
  *) echo "Chỉ hỗ trợ macOS và Linux."; exit 1 ;;
esac

need_plist() {
  [ -f "$PLIST" ] || {
    echo "Chưa cài dịch vụ nền. Chạy: npm run service"
    exit 1
  }
}

case "${1:-status}" in
  start)
    if [ "$OS" = macos ]; then
      need_plist
      launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "✅ Đã bật."
    else
      sudo systemctl start "$UNIT" && echo "✅ Đã bật."
    fi
    ;;

  stop)
    if [ "$OS" = macos ]; then
      launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null \
        && echo "🛑 Đã tắt." || echo "Dịch vụ vốn không chạy."
    else
      sudo systemctl stop "$UNIT" && echo "🛑 Đã tắt."
    fi
    ;;

  restart)
    # Bắt buộc sau khi sửa config.json — launchd/systemd không tự nạp lại.
    if [ "$OS" = macos ]; then
      need_plist
      launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
      sleep 1
      launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "🔄 Đã khởi động lại."
    else
      sudo systemctl restart "$UNIT" && echo "🔄 Đã khởi động lại."
    fi
    ;;

  status)
    if [ "$OS" = macos ]; then
      if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
        pid=$(launchctl print "gui/$(id -u)/$LABEL" | awk '/^\tpid = /{print $3}')
        echo "🟢 Dịch vụ nền đang chạy (pid ${pid:-?})"
      else
        echo "⚪️ Dịch vụ nền không chạy."
      fi
      # Cảnh báo trường hợp vừa chạy nền vừa chạy tay -> Telegram báo Conflict.
      manual=$(pgrep -f '[n]ode src/index.js' | wc -l | tr -d ' ')
      [ "$manual" -gt 1 ] && echo "⚠️  Có $manual tiến trình bot cùng chạy — Telegram sẽ báo Conflict!"
    else
      systemctl status "$UNIT" --no-pager
    fi
    ;;

  logs)
    if [ "$OS" = macos ]; then
      [ -f "$LOG" ] || { echo "Chưa có log ($LOG). Dịch vụ đã cài chưa?"; exit 1; }
      tail -f "$LOG"
    else
      journalctl -u "$UNIT" -f
    fi
    ;;

  *)
    echo "Dùng: $0 {start|stop|restart|status|logs}"
    exit 1
    ;;
esac
