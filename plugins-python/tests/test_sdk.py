"""Tests for the Python plugin SDK and the meeting-notes-python example.

Run with: python -m unittest discover -s plugins-python/tests
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(REPO_ROOT, "plugins-python"))
sys.path.insert(0, os.path.join(REPO_ROOT, "examples", "plugins", "meeting-notes-python"))

from llm_wiki_plugin_sdk import (  # noqa: E402
    PluginCommandOutput,
    PluginConfigurationError,
    PluginFolderEntry,
    content_version_hex,
    define_plugin,
    discover_folders_matching,
    extract_json_comments,
    normalize_folder_entries,
    parse_commented_json,
    slugify,
    stringify_commented_json,
    strip_owned_section_markers,
    upsert_header_owned_section,
    upsert_owned_section,
)
from llm_wiki_plugin_sdk.fake_plugin_host import FakePluginHost  # noqa: E402

import worker as meeting_notes  # noqa: E402

with open(os.path.join(REPO_ROOT, "src", "plugin-sdk", "shared-sdk-cases.json"), encoding="utf-8") as handle:
    CASES = json.load(handle)


class SharedSdkCasesTest(unittest.TestCase):
    """The same cases the TypeScript and C# SDKs must pass."""

    def test_slugify(self) -> None:
        for case in CASES["slugify"]:
            self.assertEqual(slugify(case["input"]), case["expected"])

    def test_content_version_hex(self) -> None:
        for case in CASES["versionHex"]:
            self.assertEqual(content_version_hex(case["input"]), case["expected"])

    def test_upsert_owned_section(self) -> None:
        for c in CASES["upsertOwnedSection"]:
            self.assertEqual(upsert_owned_section(c["existing"], c["pluginId"], c["sectionName"], c["body"], c["header"]), c["expected"])

    def test_upsert_header_owned_section(self) -> None:
        for c in CASES["upsertHeaderOwnedSection"]:
            self.assertEqual(upsert_header_owned_section(c["existing"], c["pluginId"], c["sectionName"], c["body"], c["header"]), c["expected"])

    def test_strip_owned_section_markers(self) -> None:
        for c in CASES["stripOwnedSectionMarkers"]:
            self.assertEqual(strip_owned_section_markers(c["input"]), c["expected"])

    def test_commented_json(self) -> None:
        for c in CASES["commentedJson"]:
            parsed = parse_commented_json(c["input"])
            self.assertEqual(parsed["url"], c["expectedUrl"])
            self.assertEqual(len(parsed["items"]), c["expectedItemsCount"])
            self.assertEqual(extract_json_comments(c["input"]).header, c["expectedHeader"])
            round_trip = stringify_commented_json({"url": c["expectedUrl"], "items": ["one", "two"]}, existing_text=c["input"])
            self.assertTrue(round_trip.startswith(c["expectedHeader"] + "\n{"))
            self.assertIn('  // Keep URL slashes intact\n  "url":', round_trip)


class ConnectorHelpersTest(unittest.TestCase):
    def test_normalize_folder_entries_merges_duplicates(self) -> None:
        entries = normalize_folder_entries(["C:/notes", {"path": "C:\\notes\\", "includeSubdirs": True}, {"path": "D:/other"}])
        self.assertEqual(entries, [PluginFolderEntry("C:/notes", True), PluginFolderEntry("D:/other", False)])

    def test_discover_folders_matching_respects_include_subdirs(self) -> None:
        root = tempfile.mkdtemp()
        try:
            os.makedirs(os.path.join(root, "flat", "repo-one", ".git"))
            os.makedirs(os.path.join(root, "flat", "deep", "repo-skip", ".git"))
            os.makedirs(os.path.join(root, "nested", "team", "repo-two", ".git"))
            found = discover_folders_matching(
                [PluginFolderEntry(os.path.join(root, "flat"), False), PluginFolderEntry(os.path.join(root, "nested"), True)],
                lambda d: os.path.isdir(os.path.join(d, ".git")),
            )
            self.assertEqual([os.path.basename(f) for f in found], ["repo-one", "repo-two"])
        finally:
            shutil.rmtree(root, ignore_errors=True)


