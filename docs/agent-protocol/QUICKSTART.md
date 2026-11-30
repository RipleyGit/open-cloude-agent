# Quick Start: 在新项目中应用 Agent 协议

从零开始在一个新项目中建立 agent-guided development 的完整流程。

## 前置条件

- 项目已有基本的目录结构（至少能区分出 2-3 个不同职责的代码区）
- 有构建工具和 package manager（npm/yarn/pip/cargo/maven 等）
- 已安装 git

## 第一步：识别你的 zones（15 分钟）

Zones 是有**不同架构规则**的代码区域。不要按技术栈分，要按**规则是否相同**分。

### 典型场景

**场景 1：全栈 Web 项目**
```
my-app/
├── frontend/     ← Zone A: React/Vue/Svelte
├── backend/      ← Zone B: Express/FastAPI/Spring
└── shared/       ← 共享类型（不是 zone，两边都能用）
```

**场景 2：Monorepo**
```
packages/
├── core/         ← Zone A: 核心库（纯函数，无 UI）
├── web/          ← Zone B: Web UI（能用 DOM API）
└── mobile/       ← Zone C: React Native（不能用 DOM）
```

**场景 3：ML Pipeline**
```
project/
├── training/     ← Zone A: PyTorch/TensorFlow 训练脚本
├── serving/      ← Zone B: FastAPI 推理服务
└── data/         ← Zone C: 数据清洗/ETL
```

**场景 4：单体前端项目（只有一个目录）**
```
src/
├── features/     ← 所有业务逻辑
└── shared/       ← 共享代码
```
→ **这也算一个 zone**！一个 zone 总比没有规则好。

### 判断标准

问自己三个问题：

1. **这两个目录的模块边界规则一样吗？**  
   - 例：前端用 barrel export，后端用 named export → **不同 zone**
   - 例：都是 Python，都用相对导入 → **同一 zone**

2. **它们的共享代码放置规则一样吗？**  
   - 例：前端 shared 有 UI 组件，后端 shared 没有 → **不同 zone**
   - 例：都只放 types 和 utils → **同一 zone**

3. **导入路径别名一样吗？**  
   - 例：前端用 `@/`，后端也用 `@/` 但指向不同根目录 → **不同 zone**
   - 例：都没别名，都用相对路径 → **同一 zone**

**如果三个问题都答"一样"，就是同一个 zone。**

### 输出

在纸上或文本编辑器写下：

```
Zone A: frontend/src/
  - 模块边界：barrel-only
  - 共享代码：src/shared/ (包含 UI 组件)
  - 路径别名：@/

Zone B: server/
  - 模块边界：barrel-only
  - 共享代码：server/shared/ (只有 types/utils)
  - 路径别名：@/ → server/
```

---

## 第二步：创建 AGENTS.md（10 分钟）

在项目根目录创建 `AGENTS.md`：

```bash
cd your-project
touch AGENTS.md
```

**模板（直接复制，替换尖括号内容）：**

```markdown
# Repository guidance

## Frontend code

For every task that creates, modifies, refactors, or reviews code under
`<frontend-dir>/`, load and follow `$frontend-standards` from
`.agents/skills/frontend-standards/SKILL.md`.
Apply it only to frontend code; do not impose those rules on backend code.

## Backend code

For every task that creates, modifies, refactors, or reviews code under
`<backend-dir>/`, load and follow `$backend-standards` from
`.agents/skills/backend-standards/SKILL.md`.
Apply it only to backend code; do not impose those rules on frontend code.
```

**示例（全栈 TypeScript 项目）：**

```markdown
# Repository guidance

## Frontend code

For every task that creates, modifies, refactors, or reviews code under
`src/`, load and follow `$frontend-standards` from
`.agents/skills/frontend-standards/SKILL.md`.
Apply it only to frontend code; do not impose those rules on backend code.

## Backend code

For every task that creates, modifies, refactors, or reviews code under
`server/`, load and follow `$backend-standards` from
`.agents/skills/backend-standards/SKILL.md`.
Apply it only to backend code; do not impose those rules on frontend code.
```

