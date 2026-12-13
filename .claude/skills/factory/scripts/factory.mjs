#!/usr/bin/env node
// Software Factory, local edition: the deterministic half of the pipeline.
//
// A Claude Code session (the /factory skill) runs the agents; this script decides what
// runs next, keeps the state, runs the gates and does every git and GitHub write.
// The session calls `start`, then `next` in a loop, and does what each printed action says.
// No dependencies: Node.js 20+, git and an authenticated GitHub CLI (`gh`).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(SCRIPT_DIR, '..', 'config.json');
const WORK_ROOT = '.factory-local';
const MACHINE_ENV_FILE = `${WORK_ROOT}/env.json`;
const STATUS_MARKER = '<!-- factory:status -->';
const SUBTASK_MARKER = '<!-- factory:subtask -->';
const TEST_CATEGORIES = ['unit', 'integration', 'ui'];
const CATEGORY_NAMES = { unit: 'unit', integration: 'integration', ui: 'UI' };
const SCORE_DIMENSIONS = ['scope', 'ambiguity', 'risk', 'novelty', 'verification', 'context'];
const MAX_SCORE = SCORE_DIMENSIONS.length * 3;
const DOC_PATTERNS = ['**/*.md', '**/*.mdx', '**/*.rst', '**/*.txt', 'docs/**', 'LICENSE*', '**/*.adoc'];

// ---------------------------------------------------------------------------------------
// Configuration

export const DEFAULTS = {
  baseBranch: null, // null = the repository's default branch
  branchPrefix: 'factory/',
  // "worktree": work in .factory-local/worktrees/issue-N, your checkout is left alone.
  // "branch": switch the current checkout to the factory branch (needs a clean tree).
  workspace: 'worktree',
  labels: {
    trigger: 'factory',
    inProgress: 'factory:in-progress',
    needsInfo: 'factory:needs-info',
    blocked: 'factory:blocked',
    review: 'factory:pr-open',
    decomposed: 'factory:decomposed',
    tierPrefix: 'factory:tier-',
    humanReview: 'factory:needs-human-review',
    autoMerge: 'factory:auto-merge',
  },
  security: {
    trustedAssociations: ['OWNER', 'MEMBER', 'COLLABORATOR'],
    protectedPaths: ['.github/**', '.factory/**', '.claude/**', 'CLAUDE.md', 'AGENTS.md', '.mcp.json'],
    maxChangedFiles: 200,
  },
  // cleanup: commands run in the workspace after every gate run, pass or fail; a failure is only a warning.
  // Use it to stop build daemons that keep files open (on Windows they block deleting the worktree).
  commands: { setup: [], build: null, lint: null, typecheck: null, test: { unit: null, integration: null, ui: null }, cleanup: [] },
  tests: {
    onMissingCommand: 'warn',
    unit: {
      policy: 'auto',
      patterns: [
        '**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.py', '**/*Test.java', '**/*Tests.java',
        '**/*Test.kt', '**/*Tests.cs', '**/*Test.php', '**/*_spec.rb', '**/__tests__/**',
        '**/tests/unit/**', '**/test/unit/**',
      ],
    },
    integration: {
      policy: 'auto',
      patterns: [
        '**/tests/integration/**', '**/test/integration/**', '**/integration_tests/**', '**/integration-tests/**',
        '**/*.integration.test.*', '**/*.integration.spec.*', '**/*.int.test.*', '**/*.int.spec.*',
        '**/*IT.java', '**/*IntegrationTest.java', '**/*IntegrationTests.cs', '**/test_integration_*.py',
        '**/*_integration_test.*',
      ],
    },
    ui: {
      policy: 'auto',
      patterns: [
        '**/e2e/**', '**/tests/ui/**', '**/test/ui/**', '**/ui-tests/**', '**/playwright/**', '**/cypress/**',
        '**/*.e2e.*', '**/*.e2e-spec.*', '**/*.cy.*', '**/*.pw.*',
      ],
    },
  },
  routing: {
    triage: { model: 'sonnet', effort: 'medium' },
    tierOrder: ['haiku', 'sonnet', 'opus'],
    thresholds: { sonnet: 5, opus: 11 },
    decomposeAbove: 15,
    minTier: 'haiku',
    maxTier: 'opus',
    flagMinTier: {
      security: 'opus', auth: 'opus', payments: 'opus', privacy: 'opus', 'data-migration': 'opus',
      concurrency: 'opus', 'public-api': 'sonnet', infra: 'sonnet', performance: 'sonnet',
    },
    escalation: { enabled: true, maxSteps: 1 },
    tiers: {
      haiku: { roles: {
        planner: { model: 'haiku', effort: 'medium' }, builder: { model: 'haiku', effort: 'medium' },
        tester: { model: 'haiku', effort: 'medium' }, reviewer: { model: 'sonnet', effort: 'medium' },
      } },
      sonnet: { roles: {
        planner: { model: 'sonnet', effort: 'high' }, builder: { model: 'sonnet', effort: 'medium' },
        tester: { model: 'sonnet', effort: 'medium' }, reviewer: { model: 'sonnet', effort: 'high' },
      } },
      opus: { roles: {
        planner: { model: 'opus', effort: 'high' }, builder: { model: 'opus', effort: 'high' },
        tester: { model: 'sonnet', effort: 'medium' }, reviewer: { model: 'opus', effort: 'high' },
      } },
    },
  },
  // Complex tickets are grilled before planning: the grill-with-docs skill interviews the
  // developer or product owner in this Claude Code session, round by round.
  grill: { enabled: true, minScore: 11, maxRounds: 3, model: null, effort: 'high' },
  limits: { fixAttempts: 3, reviewRounds: 2, maxSubtasks: 8, maxIssueComments: 30 },
  timeouts: { setupMinutes: 20, commandMinutes: 30, cleanupMinutes: 5 },
  git: { runHooks: false },
  pr: { draft: false, onUnresolvedReview: 'draft', onFailure: 'branch' },
  merge: {
    auto: true,
    strategy: 'auto',
    method: 'squash',
    gate: { model: 'sonnet', effort: 'medium' },
    humanReviewFlags: ['security', 'auth', 'payments', 'privacy', 'data-migration'],
    sensitivePaths: [
      '**/auth/**', '**/oauth/**', '**/sso/**', '**/login/**', '**/session/**', '**/sessions/**',
      '**/security/**', '**/permissions/**', '**/acl/**', '**/rbac/**', '**/crypto/**',
      '**/secrets/**', '**/*.pem', '**/*.key', '**/.env', '**/.env.*',
      '**/payment/**', '**/payments/**', '**/billing/**', '**/checkout/**', '**/invoices/**',
      '**/subscriptions/**', '**/stripe/**', '**/paypal/**', '**/wallet/**', '**/ledger/**',
      '**/migrations/**', '**/*.sql',
    ],
    reviewers: [],
  },
};

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) out[key] = deepMerge(base[key], value);
  return out;
}

export function loadConfig(file = CONFIG_FILE) {
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new FactoryError(`cannot parse ${file}: ${err.message}`);
    }
  }
  const config = deepMerge(DEFAULTS, user);
  const { tierOrder, tiers, minTier, maxTier } = config.routing;
  for (const tier of tierOrder) {
    if (!tiers[tier]) throw new FactoryError(`config: routing.tiers.${tier} is missing`);
  }
  for (const tier of [minTier, maxTier]) {
    if (!tierOrder.includes(tier)) throw new FactoryError(`config: unknown tier "${tier}"`);
  }
  if (!['worktree', 'branch'].includes(config.workspace)) throw new FactoryError('config: workspace must be "worktree" or "branch"');
  return config;
}

// ---------------------------------------------------------------------------------------
// Small utilities

export class FactoryError extends Error {}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function globToRegExp(glob) {
  const g = String(glob).replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '';
  let i = 0;
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 3; } else { re += '.*'; i += 2; }
      } else { re += '[^/]*'; i += 1; }
    } else if (c === '?') { re += '[^/]'; i += 1; } else { re += escapeRe(c); i += 1; }
  }
  return new RegExp(`^${re}$`);
}

export const matchAny = (file, globs) => (globs || []).some((glob) => globToRegExp(glob).test(String(file).replace(/\\/g, '/')));

const CYRILLIC = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export function slugify(text, maxLength = 40) {
  let out = '';
  for (const ch of String(text || '').toLowerCase()) out += CYRILLIC[ch] ?? ch;
  const slug = out.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxLength).replace(/-+$/g, '');
  return slug || 'task';
}

