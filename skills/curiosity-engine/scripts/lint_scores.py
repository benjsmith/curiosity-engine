#!/usr/bin/env python3
"""Compute lint scores for all wiki pages.

Usage:
    python3 lint_scores.py                       # default wiki/ directory
    python3 lint_scores.py <wiki_dir>            # custom wiki path
    python3 lint_scores.py <wiki_dir> --top N    # only emit N worst pages
    python3 lint_scores.py <wiki_dir> --minimal  # only {page, composite}

Outputs JSON array sorted by composite score (worst first).
All scores are floats in [0, 1]. Higher = needs more work.

Four live dimensions, each weighted 0.25:
  - crossref_sparsity  (outbound link coverage)
  - orphan_rate        (inbound link coverage)
  - unsourced_density  (citation coverage on substantive lines)
  - vault_coverage_gap (unexplored relevant vault material)

Contradictions and query_misses were retired: the former's deterministic
negation-polarity check produced too many false positives; CURATE now
runs an explicit LLM-based semantic contradiction scan on concept/entity/
fact docs during the evaluate phase. Query-miss history was not reliably
populated. Both can return later if we get cleaner signals.

Flags exist because a full lint dump at 1000 pages is ~50k tokens, and the
CURATE batch phase only ever needs the top few. Pass `--top N --minimal`
to shrink the payload ~800x for target selection.
"""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from naming import SKIP_FILES  # noqa: E402


# Cache location and small helpers for per-page score caching. At scale
# this is the difference between a sub-second plan phase (unchanged pages
# hit cache) and an O(pages × titles) recompute every wave.
_CACHE_FILENAME = ".score_cache.json"


def _text_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _titles_hash(titles: set) -> str:
    return hashlib.sha256("|".join(sorted(titles)).encode("utf-8")).hexdigest()[:16]


def _vault_rowcount(vault_db_path: Path) -> int:
    """Total source rows in the vault FTS5 index. Used as a cache buster.

    New vault entries shift every page's vault_coverage_gap (the top BM25
    hits can change), so any vault growth invalidates the whole cache.
    """
    if vault_db_path is None or not vault_db_path.exists():
        return 0
    try:
        import sqlite3
        conn = sqlite3.connect(str(vault_db_path))
        row = conn.execute("SELECT count(*) FROM sources").fetchone()
        conn.close()
        return int(row[0]) if row else 0
    except Exception:
        return 0


def _cache_path(wiki_dir: Path) -> Path:
    return wiki_dir.parent / ".curator" / _CACHE_FILENAME


def _load_cache(wiki_dir: Path, titles_hash: str, vault_rowcount: int) -> dict:
    """Return cached pages map, or empty if global invariants drifted.

    Global invariants: title set (affects crossref_sparsity for every
    page) and vault rowcount (affects vault_coverage_gap for every page).
    Per-page invariants are checked in compute_all.
    """
    path = _cache_path(wiki_dir)
    if not path.exists():
        return {}
    try:
        cache = json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return {}
    if (cache.get("titles_hash") != titles_hash
            or cache.get("vault_rowcount") != vault_rowcount):
        return {}
    return cache.get("pages", {})


def _save_cache(wiki_dir: Path, titles_hash: str, vault_rowcount: int,
                pages: dict) -> None:
    path = _cache_path(wiki_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "titles_hash": titles_hash,
        "vault_rowcount": vault_rowcount,
        "pages": pages,
    }
    try:
        path.write_text(json.dumps(payload))
    except OSError:
        pass


def wiki_pages_in(wiki_dir: Path):
    """Return all live wiki pages. Excludes SKIP_FILES, filename
    dotfiles (`.gitkeep`, …), and any path inside a dotfile-prefixed
    directory (`.deleted/<project>/`, `.history/`, …) so soft-deleted
    content doesn't get scored."""
    return [
        p for p in wiki_dir.rglob("*.md")
        if p.name not in SKIP_FILES
        and not p.name.startswith(".")
        and not any(part.startswith(".") for part in p.relative_to(wiki_dir).parts)
    ]


_WORD_RE = re.compile(r"\w+")


