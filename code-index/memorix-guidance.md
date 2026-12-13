## Memorix 记忆使用指引

本项目已接 Memorix 跨会话记忆(MCP 工具前缀 `mcp__memorix__`,micro 档 9 工具)。钩子已自动捕获工具事件并每轮注入相关记忆;你负责主动存取:

1. **先取简报**:开始新任务或换任务时先调 `memorix_project_context`(task=当前任务原文);续接上次工作用 `memorix_session_start`。简报是检索边界——列出的记忆先用,告警区的陈旧/可疑条目须读码核实再用。
2. **按需检索**:简报不够时 `memorix_search`(关键词)找线索,再 `memorix_detail`(typedRefs)取全文;不要凭标题猜内容,也不要重复取简报已含的条目。
3. **及时沉淀**:修完 bug、做出裁定、摸清机制后调 `memorix_store` 落一条(类型 problem-solution/decision/gotcha/how-it-works 等;标题一句话,叙事含根因与位置);完成/过时条目用 `memorix_resolve` 收口,防污染后续检索。
4. **边界**:micro 档无 reasoning/team/media 生成等工具,勿调用;工具不可见时不空等——检索可经钩子注入与 `memorix_search` 完成。只读任务不主动 store(用户明确要求除外)。