const truncate = (text, max) => (text.length > max ? `${text.slice(0, max)}\n\n[... truncated ...]` : text);
const tailText = (text, max = 8000) => (text.length > max ? `[... earlier output omitted ...]\n${text.slice(-max)}` : text);
const oneLine = (text, max = 200) => truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
const CLOSING_KEYWORDS = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:?\s*)(?=#\d|https?:\/\/|[\w.-]+\/[\w.-]+#\d)/gi;

/** Neutralise agent-written text before it goes to GitHub: no pings, no closing keywords. */
export function sanitize(text, max = 20000) {
  let value = String(text ?? '');
  value = value.replace(/(^|[^\w`/])@(?=[A-Za-z0-9][\w-]*)/g, '$1@​');
  value = value.replace(CLOSING_KEYWORDS, '$1​$2');
  value = value.replace(/<!--/g, '<​!--');
  return truncate(value, max);
}

const posix = (p) => String(p).replace(/\\/g, '/');
const bullets = (items, empty = '- (none)') => (items?.length ? items.map((item) => `- ${item}`).join('\n') : empty);
const wrap = (tag, text) => `<${tag}>\n${String(text).trim()}\n</${tag}>`;
const orNone = (command) => (command ? `\`${command}\`` : 'not configured');
const labelNames = (labels) => (labels || []).map((label) => (typeof label === 'string' ? label : label.name));

function exec(cmd, args, { cwd, allowFail = false, input } = {}) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (result.error) throw new FactoryError(`cannot run ${cmd}: ${result.error.message}`);
  if (result.status !== 0 && !allowFail) {
    throw new FactoryError(`${cmd} ${args.join(' ')} failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
  }
  return { code: result.status, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}

const git = (cwd, args, opts) => exec('git', args, { cwd, ...opts }).out;

/** GitHub CLI. FACTORY_GH_BIN can point at a replacement (a .mjs file is run with node); used by tests. */
function gh(args, opts = {}) {
  const bin = process.env.FACTORY_GH_BIN;
  if (bin && /\.m?js$/.test(bin)) return exec(process.execPath, [bin, ...args], opts);
  return exec(bin || 'gh', args, opts);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) args[arg.slice(2, eq)] = arg.slice(eq + 1);
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) { args[arg.slice(2)] = argv[i + 1]; i += 1; } else args[arg.slice(2)] = true;
    } else if (/^[a-z]+=/.test(arg)) {
      args[arg.slice(0, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1); // tier=opus
    } else args._.push(arg);
  }
  return args;
}

// ---------------------------------------------------------------------------------------
// Skills. Complex tickets are grilled with grill-with-docs (github.com/mattpocock/skills),
// a one-line delegation to "grilling" and "domain-modeling". The script reads the skill
// files itself and puts their text in the grill brief: the skill is marked
// disable-model-invocation, so a subagent could not load it on its own.

export const GRILL_SKILL = 'grill-with-docs';
export const GRILL_DEPENDENCIES = ['grilling', 'domain-modeling'];
export const GRILL_PLUGIN = 'mattpocock-skills@claude-plugins-official';

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), '.claude');
const isSkillDir = (dir) => fs.existsSync(path.join(dir, 'SKILL.md'));

function searchSkillTree(root, name, depth = 7) {
  const hits = [];
  const walk = (dir, level) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || ['node_modules', '.git'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === name && isSkillDir(full)) hits.push(full);
      else if (level < depth) walk(full, level + 1);
    }
  };
  if (fs.existsSync(root)) walk(root, 0);
  return hits.sort();
}

/** A skill in the project, the user's skills, or a Claude Code plugin, most specific first. */
export function findSkill(name, root) {
  const project = path.join(root, '.claude', 'skills', name);
  if (isSkillDir(project)) return { name, dir: project, kind: 'project' };
  const user = path.join(claudeHome(), 'skills', name);
  if (isSkillDir(user)) return { name, dir: user, kind: 'user' };
  const plugins = searchSkillTree(path.join(claudeHome(), 'plugins'), name);
  return plugins.length ? { name, dir: plugins[plugins.length - 1], kind: 'plugin' } : null;
}

const skillBody = (dir) => fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

/** Which of grill-with-docs and the skills it delegates to are installed, and where. */
export function grillSkillStatus(root) {
  const names = [GRILL_SKILL, ...GRILL_DEPENDENCIES];
  const main = findSkill(GRILL_SKILL, root);
  if (main) {
    const body = skillBody(main.dir);
    // A short delegation stub names the skills it hands over to in double quotes.
    if (body.length <= 600 && /skill tool/i.test(body)) {
      for (const match of body.matchAll(/["“]([a-z0-9]+(?:-[a-z0-9]+)*)["”]/g)) if (!names.includes(match[1])) names.push(match[1]);
    }
  }
  const found = [];
  const missing = [];
  for (const name of names) {
    const skill = name === GRILL_SKILL ? main : findSkill(name, root);
    if (skill) found.push(skill); else missing.push(name);
  }
  return { found, missing };
}

function grillSkillText(root) {
  const { found, missing } = grillSkillStatus(root);
  if (missing.length) throw new FactoryError(`the ${GRILL_SKILL} skill is not installed completely (missing: ${missing.join(', ')}); run /factory-init, or: claude plugin install ${GRILL_PLUGIN}`);
  return found.map((skill) => {
    const parts = [`## Skill \`${skill.name}\``, '', skillBody(skill.dir).trim()];
    for (const file of fs.readdirSync(skill.dir).sort()) {
      if (file === 'SKILL.md' || !/\.md$/i.test(file) || !fs.statSync(path.join(skill.dir, file)).isFile()) continue;
      parts.push('', `### \`${skill.name}/${file}\``, '', fs.readFileSync(path.join(skill.dir, file), 'utf8').trim());
    }
    return parts.join('\n');
  }).join('\n\n');
}

// ---------------------------------------------------------------------------------------
// Routing (pure)

const tierIndex = (config, tier) => config.routing.tierOrder.indexOf(tier);

export function totalScore(scores = {}) {
  return SCORE_DIMENSIONS.reduce((sum, key) => sum + Math.min(3, Math.max(0, Number(scores[key]) || 0)), 0);
}

export function decideTests(triage, config) {
  const touchesCode = !['docs', 'question'].includes(triage.kind);
  const out = {};
  for (const category of TEST_CATEGORIES) {
    const policy = config.tests[category].policy;
    const assessed = triage.tests?.[category] || {};
    let needed;
    let reason;
    if (policy === 'off') { needed = false; reason = 'disabled in the factory configuration'; } else if (policy === 'required') {
      needed = touchesCode;
      reason = touchesCode ? 'required by project policy for every code change' : 'no executable code changes';
    } else {
      needed = Boolean(assessed.required);
      reason = assessed.reason || (needed ? 'required by triage' : 'not required by triage');
    }
    out[category] = { needed, reason, commandConfigured: Boolean(config.commands.test?.[category]) };
  }
  return out;
}

export function routeTicket(triage, config, { forceTier = null } = {}) {
  const { routing } = config;
  const score = totalScore(triage.scores);
  const reasons = [];
  let tier = routing.tierOrder[0];
  for (const name of routing.tierOrder.slice(1)) if (score >= routing.thresholds[name]) tier = name;
  reasons.push(`complexity score ${score}/${MAX_SCORE} → ${tier}`);
  for (const flag of triage.risk_flags || []) {
    const minimum = routing.flagMinTier?.[flag];
    if (minimum && tierIndex(config, minimum) > tierIndex(config, tier)) {
      tier = minimum;
      reasons.push(`risk flag "${flag}" → at least ${minimum}`);
    }
  }
  if (tierIndex(config, tier) < tierIndex(config, routing.minTier)) { tier = routing.minTier; reasons.push(`raised to the configured minimum tier ${tier}`); }
  if (tierIndex(config, tier) > tierIndex(config, routing.maxTier)) { tier = routing.maxTier; reasons.push(`capped at the configured maximum tier ${tier}`); }
  if (forceTier) {
    if (routing.tierOrder.includes(forceTier)) { tier = forceTier; reasons.push(`tier forced to ${forceTier} by a maintainer`); } else reasons.push(`ignored unknown forced tier "${forceTier}"`);
  }
  return { tier, score, reasons, decompose: Boolean(triage.decompose) && score >= routing.decomposeAbove, tests: decideTests(triage, config) };
}

/** Complex enough to be grilled before planning: the total score decides, not the tier. */
export const needsGrill = (config, score) => Boolean(config.grill?.enabled) && score >= (config.grill.minScore ?? Infinity);

export function escalateTier(config, tier, stepsUsed) {
  const { escalation, tierOrder, maxTier } = config.routing;
  if (!escalation?.enabled || stepsUsed >= (escalation.maxSteps ?? 0)) return null;
  const next = tierOrder[tierIndex(config, tier) + 1];
  if (!next || tierIndex(config, next) > tierIndex(config, maxTier)) return null;
  return next;
}

/** Fixed merge rules. Any reason means a person must review, whatever the merge-gate agent says. */
export function ruleReasons(config, triage, files) {
  const reasons = [];
  const flags = (triage?.risk_flags || []).filter((flag) => config.merge.humanReviewFlags.includes(flag));
  if (flags.length) reasons.push(`triage risk flags: ${flags.join(', ')}`);
  const sensitive = files.map((file) => file.path).filter((file) => matchAny(file, config.merge.sensitivePaths));
  if (sensitive.length) {
    reasons.push(`sensitive paths changed: ${sensitive.slice(0, 8).join(', ')}${sensitive.length > 8 ? `, and ${sensitive.length - 8} more` : ''}`);
  }
  return reasons;
}

export function decideMerge({ config, status, rules, gate }) {
  const reasons = [];
  if (!config.merge.auto) reasons.push('auto-merge is disabled (merge.auto = false)');
  else if (status !== 'ready') reasons.push('the reviewer did not approve the change');
  else if (config.pr.draft) reasons.push('pull requests are opened as drafts (pr.draft = true)');
  reasons.push(...rules);
  if (gate?.error) reasons.push(`the merge gate could not assess the change: ${oneLine(gate.error)}`);
  if (gate?.decision === 'human_review') {
    reasons.push(...(gate.reasons?.length ? gate.reasons.map((reason) => oneLine(reason, 300)) : ['the merge gate asked for a human review']));
  }
  const auto = !reasons.length && gate?.decision === 'auto_merge';
  if (!auto && !reasons.length) reasons.push('the merge gate did not clear the change');
  return { decision: auto ? 'auto' : 'human', reasons, risk: gate?.risk || null, summary: gate?.summary || null, hotspots: gate?.hotspots || [] };
}

export function parseDependencies(body) {
  const numbers = new Set();
  for (const match of String(body || '').matchAll(/^\s*(?:[-*]\s*)?Blocked by #(\d+)/gim)) numbers.add(Number(match[1]));
  return [...numbers];
}

// ---------------------------------------------------------------------------------------
// Context: repository, state, GitHub

function repoRoot() {
  return posix(git(process.cwd(), ['rev-parse', '--show-toplevel']));
}

function ghRepo() {
  if (process.env.FACTORY_REPO) return process.env.FACTORY_REPO;
  return JSON.parse(gh(['repo', 'view', '--json', 'nameWithOwner']).out).nameWithOwner;
}

function baseBranch(config, root) {
  if (config.baseBranch) return config.baseBranch;
  const ref = git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true });
  if (ref) return ref.replace(/^origin\//, '');
  return JSON.parse(gh(['repo', 'view', '--json', 'defaultBranchRef']).out).defaultBranchRef.name;
}

const runDirFor = (root, issue) => `${root}/${WORK_ROOT}/runs/issue-${issue}`;
const stateFile = (runDir) => `${runDir}/state.json`;

function loadState(root, issue) {
  const file = stateFile(runDirFor(root, issue));
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function saveState(state) {
  fs.mkdirSync(state.runDir, { recursive: true });
  fs.writeFileSync(stateFile(state.runDir), JSON.stringify(state, null, 2));
}

function writeRunFile(state, name, text) {
  const file = `${state.runDir}/${name}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** Keep the factory's working files out of `git status` without touching the project's .gitignore. */
function excludeWorkRoot(root) {
  const common = git(root, ['rev-parse', '--git-common-dir']);
  const file = path.resolve(root, common, 'info', 'exclude');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!current.split(/\r?\n/).includes(`/${WORK_ROOT}/`)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}/${WORK_ROOT}/\n`);
  }
}

function fetchIssue(number) {
  return JSON.parse(gh(['issue', 'view', String(number), '--json', 'number,title,body,labels,author,state,comments,url']).out);
}

const isTrusted = (item, config) => config.security.trustedAssociations.includes(item.authorAssociation || item.author_association);

/** The issue as agents see it: title, body, and comments from repository members only. */
export function renderIssue(issue, config) {
  const comments = (issue.comments || [])
    .filter((comment) => isTrusted(comment, config) && !String(comment.body || '').includes(STATUS_MARKER))
    .slice(-config.limits.maxIssueComments);
  const labels = labelNames(issue.labels).join(', ');
  const parts = [
    `# Issue #${issue.number}: ${issue.title}`, '',
    `Author: ${issue.author?.login || 'unknown'}${labels ? ` · Labels: ${labels}` : ''}`, '',
    '## Description', '', (issue.body || '').trim() || '(no description)',
  ];
  if (comments.length) {
    parts.push('', '## Comments from maintainers (oldest first)');
    for (const comment of comments) {
      parts.push('', `### ${comment.author?.login || 'unknown'} · ${String(comment.createdAt || '').slice(0, 10)}`, '', (comment.body || '').trim());
    }
  }
  return parts.join('\n');
}

const stateLabels = (config) => [config.labels.inProgress, config.labels.needsInfo, config.labels.blocked, config.labels.review, config.labels.decomposed];

function warn(message) {
  process.stderr.write(`factory: warning: ${message}\n`);
}

/** Put the issue into exactly one factory state (or none). GitHub hiccups never stop the run. */
function setStateLabel(state, config, label) {
  try {
    const current = labelNames(JSON.parse(gh(['issue', 'view', String(state.issue), '--json', 'labels']).out).labels);
    const remove = stateLabels(config).filter((name) => name !== label && current.includes(name));
    const args = ['issue', 'edit', String(state.issue)];
    if (label && !current.includes(label)) args.push('--add-label', label);
    if (remove.length) args.push('--remove-label', remove.join(','));
    if (args.length > 3) gh(args);
  } catch (err) {
    warn(`could not update labels on #${state.issue}: ${err.message}`);
  }
}

function comment(state, number, body) {
  const file = writeRunFile(state, 'comment.md', body);
  gh(['api', `repos/${state.repo}/issues/${number}/comments`, '-F', `body=@${file}`]);
}

function renderStatus(state, headline) {
  const lines = [STATUS_MARKER, `## Software Factory (local)`, '', `**${headline}**`, ''];
  if (state.tier) {
    lines.push(`Tier: \`${state.tier}\`${state.escalatedFrom ? ` (escalated from \`${state.escalatedFrom}\`)` : ''}`, '', bullets(state.route?.reasons || []), '');
  }
  if (state.stages.length) {
    lines.push('| Stage | Model | Result |', '|---|---|---|');
    for (const stage of state.stages) lines.push(`| ${stage.stage} | ${stage.model || '—'} | ${oneLine(stage.result, 120)} |`);
    lines.push('');
  }
  if (state.grill?.settled && state.grill.decisions.length) {
    lines.push('<details><summary>Design decisions (grill-with-docs)</summary>', '', bullets(state.grill.decisions.map((item) => `**${sanitize(item.topic, 200)}**: ${sanitize(item.decision, 600)} (${item.source})`)), '', '</details>', '');
  }
  if (state.branch) lines.push(`Branch: \`${state.branch}\``);
  if (state.pr) lines.push(`Pull request: ${state.pr}`);
  return lines.join('\n');
}

/** One status comment per issue, updated in place. */
function postStatus(state, headline) {
  try {
    const file = writeRunFile(state, 'status.md', renderStatus(state, headline));
    if (!state.commentId) {
      const existing = (fetchIssue(state.issue).comments || []).find((item) => String(item.body || '').includes(STATUS_MARKER));
      const id = existing?.url?.match(/issuecomment-(\d+)/)?.[1];
      if (id) state.commentId = Number(id);
    }
    if (state.commentId) {
      gh(['api', '-X', 'PATCH', `repos/${state.repo}/issues/comments/${state.commentId}`, '-F', `body=@${file}`]);
    } else {
      state.commentId = JSON.parse(gh(['api', `repos/${state.repo}/issues/${state.issue}/comments`, '-F', `body=@${file}`]).out).id;
    }
  } catch (err) {
    warn(`could not update the status comment on #${state.issue}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------------------
// Git workspace

function changedFiles(state) {
  const out = git(state.workDir, ['diff', '--name-status', '-M', state.baseSha, 'HEAD']);
  return out ? out.split('\n').map((line) => {
    const parts = line.split('\t');
    return { status: parts[0][0], path: parts[parts.length - 1] };
  }) : [];
}

function commitAll(state, config, message) {
  if (!git(state.workDir, ['status', '--porcelain'])) return false;
  git(state.workDir, ['add', '-A']);
  const args = ['commit', '-q', '-m', message];
  if (!config.git.runHooks) args.push('--no-verify');
  git(state.workDir, args);
  return true;
}

const resetTree = (state) => {
  git(state.workDir, ['reset', '-q', '--hard']);
  git(state.workDir, ['clean', '-fdq']);
};

const LOCKED_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);
const UNLOCK_HINT = 'Something still holds files open in it (on Windows usually a build daemon: run `./gradlew --stop` for Gradle), wait a few seconds and run the command again.';

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The only directories the script ever deletes recursively: `<root>/.factory-local/worktrees/issue-<n>`.
 * Returns the resolved path, throws FactoryError for anything else.
 */
export function assertInsideWorktrees(root, dir) {
  const base = path.resolve(root, WORK_ROOT, 'worktrees');
  const target = path.resolve(String(dir || ''));
  const rel = path.relative(base, target);
  if (!dir || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).length !== 1 || !/^issue-\d+$/.test(rel)) {
    throw new FactoryError(`refusing to delete ${target}: only folders ${base}${path.sep}issue-<number> are factory workspaces`);
  }
  return target;
}

/**
 * Delete a directory, retrying while files are still locked. A missing directory is fine.
 * `rm` and `sleep` are injectable for tests.
 */
export function removeDirWithRetries(dir, { rm = fs.rmSync, sleep = sleepSync, attempts = 5, delayMs = 500 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rm(dir, { recursive: true, force: true });
      return true;
    } catch (err) {
      if (LOCKED_CODES.has(err?.code) && attempt < attempts) { sleep(delayMs * attempt); continue; }
      throw new FactoryError(`cannot delete ${dir}: ${err?.message || err}. ${UNLOCK_HINT}`);
    }
  }
}

export function prepareWorkspace(state, config, root, startPoint, { reuseBranch = false, removeDir } = {}) {
  excludeWorkRoot(root);
  if (config.workspace === 'worktree') {
    state.workDir = `${root}/${WORK_ROOT}/worktrees/issue-${state.issue}`;
    // Strict: a folder git no longer knows about must be gone before `git worktree add`.
    removeWorkspace(state, root, { strict: true, removeDir });
    if (fs.existsSync(state.workDir)) throw new FactoryError(`cannot reuse ${state.workDir}: the folder is still there. ${UNLOCK_HINT}`);
    fs.mkdirSync(path.dirname(state.workDir), { recursive: true });
    git(root, ['worktree', 'add', '-q', reuseBranch ? '-B' : '-b', state.branch, state.workDir, startPoint]);
  } else {
    if (git(root, ['status', '--porcelain'])) throw new FactoryError('workspace "branch" needs a clean working tree; commit or stash your changes first');
    state.workDir = root;
    state.originalBranch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    git(root, ['switch', '-q', reuseBranch ? '-C' : '-c', state.branch, startPoint]);
  }
}

/**
 * Remove the run's worktree. `git worktree remove` first; if the folder survives it (files still
 * locked, or git had already forgotten the worktree), delete it directly with retries, then prune.
 * Strict mode throws when that fails; otherwise it only warns, so finishing a run still saves state.
 */
export function removeWorkspace(state, root, { strict = false, removeDir = removeDirWithRetries } = {}) {
  if (!state.workDir) return;
  if (state.workDir !== root) {
    try {
      const dir = assertInsideWorktrees(root, state.workDir);
      if (fs.existsSync(dir)) git(root, ['worktree', 'remove', '--force', dir], { allowFail: true });
      if (fs.existsSync(dir)) removeDir(dir);
    } catch (err) {
      if (strict || !(err instanceof FactoryError)) throw err;
      warn(err.message);
    } finally {
      git(root, ['worktree', 'prune'], { allowFail: true });
    }
  } else if (state.originalBranch && state.originalBranch !== 'HEAD') {
    git(root, ['reset', '-q', '--hard'], { allowFail: true });
    git(root, ['switch', '-q', state.originalBranch], { allowFail: true });
  }
}

/**
 * Per-machine settings for project commands, from `.factory-local/env.json` in the main checkout.
 * The file is never committed (the directory is excluded from git), so machine paths such as
 * JAVA_HOME or ANDROID_HOME stay out of config.json. It holds one JSON object of string values;
 * keys starting with "_" are comments.
 */
export function parseMachineEnv(text, file = MACHINE_ENV_FILE) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new FactoryError(`${file} is not valid JSON: ${err.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new FactoryError(`${file} must hold one JSON object of string values`);
  const values = {};
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith('_')) continue;
    if (typeof value !== 'string') throw new FactoryError(`${file}: the value of "${key}" must be a string`);
    values[key] = value;
  }
  return values;
}

const machineEnvCache = new Map();
/** The values of `.factory-local/env.json` under root; {} without the file. Throws on a broken file. */
function machineEnv(root) {
  if (!machineEnvCache.has(root)) {
    const file = path.join(root, MACHINE_ENV_FILE);
    machineEnvCache.set(root, fs.existsSync(file) ? parseMachineEnv(fs.readFileSync(file, 'utf8')) : {});
  }
  return machineEnvCache.get(root);
}

/** Environment for project commands: the machine's env file on top, and no GitHub or model credentials. */
function commandEnv(root) {
  const env = { ...process.env, ...machineEnv(root), CI: 'true' };
  for (const key of Object.keys(env)) {
    if (/^(GH_|GITHUB_).*TOKEN$|^GH_TOKEN$|^GITHUB_TOKEN$|^ANTHROPIC_|^CLAUDE_CODE_OAUTH_TOKEN$/.test(key)) delete env[key];
  }
  return env;
}

function runCommand(command, { root, cwd, logFile, timeoutMinutes }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  const started = Date.now();
  let result;
  try {
    result = spawnSync(command, { cwd, shell: true, env: commandEnv(root), stdio: ['ignore', fd, fd], timeout: timeoutMinutes * 60_000, windowsHide: true });
  } finally {
    fs.closeSync(fd);
  }
  const timedOut = result.error?.code === 'ETIMEDOUT';
  const status = timedOut ? 'timeout' : result.status === 0 ? 'pass' : 'fail';
  return { status, exitCode: result.status, seconds: Math.round((Date.now() - started) / 1000) };
}

// ---------------------------------------------------------------------------------------
// Gates

export function gatePlan(config) {
  const { commands } = config;
  return [
    { id: 'build', label: 'Build', command: commands.build },
    { id: 'lint', label: 'Lint', command: commands.lint },
    { id: 'typecheck', label: 'Type check', command: commands.typecheck },
    { id: 'test-unit', label: 'Unit tests', command: commands.test?.unit, category: 'unit' },
    { id: 'test-integration', label: 'Integration tests', command: commands.test?.integration, category: 'integration' },
    { id: 'test-ui', label: 'UI tests', command: commands.test?.ui, category: 'ui' },
  ].filter((gate) => typeof gate.command === 'string' && gate.command.trim());
}

// Most specific first: an e2e spec also matches the generic "*.spec.*" unit pattern.
export function classifyTestFile(file, config) {
  for (const category of ['ui', 'integration', 'unit']) if (matchAny(file, config.tests[category].patterns)) return category;
  return null;
}

/** Diff checks plus the project's own commands. Returns the problems for the fix loop. */
function runGates(state, config) {
  commitAll(state, config, `factory: uncommitted changes (#${state.issue})`);
  const files = changedFiles(state);
  const problems = [];
  const results = [];
  state.gateRuns = (state.gateRuns || 0) + 1;

  if (files.length > config.security.maxChangedFiles) {
    return { ok: false, fatal: `the change touches ${files.length} files, more than security.maxChangedFiles (${config.security.maxChangedFiles})`, problems, results, files };
  }
  const violations = files.filter((file) => matchAny(file.path, config.security.protectedPaths)).map((file) => file.path);
  if (violations.length) {
    problems.push({ kind: 'protected', title: 'Protected paths were changed', detail: `Revert every change to these files (restore them from ${state.baseSha}):\n${bullets(violations)}` });
  }
  if (state.mode === 'run') {
    const byCategory = { unit: [], integration: [], ui: [] };
    for (const file of files) {
      const category = file.status === 'D' ? null : classifyTestFile(file.path, config);
      if (category) byCategory[category].push(file.path);
    }
    for (const category of TEST_CATEGORIES) {
      const info = state.tests[category];
      info.files = byCategory[category];
      if (info.needed && !info.waived && !info.files.length) {
        problems.push({ kind: 'missing-tests', category, title: `No ${CATEGORY_NAMES[category]} tests were added or changed`, detail: `This change needs ${CATEGORY_NAMES[category]} tests (${info.reason}), but no changed file matches the patterns for that category.` });
      }
    }
  }

  const docsOnly = files.length > 0 && files.every((file) => matchAny(file.path, DOC_PATTERNS));
  let failed = false;
  let started = false;
  try {
    for (const gate of gatePlan(config)) {
      if (failed) { results.push({ ...gate, status: 'not-run' }); continue; }
      if (docsOnly && gate.category) { results.push({ ...gate, status: 'skipped' }); continue; }
      const logFile = `${state.runDir}/gates/${state.gateRuns}-${gate.id}.log`;
      started = true;
      const result = runCommand(gate.command, { root: state.root, cwd: state.workDir, logFile, timeoutMinutes: config.timeouts.commandMinutes });
      results.push({ ...gate, ...result, logFile });
      if (result.status !== 'pass') {
        failed = true;
        problems.push({
          kind: 'gate', title: `${gate.label} failed: \`${gate.command}\` (${result.status === 'timeout' ? 'timed out' : `exit code ${result.exitCode}`})`,
          logFile, detail: tailText(fs.readFileSync(logFile, 'utf8'), 8000),
        });
      }
    }
  } finally {
    if (started) runCleanup(state, config);
  }
  resetTree(state); // reports, coverage and linter auto-fixes never reach the pull request
  return { ok: !problems.length, problems, results, files };
}

/** `commands.cleanup`, after the gates: stop daemons that would keep the worktree locked. Never fails the run. */
function runCleanup(state, config) {
  const commands = (config.commands.cleanup || []).filter((command) => typeof command === 'string' && command.trim());
  commands.forEach((command, index) => {
    const logFile = `${state.runDir}/gates/${state.gateRuns}-cleanup-${index + 1}.log`;
    try {
      const result = runCommand(command, { root: state.root, cwd: state.workDir, logFile, timeoutMinutes: config.timeouts.cleanupMinutes });
      if (result.status !== 'pass') warn(`cleanup command \`${command}\` ${result.status === 'timeout' ? 'timed out' : `exited with ${result.exitCode}`} (log: ${logFile})`);
    } catch (err) {
      warn(`cleanup command \`${command}\` failed: ${err.message}`);
    }
  });
}

// ---------------------------------------------------------------------------------------
// Briefs: what each agent is told. Roles (system prompts) live in .claude/agents/.

function commandsBlock(config) {
  const { commands } = config;
  const lines = [
    `- build: ${orNone(commands.build)}`, `- lint: ${orNone(commands.lint)}`, `- type check: ${orNone(commands.typecheck)}`,
    `- unit tests: ${orNone(commands.test?.unit)}`, `- integration tests: ${orNone(commands.test?.integration)}`, `- UI tests: ${orNone(commands.test?.ui)}`,
  ];
  if (commands.setup?.length) lines.unshift(`- setup (already run for you): ${commands.setup.map((command) => `\`${command}\``).join(', ')}`);
  return lines.join('\n');
}

const issueFile = (state) => `${state.runDir}/issue.md`;
const planFile = (state) => `${state.runDir}/plan.md`;
const issueSection = (state) => ['## Issue', '', `The same text is saved at \`${issueFile(state)}\`.`, '', wrap('issue', fs.readFileSync(issueFile(state), 'utf8'))].join('\n');

function workspaceSection(state, config, write) {
  const lines = [
    '## Workspace', '',
    `- Repository checkout for this task: \`${state.workDir}\`. Everything you read, change or run belongs there. Use absolute paths under it${write ? ', and start shell commands with `cd` into it' : ''}. Other checkouts of this repository on the machine are not yours to touch.`,
    `- Branch \`${state.branch}\`, created from \`${state.baseBranch}\` at \`${state.baseSha.slice(0, 12)}\`.`,
  ];
  if (write) lines.push(`- Protected paths you must not modify: ${config.security.protectedPaths.map((item) => `\`${item}\``).join(', ')}.`);
  lines.push('- Your final message must be exactly one JSON object in the result format of your role, with no text around it.');
  return lines.join('\n');
}

function planMarkdown(plan, grill = null) {
  const parts = [`# ${plan.title}`, '', plan.approach || ''];
  if (plan.steps?.length) {
    parts.push('', '## Steps');
    plan.steps.forEach((step, index) => parts.push('', `### ${index + 1}. ${step.title}`, '', step.details));
  }
  if (plan.files?.length) parts.push('', '## Files', '', ...plan.files.map((file) => `- \`${file.path}\`: ${file.change}`));
  parts.push('', '## Test plan');
  for (const category of TEST_CATEGORIES) parts.push('', `### ${CATEGORY_NAMES[category]}`, '', bullets(plan.test_plan?.[category]));
  if (plan.risks?.length) parts.push('', '## Risks', '', bullets(plan.risks));
  if (plan.open_questions?.length) parts.push('', '## Decisions to confirm', '', bullets(plan.open_questions));
  if (grill?.settled && grill.decisions?.length) parts.push('', '## Decisions agreed with the author', '', decisionLines(grill.decisions));
  return parts.join('\n');
}

const decisionLines = (decisions) => bullets((decisions || []).map((item) => `**${item.topic}**: ${item.decision} _(${item.source})_`));

/** What the grill settled, for the planner. */
function grillSection(grill) {
  const parts = ["## Decisions settled with the issue's author (grill-with-docs)", '',
    'These were agreed with the people who own the issue before planning. They are binding: plan within them and do not reopen them as open questions.'];
  if (grill.summary) parts.push('', grill.summary);
  parts.push('', decisionLines(grill.decisions));
  if (grill.glossary?.length) {
    parts.push('', '### Glossary terms', '', "Include a step that records these in `GLOSSARY.md` (at the root, or the relevant context's file when a `GLOSSARY-MAP.md` exists), in the format of the domain-modeling skill's `GLOSSARY-FORMAT.md` when it is available. The glossary holds definitions only, no implementation detail.", '',
      bullets(grill.glossary.map((item) => `**${item.term}**: ${item.definition}`)));
  }
  if (grill.adrs?.length) {
    parts.push('', '### Architecture decision records', '', "Include a step that writes each of these under `docs/adr/` as `NNNN-<slug>.md`, continuing the existing numbering, in the format of the domain-modeling skill's `ADR-FORMAT.md` when it is available.", '',
      grill.adrs.map((adr) => `- **${adr.title}**\n  - Context: ${adr.context}\n  - Decision: ${adr.decision}\n  - Alternatives: ${adr.alternatives}`).join('\n'));
  }
  return parts.join('\n');
}

const briefs = {
  triage(state, config) {
    const facts = TEST_CATEGORIES.map((category) => `- ${CATEGORY_NAMES[category]} tests: policy \`${config.tests[category].policy}\`, command ${orNone(config.commands.test?.[category])}`).join('\n');
    return ['# Triage', '', `Assess the GitHub issue below for the repository \`${state.repo}\` and return the triage result.`, '',
      workspaceSection(state, config, false), '', '## Project facts from the factory configuration', '', facts, '', issueSection(state)].join('\n');
  },
  grill(state, config) {
    const { grill } = state;
    const parts = ['# Grill', '', `Triage scored issue #${state.issue} of \`${state.repo}\` at ${state.route.score}/${MAX_SCORE}, which makes it complex enough to settle its open decisions with its author before planning. Run round ${grill.asked + 1} of the interview.`, '',
      workspaceSection(state, config, false)];
    if (grill.asked >= config.grill.maxRounds) {
      parts.push('', `**Final round.** The humans have been asked ${grill.asked} round(s) already, the most this project allows. Return \`status: "settled"\` with no questions: decide whatever is still open by your own recommendation and mark it \`source: "recommendation"\`.`);
    }
    parts.push('', '## Triage result', '', '```json', JSON.stringify(state.triage, null, 2), '```');
    if (grill.rounds.length) {
      parts.push('', '## Earlier rounds', '', "The questions you asked and the answers given in the maintainer's Claude Code session, verbatim. \"Yes\" accepts your recommendation.");
      grill.rounds.forEach((item, index) => {
        parts.push('', `### Round ${index + 1}`, '', item.questions.map((question, number) => `${number + 1}. **${question.title}**: ${question.question}\n   Recommended: ${question.recommendation}`).join('\n'), '', 'Answers:', '', wrap('answers', item.answers));
      });
    }
    if (grill.decisions?.length) parts.push('', '## Decisions settled in earlier rounds', '', decisionLines(grill.decisions));
    parts.push('', '## The skills to follow', '', 'This is the installed text of `grill-with-docs` and the skills it delegates to. Follow it as your role adapts it to the pipeline: one round per run, questions returned in your result, glossary terms and ADRs returned instead of written.', '',
      wrap('skills', grillSkillText(state.root)), '', issueSection(state));
    return parts.join('\n');
  },
  plan(state, config) {
    const tests = TEST_CATEGORIES.map((category) => `- ${CATEGORY_NAMES[category]} tests: ${state.tests[category].needed ? 'needed' : 'not needed'} (${state.tests[category].reason})`).join('\n');
    return ['# Planning', '', `Write the plan for the issue below (repository \`${state.repo}\`).`, '', workspaceSection(state, config, false), '',
      '## Routing decision', '', `- Tier: ${state.tier} (complexity score ${state.route.score}/${MAX_SCORE})`,
      `- Decomposition into sub-issues: ${state.allowDecompose ? `allowed, if the issue really is several pieces of work (at most ${config.limits.maxSubtasks} subtasks)` : 'not allowed; plan a single implementation'}`,
      tests, '', '## Triage result', '', '```json', JSON.stringify(state.triage, null, 2), '```', '',
      ...(state.grill?.settled ? [grillSection(state.grill), ''] : []),
      '## Project commands', '', commandsBlock(config), '', issueSection(state)].join('\n');
  },
  build(state, config, { rescue = null } = {}) {
    const needed = TEST_CATEGORIES.filter((category) => state.tests[category].needed);
    const testNote = needed.length
      ? `Dedicated test agents write the new ${needed.map((category) => CATEGORY_NAMES[category]).join(', ')} tests after you finish. Do not create new test files for those categories. Keep the existing suites passing, and update existing tests that your change legitimately invalidates.`
      : 'No dedicated test stage follows for this ticket. Keep the existing suites passing, and add or update tests where your judgement says the change needs them.';
    const parts = ['# Build', '', `Implement the plan below for issue #${state.issue}.`, '', workspaceSection(state, config, true)];
    if (rescue) {
      parts.push('', '## Earlier attempt', '', `An earlier attempt by a smaller model did not complete this task: ${rescue}`,
        `Its changes, if any, are on this branch (\`git diff ${state.baseSha}\` shows them). Keep what is sound and fix or redo what is not.`);
    }
    parts.push('', '## Plan', '', `Also saved at \`${planFile(state)}\`.`, '', wrap('plan', planMarkdown(state.plan, state.grill)), '', '## Tests', '', testNote, '',
      '## Project commands', '', commandsBlock(config), '', issueSection(state));
    return parts.join('\n');
  },
  test(state, config, { category, note = null }) {
    const name = CATEGORY_NAMES[category];
    const command = config.commands.test?.[category];
    const parts = [`# ${name[0].toUpperCase()}${name.slice(1)} tests`, '', `Write the ${name} tests for the change that was just implemented for issue #${state.issue}.`, '', workspaceSection(state, config, true)];
    if (note) parts.push('', '## Why you are running again', '', note);
    parts.push('', '## What was built', '', state.build?.summary || '(no summary was provided)', '',
      `Changed files (\`git diff ${state.baseSha}\` shows the full diff):`, '', bullets(changedFiles(state).map((file) => `\`${file.path}\` (${file.status})`)), '',
      `## Test plan for ${name} tests`, '', bullets(state.plan?.test_plan?.[category], '- (the planner listed no cases; derive them from the acceptance criteria)'), '',
      '## Acceptance criteria', '', bullets(state.triage?.acceptance_criteria), '',
      `## How ${name} tests run in this project`, '',
      command ? `Command: \`${command}\`` : 'No command is configured for this category. Find how the project runs such tests, or set up the minimal conventional tooling as your role describes, and report the command in `suggested_command`.', '',
      'The pipeline recognises test files of this category by these patterns, so at least one file you add or change must match one of them:', '',
      bullets(config.tests[category].patterns.map((pattern) => `\`${pattern}\``)), '', '## Other project commands', '', commandsBlock(config), '', issueSection(state));
    return parts.join('\n');
  },
  fix(state, config, { problems, kind, escalatedFrom = null }) {
    const intro = { verification: 'The automated verification of this change failed.', review: 'An independent reviewer requested changes.', feedback: 'A maintainer left feedback on the pull request.' }[kind];
    const parts = ['# Fix', '', `The change for issue #${state.issue} is on the branch \`${state.branch}\`. ${intro} Fix the problems listed below.`, '', workspaceSection(state, config, true)];
    if (escalatedFrom) parts.push('', `Earlier fix attempts by a smaller model (${escalatedFrom}) did not resolve them, so look at the cause with fresh eyes rather than repeating the same patch.`);
    parts.push('', '## Problems');
    problems.forEach((problem, index) => {
      parts.push('', `### ${index + 1}. ${problem.title}`);
      if (problem.logFile) parts.push('', `Full log: \`${problem.logFile}\``);
      if (problem.detail) parts.push('', wrap('details', tailText(problem.detail, 8000)));
    });
    if (state.productBugs?.length) parts.push('', '## Product defects reported by the test agents', '', 'Their tests were left failing on purpose; fix the implementation, not the tests.', '', bullets(state.productBugs));
    parts.push('', '## Context', '', `- Issue: \`${issueFile(state)}\``, ...(state.plan ? [`- Plan: \`${planFile(state)}\``] : []), `- Changes so far: \`git diff ${state.baseSha}\``, '',
      '## Project commands', '', commandsBlock(config));
    return parts.join('\n');
  },
  review(state, config) {
    const gates = (state.gates || []).map((gate) => `- ${gate.label} (\`${gate.command}\`): ${gate.status}`);
    const tests = TEST_CATEGORIES.map((category) => {
      const info = state.tests[category];
      const files = info.files?.length ? info.files.map((file) => `\`${file}\``).join(', ') : 'no test files';
      return `- ${CATEGORY_NAMES[category]}: ${info.needed ? 'needed' : 'not needed'}; ${files}${info.waived ? `; waived by the test agent: ${info.waived}` : ''}`;
    });
    return ['# Review', '', `Review the change for issue #${state.issue}. The checkout is at the final state of the branch.`, '', workspaceSection(state, config, false), '',
      '## Inputs', '', `- Diff against \`${state.baseBranch}\`: \`${state.diffFile}\``, `- Plan: \`${planFile(state)}\``, `- Issue: \`${issueFile(state)}\``, '',
      '## Changed files', '', bullets(changedFiles(state).map((file) => `\`${file.path}\` (${file.status})`)), '',
      '## Verification already performed by the pipeline', '', gates.length ? gates.join('\n') : '- No gate commands are configured for this project, so nothing was run automatically.', '',
      'Tests per category:', '', tests.join('\n'), '', "## Builder's summary", '', state.build?.summary || '(none)', '',
      '## Acceptance criteria', '', bullets(state.triage?.acceptance_criteria), '', issueSection(state)].join('\n');
  },
  'merge-gate'(state, config) {
    return ['# Merge gate', '', `The change for issue #${state.issue} passed the gates and was approved by the reviewer. Decide whether a person must review it before merge, or whether it can be merged automatically.`, '',
      workspaceSection(state, config, false), '', '## Inputs', '', `- Diff against \`${state.baseBranch}\`: \`${state.diffFile}\``, `- Plan: \`${planFile(state)}\``, `- Issue: \`${issueFile(state)}\``, '',
      '## Changed files', '', bullets(changedFiles(state).map((file) => `\`${file.path}\` (${file.status})`)), '',
      '## What triage saw before the work started', '', `- Risk flags: ${state.triage?.risk_flags?.length ? state.triage.risk_flags.join(', ') : 'none'}`,
      `- Risk score: ${state.triage?.scores?.risk ?? '?'}/3`, `- Summary: ${state.triage?.summary || '(none)'}`, '',
      "## Reviewer's summary", '', state.review?.summary || '(none)', '', issueSection(state)].join('\n');
  },
};

// ---------------------------------------------------------------------------------------
// The state machine. Every exit prints one action as JSON; state is saved only there, so
// an interrupted `next` can simply be run again.

const AGENTS = { triage: 'factory-triage', grill: 'factory-grill', plan: 'factory-planner', build: 'factory-builder', fix: 'factory-builder', review: 'factory-reviewer', 'merge-gate': 'factory-merge-gate' };
const ROLES = { plan: 'planner', build: 'builder', fix: 'builder', test: 'tester', review: 'reviewer' };

function roleModel(state, config, stage) {
  if (stage === 'triage') return config.routing.triage;
  if (stage === 'merge-gate') return config.merge.gate;
  if (stage === 'grill') {
    // The planner's model of the tier unless the config names one.
    const planner = config.routing.tiers[state.tier].roles.planner;
    return { model: config.grill.model || planner.model, effort: config.grill.effort || planner.effort };
  }
  return config.routing.tiers[state.tier].roles[ROLES[stage]];
}

/** Ask the session to run one agent. `task` = {stage, ...brief options}. */
function agentAction(state, config, task) {
  const { stage, ...options } = task;
  const { model, effort } = roleModel(state, config, stage);
  state.seq = (state.seq || 0) + 1;
  const name = stage === 'test' ? `test-${options.category}` : stage;
  const id = `${String(state.seq).padStart(2, '0')}-${name}`;
  const briefFile = writeRunFile(state, `briefs/${id}.md`, briefs[stage](state, config, options));
  const resultFile = `${state.runDir}/results/${id}.json`;
  fs.mkdirSync(path.dirname(resultFile), { recursive: true });
  const agent = stage === 'test' ? `factory-test-${options.category}` : AGENTS[stage];
  state.pending = { stage, name, agent, model, effort, briefFile, resultFile, options };
  saveState(state);
  postStatus(state, `In progress: ${name} (${model})`);
  saveState(state);
  return {
    action: 'agent', issue: state.issue, stage: name, agent, model, effort, briefFile, resultFile, workDir: state.workDir,
    instruction: `Run the ${agent} subagent (model ${model}, effort ${effort}) with the prompt: "Read your brief at ${briefFile} and carry it out." Save the JSON object it returns to ${resultFile}, then run: next ${state.issue}`,
  };
}

/**
 * Ask the session to put one round of grill questions to the user in Claude Code and save
 * the answers. `next` then runs the next round of the grill with them.
 */
function askAction(state, questions) {
  const round = state.grill.asked;
  const questionsFile = writeRunFile(state, `grill/round-${round}-questions.md`, questions.map((item, index) =>
    `Q${index + 1}. ${item.title}\n${item.question}\nRecommended: ${item.recommendation}`).join('\n\n'));
  const answersFile = `${state.runDir}/grill/round-${round}-answers.md`;
  state.pending = { stage: 'answers', name: `grill-answers-${round}`, round, questions, questionsFile, answersFile };
  saveState(state);
  postStatus(state, `Waiting for answers to the grill questions (round ${round})`);
  saveState(state);
  return {
    action: 'ask', issue: state.issue, round, questions, questionsFile, answersFile,
    instruction: `Put these ${questions.length} question(s) to the user here in Claude Code: this is round ${round} of the grill-with-docs interview about issue #${state.issue}. Show each question with its recommended answer; "yes" accepts the recommendation. Write the user's answers to ${answersFile} as "Q1: <answer>" lines, in their own words, then run: next ${state.issue}`,
  };
}

function done(state, config, root, status, message, { label = null, keepWorkspace = false } = {}) {
  state.pending = null;
  state.done = { status, message, at: new Date().toISOString() };
  setStateLabel(state, config, label);
  postStatus(state, message);
  if (!keepWorkspace) removeWorkspace(state, root);
  saveState(state);
  return { action: 'done', issue: state.issue, status, message, pr: state.pr || null, branch: state.branch, runDir: state.runDir };
}

function block(state, config, root, reason) {
  let pushed = '';
  try {
    if (state.workDir && fs.existsSync(state.workDir)) {
      commitAll(state, config, `factory: partial work (#${state.issue})`);
      if (state.mode === 'run' && config.pr.onFailure !== 'none' && changedFiles(state).length) {
        git(state.workDir, ['push', '-q', '-u', 'origin', state.branch]);
        pushed = ` The partial result is on the branch \`${state.branch}\`.`;
      }
    }
  } catch (err) {
    warn(`could not push the partial branch: ${err.message}`);
  }
  return done(state, config, root, 'blocked', `Blocked: ${oneLine(sanitize(reason), 600)}${pushed}`, { label: state.mode === 'run' ? config.labels.blocked : config.labels.review });
}

function readResult(pending) {
  if (!fs.existsSync(pending.resultFile)) {
    throw new FactoryError(`the result of stage "${pending.name}" is missing: save the agent's JSON to ${pending.resultFile} and run next again`);
  }
  const text = fs.readFileSync(pending.resultFile, 'utf8');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let value;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new FactoryError(`${pending.resultFile} is not valid JSON (${err.message}); fix the file and run next again`);
  }
  const required = { triage: ['scores', 'actionable', 'tests'], plan: ['mode', 'title'], review: ['verdict'], 'merge-gate': [] }[pending.stage] || ['status'];
  const missing = required.filter((key) => value[key] === undefined);
  if (missing.length && !value.error) throw new FactoryError(`${pending.resultFile} lacks required field(s): ${missing.join(', ')}; ask the agent again or fix the file, then run next`);
  return value;
}

function record(state, pending, result) {
  state.stages.push({ stage: pending.name, model: pending.model, result });
}

/** Run queued agent tasks first; when the queue is empty, verify. */
function proceed(state, config, root) {
  if (state.queue.length) return agentAction(state, config, state.queue.shift());
  return verify(state, config, root);
}

function verify(state, config, root) {
  const gates = runGates(state, config);
  state.gates = gates.results;
  const summary = gates.results.map((gate) => `${gate.id}: ${gate.status}`).join(', ') || 'no commands configured';
  if (gates.fatal) { record(state, { name: 'gates' }, gates.fatal); return block(state, config, root, gates.fatal); }
  record(state, { name: 'gates' }, gates.ok ? `clean (${summary})` : `${gates.problems.length} problem(s) (${summary})`);

  if (gates.ok) {
    if (state.mode === 'feedback') return publishFeedback(state, config, root);
    state.diffFile = writeRunFile(state, 'change.diff', `${git(state.workDir, ['diff', state.baseSha, 'HEAD'])}\n`);
    if (!gates.files.length) return block(state, config, root, 'the agents produced no changes');
    return agentAction(state, config, { stage: 'review' });
  }

  let escalatedFrom = null;
  if (state.fixAttempts >= config.limits.fixAttempts) {
    const next = escalateTier(config, state.tier, state.escalations);
    if (!next) return block(state, config, root, `verification still fails after ${state.fixAttempts} fix attempt(s): ${gates.problems.map((problem) => problem.title).join('; ')}`);
    escalatedFrom = state.tier;
    state.escalatedFrom = state.escalatedFrom || state.tier;
    state.tier = next;
    state.escalations += 1;
    state.fixAttempts = 0;
    state.route.reasons.push(`escalated to ${next}: the gates still failed after the fix attempts`);
  }
  state.fixAttempts += 1;
  const forBuilder = gates.problems.filter((problem) => problem.kind !== 'missing-tests');
  if (forBuilder.length) state.queue.push({ stage: 'fix', kind: state.fixKind || 'verification', problems: forBuilder, escalatedFrom });
  for (const problem of gates.problems.filter((item) => item.kind === 'missing-tests')) {
    state.queue.push({ stage: 'test', category: problem.category, note: `The verification gate found no ${CATEGORY_NAMES[problem.category]} test file in the change. ${problem.detail}` });
  }
  return proceed(state, config, root);
}

const workSummary = (result) => `${result.status}${result.status === 'blocked' && result.blocked_reason ? `: ${result.blocked_reason}` : ''}`;

function advance(state, config, root) {
  const pending = state.pending;
  if (!pending) {
    if (state.done) return { action: 'done', issue: state.issue, status: state.done.status, message: state.done.message, pr: state.pr || null, branch: state.branch, runDir: state.runDir };
    throw new FactoryError('nothing is pending for this issue; use start');
  }
  if (pending.stage === 'answers') {
    const answers = fs.existsSync(pending.answersFile) ? fs.readFileSync(pending.answersFile, 'utf8').trim() : '';
    if (!answers) throw new FactoryError(`the answers to grill round ${pending.round} are missing: put the questions in ${pending.questionsFile} to the user, write their answers to ${pending.answersFile}, then run next again`);
    state.grill.rounds.push({ questions: pending.questions, answers });
    record(state, { name: pending.name }, `answered (${oneLine(answers, 80)})`);
    return agentAction(state, config, { stage: 'grill' });
  }
  const result = readResult(pending);
  const commit = () => commitAll(state, config, `factory(${pending.name}): ${oneLine(state.plan?.title || state.title, 60)} (#${state.issue})`);

  switch (pending.stage) {
    case 'triage': {
      state.triage = result;
      const route = routeTicket(result, config, { forceTier: state.forceTier });
      state.route = route;
      state.tier = route.tier;
      state.tests = route.tests;
      state.allowDecompose = route.decompose && !state.isSubtask;
      record(state, pending, `score ${route.score}/${MAX_SCORE} → ${route.tier}`);
      if (!result.actionable) {
        const questions = bullets((result.questions || []).map((question) => sanitize(question, 1000)));
        try { comment(state, state.issue, `The factory cannot start this issue without answers:\n\n${questions}\n\nAnswer here, then run \`/factory ${state.issue}\` again.`); } catch (err) { warn(err.message); }
        return done(state, config, root, 'needs-info', 'Needs clarification from a human', { label: config.labels.needsInfo });
      }
      if (config.tests.onMissingCommand === 'fail') {
        const missing = TEST_CATEGORIES.filter((category) => route.tests[category].needed && !route.tests[category].commandConfigured);
        if (missing.length) return block(state, config, root, `tests are needed (${missing.join(', ')}) but no command is configured for them in the factory config`);
      }
      if (needsGrill(config, route.score)) {
        state.grill = { asked: 0, settled: false, rounds: [], decisions: [], glossary: [], adrs: [], summary: '' };
        try {
          return agentAction(state, config, { stage: 'grill' });
        } catch (err) {
          return block(state, config, root, err.message);
        }
      }
      return agentAction(state, config, { stage: 'plan' });
    }
    case 'grill': {
      const { grill } = state;
      const open = result.status === 'settled' ? [] : (result.questions || []);
      Object.assign(grill, { summary: result.summary || '', decisions: result.decisions || [], glossary: result.glossary || [], adrs: result.adrs || [] });
      if (open.length && grill.asked < config.grill.maxRounds) {
        grill.asked += 1;
        record(state, pending, `round ${grill.asked}: ${open.length} question(s)`);
        state.pending = null;
        return askAction(state, open);
      }
      // Out of rounds: whatever is still open is decided by the agent's own recommendation.
      for (const item of open) grill.decisions.push({ topic: item.title, decision: item.recommendation, source: 'recommendation' });
      grill.settled = true;
      record(state, pending, `settled: ${grill.decisions.length} decision(s)`);
      return agentAction(state, config, { stage: 'plan' });
    }
    case 'plan': {
      state.plan = result;
      record(state, pending, result.mode === 'decompose' ? `decompose into ${result.subtasks?.length || 0} subtasks` : oneLine(result.title, 100));
      if (result.mode === 'decompose') {
        if (!state.allowDecompose || !result.subtasks?.length) return block(state, config, root, 'the planner returned a decomposition, which is not allowed for this issue');
        return decompose(state, config, root);
      }
      writeRunFile(state, 'plan.md', planMarkdown(result, state.grill));
      return agentAction(state, config, { stage: 'build' });
    }
    case 'build': {
      const changed = commit();
      record(state, pending, workSummary(result));
      if (result.status === 'no_changes_needed' && !changedFiles(state).length) {
        return done(state, config, root, 'no-changes', `No changes needed: ${oneLine(sanitize(result.summary), 600)}`, { label: config.labels.blocked });
      }
      if (result.status === 'blocked') {
        const next = escalateTier(config, state.tier, state.escalations);
        const reason = result.blocked_reason || result.summary || 'the builder could not complete the task';
        if (!next) return block(state, config, root, `the builder is blocked: ${reason}`);
        state.escalatedFrom = state.escalatedFrom || state.tier;
        state.tier = next;
        state.escalations += 1;
        state.route.reasons.push(`escalated to ${next}: the builder was blocked`);
        return agentAction(state, config, { stage: 'build', rescue: oneLine(reason, 1000) });
      }
      if (!changed && !changedFiles(state).length) return block(state, config, root, 'the builder reported success but changed nothing');
      state.build = result;
      for (const category of TEST_CATEGORIES) if (state.tests[category].needed) state.queue.push({ stage: 'test', category });
      return proceed(state, config, root);
    }
    case 'test': {
      commit();
      const { category } = pending.options;
      record(state, pending, workSummary(result));
      if (result.status === 'no_changes_needed' && config.tests[category].policy === 'auto') state.tests[category].waived = oneLine(result.summary, 400) || 'existing tests cover the change';
      if (result.suggested_command) state.tests[category].suggestedCommand = oneLine(result.suggested_command, 300);
      for (const bug of result.product_bugs || []) state.productBugs.push(`[${category}] ${oneLine(bug, 1000)}`);
      return proceed(state, config, root);
    }
    case 'fix': {
      commit();
      record(state, pending, workSummary(result));
      if (pending.options.kind === 'feedback') state.feedbackSummary = result.summary || '';
      else if (result.summary && state.build) state.build.fixNotes = [...(state.build.fixNotes || []), oneLine(result.summary, 600)];
      return proceed(state, config, root);
    }
    case 'review': {
      state.review = result;
      state.reviewsRun += 1;
      const blocking = (result.findings || []).filter((finding) => ['blocker', 'major'].includes(finding.severity));
      const rejected = result.verdict !== 'approve' || blocking.length > 0;
      record(state, pending, `${rejected ? 'request_changes' : 'approve'}${blocking.length ? ` (${blocking.length} blocking)` : ''}`);
      if (!rejected) {
        state.status = 'ready';
        state.rules = ruleReasons(config, state.triage, changedFiles(state));
        // Fixed rules or policy already demand a person: the agent is not even started.
        if (!config.merge.auto || config.pr.draft || state.rules.length) return publish(state, config, root);
        return agentAction(state, config, { stage: 'merge-gate' });
      }
      if (state.reviewsRun < config.limits.reviewRounds) {
        const problems = blocking.map((finding) => ({ title: `[${finding.severity}] ${finding.title}${finding.file ? ` (${finding.file}${finding.line ? `:${finding.line}` : ''})` : ''}`, detail: finding.details }));
        if (!problems.length) problems.push({ title: 'The reviewer requested changes', detail: result.summary });
        state.fixKind = 'review';
        state.fixAttempts = 0;
        state.queue.push({ stage: 'fix', kind: 'review', problems });
        return proceed(state, config, root);
      }
      if (config.pr.onUnresolvedReview === 'block') return block(state, config, root, `the reviewer still requests changes after ${state.reviewsRun} round(s)`);
      state.status = 'unresolved';
      state.rules = ruleReasons(config, state.triage, changedFiles(state));
      return publish(state, config, root);
    }
    case 'merge-gate': {
      state.mergeGate = result;
      record(state, pending, result.error ? `failed: ${oneLine(result.error)}` : `${result.decision} (risk ${result.risk || '?'})`);
      return publish(state, config, root);
    }
    default:
      throw new FactoryError(`unknown stage "${pending.stage}"`);
  }
}

// ---------------------------------------------------------------------------------------
// Publishing

function renderPrBody(state, config, merge) {
  const safe = (text, max) => sanitize(text, max);
  const parts = [safe(state.build?.summary || state.plan?.approach || '', 6000), '', `Closes #${state.issue}`];
  if (state.build?.changes?.length) parts.push('', '## Changes', '', bullets(state.build.changes.map((item) => safe(item, 500))));
  if (state.grill?.settled && state.grill.decisions.length) {
    parts.push('', '<details><summary>Design decisions (grill-with-docs)</summary>', '', bullets(state.grill.decisions.map((item) => `**${safe(item.topic, 200)}**: ${safe(item.decision, 600)} (${item.source})`)), '', '</details>');
  }
  if (state.plan?.approach) parts.push('', '<details><summary>Plan</summary>', '', safe(planMarkdown(state.plan, state.grill), 12000), '', '</details>');

  parts.push('', '## Verification', '');
  parts.push((state.gates || []).length ? state.gates.map((gate) => `- ${gate.label} (\`${gate.command}\`): **${gate.status}**`).join('\n') : '- No gate commands are configured; nothing was run automatically.');
  parts.push('');
  for (const category of TEST_CATEGORIES) {
    const info = state.tests[category];
    let line = `- ${CATEGORY_NAMES[category]} tests: `;
    if (!info.needed) line += `not needed (${safe(info.reason, 300)})`;
    else if (info.waived) line += `the test agent judged them unnecessary: ${safe(info.waived, 400)}`;
    else line += `${(info.files || []).length} file(s)`;
    if (info.needed && !info.commandConfigured) line += `. ⚠️ No command is configured, so the gate did not run them${info.suggestedCommand ? ` (suggested: \`${safe(info.suggestedCommand, 300)}\`)` : ''}`;
    parts.push(line);
  }

  if (state.review) {
    parts.push('', '## Review', '', `Verdict: **${state.status === 'ready' ? 'approved' : 'changes requested — unresolved'}** (${state.reviewsRun} round(s))`, '', safe(state.review.summary || '', 3000));
    const findings = (state.review.findings || []).filter((finding) => state.status !== 'ready' || !['blocker', 'major'].includes(finding.severity));
    if (findings.length) parts.push('', bullets(findings.map((finding) => `**${finding.severity}** ${safe(finding.title, 300)}${finding.file ? ` (\`${finding.file}${finding.line ? `:${finding.line}` : ''}\`)` : ''}: ${safe(finding.details || '', 800)}`)));
  }

  parts.push('', '## Merge', '');
  if (merge.decision === 'auto') parts.push(`Merged automatically: the merge gate found nothing that needs a person.${merge.summary ? ` ${safe(merge.summary, 600)}` : ''}`);
  else {
    parts.push('**A person must review and merge this pull request.**', '', bullets(merge.reasons.map((reason) => safe(reason, 400))));
    if (merge.hotspots.length) parts.push('', 'Look here first:', '', bullets(merge.hotspots.map((spot) => `\`${spot.file}${spot.line ? `:${spot.line}` : ''}\` — ${safe(spot.why, 300)}`)));
  }
  if (state.plan?.open_questions?.length) parts.push('', '## Decisions to confirm', '', bullets(state.plan.open_questions.map((item) => safe(item, 500))));
  parts.push('', '---', `Software Factory (local) · tier \`${state.tier}\` · ${state.stages.filter((stage) => stage.model).length} agent stages`);
  return parts.join('\n');
}

