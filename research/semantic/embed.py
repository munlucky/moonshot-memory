"""Adapted from stage1a2/embed.py (3fa08dec). Query first, then approved summaries."""
import hashlib
import json
import sys
from pathlib import Path
from time import perf_counter


MAX_BYTES = 1024 * 1024
MAX_TOKENS = 128  # includes special tokens
TOKENIZER = "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441"
MODEL = "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc"


class ResourceError(Exception):
    pass


def checked(path, digest, size):
    try:
        with path.open("rb") as stream:
            data = stream.read(size + 1)
    except OSError:
        raise ResourceError("resource_unavailable") from None
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise ResourceError("resource_digest_mismatch")
    return data


def read_input():
    raw = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError()
    texts = json.loads(raw.decode("utf-8"))
    if not isinstance(texts, list) or not 1 <= len(texts) <= 512:
        raise ValueError()
    for index, text in enumerate(texts):
        if not isinstance(text, str) or not text.strip() or len(text) > (1600 if index else 512):
            raise ValueError()
        text.encode("utf-8", "strict")
    return texts


def load(root):
    if sys.version_info[:2] != (3, 11) or not sys.flags.isolated or not sys.dont_write_bytecode:
        raise ResourceError("runtime_mismatch")
    try:
        import numpy as np
        import onnxruntime as ort
        import tokenizers
    except ImportError:
        raise ResourceError("runtime_mismatch") from None

    if (np.__version__, ort.__version__, tokenizers.__version__) != ("2.3.5", "1.23.2", "0.22.1"):
        raise ResourceError("runtime_mismatch")
    # Consume exactly the bytes checked, without reopening either file.
    vocabulary = checked(root / "tokenizer.json", TOKENIZER, 17082913)
    weights = checked(root / "model_quantized.onnx", MODEL, 118308126)
    tokenizer = tokenizers.Tokenizer.from_buffer(vocabulary)
    tokenizer.no_padding()
    tokenizer.enable_truncation(max_length=MAX_TOKENS)
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    options.log_severity_level = 4
    session = ort.InferenceSession(weights, options, providers=["CPUExecutionProvider"])
    if session.get_providers() != ["CPUExecutionProvider"]:
        raise RuntimeError()
    return np, tokenizer, session


def run():
    start = perf_counter()
    texts = read_input()
    np, tokenizer, session = load(Path(sys.argv[1]))
    startup = perf_counter() - start
    scores = []
    truncated = []
    preprocessing = inference = 0.0
    for index, text in enumerate(texts):
        before = perf_counter()
        encoded = tokenizer.encode(text)
        truncated.append(bool(encoded.overflowing))
        if len(encoded.ids) > MAX_TOKENS:
            raise ValueError()
        feed = {
            "input_ids": np.array([encoded.ids], dtype=np.int64),
            "attention_mask": np.array([encoded.attention_mask], dtype=np.int64),
            "token_type_ids": np.array([encoded.type_ids], dtype=np.int64),
        }
        ready = perf_counter()
        preprocessing += ready - before
        hidden = session.run(None, feed)[0]
        inference += perf_counter() - ready
        mask = feed["attention_mask"][..., None]
        if hidden.shape != (1, len(encoded.ids), 384) or not mask.sum():
            raise ValueError()
        mean = (hidden * mask).sum(axis=(0, 1)) / mask.sum()
        norm = np.linalg.norm(mean)
        if not np.isfinite(norm) or norm <= 0:
            raise ValueError()
        vector = mean / norm
        if index == 0:
            query = vector
        else:
            scores.append(float(np.clip(query @ vector, -1, 1)))
    result = dict(scores=scores, truncated=truncated, startupMs=startup * 1000,
                  preprocessingMs=preprocessing * 1000, inferenceMs=inference * 1000)
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        run()
    except ResourceError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("embedding_failed")
