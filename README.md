# dsh-model-eval

**[English](#english) · [中文](#中文)**

Two small scripts we use to keep local-model decisions honest:

- `model-eval.mjs` — a seven-task, machine-graded benchmark for any OpenAI-compatible endpoint (structured extraction, Chinese summarisation, code fixing, arithmetic, English technical summarisation, strict formatting, needle retrieval). Every item is judged by a rule, not by vibes, and the raw output is saved.
- `model-catalog.mjs` — refreshes the list of models available on a few external quota platforms (public endpoints only, no billing).

**Personal experiment.** The task set was written for our own needs (Chinese + English, tool-use-ish prompts) and is small. Grades are only meaningful as a relative comparison between models on the same machine. We are sharing it because "which local model is good" is usually answered with numbers from someone else's GPU; this is how we keep our own numbers reproducible. Corrections are welcome.

## Usage

```bash
# seven-task benchmark
node model-eval.mjs --endpoint http://127.0.0.1:8080/v1 --label my-model --out eval.json

# refresh model catalog
node model-catalog.mjs
```

Options for `model-eval.mjs`: `--tasks`, `--max-tokens`, `--think on|off`, `--timeout`. Exit code is `0` even when the model fails tasks — look at `score` and `results`.

## Design notes

- Grading is deterministic: JSON shape/value checks, n-gram provenance for summaries, `vm` sandbox for code, tolerance for arithmetic, exact format rules.
- No network calls except the endpoint you pass; no keys are read or written.
- Results are plain JSON so they can be committed next to a report.

## Status

Early, Windows-tested (Node 22+, Python not required). Known limits: seven tasks are not enough to rank models generally; temperature is fixed at 0; long-context behaviour is only covered by one needle test.

## License

MIT — see [LICENSE](LICENSE).

---

## 中文

两个小脚本，用来让「本地模型好不好」这件事有数可依：

- `model-eval.mjs`：七道**机判**题（结构化抽取、中文摘要、代码改错、多步计算、英文技术摘要、严格格式、长文找针），任何 OpenAI 兼容端点都能跑，判分靠规则不靠感觉，原始输出落盘；
- `model-catalog.mjs`：刷新几个外部额度平台当前可用的模型清单（只读公开接口，不产生费用）。

**个人实验**。题集是照着我们的需要写的（中英双语、偏工具使用），而且**题目少**，结论只适合「同一台机器上横向比较」。分享它是因为「哪个本地模型好」经常只能看到别人 GPU 上的数字；这里是我们让自己数字可复现的方式。欢迎指正。

### 用法

```bash
node model-eval.mjs --endpoint http://127.0.0.1:8080/v1 --label my-model --out eval.json
node model-catalog.mjs
```

`model-eval.mjs` 支持 `--tasks`、`--max-tokens`、`--think on|off`、`--timeout`。模型答错时退出码仍是 `0`，看 `score` 与 `results` 字段。

### 设计说明

- 判分完全确定：JSON 结构/取值、摘要的 4-gram 溯源、代码在 `vm` 里跑用例、算术容差、格式逐条核对；
- 除了你传的端点没有别的网络请求，不读写任何密钥；
- 结果就是普通 JSON，可以跟报告一起提交。

### 状态

早期版本，只在 Windows 上测过（Node 22+）。已知局限：七题不足以给模型排名；温度固定 0；长上下文只覆盖一道找针题。