function publish(state, config, root) {
  // Re-check what is actually being pushed; nothing an agent wrote can clear these.
  const files = changedFiles(state);
  if (!state.branch.startsWith(config.branchPrefix)) return block(state, config, root, `unexpected branch name ${state.branch}`);
  if (!files.length) return block(state, config, root, 'there is nothing to publish');
  if (files.length > config.security.maxChangedFiles) return block(state, config, root, 'the change is larger than security.maxChangedFiles');
  const violations = files.filter((file) => matchAny(file.path, config.security.protectedPaths));
  if (violations.length) return block(state, config, root, `protected paths were changed: ${violations.map((file) => file.path).join(', ')}`);

  const merge = decideMerge({ config, status: state.status, rules: ruleReasons(config, state.triage, files), gate: state.mergeGate });
  state.merge = merge;
  const draft = config.pr.draft || state.status !== 'ready';

  git(state.workDir, ['push', '-q', '-u', '--force-with-lease', 'origin', state.branch]);
  const existing = JSON.parse(gh(['pr', 'list', '--head', state.branch, '--state', 'open', '--json', 'number,url']).out || '[]')[0];
  const bodyFile = writeRunFile(state, 'pr-body.md', renderPrBody(state, config, merge));
  const title = oneLine(sanitize(state.plan?.title || state.title), 100);
  if (existing) {
    state.pr = existing.url;
    gh(['pr', 'edit', existing.url, '--title', title, '--body-file', bodyFile]);
  } else {
    const args = ['pr', 'create', '--base', state.baseBranch, '--head', state.branch, '--title', title, '--body-file', bodyFile];
    if (draft) args.push('--draft');
    state.pr = gh(args).out.split('\n').filter((line) => line.startsWith('http')).pop();
  }
  saveState(state);

  let outcome;
  if (merge.decision === 'auto') {
    gh(['pr', 'edit', state.pr, '--add-label', config.labels.autoMerge], { allowFail: true });
    const flag = `--${config.merge.method}`;
    let merged = config.merge.strategy === 'auto' ? gh(['pr', 'merge', state.pr, '--auto', flag], { allowFail: true }) : { code: 1 };
    let how = 'auto-merge enabled; GitHub merges it when the required checks pass';
    if (merged.code !== 0) {
      merged = gh(['pr', 'merge', state.pr, flag], { allowFail: true });
      how = 'merged';
    }
    if (merged.code === 0) outcome = `Pull request opened and ${how}: ${state.pr}`;
    else {
      // A merge GitHub refused resolves to a person.
      gh(['pr', 'edit', state.pr, '--remove-label', config.labels.autoMerge, '--add-label', config.labels.humanReview], { allowFail: true });
      outcome = `Pull request opened: ${state.pr}. GitHub refused the automatic merge (${oneLine(merged.err, 200)}), so a person must merge it`;
    }
  } else {
    const args = ['pr', 'edit', state.pr, '--add-label', config.labels.humanReview];
    if (config.merge.reviewers.length && !draft) args.push('--add-reviewer', config.merge.reviewers.join(','));
    gh(args, { allowFail: true });
    outcome = `${draft ? 'Draft pull request' : 'Pull request'} opened, waiting for a human review: ${state.pr}`;
  }
  record(state, { name: 'publish' }, merge.decision === 'auto' ? 'auto-merge' : 'human review');
  return done(state, config, root, 'pr-open', outcome, { label: config.labels.review });
}