class WorkerHostTest(unittest.TestCase):
    def test_configuration_error_reports_needs_attention(self) -> None:
        def needs_setup(ctx):
            raise PluginConfigurationError("Choose a folder first.")

        finish = FakePluginHost().run_plugin_once(define_plugin({"run": needs_setup}), "demo", "C:/Wiki/Demo")
        self.assertEqual(finish["summary"], "Waiting for setup")
        self.assertEqual(finish["needsAttention"], "Choose a folder first.")

    def test_unexpected_error_reports_error(self) -> None:
        def broken(ctx):
            raise ValueError("boom")

        finish = FakePluginHost().run_plugin_once(define_plugin({"run": broken}), "demo", "C:/Wiki/Demo")
        self.assertEqual(finish, {"summary": "Run failed", "error": "boom"})

    def test_every_service_round_trips_through_the_host(self) -> None:
        def use_all(ctx):
            ctx.wiki.list()
            ctx.wiki.search("roadmap", top_k=3)
            ctx.wiki.graph("wiki/a.md")
            ctx.wiki.readiness(["wiki/a.md"])
            media = ctx.wiki.write_media("wiki/media/x.png", b"\x89PNG")
            model = ctx.models.generate("Hello", role="medium")
            image = ctx.models.describe_image(b"\x89PNG")
            ctx.sources.status("raw/sources/a.md")
            ctx.staging.write(__import__("llm_wiki_plugin_sdk").PluginStagingItem(id="s1", data={"n": 1}, message_count=2))
            staged = ctx.staging.read("s1")
            listed = ctx.staging.list()
            attachment = ctx.attachments.process("notes.txt", text_content="hello")
            ctx.state.write({"seen": True})
            return PluginCommandOutput(
                summary="ok",
                stats={
                    "mediaWritten": int(media.written),
                    "modelOk": int(model.text == "Generated text" and model.role == "medium"),
                    "imageOk": int(image.role == "vision"),
                    "stagedCount": staged.message_count if staged else 0,
                    "listed": len(listed),
                    "kept": int(attachment.keep),
                    "stateOk": int(ctx.state.read().get("seen") is True),
                },
            )

        finish = FakePluginHost().run_plugin_once(define_plugin({"run": use_all}), "demo", "C:/Wiki/Demo")
        self.assertEqual(finish["summary"], "ok")
        self.assertEqual(set(finish["stats"].values()), {1, 2})


class MeetingNotesExampleTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = tempfile.mkdtemp()
        self.notes = os.path.join(self.root, "notes")
        os.makedirs(os.path.join(self.notes, "archive"))
        self._write("2026-12-01 Planning.md", "Attendees: Sara Lind, Jan Jansen\n\nWe agreed on the Q1 roadmap.")
        self._write("2026-12-08 Retro.md", "Attendees: Jan Jansen\n\nWhat went well.")
        self._write("2026-12-09 Private chat.md", "Not for the wiki.")
        self._write(os.path.join("archive", "2026-11-01 Kickoff.md"), "Old kickoff.")
        self._write("photo.png", "not a note")
        self.definition = define_plugin(
            {"run": meeting_notes.import_meeting_notes, "preview": meeting_notes.import_meeting_notes},
            health_check=meeting_notes.health_check,
        )

    def tearDown(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)

    def _write(self, rel: str, text: str) -> None:
        with open(os.path.join(self.notes, rel), "w", encoding="utf-8") as handle:
            handle.write(text)

    def test_unconfigured_run_asks_for_a_folder(self) -> None:
        finish = FakePluginHost().run_plugin_once(self.definition, "meeting-notes-importer", "C:/Wiki/Demo")
        self.assertIn("Meeting Notes Importer", finish["needsAttention"])

    def test_imports_notes_applies_rules_and_updates_index(self) -> None:
        host = FakePluginHost()
        host.managed_files["meeting-rules"] = (
            "// Rules\n{\n  \"version\": 1,\n  \"skipTitleWords\": [\"private\"],\n"
            "  \"tagRules\": [{ \"word\": \"retro\", \"tag\": \"retrospective\" },],\n}\n"
        )
        finish = host.run_plugin_once(
            self.definition,
            "meeting-notes-importer",
            "C:/Wiki/Demo",
            configuration={"noteFolders": [{"path": self.notes, "includeSubdirs": False}], "dataClass": "internal"},
        )
        self.assertEqual(finish["stats"]["itemsRead"], 2)
        self.assertEqual(finish["stats"]["skipped"], 1)
        records = {r["title"]: r for r in host.submitted_batches[0]["records"]}
        self.assertEqual(sorted(records), ["Planning", "Retro"])
        self.assertEqual(records["Planning"]["people"], ["Sara Lind", "Jan Jansen"])
        self.assertEqual(records["Planning"]["date"], "2026-12-01")
        self.assertIn("retrospective", records["Retro"]["tags"])
        self.assertEqual(host.submitted_batches[0]["listingMode"], "full")
        index = host.wiki_pages[meeting_notes.INDEX_PAGE]
        self.assertIn("<!-- meeting-notes-importer:index:start -->", index)
        self.assertIn("- 2026-12-08: Retro", index)

        rerun = host.run_plugin_once(
            self.definition,
            "meeting-notes-importer",
            "C:/Wiki/Demo",
            configuration={"noteFolders": [{"path": self.notes, "includeSubdirs": True}]},
        )
        self.assertEqual(rerun["stats"]["itemsRead"], 3)

    def test_preview_writes_nothing(self) -> None:
        host = FakePluginHost()
        finish = host.run_plugin_once(
            self.definition,
            "meeting-notes-importer",
            "C:/Wiki/Demo",
            configuration={"noteFolders": [self.notes]},
            command="preview",
            dry_run=True,
        )
        self.assertTrue(finish["summary"].startswith("Preview: 3 note(s)"))
        self.assertEqual(host.submitted_batches, [])
        self.assertEqual(host.submitted_changes, [])


if __name__ == "__main__":
    unittest.main()
