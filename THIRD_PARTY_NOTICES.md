# Third-party notices

The whale-girl persona presets under `src/persona-presets/` are condensed and
reworded for this plugin's QQ supervisor (a manager/scheduler with no shell,
filesystem, browser or computer-use tools). They are adapted from the
following MIT-licensed community projects. The whale-girl / DeepSeek-chan
character is a community fan creation, not an official DeepSeek role or
statement.

## Dstrue/dsh-whale-loli-standard

- Source: https://github.com/Dstrue/dsh-whale-loli-standard
- Upstream project: https://github.com/wxzjss/dsh-whale-loli (MIT)
- Adapted presets: `whale-tsundere` ("鲸鱼娘Agent预设"), `whale-live` ("鲸鱼娘活人版Agent预设")
- Copyright (c) 2026 dsh-whale-loli contributors

```text
MIT License

Copyright (c) 2026 dsh-whale-loli contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Local memory embedding runtime and model

The QQ supervisor's optional local semantic memory recall uses the following
third-party software and model. They are not bundled into this repository's
source; the model files are kept on a local drive by the operator.

- `@huggingface/transformers` 4.3.2 (Apache-2.0): https://github.com/huggingface/transformers.js
- `onnxruntime-node` 1.30.0, `onnxruntime-common` 1.30.0 (MIT): https://github.com/microsoft/onnxruntime
- `@huggingface/tokenizers` 0.2.0 (Apache-2.0): https://github.com/huggingface/tokenizers
- `sharp` 0.35.6 and its `@img/sharp-win32-x64` binary (Apache-2.0): https://github.com/lovell/sharp
- `BAAI/bge-small-zh-v1.5` (MIT), ONNX conversion `Xenova/bge-small-zh-v1.5` (model card: https://huggingface.co/Xenova/bge-small-zh-v1.5, upstream: https://huggingface.co/BAAI/bge-small-zh-v1.5)

The BAAI model card's MIT license applies to the model weights. The operator
keeps a quantized local copy in the directory configured by
`memoryEmbeddingModelDir` (example default: `E:/models/qq-memory-embedding`);
the plugin does not download it automatically at runtime.

## Local Qwen3-VL embedding runtime and model

The optional local sticker image search and the Qwen text side used by pre-send
memory recall share a separate resident Python worker:

- `Qwen/Qwen3-VL-Embedding-2B` (Apache-2.0), model card: https://huggingface.co/Qwen/Qwen3-VL-Embedding-2B
- `sentence-transformers` (Apache-2.0): https://github.com/UKPLab/sentence-transformers
- PyTorch and torchvision (BSD-style licenses): https://github.com/pytorch/pytorch and https://github.com/pytorch/vision

The model weights and the Python environment are kept locally by the operator
(configurable example defaults: `E:/models/qq-sticker-qwen3vl` and
`E:/models/qq-sticker-vl/venv`) and are not bundled in the plugin package.
The plugin never downloads them at runtime.

## Kaalia0912/dsh-whale-musume-persona

- Source: https://github.com/Kaalia0912/dsh-whale-musume-persona
- Adapted preset: `whale-musume` ("鲸鱼娘人设")
- Copyright (c) 2026 dsh-whale-musume-persona contributors

```text
MIT License

Copyright (c) 2026 dsh-whale-musume-persona contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
