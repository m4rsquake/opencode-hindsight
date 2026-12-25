# Explicit Opt-In Agent Allowlist and Subagent Exclusion

We expose only a single agent filter—`agents.include`—which defaults to an empty list (disabling the plugin for all agents until explicitly configured), and we unconditionally exclude subagent invocations (`parentID != null`). The same eligibility gate governs both Recall and Retain so an excluded agent or subagent never triggers memory reads or pollutes the Memory Bank with intermediate exploratory chatter.

## Considered Options

- **Default-enabled with `agents.exclude` denylist and `includeSubagents` toggle**: lower initial setup friction, but risks silently running recall/retain on auxiliary or newly added agents and splits configuration into overlapping include/exclude rules.
