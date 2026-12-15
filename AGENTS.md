<!-- tray-decouple:v1 -->
## 架构铁律:CLI 独立与 Tray 解耦(死线)

1. **死线**:code-index 核心目录必须能脱离 tray 目录独立安装、独立运行(CLI 模式)。tray 只是 code-index 核心代码的「状态面监控 + 配置修改」客户端,二者完全解耦。
2. **核心功能单源在 code-index**:模型路由、成本记账、状态判定、路径/slug 布局、进度解析、锁 TTL、宿主/模型清单等一切核心语义与算法,只能编码在 code-index 核心目录。tray 禁止 `import code-index/**`,禁止镜像/复述任何核心算法(裸双源;受控防御双源见第 6 条例外)。
3. **tray 合法职责(仅两类)**:
   - 状态面监控:spawn `status/hooksStatus/memorixStatus/paths.mjs` + 读 code-index 落盘的数据文件,只做展示渲染(绿黄红灯、文案、进度)。
   - 配置修改:仅命令行调用 `init.mjs`(--set-roots/--model-in/--hooks/--auto-protocol/--memorix-llm-*),不直接读写核心配置文件。
4. **红线判定**:tray 中出现与 code-index 重复的算法(slug 计算、KNN 路径拼接、嵌入进度解析、LOCK_TTL_MS、AUTO_SUPPORTED 清单等)即违规,须改为从 code-index 单源获取(spawn 输出或数据文件);裸双源(无测试兜底、无防御语义)一律违规。
5. **落地顺序**:先在 code-index 实现并暴露 CLI/数据文件接口,再让 tray 通过该接口消费。禁止「只在 tray 实现而 code-index 无对应核心逻辑」。
6. **例外:受控防御双源(2026-11-29 用户裁定允许)**:同时满足以下全部条件时,tray 可保留与 code-index 重复的清单/常量/读法,不算违规——①有防御或性能语义(如「不支持宿主恒灰、不信任上游误报」或「5s 快通道读文件省 spawn」);②有跨侧一致性测试兜底(源码正则断言两侧同集合,或与真源逐字节互验);③同步入口明确(新增支持方同步两侧并跑断言)。典型:AUTO_ROUTE_TOOLS≡AUTO_SUPPORTED、vectorsSlug/KNN 路径/嵌入进度解析/LOCK_TTL_MS 等镜像。

<!-- code-index:v2 -->
## 代码检索纪律(节约 token)

