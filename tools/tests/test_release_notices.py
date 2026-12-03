from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    "generate_release_notes", Path(__file__).resolve().parents[1] / "generate_release_notes.py"
)
assert SPEC and SPEC.loader
notes = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(notes)


class ReleaseNoticesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        patcher = mock.patch.object(notes, "RELEASE_NOTICES_DIR", self.tmp)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, version: str, text: str) -> None:
        (self.tmp / f"{version}.md").write_text(text)

    def test_a_notice_goes_into_the_first_release_at_or_after_its_version(self) -> None:
        self.write("2026.12.0", "Compiled scenes are gone.")
        self.assertEqual(notes.release_notices("2026.12.0", "v2026.11.17"), ["Compiled scenes are gone."])
        self.assertEqual(notes.release_notices("2026.12.1", "v2026.11.17"), ["Compiled scenes are gone."])
        self.assertEqual(notes.release_notices("2026.12.1", "v2026.12.0"), [])
        self.assertEqual(notes.release_notices("2026.11.18", "v2026.11.17"), [])

    def test_notices_come_oldest_first_and_without_a_previous_tag_all_count(self) -> None:
        self.write("2026.12.0", "B")
        self.write("2026.11.2", "A")
        self.write("notes", "ignored")
        self.assertEqual(notes.release_notices("2026.12.0", None), ["A", "B"])

    def test_the_notice_leads_the_notes(self) -> None:
        self.write("2026.12.0", "Read this.")
        with mock.patch.object(notes, "previous_release_version", lambda base_ref: "v2026.11.17"):
            out = notes.with_release_notices("## New features\n\n- x\n", "2026.12.0", "abc")
            self.assertTrue(out.startswith("## Before you update\n\nRead this.\n\n## New features"))
            self.assertEqual(notes.with_release_notices("## New features\n", "2026.11.18", "abc"), "## New features\n")


class CheckedInNoticesTest(unittest.TestCase):
    def test_the_checked_in_notices_are_named_by_version(self) -> None:
        for path in notes.RELEASE_NOTICES_DIR.glob("*"):
            self.assertIsNotNone(notes.version_key(path.stem), path.name)
            self.assertTrue(path.read_text().strip())


if __name__ == "__main__":
    unittest.main()