**示例（单 zone Python 项目）：**

```markdown
# Repository guidance

## Application code

For every task that creates, modifies, refactors, or reviews code under
`src/`, load and follow `$app-standards` from
`.agents/skills/app-standards/SKILL.md`.
```

---

## 第三步：写第一个 skill 文件（1 小时）

先只做一个 zone，另一个 zone 可以之后再补。

### 3.1 创建目录结构

```bash
mkdir -p .agents/skills/frontend-standards
touch .agents/skills/frontend-standards/SKILL.md
```

### 3.2 填充 SKILL.md

**最小模板（适合刚起步的项目）：**

```markdown
---
name: frontend-standards
description: Architecture rules for frontend code under src/
---

# Frontend Module Standards

## Directory layout

```
src/
├── features/              # Feature modules
│   └── <feature-name>/
│       ├── index.ts       # Barrel — the ONLY public API
│       ├── components/    # Feature-local components
│       ├── hooks/         # Feature-local hooks
│       └── tests/         # Co-located tests
└── shared/                # Shared code
    ├── components/        # Shared UI components
    ├── hooks/             # Shared hooks
    ├── types.ts           # Shared types
    ├── utils.ts           # Shared utilities
    └── constants.ts       # Shared constants
```

## Placement rules

A definition's location is determined by **how many modules consume it**:

| Consumers | Location | Example |
|---|---|---|
| 1 (same feature) | Keep it in the consuming file | A helper only used in `UserProfile.tsx` |
| 1 (same feature, file too large) | Move to a sibling file in the same feature | `features/auth/formatters.ts` |
| ≥2 features | `shared/<category>.ts` | A `formatDate()` used in 3 features → `shared/utils.ts` |

### Shared categories

| Category | File | What goes here |
|---|---|---|
| Types | `shared/types.ts` | Data shapes used across features |
| Utilities | `shared/utils.ts` | Pure functions used across features |
| Constants | `shared/constants.ts` | Config values, enums, magic numbers |
| UI Components | `shared/components/` | Reusable UI (Button, Modal, etc.) |
| Hooks | `shared/hooks/` | Reusable React hooks |

## Boundary rules

1. Cross-feature imports MUST go through the target feature's `index.ts`.
2. Never import another feature's internal files (components, hooks, etc.).
3. All imports MUST use the `@/` path alias. Relative imports (`../`) are forbidden.

## Prohibitions

Do NOT create:
- Feature-local `types.ts` (use `shared/types.ts`)
- Feature-local `utils.ts` (use descriptive names or `shared/utils.ts`)
- Feature-local `constants.ts` (use `shared/constants.ts`)
- Barrel files that re-export everything (`export * from`)

## Verification

Before finishing a task:
1. Confirm all cross-feature imports use `index.ts` barrels
2. Confirm shared definitions follow the "1 vs ≥2" placement rule
3. Run `npm run lint` and `npm run typecheck`
```

**如果你的项目不用 TypeScript，替换成：**
- Python: `__init__.py` 代替 `index.ts`，`from package import symbol` 代替 `@/`
- Java: package-private 类代替 barrel，`com.company.project` 代替 `@/`
- Go: internal package 代替 barrel

---

## 第四步：配置 lint 强制执行（2 小时）

这是最关键的一步。没有 lint，规则就是摆设。

### 4.1 选择工具

| 语言/栈 | 推荐工具 | 能检查什么 |
|---|---|---|
| TypeScript/JavaScript | `eslint-plugin-boundaries` + `@typescript-eslint` | barrel-only, 相对路径禁用, type-only imports |
| Python | `import-linter` | 模块边界，禁止循环依赖 |
| Java | ArchUnit | 包边界，命名约定 |
| Go | `go mod graph` + custom script | internal package 边界 |
| Rust | Clippy + custom lint | pub/pub(crate) 边界 |

