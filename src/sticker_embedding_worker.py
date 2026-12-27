"""Local multimodal image/text embeddings for QQ stickers.

This is a small, long-lived JSON-lines worker started by the Q-dsh runtime.
It deliberately has no network knowledge: the Node side passes an existing
local model directory and sets offline environment variables before spawn.

Requests (one JSON object per line on stdin):
  {"id": 1, "op": "embed_texts", "texts": ["比耶"]}
  {"id": 2, "op": "embed_images", "items": [{"id": "x", "path": "..."}]}
  {"id": 3, "op": "shutdown"}

Responses go to stdout as one JSON object per line. Human-readable progress
and library warnings always go to stderr, so stdout stays machine-readable.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import traceback
from typing import Any

QUERY_PROMPT = "Retrieve relevant sticker images for the query."


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def prepare_directories(model_dir: str, cache_dir: str) -> None:
    """Keep Hugging Face, Torch and temp files beside the E-drive model."""

    if not cache_dir:
        cache_dir = os.path.dirname(model_dir)
    os.makedirs(cache_dir, exist_ok=True)
    paths = {
        "HF_HOME": os.path.join(cache_dir, "hf-home"),
        "TORCH_HOME": os.path.join(cache_dir, "torch"),
        "TEMP": os.path.join(cache_dir, "tmp"),
        "TMP": os.path.join(cache_dir, "tmp"),
        "TMPDIR": os.path.join(cache_dir, "tmp"),
    }
    for key, value in paths.items():
        os.makedirs(value, exist_ok=True)
        os.environ[key] = value

    # The worker must never try to download a different model or tokenizer.
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")


def normalize_vector(values: Any) -> list[float]:
    """Return a plain Python list of finite floats with unit L2 norm."""

    vector = [float(value) for value in values]
    norm = math.sqrt(sum(value * value for value in vector))
    if not vector or not math.isfinite(norm) or norm <= 0.0:
        raise ValueError("embedding model returned an empty or non-finite vector")
    return [value / norm for value in vector]


def frame_positions(frame_count: int, max_frames: int) -> list[int]:
    """Pick up to ``max_frames`` evenly spaced frames, including both ends."""

    count = max(1, int(frame_count))
    limit = max(1, int(max_frames))
    if count <= limit:
        return list(range(count))
    if limit == 1:
        return [count // 2]
    return sorted({round(index * (count - 1) / (limit - 1)) for index in range(limit)})


def read_frames(path: str, max_frames: int):
    """Read RGB frames from PNG/JPEG/WebP/GIF, flattening alpha to white."""

    from PIL import Image

    with Image.open(path) as image:
        frames = int(getattr(image, "n_frames", 1) or 1)
        positions = frame_positions(frames, max_frames)
        result = []
        for position in positions:
            image.seek(position)
            frame = image.convert("RGBA")
            background = Image.new("RGBA", frame.size, (255, 255, 255, 255))
            result.append(Image.alpha_composite(background, frame).convert("RGB"))
        return positions, result


class EmbeddingService:
    def __init__(self, model_dir: str, device: str):
        self.model_dir = model_dir
        self.requested_device = device
        self.model = None
        self.device = None

    def load(self):
        if self.model is not None:
            return self.model

        import torch
        from sentence_transformers import SentenceTransformer

        device = self.requested_device
        if device == "auto":
            device = "cuda" if torch.cuda.is_available() else "cpu"
        dtype = torch.bfloat16 if device == "cuda" else torch.float32
        log(f"[sticker-embedding] loading Qwen3-VL-Embedding from {self.model_dir} on {device} ({dtype})")
        self.model = SentenceTransformer(
            self.model_dir,
            device=device,
            model_kwargs={"torch_dtype": dtype, "low_cpu_mem_usage": True},
        )
        self.device = str(getattr(self.model, "device", device))
        log(f"[sticker-embedding] model ready on {self.device}")
        return self.model

    def embed_texts(self, texts: list[str], prompt: str = QUERY_PROMPT) -> list[list[float]]:
        if not texts:
            return []
        model = self.load()
        cleaned = [str(text) for text in texts]
        embeddings = model.encode(
            cleaned,
            prompt=prompt,
            batch_size=min(16, len(cleaned)),
            convert_to_numpy=True,
            normalize_embeddings=True,
            show_progress_bar=False,
        )
        return [normalize_vector(row) for row in embeddings.tolist()]

    def embed_images(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not items:
            return []
        model = self.load()
        result: list[dict[str, Any]] = []
        for item in items:
            item_id = item.get("id")
            path = os.fspath(item["path"])
            positions, frames = read_frames(path, int(item.get("max_frames", 3)))
            embeddings = model.encode(
                frames,
                batch_size=min(4, len(frames)),
                convert_to_numpy=True,
                normalize_embeddings=True,
                show_progress_bar=False,
            )
            result.append({
                "id": item_id,
                "frames": positions,
                "vectors": [normalize_vector(row) for row in embeddings.tolist()],
            })
        return result


def main() -> int:
    parser = argparse.ArgumentParser(description="QQ sticker multimodal embedding worker")
    parser.add_argument("--model", required=True, help="Local Qwen3-VL-Embedding model directory")
    parser.add_argument("--cache-dir", default="", help="Directory for Hugging Face/Torch/temp caches")
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    args = parser.parse_args()

    prepare_directories(args.model, args.cache_dir)
    service = EmbeddingService(args.model, args.device)

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("request must be a JSON object")
            request_id = request.get("id")
            op = request.get("op")
            if op == "embed_texts":
                prompt = request.get("prompt", QUERY_PROMPT)
                if not isinstance(prompt, str):
                    raise ValueError("embed_texts prompt must be a string")
                vectors = service.embed_texts(list(request.get("texts", [])), prompt=prompt)
                emit({"id": request_id, "ok": True, "vectors": vectors})
            elif op == "embed_images":
                items = [item for item in request.get("items", []) if isinstance(item, dict)]
                for item in items:
                    item.setdefault("max_frames", 3)
                vectors = service.embed_images(items)
                emit({"id": request_id, "ok": True, "items": vectors})
            elif op == "warmup":
                model = service.load()
                # Run one tiny query through the text tower so its CUDA
                # kernels and input path are warm too; otherwise the first
                # real search still pays that one-time cost.
                service.embed_texts(["warmup"])
                dimension = None
                get_dimension = getattr(model, "get_sentence_embedding_dimension", None)
                if callable(get_dimension):
                    try:
                        dimension = int(get_dimension())
                    except Exception:
                        dimension = None
                emit({
                    "id": request_id,
                    "ok": True,
                    "device": service.device,
                    "dimension": dimension,
                    "modelDir": service.model_dir,
                })
            elif op == "shutdown":
                emit({"id": request_id, "ok": True})
                return 0
            else:
                raise ValueError(f"unknown operation: {op!r}")
        except Exception as error:
            traceback.print_exc(file=sys.stderr)
            emit({
                "id": request_id,
                "ok": False,
                "error": f"{type(error).__name__}: {error}",
            })

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
