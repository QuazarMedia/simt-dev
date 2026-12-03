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

`cases` are short single lines with the padding trimmed. `padded` is the full shape: three
sampled lines of increasing length in distinct token bands (padding visible at different
offsets) and multi-line windows built from consecutive non-empty lines until the input is
past the window (truncation visible). Each is encoded with `padding='max_length'` so
`input_ids` and `attention_mask` both have max_length entries, and carries `kind` so the
fixture says whether it exercises truncation or padding.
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


def padded_case(tokenizer, text):
    encoded = tokenizer(text, truncation=True, max_length=MAX_LENGTH, padding="max_length")
    before = untruncated(tokenizer, text)
    return {
        "text": text,
        "kind": "truncation" if before > MAX_LENGTH else "padding",
        "input_ids": encoded["input_ids"],
        "attention_mask": encoded["attention_mask"],
        "untruncated_tokens": before,
    }


def short_padded(tokenizer, cases):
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
    """Real content past the window: consecutive non-empty lines joined until the input
    exceeds max_length."""
    lines = [line for line in text.splitlines() if line.strip()]
    windows = []
    start = 0
    while start < len(lines) and len(windows) < take:
        chunk = ""
        index = start
        while index < len(lines):
            chunk = lines[index] if not chunk else f"{chunk}\n{lines[index]}"
            index += 1
            if untruncated(tokenizer, chunk) > MAX_LENGTH:
                windows.append(chunk)
                break
        start = index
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
    padded = [padded_case(tokenizer, text) for text in short_padded(tokenizer, cases)]
    padded += [padded_case(tokenizer, window) for window in windows]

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
            "padded": "padded: max_length input_ids and attention_mask with padding='max_length'; kind is truncation or padding",
            "sampling": "every 7th non-empty line, first 25 distinct lines per file",
            "padded_selection": "3 distinct sampled lines of 4-8, 12-20 and 28-60 reference tokens",
            "windows": "consecutive non-empty lines joined with a newline until past max_length, first 2 per file, cap 12",
            "source_commit": commit,
            "files": FILES,
        },
        "cases": cases,
        "padded": padded,
    }
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{len(payload['cases'])} cases, {len(padded)} padded -> {output}")


if __name__ == "__main__":
    main()