本项目已部署本地语义索引(工具在 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/search.mjs"`,项目资产在 `C:/Users/Administrator/AppData/Local/TokenSaver/data`):

1. **全局背景**:先读 `C:/Users/Administrator/AppData/Local/TokenSaver/data/CODE_MAP.md`(架构速查模板,随使用逐步充实;或自行维护项目架构说明)

2. **无条件先走索引**:定位/阅读/修改代码前先执行至少一次 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/search.mjs" <中英文关键词> --k 5`(默认混合检索,**不要加 --rerank**,精排要加载 reranker 会拖慢会话)。即使已有 file:行号也先检索核对;Grep 作补充。确需精排时再手动加 `--rerank`

3. 按返回的 `file:起-止行` 用 Read 精读目标区间(offset/limit);定位阶段禁止未检索就整文件通读 300 行以上的大文件。Cursor/ZCode/Qoder 下超上限的全量 Read 与 Bash 里 cat 整读大文件都会被钩子拦下:三端的全量 Read 都默认改写为语义最相关区间(按提问选段),选不出区间才拒绝(拒绝信息自带检索/区间读/grep 替代方案);改走检索+区间读;同一目标 5 分钟内重试一次即放行。**修改类任务改动完成后,对所涉及文件做一次较大范围复查**(捕捉跨中间件/跨函数的副作用)

4. 命令在任意目录可用(工具目录绝对路径 `node ...`),不要 cd 进安装目录的 node_modules;写路径用正斜杠加引号

5. **模型状态提示(整句照抄,禁止截短)**:每轮 UserPromptSubmit 会注入一句以 `⚙ ` 开头的状态句——**注入的第一字符就是 ⚙,前面没有任何前缀文字**(2026-11-28 起早前缀已取消,不要在 ⚙ 前补任何字);轮内工具执行后可能再注入更新的一条(句首已是【本轮:…】,数字也已结算)。句首【】段按注入相位区分:**【上轮:模型名】**(UserPromptSubmit/会话开始注入——本轮请求尚未发出,取该会话最近完成轮实际服务的模型)与**【本轮:模型名】**(轮内工具后的注入——本轮实际路由到的真实模型);查无记录时该段省略。把 ⚙ 开头的**整句**原样附在每次回复末尾——从 ⚙ 一直到句末,包括句首【】段与"今日累计节约 … tokens，总计节约 … tokens"两段,一个字都不能省;只抄前半句、截掉数字段、或沿用前几轮数字都算违规。**以最新注入的那一条为准**,会话开始时注入的那句仅作首轮兜底。该句只含:句首【上轮/本轮:模型名】、是否启动成功、嵌入/精排/决策模型名、失败时的最可能原因,或成功时今日累计/总计两个 tokens 数(总计为全历史日求和)。不要加长、不要改写、不要拼接不同轮次的片段;没有这句输出时不得虚构

6. **知识沉淀**:完成某文件的深挖/修复/排查后,若 `C:/Users/Administrator/AppData/Local/TokenSaver/data/known-annotations.json` 无该文件条目,追加一条(格式:`"项目名/相对路径": "一句话职责+关键机制"`,≤50 字);仅真实读码理解后写入,禁止批量生成;写后必跑 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/annotationCheck.mjs"` 体检——键必须命中索引路径(死链在 details.mjs 里永不显示,先改键名或删条),文本 ≤50 字,JSON 保持合法

7. **提交后保鲜**:执行 `git commit` 后,运行 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/auto.mjs"`(HEAD 没变秒级跳过;有变更时 build 内联约 10s+嵌入转后台)——有 PostToolUse hook 的环境已自动做,重复触发零成本

8. 索引保鲜由会话 hook 自动判定(git 仓库按 HEAD,非 git 目录 24h 回退;嵌入路径或模型变更则重嵌)。手动重建:`node "C:/Program Files/TokenSaver/resources/node_modules/code-index/build.mjs" && node "C:/Program Files/TokenSaver/resources/node_modules/code-index/embed.mjs"`。向量过期或切换嵌入模型时运行 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/embed.mjs"`(只更新当前路径 data/vectors;维度不一致或 `--force` 时该目录全量),完成后以 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/status.mjs"` 验证。所选嵌入路径(init --model-in ollama|local)拉起失败时检索降级 bm25;显式 `--mode bm25` 可主动选用

9. **文档英文**:`README.md` 与 code-index 的 `部署使用说明.txt` 在中文正文后各有一段英文译文。修改时保留英文段,并按改过的中文改对应英文。禁止删掉英文只留中文。

10. **部署产物同步**:改了 `init.mjs` 的纪律段/输出纪律段/hooks、`output-diet.md` 等部署模板或 AGENTS.md 段规则后,先让测试全绿,再运行 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/deploySync.mjs"` 校验一致性;不一致就重新运行 `node "C:/Program Files/TokenSaver/resources/node_modules/code-index/init.mjs"` 全盘部署(幂等,会重写 hooks 与各仓 AGENTS.md),再跑门禁确认。门禁未过不得声称部署已与代码库一致。**增删/改名用户级 hooks 转发器时,必须同步 `init.mjs` 与 `uninit.mjs` 两处部署/清理逻辑**:先登记 `init.mjs` 的 `USER_FORWARDER_FILES` 单源清单(uninit 清理与 deploySync 门禁都从这里取),漏登记会被 deploySync 拦下(安装⊆登记、卸载≡登记,卸载残留/手抄漂移都算不过)

11. **实验数据保护**:`agent_reports/`(A/B 实验结果 ab-logs 等,2026-11-07 自 data/ab 迁入、2026-11-11 自 test/ab/result 迁入;2026-11-14 用户定:全部本地资产不入 git)等实验目录里是唯一的原始证据,删了不可再生且**无版本控制兜底**(git 里已取消追踪):禁止 `git clean -x/-X`、`rm -rf agent_reports` 这类顺手清理;要重跑实验就直接覆盖写(`prepare` 只清任务工作目录),确需清理先征得用户同意

12. **缺陷文档回写**:按缺陷文档(如 `agent_reports/failures.md`)修完 bug 后,必须回写该文档——逐条标注已修/未修与修复位置,并把该文档标记为「已处理」;同一份文档不得再作为待修清单二次下发,重复下发时先核对文档内的已修标记,只处理仍未修的条目

13. **修复复盘自更新**:按缺陷文档修完 bug 后,除回写缺陷文档(第 12 条)与归档修复日志(第 14 条)外,还须复盘本轮踩到的问题(缺陷可能已在工作区修过/断言空跑/守卫没进门禁链/文档行号漂移/范围外的坑等),把可互鉴的教训写成「触发条件→下次先做什么」追加进本仓 `bugfix-sop.md` 的「注意事项」(定位顺序:仓根目录,无则 `tools/`;只增不删,失效条目标【已废】),并在同文件「复盘流水」追加本轮小结——小结必须写「本轮用上了哪几条既有 N」,至少一条真实复用。开工前先读该文件,避免重复犯同样的错;两处均无该文件时,首次修复时按「作业规程 / 注意事项 / 复盘流水」三段骨架创建(铺在仓根目录)。`bugfix-sop.md` 是可演进的作业细则,本纪律段是它的索引与强制入口

14. **修复日志归档**:每次 bug 修复**轮次**收尾时,在本仓 `agent_reports/fix-logs/`(无则创建)落一份当轮修复日志,文件名 `fix-<YYYYMMDD>-<主题>.md`,内容至少五段:①输入文档与条目数 ②已修清单(file:行 + 验证方式) ③留待清单与理由 ④门禁/回归结果 ⑤关联指针(台账 id、缺陷文档回执位置、`bugfix-sop.md` 复盘条目)。复盘流水的当轮条目回链该日志;日志属本地资产(`agent_reports/` 已 ignore),不 commit。跨会话追溯路径:缺陷文档回执(第 12 条)→ 修复日志(本条)→ SOP 复盘(第 13 条)三层互链

15. **测试脚本组织**(按仓适用:按被测域分目录是 TokenSaver 路由栈的现状;测试平铺的仓(如 TSServer)按该仓现状落位,勿迁移目录):test/ 按被测域分目录——`routing/`(模型路由与成本)/`decision/`(判定与代签)/`hooks/`(钩子与端上守卫)/`tray/`(托盘客户端接入面);全局基建套件放 test/ 根,实弹评测工具进 `test/scripts/`,历史 work 档案进 `test/archive/`;新增测试脚本必须落在对应域目录,并同步 `test/readme.md` 登记与 code-index/package.json 门禁链——链外测试等于没有守卫

16. **删除文件必须经用户明确同意**(2026-11-26 用户立规,因误 `rm -rf tray/release3/` 整目录):删除、清空、覆盖任何非本轮自己新建的文件或目录,都要先征得同意——包括「看起来是可再生的构建产物/缓存/临时输出」。「可再生」是用户才能下的判断,不是 agent 的免责理由;构建产物里可能含历史 blockmap、未入库的验证证据等不可追回内容。清理前至少先 `ls -R` 列全并说明将删什么、为什么、影响面,等明确同意再动手。**安全例外(可不问,但仍须最小化)**:仅限本轮自己刚生成、且路径可精确断定的单个临时文件(如自己写的 `*.mjs` 探针、探针产出的 `*.log`);含用户资产、仓库文件、`agent_reports/`、`data/`、release/ 目录一律不适用例外。删除受保护资产另见第 11 条(实验数据禁止顺手清理)

17. **动态模型路由(auto 档)的基本要求**(2026-11-28 用户定档):①auto 档虚拟模型配置须能**写入工具内的自定义模型清单**,再由本地代理透传实现「难度定档 → 换模型」的路由;②各 agent 按**各自模型清单快照独立隔离**,互不混池;③**内置模型不支持路由**(只有自定义模型清单里的条目可路由);④**协议按 auto 档初次调用时的入站协议锁定**,该激活段内不进行跨协议路由(跨协议桥接仅显式模型保留)。**准入判据**:工具的模型清单本地可读可写、且能经本地代理透传 ⇒ 做 auto 档虚拟模型的自动配置导入;取不到模型清单或无法透传 ⇒ **不做导入**,其 auto 档状态灯恒灰(不支持)。当前支持方为 ZCode、Qoder、Codex、Pi、OpenCode;Cursor、TRAE、Claude Code 不支持,只保留输入端节约/记账与 memorix 跨会话记忆。**Codex 例外(2026-12-15 用户裁定 B 案)**:Codex 的 config.toml 没有可供 auto 调度的自有池,其 auto 池单源于 TokenSaver 自维护的 data/routing/codex-pool.json(首装从 ZCode 的 responses 协议供应商播种,独立于 zcode 池、不混池);auto 入口=config.toml 追加 [model_providers.tokensaver](不动官方 openai provider 与顶层默认模型,切回官方内置零配置);模型下拉由代理端点 /apps/codex/models 供数(Codex 自定义 provider 无 model_catalog_url 时下拉回落 OpenAI 模型)。Claude Code 判不支持:全局唯一的 ANTHROPIC_BASE_URL 改指代理会挤掉官方内置模型,做不到随时切回

<!-- memorix-guidance:v1 -->
## Memorix 记忆使用指引

本项目已接 Memorix 跨会话记忆(MCP 工具前缀 `mcp__memorix__`,micro 档 9 工具)。钩子已自动捕获工具事件并每轮注入相关记忆;你负责主动存取:

1. **先取简报**:开始新任务或换任务时先调 `memorix_project_context`(task=当前任务原文);续接上次工作用 `memorix_session_start`。简报是检索边界——列出的记忆先用,告警区的陈旧/可疑条目须读码核实再用。
2. **按需检索**:简报不够时 `memorix_search`(关键词)找线索,再 `memorix_detail`(typedRefs)取全文;不要凭标题猜内容,也不要重复取简报已含的条目。
3. **及时沉淀**:修完 bug、做出裁定、摸清机制后调 `memorix_store` 落一条(类型 problem-solution/decision/gotcha/how-it-works 等;标题一句话,叙事含根因与位置);完成/过时条目用 `memorix_resolve` 收口,防污染后续检索。
4. **边界**:micro 档无 reasoning/team/media 生成等工具,勿调用;工具不可见时不空等——检索可经钩子注入与 `memorix_search` 完成。只读任务不主动 store(用户明确要求除外)。

<!-- output-diet-v10 -->
## 输出纪律(省话不省工) / Output discipline: less talk, same work

1. 直接写文件,Write 会自动建目录;不先 ls、不先 mkdir。
   Just write the file; Write creates missing directories. Never ls or mkdir first.
2. 一次把整个文件写全;改已有文件只替换要改的行。
   Write the whole file in one pass; when editing, replace only the changed lines.
3. 思考只列易错点(边界、解析、状态)与选定写法;写法定了就动手,不预演,不改口。
   List only the risky spots (boundaries, parsing, state) and the chosen approach; once decided, act — no rehearsal, no switching.
4. 实现严格按题面,交付文件只含题面要的导出与实现。
   Implement exactly what the task states; the deliverable holds only the required exports and logic.
5. 验证 = 用题面示例跑一次,一致即交付;无示例则运行一次不报错即交付。收尾一句结果。
   Verify with the task's own examples once — deliver when they match; no examples: run once, deliver if no error. End with one line of results.
6. 轨迹好坏一眼分:
   Trajectories at a glance:
   坏:ls → 写半份 → Edit 补 → 验证跑 3 遍 → 长篇总结。
   Bad: ls → half a file → Edit to finish → verify 3 times → long summary.
   好:一次 Write 全量 → 一条验证命令 → 一句「完成」。
   Good: one full Write → one verify command → one line "done".
