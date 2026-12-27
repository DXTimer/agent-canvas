#!/usr/bin/env python3
import argparse
import fcntl
import json
import os
import pty
import select
import signal
import subprocess
import sys
import time


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def main():
    parser = argparse.ArgumentParser(description="Run Claude Code inside a real PTY and emit JSONL output chunks.")
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--claude-path", required=True)
    parser.add_argument("--settings")
    parser.add_argument("--permission-mode")
    parser.add_argument("--resume")
    parser.add_argument("--session-id")
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--timeout", type=float, default=0)
    parser.add_argument("--exit-on-token")
    parser.add_argument("--exit-command", default="/exit\r")
    args = parser.parse_args()

    command = [args.claude_path]
    if args.settings:
        command.extend(["--settings", args.settings])
    if args.permission_mode:
        command.extend(["--permission-mode", args.permission_mode])
    if args.resume:
        command.extend(["--resume", args.resume])
    elif args.session_id:
        command.extend(["--session-id", args.session_id])
    command.append(args.prompt)

    env = os.environ.copy()
    env.setdefault("TERM", "xterm-256color")

    master, slave = pty.openpty()
    proc = subprocess.Popen(
        command,
        cwd=args.cwd,
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
        start_new_session=True,
    )
    os.close(slave)
    stdin_fd = sys.stdin.fileno()
    try:
        flags = fcntl.fcntl(stdin_fd, fcntl.F_GETFL)
        fcntl.fcntl(stdin_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        watch_stdin = True
    except OSError:
        watch_stdin = False

    emit({"type": "started", "pid": proc.pid, "command": command, "cwd": args.cwd})
    deadline = time.time() + args.timeout if args.timeout else None
    seen = ""
    sent_exit = False

    try:
        while True:
            if deadline and time.time() > deadline:
                emit({"type": "timeout", "seconds": args.timeout})
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                break

            if proc.poll() is not None:
                break

            read_targets = [master]
            if watch_stdin:
                read_targets.append(stdin_fd)

            readable, _, _ = select.select(read_targets, [], [], 0.2)

            if stdin_fd in readable:
                try:
                    data = os.read(stdin_fd, 4096)
                    if data:
                        os.write(master, data)
                        emit({"type": "input_forwarded", "bytes": len(data)})
                    else:
                        watch_stdin = False
                except OSError:
                    watch_stdin = False

            if master not in readable:
                continue

            try:
                chunk = os.read(master, 4096)
            except OSError:
                break

            if not chunk:
                break

            text = chunk.decode("utf-8", "replace")
            seen += text
            emit({"type": "output", "chunk": text})

            if args.exit_on_token and args.exit_on_token in seen and not sent_exit:
                os.write(master, args.exit_command.encode("utf-8"))
                sent_exit = True

        exit_code = proc.wait(timeout=3) if proc.poll() is None else proc.returncode
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        exit_code = proc.wait()
    finally:
        try:
            os.close(master)
        except OSError:
            pass

    emit({"type": "exit", "exitCode": exit_code})


if __name__ == "__main__":
    main()
