# agy-crew 使用参考

这份手册介绍 agy-crew 的参数、权限设置和后台任务机制。第一次使用时，可以先阅读 [README](../README.zh-CN.md)，完成安装并运行一个简单任务。英文版见 [REFERENCE.md](REFERENCE.md)。

## 模式与默认值

插件提供五种角色（persona），每种角色对应一个技能。你选择角色并描述任务，主 agent 就会按照技能中的说明调用 companion CLI。companion 是插件自带的 Node.js 程序，负责启动 agy、保存任务状态和收取结果。

| 角色技能 | companion 命令 | 用途 | 默认模型 | 执行方式 |
| --- | --- | --- | --- | --- |
| `ask` | `ask` | 不使用工具的单轮问答，也可用于安装后的简单验证 | `gemini-4-hydrogen-low` | 同步返回答案 |
| `staffer` | `staffer` | 通用任务，由任务描述决定具体工作 | `gemini-4-hydrogen-medium` | 返回后台任务 ID |
| `researcher` | `research` | 调研并引用来源，注明尚未验证的结论 | `gemini-4-hydrogen-high` | 返回后台任务 ID |
| `reviewer` | `review` | 审查代码、方案或决策 | `gemini-4-hydrogen-medium` | 返回后台任务 ID |
| `implementer` | `implement` | 完成范围明确的编码任务 | `gemini-4-hydrogen-high` | 返回后台任务 ID |

`lead` 为当前主 agent 提供任务编排指导，复用现有 companion 模式，没有自己的运行模式；Claude Code 使用 `/agy-crew:lead`，Codex 使用 `$agy-crew:lead`，Pi 使用 `/skill:agy-crew-lead`，OpenCode 使用 `/agy-crew-lead`。

`staffer` 不预设专业分工或固定的报告格式，但仍遵守共享的操作约定。`reviewer` 会根据对象选择审查方式：代码问题按严重程度列出，并附上 `file:line` 位置；方案和决策审查则检查假设、风险和取舍。`implementer` 可以直接修改工作区，也可以完成任务明确要求的提交、推送或 PR 操作。

执行方式由模式决定，不能通过参数切换。继续一个 `ask` 会话时，答案仍在同一次调用中返回；继续其他模式时，会创建新的后台任务。

通过 `agy-crew install` 安装后，所有 harness 都使用 `/agy-crew-<persona>`（Codex 中显示为 `$agy-crew-<persona>`）；通过插件方式安装时，Claude Code 使用 `/agy-crew:<persona>`，Codex 使用 `$agy-crew:<persona>`，Pi 使用 `/skill:agy-crew-<persona>`，OpenCode 使用 `/agy-crew-<persona>`。四者共用 `companion/` 中的运行逻辑和 `templates/` 中的提示词模板。companion 只依赖 Node.js 标准库。

Pi 加载的入口位于 `pi-skills/`，由 `npm run generate:pi` 根据 `skills/` 自动生成。生成过程会添加 `agy-crew-` 前缀、调整技能之间的相对路径，并附上 `templates/harness-compatibility.md`。这份兼容说明要求主 agent 在工具不可用时寻找等价方法，保留原有要求；无法做到时再向用户求助。

任务管理由 `jobs` 技能和 companion CLI 共同完成，在 Pi 和 OpenCode 中对应 `agy-crew-jobs`。通常直接对主 agent 说“agy 的任务进展如何”或“继续刚才的任务”即可，不需要手动记住管理命令。

<a id="双权限档模型"></a>

## 权限设置

`staffer`、`research`、`review` 和 `implement` 默认使用 `unrestricted`，因此安装后就能调用工具，无需先配置命令允许列表或运行 `setup`。如果希望保留 agy 自身的权限检查，可以在单次调用时传入 `--restricted`。

`ask` 不使用工具，始终按 `restricted` 运行。它会忽略这两个权限参数；传入 `--unrestricted` 时，companion 会说明这一点，然后继续执行问答。

| 配置 | agy 如何执行 | 使用时需要了解的限制 |
| --- | --- | --- |
| `unrestricted` | 传入 `--dangerously-skip-permissions`，允许读取文件、运行命令和修改工作区 | 任务边界依靠提示词约定和工作区检查，不能替代权限隔离 |
| `restricted` | 保留 agy 的权限检查，未获准的工具调用会被拒绝 | 需要配置允许执行的命令；部分工具在非交互模式下仍可能无法使用 |

