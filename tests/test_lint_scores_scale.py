"""Lint scoring cost at scale, and equality with the earlier all-pairs scan.

The reference functions below are the earlier implementations, kept here
so the faster ones are checked against them on arbitrary titles and text.
"""
from __future__ import annotations

import random
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skills" / "curiosity-engine" / "scripts"))

import lint_scores  # noqa: E402


def reference_crossref(text: str, all_titles: set, own_stem: str) -> float:
    if not all_titles:
        return 0.0
    text_lower = text.lower()
    mentioned = set()
    for t in all_titles:
        if t == own_stem or len(t) < 4:
            continue
        pattern = r"\b" + re.escape(t.replace("-", " ")) + r"\b"
        if re.search(pattern, text_lower):
            mentioned.add(t)
    if not mentioned:
        return 0.0
    linked = {t for t in mentioned
              if f"[[{t}]]" in text_lower or f"[[{t}|" in text_lower}
    return round(1.0 - (len(linked) / len(mentioned)), 2)


def reference_inbound(pages_text: dict, titles: set) -> dict:
    inbound = {t: 0 for t in titles}
    for page, text in pages_text.items():
        own = page.stem.lower()
        text_lower = text.lower()
        for t in titles:
            if t == own:
                continue
            if f"[[{t}]]" in text_lower or f"[[{t}|" in text_lower:
                inbound[t] += 1
    return inbound


WORDS = ["alpha", "beta", "gamma", "data", "meta", "model", "über", "x_y",
         "a", "gpt", "4", "5", "c++", "[x]", "a|b", "---", "mixture", "of",
         "experts", "calendar", "invite", "0ad3", "naïve", "co-op"]
SEPARATORS = [" ", "  ", ". ", ", ", "-", "\n", "[[", "]]", "|", "+", "(", ")"]


def random_title(rng: random.Random) -> str:
    return "-".join(rng.choice(WORDS) for _ in range(rng.randint(1, 3))).lower()


def random_text(rng: random.Random, titles: list) -> str:
    parts = []
    for _ in range(rng.randint(5, 40)):
        roll = rng.random()
        if roll < 0.35:
            parts.append(rng.choice(titles).replace("-", " "))
        elif roll < 0.5:
            parts.append("[[" + rng.choice(titles) + "]]")
        elif roll < 0.6:
            parts.append("[[" + rng.choice(titles) + "|label]]")
        elif roll < 0.65:
            parts.append("[[[[" + rng.choice(titles) + "]]")
        else:
            parts.append(rng.choice(WORDS))
        parts.append(rng.choice(SEPARATORS))
    return "".join(parts)


class EqualsTheAllPairsScan(unittest.TestCase):
    def test_crossref_matches_reference_on_random_text(self) -> None:
        rng = random.Random(11)
        titles = sorted({random_title(rng) for _ in range(120)})
        index = lint_scores.MentionIndex(set(titles))
        for _ in range(400):
            text = random_text(rng, titles)
            own = rng.choice(titles)
            self.assertEqual(
                lint_scores.crossref_sparsity(text, set(titles), own, index),
                reference_crossref(text, set(titles), own),
                msg=repr(text),
            )

    def test_crossref_without_index_matches_reference(self) -> None:
        rng = random.Random(5)
        titles = sorted({random_title(rng) for _ in range(40)})
        for _ in range(50):
            text = random_text(rng, titles)
            own = rng.choice(titles)
            self.assertEqual(
                lint_scores.crossref_sparsity(text, set(titles), own),
                reference_crossref(text, set(titles), own),
            )

    def test_inbound_matches_reference_on_random_pages(self) -> None:
        rng = random.Random(23)
        titles = sorted({random_title(rng) for _ in range(120)})
        pages = {Path(f"p{i}/{rng.choice(titles)}-{i}.md"): "" for i in range(150)}
        stems = {p.stem.lower() for p in pages}
        link_titles = sorted(stems | set(titles))
        pages = {p: random_text(rng, link_titles) for p in pages}
        all_titles = {p.stem.lower() for p in pages} | set(titles)
        self.assertEqual(
            lint_scores._inbound_from_scan(pages, all_titles),
            reference_inbound(pages, all_titles),
        )

    def test_overlapping_and_piped_links_count_once_per_page(self) -> None:
        pages = {
            Path("a.md"): "[[b]] and [[b|label]] and [[[[c]]",
            Path("b.md"): "[[a]] [[b]]",
            Path("c.md"): "",
        }
        titles = {"a", "b", "c"}
        self.assertEqual(
            lint_scores._inbound_from_scan(pages, titles),
            {"a": 1, "b": 1, "c": 1},
        )
        self.assertEqual(
            lint_scores._inbound_from_scan(pages, titles),
            reference_inbound(pages, titles),
        )


class CostFollowsTextNotTitles(unittest.TestCase):
    def test_regex_tests_per_page_stay_small_with_thousands_of_titles(self) -> None:
        titles = {f"calendar-invite-person{i}-{i:04x}" for i in range(3000)}
        index = lint_scores.MentionIndex(titles)
        pages = 200
        for i in range(pages):
            text = f"A calendar invite with person{i} and code {i:04x} today."
            lint_scores.crossref_sparsity(text, titles, f"page-{i}", index)
        # The earlier scan ran len(titles) * pages = 600,000 tests.
        self.assertLess(index.checked, 3 * pages)

    def test_compute_all_scores_a_large_wiki_without_all_pairs_work(self) -> None:
        count = 2500
        with tempfile.TemporaryDirectory() as tmp:
            wiki = Path(tmp) / "wiki" / "sources"
            wiki.mkdir(parents=True)
            for i in range(count):
                (wiki / f"calendar-invite-person{i}-{i:04x}.md").write_text(
                    f"# Invite {i}\n\nA calendar invite for person{i} "
                    f"with code {i:04x}; see [[calendar-invite-person"
                    f"{(i + 1) % count}-{(i + 1) % count:04x}]].\n",
                    encoding="utf-8",
                )
            checks = []
            original = lint_scores.MentionIndex

            class Counting(original):  # type: ignore[misc, valid-type]
                def __init__(self, titles) -> None:
                    super().__init__(titles)
                    checks.append(self)

            lint_scores.MentionIndex = Counting
            try:
                results = lint_scores.compute_all(Path(tmp) / "wiki")
            finally:
                lint_scores.MentionIndex = original
            self.assertEqual(len(results), count)
            # Every page is linked from exactly one other page.
            self.assertTrue(all(r["scores"]["orphan_rate"] == 0.66 for r in results))
            self.assertLess(checks[0].checked, 5 * count)


if __name__ == "__main__":
    unittest.main()
