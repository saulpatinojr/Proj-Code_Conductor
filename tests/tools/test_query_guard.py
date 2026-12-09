import io
import unittest
from unittest.mock import patch

from tools.query_guard import _approval_challenge, _display_argv, classify, main


class InteractiveStringIO(io.StringIO):
    def isatty(self):
        return True


class QueryGuardTests(unittest.TestCase):
    def test_allows_read_only_git_queries(self):
        for command in (
            ["git", "status", "--short"],
            ["git", "remote"],
            ["git", "branch", "--list"],
            ["git", "worktree", "list"],
            ["git", "--no-pager", "log", "--no-ext-diff", "--no-textconv", "-5", "--oneline"],
            ["git", "--no-pager", "log", "-p", "--no-ext-diff", "--no-textconv", "--", "."],
            ["git", "--no-pager", "show", "--no-ext-diff", "--no-textconv", "HEAD"],
            ["git", "--no-pager", "cat-file", "-t", "HEAD"],
            ["git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv"],
            ["git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--", "."],
            ["gh", "issue", "list", "--state", "open", "--limit", "100"],
            ["gh", "pr", "list", "--state", "all", "--limit", "100"],
        ):
            with self.subTest(command=command):
                self.assertEqual(classify(command)[0], "read")

    def test_requires_exact_human_gate_for_narrow_mutations(self):
        for command in (
            ["git", "add", "src/file.ts"],
            ["git", "commit", "-m", "change"],
            ["git", "push", "origin", "feature"],
            ["gh", "pr", "create", "--title", "change"],
            ["gh", "issue", "comment", "123", "--body", "update"],
        ):
            with self.subTest(command=command):
                self.assertEqual(classify(command)[0], "approve")

    def test_never_allows_destructive_or_unrecognized_operations(self):
        for command in (
            ["git", "reset", "--hard"],
            ["git", "clean", "-fd"],
            ["git", "push", "--force"],
            ["git", "push", "-d", "origin", "topic"],
            ["git", "push", "-vd", "origin", "topic"],
            ["git", "push", "-dv", "origin", "topic"],
            ["git", "push", "--delet", "origin", "topic"],
            ["git", "push", "--forc", "origin", "topic"],
            ["git", "push", "--mirr", "origin", "topic"],
            ["git", "push", "--prun", "origin", "topic"],
            ["git", "push", "--exec=attacker-helper", "origin", "topic"],
            ["git", "push", "--receive-pack=attacker-helper", "origin", "topic"],
            ["git", "push", "--no-verify", "origin", "topic"],
            ["git", "push", "--prune", "origin"],
            ["git", "push", "--prune=matching", "origin"],
            ["git", "push", "origin", ":feature"],
            ["git", "branch", "-D", "feature"],
            ["git", "branch", "-d", "feature"],
            ["git", "commit", "--amend", "-m", "rewrite"],
            ["git", "commit", "--ame", "-m", "rewrite"],
            ["git", "commit", "--no-verify", "-m", "skip-hooks"],
            ["git", "commit", "--no-ver", "-m", "skip-hooks"],
            ["gh", "pr", "merge", "123"],
            ["gh", "pr", "review", "123", "--approve"],
            ["gh", "pr", "view", "123", "--web"],
            ["gh", "api", "repos/owner/repo"],
            ["git", "status", "&&", "git", "push"],
            ["git", "remote", "-v"],
            ["git", "log"],
            ["git", "--no-pager", "log", "-p", "--", ".", "--no-ext-diff", "--no-textconv"],
            ["git", "--no-pager", "show", "HEAD", "--", "--no-ext-diff", "--no-textconv"],
            ["git", "--no-pager", "diff", "--", ".", "--no-ext-diff", "--no-textconv"],
            ["git", "log", "-p", "--", ".", "--no-pager", "--no-ext-diff", "--no-textconv"],
            ["git", "--no-pager", "cat-file", "--filters", "HEAD"],
            ["git", "--no-pager", "cat-file", "--filt", "HEAD"],
            ["git", "--no-pager", "log", "--ext-diff", "-p"],
            ["git", "--no-pager", "log", "--textcon", "-p"],
            ["git", "--no-pager", "show", "--no-ext-diff", "--no-textconv", "--textconv", "HEAD"],
            ["git", "--no-pager", "grep", "--textconv", "pattern"],
            ["git", "--no-pager", "grep", "--open-files-in-pager=attacker-helper", "pattern"],
            ["git", "--no-pager", "grep", "--open-files-in-pag=attacker-helper", "pattern"],
            ["git", "--no-pager", "grep", "-Oattacker-helper", "pattern"],
            ["git", "--no-pager", "grep", "-nOattacker-helper", "pattern"],
            ["git", "--no-pager", "grep", "-nO", "attacker-helper", "pattern"],
            ["git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--ext-diff"],
            ["C:\\temp\\git.exe", "status"],
            ["C:\\temp\\gh.exe", "pr", "list"],
            ["unknown-tool", "status"],
        ):
            with self.subTest(command=command):
                self.assertEqual(classify(command)[0], "block")

    def test_blocks_diff_that_can_invoke_helpers_or_write_files(self):
        for command in (
            ["git", "--no-pager", "diff"],
            ["git", "--no-pager", "diff", "--no-ext-diff"],
            ["git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--output=result.txt"],
            ["git", "diff", "--no-ext-diff", "--no-textconv"],
        ):
            with self.subTest(command=command):
                self.assertEqual(classify(command)[0], "block")

    def test_interactive_approval_is_exact_and_does_not_echo_arguments(self):
        command = ["gh", "pr", "create", "--title", "Fix example", "--body", "OPENAI_API_KEY=synthetic-secret"]
        displayed = _display_argv(command)
        self.assertIn("gh", displayed)
        self.assertIn("--body", displayed)
        self.assertIn("--title", displayed)
        self.assertNotIn("Fix example", displayed)
        self.assertNotIn("synthetic-secret", displayed)
        self.assertNotIn("sha256", displayed)

        command = ["git", "commit", "-m", "credential=synthetic-secret"]
        with patch("tools.query_guard.secrets.token_bytes", return_value=b"test-key" * 4):
            response = _approval_challenge(command) + "\n"
            terminal = InteractiveStringIO(response)
            output = io.StringIO()
            with patch("sys.stdin", terminal), patch("sys.stdout", output):
                self.assertEqual(main(["--interactive-approval", "--", *command]), 0)
        self.assertNotIn("synthetic-secret", output.getvalue())

    def test_mutation_without_tty_or_matching_challenge_is_denied(self):
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO("")), patch("sys.stderr", output):
            self.assertEqual(main(["--interactive-approval", "--", "git", "commit", "-m", "change"]), 2)

        terminal = InteractiveStringIO("not the challenge\n")
        with patch("sys.stdin", terminal), patch("sys.stdout", io.StringIO()), patch("sys.stderr", output):
            self.assertEqual(main(["--interactive-approval", "--", "git", "commit", "-m", "change"]), 2)


if __name__ == "__main__":
    unittest.main()
