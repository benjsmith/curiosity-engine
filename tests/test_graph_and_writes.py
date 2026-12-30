"""Classic graph layout guards, figure embeds, and write-time dedupe."""

from __future__ import annotations

import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "skills" / "curiosity-engine" / "scripts"
GRAPH = (
    Path(__file__).resolve().parents[1]
    / "skills" / "curiosity-engine" / "template" / "wiki-view" / "static" / "graph.js"
)
HARNESS = Path(__file__).resolve().parent / "graph_runtime_harness.js"
sys.path.insert(0, str(SCRIPTS))

import score_diff  # noqa: E402


FIGURE_OK = """---
title: "[fig] Yield"
type: figure
asset: yield.svg
origin: created
---
![[figures/_assets/yield.svg]]

Yield rose through the quarter (vault:trial.extracted.md).
Enough words here for the figure floor to pass cleanly today.
"""

FIGURE_TEXT_ONLY = """---
title: "[fig] Yield"
type: figure
asset: yield.svg
origin: created
---
The chart shows yield rising through the quarter (vault:trial.extracted.md).
The page describes the image and never embeds the produced SVG file.
"""

EVIDENCE = """---
title: Trial outcome
type: evidence
---
The treated arm improved on the primary endpoint (vault:trial.extracted.md).
See [[trial-design]] for the protocol that produced this observation.
A second sentence keeps the evidence floor above fifty words of body text
so the new-page gate can accept a faithful first write of the finding.
The same observation is recorded here with enough extra wording to clear
the evidence floor without adding a second citation or a second wikilink.
"""


class GraphJsGuards(unittest.TestCase):
    def test_classic_graph_skips_zero_viewbox_and_nan_transforms(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "node is required for the graph.js runtime harness")
        proc = subprocess.run(
            [node, str(HARNESS)],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload["ok"])
        self.assertNotIn(payload["zeroBox"], ("0,0,0,0", "-0,-0,0,0"))
        self.assertEqual(payload["transform"], "translate(0,0)")
        self.assertTrue(GRAPH.is_file())


class ScoreDiffWrites(unittest.TestCase):
    def _run(self, page: Path, text: str) -> dict:
        argv = [
            "score_diff.py", str(page), "--new-page", "--new-text-stdin",
        ]
        old = sys.argv
        sys.argv = argv
        try:
            with redirect_stdout(io.StringIO()) as buf:
                sys.stdin = io.StringIO(text)
                score_diff.main()
            return json.loads(buf.getvalue().strip().splitlines()[-1])
        finally:
            sys.argv = old
            sys.stdin = sys.__stdin__

    def test_figure_page_must_embed_the_produced_image(self):
        with tempfile.TemporaryDirectory() as td:
            page = Path(td) / "wiki" / "figures" / "yield.md"
            bad = self._run(page, FIGURE_TEXT_ONLY)
            self.assertFalse(bad["accept"])
            self.assertIn("embed", bad["reason"])
            self.assertFalse(page.exists())
            good = self._run(page, FIGURE_OK)
            self.assertTrue(good["accept"], good)
            self.assertTrue(page.exists())

    def test_duplicate_evidence_page_is_refused_at_write_time(self):
        with tempfile.TemporaryDirectory() as td:
            folder = Path(td) / "wiki" / "evidence"
            folder.mkdir(parents=True)
            first = folder / "trial-outcome.md"
            ok = self._run(first, EVIDENCE)
            self.assertTrue(ok["accept"], ok)
            again = folder / "trial-outcome-copy.md"
            dup = self._run(again, EVIDENCE)
            self.assertFalse(dup["accept"])
            self.assertIn("duplicate", dup["reason"])
            self.assertFalse(again.exists())

    def test_new_page_can_rewrite_the_same_path(self):
        with tempfile.TemporaryDirectory() as td:
            page = Path(td) / "wiki" / "evidence" / "trial-outcome.md"
            first = self._run(page, EVIDENCE)
            self.assertTrue(first["accept"], first)
            rewritten = EVIDENCE.replace(
                "The treated arm improved",
                "The treated arm improved again",
            )
            second = self._run(page, rewritten)
            self.assertTrue(second["accept"], second)
            self.assertIn("improved again", page.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
