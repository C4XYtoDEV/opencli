#!/bin/sh
# Installs OpenCLI @VERSION@ on a Mac, for the current user only.
# It needs no npm, Node.js, Homebrew or administrator password.
#
#   bash opencli-mac.sh              install, or update an older version
#   bash opencli-mac.sh --uninstall  remove (keeps ~/.opencli: settings, keys, conversations)
#
# What it touches:
#   ~/.local/share/opencli   the program and its own copy of Node.js from nodejs.org
#   ~/.local/bin/opencli     the command
#   ~/.zshrc                 a marked block that adds the command and makes a bare `open` start OpenCLI
#
# Built by scripts/build-mac.mjs. Everything is in functions and runs from the last line, so a
# download that was cut short does nothing.
set -eu

NODE=@NODE@
SHA_arm64=@SHA_ARM64@
SHA_x64=@SHA_X64@
SHA_app=@SHA_APP@

say() { case $lang in pl) printf '%s\n' "$2" ;; uk) printf '%s\n' "$3" ;; *) printf '%s\n' "$1" ;; esac; }
die() { say "$@" >&2; exit 1; }

find_rc() {
  rc= open='open() {'
  case ${SHELL:-/bin/zsh} in
    */zsh) rc=${ZDOTDIR:-$HOME}/.zshrc open='function open {' ;; # this form also works when `open` is an alias
    */bash)
      # Bash reads only the first of these, so a new one would hide the others.
      for f in .bash_profile .bash_login .profile; do if [ -f "$HOME/$f" ]; then rc=$HOME/$f; break; fi; done
      rc=${rc:-$HOME/.bash_profile} ;;
  esac
}

drop_block() {
  if [ -n "$rc" ] && [ -f "$rc" ] && grep -q '^# >>> OpenCLI >>>$' "$rc" && grep -q '^# <<< OpenCLI <<<$' "$rc"; then
    sed '/^# >>> OpenCLI >>>$/,/^# <<< OpenCLI <<<$/d' "$rc" > "$tmp/rc"
    cat "$tmp/rc" > "$rc" # keeps the file itself, which may be a link into someone's dotfiles
  fi
}

block() {
  cat <<BLOCK
# >>> OpenCLI >>>
export PATH="\$HOME/.local/bin:\$PATH"
# A bare \`open\` starts OpenCLI. With anything after it, it is the Mac's own \`open\`.
$open if [ "\$#" -eq 0 ]; then opencli; else command open "\$@"; fi; }
# <<< OpenCLI <<<
BLOCK
}

ours() { [ -f "$cmd" ] && grep -q '^# OpenCLI launcher$' "$cmd"; }

uninstall() {
  drop_block
  rm -rf "$root"
  if ours; then rm -f "$cmd"; fi
  say "OpenCLI is removed. Settings, keys and conversations are still in ~/.opencli." \
    "OpenCLI usunięte. Ustawienia, klucze i rozmowy zostały w ~/.opencli." \
    "OpenCLI видалено. Налаштування, ключі й розмови залишилися в ~/.opencli."
}

check_mac() {
  [ "$(uname -s)" = Darwin ] || die "This installer is for macOS." "Ten instalator jest na macOS." "Цей інсталятор призначено для macOS."
  [ "$(id -u)" != 0 ] || die "Run this without sudo." "Uruchom to bez sudo." "Запустіть це без sudo."
  version=$(sw_vers -productVersion)
  major=${version%%.*} rest=${version#*.}
  minor=${rest%%.*}
  if [ "$major" -lt 13 ] || { [ "$major" -eq 13 ] && [ "$minor" -lt 5 ]; }; then
    die "OpenCLI needs macOS 13.5 or newer. This Mac has $version." "OpenCLI wymaga macOS 13.5 albo nowszego. Ten Mac ma $version." "OpenCLI потребує macOS 13.5 або новішої. На цьому Mac $version."
  fi
  case $(uname -m) in
    arm64) arch=arm64 sha=$SHA_arm64 ;;
    x86_64)
      arch=x64 sha=$SHA_x64
      # A Terminal running under Rosetta says x86_64 on Apple silicon too.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64 sha=$SHA_arm64; fi ;;
    *) die "Unknown processor: $(uname -m)" "Nieznany procesor: $(uname -m)" "Невідомий процесор: $(uname -m)" ;;
  esac
}

matches() { [ "$(shasum -a 256 < "$1" | cut -d ' ' -f 1)" = "$2" ]; }