class MentionIndex:
    """Finds which page titles a text mentions without testing every title.

    A title matches only where each of its words is a whole word of the
    text (word boundary at both ends, hyphens read as spaces). So a title
    can be skipped unless one of its words appears among the text's words.
    Each title is filed under its rarest word, which keeps a title like
    "calendar-invite-elize-chandler-0ad3" out of every page that merely
    says "calendar". The exact regex still decides every candidate, so
    the result equals testing all titles, in time that follows the text
    length rather than the number of titles.
    """

    def __init__(self, titles) -> None:
        phrases = {t: t.replace("-", " ") for t in titles if len(t) >= 4}
        words = {t: set(_WORD_RE.findall(p)) for t, p in phrases.items()}
        frequency: dict = {}
        for ws in words.values():
            for w in ws:
                frequency[w] = frequency.get(w, 0) + 1
        self._phrase = phrases
        self._by_word: dict = {}
        # Titles with no word character have no word to file under; they
        # are tested against every text, as before.
        self._wordless: list = []
        for t, ws in words.items():
            if not ws:
                self._wordless.append(t)
                continue
            key = min(ws, key=lambda w: (frequency[w], -len(w), w))
            self._by_word.setdefault(key, []).append(t)
        self._patterns: dict = {}
        self.checked = 0  # regex tests run; tests assert it stays small

    def _matches(self, title: str, text_lower: str) -> bool:
        pattern = self._patterns.get(title)
        if pattern is None:
            pattern = re.compile(r"\b" + re.escape(self._phrase[title]) + r"\b")
            self._patterns[title] = pattern
        self.checked += 1
        return pattern.search(text_lower) is not None

    def mentioned(self, text_lower: str, own_stem: str) -> set:
        found: set = set()
        candidates = list(self._wordless)
        for word in set(_WORD_RE.findall(text_lower)):
            candidates.extend(self._by_word.get(word, ()))
        for t in candidates:
            if t != own_stem and self._matches(t, text_lower):
                found.add(t)
        return found


def crossref_sparsity(text: str, all_titles: set, own_stem: str,
                      index: "MentionIndex | None" = None) -> float:
    """Fraction of linkable entity/concept mentions that aren't [[linked]].

    Self-references excluded. Uses word-boundary matching on hyphen-expanded
    stems to avoid false positives (e.g. stem "data" matching "metadata").
    Pages with zero mentions return 0. The index is built once per scoring
    pass by compute_all; a lone call builds its own.
    """
    if not all_titles:
        return 0.0
    text_lower = text.lower()
    mentioned = (index or MentionIndex(all_titles)).mentioned(
        text_lower, own_stem)
    if not mentioned:
        return 0.0
    linked = {t for t in mentioned
              if f"[[{t}]]" in text_lower or f"[[{t}|" in text_lower}
    return round(1.0 - (len(linked) / len(mentioned)), 2)


def orphan_rate(own_stem: str, inbound: dict) -> float:
    """Penalty for pages with few inbound wikilinks from elsewhere in the wiki.

    0 inbound -> 1.0 (orphan)
    1 inbound -> 0.66
    2 inbound -> 0.33
    3+ inbound -> 0.0
    """
    n = inbound.get(own_stem, 0)
    if n == 0:
        return 1.0
    if n == 1:
        return 0.66
    if n == 2:
        return 0.33
    return 0.0


def unsourced_density(text: str) -> float:
    """Fraction of substantive prose lines that carry no (vault:...) citation."""
    substantive = 0
    unsourced = 0
    in_frontmatter = False
    frontmatter_seen = 0
    for line in text.split("\n"):
        s = line.strip()
        if s == "---":
            frontmatter_seen += 1
            in_frontmatter = frontmatter_seen == 1
            continue
        if in_frontmatter or not s or s.startswith("#"):
            continue
        if len(s.split()) < 5:
            continue
        substantive += 1
        if "(vault:" not in s:
            unsourced += 1
    if substantive == 0:
        return 0.0
    return round(unsourced / substantive, 2)


def vault_coverage_gap(page_stem: str, text: str, vault_db_path) -> float:
    """Fraction of relevant vault material not cited on this page.

    Queries vault.db FTS (BM25) for the page's topic. Counts how many of
    the top vault hits aren't cited via (vault:...). Higher = more relevant
    source material this page hasn't incorporated yet.
    """
    if vault_db_path is None or not vault_db_path.exists():
        return 0.0
    query = page_stem.replace("-", " ").replace("_", " ")
    if len(query) < 3:
        return 0.0
    try:
        import sqlite3
        conn = sqlite3.connect(str(vault_db_path))
        rows = conn.execute(
            "SELECT path FROM sources WHERE sources MATCH ? "
            "ORDER BY bm25(sources) LIMIT 10",
            (query,),
        ).fetchall()
        conn.close()
    except Exception:
        return 0.0
    if not rows:
        return 0.0
    text_lower = text.lower()
    uncited = 0
    for (path,) in rows:
        if f"(vault:{path})" not in text_lower and path.lower() not in text_lower:
            uncited += 1
    return round(uncited / len(rows), 2)


def _inbound_from_graph(wiki_dir: Path, titles: set):
    """Inbound wikilink counts from the kuzu graph (stems -> count).

    Returns None if kuzu isn't installed or the graph file is missing so
    callers can fall back. Counts distinct source pages, matching the
    substring-scan semantics of the fallback.
    """
    graph_path = wiki_dir.parent / ".curator" / "graph.kuzu"
    if not graph_path.exists():
        return None
    try:
        import kuzu
        db = kuzu.Database(str(graph_path))
        conn = kuzu.Connection(db)
        result = conn.execute(
            "MATCH (a:WikiPage)-[:WikiLink]->(b:WikiPage) "
            "WHERE a.path <> b.path "
            "RETURN b.path, count(DISTINCT a)"
        )
        counts = {t: 0 for t in titles}
        while result.has_next():
            target_path, n = result.get_next()
            stem = Path(target_path).stem.lower()
            if stem in counts:
                counts[stem] = n
        return counts
    except Exception:
        return None


