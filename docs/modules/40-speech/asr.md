# asr

## 职责

把一段用户导入的录音变成「英文原文 + 每句在录音里的时间」。识别本身在 `asr-worker.mjs` 里跑 Whisper；宿主只负责收两块数据、排队、清理，并把结果交给面板。

## 位置

- `asr-worker.mjs` :: `recognizer`, `transcribe`, `Coded`
- `host/asr-words.js` :: `pauseTimes`, `wordsFromChunks`
- `host/asr.js` :: `startImport`, `appendChunk`, `finishImport`, `importStatus`, `cancelImport`, `audioFile`, `mediaTypeOf`, `stopWorker`
- `host/routes.js` :: `handleAudio`, `handleAudioImport`, `parseRange`
- `host/constants.js` :: `PATHS.audio`, `PATHS.audioImport`, `MAX_AUDIO_BYTES`, `MAX_AUDIO_CHUNK`, `MAX_AUDIO_MS`, `AUDIO_EXTS`, `ASR_MODEL_ID`, `ASR_MODEL_DTYPE`, `audioDir`, `importDir`
- `client.js` :: `importAudio`, `decodeRecording`, `toSamples`, `toInt16`, `alignSentences`, `audioUrl`

## 输入 → 输出

一次导入分四步，全部落在 `PATHS.audioImport` 这一个路径上：

| 请求 | 输入 | 输出 |
| --- | --- | --- |
| `POST {action:'start'}` | 文件名、MIME、字节数、时长 | `{id, sampleRate:16000}` |
| `PUT ?id&kind=original\|pcm&seq` | 一块字节（≤8 MB） | `{received, samples}` |
| `POST ?id {action:'finish'}` | —— | `{state:'transcribing'}`，识别在后台跑 |
| `GET ?id` | —— | `{state, received, samples, error, code}`；`done` 时多出 `text`、`words`、`audio` |
| `DELETE ?id` | —— | 取消并删掉半截文件 |

识别结果：`text` 是整段英文，`words` 是 `[{text, start, end}]`（毫秒，用来对齐句子），`pauses` 是说话人停顿的中点（毫秒，用来把句子起点挪到真正的换气处），`audio` 是 `{file, name, bytes, durationMs}`——`file` 就是 `audio/<id>.<ext>` 的名字，面板把它存进对话条目。

播放走 `PATHS.audio?file=…`：支持 `Range`（音频元素靠它跳转），`accept-ranges: bytes`，`HEAD` 只回头。

## 不变量

- **解码在浏览器，识别在宿主的子进程**：宿主没有 `AudioContext`，也不能依赖用户装了 ffmpeg；所以面板解出 16 kHz 单声道 Int16 再上传。宿主拿到后转成 `Float32`（Whisper 的输入），识别完删掉，**原始录音留档**。
- **识别独占一个进程**：ONNX 会话会占住事件循环，塞进 `worker.mjs` 会让「边识别边朗读」卡住。`asr.js` 同一时刻只跑一个任务，空闲 60 秒杀掉（模型值几百 MB）。
- **分块按 `seq` 收**：宿主不猜顺序，序号不对就 `bad-chunk`；字节数超过声明就 `too-large`。缺一块就整段作废，不静默拼接。
- **原始录音就是用户选的那个文件**：不做转码，字节逐个落盘，所以播放的是原声，不是重采样过的版本。
- **ONNX 版 Whisper 没有词级时间**：它没有导出 cross attentions，`return_timestamps:'word'` 会让整次识别失败（实测过）。所以只取段落时间，`wordsFromChunks` 按词长把段落摊开，`pauses` 另外交给面板；`snapStarts` 再把每句起点挪到最近的停顿（±1.2 秒内，且不越过后一句）。
- **句子时间是面板算的**：宿主只回词与停顿；`alignSentences` 用与朗读同一份断句结果对齐，对不上（文本被改过、数字写法不同）就返回 `null`——宁可没有同步，也不能错位。
- **错误要有码**：`engine-missing`（没装本地引擎）、`audio`（没声音/不是音频）、`too-long`、`too-large`、`unsupported`、`model`；面板据此说人话，而不是「导入失败」。

## 相邻模块

- 上游：`10-panel/views`（编辑器里的「导入音频」）、`10-panel/text-pipeline`（断句与标题）、`30-store/merge-rules`（`audio`/`sync` 随条目一起合并）。
- 下游：`10-panel/playback`（原声播放与句子跟随）、`20-routes/route-table`（两条路由的登记）。
- 相关：`40-speech/local-model`（同一个模型目录、同一套可选引擎）、`70-testing/install-contract`（引擎缺失时的行为）。

## 改这里时

- **换识别模型**：改 `ASR_MODEL_ID` / `ASR_MODEL_DTYPE`（英文专用 `.en` 比多语种准），并更新面板里写的下载大小；`asr-worker.mjs` 里没有第二处模型名。
- **加一种上传流**（比如字幕文件）：`appendChunk` 加一个 `kind`，`finishImport` 里决定它进不进识别。
- **改时间信息**：`wordsFromChunks` 只保留有起点的段落；`alignSentences` 期望 `{text,start,end}`，`snapStarts` 期望升序的 `pauses`。改形状必须两边一起改，`test/asr.test.mjs` 与 `test/internals.test.mjs` 各守一半。
- **改播放范围**：`handleAudio` 的 `parseRange` 是纯函数，`test/asr.test.mjs` 里有 7 条边界（后缀、越界、非法）。

## 读代码顺序

1. `host/asr.js` 的 `startImport` → `appendChunk` → `finishImport`（一条导入的一生）。
2. `transcribe`（失败也要先删 PCM 再改状态）。
3. `recognize`（worker 的请求/回复与空闲退出）。
4. `asr-worker.mjs` 的 `transcribe`（`return_timestamps:'word'`、30 秒窗口）。
5. `client.js` 的 `importAudio`（上传进度、轮询、取消）。
6. `alignSentences`（词级时间怎么落到句子上）与 `startOriginal`（`10-panel/playback`）。