我们以 **TypeScript 项目**为例（最常见）。

### 4.2 安装依赖

```bash
npm install --save-dev \
  eslint \
  @typescript-eslint/eslint-plugin \
  @typescript-eslint/parser \
  eslint-plugin-boundaries \
  eslint-import-resolver-typescript
```

### 4.3 创建 `.eslintrc.json`

```json
{
  "parser": "@typescript-eslint/parser",
  "parserOptions": {
    "project": "./tsconfig.json"
  },
  "plugins": [
    "@typescript-eslint",
    "boundaries"
  ],
  "settings": {
    "import/resolver": {
      "typescript": {
        "project": "./tsconfig.json"
      }
    },
    "boundaries/include": ["src/**/*.ts", "src/**/*.tsx"],
    "boundaries/elements": [
      {
        "type": "shared",
        "pattern": "src/shared/*",
        "mode": "file"
      },
      {
        "type": "feature",
        "pattern": "src/features/*",
        "mode": "folder",
        "capture": ["featureName"]
      }
    ]
  },
  "rules": {
    // 架构规则 — error 级别（阻断提交）
    "boundaries/no-unknown": "error",
    "boundaries/element-types": [
      "error",
      {
        "default": "allow",
        "rules": [
          {
            "from": ["feature"],
            "to": ["feature"],
            "disallow": ["*"],
            "message": "Cross-feature imports must go through the barrel file (index.ts)"
          },
          {
            "from": ["feature"],
            "to": ["feature"],
            "allow": [["featureName"], "index"]
          }
        ]
      }
    ],
    "no-restricted-imports": [
      "error",
      {
        "patterns": [
          {
            "regex": "^\\.{1,2}/",
            "message": "Use the @/ path alias instead of relative imports"
          }
        ]
      }
    ],
    "@typescript-eslint/consistent-type-imports": [
      "error",
      { "prefer": "type-imports" }
    ],

    // 质量规则 — warn 级别（可见但不阻断）
    "@typescript-eslint/no-unused-vars": "warn",
    "@typescript-eslint/no-explicit-any": "warn"
  }
}
```

### 4.4 测试 lint 是否生效

创建一个违规文件测试：

```bash
# 创建测试违规
cat > src/features/auth/__test_violation.ts << 'EOF'
import { Button } from '../common/Button'; // 违规：相对路径
export const test = Button;
EOF

# 运行 lint
npx eslint src/features/auth/__test_violation.ts

# 应该报错：
# error  Use the @/ path alias instead of relative imports

# 删除测试文件
rm src/features/auth/__test_violation.ts
```

### 4.5 修复现有代码

```bash
# 自动修复能修的
npx eslint src/ --fix

# 手动修复剩下的
npx eslint src/
```

---

## 第五步：配置 Git Hooks（30 分钟）

让 lint 在提交时自动运行。

### 5.1 安装 husky + lint-staged

```bash
npm install --save-dev husky lint-staged
npx husky init
```

### 5.2 配置 lint-staged

在 `package.json` 添加：

```json
{
  "lint-staged": {
    "src/**/*.{ts,tsx}": ["eslint --fix"],
    "server/**/*.{ts,js}": ["eslint --fix"]
  }
}
```

### 5.3 配置 pre-commit hook

```bash
echo "npx lint-staged" > .husky/pre-commit
chmod +x .husky/pre-commit
```

### 5.4 测试 hook

```bash
# 创建一个违规文件
cat > src/features/auth/bad.ts << 'EOF'
import { X } from '../other/file'; // 相对路径
EOF

git add src/features/auth/bad.ts
git commit -m "test"

# 应该被拦住：
# ✖ eslint --fix:
# error  Use the @/ path alias

rm src/features/auth/bad.ts
```

---

## 第六步：配置 Commit 格式检查（20 分钟）

### 6.1 安装 commitlint

```bash
npm install --save-dev @commitlint/cli @commitlint/config-conventional
```