function publishFeedback(state, config, root) {
  const remote = git(state.workDir, ['ls-remote', 'origin', `refs/heads/${state.branch}`]).split(/\s+/)[0];
  if (remote !== state.remoteSha) return block(state, config, root, 'someone changed the pull request branch in the meantime; nothing was pushed');
  const files = changedFiles(state);
  const violations = files.filter((file) => matchAny(file.path, config.security.protectedPaths));
  if (violations.length) return block(state, config, root, `protected paths were changed: ${violations.map((file) => file.path).join(', ')}`);
  if (git(state.workDir, ['rev-parse', 'HEAD']) === state.remoteSha) return block(state, config, root, 'the builder made no changes for this feedback');
  git(state.workDir, ['push', '-q', 'origin', state.branch]);
  const gates = (state.gates || []).map((gate) => `- ${gate.label}: **${gate.status}**`).join('\n') || '- No gate commands are configured.';
  try { comment(state, state.prNumber, `Feedback addressed in new commits on \`${state.branch}\`.\n\n${sanitize(state.feedbackSummary || '', 4000)}\n\n${gates}`); } catch (err) { warn(err.message); }
  record(state, { name: 'publish' }, 'pushed');
  return done(state, config, root, 'pr-updated', `Feedback addressed; new commits pushed to ${state.pr}`, { label: config.labels.review });
}