# Every [[target]] or [[target|label]] in a text. The lookahead lets
# matches overlap, so "[[[[a]]" still yields "a", as a substring test would.
_LINK_TARGET_RE = re.compile(r"(?=\[\[([^\[\]|]*)(?:\||\]\]))")
_LINK_CHARS = frozenset("[]|")


def _inbound_from_scan(pages_text: dict, titles: set) -> dict:
    """Fallback when the graph is unavailable: count distinct linking pages.

    One pass over each page's links, so the cost follows the amount of
    text. The earlier version tested every title against every page, which
    on 27,000 pages is hundreds of millions of substring searches. A title
    holding "[", "]" or "|" cannot come out of the link pattern, so those
    few are still tested by substring.
    """
    inbound = {t: 0 for t in titles}
    odd = [t for t in titles if _LINK_CHARS & set(t)]
    for page, text in pages_text.items():
        own = page.stem.lower()
        text_lower = text.lower()
        linked = set(_LINK_TARGET_RE.findall(text_lower))
        for t in odd:
            if f"[[{t}]]" in text_lower or f"[[{t}|" in text_lower:
                linked.add(t)
        for t in linked:
            if t != own and t in inbound:
                inbound[t] += 1
    return inbound


def compute_all(wiki_dir: Path) -> list:
    """Score every page under wiki_dir. Sorted worst-first by composite.

    Two passes: (1) gather inbound-link counts, (2) score each page.

    Four dimensions, each 0.25:
    - crossref_sparsity  (outbound link quality)
    - orphan_rate        (inbound link coverage)
    - unsourced_density  (citation coverage)
    - vault_coverage_gap (unexplored vault material)

    **Incremental cache.** Per-page scores are cached at
    `.curator/.score_cache.json` keyed by text hash + inbound count. A
    page whose text and inbound count are unchanged since last run
    returns cached scores without recomputation. Global invariants
    (title set, vault rowcount) invalidate the whole cache — adding /
    renaming / deleting a page changes crossref_sparsity for every
    page; adding vault sources changes vault_coverage_gap for every
    page. Typical CURATE wave touches a handful of pages, so the cache
    hit rate is ~(N - touched)/N after the second wave.
    """
    pages = wiki_pages_in(wiki_dir)
    pages_text = {p: p.read_text() for p in pages}
    titles = {p.stem.lower() for p in pages}
    vault_db_path = wiki_dir.parent / "vault" / "vault.db"

    inbound = _inbound_from_graph(wiki_dir, titles)
    if inbound is None:
        inbound = _inbound_from_scan(pages_text, titles)

    mention_index = MentionIndex(titles)
    titles_h = _titles_hash(titles)
    vault_n = _vault_rowcount(vault_db_path)
    cached_pages = _load_cache(wiki_dir, titles_h, vault_n)
    new_cache: dict = {}

    results = []
    for page, text in pages_text.items():
        rel = str(page.relative_to(wiki_dir))
        own = page.stem.lower()
        th = _text_hash(text)
        inb = inbound.get(own, 0)

        prior = cached_pages.get(rel)
        if (prior is not None
                and prior.get("text_hash") == th
                and prior.get("inbound") == inb):
            scores = prior["scores"]
        else:
            scores = {
                "crossref_sparsity": crossref_sparsity(
                    text, titles, own, mention_index),
                "orphan_rate": orphan_rate(own, inbound),
                "unsourced_density": unsourced_density(text),
                "vault_coverage_gap": vault_coverage_gap(own, text, vault_db_path),
            }
            scores["composite"] = round(
                0.25 * scores["crossref_sparsity"]
                + 0.25 * scores["orphan_rate"]
                + 0.25 * scores["unsourced_density"]
                + 0.25 * scores["vault_coverage_gap"],
                3,
            )

        new_cache[rel] = {"text_hash": th, "inbound": inb, "scores": scores}
        results.append({"page": rel, "scores": scores})

    _save_cache(wiki_dir, titles_h, vault_n, new_cache)

    results.sort(key=lambda x: x["scores"]["composite"], reverse=True)
    return results


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("wiki", nargs="?", default="wiki",
                    help="wiki directory (default: wiki)")
    # Accept --limit as an alias. Other scripts in the skill (vault_search,
    # graph bridge-candidates) use --limit, so LLM callers reaching for a
    # conventional flag name can hit either and not fail the call.
    ap.add_argument("--top", "--limit", dest="top", type=int, default=None,
                    help="only emit top N worst pages")
    ap.add_argument("--minimal", action="store_true",
                    help="emit {page, composite} only")
    args = ap.parse_args()

    results = compute_all(Path(args.wiki))

    if args.top is not None:
        results = results[: args.top]
    if args.minimal:
        results = [{"page": r["page"], "composite": r["scores"]["composite"]}
                   for r in results]

    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
