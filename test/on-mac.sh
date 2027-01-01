#!/bin/bash
# Tries the installer on a real Mac, the way people run it: piped into bash, then a new zsh window.
# It changes the home folder it runs in, so it is meant for throwaway machines such as GitHub's.
set -euo pipefail
file=$1
if [ "${CI:-}" != true ]; then echo "This is for CI machines only." >&2; exit 1; fi
export SHELL=/bin/zsh
# No Node.js in PATH: the program has to manage with its own.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
if command -v node; then echo "node should not be here" >&2; exit 1; fi
step() { echo; echo "== $*"; }

step "install"
cat "$file" | bash
version=$("$HOME/.local/bin/opencli" --version)
echo "version: $version"

step "a new window finds both commands"
zsh -ic 'whence -w opencli open; [ "$(opencli --version)" = "'"$version"'" ]'
zsh -ic 'whence -w open' | grep -q 'open: function'

step "open with arguments is still the Mac's own"
# It lists its options and mentions LaunchServices or "Usage: open".
zsh -ic 'open -h' 2>&1 | tee /tmp/open-help | head -2 || true
grep -qi 'usage: open' /tmp/open-help

step "a bare open starts the interface"
python3 - <<'PY'
import os, pty, select, struct, fcntl, termios, time, sys
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 100, 0, 0))
    os.environ['TERM'] = 'xterm-256color'
    os.execvp('zsh', ['zsh', '-ic', 'open'])
seen = b''
def read_until(word, seconds):
    global seen
    end = time.time() + seconds
    while time.time() < end:
        if word in seen: return True
        if select.select([fd], [], [], 0.2)[0]:
            try: data = os.read(fd, 65536)
            except OSError: break
            if not data: break
            seen += data
    return word in seen
ok = read_until('Українська'.encode(), 20)
print('language list shown:', ok)
if ok:
    time.sleep(1)
    os.write(fd, b'\x03'); time.sleep(0.3); os.write(fd, b'\x03')
    end, done = time.time() + 10, 0
    while time.time() < end and not done:
        read_until(b'\0never', 0.3)
        done = os.waitpid(pid, os.WNOHANG)[0]
    print('closes on Ctrl+C twice:', bool(done))
    ok = bool(done)
if not ok:
    sys.stdout.write(seen.decode('utf8', 'replace')[-3000:])
    os.kill(pid, 9)
    sys.exit(1)
PY

step "update"
before=$(cat ~/.zshrc)
cat "$file" | bash
[ "$before" = "$(cat ~/.zshrc)" ]

step "remove"
cat "$file" | bash -s -- --uninstall
[ ! -e "$HOME/.local/bin/opencli" ] && [ ! -e "$HOME/.local/share/opencli" ]
if grep -q OpenCLI ~/.zshrc; then echo "a block is left in .zshrc" >&2; exit 1; fi
echo; echo "All good."