function decompose(state, config, root) {
  const subtasks = state.plan.subtasks.slice(0, config.limits.maxSubtasks);
  const numbers = [];
  for (const subtask of subtasks) {
    const deps = (subtask.depends_on || []).map((index) => numbers[index]).filter(Boolean);
    const body = [sanitize(subtask.body, 20000), '', '---', `Part of #${state.issue}.`, ...deps.map((number) => `Blocked by #${number}`), '', SUBTASK_MARKER].join('\n');
    const file = writeRunFile(state, `subtask-${numbers.length + 1}.md`, body);
    const url = gh(['issue', 'create', '--title', oneLine(sanitize(subtask.title), 200), '--body-file', file, '--label', config.labels.trigger]).out.split('\n').pop();
    numbers.push(Number(url.match(/(\d+)\s*$/)?.[1]));
  }
  state.subtasks = numbers;
  try { comment(state, state.issue, `Split into sub-issues:\n\n${bullets(numbers.map((number) => `#${number}`))}\n\nRun \`/factory\` to work through them in dependency order.`); } catch (err) { warn(err.message); }
  return done(state, config, root, 'decomposed', `Split into ${numbers.length} sub-issues: ${numbers.map((number) => `#${number}`).join(', ')}`, { label: config.labels.decomposed });
}

// ---------------------------------------------------------------------------------------
// Commands

function newState(root, repo, issue) {
  return {
    version: 1, mode: 'run', repo, issue, root, runDir: runDirFor(root, issue), stages: [], queue: [], productBugs: [],
    fixAttempts: 0, escalations: 0, reviewsRun: 0, seq: 0, tests: {}, pending: null, done: null,
  };
}

function runSetup(state, config) {
  for (const [index, command] of (config.commands.setup || []).entries()) {
    const logFile = `${state.runDir}/gates/setup-${index + 1}.log`;
    const result = runCommand(command, { root: state.root, cwd: state.workDir, logFile, timeoutMinutes: config.timeouts.setupMinutes });
    if (result.status !== 'pass') return `setup command \`${command}\` failed (${result.status}); log: ${logFile}`;
  }
  return null;
}

function cmdStart(args, config, root) {
  const issueNumber = Number(args._[0]);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new FactoryError('usage: start <issue-number> [tier=<name>] [--restart]');
  const previous = loadState(root, issueNumber);
  if (previous?.pending?.stage === 'answers' && !args.restart) return askAction(previous, previous.pending.questions);
  if (previous?.pending && !args.restart) {
    // Resume an interrupted run where it stopped.
    const p = previous.pending;
    return { action: 'agent', resumed: true, issue: previous.issue, stage: p.name, agent: p.agent, model: p.model, effort: p.effort, briefFile: p.briefFile, resultFile: p.resultFile, workDir: previous.workDir,
      instruction: `Resuming. Run the ${p.agent} subagent (model ${p.model}, effort ${p.effort}) with the prompt: "Read your brief at ${p.briefFile} and carry it out." Save its JSON to ${p.resultFile}, then run: next ${previous.issue}. To start over instead, run start ${previous.issue} --restart` };
  }

  const repo = ghRepo();
  const issue = fetchIssue(issueNumber);
  if (String(issue.state).toUpperCase() !== 'OPEN') throw new FactoryError(`issue #${issueNumber} is not open`);
  const labels = labelNames(issue.labels);
  const state = newState(root, repo, issueNumber);
  if (previous) { removeWorkspace(previous, root); fs.rmSync(previous.runDir, { recursive: true, force: true }); state.commentId = previous.commentId; }
  state.title = issue.title;
  state.isSubtask = String(issue.body || '').includes(SUBTASK_MARKER);
  const labelTier = labels.find((name) => name.startsWith(config.labels.tierPrefix))?.slice(config.labels.tierPrefix.length);
  state.forceTier = (typeof args.tier === 'string' ? args.tier.toLowerCase() : null) || labelTier || null;
  state.baseBranch = baseBranch(config, root);
  git(root, ['fetch', '-q', 'origin', state.baseBranch]);
  state.baseSha = git(root, ['rev-parse', `origin/${state.baseBranch}`]);
  state.branch = `${config.branchPrefix}issue-${issueNumber}-${slugify(issue.title)}`;
  git(root, ['branch', '-D', state.branch], { allowFail: true });
  prepareWorkspace(state, config, root, state.baseSha);
  writeRunFile(state, 'issue.md', renderIssue(issue, config));
  setStateLabel(state, config, config.labels.inProgress);
  const setupError = runSetup(state, config);
  if (setupError) return block(state, config, root, setupError);
  return agentAction(state, config, { stage: 'triage' });
}

function cmdNext(args, config, root) {
  const issueNumber = Number(args._[0]);
  const state = loadState(root, issueNumber);
  if (!state) throw new FactoryError(`no run for issue #${args._[0]}; use start`);
  return advance(state, config, root);
}

function cmdBlock(args, config, root) {
  const state = loadState(root, Number(args._[0]));
  if (!state) throw new FactoryError(`no run for issue #${args._[0]}`);
  return block(state, config, root, typeof args.reason === 'string' ? args.reason : 'stopped by the operator');
}

function cmdFeedback(args, config, root) {
  const prNumber = Number(args._[0]);
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new FactoryError('usage: feedback <pr-number> [--note "<text>"]');
  const repo = ghRepo();
  const pr = JSON.parse(gh(['pr', 'view', String(prNumber), '--json', 'number,title,url,state,headRefName,baseRefName,isCrossRepository,reviews']).out);
  if (String(pr.state).toUpperCase() !== 'OPEN') throw new FactoryError(`pull request #${prNumber} is not open`);
  if (pr.isCrossRepository || !pr.headRefName.startsWith(config.branchPrefix)) throw new FactoryError(`pull request #${prNumber} was not opened by the factory`);
  const issueNumber = Number(pr.headRefName.match(/issue-(\d+)/)?.[1]);
  if (!issueNumber) throw new FactoryError(`cannot tell which issue ${pr.headRefName} belongs to`);

  const previous = loadState(root, issueNumber);
  const state = previous?.triage ? previous : newState(root, repo, issueNumber);
  if (previous) removeWorkspace(previous, root);
  Object.assign(state, { mode: 'feedback', repo, done: null, pending: null, queue: [], fixAttempts: 0, fixKind: 'feedback', prNumber, pr: pr.url, branch: pr.headRefName, baseBranch: pr.baseRefName });
  state.title = state.title || pr.title;
  const requested = typeof args.tier === 'string' ? args.tier.toLowerCase() : null;
  state.tier = (config.routing.tierOrder.includes(requested) && requested) || state.tier || 'sonnet';
  state.route = state.route || { reasons: [], score: 0 };
  for (const category of TEST_CATEGORIES) state.tests[category] = state.tests[category] || { needed: false, reason: 'feedback run' };

  git(root, ['fetch', '-q', 'origin', state.baseBranch, state.branch]);
  state.remoteSha = git(root, ['rev-parse', `origin/${state.branch}`]);
  state.baseSha = git(root, ['merge-base', `origin/${state.baseBranch}`, state.remoteSha]);
  prepareWorkspace(state, config, root, state.remoteSha, { reuseBranch: true });
  if (!fs.existsSync(issueFile(state))) writeRunFile(state, 'issue.md', renderIssue(fetchIssue(issueNumber), config));

  const problems = [];
  if (typeof args.note === 'string' && args.note.trim()) problems.push({ title: 'Instruction from the maintainer', detail: args.note.trim() });
  for (const review of (pr.reviews || []).filter((item) => isTrusted(item, config) && item.body?.trim())) {
    problems.push({ title: `Review by ${review.author?.login || 'a maintainer'} (${String(review.state || '').toLowerCase()})`, detail: review.body.trim() });
  }
  const inline = JSON.parse(gh(['api', `repos/${repo}/pulls/${prNumber}/comments?per_page=100`]).out || '[]');
  for (const item of inline.filter((entry) => isTrusted(entry, config))) {
    problems.push({ title: `Review comment on ${item.path ? `${item.path}${item.line ? `:${item.line}` : ''}` : 'general'} by ${item.user?.login || 'a maintainer'}`,
      detail: [item.diff_hunk ? `Code under discussion:\n${item.diff_hunk}` : '', item.body || ''].filter(Boolean).join('\n\n') });
  }
  if (!problems.length) { removeWorkspace(state, root); throw new FactoryError('no feedback found: pass --note "<what to change>" or leave review comments on the pull request'); }
  const setupError = runSetup(state, config);
  if (setupError) return block(state, config, root, setupError);
  state.queue.push({ stage: 'fix', kind: 'feedback', problems });
  return proceed(state, config, root);
}

/** Open issues with the trigger label that can start now, in the order they would run. */
function cmdQueue(config) {
  const issues = JSON.parse(gh(['issue', 'list', '--label', config.labels.trigger, '--state', 'open', '--limit', '100', '--json', 'number,title,labels,body']).out || '[]');
  const busy = stateLabels(config);
  const ready = [];
  const waiting = [];
  const stateCache = new Map();
  const isClosed = (number) => {
    if (!stateCache.has(number)) {
      const view = gh(['issue', 'view', String(number), '--json', 'state'], { allowFail: true });
      stateCache.set(number, view.code === 0 && String(JSON.parse(view.out).state).toUpperCase() === 'CLOSED');
    }
    return stateCache.get(number);
  };
  for (const issue of issues.sort((a, b) => a.number - b.number)) {
    const names = labelNames(issue.labels);
    const held = names.find((name) => busy.includes(name));
    if (held) { waiting.push({ number: issue.number, title: issue.title, reason: held }); continue; }
    const open = parseDependencies(issue.body).filter((number) => !isClosed(number));
    if (open.length) waiting.push({ number: issue.number, title: issue.title, reason: `blocked by ${open.map((number) => `#${number}`).join(', ')}` });
    else ready.push({ number: issue.number, title: issue.title });
  }
  return { action: 'queue', ready, waiting };
}

function labelDefinitions(config) {
  const { labels, routing } = config;
  return [
    [labels.trigger, '5319e7', 'Hand this issue to the Software Factory'],
    [labels.inProgress, 'fbca04', 'Factory: agents are working on it'],
    [labels.needsInfo, 'd876e3', 'Factory: needs clarification from a human'],
    [labels.blocked, 'b60205', 'Factory: stopped, needs a human'],
    [labels.review, '0e8a16', 'Factory: pull request opened'],
    [labels.decomposed, '1d76db', 'Factory: split into sub-issues'],
    [labels.humanReview, 'e99695', 'Factory: sensitive change, a person must review and merge'],
    [labels.autoMerge, 'bfdadc', 'Factory: merged automatically after the merge gate cleared it'],
    ...routing.tierOrder.map((tier) => [`${labels.tierPrefix}${tier}`, 'ededed', `Factory: force the "${tier}" tier for this issue`]),
  ];
}

function cmdLabels(config) {
  const created = [];
  for (const [name, color, description] of labelDefinitions(config)) {
    gh(['label', 'create', name, '--color', color, '--description', description, '--force']);
    created.push(name);
  }
  return { action: 'labels', created };
}

/** A plain `claude` subcommand. FACTORY_CLAUDE_BIN can point at a replacement (used by tests). */
function claudeCli(args) {
  const bin = process.env.FACTORY_CLAUDE_BIN;
  if (bin && /\.m?js$/.test(bin)) return exec(process.execPath, [bin, ...args], { allowFail: true });
  // On Windows `claude` may be a .cmd shim, which only runs through the shell; the
  // arguments here are fixed words, so that is safe.
  const result = spawnSync(bin || 'claude', args, { encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' });
  if (result.error) return { code: 1, out: '', err: result.error.message };
  return { code: result.status, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}

/** Check grill-with-docs and the skills it uses; with --install, install the plugin that ships them. */
function cmdSkills(args, config, root) {
  if (!config.grill.enabled) return { action: 'skills', ok: true, skipped: true, found: [], missing: [] };
  let status = grillSkillStatus(root);
  let installed = null;
  if (status.missing.length && args.install) {
    const result = claudeCli(['plugin', 'install', GRILL_PLUGIN]);
    installed = { command: `claude plugin install ${GRILL_PLUGIN}`, ok: result.code === 0, output: oneLine(`${result.out} ${result.err || ''}`, 600) };
    status = grillSkillStatus(root);
  }
  return {
    action: 'skills', ok: !status.missing.length, found: status.found, missing: status.missing, installed,
    ...(status.missing.length ? { instruction: `Install them with: claude plugin install ${GRILL_PLUGIN} (or: npx skills@latest add mattpocock/skills, picking ${[GRILL_SKILL, ...GRILL_DEPENDENCIES].join(', ')}), then run skills again.` } : {}),
  };
}

function cmdDoctor(root) {
  const checks = [];
  const check = (name, fn) => {
    try { checks.push({ name, ok: true, detail: fn() || '' }); } catch (err) { checks.push({ name, ok: false, detail: err.message }); }
  };
  let config = null;
  check('Node.js 20+', () => { if (Number(process.versions.node.split('.')[0]) < 20) throw new Error(`found ${process.versions.node}`); return process.versions.node; });
  check('config.json', () => { config = loadConfig(); return CONFIG_FILE; });
  check('git remote "origin"', () => git(root, ['remote', 'get-url', 'origin']));
  check('GitHub CLI is authenticated', () => { gh(['auth', 'status']); return ghRepo(); });
  check('agents installed', () => {
    const dir = path.join(root, '.claude', 'agents');
    const need = ['triage', 'grill', 'planner', 'builder', 'test-unit', 'test-integration', 'test-ui', 'reviewer', 'merge-gate'].map((name) => `factory-${name}.md`);
    const missing = need.filter((name) => !fs.existsSync(path.join(dir, name)));
    if (missing.length) throw new Error(`missing in .claude/agents: ${missing.join(', ')}`);
    return `${need.length} agents`;
  });
  if (config?.grill?.enabled) {
    check(`skill ${GRILL_SKILL}`, () => {
      const { found, missing } = grillSkillStatus(root);
      if (missing.length) throw new Error(`not installed completely (missing: ${missing.join(', ')}); complex tickets cannot be grilled. Run /factory-init, or: claude plugin install ${GRILL_PLUGIN}`);
      return found.map((skill) => `${skill.name} (${skill.kind})`).join(', ');
    });
  }
  check(`machine env (${MACHINE_ENV_FILE})`, () => {
    if (!fs.existsSync(path.join(root, MACHINE_ENV_FILE))) return 'none (optional)';
    const keys = Object.keys(machineEnv(root));
    return keys.length ? `sets ${keys.join(', ')}` : 'no values';
  });
  if (config) {
    const gates = gatePlan(config);
    checks.push({ name: 'gate commands', ok: gates.length > 0, warning: true, detail: gates.length ? gates.map((gate) => gate.id).join(', ') : 'none configured: nothing will be verified automatically; run /factory-init' });
  }
  return { action: 'doctor', ok: checks.every((item) => item.ok || item.warning), checks };
}

const USAGE = `Software Factory (local)

Usage: node .claude/skills/factory/scripts/factory.mjs <command>

  start <issue> [tier=<name>] [--restart]   Begin (or resume) the pipeline for an issue
  next <issue>                              Take in the last agent's result and decide the next step
  feedback <pr> [--note "<text>"]           Address review feedback on a factory pull request
  block <issue> --reason "<text>"           Stop a run and mark the issue blocked
  queue                                     List issues with the factory label that can start now
  skills [--install]                        Check that grill-with-docs is installed; install it if not
  labels                                    Create the factory labels in the GitHub repository
  doctor                                    Check that the factory can run here

Every command prints one JSON action. "agent": run that subagent, save its JSON to resultFile,
call next. "ask": put the questions to the user, save the answers to answersFile, call next.
"done": the run is finished.
`;

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (!command || ['help', '--help', '-h'].includes(command)) { console.log(USAGE); return 0; }
  const root = repoRoot();
  let out;
  if (command === 'doctor') out = cmdDoctor(root);
  else {
    const config = loadConfig();
    // A broken machine env file stops the command before anything changes, not halfway through a gate.
    if (['start', 'next', 'feedback'].includes(command)) machineEnv(root);
    if (command === 'start') out = cmdStart(args, config, root);
    else if (command === 'next') out = cmdNext(args, config, root);
    else if (command === 'feedback') out = cmdFeedback(args, config, root);
    else if (command === 'block') out = cmdBlock(args, config, root);
    else if (command === 'queue') out = cmdQueue(config);
    else if (command === 'labels') out = cmdLabels(config);
    else if (command === 'skills') out = cmdSkills(args, config, root);
    else throw new FactoryError(`unknown command "${command}"\n\n${USAGE}`);
  }
  console.log(JSON.stringify(out, null, 2));
  return ['doctor', 'skills'].includes(out.action) && !out.ok ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (err) {
    console.log(JSON.stringify({ action: 'error', message: err.message }, null, 2));
    if (process.env.FACTORY_DEBUG) console.error(err.stack);
    process.exit(1);
  }
}
