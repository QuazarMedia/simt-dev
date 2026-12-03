"""Generate test/fixtures/embed-tokenizer-parity.json from Hugging Face's reference
BertTokenizer over real source lines.

This is an offline development tool, not part of the package: it needs `transformers`,
which the zero-dependency build does not ship. Run it only when you mean to refresh the
fixture, and commit the result together with the code change that motivated it.

    python3 -m venv /tmp/bert-ref
    /tmp/bert-ref/bin/pip install 'transformers==4.44.2'
    /tmp/bert-ref/bin/python scripts/generate-embed-tokenizer-parity.py . \
        test/fixtures/embed-tokenizer-parity.json --commit <sha>

Files are read from the commit, never from the working tree, so a dirty checkout cannot
be stamped with a clean `source_commit` and the fixture reproduces exactly. The generator
is newer than the commit the fixture records, so reproduce with the same `--commit`:

    ... . /tmp/again.json --commit <sha> && diff /tmp/again.json <fixture>

The reference is the *slow* Python tokenizer, the implementation whose rules the mjs
tokenizer mirrors. The vocabulary is the bundled model's own `model.vocab`, written back
to a vocab file in id order so the reference reads exactly the ids the model uses.

`cases` are short single lines with the padding trimmed. `full` holds the max-length
shape: three sampled lines of increasing length in distinct token bands (padding visible
at different offsets), one window of exactly max_length tokens (the fit/truncate
boundary), and multi-line windows built from consecutive non-empty lines until the input
is past the window (truncation visible). Each is encoded with `padding='max_length'` so
`input_ids` and `attention_mask` both have max_length entries, and carries `kind`
(`truncation`, `boundary` or `padding`) so the fixture says what it exercises.
"""

import argparse
import json
import subprocess
import sys
import tempfile
import tokenizers
import transformers
from pathlib import Path

from transformers import BertTokenizer

# A fixed, documented sample: source and documentation files across the subsystems the
# tokenizer serves, every seventh non-empty line, at most 25 distinct lines per file. The
# tokenizer's own test file is deliberately not sampled: a fixture that follows edits to
# the test it feeds chases its own tail.
FILES = [
    "src/index/store.mjs",
    "src/index/map.mjs",
    "src/index/vectors.mjs",
    "src/index/persist.mjs",
    "src/commands/local.mjs",
    "src/commands/repoindex.mjs",
    "src/local/config.mjs",
    "src/local/client.mjs",
    "packages/embed/src/tokenizer.mjs",
    "packages/embed/src/inference.mjs",
    "scripts/qualify-retrieval.mjs",
    "docs/guides/retrieval.md",
]

MODEL = Path("packages/embed/models/simt-embed-v1-int8/tokenizer.json")
MAX_LENGTH = 128


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True, encoding="utf-8").strip()


def read_at(root, commit, rel):
    return subprocess.check_output(
        ["git", "-C", str(root), "show", f"{commit}:{rel}"], text=True, encoding="utf-8"
    )


def reference_tokenizer(root, commit):
    spec = json.loads(read_at(root, commit, MODEL))
    vocab = spec["model"]["vocab"]
    ordered = [token for token, _ in sorted(vocab.items(), key=lambda item: item[1])]
    handle = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8")
    try:
        with handle:
            handle.write("\n".join(ordered) + "\n")
        return BertTokenizer(vocab_file=handle.name, do_lower_case=True)
    finally:
        Path(handle.name).unlink(missing_ok=True)


def untruncated(tokenizer, text):
    return len(tokenizer(text, truncation=False, padding=False)["input_ids"])


def full_case(tokenizer, text, before=None):
    before = untruncated(tokenizer, text) if before is None else before
    encoded = tokenizer(text, truncation=True, max_length=MAX_LENGTH, padding="max_length")
    if before > MAX_LENGTH:
        kind = "truncation"
    elif before == MAX_LENGTH:
        kind = "boundary"
    else:
        kind = "padding"
    return {
        "text": text,
        "kind": kind,
        "input_ids": encoded["input_ids"],
        "attention_mask": encoded["attention_mask"],
        "untruncated_tokens": before,
    }


def walk_windows(tokenizer, text):
    """(start line, end line, text, reference token count) for every run of consecutive
    non-empty lines, extended until it passes the window."""
    lines = [line for line in text.splitlines() if line.strip()]
    for start in range(len(lines)):
        chunk = ""
        for index in range(start, len(lines)):
            chunk = lines[index] if not chunk else f"{chunk}\n{lines[index]}"
            count = untruncated(tokenizer, chunk)
            yield start, index + 1, chunk, count
            if count > MAX_LENGTH:
                break