get_node() {
  if [ "$("$root/node" --version 2>/dev/null || true)" = "$NODE" ]; then return; fi
  say "Downloading Node.js $NODE from nodejs.org (about 50 MB)…" "Pobieram Node.js $NODE z nodejs.org (około 50 MB)…" "Завантажую Node.js $NODE з nodejs.org (близько 50 МБ)…"
  name=node-$NODE-darwin-$arch
  curl -fL --proto '=https' --retry 3 --progress-bar -o "$tmp/node.tar.gz" "https://nodejs.org/dist/$NODE/$name.tar.gz" ||
    die "The download failed. Check your internet connection and try again." "Pobieranie się nie udało. Sprawdź internet i spróbuj ponownie." "Не вдалося завантажити. Перевірте інтернет і спробуйте ще раз."
  matches "$tmp/node.tar.gz" "$sha" ||
    die "The downloaded file has the wrong checksum, so I'm not using it. Try again." "Pobrany plik ma złą sumę kontrolną, więc go nie użyję. Spróbuj ponownie." "Завантажений файл має хибну контрольну суму, тому я його не використаю. Спробуйте ще раз."
  tar -xzf "$tmp/node.tar.gz" -C "$tmp" "$name/bin/node" "$name/LICENSE"
  [ "$("$tmp/$name/bin/node" --version 2>/dev/null || true)" = "$NODE" ] ||
    die "Node.js doesn't start on this Mac. Nothing was changed." "Node.js nie uruchamia się na tym Macu. Nic nie zostało zmienione." "Node.js не запускається на цьому Mac. Нічого не змінено."
  mkdir -p "$root"
  mv -f "$tmp/$name/bin/node" "$root/node"
  mv -f "$tmp/$name/LICENSE" "$root/node-LICENSE"
}

get_app() {
  payload | base64 --decode > "$tmp/app.tar.gz"
  matches "$tmp/app.tar.gz" "$SHA_app" ||
    die "This installer file is damaged. Copy or download it again." "Plik instalatora jest uszkodzony. Skopiuj albo pobierz go jeszcze raz." "Файл інсталятора пошкоджено. Скопіюйте або завантажте його ще раз."
  mkdir "$tmp/app"
  tar -xzf "$tmp/app.tar.gz" -C "$tmp/app"
  rm -rf "$root/app"
  mv "$tmp/app" "$root/app"
}

write_command() {
  mkdir -p "$bin"
  cat > "$cmd" <<'LAUNCHER'
#!/bin/sh
# OpenCLI launcher
exec "$HOME/.local/share/opencli/node" "$HOME/.local/share/opencli/app/bin/opencli.js" "$@"
LAUNCHER
  chmod 755 "$cmd"
}

write_rc() {
  if [ -z "$rc" ]; then return 1; fi
  drop_block
  if [ -s "$rc" ] && [ -n "$(tail -c 1 "$rc")" ]; then echo >> "$rc" || return 1; fi
  block >> "$rc" || return 1
}

main() {
  : "${HOME:?}"
  root=$HOME/.local/share/opencli bin=$HOME/.local/bin
  cmd=$bin/opencli
  case $(defaults read -g AppleLocale 2>/dev/null || echo "${LANG:-en}") in pl*) lang=pl ;; uk*) lang=uk ;; *) lang=en ;; esac
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/opencli.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 130' HUP INT TERM
  find_rc
  case ${1:-} in
    '') ;;
    --uninstall) uninstall; return ;;
    *) die "Unknown option: $1" "Nieznana opcja: $1" "Невідомий параметр: $1" ;;
  esac

  check_mac
  if [ -e "$cmd" ] || [ -L "$cmd" ]; then
    ours || die "There is another program at $cmd. Move it away first, I won't overwrite it." "Pod $cmd jest już inny program. Najpierw go przenieś, nie nadpiszę go." "За адресою $cmd уже є інша програма. Спершу перемістіть її, я її не перезапишу."
  fi
  get_node
  get_app
  write_command
  "$cmd" --version > /dev/null || die "OpenCLI is installed but doesn't start." "OpenCLI jest zainstalowane, ale się nie uruchamia." "OpenCLI встановлено, але воно не запускається."
  echo
  if write_rc 2>/dev/null; then
    say "OpenCLI @VERSION@ is ready. Open a new Terminal window and type: open" "OpenCLI @VERSION@ gotowe. Otwórz nowe okno Terminala i wpisz: open" "OpenCLI @VERSION@ готове. Відкрийте нове вікно Термінала й введіть: open"
  else
    say "OpenCLI @VERSION@ is ready. Start it with: ~/.local/bin/opencli" "OpenCLI @VERSION@ gotowe. Uruchom je przez: ~/.local/bin/opencli" "OpenCLI @VERSION@ готове. Запустіть його так: ~/.local/bin/opencli"
  fi
}

payload() {
  cat <<'PAYLOAD'
@PAYLOAD@
PAYLOAD
}

main "$@"
