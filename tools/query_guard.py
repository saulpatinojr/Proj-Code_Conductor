#!/usr/bin/env python3
"""Fail-closed preflight for Git and GitHub CLI commands.

The guard classifies one argv vector; it never invokes the requested command.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import re
import secrets
import sys
from pathlib import Path
from typing import Sequence


READ_ONLY_GIT = {
    "blame",
    "branch",
    "cat-file",
    "check-ignore",
    "describe",
    "diff-tree",
    "for-each-ref",
    "grep",
    "ls-files",
    "merge-base",
    "name-rev",
    "remote",
    "rev-parse",
    "status",
    "worktree",
}
SENSITIVE_CONTENT_OPTIONS = {
    "-m",
    "--message",
    "--title",
    "--body",
    "--comment",
    "--notes",
    "--field",
    "--raw-field",
}
SECRET_ASSIGNMENT = re.compile(
    r"""(?ix)
    \b([A-Z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|
    auth[_-]?token|token|password|passwd|secret|credential|authorization)[A-Z0-9_.-]*)
    \s*([:=])\s*
    (?:"[^"]*"|'[^']*'|[^\s,;]+)
    """
)
URL_CREDENTIALS = re.compile(r"(?i)(://)[^/\s:@]+:[^/\s@]+@")
KNOWN_SECRET = re.compile(
    r"""(?ix)
    \b(?:gh[pousr]_[A-Z0-9]{20,}|github_pat_[A-Z0-9_]{20,}|
    sk-(?:proj-|ant-|live-|test-)?[A-Z0-9_-]{16,}|
    (?:AKIA|ASIA)[A-Z0-9]{16}|ya29\.[A-Z0-9._-]{20,}|
    xox[baprs]-[A-Z0-9-]{10,})\b
    | \bBearer\s+[A-Z0-9._~+/_=-]{16,}
    """
)
PAGER_GIT = {"blame", "diff", "grep", "log", "show"}
APPROVABLE_GIT = {"add", "commit", "push"}
NEVER_APPROVE_GIT = {
    "am",
    "branch-delete",
    "checkout",
    "clean",
    "filter-branch",
    "gc",
    "merge",
    "prune",
    "rebase",
    "reset",
    "restore",
    "revert",
    "submodule",
    "worktree-remove",
}
READ_ONLY_GH = {
    ("issue", "list"),
    ("issue", "view"),
    ("label", "list"),
    ("pr", "checks"),
    ("pr", "list"),
    ("pr", "status"),
    ("pr", "view"),
    ("release", "list"),
    ("release", "view"),
    ("repo", "view"),
    ("run", "list"),
    ("run", "view"),
    ("workflow", "list"),
}
APPROVABLE_GH = {
    ("issue", "comment"),
    ("issue", "create"),
    ("pr", "comment"),
    ("pr", "create"),
}
NEVER_APPROVE_GH = {
    ("issue", "close"),
    ("issue", "delete"),
    ("issue", "edit"),
    ("pr", "close"),
    ("pr", "edit"),
    ("pr", "merge"),
    ("pr", "ready"),
    ("pr", "review"),
    ("repo", "delete"),
    ("release", "create"),
    ("release", "delete"),
    ("run", "cancel"),
    ("workflow", "disable"),
    ("workflow", "enable"),
    ("workflow", "run"),
}


def _git_subcommand(args: Sequence[str]) -> tuple[str | None, list[str], str | None]:
    remaining = list(args)
    if remaining and remaining[0] == "--no-pager":
        remaining.pop(0)
    if not remaining or remaining[0].startswith("-"):
        return None, [], "Git global options are not accepted by the guard."

    subcommand = remaining.pop(0)
    if subcommand == "branch" and remaining and remaining[0] in {"-d", "-D", "--delete"}:
        return "branch-delete", remaining, None
    if subcommand == "worktree" and remaining and remaining[0] == "remove":
        return "worktree-remove", remaining, None
    if subcommand == "push":
        destructive_push_options = {"--force", "--mirror", "--delete", "--prune"}
        remote_command_options = {"--exec", "--receive-pack", "--no-verify"}
        for arg in remaining:
            option = arg.split("=", 1)[0].casefold()
            short_cluster = arg.startswith("-") and not arg.startswith("--") and any(
                flag in arg[1:].casefold() for flag in "fd"
            )
            if (
                any(
                    option.startswith(full) or (len(option) > 2 and full.startswith(option))
                    for full in destructive_push_options
                )
                or any(
                    option.startswith(full) or (len(option) > 2 and full.startswith(option))
                    for full in remote_command_options
                )
                or short_cluster
                or (not arg.startswith("-") and (arg.startswith(":") or arg.startswith("+")))
            ):
                return subcommand, remaining, "Force, mirror, delete, prune, remote-command, and hook-bypass pushes are blocked."
    if subcommand == "commit":
        forbidden_commit_options = {"--amend", "--no-verify"}
        if any(
            arg == "-n"
            or any(
                token == option
                or token.startswith(option)
                or (len(token) > 2 and option.startswith(token))
                for option in forbidden_commit_options
            )
            for arg in remaining
            for token in (arg.split("=", 1)[0].casefold(),)
        ):
            return subcommand, remaining, "Commit amendment and hook-bypass options are blocked."
    helper_commands = {"blame", "cat-file", "diff", "diff-tree", "grep", "log", "show"}
    helper_options = {"--ext-diff", "--textconv", "--filters"}
    if subcommand in helper_commands and any(
        arg.startswith("--")
        and len(arg.split("=", 1)[0]) > 2
        and any(option.startswith(arg.split("=", 1)[0].casefold()) for option in helper_options)
        for arg in remaining
    ):
        return subcommand, remaining, "Git external diff, text-conversion, and filter helpers are blocked."
    grep_pager = "--open-files-in-pager"
    if subcommand == "grep" and any(
        (arg.startswith("-") and not arg.startswith("--") and "O" in arg[1:])
        or (
            arg.startswith("--")
            and len(arg.split("=", 1)[0]) > 2
            and grep_pager.startswith(arg.split("=", 1)[0].casefold())
        )
        for arg in remaining
    ):
        return subcommand, remaining, "Git grep pager-helper options are blocked."
    return subcommand, remaining, None


def classify(command: Sequence[str]) -> tuple[str, str]:
    """Return (decision, explanation): read, approve, or block."""
    if not command:
        return "block", "No command was supplied."
    if any(arg in {";", "&&", "||", "|", ">", ">>", "<"} for arg in command):
        return "block", "Shell operator tokens are not accepted; pass one argv vector, not a command chain."

    if "/" in command[0] or "\\" in command[0]:
        return "block", "Explicit executable paths are not accepted; use a bare `git` or `gh` command."
    executable = Path(command[0]).name.lower()
    if executable.endswith(".exe"):
        executable = executable[:-4]
    args = list(command[1:])

    if executable == "git":
        subcommand, subargs, error = _git_subcommand(args)
        if error:
            return "block", error
        if subcommand in NEVER_APPROVE_GIT:
            return "block", f"Git {subcommand} is always blocked by this preflight."
        if subcommand == "branch":
            if not subargs or subargs[0] not in {"--list", "-l"}:
                return "block", "Only `git branch --list` is allowed without approval."
            return "read", "Read-only Git branch listing; the guard did not execute it."
        if subcommand in PAGER_GIT:
            if not args or args[0] != "--no-pager":
                return "block", "Use `git --no-pager` for commands that may invoke a pager."
            option_args = subargs[: subargs.index("--")] if "--" in subargs else subargs
            if subcommand == "diff" and not {"--no-ext-diff", "--no-textconv"}.issubset(option_args):
                return "block", "Use `git --no-ext-diff --no-textconv` for a guarded diff."
            if subcommand in {"log", "show"} and not {"--no-ext-diff", "--no-textconv"}.issubset(option_args):
                return "block", "Use `git --no-ext-diff --no-textconv` for guarded log/show commands."
            if "--output" in option_args or any(arg.startswith("--output=") for arg in option_args):
                return "block", "Git output-file options are not allowed."
            return "read", "Read-only Git query; the guard did not execute it."
        if subcommand in READ_ONLY_GIT:
            if subcommand == "remote" and subargs:
                return "block", "Only `git remote` without URL output is allowed."
            if subcommand == "worktree" and (not subargs or subargs[0] != "list"):
                return "block", "Only `git worktree list` is allowed."
            return "read", "Read-only Git query; the guard did not execute it."
        if subcommand == "tag" and (not subargs or subargs[0] in {"--list", "-l"}):
            return "read", "Read-only Git tag listing; the guard did not execute it."
        if subcommand in APPROVABLE_GIT:
            return "approve", f"Git {subcommand} changes local or remote state."
        return "block", f"Git command {subcommand!r} is not in the read-only allowlist."

    if executable == "gh":
        parts = tuple(args[:2])
        if parts in NEVER_APPROVE_GH:
            return "block", f"GitHub CLI command {' '.join(parts)!r} is always blocked."
        if parts in READ_ONLY_GH:
            if "--web" in args or "--watch" in args:
                return "block", "Browser-opening and unbounded watch options are not allowed in guarded GitHub queries."
            return "read", "Read-only GitHub CLI query; the guard did not execute it."
        if parts in APPROVABLE_GH:
            return "approve", f"GitHub CLI command {' '.join(parts)!r} writes remote state."
        return "block", "GitHub CLI command is not in the read-only allowlist or approved-write set."

    return "block", f"Executable {executable!r} is not supported by this guard."


def _approval_challenge(command: Sequence[str]) -> str:
    encoded = json.dumps(list(command), ensure_ascii=True, separators=(",", ":")).encode()
    key = secrets.token_bytes(32)
    digest = hmac.new(key, encoded, hashlib.sha256).hexdigest()[:12]
    return "APPROVE " + digest


def _display_argv(command: Sequence[str]) -> str:
    safe: list[str] = []
    redact_next = False
    for arg in command:
        if redact_next:
            safe.append(f"<redacted content: {len(arg)} chars>")
            redact_next = False
            continue
        inline_content_option = next(
            (option for option in SENSITIVE_CONTENT_OPTIONS if arg.startswith(option + "=")),
            None,
        )
        if inline_content_option:
            value = arg[len(inline_content_option) + 1 :]
            safe.append(f"{inline_content_option}=<redacted content: {len(value)} chars>")
            continue
        if arg in SENSITIVE_CONTENT_OPTIONS:
            safe.append(arg)
            redact_next = True
            continue
        if arg.startswith("-m") and len(arg) > 2:
            value = arg[2:]
            safe.append(f"-m<redacted content: {len(value)} chars>")
            continue
        value = URL_CREDENTIALS.sub(r"\1[REDACTED]@", arg)
        value = SECRET_ASSIGNMENT.sub(r"\1\2[REDACTED]", value)
        value = KNOWN_SECRET.sub("[REDACTED]", value)
        safe.append(value)
    return json.dumps(safe, ensure_ascii=True)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Preflight one Git or GitHub CLI argv vector. Does not execute it."
    )
    parser.add_argument(
        "--interactive-approval",
        action="store_true",
        help="allow an approved write only after an exact challenge is typed in a TTY",
    )
    parser.add_argument("command", nargs=argparse.REMAINDER, help="command after --, as argv (not a shell string)")
    options = parser.parse_args(argv)
    command = list(options.command)
    if command and command[0] == "--":
        command.pop(0)

    decision, explanation = classify(command)
    if decision == "read":
        print(f"ALLOW (read-only): {explanation}")
        return 0
    if decision == "block":
        print(f"BLOCK: {explanation}", file=sys.stderr)
        return 2
    if not options.interactive_approval:
        print(f"BLOCK: {explanation} Use --interactive-approval for an exact human confirmation.", file=sys.stderr)
        return 2
    if not sys.stdin.isatty():
        print("BLOCK: Mutation approval requires an interactive terminal.", file=sys.stderr)
        return 2

    challenge = _approval_challenge(command)
    executable = Path(command[0].replace("\\", "/")).name
    print(f"Requested argv (sensitive values redacted): {_display_argv(command)}")
    print(f"Challenge fingerprint: {challenge.removeprefix('APPROVE ')}")
    print(f"To approve only this preflight, type: {challenge}")
    try:
        response = input("> ")
    except EOFError:
        print("BLOCK: No approval received.", file=sys.stderr)
        return 2
    if response != challenge:
        print("BLOCK: Approval did not match.", file=sys.stderr)
        return 2
    print("APPROVED FOR SEPARATE EXECUTION: the guard did not execute the command.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