def boundary_window(tokenizer, text, starts=200):
    """The first consecutive-line window with exactly max_length reference tokens: 128
    fits and 129 truncates, so the boundary is pinned from both sides."""
    for start, _, chunk, count in walk_windows(tokenizer, text):
        if start >= starts:
            return None, None
        if count == MAX_LENGTH:
            return chunk, count
    return None, None


def padding_lines(tokenizer, cases):
    """Three distinct sampled lines in increasing token bands: padding after one token is
    not evidence that the pad boundary is right."""
    chosen = []
    seen = set()
    for low, high in [(4, 8), (12, 20), (28, 60)]:
        for case in cases:
            count = untruncated(tokenizer, case["text"])
            if low <= count <= high and count not in seen:
                chosen.append(case["text"])
                seen.add(count)
                break
    return chosen


def long_windows(tokenizer, text, take):
    """Real content past the window, one per starting line, skipping runs that begin
    inside the previous window. Returns (text, reference token count)."""
    windows = []
    next_start = 0
    for start, end, chunk, count in walk_windows(tokenizer, text):
        if start < next_start or count <= MAX_LENGTH:
            continue
        windows.append((chunk, count))
        next_start = end
        if len(windows) >= take:
            break
    return windows


def sample(root, commit, tokenizer):
    cases = []
    seen = set()
    for rel in FILES:
        picked = 0
        non_empty = 0
        for line in read_at(root, commit, rel).splitlines():
            if not line.strip():
                continue
            selected = non_empty % 7 == 0
            non_empty += 1
            if not selected or line in seen:
                continue
            seen.add(line)
            encoded = tokenizer(line, truncation=True, max_length=MAX_LENGTH)
            cases.append({"text": line, "ids": encoded["input_ids"]})
            picked += 1
            if picked >= 25:
                break
    return cases


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("root", help="repository root")
    parser.add_argument("output", help="fixture path to write")
    parser.add_argument("--commit", default="HEAD", help="commit the lines and provenance come from")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    output = Path(args.output).resolve()
    try:
        commit = git(root, "rev-parse", args.commit)
    except subprocess.CalledProcessError:
        sys.exit(f"cannot resolve {args.commit!r} in {root}")

    tokenizer = reference_tokenizer(root, commit)
    cases = sample(root, commit, tokenizer)
    windows = []
    for rel in FILES:
        if len(windows) >= 12:
            break
        windows.extend(long_windows(tokenizer, read_at(root, commit, rel), min(2, 12 - len(windows))))
    boundary = None, None
    for rel in FILES:
        boundary = boundary_window(tokenizer, read_at(root, commit, rel))
        if boundary[0] is not None:
            break
    full = [full_case(tokenizer, text) for text in padding_lines(tokenizer, cases)]
    if boundary[0] is not None:
        full.append(full_case(tokenizer, boundary[0], boundary[1]))
    full += [full_case(tokenizer, text, count) for text, count in windows]

    payload = {
        "reference": {
            "tokenizer": "transformers.BertTokenizer (slow)",
            "transformers": transformers.__version__,
            "tokenizers": tokenizers.__version__,
            "python": sys.version.split()[0],
            "vocab": "packages/embed/models/simt-embed-v1-int8/tokenizer.json model.vocab",
            "do_lower_case": True,
            "strip_accents": True,
            "max_length": MAX_LENGTH,
            "ids": "cases: input_ids including [CLS] and [SEP], padding trimmed",
            "full": "full: max_length input_ids and attention_mask with padding='max_length'; kind is truncation, boundary or padding",
            "sampling": "every 7th non-empty line, first 25 distinct lines per file",
            "full_selection": "3 distinct sampled lines of 4-8, 12-20 and 28-60 reference tokens, then the first window of exactly max_length tokens, then up to 2 windows per file past max_length (cap 12)",
            "windows": "consecutive non-empty lines joined with a newline until past max_length, first 2 per file, cap 12",
            "source_commit": commit,
            "files": FILES,
        },
        "cases": cases,
        "full": full,
    }
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{len(payload['cases'])} cases, {len(full)} full -> {output}")


if __name__ == "__main__":
    main()