### 6.2 创建配置文件

```bash
cat > commitlint.config.js << 'EOF'
module.exports = {
  extends: ['@commitlint/config-conventional'],
};
EOF
```

### 6.3 配置 commit-msg hook

```bash
echo 'npx commitlint --edit "$1"' > .husky/commit-msg
chmod +x .husky/commit-msg
```

### 6.4 测试

```bash
# 错误的提交信息
git commit --allow-empty -m "bad message"
# ✖ subject may not be empty
# ✖ type may not be empty

# 正确的提交信息
git commit --allow-empty -m "feat: add user authentication"
# ✓ 通过
```

---

## 第七步：让 AI Agent 读取规则（5 分钟）

现在你的项目已经有了：
- ✅ AGENTS.md（路由）
- ✅ .agents/skills/frontend-standards/SKILL.md（规则）
- ✅ .eslintrc.json（强制执行）
- ✅ Git hooks（提交拦截）

最后一步：告诉 AI agent 这些规则的存在。

### 使用 Claude Code

在项目根目录运行 Claude Code，它会**自动读取** `AGENTS.md`。

测试一下：

```
你: 我想在 src/features/auth 下新增一个 login 函数，它需要调用 API

Claude: 我会按照 frontend-standards 规则...
（读取 .agents/skills/frontend-standards/SKILL.md）
```

### 使用其他 AI IDE

- **Cursor**: 在项目根目录新建 `.cursorrules` 文件：
  ```
  Always read AGENTS.md before starting any code task.
  ```

- **GitHub Copilot Workspace**: 在项目根目录新建 `.github/copilot-instructions.md`：
  ```
  Read AGENTS.md and follow the skill files it references.
  ```

---

## 第八步：验证整个流程（30 分钟）

### 测试 1: Agent 是否遵守规则

让 AI 完成一个任务：

```
请在 src/features/user-profile 下创建一个 UserAvatar 组件
```

检查生成的代码：
- ✅ 文件在 `src/features/user-profile/components/UserAvatar.tsx`
- ✅ 导出在 `src/features/user-profile/index.ts`
- ✅ 如果用了共享类型，导入是 `import type { User } from '@/shared/types'`
- ✅ 如果用了共享工具，是 `import { formatDate } from '@/shared/utils'`

### 测试 2: Lint 是否拦住违规

手动破坏一个文件：

```ts
// src/features/auth/LoginForm.tsx
import { Button } from '../user-profile/components/Button'; // 违规
```

运行 lint：

```bash
npx eslint src/features/auth/LoginForm.tsx

# 应该报错：
# error  Cross-feature imports must go through the barrel file
```

### 测试 3: Git hook 是否生效

```bash
git add .
git commit -m "add feature"  # 错误格式

# 应该被拦住：
# ✖ type may not be empty

git commit -m "feat: add user profile feature"  # 正确格式
# ✓ 通过
```

---

## 后续优化（可选）

### 1. 添加第二个 zone

现在只做了 frontend，可以补充 backend：

```bash
mkdir -p .agents/skills/backend-standards
cp .agents/skills/frontend-standards/SKILL.md \
   .agents/skills/backend-standards/SKILL.md
```

修改内容：
- 把 `src/` 改成 `server/`
- 把 React 相关内容删掉
- 添加 backend 特有规则（比如"路由必须 thin"）

### 2. 写架构文档

如果你的项目有复杂的子系统（比如 WebSocket、状态管理、实时流），可以添加 `docs/architecture/` 文档。

**不着急**：架构文档是给"深度理解"用的，不是给日常开发用的。先把 AGENTS.md + SKILL.md + lint 跑起来。

### 3. 配置 CI

在 `.github/workflows/lint.yml`（或 GitLab CI）添加：

```yaml
name: Lint
on: [push, pull_request]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run lint
      - run: npm run typecheck
```

### 4. 团队培训

把这个文档发给团队成员：

