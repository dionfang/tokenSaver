# TokenSaver
客户端下载 
[TokenSaver-Setup-1.2.6.exe](https://gitcode.com/dionfang/TokenSaver/releases/download/v1.2.6/TokenSaver-Setup-1.2.6.exe)

![6fef6c29bd276909955f0554c53376b.png](https://raw.gitcode.com/user-images/assets/11189521/a7a5a091-4e8e-41dc-aa34-1b01e1c23e52/6fef6c29bd276909955f0554c53376b.png '6fef6c29bd276909955f0554c53376b.png')
## 中文项目简介

### 项目简介

TokenSaver 是跑在本机的 Agent 提效工具,有三大核心功能模块。当前开源部分为核心功能模块，支持命令行方式运行，与客户端模式完全解耦，保留所有客户端功能。

#### 各 Agent 工具的模块支持一览

| Agent 工具 | 模块一:省耗记账(Token Ledger) | 模块二:动态模型路由(AutoTier) | 模块三:跨会话记忆(Memorix) |
|---|:---:|:---:|:---:|
| ZCode | ✓ | ✓ | ✓ |
| Qoder | ✓ | ✓ | ✓ |
| Cursor | ✓ | ✗ | ✓ |
| TRAE | ✓ | ✗ | ✓ |
| Claude Code | ✓ | ✗ | ✓ |
| Codex | ✓ | ✗ | ✓ |
| Pi | ✓ | ✓ | ✓ |
| OpenCode | ✓ | ✓ | ✓ |

- **✓ 支持**:该工具由安装程序自动接线(`init` 写入用户级钩子与 MCP 注册),装完即用。
- **✗ 不支持**:该能力在此工具上不成立,面板对应状态灯恒为灰色,不做任何自动配置注入。
  - **动态模型路由**的准入条件是「auto 档虚拟模型能写入该工具内的自定义模型清单,并经本地代理透传做难度定档与换模型」。Cursor、TRAE、Claude Code、Codex 不满足。Pi 读 `models.json`，OpenCode 读 `opencode.json` 的 providers。内置模型一律不参与路由。

### 环境

- Node.js ≥ 18,以及 git。
- local(推荐):模型约 1.5GB 缓存在 `code-index/hf-cache`,缺失时首次使用自动下载。纯 CPU 运行无显卡要求,三模型常驻内存约 2-3GB,慢机也不占满核。
  注意事项:需安装 **VC++ 2015-2022 Redistributable(x64)**(≥14.44),运行库过旧会导致 onnxruntime-node 原生初始化静默崩溃。
  local 模式三模型(Transformers.js 按标识自动下载,无需手动拉取):

```text
Xenova/jina-embeddings-v2-base-zh      (嵌入)
Xenova/bge-reranker-base               (精排)
strands-decider-2B-hobson-v19:q4f16    (决策)
```

- ollama:本机先安装并自行启动 Ollama,再手工 pull。Ollama 模型不随目录复制。
  显存需求:总显存 ≥6GB 走 GPU(三模型常驻约 4.5GB);不足或无独立显卡自动改用 CPU——功能不变,嵌入明显变慢。
  版本推荐:**Ollama 0.40.15**(其他版本嵌入吞吐可能明显退化,升级前先复测)。


```bash
ollama pull qwen3-embedding:0.6b
ollama pull sam860/qwen3-reranker:0.6b-F16
ollama pull tev1:0.8b
```

模型名若在 `code-index/config.mjs` 里改过,pull 改为改后的名字。

**TRAE 运行环境要求**:TRAE 的 hooks 默认禁用,需在 设置 → Hooks 里手动开启后才生效。

**ZCode 数据存储路径迁移**:改过 ZCode 数据存储路径的,在 `data/code-index.config.json` 配根级字段 `v2Dir` 指向新路径即可。

适合在本地代码库上用 Agent 开发。默认推荐**桌面客户端(托盘守护程序)**安装,无需命令行;纯命令行只是不装守护程序时的备选。一个 TokenSaver 可以用 `--roots` 索引多个目录。代码、分块和向量写在本机 `data/`,不进入 git。

配置分两层:模型部署参数改 `code-index/config.mjs`;项目配置在 `data/code-index.config.json`(init 自动生成,含 `modelRouting` 路由段)。字段说明见下文「配置」与 [`部署使用说明.txt`](code-index/部署使用说明.txt)。
![微信图片_20261105220119.png](https://raw.gitcode.com/user-images/assets/11189521/7fabff6c-6f9b-44a9-943b-fbc69d24b447/微信图片_20261105220119.png '微信图片_20261105220119.png')
### 工作方式

#### 省耗记账(要点)

- 为代码库建语义检索索引,Agent 定位代码只读需要的区间;过长的整文件读取会被守卫改写为语义最相关区间,选不出才拒绝。
- 混合检索:词法 + 向量;需要更准再加 `--rerank`;嵌入拉起失败自动降为纯词法。嵌入默认 local,可选 `--model-in ollama`。
- 读取守卫:同一目标 5 分钟内重试一次放行。只对文本类型文件拦截与记账,图片/二进制直接放行。
- 索引保鲜:git 仓库按提交判断过期;非 git 目录默认 24 小时重建。
- 入账:节约量精确计数,状态句实时展示今日/累计。
- 模型清理:切换模型后开会话自动卸掉本工具拉起的驻留模型(自己 pull 的不碰);宿主关闭后统一卸载。手动清:`node cleanup.mjs --all`。

#### 动态模型路由(要点)

- 会话选 `auto` 虚拟模型即启用;本地代理按 prompt 难度每轮定档 R1-R4,贵模型只在必要时用;续接轮沿用当前档不反复换档。
- ZCode、Qoder、Pi、OpenCode 支持,且只对以自定义模型接入的供应商生效;内置模型不参与路由。Cursor、TRAE、Claude Code、Codex 不支持。
- 费率以 R3=1x 为基准(R1≈0.05x / R2≈0.5x / R4≈3.6x),长期实测综合费率 ≈0.15x。
- 上游限流/配额尽自动换下一家模型;各端共用共享模型清单,auto 按参数配置选中的协议筛池,段内池协议保持一致。
- 生效条件与配置字段见「配置」的 modelRouting 段。

#### 跨工具会话记忆(要点)

- 内置 Memorix 记忆层让 Agent 跨会话、跨工具记住项目知识:八个已接入工具(ZCode、Qoder、Cursor、TRAE、Claude Code、Codex、Pi、OpenCode)均 MCP 接入,编辑器内即用记忆工具。
- 会话开始默认注入整份记忆简报(所有项目),续接/压缩恢复时再注前情;工具调用/会话结束自动沉淀新记忆。
- 嵌入复用本仓模型,零新增下载;切换运行模式自动同步,无需手动重启。
- 记忆数据存本机 SQLite 归用户所有,卸载不删。

### 使用

`init` 会安装依赖、写配置、接线 hook,并在后台建索引、预热。用 `node status.mjs` 确认就绪。参数名写错或取值非法时报错退出且不改配置。

#### 客户端安装(托盘守护程序,推荐)

安装包随 Release 发布:在线包 ≈257MB(1.2.6 实物口径 269455506 字节;三 CPU 权重装后向导自动在线下载,带镜像回退)与完整离线包 ≈1.48GB(权重随包,离线环境用)。双击安装;未完成首次配置时双击只开安装向导,完成后直接进托盘。

首次配置走安装向导六步:运行模式(cpu/gpu)→ 环境自检(缺项自动安装)→ memorix 记忆蒸馏(可跳过;只支持独立 API,协议/模型名/base_url/api_key 四项齐全才能点「下一步」)→ 数据上传(可选)→ 接线(自动完成 `init`)→ 完成(同会话转入托盘)。

之后由托盘守护程序负责日常运行:四组状态灯 + 面板反映索引与三个本地模型状态;「更新」按钮下载最新公共决策包并上传本地决策包(本地不存在时静默跳过);工具接入状态的「修复」按宿主独立执行,只修该端钩子与 Memorix MCP,并主动同步上游快照让 auto 灯及时点亮;应用升级走托盘菜单「检查应用更新」(差量下载 + sha512 完整性门)。全程无需命令行。

两类数据落点:①向量索引数据(分块/向量/配置/记账账本)在 `%LOCALAPPDATA%\TokenSaver\data`;②模型文件在 `%USERPROFILE%\.tokensaver\hf-cache`(cpu 模式的三权重,由安装器/向导下载),gpu 模式的模型由 Ollama 自管(默认 `%USERPROFILE%\.ollama\models`)。

#### 纯命令行工具(不安装托管守护程序)

数据写在本仓库 `data/`,不写进被索引的项目。

两类数据落点:①向量索引数据(分块/向量/配置/记账账本)在仓库根的 `data/`;②模型文件——`--model-in local`(默认)在 `code-index/hf-cache`(三模型约 1.5GB,不入库,缺失时首次使用自动下载),`--model-in ollama` 由 Ollama 自管(默认 `%USERPROFILE%\.ollama\models`,不随目录复制)。

```bash
git clone https://gitcode.com/dionfang/TokenSaver.git
cd TokenSaver/code-index
node init.mjs --roots "<项目目录1>,<项目目录2>"
node status.mjs
node search.mjs 关键词 --k 5
```

以后在 `data/code-index.config.json` 的 `roots` 里改路径,再跑一次不带参数的 `node init.mjs`,即可把新目录编进索引,并给那些 git 仓挂钩子。

### 初始化参数

```bash
node init.mjs [--roots "<路径1>[,<路径2>...]"] [--set-roots "<路径1>[,<路径2>...]"] [--model-in ollama|local] [--auto-protocol anthropic|openai|openai-responses] [--hooks all|detected|cursor|zcode|qoder|trae|claude-code|codex|pi|opencode] [--routing-on] [--memorix-llm-provider openai|anthropic|response --memorix-llm-model <模型名> --memorix-llm-base-url <端点> --memorix-llm-api-key <key>] [--primary-model [protocol:]r2=模型|品牌] [--brand-priority glm,minimax,...] [--custom-models-list | --custom-model-add <json> | --custom-model-update <json> | --custom-model-del <providerId>] [--ollama-tune] [--interactive]
```

`--roots`:逗号分隔的扫描目录,写入 `data/code-index.config.json`。正斜杠、反斜杠都可以。

- 不传且还没有配置:用工具仓 git 根。
- 不传且已有配置:按文件里的 `roots` 自愈(仍存在的保留),不把工具仓自己塞进名单。
- 传入:与已有 `roots` 合并。不存在的路径跳过。要删目录,用 `--set-roots` 整表替换(传空=清空),或改 JSON 后重跑不带参数的 `init`。

`--set-roots`:逗号分隔目录**整表替换**(与 `--roots` 的合并语义相反;可重复传,传空=清空)。

`--hooks`:`all` | `detected` | `cursor` | `zcode` | `qoder` | `trae` | `claude-code` | `codex` | `pi` | `opencode`。只写选中工具的会话 hook,不改其他工具已有文件。不传时按「项目简介」的兼容范围接线:动态模型路由只装 ZCode、Qoder、Pi、OpenCode。

`--model-in`:`ollama` 或 `local`,写入 `modelIn`,不改模型名。新建配置时不传则为 `local`,已有配置不传则保持原路径。

`--auto-protocol`:`anthropic` | `openai` | `openai-responses`,auto 动态路由协议,默认 `anthropic`。

`--routing-on`:显式开启路由记账闭环(写入 `modelRouting.enabled=true`)。已有配置人工改的 false 原样保留。

`--memorix-llm-*`:配置 memorix 记忆蒸馏的独立 LLM(provider/model/base-url/api-key 四参成组,只支持独立 API;provider 取 `openai`(Chat Completions)/`anthropic`/`response`(Responses);四参每次均须提供,换模型名或密钥重跑即可更新)。

`--primary-model`:`[protocol:]r1=...|[protocol:]r2=...|...` 按模型协议分表设置四档主力模型(可重复,按协议+档合并;`protocol` 取 `anthropic|openai|openai-responses`,裸档位=三协议同写;传 `[protocol:]r2=` 空值清该档)。

`--brand-priority`:`glm,minimax,deepseek,...` 整表重排品牌优先序(须恰好含全部默认 9 品牌且无重复;只改次序不增删;也可以直接用托盘「参数配置 → auto模型配置」页的「默认模型优先级」tab 调整)。

`--custom-models-*`:TokenSaver 自维护模型清单(`data/routing/tokensaver-providers.json`,2026-12-17)。`--custom-models-list` 只读输出清单 JSON(apiKey 掩码);`--custom-model-add <json>` 新增条目(json 含 `baseUrl/apiKey/models/protocol`,可选 `providerName`;`providerId` 缺省自动生成 10 位随机码;protocol 必填=anthropic|openai|openai-responses(同一 API 不同协议 baseUrl 不同,不做宽松不筛);`models` 支持英文逗号/换行分隔一次导入多个,**中文逗号「，」拒收**;写完自动刷新共享快照);`--custom-model-update <json>` 修改(必含 `providerId`;apiKey 留空=沿用原值;未提供字段沿用原值);`--custom-model-del <providerId>` 删除。日常增删改也可用托盘「参数配置 → auto模型配置 → auto模型配置」tab 左栏(同一 CLI 通道;2026-12-18 原独立「自定义模型」菜单已并入)。

`--ollama-tune`:只写用户级 `OLLAMA_MAX_LOADED_MODELS=5` 后退出,不做其余部署。

`--interactive`:命令行问答式配置。等号写法(如 `--model-in=local`)也认。

### 配置

模型部署只改 `code-index/config.mjs`。`data` 里 JSON 的同名项无效。

| 项 | 默认 |
|---|---|
| `models.embedding` | `qwen3-embedding:0.6b` |
| `models.reranker` | `sam860/qwen3-reranker:0.6b-F16` |
| `models.localEmbedding` | `Xenova/jina-embeddings-v2-base-zh` |
| `models.localReranker` | `Xenova/bge-reranker-base` |
| `ollamaBase` | `http://localhost:11434` |
| `gpu` | `auto`(还可设 `cpu`、`gpu`;num_gpu 只对嵌入/精排生效) |
| `OLLAMA_KEEP_ALIVE` | `24h`(模型常驻,显存恒占≈4.5GB) |
| `OLLAMA_NUM_CTX` | `8192`(2026-12-05 由 4096 上调,嵌入/精排/决策三路统一) |

项目配置在与 `code-index/` 平级的 `data/code-index.config.json`。未写的键用 `config.mjs` 的默认值。

| 键 | 说明 |
|---|---|
| `roots` | 扫描目录。优先级:`--roots` > 环境变量 `CODE_INDEX_ROOTS` > 本文件 |
| `modelIn` | `ollama` 或 `local`。优先级:`--model-in` > 本文件 > `local` |
| `skipDirs` | 跳过的目录名,整表替换。默认跳过依赖、构建产物和编辑器目录 |
| `exts` | 收录的扩展名,不带点 |
| `jsonWhitelist` | 允许收录的 json 文件名 |
| `maxFileBytes` | 单文件上限,默认 `819200` |
| `readMaxLines` | 全量 Read 行数上限,默认 `300`。设得很大等于关掉拦截 |
| `contextCapTokens` | 超上下文大文件单次拦截节约上限,默认 `1000000` |
| `chunk` | 分块参数(targetLines/maxLines/overlapLines/minTail) |
| `staleNonGitMs` | 非 git 目录重建间隔,默认 24 小时 |
| `knownAnnotations` | `"项目名/相对路径"` → 一句职责 |

#### modelRouting(动态模型路由配置)

`modelRouting` 段由 init 自动生成骨架(`enabled` 默认 `true`),**已有显式值原样保留,缺失的可选键只补默认骨架**;只认 `data/code-index.config.json`。常用配置项:

| 键 | 说明 |
|---|---|
| `enabled` | prompt-guard 门控(默认 `true`)。关闭=停 L1 分类、定档行注入与路由日志;auto 流量无论开关都照常路由 |
| `primaryModels` | 按模型协议的四档主力模型 `{anthropic:{r1..r4:'模型[@供应商]' 或 品牌名'}, openai:{...}, openai-responses:{...}}`(默认 `{}` 不设):每档可配一个**先调**的主力,主力不可用再走默认优先级链;写模型可跨档,写品牌名则把本档该品牌模型整组提到链头。各协议只看自己的子表;旧全局形态 `{r1..r4}` 仍可读(只读兼容,回落仅限原 zcode/qoder 双宿主);旧按工具分表(宿主键)同样只读兼容。也可用托盘「参数配置 → auto模型配置」页(2026-12-18 改名,原「主力模型配置」) |
| `brandPriority` | 同档品牌的调用优先序(默认 glm,deepseek,qwen,minimax,kimi,grok,claude,gpt,gemini) |
| `providerPriority` | 同名模型挂多供应商时的取序,配额尽自动滑下一供应商 |
| `retryOnRateLimit` / `maxRetries` | 上游失败同轮换模型重试(默认 true / 2) |
| `switchGuard` | 上下文过厚时不升档(默认开,阈值 20 万 tokens) |
| 其余键 | (品牌三档表/轻量后缀/门控等)有默认值,一般不用改;要改见 [`部署使用说明.txt`](code-index/部署使用说明.txt)。**本地量化模型归 R1**:模型名含参数量标记(`35b/14b/8b/a3b/0.6b`…)或量化格式标记(`q4_k_m/q8_0/awq/gptq/int4/4bit/fp8/gguf`…)自动归 R1 轻量档,不看品牌三档(2026-12-19) |

生效范围:ZCode、Qoder、Pi、OpenCode;auto 只调度以**自定义模型**接入的供应商,接入协议不限(Anthropic Messages / OpenAI Chat Completions / OpenAI Responses 均可)。各端共用同一份共享模型清单(快照按宿主前缀归一),auto 请求按「参数配置选中的协议」筛可路由池;auto 激活段内池协议保持一致,入站端点与池协议不符时按信封桥转发(选型绝不跨出池协议)。

### 仓库模块

运行时脚本只在 `code-index/` 维护,不提供 npm 安装。

| 目录 | 用途 |
|---|---|
| [`code-index/`](code-index/) | 运行时。直接部署、在本仓运行,或复制到目标项目的就是这一份 |

### 许可

MIT。

## 英文项目简介

### Overview

TokenSaver is a local agent productivity tool with three core feature modules.

#### Module support per agent tool

| Agent tool | Module 1: Token Ledger (省耗记账) | Module 2: Dynamic Model Routing (AutoTier) | Module 3: Cross-session Memory (Memorix) |
|---|:---:|:---:|:---:|
| ZCode | ✓ | ✓ | ✓ |
| Qoder | ✓ | ✓ | ✓ |
| Cursor | ✓ | ✗ | ✓ |
| TRAE | ✓ | ✗ | ✓ |
| Claude Code | ✓ | ✗ | ✓ |
| Codex | ✓ | ✗ | ✓ |
| Pi | ✓ | ✓ | ✓ |
| OpenCode | ✓ | ✓ | ✓ |

- **✓ supported**: the installer wires this tool automatically (init writes the user-level hooks and MCP registration) — it works right after install.
- **✗ not supported**: the capability does not hold on that tool, its status lamp stays grey, and nothing is auto-injected.
  - **Dynamic model routing** requires that the `auto` virtual model can be written into that tool's own custom-model list and then passed through the local proxy for difficulty grading and model switching. Cursor, TRAE, Claude Code, and Codex do not qualify. Pi reads `models.json`; OpenCode reads the `providers` block in `opencode.json`. Built-in models never take part in routing.

### Requirements

- Node.js ≥ 18, and git.
- local (recommended): models (~1.5GB) cached in `code-index/hf-cache`, auto-downloaded on first use. CPU-only, no GPU required; the three resident models take about 2-3GB of RAM.
  Note: install the **VC++ 2015-2022 Redistributable (x64)** (≥14.44); an outdated runtime causes onnxruntime-node native initialization to crash silently.
  The three local-mode models (auto-downloaded by Transformers.js by identifier, no manual pull needed):

```text
Xenova/jina-embeddings-v2-base-zh      (embedding)
Xenova/bge-reranker-base               (reranker)
strands-decider-2B-hobson-v19:q4f16    (decision)
```

- ollama: install and start Ollama yourself, then pull the models by hand. Ollama weights are not copied with the directory.
  VRAM: total VRAM ≥ 6GB runs on GPU (~4.5GB resident); below that or without a discrete GPU it falls back to CPU — everything still works, embedding is noticeably slower.
  Version pin: **Ollama 0.40.15** (other versions may regress embedding throughput markedly; re-benchmark before upgrading).


```bash
ollama pull qwen3-embedding:0.6b
ollama pull sam860/qwen3-reranker:0.6b-F16
ollama pull tev1:0.8b
```

If the model names were changed in `code-index/config.mjs`, pull those names instead.

**TRAE runtime requirement**: TRAE ships with hooks disabled by default — enable them manually under Settings → Hooks before anything takes effect.

**ZCode data-storage relocation**: if you changed ZCode's data-storage path, set the root-level `v2Dir` field in `data/code-index.config.json` to the new path.

Built for agent-based development on local repositories. The **desktop client (tray guardian)** is the recommended install — no command line needed; the pure CLI is the fallback for when you prefer not to install the guardian. One TokenSaver can index several directories with `--roots`. Chunks and vectors stay in a local `data/` directory and are not committed to git.

Configuration has two layers: model deployment parameters in `code-index/config.mjs`; project settings in `data/code-index.config.json` (scaffolded by init, including the `modelRouting` section). See "Configuration" below and `部署使用说明.txt` for the full field reference.

### How it works

#### Token Ledger (key points)

- Builds a semantic search index over the codebase so the agent reads only the spans it needs; over-long full-file reads are rewritten to the closest semantic range, denied only when nothing fits.
- Hybrid search: lexical + vector; add `--rerank` for tighter ranking; falls back to lexical-only if the embedding model fails to start. Embedding defaults to local, optionally `--model-in ollama`.
- Read guard: one retry of the same target within five minutes is allowed. Only text-type files are intercepted and accounted; images/binaries pass through.
- Index freshness: git repositories go stale by commits; non-git directories rebuild every 24 hours by default.
- Accounting: savings are counted precisely; the status line shows today/cumulative live.
- Model cleanup: starting a session after a model switch unloads the leftovers this tool pulled up (models you pulled yourself are never touched); after the host closes, everything is unloaded. Manual cleanup: `node cleanup.mjs --all`.

#### Dynamic model routing (key points)

- Selecting the `auto` virtual model enables it; the local proxy tiers each turn R1-R4 by prompt difficulty so expensive models run only when needed; continuation turns keep the current tier instead of switching back and forth.
- ZCode, Qoder, Pi, and OpenCode only, and only for providers wired in as custom models; built-in models never take part in routing. Cursor, TRAE, Claude Code, and Codex are not supported.
- Rates use R3 = 1x as base (R1≈0.05x / R2≈0.5x / R4≈3.6x), with the long-run blended rate measured at ≈0.15x.
- Upstream rate limits / exhausted quotas slide to the next model automatically; all hosts share one model list, auto filters it by the protocol selected in settings, and the pool protocol stays consistent within a segment.
- Scope and config keys: see the `modelRouting` subsection under "Configuration" below.

#### Cross-tool session memory (key points)

- The built-in Memorix memory layer lets the agent remember project knowledge across sessions and across tools: MCP wiring on all eight connected tools (ZCode, Qoder, Cursor, TRAE, Claude Code, Codex, Pi, and OpenCode) puts memory tools inside the editor.
- Session start defaults to injecting the complete memory brief for every project; continuation / post-compaction prompts inject prior-work context on demand; tool calls / session end auto-capture new memories.
- Embedding reuses this repo's models, zero extra downloads, syncing automatically on mode switches — no manual restart needed.
- Memory data lives in local SQLite owned by the user and survives uninstall.

### Usage

`init` installs dependencies, writes config, attaches hooks, and builds and warms the index in the background. Confirm it is ready with `node status.mjs`. A bad flag name or an illegal value exits with an error and does not change config.

#### Client install (tray guardian, recommended)

The installer ships with the Release: the online package ≈257MiB (v1.2.6 actual size, 269455506 bytes; three CPU weights are downloaded by the wizard right after install, with mirror fallback) and the full offline package ≈1.48GB (weights bundled, for offline machines). Double-click to install; before first-time setup is finished, double-clicking opens the installer wizard only, and afterwards it opens straight into the tray.

First-time setup runs the six-step wizard: run mode (cpu/gpu) → environment self-check (missing items auto-install) → memorix memory distillation (skippable; independent APIs only — provider / model / base_url / api_key must all be filled before "next" unlocks) → data upload (optional) → wiring (runs `init` automatically) → finish (hands over to the tray in the same session).

Afterwards the tray guardian handles day-to-day operation: four status lamps + panel reflect the index and the three local models; the "update" button downloads the latest public decision pack and uploads the local one (silently skipped when the local pack is absent); "repair" in tool-access status runs per host, fixing only that host's hooks and Memorix MCP registration and actively refreshing the upstream snapshot so the auto lamp can turn green promptly; app upgrades go through the tray menu "check for app updates" (differential download + sha512 integrity gate). No command line needed.

Two kinds of data live in fixed locations: (1) vector-index data (chunks / vectors / config / ledgers) in `%LOCALAPPDATA%\TokenSaver\data`; (2) model files in `%USERPROFILE%\.tokensaver\hf-cache` (the three CPU-mode weights, downloaded by the installer/wizard), while gpu-mode models are managed by Ollama itself (default `%USERPROFILE%\.ollama\models`).

#### Pure CLI (no guardian install)

Data is written to this repo's `data/`, not into the projects being indexed.

Two kinds of data live in fixed locations: (1) vector-index data (chunks / vectors / config / ledgers) in the repo-root `data/`; (2) model files — with `--model-in local` (default) in `code-index/hf-cache` (three models, ~1.5GB, not in git, downloaded on first use), with `--model-in ollama` managed by Ollama itself (default `%USERPROFILE%\.ollama\models`, not copied with the directory).

```bash
git clone https://gitcode.com/dionfang/TokenSaver.git
cd TokenSaver/code-index
node init.mjs --roots "<project-dir-1>,<project-dir-2>"
node status.mjs
node search.mjs keywords --k 5
```

Later, edit `roots` in `data/code-index.config.json` and run `node init.mjs` with no arguments. New directories are indexed, and hooks are attached to those git repositories.

### init options

```bash
node init.mjs [--roots "<path1>[,<path2>...]"] [--set-roots "<path1>[,<path2>...]"] [--model-in ollama|local] [--auto-protocol anthropic|openai|openai-responses] [--hooks all|detected|cursor|zcode|qoder|trae|claude-code|codex|pi|opencode] [--routing-on] [--memorix-llm-provider openai|anthropic|response --memorix-llm-model <model> --memorix-llm-base-url <endpoint> --memorix-llm-api-key <key>] [--primary-model [protocol:]r2=model|brand] [--brand-priority glm,minimax,...] [--custom-models-list | --custom-model-add <json> | --custom-model-update <json> | --custom-model-del <providerId>] [--ollama-tune] [--interactive]
```

`--roots`: comma-separated directories to scan, written to `data/code-index.config.json`. Forward slashes and backslashes both work.

- Omitted, and no config yet: use the git root of the tool repo.
- Omitted, and config already exists: heal `roots` from the file (keep paths that still exist). The tool repo itself is never added.
- Passed: merge into the existing `roots`. Skip paths that do not exist. To remove a directory, replace the whole list with `--set-roots` (empty value clears it), or edit the JSON and run `init` with no arguments.

`--set-roots`: comma-separated directories that **replace the whole list** (opposite of `--roots`, which merges; repeatable; an empty value clears it).

`--hooks`: `all` | `detected` | `cursor` | `zcode` | `qoder` | `trae` | `claude-code` | `codex` | `pi` | `opencode`. Only the selected tool's session hooks are written; other tools' files are left as they are. When omitted, detection follows the compatibility scope under "Overview": dynamic model routing installs on ZCode, Qoder, Pi, and OpenCode only.

`--model-in`: `ollama` or `local`. It writes `modelIn` and does not change model names. Omitted on a new config, the path is `local`; omitted when a config already exists, the current path is kept.

`--auto-protocol`: `anthropic` | `openai` | `openai-responses`, the protocol used by `auto` dynamic model routing; default `anthropic`.

`--routing-on`: explicitly enable the routing-accounting loop (writes `modelRouting.enabled=true`). A manual `false` in an existing config is preserved.

`--memorix-llm-*`: configure the LLM for Memorix memory distillation (provider/model/base-url/api-key as a group of four, standalone API only; provider is `openai` (Chat Completions), `anthropic`, or `response` (Responses); all four values are required on every run; re-run to update the model name or key).

`--primary-model`: `[protocol:]r1=...|[protocol:]r2=...|...` sets primary models per protocol per tier (repeatable, merged per protocol and tier; `protocol` is `anthropic|openai|openai-responses`; a bare tier writes the same value to all three protocols; an empty value like `[protocol:]r2=` clears that tier for that protocol).

`--brand-priority`: e.g. `glm,minimax,deepseek,...` reorders the whole brand call order list (must contain exactly all 9 default brands with no duplicates; order only — brands cannot be added or removed). The same can be done from the tray's Settings -> auto model config page, under the "Default model priority" tab.

`--custom-models-*`: TokenSaver's self-maintained model list (`data/routing/tokensaver-providers.json`, 2026-12-17). `--custom-models-list` prints the list as JSON (apiKey masked); `--custom-model-add <json>` adds an entry (json holds `baseUrl/apiKey/models/protocol`, optional `providerName`; an omitted `providerId` is auto-generated as a 10-character random code; protocol is required and must be anthropic|openai|openai-responses — the same API uses different baseUrls per protocol, so there is no permissive "unset" mode; `models` accepts English commas/newlines to import several models at once, while a Chinese comma 「，」 is rejected with an error; the shared snapshot is refreshed automatically after the write); `--custom-model-update <json>` edits one (`providerId` required; an empty apiKey keeps the stored one; omitted fields keep their previous values); `--custom-model-del <providerId>` removes one. Day-to-day add/edit/remove is also available from the left column of the tray's Settings -> auto model config -> auto model config tab (same CLI channel; the former standalone "custom models" menu entry was merged in on 2026-12-18).

`--ollama-tune`: only writes user-level `OLLAMA_MAX_LOADED_MODELS=5`, then exits without any other deployment steps.

`--interactive`: command-line Q&A style setup. The equals form (e.g. `--model-in=local`) also works.

### Configuration

Change model deployment only in `code-index/config.mjs`. The same keys in the data JSON have no effect.

| Key | Default |
|---|---|
| `models.embedding` | `qwen3-embedding:0.6b` |
| `models.reranker` | `sam860/qwen3-reranker:0.6b-F16` |
| `models.localEmbedding` | `Xenova/jina-embeddings-v2-base-zh` |
| `models.localReranker` | `Xenova/bge-reranker-base` |
| `ollamaBase` | `http://localhost:11434` |
| `gpu` | `auto` (also `cpu` or `gpu`; num_gpu only applies to embedding/reranker) |
| `OLLAMA_KEEP_ALIVE` | `24h` (models stay resident; steady VRAM footprint ≈4.5GB) |
| `OLLAMA_NUM_CTX` | `8192` (raised from 4096 on 2026-12-05; embedding/reranker/decision unified) |

Project settings live in `data/code-index.config.json`, beside `code-index/`. Keys you omit use the defaults in `config.mjs`.

| Key | Meaning |
|---|---|
| `roots` | Directories to scan. Precedence: `--roots` > `CODE_INDEX_ROOTS` > this file |
| `modelIn` | `ollama` or `local`. Precedence: `--model-in` > this file > `local` |
| `skipDirs` | Directory names to skip; a value replaces the whole list |
| `exts` | Extensions to index, without the leading dot |
| `jsonWhitelist` | JSON filenames allowed into the index |
| `maxFileBytes` | Per-file size cap. Default `819200` |
| `readMaxLines` | Line cap for a full-file Read. Default `300`. A very large value turns the guard off |
| `contextCapTokens` | Per-event savings cap for over-context files. Default `1000000` |
| `chunk` | Chunking parameters (targetLines/maxLines/overlapLines/minTail) |
| `staleNonGitMs` | Non-git directory rebuild interval, default 24 hours |
| `knownAnnotations` | `"project/relative-path"` → one sentence on what the file does |

#### modelRouting (dynamic model routing config)

The `modelRouting` section is scaffolded by init (`enabled` defaults to `true`); **existing explicit values are preserved, and only missing optional keys receive default scaffolding**. It is read only from `data/code-index.config.json`. Common keys:

| Key | Meaning |
|---|---|
| `enabled` | prompt-guard gate (default `true`); off stops L1 classification, the tier line, and the routing log — auto routing itself is unaffected |
| `primaryModels` | Per-protocol primary models `{anthropic:{r1..r4:'model[@provider]' or a brand name}, openai:{...}, openai-responses:{...}}` (default `{}` = none): one primary per tier that is **tried first**, falling back to the default priority chain when unavailable; a model may cross tiers, while a brand name moves that brand's models of this tier to the head as a group. Each protocol only reads its own sub-table; the legacy global shape `{r1..r4}` is still readable (read-only compatibility; fallback applies only to the original zcode/qoder hosts), as is the older per-tool (host-key) shape. Also configurable from the tray's Settings -> auto model config page (renamed from "primary models" on 2026-12-18) |
| `brandPriority` | Within-tier brand call order (default glm,deepseek,qwen,minimax,kimi,grok,claude,gpt,gemini) |
| `providerPriority` | Same-name ordering when one model is hosted by several providers; an exhausted quota slides to the next one |
| `retryOnRateLimit` / `maxRetries` | Same-turn model re-selection on upstream failure (default true / 2) |
| `switchGuard` | No upgrades on very thick context (on by default, threshold 200k tokens) |
| remaining keys | (tier tables / lightweight suffixes / gates) have defaults, rarely touched — see `部署使用说明.txt`. **Local quantized models map to R1**: a model name carrying a parameter-count token (`35b/14b/8b/a3b/0.6b`…) or a quantization-format token (`q4_k_m/q8_0/awq/gptq/int4/4bit/fp8/gguf`…) is classified R1 regardless of the brand table (2026-12-19) |

Scope: ZCode, Qoder, Pi, and OpenCode take part; auto dispatches only providers wired in as **custom models**. Any of the three protocols works (Anthropic Messages / OpenAI Chat Completions / OpenAI Responses); a continuous auto activation segment stays same-protocol.

### Repository layout

Runtime scripts are maintained only in `code-index/`; npm installation is not offered.

| Directory | Role |
|---|---|
| [`code-index/`](code-index/) | Runtime. This is what you deploy directly, run in this repo, or copy into a target project |

### License

MIT.
