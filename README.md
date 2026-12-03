# TokenSaver
客户端下载 
[TokenSaver-Setup-1.0.7.exe](https://gitcode.com/dionfang/TokenSaver/releases/download/v3.0.0/TokenSaver-Setup-1.0.7.exe)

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

- **✓ 支持**:该工具由安装程序自动接线(`init` 写入用户级钩子与 MCP 注册),装完即用。
- **✗ 不支持**:该能力在此工具上不成立,面板对应状态灯恒为灰色,不做任何自动配置注入。
  - **动态模型路由**的准入条件是「auto 档虚拟模型能写入该工具内的自定义模型清单,并经本地代理透传做难度定档与换模型」。Cursor 与 TRAE 不满足:TRAE 的模型清单在服务端(本地取不到,无法按难度换模型),Cursor 不提供自定义模型清单。内置模型一律不参与路由。

**TRAE 运行环境要求**:TRAE 的 hooks 默认禁用,装完功能不生效。开启:TRAE 设置 → Hooks → 启用「用户级 Hooks」;要用项目级钩子,再在对应项目设置里启用「项目级 Hooks」。开启后无需重装,下一次会话起生效。排查:`node hooksStatus.mjs` 或托盘工具接入灯;「已注册但没生效」多半是 hooks 没开。

**ZCode 数据存储路径迁移**:改过 ZCode 数据存储路径的,要在 `data/code-index.config.json` 配根级字段 `v2Dir` 填迁移后的路径(示例:`"v2Dir": "D:/hello/.zcode/v2"`),保存后重启 ZCode,再点托盘「修复」或重跑 `node init.mjs`。

**模块一:省耗记账(Token Ledger)**——为代码库建语义检索索引,Agent 定位代码只读需要的区间;过长的整文件读取会被守卫改写为语义最相关区间,选不出才拒绝;每轮节约按 token 精确入账,会话状态句实时展示今日与累计。

**模块二:动态模型路由(AutoTier)**——本地代理即自定义模型端点,客户端多出一个虚拟模型档位 `auto`;选中它的会话由代理按 prompt 难度四档定档(R1-R4,以 R3=1x 为基准),贵模型只在必要时使用;自进化闭环持续降本。**仅 ZCode 与 Qoder 支持,且只对以自定义模型接入的供应商生效——供应商清单允许混合协议(Anthropic Messages / OpenAI Chat Completions / OpenAI Responses),但连续 `auto` 激活段只同协议透传;显式模型请求保留跨协议桥接能力**。

**模块三:跨会话记忆(Memorix)**——内置记忆层让 Agent 跨会话、跨工具记住项目知识:会话开始默认 full 档直接注入整份记忆简报(所有项目生效,确保跨会话记忆到场),续接/压缩恢复时用户输入再注前情;工具调用/会话结束自动捕获沉淀(只读/检索类噪声前置过滤不落库);嵌入复用本仓模型零新增下载,切换运行模式自动同步记忆嵌入配置;记忆数据存本机 SQLite 归用户所有,卸载不删。**ZCode / Qoder / Cursor / TRAE 四端 MCP 接入**。注入是否真到达模型可用 `node tools/checkCursorMemorix.mjs` 读 Cursor 钩子日志分三层(接线/执行/产出)判定,不靠询问模型。

适合在本地代码库上用 Agent 开发。默认推荐**桌面客户端(托盘守护程序)**安装,无需命令行;纯命令行只是不装守护程序时的备选。一个 TokenSaver 可以用 `--roots` 索引多个目录。代码、分块和向量写在本机 `data/`,不进入 git。

配置分两层:模型部署参数改 `code-index/config.mjs`;项目配置在 `data/code-index.config.json`(init 自动生成,含 `modelRouting` 路由段)。字段说明见下文「配置」与 [`部署使用说明.txt`](code-index/部署使用说明.txt)。
![微信图片_20261105220119.png](https://raw.gitcode.com/user-images/assets/11189521/7fabff6c-6f9b-44a9-943b-fbc69d24b447/微信图片_20261105220119.png '微信图片_20261105220119.png')
### 工作方式

#### 省耗记账(要点)

- 混合检索:词法 + 向量;需要更准再加 `--rerank`;嵌入拉起失败自动降为纯词法。嵌入默认 local,可选 `--model-in ollama`。
- 读取守卫:过长的整文件 Read 自动改写为语义区间,选不出才拒绝并给出替代方案;同一目标 5 分钟内重试一次放行。只对文本类型文件拦截与记账,图片/二进制直接放行。
- 索引保鲜:git 仓库按提交判断过期;非 git 目录默认 24 小时重建。
- 入账:节约量精确计数,状态句实时展示今日/累计。
- 模型清理:切换模型后开会话自动卸掉本工具拉起的驻留模型(自己 pull 的不碰);宿主关闭后统一卸载。手动清:`node cleanup.mjs --all`。

#### 动态模型路由(要点)

- 会话选 `auto` 虚拟模型即启用;每轮按难度定档 R1-R4,贵模型只在必要时用;续接轮沿用当前档不反复换档。
- 费率以 R3=1x 为基准(R1≈0.05x / R2≈0.5x / R4≈3.6x),长期实测综合费率 ≈0.15x。
- 上游限流/配额尽自动换下一家模型;auto 激活段内协议保持一致。
- 生效条件与配置字段见「配置」的 modelRouting 段。

#### 跨工具会话记忆(要点)

- 内置 Memorix 记忆层:四端 MCP 接入,编辑器内即用记忆工具;会话开始默认注入整份记忆简报(所有项目;改 `~/.memorix/config.toml` 的 inject 或项目根 memorix.toml 可换档位),续接/压缩恢复时再注前情;工具调用/会话结束自动沉淀新记忆,跨会话、跨工具共享。
- 嵌入复用本仓模型,零新增下载;切换运行模式自动同步,无需手动重启。
- 数据归用户:`~/.memorix/`(SQLite);卸载工具只摘钩子/MCP/配置,数据保留可手动删。历史知识可用 `node tools/memorix-import-docs.mjs` 一次性导入(幂等可重跑)。

### 环境

- Node.js ≥ 18,以及 git。
- local(推荐):模型约 1.5GB 缓存在 `code-index/hf-cache`,缺失时首次使用自动下载;复制部署时请整目录带走。纯 CPU 运行无显卡要求,三模型常驻内存约 2-3GB,慢机也不占满核。
- ollama:本机先安装并自行启动 Ollama,再手工 pull。Ollama 模型不随目录复制。
  显存需求:总显存 ≥6GB 走 GPU(三模型常驻约 4.5GB);不足或无独立显卡自动改用 CPU——功能不变,嵌入明显变慢。
  版本推荐:**Ollama 0.40.15**(其他版本嵌入吞吐可能明显退化,升级前先复测)。


```bash
ollama pull qwen3-embedding:0.6b
ollama pull sam860/qwen3-reranker:0.6b-F16
ollama pull tev1:0.8b
```

模型名若在 `code-index/config.mjs` 里改过,pull 改为改后的名字。

### 使用

`init` 会安装依赖、写配置、接线 hook,并在后台建索引、预热。用 `node status.mjs` 确认就绪。参数名写错或取值非法时报错退出且不改配置。

#### 客户端安装(托盘守护程序,推荐)

安装包随 Release 发布:在线包 ≈225MB(三 CPU 权重装后向导自动在线下载,带镜像回退)与完整离线包 ≈1.48GB(权重随包,离线环境用)。双击安装;未完成首次配置时双击只开安装向导,完成后直接进托盘。

首次配置走安装向导六步:运行模式(cpu/gpu)→ 环境自检(缺项自动安装)→ memorix 记忆蒸馏(可跳过;只支持独立 API,协议/模型名/base_url/api_key 四项齐全才能点「下一步」)→ 数据上传(可选)→ 接线(自动完成 `init`)→ 完成(同会话转入托盘)。

之后由托盘守护程序负责日常运行:四组状态灯 + 面板反映索引与三个本地模型状态;「更新」按钮下载最新公共决策包并上传本地决策包(本地不存在时静默跳过);工具接入状态的「修复」按宿主独立执行,只修该端钩子与 Memorix MCP,并主动同步上游快照让 auto 灯及时点亮;应用升级走托盘菜单「检查应用更新」(差量下载 + sha512 完整性门)。全程无需命令行。

两类数据落点:①向量索引数据(分块/向量/配置/记账账本)在 `%LOCALAPPDATA%\TokenSaver\data`;②模型文件在 `%USERPROFILE%\.tokensaver\hf-cache`(cpu 模式的三权重,由安装器/向导下载),gpu 模式的模型由 Ollama 自管(默认 `%USERPROFILE%\.ollama\models`)。

![default.jpg](https://raw.gitcode.com/user-images/assets/11189521/99072fb5-0580-4656-a221-c58602df62ec/default.jpg 'default.jpg')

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

#### 复制到目标项目

复制 `code-index/` 这一个目录到项目任意位置,建议 `scripts/code-index`。必须带上 `hf-cache`;不要带 `node_modules` 与 `data/`。

数据写在与该目录平级的 `data/`(若 `code-index` 本身是 git 根则写在其下的 `data/`)。

> **数据落点只由目录布局决定,不接受环境变量改写**(2026-12-03 起)。`CODE_INDEX_DATA_DIR` 在任何形态下都不再生效——它原是 npm 渠道的覆盖口(npm 发布已废弃),残留的副作用是安装器/旧版写入后钩子继承它、把索引建到别处(实测 ProgramData 分裂,面板恒显「代码块清单未建立」)。测试/CI 若需临时数据目录,必须同时设 `CODE_INDEX_DATA_DIR=<目录>` **和** `CODE_INDEX_SANDBOX=1`,双键齐备才生效;生产环境无法用一句 `setx` 搬走数据。

```bash
cd 目标项目/scripts/code-index
node init.mjs
node status.mjs
```

只复制了 `code-index/` 时,同目录的 [`部署使用说明.txt`](code-index/部署使用说明.txt) 是同一份说明。

### 初始化参数

```bash
node init.mjs [--roots "<路径1>[,<路径2>...]"] [--set-roots "<路径1>[,<路径2>...]"] [--model-in ollama|local] [--hooks all|cursor|zcode|qoder] [--routing-on]
```

`--roots`:逗号分隔的扫描目录,写入 `data/code-index.config.json`。正斜杠、反斜杠都可以。

- 不传且还没有配置:用工具仓 git 根。
- 不传且已有配置:按文件里的 `roots` 自愈(仍存在的保留),不把工具仓自己塞进名单。
- 传入:与已有 `roots` 合并。不存在的路径跳过。要删目录,用 `--set-roots` 整表替换(传空=清空),或改 JSON 后重跑不带参数的 `init`。

`--set-roots`:逗号分隔目录**整表替换**(与 `--roots` 的合并语义相反;可重复传,传空=清空)。

`--hooks`:`all` | `detected` | `cursor` | `zcode` | `qoder` | `trae`。只写选中工具的会话 hook,不改其他工具已有文件。不传时按「项目简介」的兼容范围:省耗记账四端都装,动态模型路由只装 ZCode 与 Qoder。

`--model-in`:`ollama` 或 `local`,写入 `modelIn`,不改模型名。新建配置时不传则为 `local`,已有配置不传则保持原路径。

`--routing-on`:显式开启路由记账闭环(写入 `modelRouting.enabled=true`)。已有配置人工改的 false 原样保留。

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
| `OLLAMA_NUM_CTX` | `4096` |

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
| `enabled` | 总开关(默认 `true`)。关闭=停定档行注入与路由日志;auto 流量无论开关都照常路由 |
| `primaryModels` | 四档主力模型 `{r1..r4:'模型[@供应商]' 或 品牌名'}`(默认 `{}` 不设):每档可配一个**先调**的主力,主力不可用再走默认优先级链;写模型可跨档,写品牌名则把本档该品牌模型整组提到链头。也可用托盘「参数配置 → 主力模型配置」页 |
| `brandPriority` | 同档品牌的调用优先序(默认 glm,deepseek,qwen,minimax,kimi,grok,claude,gpt,gemini) |
| `providerPriority` | 同名模型挂多供应商时的取序,配额尽自动滑下一供应商 |
| `retryOnRateLimit` / `maxRetries` | 上游失败同轮换模型重试(默认 true / 2) |
| `switchGuard` | 上下文过厚时不升档(默认开,阈值 20 万 tokens) |
| 其余键 | (品牌三档表/轻量后缀/门控等)有默认值,一般不用改;要改见 [`部署使用说明.txt`](code-index/部署使用说明.txt) |

生效范围:仅 ZCode/Qoder 两端;auto 只调度以**自定义模型**接入的供应商,接入协议不限(Anthropic Messages / OpenAI Chat Completions / OpenAI Responses 均可),auto 激活段内保持同协议。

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

- **✓ supported**: the installer wires this tool automatically (init writes the user-level hooks and MCP registration) — it works right after install.
- **✗ not supported**: the capability does not hold on that tool, its status lamp stays grey, and nothing is auto-injected.
  - **Dynamic model routing** requires that the `auto` virtual model can be written into that tool's own custom-model list and then passed through the local proxy for difficulty grading and model switching. Cursor and TRAE do not qualify: TRAE's model list lives on the server (not readable locally, so it cannot switch models by difficulty), and Cursor exposes no custom-model list. Built-in models never take part in routing.

**TRAE runtime requirement**: TRAE ships with hooks disabled by default — nothing works until you enable them: Settings → Hooks → enable user-level Hooks; for project-level hooks, also enable "project Hooks" in that project's settings. No reinstall needed; hooks fire from the next session. To check: `node hooksStatus.mjs` or the tray's tool-access lamp; "registered but not working" usually means hooks are still off.

**ZCode data-storage relocation**: if you changed ZCode's data-storage path, set the root-level `v2Dir` field in `data/code-index.config.json` to the relocated path (e.g. `"v2Dir": "D:/hello/.zcode/v2"`), restart ZCode, then run the tray's "repair" or re-run `node init.mjs`.

**Module 1: Token Ledger (省耗记账)** — builds a semantic search index over the codebase so the agent reads only the spans it needs; over-long full-file reads are rewritten to the closest semantic range, denied only when nothing fits; every turn's savings are accounted in tokens and shown live in the session status line.

**Module 2: Dynamic Model Routing (AutoTier)** — the local proxy doubles as a custom-model endpoint and the client gains a virtual model tier `auto`; sessions that select it are dispatched across four difficulty tiers (R1-R4, with R3 = 1x as base), so expensive models run only when needed; a self-evolution loop keeps reducing cost. **ZCode and Qoder only, and only for providers wired in as custom models — the provider inventory may mix protocols (Anthropic Messages / OpenAI Chat Completions / OpenAI Responses), but a continuous `auto` activation segment is same-protocol pass-through only; explicit-model requests retain cross-protocol bridging.**

**Module 3: Cross-session Memory (Memorix)** — a built-in memory layer lets the agent remember project knowledge across sessions and across tools: session start defaults to the full injection tier, pushing a complete memory brief into context for every project so cross-session memory actually lands; continuation / post-compaction prompts inject prior-work context on demand; tool calls / session end auto-capture new memories (read-only / search noise is pre-filtered and never stored); embedding reuses this repo's models with zero extra downloads and syncs automatically on mode switches; memory data lives in local SQLite owned by the user and survives uninstall. **MCP wiring on all four clients: ZCode, Qoder, Cursor and TRAE.** Whether an injection actually reaches the model can be verified with `node tools/checkCursorMemorix.mjs`, which reads Cursor's own hook log and judges it in three layers (wiring / execution / payload) instead of asking the model.

Built for agent-based development on local repositories. The **desktop client (tray guardian)** is the recommended install — no command line needed; the pure CLI is the fallback for when you prefer not to install the guardian. One TokenSaver can index several directories with `--roots`. Chunks and vectors stay in a local `data/` directory and are not committed to git.

Configuration has two layers: model deployment parameters in `code-index/config.mjs`; project settings in `data/code-index.config.json` (scaffolded by init, including the `modelRouting` section). See "Configuration" below and `部署使用说明.txt` for the full field reference.

### How it works

#### Token Ledger (key points)

- Hybrid search: lexical + vector; add `--rerank` for tighter ranking; falls back to lexical-only if the embedding model fails to start. Embedding defaults to local, optionally `--model-in ollama`.
- Read guard: over-long full-file reads are rewritten to a semantic range, denied only when no range fits, with alternatives offered; one retry of the same target within five minutes is allowed. Only text-type files are intercepted and accounted; images/binaries pass through.
- Index freshness: git repositories go stale by commits; non-git directories rebuild every 24 hours by default.
- Accounting: savings are counted precisely; the status line shows today/cumulative live.
- Model cleanup: starting a session after a model switch unloads the leftovers this tool pulled up (models you pulled yourself are never touched); after the host closes, everything is unloaded. Manual cleanup: `node cleanup.mjs --all`.

#### Dynamic model routing (key points)

- Selecting the `auto` virtual model enables it; each turn is tiered R1-R4 so expensive models run only when needed; continuation turns keep the current tier instead of switching back and forth.
- Rates use R3 = 1x as base (R1≈0.05x / R2≈0.5x / R4≈3.6x), with the long-run blended rate measured at ≈0.15x.
- Upstream rate limits / exhausted quotas slide to the next model automatically; the protocol stays consistent within an auto activation segment.
- Scope and config keys: see the `modelRouting` subsection under "Configuration" below.

#### Cross-tool session memory (key points)

- Built-in Memorix memory layer: MCP wiring on ZCode/Qoder/Cursor/TRAE puts memory tools inside the editor; session start defaults to injecting the complete memory brief for every project (switch tiers via `inject` in `~/.memorix/config.toml` or a project-root `memorix.toml`); continuation / post-compaction prompts inject prior-work context on demand; tool calls / session end auto-capture new memories — shared across sessions and tools.
- Embedding reuses this repo's models, zero extra downloads, syncing automatically on mode switches — no manual restart needed.
- Data belongs to the user: `~/.memorix/` (SQLite); uninstalling the tool only removes hooks/MCP/config and keeps the data. Historical knowledge can be imported once via `node tools/memorix-import-docs.mjs` (idempotent re-runs).

### Requirements

- Node.js ≥ 18, and git.
- local (recommended): models (~1.5GB) cached in `code-index/hf-cache`, auto-downloaded on first use; take the whole directory when copy-deploying. CPU-only, no GPU required; the three resident models take about 2-3GB of RAM.
- ollama: install and start Ollama yourself, then pull the models by hand. Ollama weights are not copied with the directory.
  VRAM: total VRAM ≥ 6GB runs on GPU (~4.5GB resident); below that or without a discrete GPU it falls back to CPU — everything still works, embedding is noticeably slower.
  Version pin: **Ollama 0.40.15** (other versions may regress embedding throughput markedly; re-benchmark before upgrading).


```bash
ollama pull qwen3-embedding:0.6b
ollama pull sam860/qwen3-reranker:0.6b-F16
ollama pull tev1:0.8b
```

If the model names were changed in `code-index/config.mjs`, pull those names instead.

### Usage

`init` installs dependencies, writes config, attaches hooks, and builds and warms the index in the background. Confirm it is ready with `node status.mjs`. A bad flag name or an illegal value exits with an error and does not change config.

#### Client install (tray guardian, recommended)

The installer ships with the Release: the online package ≈225MB (three CPU weights are downloaded by the wizard right after install, with mirror fallback) and the full offline package ≈1.48GB (weights bundled, for offline machines). Double-click to install; before first-time setup is finished, double-clicking opens the installer wizard only, and afterwards it opens straight into the tray.

First-time setup runs the six-step wizard: run mode (cpu/gpu) → environment self-check (missing items auto-install) → memorix memory distillation (skippable; independent APIs only — provider / model / base_url / api_key must all be filled before "next" unlocks) → data upload (optional) → wiring (runs `init` automatically) → finish (hands over to the tray in the same session).

Afterwards the tray guardian handles day-to-day operation: four status lamps + panel reflect the index and the three local models; the "update" button downloads the latest public decision pack and uploads the local one (silently skipped when the local pack is absent); "repair" in tool-access status runs per host, fixing only that host's hooks and Memorix MCP registration and actively refreshing the upstream snapshot so the auto lamp can turn green promptly; app upgrades go through the tray menu "check for app updates" (differential download + sha512 integrity gate). No command line needed.

Two kinds of data live in fixed locations: (1) vector-index data (chunks / vectors / config / ledgers) in `%LOCALAPPDATA%\TokenSaver\data`; (2) model files in `%USERPROFILE%\.tokensaver\hf-cache` (the three CPU-mode weights, downloaded by the installer/wizard), while gpu-mode models are managed by Ollama itself (default `%USERPROFILE%\.ollama\models`).

![default.jpg](https://raw.gitcode.com/user-images/assets/11189521/99072fb5-0580-4656-a221-c58602df62ec/default.jpg 'default.jpg')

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

#### Copy into a target project

Copy the `code-index/` directory into the project anywhere; `scripts/code-index` is the suggested path. You must include `hf-cache`; do not include `node_modules` or `data/`.

Data is written to a `data/` directory beside it (or inside it when `code-index` is itself the git root).

> **The data location is decided purely by directory layout; no environment variable can move it** (since 2026-12-03). `CODE_INDEX_DATA_DIR` no longer takes effect in any layout — it was the npm channel's override hook (npm publishing is retired), and its leftover effect was that an installer/older version wrote it, hooks inherited it and built the index elsewhere (observed ProgramData split, panel stuck at "code chunk list not built"). Tests/CI that need a temporary data dir must set **both** `CODE_INDEX_DATA_DIR=<dir>` **and** `CODE_INDEX_SANDBOX=1`; only the pair takes effect, so a stray `setx` in production cannot relocate data. The desktop installer also no longer writes this variable.

```bash
cd target-project/scripts/code-index
node init.mjs
node status.mjs
```

If you copied only `code-index/`, [`部署使用说明.txt`](code-index/部署使用说明.txt) in that same directory is the same guide.

### init options

```bash
node init.mjs [--roots "<path1>[,<path2>...]"] [--set-roots "<path1>[,<path2>...]"] [--model-in ollama|local] [--hooks all|cursor|zcode|qoder] [--routing-on]
```

`--roots`: comma-separated directories to scan, written to `data/code-index.config.json`. Forward slashes and backslashes both work.

- Omitted, and no config yet: use the git root of the tool repo.
- Omitted, and config already exists: heal `roots` from the file (keep paths that still exist). The tool repo itself is never added.
- Passed: merge into the existing `roots`. Skip paths that do not exist. To remove a directory, replace the whole list with `--set-roots` (empty value clears it), or edit the JSON and run `init` with no arguments.

`--set-roots`: comma-separated directories that **replace the whole list** (opposite of `--roots`, which merges; repeatable; an empty value clears it).

`--hooks`: `all` | `detected` | `cursor` | `zcode` | `qoder` | `trae`. Only the selected tool's session hooks are written; other tools' files are left as they are. When omitted, detection follows the compatibility scope under "Overview": the Token Ledger installs on all four clients, dynamic model routing on ZCode and Qoder only.

`--model-in`: `ollama` or `local`. It writes `modelIn` and does not change model names. Omitted on a new config, the path is `local`; omitted when a config already exists, the current path is kept.

`--routing-on`: explicitly enable the routing-accounting loop (writes `modelRouting.enabled=true`). A manual `false` in an existing config is preserved.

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
| `OLLAMA_NUM_CTX` | `4096` |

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
| `enabled` | Master switch (default `true`); off stops the tier line and routing log — auto routing itself is unaffected |
| `primaryModels` | Per-tier primary models `{r1..r4:'model[@provider]' or a brand name}` (default `{}` = none): one primary per tier that is **tried first**, falling back to the default priority chain when unavailable; a model may cross tiers, while a brand name moves that brand's models of this tier to the head as a group. Also configurable from the tray's Settings -> primary models page |
| `brandPriority` | Within-tier brand call order (default glm,deepseek,qwen,minimax,kimi,grok,claude,gpt,gemini) |
| `providerPriority` | Same-name ordering when one model is hosted by several providers; an exhausted quota slides to the next one |
| `retryOnRateLimit` / `maxRetries` | Same-turn model re-selection on upstream failure (default true / 2) |
| `switchGuard` | No upgrades on very thick context (on by default, threshold 200k tokens) |
| remaining keys | (tier tables / lightweight suffixes / gates) have defaults, rarely touched — see `部署使用说明.txt` |

Scope: only ZCode/Qoder take part; auto dispatches only providers wired in as **custom models**. Any of the three protocols works (Anthropic Messages / OpenAI Chat Completions / OpenAI Responses); a continuous auto activation segment stays same-protocol.

### Repository layout

Runtime scripts are maintained only in `code-index/`; npm installation is not offered.

| Directory | Role |
|---|---|
| [`code-index/`](code-index/) | Runtime. This is what you deploy directly, run in this repo, or copy into a target project |

### License

MIT.