```markdown
# 我们的代码规则现在由 AI + Lint 双重保证

1. 写代码前，AI 会自动读取 AGENTS.md 和对应 skill 文件
2. 提交前，Git hook 会跑 lint 和 commit 格式检查
3. 如果你手写代码，跑 `npm run lint` 检查是否合规

核心规则：
- 跨模块导入走 barrel（index.ts）
- 用 @/ 别名，不用相对路径
- 用 1 次的东西放原地，用 ≥2 次的放 shared
- Commit 格式：feat/fix/refactor/docs/chore: 描述
```

---

## 常见问题

### Q1: 我的项目只有一个目录，还需要 zone 吗？

**需要。** 单 zone 总比没规则好。你仍然能得到：
- 共享代码的统一落点（shared/）
- 禁止相对路径
- 禁止乱建 types.ts
- Commit 格式统一

### Q2: 我们团队已有 ESLint 配置，会冲突吗？

**不会。** 把 `boundaries` plugin 和规则**追加**到现有配置即可。架构规则（boundaries、no-restricted-imports）和代码风格规则（prettier、airbnb）是正交的。

### Q3: SKILL.md 要写多详细？

**先简后详。** 初期只写三个核心部分：
1. 目录布局（看着现有代码画出来）
2. Placement rules（复制模板即可）
3. Prohibitions（禁止什么）

其他的（测试、文档、命名约定）等项目成熟了再补。

### Q4: 现有代码不合规怎么办？

两个策略：

**策略 1：渐进式**（推荐）
1. 新代码必须合规（lint 设为 error）
2. 旧代码慢慢重构（设个 TODO 或开个 issue）

**策略 2：大爆炸**
```bash
# 跑自动修复
npx eslint src/ --fix

# 手动修剩下的（通常是 barrel 改造）
npx eslint src/ > violations.txt
# 一个个改...
```

小项目（< 10k 行）选策略 2；大项目选策略 1。

### Q5: AI 不遵守规则怎么办？

检查顺序：

1. **AGENTS.md 是否在项目根目录？**  
   ```bash
   ls -la AGENTS.md
   ```

2. **SKILL.md 路径是否正确？**  
   AGENTS.md 里写的路径和实际文件路径必须完全一致。

3. **Skill 文件是否有 frontmatter？**  
   必须以 `---` 开头：
   ```markdown
   ---
   name: frontend-standards
   description: ...
   ---
   ```

4. **是否明确告诉 AI 要改哪个 zone 的代码？**  
   如果你说"改一下登录逻辑"，AI 不知道这是 frontend 还是 backend。
   改成"改一下 src/features/auth 的登录逻辑"，AI 就知道要加载 frontend-standards。

5. **Lint 是否配置正确？**  
   即使 AI 搞错了，提交时 lint 也会拦住。如果没拦住，说明 lint 规则有漏洞。

---

## 时间线总结

| 阶段 | 时间 | 产出 |
|---|---|---|
| 识别 zones | 15 分钟 | 纸上画出 2-3 个 zone |
| 创建 AGENTS.md | 10 分钟 | 根目录的路由文件 |
| 写第一个 SKILL.md | 1 小时 | .agents/skills/*/SKILL.md |
| 配置 ESLint + boundaries | 2 小时 | .eslintrc.json + 测试通过 |
| 配置 Git hooks | 30 分钟 | husky + lint-staged |
| 配置 commitlint | 20 分钟 | commit 格式检查 |
| 验证流程 | 30 分钟 | 三个测试全通过 |
| **总计** | **约 5 小时** | **生产可用的架构治理** |

第二天起，所有新代码自动遵守规则。旧代码可以慢慢重构。

---

## 下一步

- 把这个清单发给你的 AI agent：  
  "帮我按 QUICKSTART.md 的步骤在这个项目里建立 agent 协议"

- 或者手动跟着做，遇到问题随时问 AI：  
  "我卡在第四步了，ESLint 报了个奇怪的错..."

开始吧！🚀
