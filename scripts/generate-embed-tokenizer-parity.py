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
            "ids": "input_ids including [CLS] and [SEP], padding trimmed",
            "sampling": "every 7th non-empty line, first 25 distinct lines per file",
            "source_commit": commit,
            "files": FILES,
        },
        "cases": sample(root, commit, tokenizer),
    }
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{len(payload['cases'])} cases -> {output}")


if __name__ == "__main__":
    main()
