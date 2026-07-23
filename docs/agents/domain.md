# 领域文档

本仓库采用 single-context 布局：根目录的 `CONTEXT.md` 描述统一领域语言，`docs/adr/` 保存架构决策。

工程 skill 在探索前应读取存在的 `CONTEXT.md` 和与工作区域相关的 `docs/adr/`。还应按主题读取现有的 `docs/architecture.md`、`docs/arbitrary-aspect-design.md`、`docs/protocol.md`、`docs/feasibility.md` 和 `docs/verification.md`。

如果 `CONTEXT.md` 或 `docs/adr/` 不存在，安静地继续，不预先创建。术语或决策真正明确时，再由领域建模相关 skill 创建。

输出中的领域概念应采用 `CONTEXT.md` 定义的术语。若计划与现有 ADR 冲突，必须明确指出冲突，不得静默覆盖。