`--restricted` 和 `--unrestricted` 不能同时传入。选择权限配置时，companion 先看显式参数；继续已有会话且没有显式覆盖时，继承该会话的权限配置。新任务则采用[仓库默认策略](#按仓库设置默认权限)，没有策略时使用内置默认值。

`setup` 提供的命令允许列表包含 `git gh cat head ls grep find rg wc`，主要用于读取和核对材料。如果没有相应规则，受限任务的工具调用可能全部被拒绝，最终只返回空回答。此外，部分 agy 原生工具在非交互模式下不遵循允许规则，因此即使配置了列表，受限任务也可能无法取得完整材料。

<a id="分级-git-保护"></a>

### 如何处理工作区改动

下面的工作区检查用于 `unrestricted` 任务，不同模式的处理方式有所区别。

`implement` 可以在已有未提交改动的仓库中启动。companion 会把一份简短的运行前状态摘要加入提示词，让 agy 知道哪些路径已经有改动，并要求它将这些内容视为用户已有的工作。摘要有长度上限；如果无法判断某处改动的归属，agy 应自行运行 `git status --porcelain` 并查看差异。任务结束后，companion 会报告工作区状态。在 Git 仓库之外执行时，它会先提醒你无法通过 Git 审查或回滚修改，然后继续运行。

`research` 和 `review` 不要求工作区没有改动。worker 会比较运行前后的 `git status --porcelain`；如果发现新变化，结果中会列出差异并提醒检查。模板要求这两种模式保留被跟踪文件的内容，因此出现工作区变化时，应确认原因。在 Git 仓库之外没有可供比较的状态，也就不会输出这项报告。

`staffer` 使用相同的前后比较方式。不过，通用任务本来就可能需要改文件，因此它会中性地报告变化，提醒调用方确认这些修改属于任务范围。

<a id="prompt-层护栏默认拒绝按需开放"></a>

### 提示词中的操作约定

四种工具模式都通过模板限制未经授权的操作。默认情况下，agy 不应提交或推送代码、修改 Git 历史、写入 PR、删除工作区之外的文件、发起会改变外部状态的网络请求，或运行消耗付费 API 额度的命令。临时脚本、日志和下载文件应放在临时目录中，工作区中的修改应保留通过 Git 撤销的可能。

如果任务明确要求其中某项操作，例如“创建一个草稿 PR”或“运行会调用真实 API 的集成测试”，相应授权应原样传给 agy。它只能执行授权范围内的操作，并在结果中说明实际做了什么。

`review` 还要求保留被跟踪文件，不提交或推送代码。为了验证问题，它可以读取材料、在临时目录中编写脚本，或运行已有测试。提示词约定描述了 agy 应遵守的行为，并不构成操作系统层面的安全限制。

### 审查不可信内容

在 `unrestricted` 下，agy 可以执行命令。不可信的 PR、依赖代码或 issue 正文可能包含提示词注入，诱导它执行任务之外的操作。审查这些内容时，需要考虑它能接触到的文件、凭据和外部服务。

可以选择 `--restricted`，让 agy 拒绝未获准的工具调用。不过，命令允许列表按前缀匹配，无法保证只读访问，部分工具也可能因此无法运行。更明确的隔离方式是在临时检出目录、容器或虚拟机中审查，并避免向该环境提供无关凭据。

插件默认面向你自己的机器和代码。处理不可信输入时，应根据任务选择权限配置和隔离环境。

### 可选加固 setup

如果需要配置 `restricted` 模式，可以让主 agent 执行 `setup`，例如直接说“帮我配置 agy 的受限运行权限”。这是 companion 的管理命令，由 `jobs` 技能处理。

`setup` 会检查 agy 是否可用，并展示计划写入 `~/.gemini/antigravity-cli/settings.json` 的命令 allow/deny 规则。默认只预览，不修改文件。经你明确确认后，它才会备份原文件并追加配置。

setup 保留宽泛的 `command(git)` / `command(gh)`，只为五个命令前缀添加 deny：`git push`、`git reset --hard`、`git clean`、`gh pr merge` 和 `gh release delete`。[AGY 按 deny > ask > allow 的顺序处理规则](https://www.antigravity.google/docs/cli/permissions/)，companion 只安装配置，不自己解析命令，也不预测每个任务会用哪些子命令。已有 allow/deny/ask 规则会保留；对先前收窄过的配置执行 setup，会添加预览中展示的宽泛允许项。这组前缀用于防常见误操作，不能覆盖所有参数排列、别名、脚本或 API，因此不保证只读或拦住所有不可逆影响。任务正文授权不会覆盖 deny；确需执行时，应明确调整设置。

其次，配置文件是全局的，规则会影响这台机器上的其他 agy 任务。允许列表中没有单独的联网搜索规则；在项目测试过的 agy v1.1.13 中，`search_web` 无需这类规则就能在非交互模式下运行。

### 按仓库设置默认权限

如果某个仓库经常需要受限审查，可以为它设置默认策略，省去每次指定参数的步骤：

```bash
setup --restrict review,research   # 这两种模式在本仓库默认使用 restricted
setup --restrict none              # 清除仓库策略，恢复内置默认值
```

策略保存在 `<repo>/.agy-crew/config.json`。新任务采用该策略时，companion 会打印提示。显式的 `--restricted` 或 `--unrestricted` 始终优先；继续已有会话时，没有显式覆盖就继承会话原来的配置。`ask` 不受仓库策略影响。

`.agy-crew/` 通常被 Git 忽略，因此这项设置只保存在本地，不会随提交分享给团队。它决定哪些模式默认受限，具体允许执行哪些命令仍由 agy 的权限规则决定。仓库策略本身不会增加安全隔离。

### 进阶：项目级权限

agy 还有与 `--project` 体系关联的项目级权限规则，可以将权限设置限定到项目。现有资料将这类规则列为较高优先级，但本项目尚未确认设置文件的确切路径，也未验证相应配置流程，因此 `setup` 只操作上面介绍的全局文件。

如果全局配置的作用范围不符合你的需要，请先在 agy 交互模式中确认项目级规则的读取位置，再自行配置。默认的 `unrestricted` 任务和不调用工具的 `ask` 都不依赖 `setup`。

<a id="统一-flags各模式一致"></a>

## 帮助和版本

`agy-crew help`（也可用 `--help`、`-h`）在标准输出打印所有命令的概览并以 0 退出；不带参数运行 `agy-crew` 时，同样的内容输出到标准错误并以 1 退出。`agy-crew version`（也可用 `--version`、`-v`）输出 `agy-crew <版本>` 和 `agy <版本>`（无法运行 agy 时为 `agy not found`）。

## 命令行参数

这些参数属于 companion CLI。通过角色技能发起任务时，主 agent 会按需组装命令；只有直接调用 companion 时，才需要自己填写。

| 参数 | 含义 |
| --- | --- |
| `--job <id>` | 仅用于 `continue`，按任务 ID 续跑已记录任务的会话，并沿用其原角色、模型和权限配置（后台任务和同步 `ask-...` 任务均可） |
| `--model <id>` | 指定模型，可用 `agy models` 查看可用 ID。模型 ID 带有推理强度后缀，如 `gemini-4-hydrogen-low`；companion 也能补全模型系列名与 `hydrogen`、`neon`、`carbon` 别名，未知 ID 会在启动前报错。所有套餐都有 Hydrogen，Neon 和 Carbon 只有部分套餐有；自动选号时，账号的套餐没有所需模型就会换下一个账号 |
| `--effort low\|medium\|high\|xhigh` | 指定推理强度，是 `gemini-4-hydrogen-<effort>` 的简写 |
| `--restricted` / `--unrestricted` | 覆盖本次运行的权限配置；`ask` 会忽略这两个参数 |
| `--restrict <modes\|none>` | 用于 `setup`，设置或清除[仓库默认权限](#按仓库设置默认权限) |
| `--json` | 用于代码审查，按指定结构返回 JSON 格式的问题列表；默认使用 Markdown |
| `--account auto|live|<name>` | 指定运行任务的 agy 账号，默认取 `$AGY_CREW_ACCOUNT`，未设置则为 `auto`。`ask`、`staffer`、`research`、`review`、`implement`、`continue` 和 `restart` 都接受。见[账号池](#账号池) |
| `--timeout <dur>` | 后台任务的执行时限，默认 60m，最长 120m；AGY 会收到相同的响应超时参数。同步 `ask` 的默认响应超时为 2m |
| `--prompt <text>` | 将任务正文作为一个参数传入，通常需要用引号包住 |
| `--prompt-file <path>` | 从文件读取任务正文，适合较长的描述 |
| `--stdin` | 从标准输入读取任务正文 |

每次任务只能选择 `--prompt`、`--prompt-file` 和 `--stdin` 中的一个来源。续跑请使用 `continue --job <id>`；旧写法（不带 `--job` 的 `continue`、`<mode> --continue` 和 `--conversation <id>`）已弃用，目前仍可使用但会在标准错误输出弃用警告并提示对应的 `continue --job <id>` 命令，后续版本将移除。同步或后台执行由模式决定，没有单独的切换参数。

## 任务正文

使用角色技能时，在调用名后直接描述任务即可，例如 `/agy-crew:reviewer Review PR #730`。主 agent 会读取技能说明，把任务转换成 companion 命令。直接调用 companion 时，所有运行类命令都必须显式提供任务来源：

```sh
ask       --prompt "what does git diff --check verify?"
research  --prompt-file /tmp/task.md
review    --stdin < /tmp/task.md
```

同时提供多个来源，或没有提供任务正文，都会报错。这项规则适用于 `staffer`、`research`、`review`、`implement`、`ask` 和 `continue`。

companion 按照 shell 交给它的参数边界解析命令，不会再次拆分已经传入的参数。任务中的空白、引号和换行会原样保留；`--check`、`--json`、`--timeout` 等文本即使出现在正文中，也不会变成 companion 的选项。正文中的 `--whatever` 这样的未知选项同样只是文本。从文件或标准输入读取的正文遵循相同规则。

以 `--` 开头的任务文本需要包含空白。例如 `ask --prompt "--check means what?"` 可以正常执行；单独一个形似选项的值则会被视为缺少参数值。`--` 本身不表示后续参数的分界，会被当作未知选项。

需要取值的参数不能省略值，也不能传入空字符串。除上述 `--prompt` 情况外，值不能写成另一个选项的样子。例如，`--model ""` 会直接报错。

每个选项及其取值都应分别传给 shell。`review "--restricted Review PR #730"` 把选项和任务混在一个参数里，companion 会拒绝它，并提示改用 `review --restricted --prompt "Review PR #730"`。

<a id="review-完全基于-prompt"></a>

## 指定审查对象

`review` 根据任务描述收集材料。审查 PR 时会使用 `gh pr view` 和 `gh pr diff`；审查分支或工作区时会读取 Git 差异；审查补丁文件时则直接读取文件。请在任务中说明对象，例如：

```sh
review --prompt "Review PR #730"
review --prompt "Review the current working tree"
review --prompt "Review changes against master"
review --prompt "Review the patch at /tmp/change.patch"
```

没有单独的参数用于传入 diff。审查对象不能为空；如果描述存在歧义，模板要求 agy 说明还缺少什么信息，等待明确后再继续。

共享模板规定了审查者的基本要求，包括以实际证据支持结论、保留被跟踪文件，以及遵守操作授权。代码审查和方案审查的具体要求分别来自 `skills/reviewer/references/code-review.md` 与 `general-review.md`，由 `reviewer` 技能按对象组装进任务描述。

## 状态与后台任务

`staffer`、`research`、`review` 和 `implement` 启动后会先返回任务 ID。随后，独立的后台工作进程（worker）运行 AGY，持续读取并保存它的 `stream-json` 输出。即使主 agent 暂时没有查看进度，任务也会继续执行。插件不需要额外的常驻服务或调度器。

### 等待结果与查看进度

默认流程是：写好 prompt → 派发 → 等待最终结果 → 按需验收。任务运行中不主动 `observe`、查 `status`、读日志或检查中间产物，也不为例行汇报查询进度。只有用户明确询问进度时才观测；收到失败或需要介入的结果后再诊断。

`wait [id] [--timeout <dur>]` 会等到任务完成，或本次等待到期。完成时返回完整结果；等待到期但任务仍在运行时，返回当前的 JSON 快照，并让 worker 继续执行。普通的工具活动不会提前结束等待。直接运行 `wait` 时默认等待 100 秒，技能建议显式使用 `--timeout 10m`。退出码 2 只表示本次等待到期，应继续等待同一任务；附带快照不要求检查进度或介入。

`observe [id]` 用于立即查看任务。运行中返回进展，完成后返回最终状态、结果路径和收取提示；失败、取消或崩溃时，还会附上有长度限制的诊断和恢复信息。它始终返回 JSON，最多 8 KiB，不包含完整报告。

`inspect [id]` 是给人用的实时查看器：一个常驻的、类似 tmux 的全屏窗口（需要终端）。第 0 个标签是 **Jobs** 页，列出最近的任务，运行中的排在前面；没有任务在跑时显示 `No tasks currently running.`。每个运行中的任务自动获得一个标签，窗口打开之后才启动的任务也会自动出现；标签持续读取任务的原始事件流，每次工具调用一行（`▶` 开始，`✓`/`✗` 结束并带耗时和输出摘要），并显示模型回复文字，底部状态行显示状态、模型、账号、耗时、工具/错误计数、token、最近工具。窗口不会自己退出：任务结束后标签仍保留，没有任务时窗口空闲等待下一个。按键：`Tab`/`←→` 切换，`0`–`9` 跳转，`↑↓` `PgUp` `PgDn` `g` `End` 滚动（在 Jobs 页则是移动选择），Jobs 页按 `Enter` 打开所选任务（包括已完成的），`x` 关闭标签，`q`/Ctrl-C 退出。鼠标也可用：滚轮滚动任务输出（在 Jobs 页则移动选择），点击标签切换，点击 Jobs 页的行打开任务。鼠标上报开启期间终端自带的文本选择会失效，按住 Shift 再拖选即可照常选中复制；也可以按 `m`（或启动时加 `--no-mouse`）关闭鼠标上报。退出时一定会关闭鼠标上报。`inspect <id>` 从该任务的标签开始。它会合并该仓库所有 git worktree 里的任务（每个 worktree 各有自己的 `.agy-crew/`，agent 在自动创建的 worktree 里工作时，任务就留在那里）：来自其他 worktree 的任务在 Jobs 页和状态行里标注 `[worktree 名]`，不带 id 的 `inspect` 取所有 worktree 中最新的任务，`--here` 只看当前 worktree。某个 worktree 的 `state.json` 损坏时给出警告并跳过。它只读：不写状态、不影响 `wait`，退出窗口也绝不会取消或向任务发信号。无警告成功的任务已经没有原始事件流（见下文），它的标签会如实说明并指向 `result`。`--plain`（`--no-follow` 或 stdout 不是终端时自动启用）是脚本用的形式：打印单个任务的日志并跟随到任务结束，退出码同任务（0/3/4/5）；`--no-follow` 只打印已有内容，`--no-color` 关闭颜色。agent 仍应使用 `wait`/`observe`，`inspect` 供人使用。

任务完成后，可以收取已经运行的 `wait` 命令，或在没有待收取的等待命令时使用 `result [id]` 读取已保存的结果。`observe` 返回成功只说明本次调用已经结束，完整报告仍需要通过 `wait` 或 `result` 获取。`status [id]` 则用于列出任务，或查看单个任务的状态和日志尾部。

进度快照包含时间戳、已运行时长、最近五次工具活动的参数与输出节选，以及按步骤合并的最新回答片段。未知状态、尚未完成的文本和被截断的内容都会标明。每次活动的 JSON 最多占 1 KiB，回答片段最多占 2 KiB，整个快照最多占 8 KiB，均按 UTF-8 编码后的字节数计算。仅在回答用户明确提出的进度问题，或收到失败、需要介入的结果后诊断时，才按需读取 `details` 中的有限片段。

`done` 表示调用和答复交付已结束，不代表任务已验收。有警告的成功调用会在 `wait/result` 的标准错误中附带最多 8 KiB 的日志尾部及完整日志路径；日志记录 agy-cli 的原始状态和退出码。主 agent 根据答复和产物判断是否完成，需要诊断时才读取更多信息或使用 `observe`，不据回答措辞猜测超时。

快照记录的是已经观察到的活动。一次工具调用完成，并不能单凭这一点判断任务取得了有用进展。中间的工具错误会保留供诊断，但不会自动变成最终成功结果中的警告。

### 等待由主 agent 如何安排

等待命令在完成或到期之前不会持续输出进度。只有用户明确询问进展时，主 agent 才在保留原有等待的同时调用 `observe`，根据快照回答；一次询问不代表开启定期观测。查看进度不会重置任务时限，也不会取走其他观察者的记录。

支持后台命令的环境，可以为每个任务保留一个独立的 `wait`，避免把多个任务放进同一个 shell 中依次等待。其他环境应在工具时限内使用尽可能长的阻塞等待。宿主工具（例如 Codex 的 `write_stdin`）收集待完成的等待命令输出，属于必要的结果收集；输出可能包含等待到期时的快照，但它不会独立读取 AGY 进度。

任务完成会结束正在执行的 `wait`，但主 agent 何时收到结果、何时开始下一轮处理，由外层运行环境决定。单靠 Bash 命令和技能中的定时说明，插件无法主动唤醒一个已经空闲的模型。主 agent 应使用环境提供的后台完成通知或较长等待，避免反复发起没有新内容的短轮询，也不安排 sleep/observe 循环或为例行汇报查询进度。

### 执行时限

任务的执行时限与 `wait` 的等待时长是两回事。worker 从初始化开始计算总运行时间，默认上限为 60 分钟；启动任务时可以用 `--timeout` 调整，最长 120 分钟。companion 也会把所选时长作为响应超时参数传给 AGY。`wait` 和 `observe` 都不会延长这项时限。

到达执行上限时，worker 会停止运行并清理相关进程。如果清理前已经收到回答文本，就交付文本并附上警告，由主 agent 判断任务是否完成；如果没有回答或回答为空，任务以 `reason=hard_timeout` 结束。AGY 的显式 TIMEOUT 状态或精确的 `ERROR` / `timeout waiting for response` 错误对应 `reason=response_timeout`；其他工具、网络、认证或配额错误保留原错误分类。已知会话 ID 时状态为 `attention`、退出码为 `5`，否则为 `error`。报告保留最后的快照、日志、原配置以及运行前和当前的工作区状态；状态列表不能识别已修改文件上的进一步内容改动，仍需查看 diff。

### 原生结果诊断

新任务会在任务状态、终态 sidecar、失败诊断包和终态 `observe` JSON（受 8 KiB 上限约束，`short_error` 留在原始日志里）的 `agy` 字段下保留 agy 自己报告的结果：`exit_code`、`status`、agy 1.4.11+ 的 `finished_reason`、agy 1.2.6+ 标准错误中最近三条有界的 `AGY_ERROR` 记录（`status`、`error_code`、`code_kind`、`retryable`、`error_id`），以及 `denied_actions`，即无人值守模式下 agy 自行拒绝的工具调用。正常无警告完成时不多输出；出现原生警告或错误时，前台调用和 `wait`/`result` 会在标准错误输出 `[agy-crew] native_result: <JSON>`。带正文的 `finished_reason`（`print_timeout`、`interrupted`、`error`）按带警告交付处理并保留中间记录；没有正文时，明确的 `print_timeout` 走 `response_timeout`/`attention`，其他明确的结束原因和结构化 API 错误（如 `DEADLINE_EXCEEDED`）优先于旧的超时或参数兼容文本匹配。agy 自行拒绝工具调用后仍可能报告 `SUCCESS`、退出码 0：有正文时会警告回答可能不完整，没有正文时报错并列出被拒绝的工具。`retryable` 只供宿主参考，不会触发自动重试。如果找不到 `agy`，或 agy 在没有结构化 API 错误的情况下拒绝了参数或输出格式，companion 会查询一次 `agy --version`，并提示如何安装或更新 agy（`agy update`，若通过软件包安装则用包管理器更新）；更新 agy-crew 不会更新 agy。

### 取消与恢复

`cancel <id>` 会先记录取消请求，等 worker 保存取消报告并将任务状态设为 `canceled` 后才返回成功。它会保留已经崩溃的任务的诊断信息，也不会仅凭保存的 PID 就向一个未经身份核实的进程发送信号。缺少取消通道的旧任务会明确报错。取消命令报错时，应检查任务和日志，不能据此认定执行已经停止。中断 `wait` 只会结束等待，不会取消后台任务。

需要继续已有会话时，使用 `continue --job <id> --prompt "..."`。它会沿用所选任务的模式、模型和权限配置，创建一个关联的新任务；同步 `ask` 运行也会登记为 `ask-...` 任务，用 `continue --job <id>` 续跑时仍在前台同步执行并登记新的 `ask-...` 任务 ID。显式指定模型或权限参数时，会覆盖继承的值。不带 ID 调用 `wait`、`result`、`observe` 和 `inspect` 时会跳过同步 `ask` 任务，优先选择最近的后台任务（仅存在 `ask` 任务时才回退到它）。旧的续跑写法（`continue --conversation <id>`、不带 `--job` 的 `continue`、`<mode> --continue`、`<mode> --conversation <id>`）已弃用，仍兼容但会在标准错误打印弃用警告并指出对应的 `continue --job <id>` 命令，将在后续版本移除。

`restart <id>` 会用原任务和配置重新开始，但不复用原会话。新任务会重新生成当前工作区的上下文。对于旧版本保存的任务规格，companion 会将其中的旧快照标记为历史信息，再追加当前上下文。

继续或重启前，应先用 `git status` 和 `git diff` 检查上一次执行留下的修改。你可以从同一 Git 工作树（worktree）的根目录或任意子目录发起恢复，任务实际执行时会回到原工作目录。`continue` 遇到未知任务 ID 或未登记的会话 ID 会报错，不会搜索其他工作树或启动 AGY。如果目标会话对应的任务仍在运行，companion 会以退出码 1 拒绝，并返回该任务的 ID 和状态；后续指令不会排队，需要先等待或取消。

恢复会创建新任务，保留原任务的最终记录，并重新获得默认 60 分钟的执行时限；也可以用 `--timeout` 指定其他时长。恢复信息提供 `requires_user_confirmation`、建议的 `suggested_timeout` 和具体续跑命令。建议超时为原时长的两倍，后台最多 120 分钟；已到上限时应缩小任务。主 agent 必须询问你是否继续或停下查看工作区，得到明确确认后才执行。companion 不会自动重试或续跑。前台 `ask` 的历史会话配置也按会话 ID 保存，不会因后续任务覆盖而丢失。

### 退出码

`wait`、`observe` 和带任务 ID 的 `status` 使用以下退出码：

| 退出码 | 含义 |
| --- | --- |
| `0` | 本次调用结束、答复已交付，状态为 `done`；不代表任务已验收 |
| `2` | 任务仍在运行，状态为 `running` |
| `3` | 任务失败或进程崩溃，状态为 `error` 或 `crashed` |
| `5` | 可续跑超时，状态为 `attention`；询问用户是否继续，确认后才恢复。`result` 对此状态也返回 5，其他状态保留原有退出行为 |
| `4` | 任务已取消，状态为 `canceled` |
| `1` | 命令本身出错，例如参数无效或任务不存在 |

### 输出与本地记录

标准输出保存任务结果，以及需要随结果展示的工作区警告。`[agy-crew]` 开头的运行信息记录模式、权限、模型、耗时、用量、会话 ID 和账号；前台运行时写入标准错误，后台运行时写入 `jobs/<id>.log`。这些信息供调用方排查问题，不属于回答正文，也不会写入 `jobs/<id>.result.md`。

仓库内的状态保存在 `<repo>/.agy-crew/`。`state.json` 记录会话和任务状态，更新时使用短事务锁；进度查询只读取状态。`config.json` 保存可选的仓库权限策略。

每个任务还有自己的执行规格、诊断日志、结果文件和最终状态文件，以及原始输出 `.events.jsonl` 和进度快照 `.progress.json`。快照通过原子替换发布，原始输出则可能保留尚未识别或格式无效的事件。旧任务即使没有活动文件，仍可读取已有状态和结果。

任务成功且没有警告时，worker 会先保存结果和元数据，再删除原始输出与进度快照。失败、取消、执行超时或带警告完成时，会保留这些中间记录。结果、诊断日志、会话元数据和 AGY 自己的会话记录都会保留。

如果查询恰好遇到文件清理，companion 会重新检查任务的最终状态：`observe` 返回状态和结果位置，`wait` 返回完整结果。`observe` 不会为了生成最终快照而读取结果正文。进程崩溃且没有结果时，诊断报告会提供任务启动记录、进程 ID、日志是否存在及其大小，以及后续检查或恢复命令，不会复制完整提示词或环境变量。

<a id="让-agy-crew-不进-git"></a>

### 避免将本地状态提交到 Git

从 0.4 起，companion 首次在仓库中创建 `.agy-crew/` 时，会检查该目录是否已被忽略。如果没有，就将它加入本地的 `.git/info/exclude`。这样既能避免误提交任务记录，也不会改动团队共享的 `.gitignore`。

## 账号池

账号池让并发任务跑在不同的 agy 账号上，并按账号、按配额池记录配额。它属于用户全局，不属于某个仓库。

**两类账号。**

- **live** 是你自己的 agy 登录（`os.homedir()`，凭据可能保存在系统凭据库中）。它永远不属于账号池：`auto` 不会选它，它不会借出凭据，也不会借用别人的。只有显式传入 `--account live`，或账号池里没有任何启用的账号时，才会使用它。因此账号池为空时，行为与 0.8.0 完全一致。
- **池账号**是以名称标识的私有 HOME 目录，位于 `~/.agy-crew/accounts/<name>/home/`，其中的 `home/.gemini/antigravity-cli/antigravity-oauth-token`（或 `antigravity-oauth-token-unified`）是 agy 以文件形式保存的令牌。名称需匹配 `^[a-z0-9][a-z0-9._-]{0,31}$`，`live` 和 `auto` 为保留名。账号的邮箱取自令牌中的 `id_token`，同一个邮箱不能重复添加。

池账号的每个 agy 进程都使用自己的 HOME（Windows 上还有 `USERPROFILE`），并带上 SSH 风格的环境变量标记（`SSH_CONNECTION`、`SSH_CLIENT`、`SSH_TTY`），让 agy 把令牌存进文件，而不是系统密钥环。live 运行沿用原有环境，不做改动。

### 命令

| 命令 | 作用 |
| --- | --- |
| `accounts list [--json]` | 以对齐的纯文本表格显示。先是名称、邮箱、状态（`ready`、`busy n`、`held`、`cooling`、`needs login`、`disabled`）和相对形式的最近使用时间（`9m ago`、`never`），以及 `PARALLEL` 列（该账号的并发运行上限），账号池为空时附一行 `live`（`your own agy login, never pooled`），提示此时运行使用你自己的 agy 登录。随后是配额表，每个账号一行：`LAST`（上次使用：`now`、`12m`、`3h`、`2d`、`-`），接着是紧贴额度的账号名，然后是 `GEMINI 5H`、`7D`、`CLAUDE 5H`、`7D`。每个窗口是 13 列的格子：5 字符的线（粗线 `━` 为剩余，每 10% 半截 `╸`，细线 `─` 为已用；不满 99.5% 时绝不画满）、剩余百分比和距重置的时间，不带小数（`━━━╸─ 71%  2h`；分钟、小时或天）；满额（或重置时间已过）的窗口只画满线 `━━━━━`，没有的窗口显示暗色 `-`。`claude` 即 `pool.json` 里的 `other` 池。终端窄于 80 列、或账号名太长以致一行放不进（不在终端时按 80 列算）时，改为账号名一行、其下每个池一行。上次刷新失败、或被中途停止的刷新没有轮到的账号，显示它最后一份有数据的快照，并在 `LAST` 位置显示该数据的时效（`3h ago`），在 `refresh` 里沉到其他账号之下、彼此保持原顺序（`refresh` 对其余账号先分组：gemini 5H 和 claude 都有数字的在前（付费），其次是没有 claude 的（只有 gemini），最后是没有 gemini 5H 的（免费：只有 gemini 7D）；每组内 gemini 剩得多的在前（取两个窗口里较紧的那个），相同再比 claude；`accounts list` 保持账号顺序）；凭据被借出的账号显示 `in use`；被交互式 `start` 占着的账号行首标 `*`，且不会被挪到下面。每个失败在表下多一行说明（`! a  expired · run accounts login a`、`! b  timeout 20s`）。颜色（设了 `NO_COLOR` 或不在终端时关闭）：50% 及以上绿色，25–49% 不着色，10–24% 黄色，低于 10% 红色，满额窗口为暗绿，次要文字为暗色。在 `accounts list` 中，如果最旧的健康快照超过十分钟，会多一行 `cached 3h ago · run agy-crew refresh`；没有快照的账号显示 `not refreshed`。最后是 `COOLDOWNS` 部分，列出每个生效的冷却的家族和 `until <time> (in <duration>)`，没有冷却时省略。`--json` 额外给出每个账号的 `parallel` 上限 |
| `accounts login <name>` | 交互式登录：添加新账号，或为已有账号重新登录。见[登录](#登录) |
| `accounts import <name> --home <dir>` | 从已有的 HOME 形态目录复制令牌（存在时一并复制 `settings.json`），例如 agy-cli-manager 的账号目录（`~/.agy-cli-manager/accounts/<name>`）。邮箱和重复检查与登录相同；不接受 live 自己的 HOME |
| `refresh [<name>...] [--all] [--json]` | 通过 `agy -p /usage` 刷新配额快照并显示配额表和 `COOLDOWNS` 部分。默认只刷新上次刷新以来用过的账号和 7 天内未刷新过的账号；`--all` 强制刷新全部账号；指定名称则只刷新指定账号。见[配额快照](#配额快照) |
| `accounts enable <name>` / `accounts disable <name>` | 让账号加入或退出自动选择。已停用的账号也不会借出凭据 |
| `accounts start-home [shared\|real]` | `start` 在哪个 HOME 里运行 agy。不带参数时显示当前值，未设置视为 `shared`。`start --real-home` / `--shared-home` 可对单次会话覆盖 |
| `accounts parallel <name> [<n>]` | 一个账号同时可以被多少个由 agent（skill）发起的任务持有。不带 `<n>` 时显示当前上限；带上时设为 1–64，未设置视为 1。修改不要求账号空闲，也不会改动令牌。交互式 `start`/`omp` 仍独占账号；凭据处于借用中时该上限不生效 |
| `accounts cooldown clear <name> [--family <f>]` | 清除该账号的冷却记录，可只清某个配额池（用其中任一家族名指定），不指定则全部清除 |
| `accounts cooldown record <name> --family <f> --retry-at <time>` | 记录一条在 agy-crew 之外观察到的额度冷却，持续到给定的 ISO 8601 时间。时间已过，或早于正在生效的冷却时，不做任何改动。`--json` 输出 `{ "cooldown": ... }`，即此后生效的冷却 |
| `accounts hold acquire <name> --pid <pid> [--family <f> [--borrow]] [--json]` / `accounts hold release <id> [--json]` | 在其他进程使用某个账号的凭据期间，让 agy-crew 不再使用它。见[外部持有](#外部持有) |
| `start [<name>] [--model <id>] [--real-home\|--shared-home] [-- <agy args>...]` | 在当前终端、当前目录下、默认在共享 home 中（也可用真正的 HOME）交互式运行 agy，使用 `<name>` 的凭据；不带账号名时使用某个有额度的空闲账号的凭据。见[交互式会话](#交互式会话) |
| `omp --use-at-my-own-risk [<name>] [--family <f>] [-- <omp args>...]` | 用一个被持有的池账号运行 omp。该参数必填：自带 omp 扩展只在本次运行期间写入 `~/.omp/agent/extensions/agy-crew-omp.ts`，omp 退出时删除。`install` 不写该文件，也不会覆盖用户放在那里的文件 |
| `accounts rename <old> <new>` | 重命名空闲账号：目录、冷却记录、配额快照和会话绑定一并迁移。账号处于租约或借用中、正在为共享会话出借凭据、或新名字已被占用或不合法时拒绝 |
| `accounts refresh-email [<name>...] [--json]` | 从各账号的令牌文件重新读取邮箱（离线；可先跑 `agy-crew refresh` 让 agy 续期令牌）并更新池记录。会报告 `updated`、`unchanged`、缺令牌、令牌里没有邮箱、或邮箱已被另一个账号占用（此时不改记录） |
| `accounts remove <name> [--yes]` | 不带 `--yes` 时只列出将被删除的内容并以 0 退出。带 `--yes` 才会删除账号目录、冷却记录、配额快照和会话绑定，并报告有多少个会话因此无法继续。账号正处于租约或借用中时会拒绝 |

`--json` 输出机器可读的结果。这些命令成功时退出码为 0，出错时为 1。它们不会创建仓库内状态，因此可以在任意目录运行。

### 登录

`accounts login <name>` 是**交互式**的：agy 会打开浏览器登录。请在你自己的终端里运行，不要交给 agent。新账号先在暂存目录（`~/.agy-crew/enroll/<随机名>/home`）中登录，通过下面的检查后才移入正式位置；重新登录则在已有账号目录中进行，并先备份令牌（账号处于租约或借用中时会拒绝）。

1. companion 先打印操作说明，再以当前终端运行 `agy --log-file <dir>/agy-crew-login.log`。看到 agy 提示符后退出 agy 即可。
2. 日志中必须出现 `Using file-based token storage`，且令牌文件必须存在，否则登录失败（新账号会删除暂存目录，重新登录会恢复备份）。
3. 邮箱与其他账号重复时失败。重新登录得到的邮箱必须与原来一致，否则失败并恢复备份。
4. 新账号的 `settings.json` 权限会在 live 的设置文件存在时从中复制。登录成功后，该账号的 `needs login` 标记随之清除。

### 为任务选择账号

`staffer`、`research`、`review`、`implement`、`ask`、`continue` 和 `restart` 都接受 `--account auto|live|<name>`。默认取环境变量 `AGY_CREW_ACCOUNT`，未设置时为 `auto`。

| 请求值 | 行为 |
| --- | --- |
| `live` | 使用你自己的登录 |
| `<name>` | 使用该账号。账号不存在、已停用或需要登录时报错。若它在该模型所属配额池上处于冷却，则报错并给出 `retry_at`，建议改用 `--account auto` 或另一个池的模型 |
| `auto` | 没有启用的池账号时用 live，否则按下面的规则挑选 |

**`auto` 的选择规则。** 候选账号必须不属于任何凭据借用、已启用、有令牌文件、没有认证错误、在该模型家族上没有生效的冷却、缓存的 Cloud Code 快照没有显示该家族所属配额池剩余为 0 且重置时间尚未到来，并且当前租约数少于它的并行上限（`accounts parallel`，默认 1）。候选账号依次按以下条件排序：

1. 当前租约最少（空闲账号优先于忙碌账号）；
2. 已知的剩余配额比例最高（取短窗口和每周窗口中较小的一个，按 5% 一档比较，额度相近的账号按最久未使用轮换；未知的排在所有已知且大于 0 的值之后）；
3. `last_used_at` 最早；
4. 添加顺序。

没有候选账号时，任务以 `quota_exhausted` 失败，并列出每个账号最早的 `retry_at`，建议使用 `--account live` 或换一个模型。如果所有可用账号都只是忙碌，则以 `busy` 失败并列出已占用的槽位。只有用 `accounts parallel <name> <n>` 把某个账号的上限提高到 1 以上，多个由 agent 发起的任务才会共用该账号；显式指定 `--account <name>` 时同样受该上限约束。凭据处于借用中时始终独占：借出方和借用方都会被跳过，上限不再放行任何任务，直到借用结束。交互式 `start`、`agy-crew omp`、外部持有和凭据借用仍然要求账号完全空闲。

选择账号和写入租约在同一次加锁更新中完成，agy 进程结束后释放。进程已经退出的租约会被自动清理。

**会话始终绑定到原来的账号。** 会话 ID 第一次出现时，会与账号建立绑定。`continue --job`、`--continue` 和 `--conversation` 使用绑定的账号；显式指定另一个账号会报错（`conversation <id> belongs to account <x>`）。账号池出现之前创建的会话视为 live。`restart` 会开启全新的会话，因此会重新选择账号。

### 模型家族、配额池与冷却

**模型家族**是去掉末尾推理强度后缀（`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）的模型 ID：`gemini-4-hydrogen-low` 属于 `gemini-4-hydrogen`。Cloud Code 把配额分成两个**配额池**：`gemini`（以 `gemini` 开头的家族）和 `other`。

任务因 agy 的配额错误失败时（`RESOURCE_EXHAUSTED`，并带有 `Individual quota reached` 或 `Weekly quota reached`），companion 会记录一条**以账号和配额池为键的冷却**（键为 `<账号>|gemini` 或 `<账号>|other`，所有 Gemini 家族共用一条）。`retry_at` 为当前时间加上解析到的 `Resets in` 时长（由 `<n>d`、`h`、`m`、`s` 片段组成，如 `2h3m`、`1d 4h`、`45s`）；无法解析时加 **60 分钟**。冷却到期后自动失效，也可以用 `accounts cooldown clear` 清除。同一账号上的其他模型家族不受影响。

随后任务按以下方式恢复，最多额外尝试 3 次：

- **还没有会话 ID，且账号由 `auto` 选出**：释放租约，另选一个账号，用同一份提示词重试（故障转移）。
- **已有会话 ID，且会话绑定在某个池账号上**：尝试凭据借用（见下文）。找到出借方时，任务带着这段提示继续："Your previous turn stopped because the account hit a quota limit. Continue the same task from where you stopped; do not repeat finished steps."
- **其他情况任务失败**，原因为 `quota_exhausted`。后台任务在已有会话 ID 时状态为 `attention`，没有时为 `error`；结果中包含 `retry_at` 和恢复说明（`continue --job <id>`，在 `<retry_at>` 之后；其他池账号空闲时会自动借用凭据）。前台任务以相同信息退出：有会话 ID 时退出码为 5，否则为 1。是否继续由调用方决定，companion 不会循环重试。

**上游 503（`upstream_unavailable`）。** agy 以 `UNAVAILABLE (code 503)` 或 `No capacity available for model ...` 放弃时（它自己已经重试约八次，大约两分钟），companion 会为该账号和模型家族记录一条 **3 分钟**的短冷却，原因为 `upstream_unavailable`，这样无论是本次运行还是之后单独的运行，下一次选择都会换一个账号。503 冷却不会缩短仍在生效的额度冷却。最多额外尝试 2 次：

- **还没有会话 ID，或者任务从新会话开始且工作区没有变化**（`ask` 恒为如此，其他模式要求 `git status` 没有新增内容），并且账号由 `auto` 选出：用原始提示词在另一个账号上开一个新会话重跑。这是重写任务，不是继续任务。
- **工作区已有改动，且会话绑定在某个池账号上**：与额度失败相同，走凭据借用继续。
- **其他情况任务失败**，原因为 `upstream_unavailable`，已有会话 ID 时退出码为 5（后台任务为 `attention`），否则为 1。恢复说明会告诉调用方：agy 还什么都没做时重新开始任务（`restart <job>`），只有工作区已经有改动时才用 `continue`。显式指定的 `--account` 不会被换到其他账号。

池账号上的**认证失败**（`401`、`403` 或 `unauthenticated`，并带有 auth、credential、login 或 token 字样）会记录该账号的认证错误。之后选择时会跳过它，`list` 显示 `needs login`，运行 `accounts login <name>` 后恢复。认证失败从不重试。

### 凭据借用

会话历史保存在所属账号的 HOME 中，但发出请求所用的凭据可以来自另一个账号。当会话绑定在池账号 B 上，而 B 在该模型家族上处于冷却时（无论是续跑开始时，还是运行中途遇到配额错误），companion 会借用空闲账号 L 的凭据：

1. 出借方 L 的选择方式与 `auto` 候选相同，此外还要求它没有任何租约，也不在其他借用中。live 永远不出借。
2. 只有当 B 没有其他运行租约时才会开始借用。此后 B 的 HOME 中存放的是 L 的令牌，所以这份被出借的凭据只支持一个任务：在借用恢复之前，B 和 L 都不会再接新任务，无论它们的 `accounts parallel` 上限是多少。
3. 在同一次加锁更新中记录借用：L 获得出借方租约，B 获得运行租约。
4. 在 B 的令牌目录中，把 B 的令牌重命名为 `.antigravity-oauth-token.agy-crew.loan-backup`（仅在令牌存在时；已存在备份则放弃借用），再把 L 的令牌复制到 B 的令牌路径。
5. agy 以 B 的 HOME 运行，因此能读到 B 的会话，而发出请求的是 L 的凭据。借用期间出现的配额冷却记在 L 名下。
6. 结束后在 `finally` 中，把 B 当前的令牌（agy 可能已经刷新过）复制回 L 的令牌路径，删除 B 的令牌，再把备份改回原名，最后移除借用记录及其租约。

**崩溃恢复。** 每次加锁更新之前都会先清理失效进程：进程已退出的租约会被丢弃，进程已退出的借用按同样的步骤恢复（出借方拿回刷新后的令牌，借用方的原始令牌也回到原位）。账号处于租约或借用中时，`accounts remove` 和 `accounts login` 会拒绝执行。

### 外部持有

agy-crew 之外的进程如果用某个池账号的凭据运行 agy（凭据副本，或直接使用该账号的 HOME），可以在使用期间持有（hold）该账号。被持有的账号不会被 `auto` 选中，也不会出借凭据；显式 `--account <name>` 指定它时在启动前报错；绑定在它上面的会话与账号处于冷却时一样，借用其他账号的凭据继续。`list` 中它显示为 `held`，`remove` 和 `login` 会拒绝它。

`accounts hold acquire <name> --pid <pid>` 在一次加锁更新中完成下面的检查，并把持有记录为一条 `role: "hold"`、属于 `<pid>` 的租约。持有在 `accounts hold release <id>` 时结束，或在 `<pid>` 退出后的下一次加锁更新中被清理。同一个 pid 再次申请时返回已有的持有。

账号是否停用、是否需要登录都不会使持有被拒绝；直接在账号 HOME 中运行 agy 的持有方应先查看 `list`。以下情况会拒绝持有：agy-crew 中没有该账号（`unknown`）；账号有任何其他租约或借用，包括其他 pid 的持有（`busy`）；给出 `--family <f>` 时，该家族正在冷却或配额快照显示已耗尽（原因取冷却的原因，通常为 `quota_exhausted`，并带 `retry_at`）。被拒绝时以 1 退出，错误信息输出到标准错误；带 `--json` 时还会在标准输出打印 `{ "refused": { "reason", "message", "retry_at"? } }`。持有成功时输出 `{ "hold": { "id", "account", "role", "pid", "started_at", ... } }`。

**借用凭据。** 在账号 HOME 中接续会话的持有方可以加上 `--borrow`（需要同时给出 `--family`）。当持有本会因额度被拒绝、且该账号没有任何租约、借用或持有时，改为像任务一样借用凭据：由一个对该家族有额度的空闲账号把令牌借入该账号的 HOME（见[凭据借用](#凭据借用)）。此时持有成功，`role` 为 `"loan"`，`lender` 为出借账号；持有方应把本次运行中的额度失败记到出借方。借来的凭据只支持这一次运行，借用结束前再次申请该账号会得到 `busy`。`accounts hold release <id>` 结束借用并放回双方的令牌；持有方先退出时，由下一次加锁更新完成。没有可出借的账号时，仍按原来的原因拒绝。

### 交互式会话

`start [<name>] [--model <id>] [--real-home|--shared-home] [-- <agy args>...]` 在当前目录、连接当前终端运行 agy，这样不用自己登录 agy 就能手动使用账号池。`--` 之后的参数原样传给 agy。`--model <id>` 也会传给 agy（只能给一次，写在 `--` 前后均可），并由它的模型家族决定哪些账号有额度；不给时使用默认模型的家族（`gemini-4-hydrogen`）。`start --help` 输出用法以及各账号的邮箱和状态。

agy 始终运行在**共享 home**（`~/.agy-crew/shared/home`）中，这个 HOME 不属于任何账号。每个池账号的对话都存在它自己的 HOME 里，所以在一个账号下开的对话无法在另一个账号下恢复；共享 home 里的对话则不论由哪个账号出借凭据都留在原处，每次会话里 `/resume` 和 `agy --continue` 都能找到。各账号自己的 HOME 留给后台任务，它们需要靠各自的 HOME 把并发任务隔开。

**真正的 home。** 共享 home 对装在你自己 HOME 里的东西是不可见的：agy 从 `~/.gemini` 加载的插件和 hook（比如会自行安装到那里的第三方插件）在其中不生效。需要它们时让 agy 跑在真正的 HOME 里：单次用 `start --real-home`，想设为默认用 `accounts start-home real`（`--shared-home` 可改回，`accounts start-home shared` 复位）。此时池账号的凭据和 project id 会放进 `~/.gemini/antigravity-cli`，原来就在那里的令牌或 project id 会先挪到 `*.agy-crew.shared-backup`，最后一个会话退出时恢复；companion 被杀掉则在下一次加锁更新时恢复。你的 `settings.json` 不会被改动，也不会复制 live 权限。该选择在第一个会话启动时确定；加入已在运行的会话的 `start` 沿用它的 HOME。对话此时存在真正的 HOME 里，不在池中。

**出借方。** 带账号名时由该账号出借凭据。账号必须存在、已启用、已登录，且没有任何租约或借用（`in use`）。该模型家族正在冷却不会拒绝，因为交互式会话可以切换模型；冷却信息会作为提示输出到标准错误。`--` 之前，账号名后面只能跟 `--model`。不带账号名时，companion 按为任务挑选出借方的规则挑一个对该家族有额度的空闲账号（已启用、已登录、没有租约、借用或持有，该家族没有冷却、配额快照也未耗尽；额度最多的优先，其次是最久未用的）；没有账号可以出借时，`start` 在启动 agy 之前就会拒绝，并列出各账号的状态。出借方的凭据和 Cloud Code 项目 ID 会复制进共享 home。agy 退出时，凭据（agy 可能已刷新过）放回该账号；如果它已变成另一个邮箱的凭据（例如在 agy 里重新登录过），则不放回。此后共享 home 不保留凭据，直到下一次会话。

**同一时间只有一份凭据。** 共享会话运行期间再执行 `start` 会加入该会话、使用同一份凭据，因为一个 HOME 只能放一份凭据；最后一个退出时凭据才放回。加入行不通时会在启动 agy 之前被拒绝：`start <name>` 指定了另一个账号，或不带账号名的 `start` 所请求的家族在当前账号上没有额度。拒绝信息会给出正在运行的会话的 pid；退出所有共享 agy 后再启动即可。`start <name>` 指定的正是当前账号时，即使它在冷却也会加入，并给出提示。交互式会话中遇到的额度错误不会记为冷却；如果担心下次又挑中同一个账号，先运行 `agy-crew refresh` 再启动。

**状态栏与额度。** agy 每次重绘状态栏时都会带上当前登录账号的额度，`start` 会把它收集起来。agy 启动时带上 `--settings`（agy 只在本次会话里把它叠加在 `settings.json` 之上），把 `statusLine` 换成 `companion/statusline.mjs`；不写任何设置文件。会话原本的状态栏（`--` 之后给的 `--settings` 优先，否则取会话 HOME 的 `settings.json`）无论是哪个工具，都照常在它后面工作：每次重绘拿到同一份数据，它的输出和退出码就是状态栏。没有配置状态栏时，agy 自带的那一行保留，叠在什么都不输出的转发入口下面。每份数据里的额度（`gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly`）会存为出借凭据账号的快照，标记 `source: "statusline"`；以下情况不存：数据里的 `email` 属于别的账号、该账号的令牌正借给别人、`/usage` 的读数不到一分钟、或一分钟内数值没有变化。agy 报的数字可能落后一轮，所以这种读数不会清除冷却，也不会在重置之前把额度错误清空的窗口填回来。重绘时最多等 300 毫秒的池锁，拿不到就这次不存。状态栏不是命令类型、或 `--settings` 读不了时不做处理；`AGY_CREW_STATUSLINE=0` 可关闭。与新账号一样，live `settings.json` 中的权限规则会复制进共享 home 一次；共享 home 存在后，`setup --apply` 也会处理它。

agy 运行期间，出借方的持有方式与以 companion 自身 pid 执行 `accounts hold acquire` 完全相同：后台任务不会使用它，它不会给任务出借凭据，令牌也不会被借用替换。`accounts list` 中显示为 `shared`。agy 退出时持有结束；companion 被强制结束时，在下一次加锁更新中清理，凭据也会在那时放回。companion 以 agy 的退出码退出。这样开启的会话不会记录在账号池中，`continue` 无法接续它们。

### 配额快照

`accounts list` 显示缓存的配额快照和当前的冷却。`agy-crew refresh` 会逐个账号让 agy 自己去查（从不并发，避免同一台机器同时查询多个 Google 账号），默认只查上次成功刷新以来用过的和 7 天内未刷新过的账号，`--all` 强制刷新全部，指定账号名则只查指定账号。账号池不会直接连 Google：

1. 读取令牌；没有访问令牌的账号直接记为错误，不会运行 agy。
2. 用该账号的环境运行 `agy -p /usage --output-format json --log-file <账号目录>/usage.log`，工作目录为它的 home（超时 20 秒）。令牌快过期时由 agy 自己续期并向服务商查询。只有日志里出现 `Using file-based token storage` 才采信这份报告；否则 agy 可能读了各 HOME 共用的系统钥匙串，那里可能是别的账号的凭据。
3. 把 `command.data.groups` 解析到 `gemini` 和 `other` 两个池（先看桶 ID 前缀 `gemini-` / `3p-`，再看分组名称），每个池各有短窗口（5h）和每周窗口，记录剩余比例和重置时间。不再记录套餐类型。
4. agy 报告需要认证时（未登录的账号会等浏览器登录，直到超时被终止）记录错误，并把该账号标记为 `needs login`。

失败的快照会记录 `error_kind`（`auth`、`no_token`、`timeout`、`launch`、`storage` 或 `bad_report`）。它不带任何池，所以任务分发不会看到过期数字，但带有 `last_good`，即最后一份有数据的快照，表格会连同它的时效一起显示。环境变量 `AGY_CREW_USAGE_TIMEOUT_MS` 可覆盖 20 秒的超时。

进度输出到标准错误，且只在终端中：一行会原地改写的状态，如 `⠋ 4/9  ksu · 2.4s`（之后追加 `retry`，以及到目前为止的失败数 `!n`）。每个账号的计时都从零重新开始，到超时的一半变黄，到 80% 变红，运行结束时整行擦除。不在终端时那里不输出任何内容，失败见表格。

账号自身的失败（`auth`、`no_token`）不会中止运行。其他类型的失败（超时、agy 启动不了、读不懂的报告）连续出现两次就会结束运行，输出 `✗ 2 timeouts in a row · stopped at 5/9 · 4 left on cache`，因为剩下的账号只会等同一个故障；没轮到的账号保留原来的快照。Ctrl+C 以同样方式结束，命令以退出码 130 退出。失败的和没轮到的账号记录在 `pool.json` 的 `quota_run.pending` 中。在这样的一轮之后 3 分钟内，不带账号名和 `--all` 的 `refresh` 只查这些账号；上一轮完整结束或间隔更久则只查上次刷新以来用过的和 7 天内未刷新过的账号（`--all` 强制查所有账号）。指定账号名时只查指定的账号，并保留仍然欠着的。

如果刷新后某个配额池的剩余量大于 0，该账号在此池内各模型家族的冷却会被清除。令牌不会被打印。整台机器同一时间只跑一个 `agy -p /usage`，无论由谁发起：每查一个账号都要先拿到池目录里的 `quota-usage.lock`，别人持有时就等它释放。持有者进程已退出、或锁已存在超过五分钟（远超任何一次 `/usage` 的耗时）时，锁会被接管。

**账号池自己获得的额度信息。** 除了 `agy-crew refresh`，还有两处会更新快照：

- 额度错误会被记下来，无论是运行时撞上的，还是通过 `accounts cooldown record` 上报的。`Individual quota reached` 不说明是哪个窗口，所以按重置时间判断：五小时以内算 5 小时窗口，更远的算周窗口。该窗口在凭据出错的那个账号的快照里记为 `{ remaining: 0, reset_at, observed_at, source: "quota_exhausted" }`（上次刷新失败时也写进它的 `last_good`）；另一个窗口保留原读数，`refreshed_at` 不变。没有 `Resets in` 的错误只记冷却。
- 走账号池且成功完成的运行，会在一个脱离的后台进程里，为发出请求的那份凭据所属账号跑一次 `agy -p /usage`：借用凭据时就是出借方，因为借用方本身已经用光。运行不会等它。账号已禁用、需要重新登录，或者运行结束后已有一次刷新拿到了数据时跳过。`/usage` 不开启对话轮次，不消耗额度。
- agy-crew 之外的进程持有的 hold（`accounts hold`）结束时也会这样刷新，无论是 `release`，还是持有进程已退出、被下一次加锁更新回收：借号 hold 刷新出借方，普通 hold 刷新被持有的账号。hold 期间该账号记录了额度冷却时不刷新，因为 `/usage` 可能会清掉一条由它看不到的限制引起的冷却；冷却和清空的窗口保持不变。`start` 会话的 hold 和后台任务的租约不走这条刷新。

`AGY_CREW_QUOTA_AFTER_USE=0` 可关闭运行和 hold 结束后的刷新。

凭据正借给运行中任务的账号会被跳过（表格里显示 `~ <name>  in use`），并保留上一次的快照：此时它的令牌文件里是出借方的凭据，查询会把出借方的配额记到借用方名下。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `AGY_CREW_ACCOUNT` | `--account` 的默认值（`auto`、`live` 或账号名） |
| `AGY_CREW_HOME` | 移动全局目录 `~/.agy-crew/`，其中包括账号池及各账号。用账号池账号运行的每个 agy（后台任务、`start`、额度刷新）都会被设上当前使用的目录，因为它的 HOME 是账号自己的或共享的 home：由它再调用的 agy-crew（例如 `start` 会话里的 skill）也能找到同一个账号池 |
| `AGY_CREW_USAGE_TIMEOUT_MS` | `refresh` 等待每次 `agy -p /usage` 的毫秒数（默认 20000） |
| `AGY_CREW_STATUSLINE` | 设为 `0` 时，`start` 启动的会话不接转发入口，也就不收集额度 |
| `AGY_CREW_QUOTA_AFTER_USE` | 设为 `0` 时，走账号池完成的运行和结束的 hold 不再刷新所用账号的额度 |
| `AGY_CREW_NO_UPDATE_CHECK` | 设为 `1` 可关闭交互式 `start` / 全屏 `inspect` 的每日 npm 更新检查 |

### 状态目录

```text
~/.agy-crew/
  pool.json                      全局账号池状态（schema 1）
  pool.json.lock                 更新 pool.json 时使用的锁
  accounts/<name>/home/          该账号的私有 HOME
    .gemini/antigravity-cli/antigravity-oauth-token[-unified]   文件形式的令牌（不会被打印）
    .gemini/antigravity-cli/settings.json             该账号的权限设置
  enroll/<随机名>/home/          首次登录期间的暂存目录
  update-check.json              每日 npm 更新检查缓存（latest、checked_at、notified_version）
```

`pool.json` 包含 `accounts`（添加顺序是最后的排序依据）、`cooldowns`（键为 `<name>|<配额池>`）、`leases`、`conversations`（会话 ID 到账号的映射）、`loans`、`quota` 快照，以及 `quota_run`（上一次 `refresh` 何时结束、还欠着哪些账号）。写入是原子的，并且加锁。文件不存在等同于空池；文件损坏会报错，不会被自动重置；`schema` 比当前版本新时会拒绝使用（`pool.json was written by a newer agy-crew`）。

### 设置与 `setup --apply`

`setup --apply` 先把权限规则写入 live 的 `~/.gemini/antigravity-cli/settings.json`，再对每个池账号的 `home/.gemini/antigravity-cli/settings.json` 执行同样的合并，并逐一报告路径。预演（dry run）也会列出这些文件。新账号登录时，会从 live 的设置文件复制权限。

### 失败原因与退出码

| 情况 | 原因与输出 | 退出码 |
| --- | --- | --- |
| `auto` 没有候选账号，或运行中遇到配额错误且没有可借用的出借方 | `quota_exhausted`，附 `retry_at`（没有候选时按账号分别列出） | 已有会话 ID 时为 5，否则为 1；后台任务相应地以 `attention` 或 `error` 结束 |
| 所有可用账号忙碌（达到并行上限或凭据借用中），或指定账号达到其上限 | `busy`，列出已占用槽位或借用状态，并提示 `accounts parallel` | 1 |
| 模型返回 503 / 没有容量，且没有账号或出借方可以继续 | `upstream_unavailable`，附 `retry_at`（最后一次 503 之后 3 分钟） | 已有会话 ID 时为 5，否则为 1；后台任务相应地以 `attention` 或 `error` 结束 |
| 池账号认证失败 | 账号标记为 `needs login`，不重试 | 按普通错误处理 |
| 显式指定的 `--account <name>` 不存在、已停用、被持有、处于冷却或需要登录 | 启动前报错并说明原因 | 1 |
| `--account` 与已绑定的会话冲突 | `conversation <id> belongs to account <x>` | 1 |
| `accounts` 子命令失败 | 错误信息输出到标准错误 | 1 |
| `pool.json` 损坏，或由更新版本的 agy-crew 写入 | 拒绝运行 | 1 |

## 疑难排查

### agy 报错，但可能已经返回了回答

遇到 `agy reported an error (status ERROR)` 时，companion 会保留 agy 的原始错误，仅在错误文本与已知情况匹配时补充提示。例如，模型 ID 无效时提示运行 `agy models`，登录过期时提示交互式运行 `agy` 重新登录。

如果 AGY 报错时已经返回回答文本，companion 会尝试交付回答，并给出 `done_with_warnings` 警告。这种情况下退出码为 `0`，回答写入标准输出，警告写入标准错误；如果没有回答且命中超时分类，已知会话时改为 `attention`（退出码 5），其他情况按失败处理。

### 终端里可以运行，agent 环境里却提示权限或认证错误

如果出现 `operation not permitted`、`bind: operation not permitted`，或突然提示 `authentication failed`，请先检查 companion 是否运行在限制命令执行的沙箱中。AGY 需要读取自己的 OAuth 凭据，并为内部语言服务绑定本机端口；这些操作可能受到宿主环境限制。只放宽工作目录的写权限，不一定能解决凭据或端口访问问题。

在遇到这类限制的环境中，应使用宿主提供的授权方式，让 companion 在能够正常运行 AGY 的权限环境中执行。启动和管理后台任务时，也要使用相同的权限环境。

### `wait` 或 `status` 提示任务崩溃

如果任务在沙箱外启动，却在另一个权限环境里收取结果，管理命令可能看不到 worker 进程，并提示 `finished with status crashed and no stored result`。请先回到任务启动时的权限环境，重新运行 `wait`、`status` 或 `result`。

如果仍然报错，再按诊断报告中的路径检查日志和进程信息。仅凭一次跨环境的查询失败，不应认定任务已经停止。

### 状态为 `SUCCESS`，但回答为空

受限任务可能遇到工具调用全部被拒绝，而 AGY 仍报告成功的情况。先检查错误提示中记录的权限来源：它可能来自本次参数、仓库策略，也可能继承自上一次会话。

需要保留受限权限时，可以通过 `setup` 配置命令允许列表。如果你允许本次任务放宽权限，应显式传入 `--unrestricted`。仅删除 `--restricted` 不一定有效，因为继续会话时仍会继承原来的配置。部分工具在非交互模式下不接受允许规则，即使运行过 `setup` 也可能不可用。

`ask` 不调用工具，因此不能用工具被拒绝解释它的空回答。`unrestricted` 任务的空回答也不能简单归因于权限；请保留诊断信息并报告问题。

### 池账号配额用尽或需要登录

池账号遇到配额错误时，companion 会记录冷却；如果还有其他账号，或有空闲账号可以出借凭据，任务会在运行内部恢复。否则任务以 `quota_exhausted` 结束，并附上 `retry_at`。遇到 503（`upstream_unavailable`）时账号冷却 3 分钟，没有改动过工作区的任务会换账号重跑；如果任务仍以 `upstream_unavailable` 结束且 agy 还什么都没做，请用 `restart <job>` 或改写提示词重新开始，不要 `continue`。认证失败不会重试：请在自己的终端里运行 `agy-crew accounts login <name>`。详见[账号池](#账号池)。

### 参数和任务被放进了同一个字符串

`unknown flag --X: the whole string … arrived as a single argument` 表示多个选项，可能连同任务正文，被引号包成了一个参数。请把选项分别传入，并用 `--prompt` 提供任务正文。具体示例见[任务正文](#任务正文)。

### 任务正文超过长度上限

`task text exceeds the 200KB inline limit` 表示传入 AGY 的任务正文太长。companion 最终仍会将完整提示词放在一个命令行参数中；`--prompt-file` 和 `--stdin` 能简化输入，却不会消除这个长度限制。

可以在任务中提供 PR 编号、分支或文件路径，让 agy 自行读取材料，避免把大段内容直接粘进任务描述。

### 工作目录与已有改动

companion 的前台和后台调用都传入 `--add-dir <repoRoot>`；非 Git 目录使用启动目录，续跑和重启也会附加原工作区。测试过的 AGY 在未显式附加目录时，即使没有 `--sandbox`，print 模式也可能进入 `~/.gemini/antigravity-cli/scratch`。仅继承 shell 的 cwd 或配置 trusted workspace 不足以附加仓库。companion 不传入 `--sandbox`。附加目录提供工作区内文件读取权限，restricted 下执行命令仍需相应允许规则。

`implement` 允许在已有修改的工作区执行。提示词会列出运行前的状态；如果任务没有明确涉及这些修改，agy 应在覆盖、清理、暂存、重置、删除或提交它们之前询问用户，也不应擅自将它们加入推送或 PR。

如果 `research` 或 `review` 返回 `agy modified the working tree during this review`，请查看报告列出的路径，确认哪些变化由本次任务引入，再决定是否撤销。处理时应保留原有的用户改动。

### 项目权限和工作区规则

如果某条 agy 项目权限规则似乎没有生效，请在交互模式中确认设置。项目级设置文件的路径和配置流程仍未由本项目验证，详见[项目级权限](#进阶项目级权限)。

AGY 会读取工作区中的 `AGENTS.md`、`GEMINI.md` 和 `.agents/rules/*.md`。这些文件也会影响委派任务，出现与预期不一致的行为时，应一并检查。

以下各迁移章节是继承自 agy-staff 的历史记录，其中的 `/agy:` 写法属于上游插件；在 agy-crew 中，同样的角色按[模式与默认值](#模式与默认值)中的方式调用。

## 从 0.1 迁移

0.2 调整了权限配置的名称和默认值，并移除了旧版用于指定审查对象及执行方式的参数。

| 0.1 写法或行为 | 迁移后的写法或行为 | 说明 |
| --- | --- | --- |
| `research`、`review` 默认使用 strict | `research`、`review`、`implement` 默认使用 `unrestricted` | 新任务不再依赖预先运行 `setup`；`ask` 仍不使用工具 |
| `--strict` | `--restricted` | 旧名作为兼容别名保留，并在标准错误中给出弃用提示 |
| `--loose` | `--unrestricted` | 与原参数含义一致，旧名会提示弃用 |
| 输出中的 `strict`、`loose` | `restricted`、`unrestricted` | 运行信息中的 `profile` 字段使用新名称 |
| `--diff-file <path>` | `review --prompt "Review the patch at /tmp/change.patch"` | 在任务正文中指定补丁 |
| `--pr <num>` | `review --prompt "Review PR #730"` | 在任务正文中指定 PR |
| `--target <ref>` | `review --prompt "Review changes against master"` | 在任务正文中指定比较对象 |
| `--background`、`--wait` | 按模式采用固定执行方式 | `ask` 同步返回答案，其余工具模式返回任务 ID |

已移除的参数会报错并给出替代写法。权限别名虽然仍可兼容，新的命令和脚本应使用 `--restricted` 与 `--unrestricted`。

## 从 0.3 迁移

0.4 将原先的命令和技能两层入口合并为角色技能，并新增 `staffer`。后台管理仍由 companion 执行，用户通过自然语言请求 `jobs` 技能处理即可。

| 0.3 入口 | 0.4 入口 | 说明 |
| --- | --- | --- |
| `/agy:research` + `/agy:agy-research` | `/agy:researcher` | 每种角色保留一个技能入口 |
| `/agy:review` + `/agy:agy-review` | `/agy:reviewer` | 支持代码审查和方案、决策审查 |
| `/agy:implement` + `/agy:agy-implement` | `/agy:implementer` | 使用角色名称作为入口 |
| `/agy:ask` + `/agy:agy-ask` | `/agy:ask` | 名称不变，入口合并 |
| 无对应角色 | `/agy:staffer` | 新增通用任务角色 |
| `/agy:status`、`/agy:wait`、`/agy:result`、`/agy:cancel`、`/agy:continue`、`/agy:setup` | `jobs` 技能 | 直接说明要查看、等待、取消或继续哪个任务；companion 子命令保持不变 |
| 手动设置 `.git/info/exclude` | 首次运行时自动设置 | 本地状态目录会自动加入忽略规则 |

## 从 0.4.4 迁移（破坏性变更）

0.4.5 要求任务正文通过明确的来源传入，不再接受直接放在命令后的位置参数。这样，companion 就可以保留 shell 的参数边界，避免把任务里形似选项的文本重新解释为命令参数。

| 旧写法 | 新写法 |
| --- | --- |
| `ask "question"` | `ask --prompt "question"` |
| `review "Review PR #730"` | `review --prompt "Review PR #730"` |
| `review "--restricted Review PR #730"` | `review --restricted --prompt "Review PR #730"` |

旧的位置参数正文会直接报错，`--prompt-file` 和 `--stdin` 仍然可用。管理命令中的位置参数是任务 ID 或其他取值，不受这项变化影响，例如 `wait <id> --timeout 30s` 仍按原方式执行。

## 默认模型换到 Gemini 4

Google 已经退役 Gemini 3.x Flash 和 3.1 Pro。各角色的默认模型改为所有套餐都有的 Gemini 4 Hydrogen，推理强度不变：`ask` 为 low，`staffer` 和 `reviewer` 为 medium，`researcher` 和 `implementer` 为 high。`--effort` 新增 `xhigh`；`--model` 接受 `hydrogen`、`neon`、`carbon` 别名，`flash` 和 `pro` 别名已移除。

如果 agy 因为账号套餐里没有某个模型而拒绝运行，自动选中的池账号会在一天内不再被选来跑这个模型家族（记录在 `pool.json` 的 `model_misses`），任务换下一个账号继续。agy 在发送请求前就会拒绝，所以不消耗额度。指定账号、已绑定账号的会话，或者池里没有其他账号可换时，companion 会报告 agy 的错误，用该账号自己的环境查询 `agy models` 列出它能用的模型，并推荐最接近的一个（优先相同推理强度）。companion 不会自行改用别的模型。

## 从 0.4.5 迁移

0.5.0 将各角色的默认模型，以及 `flash` 别名和 `--effort` 简写，从 Gemini 3.7 Flash 调整为 Gemini 3.8 Flash。推理强度保持不变：`ask` 为 low，`staffer` 和 `reviewer` 为 medium，`researcher` 和 `implementer` 为 high。


## Windows 支持

Windows 为尽力支持，由 CI 的 `Tests (Windows)` 任务覆盖，尚未在真实的 Windows `agy` 安装上验证。子进程均以 `windowsHide: true` 启动，避免后台执行期间弹出控制台窗口。任务取消与进程清理通过 PowerShell（`Get-CimInstance Win32_Process`，`CreationDate` 使用往返精度）发现子孙进程，并逐个终止已确认身份的成员；组长进程使用 `taskkill /PID <pid> /F`，不再使用 `/T`。父子链接只有在子进程创建时间晚于父进程时才被采信：Windows 会在 `ParentProcessId` 中保留已退出父进程的 PID，该 PID 被复用后，一个无关的孤儿进程（通常是另一个任务的后台 worker）否则会被误认为子孙而被杀掉。状态锁针对 Windows 目录与标记文件的重命名和删除瞬态错误（`EPERM`/`EBUSY`/`EACCES`）进行了自动重试。

## OpenCode

`opencode.mjs` 是无额外依赖的 OpenCode V1 插件，使用 config hook 注册技能，已在 1.18.34 验证。运行 `opencode plugin 'agy-crew@git+https://github.com/pStrikeZ/agy-crew.git' --global` 安装完整包，重启后运行 `/agy-crew-ask reply with OK`。companion 需要 Node.js 以及 PATH 中已完成登录的 `agy`。此适配器不覆盖 OpenCode V2。

原生安装器会在 OpenCode 配置的 `plugin` 数组中添加包条目，等价配置为：

```json
{
  "plugin": ["agy-crew@git+https://github.com/pStrikeZ/agy-crew.git"]
}
```

插件将包内 `opencode-skills/` 的绝对路径追加到 `skills.paths`，保留已有路径并避免重复注册。OpenCode 会发现八个带品牌前缀的技能，并提供同名原生斜杠命令：`/agy-crew-ask`、`/agy-crew-staffer`、`/agy-crew-researcher`、`/agy-crew-reviewer`、`/agy-crew-implementer`、`/agy-crew-jobs`、`/agy-crew-accounts` 和 `/agy-crew-lead`。无需额外命令包装，已有 OpenCode 技能权限仍然适用。

`npm run generate:opencode` 从唯一方法源 `skills/` 生成入口，复制所有资源、改写调用方式与相对路径，并附上与 Pi 相同的主环境兼容说明。companion 与提示词模板继续共用。请安装完整包；单独复制插件文件会缺失相对路径引用的资源。

本地开发时运行 `opencode plugin /absolute/path/to/checkout --global`，修改源文件后运行 `npm run generate:skills` 并重启 OpenCode；本地安装直接读取检出目录。Git 安装按完整包规格缓存，仅重启或对相同规格使用 `--force` 不会刷新缓存。升级时选择新的标签或提交，运行 `opencode plugin 'agy-crew@git+https://github.com/pStrikeZ/agy-crew.git#<tag-or-commit>' --global --force`，然后重启。所选引用必须包含此适配器。`--force` 替换配置中的插件条目，变更引用则提供新的缓存键。

## 安装命令

`agy-crew install` 是通过终端安装技能的方式：先把技能渲染成一份共享的 bundle，再把它链接到检测到的每个 harness，而不是让每个 harness 各自维护一份插件缓存。前提：Node.js 20+，且 PATH 中有可用的 `agy`（用 `agy --version` 确认）。

```bash
npm install -g agy-crew
agy-crew install
```

从检出目录安装：`git clone https://github.com/pStrikeZ/agy-crew && cd agy-crew && npm link`，再运行 `agy-crew install`。此时技能直接从检出目录运行，`git pull` 后立即生效；拉取之后请重新运行 `agy-crew install` 以刷新 bundle。

### 命令与参数

| 命令 | 作用 |
|---|---|
| `agy-crew install` | 根据配置目录检测已有的 harness，并逐个安装 |
| `agy-crew install --hosts claude,codex,omp,opencode,dsh` | 使用显式列表，不自动检测 |
| `agy-crew install --all` | 安装到所有受支持的 host |
| `agy-crew install --no-completion` | 跳过下面的 shell 补全设置 |
| `agy-crew install --dry-run` | 只打印计划，不写入任何内容 |
| `agy-crew install --status` | 显示各 host 的链接状态和 bundle |
| `agy-crew install --json` | 输出机器可读结果（可与以上任一参数组合） |
| `agy-crew uninstall [--hosts …\|--all]` | 只移除安装器自己创建的链接 |
| `agy-crew completion <bash\|zsh\|fish\|powershell>` | 打印 tab 补全脚本（`source <(agy-crew completion bash)`，zsh/fish 同理；PowerShell 用 `agy-crew completion powershell \| Out-String \| Invoke-Expression`）。补全命令、参数、参数值（模型、effort、host）、账号名和任务 id；shell 通过隐藏命令 `agy-crew __complete <words…>` 取候选 |

`install` 不再写入 omp 扩展 loader。`agy-crew omp --use-at-my-own-risk` 会为单次运行写入 `~/.omp/agent/extensions/agy-crew-omp.ts`，omp 退出时删除。该路径上的非本工具文件绝不会被覆盖：命令会拒绝启动，直到用户把它移走。`install` 和 `uninstall` 会移除 0.9.14 及更早版本留下的受管 loader。

### 支持的 host

| Host（`--hosts` 标识） | 技能目录 |
|---|---|
| Claude Code（`claude`） | `~/.claude/skills` |
| Codex（`codex`） | `~/.agents/skills` |
| Oh My Pi（`omp`） | `~/.omp/agent/skills` |
| OpenCode（`opencode`） | `~/.config/opencode/skills` |
| DeepSeek Harness（`dsh`） | `~/.dsh/skills` |
| agy 的共享 home（`shared`） | `~/.agy-crew/shared/home/.agents/skills`（默认安装总会包含它；`--hosts shared` 可单独选它） |

`install` 不覆盖 Pi；Pi 请使用其软件包方式（`pi install git:github.com/pStrikeZ/agy-crew`）。

### Shell 补全

`install` 还会设置 tab 补全（`--no-completion` 可跳过）。脚本写在 `~/.agy-crew/completions/`，每次安装都会刷新。bash（`~/.bashrc`）和 zsh（`$ZDOTDIR/.zshrc` 或 `~/.zshrc`）会追加一段位于 `# >>> agy-crew completion >>>` 与 `# <<< agy-crew completion <<<` 之间的块，用来 source 该脚本；rc 文件其余内容绝不改动，重复安装只替换这一段。fish 则写 `~/.config/fish/completions/agy-crew.fish`（带托管标记；你自己写的同名文件不会被覆盖，只报告冲突）。某个 shell 在其 rc 文件（fish 为配置目录）存在或它是登录 shell（`$SHELL`）时才会设置。rc 里还没有 `compinit` 时，zsh 的脚本会自己调用。`uninstall` 在移除最后一个技能链接时一并移除这些块和文件。完成后新开一个 shell 即可。

PowerShell 同样是在当前用户的 profile（`$PROFILE`）里写入一段带标记的块，用来加载 `~/.agy-crew/completions/agy-crew.ps1`；脚本注册的是原生参数补全器。Windows 上 PowerShell 7（`pwsh`）和 Windows PowerShell 5.1（`powershell`）只要存在就都会设置，profile 路径由各自的 PowerShell 给出，所以"文档"文件夹被重定向也没问题。其他系统上，`~/.config/powershell` 存在或登录 shell 是 `pwsh` 时才设置。有两种情况只报告、不改动：执行策略是 `Restricted` 或 `AllSigned`（此时 profile 每次启动都会加载失败；先运行 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` 再重新安装），以及现有 profile 不是 UTF-8（请自己把上面那行 `Invoke-Expression` 加进去）。`cmd.exe` 没有可编程补全，因此不支持。

### 工作方式

技能只渲染一次，写入 `~/.agy-crew/bundles/<version>-<digest>/`，其中 companion 路径为绝对路径。每个 harness 为每个角色得到一个目录链接（`agy-crew-<persona>`，例如 `agy-crew-staffer`），指向该 bundle；在 Windows 上链接是 junction，不需要提权。全局目录 `~/.agy-crew/` 可通过环境变量 `AGY_CREW_HOME` 改到其他位置。

用户级技能在所有 harness 中都以 `/agy-crew-staffer` 的形式调用（Codex 中显示为 `$agy-crew-staffer`）。安装后重启 harness 或开启新会话；用 `/agy-crew-ask reply with OK` 做一次验证。`ask` 角色不调用工具，不需要权限配置。

### 冲突策略

技能目录中任何不是安装器创建的内容都视为用户内容，绝不覆盖。出现任何冲突时，整次运行会在写入之前中止（全有或全无），并打印相关路径和处理办法。`uninstall` 同样只移除它自己创建的链接。

### 与 agy-staff 互斥

agy-crew 与上游 [agy-staff](https://github.com/keli-wen/agy-staff) 不能安装在同一台机器上：技能会在 agent 面前出现两次，两个 companion 也会写入同一份仓库状态。发现 agy-staff 时，`agy-crew install` 会拒绝运行，并说明如何移除：

- **Claude Code** —— `claude plugin uninstall agy@agy-staff`
- **Codex** —— 移除 agy-staff 插件，然后重启 Codex
- **OpenCode** —— 从 `opencode.json` 的 `plugin` 数组中删除 `agy-staff@…` 条目
- **Pi** —— 卸载 agy-staff 软件包
- **任意 harness** —— 删除技能目录中上游的扁平技能（`agy-ask`、`agy-jobs` 等）

以后想换回上游，请先运行 `agy-crew uninstall --all`。

### 权限配置

`setup` 仍然修改全局的 `~/.gemini/antigravity-cli/settings.json`；从 0.9.0 起，`setup --apply` 还会对每个池账号自己的 `settings.json` 做同样的权限合并（见[设置与 `setup --apply`](#设置与-setup---apply)）。按仓库保存的策略文件是 `.agy-crew/config.json`。

## 升级

Claude Code 和 Codex 按版本号缓存插件，例如 `cache/agy-crew/agy-crew/0.9.15`。缓存是否需要更新取决于版本号，而不是仓库的最新提交。因此，准备发布时需要同步更新两个插件 manifest 和 `package.json` 中的版本。

### 终端命令（`agy-crew install`）

用 npm 安装时，运行 `npm install -g agy-crew@latest`，然后运行 `agy-crew install`，生成新的 bundle 并重新链接，再重启 harness。使用检出目录时，`git pull` 会立即更新源码，运行 `agy-crew install` 以刷新 bundle。详见[安装命令](#安装命令)。

### Claude Code

先运行 `claude plugin marketplace update agy-crew` 更新插件市场的本地仓库，再运行 `claude plugin update agy-crew@agy-crew` 更新已安装的副本，最后重启 Claude Code。

如果版本号没有变化，`update` 可能仍判断为最新版本，保留旧提交。此时可以运行 `claude plugin uninstall agy-crew@agy-crew && claude plugin install agy-crew@agy-crew` 重新安装，再重启。单独执行 `install` 不会覆盖已经安装的插件。

确认实际安装的提交时，可以查看 `~/.claude/plugins/installed_plugins.json` 中的 `gitCommitSha`，并与 `git -C ~/.claude/plugins/marketplaces/agy-crew log -1` 的结果比较。

### Codex

发布新版本后，运行 `codex plugin marketplace upgrade` 更新插件市场，再按安装流程更新插件并重启应用。必要时也可以移除并重新添加插件市场条目。若仍然出现旧行为，应先确认插件版本和当前会话加载的副本。

### OpenCode

使用带新 Git 标签或提交的原生插件安装命令，加上 `--force`，然后重启；详见 [OpenCode](#opencode)。

### Pi

Pi 的 Git 安装跟随所配置的分支或引用，本地路径安装则直接读取检出目录。没有固定版本的 Git 安装可以运行 `pi update --extension git:github.com/pStrikeZ/agy-crew`，然后在 Pi 中执行 `/reload`。

用户交互运行 `agy-crew start`、全屏 `agy-crew inspect`、`agy-crew refresh`，或查看 `accounts list` 表格时，每 24 小时最多查询一次 npm registry；发现新版本会打印一行提示。候选调用必须 stdin 和 stdout 都是 TTY，且环境中没有已知的 coding harness 标记；skill 发起的命令因此完全跳过检查。详见上方的 `AGY_CREW_NO_UPDATE_CHECK`。

本地开发时，在检出目录运行 `npm run generate:pi`，再执行 `/reload` 即可加载技能修改，无需先推送到远端。

## 仓库结构

`skills/` 是角色技能的源文件，`pi-skills/` 和 `opencode-skills/` 是为对应环境生成的入口。它们共用 `templates/` 中的提示词和 `companion/` 中的运行逻辑。

```text
companion/agy-companion.mjs    命令入口、模式选择、任务管理与 setup
companion/identity.mjs         产品标识常量（名称、前缀、状态目录、AGY_CREW_HOME）
companion/install.mjs          `agy-crew install` / `uninstall` 背后的跨 harness 安装器
companion/accounts.mjs         `accounts` 子命令
companion/pool/                账号池：状态、选择、借用、配额、结果分类与隔离环境
companion/stream-worker.mjs    AGY 流式执行、进程清理与执行时限
companion/observation.mjs      事件解析、进度快照与输出长度限制
companion/state-lock.mjs       状态更新与锁回收
companion/update-check.mjs     交互式 `start` / `inspect` 的每日 npm 更新检查
skills/                       角色技能与 jobs 管理技能，以及按需加载的参考文件
pi-skills/                    自动生成的 Pi 入口与参考文件，不应手动编辑
templates/                    共享提示词模板与宿主兼容说明
opencode-skills/              自动生成的 OpenCode 入口与参考文件，不应手动编辑
opencode.mjs                  OpenCode V1 包入口，注册包内技能
scripts/generate-skills.mjs   生成 Pi/OpenCode 技能并检查一致性
.claude-plugin/               Claude Code 插件与插件市场配置
.codex-plugin/plugin.json     Codex 插件配置
.agents/plugins/              Codex 插件市场配置
package.json                  Pi 包配置、OpenCode 入口、npm 打包范围与验证命令
tests/                        离线回归测试，以及单独启用的集成测试
assets/                       图片、徽标与徽章
docs/                         参考手册、安装说明和发布记录
```
