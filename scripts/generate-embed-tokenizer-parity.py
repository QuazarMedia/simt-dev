"""Generate test/fixtures/embed-tokenizer-parity.json from Hugging Face's reference
BertTokenizer over real source lines.

This is an offline development tool, not part of the package: it needs `transformers`,
which the zero-dependency build does not ship. Run it only when you mean to refresh the
fixture, and commit the result together with the code change that motivated it.

    python3 -m venv /tmp/bert-ref
    /tmp/bert-ref/bin/pip install 'transformers==4.44.2'
    /tmp/bert-ref/bin/python scripts/generate-embed-tokenizer-parity.py . \
        test/fixtures/embed-tokenizer-parity.json

The reference is the *slow* Python tokenizer, the implementation whose rules the mjs
tokenizer mirrors. The vocabulary is the bundled model's own `model.vocab`, written back
to a vocab file in id order so the reference reads exactly the ids the model uses.
"""

import json
import subprocess
import sys
import tempfile
import tokenizers
import transformers
from pathlib import Path

from transformers import BertTokenizer

ROOT = Path(sys.argv[1]).resolve()
OUT = Path(sys.argv[2]).resolve()

MODEL = ROOT / "packages/embed/models/simt-embed-v1-int8/tokenizer.json"
MAX_LENGTH = 128

# A fixed, documented sample: source and documentation files across the subsystems the
# tokenizer serves, every seventh non-empty line, at most 25 distinct lines per file.
FILES = [
    "src/index/store.mjs",
    "src/index/map.mjs",
    "src/index/vectors.mjs",
    "src/commands/local.mjs",
    "src/commands/repoindex.mjs",
    "src/local/config.mjs",
    "src/local/client.mjs",
    "packages/embed/src/tokenizer.mjs",
    "packages/embed/src/inference.mjs",
    "scripts/qualify-retrieval.mjs",
    "test/embed-tokenizer.test.mjs",
    "docs/guides/retrieval.md",
]


def reference_tokenizer():
    spec = json.loads(MODEL.read_text())
    vocab = spec["model"]["vocab"]
    ordered = [token for token, _ in sorted(vocab.items(), key=lambda item: item[1])]
    handle = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False)
    with handle:
        handle.write("\n".join(ordered) + "\n")
    tokenizer = BertTokenizer(vocab_file=handle.name, do_lower_case=True)
    Path(handle.name).unlink()
    return tokenizer


def sample(tokenizer):
    cases = []
    seen = set()
    for rel in FILES:
        picked = 0
        for index, line in enumerate((ROOT / rel).read_text().splitlines()):
            if not line.strip() or index % 7 or line in seen:
                continue
            seen.add(line)
            encoded = tokenizer(line, truncation=True, max_length=MAX_LENGTH)
            cases.append({"text": line, "ids": encoded["input_ids"]})
            picked += 1
            if picked >= 25:
                break
    return cases


def source_commit():
    try:
        return subprocess.check_output(
            ["git", "-C", str(ROOT), "rev-parse", "HEAD"], text=True
        ).strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


tokenizer = reference_tokenizer()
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
        "source_commit": source_commit(),
        "files": FILES,
    },
    "cases": sample(tokenizer),
}
OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n")
print(f"{len(payload['cases'])} cases -> {OUT}")
