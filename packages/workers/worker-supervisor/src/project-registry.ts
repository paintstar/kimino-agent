import fs from 'node:fs';
import os from 'node:os';
import { parse as parseYaml } from 'yaml';
import {
  WORKER_DRIVER_IDS,
  WorkerProjectConfigSchema,
  expandHomePath,
  type KiminoConfig,
  type WorkerDelegateRequest,
  type WorkerDriverContract,
  type WorkerDriverId,
  type WorkerProjectDescriptor,
} from '@kimino/core';

import { inferHomeDirFromConfig } from './worktree-manager.js';

export interface ProjectRegistryOptions {
  config: KiminoConfig;
  projectsRegistryPath?: string;
  homeDir?: string;
}

const CC_KEYWORDS: readonly RegExp[] = [
  /架构/,
  /重构/,
  /跨文件/,
  /跨模块/,
  /模块拆分/,
  /拆包/,
  /迁移/,
  /微内核/,
  /设计模式/,
  /\barchitect(?:ure|ural)?\b/i,
  /\brefactor(?:ing)?\b/i,
  /\bcross[- ]file\b/i,
  /\bmulti[- ]file\b/i,
  /\bredesign\b/i,
  /\bmigrat(?:e|ion)\b/i,
  /\bmonorepo\b/i,
  /\bdecoupl(?:e|ing)\b/i,
];

const CODEX_KEYWORDS: readonly RegExp[] = [
  /代码审查/,
  /审查/,
  /审计/,
  /边界清晰/,
  /单测/,
  /单元测试/,
  /测试补全/,
  /算法/,
  /修复/,
  /排查/,
  /\bcode[- ]review\b/i,
  /\breview\b/i,
  /\baudit\b/i,
  /\bbugfix\b/i,
  /\bfix\s+bug\b/i,
  /\bunit[- ]test(?:s)?\b/i,
  /\bbounded\b/i,
  /\bimplement\b/i,
  /\bregression\b/i,
];

const AGY_KEYWORDS: readonly RegExp[] = [
  /前端/,
  /多模态/,
  /界面/,
  /视觉/,
  /样式/,
  /动画/,
  /组件/,
  /页面/,
  /截图/,
  /设计稿/,
  /谷歌/,
  /\bfrontend\b/i,
  /\bfront[- ]end\b/i,
  /\bmultimodal\b/i,
  /\bvision\b/i,
  /\bui\b/i,
  /\bux\b/i,
  /\bcss\b/i,
  /\btailwind\b/i,
  /\breact\b/i,
  /\bvue\b/i,
  /\bhtml\b/i,
  /\bcanvas\b/i,
  /\bfigma\b/i,
  /\bscreenshot\b/i,
  /\bgoogle\b/i,
  /\bgemini\b/i,
  /\bandroid\b/i,
  /\bfirebase\b/i,
  /\bchrome\b/i,
  /\bwebview\b/i,
];

/**
 * Infers the best-suited coding agent driver (`cc` / `codex` / `agy`) from task semantics:
 * - Architecture / cross-file refactoring -> `'cc'`
 * - Well-bounded implementation / Code Review / unit tests -> `'codex'`
 * - Multimodal / Frontend / UI / Google ecosystem -> `'agy'`
 */
export function inferDriverFromSemantics(
  title: string,
  instruction: string,
  fallbackDriver: WorkerDriverId = 'agy',
): WorkerDriverId {
  const combined = `${title}\n${instruction}`;

  // Check explicit natural-language named directives first
  if (/(?:让|用|交给|委派给?)\s*(?:claude(?:\s*code)?|cc)\b/i.test(combined)) {
    return 'cc';
  }
  if (/(?:让|用|交给|委派给?)\s*codex\b/i.test(combined)) {
    return 'codex';
  }
  if (/(?:让|用|交给|委派给?)\s*(?:antigravity|agy)\b/i.test(combined)) {
    return 'agy';
  }

  let ccScore = 0;
  let codexScore = 0;
  let agyScore = 0;

  for (const pattern of CC_KEYWORDS) {
    if (pattern.test(combined)) {
      ccScore += 1;
    }
  }
  for (const pattern of CODEX_KEYWORDS) {
    if (pattern.test(combined)) {
      codexScore += 1;
    }
  }
  for (const pattern of AGY_KEYWORDS) {
    if (pattern.test(combined)) {
      agyScore += 1;
    }
  }

  const maxScore = Math.max(ccScore, codexScore, agyScore);
  if (maxScore === 0) {
    return fallbackDriver;
  }

  if (ccScore === maxScore && ccScore > codexScore && ccScore > agyScore) {
    return 'cc';
  }
  if (codexScore === maxScore && codexScore > agyScore && codexScore > ccScore) {
    return 'codex';
  }
  if (agyScore === maxScore && agyScore > ccScore && agyScore > codexScore) {
    return 'agy';
  }

  // Deterministic tie-breaking: cc > codex > agy
  if (ccScore === maxScore) return 'cc';
  if (codexScore === maxScore) return 'codex';
  return 'agy';
}

export class ProjectRegistry {
  private readonly config: KiminoConfig;
  private readonly homeDir: string;
  private readonly registryPath: string;

  constructor(options: ProjectRegistryOptions) {
    this.config = options.config;
    this.homeDir = options.homeDir ?? inferHomeDirFromConfig(options.config) ?? os.homedir();
    const rawRegistryPath =
      options.projectsRegistryPath ?? options.config.workers.projectsRegistryPath;
    this.registryPath = expandHomePath(rawRegistryPath, this.homeDir);
  }

  listProjects(): WorkerProjectDescriptor[] {
    const byId = new Map<string, WorkerProjectDescriptor>();

    for (const inlineProject of this.config.workers.projects) {
      byId.set(inlineProject.id, {
        id: inlineProject.id,
        name: inlineProject.name,
        repoPath: expandHomePath(inlineProject.repoPath, this.homeDir),
        defaultBranch: inlineProject.defaultBranch,
        preferredDriver: inlineProject.preferredDriver,
        policy: inlineProject.policy,
        verifyCommands: [...inlineProject.verifyCommands],
      });
    }

    if (fs.existsSync(this.registryPath)) {
      const rawYaml = fs.readFileSync(this.registryPath, 'utf8');
      const parsed: unknown = parseYaml(rawYaml);
      const rawEntries: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed !== null &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { projects?: unknown }).projects)
          ? ((parsed as { projects: unknown[] }).projects ?? [])
          : [];

      for (const entry of rawEntries) {
        const validated = WorkerProjectConfigSchema.parse(entry);
        byId.set(validated.id, {
          id: validated.id,
          name: validated.name,
          repoPath: expandHomePath(validated.repoPath, this.homeDir),
          defaultBranch: validated.defaultBranch,
          preferredDriver: validated.preferredDriver,
          policy: validated.policy,
          verifyCommands: [...validated.verifyCommands],
        });
      }
    }

    return Array.from(byId.values());
  }

  getProject(projectId: string): WorkerProjectDescriptor | undefined {
    return this.listProjects().find((p) => p.id === projectId);
  }

  async selectDriverForRequest(
    request: WorkerDelegateRequest,
    project: WorkerProjectDescriptor | undefined,
    drivers: ReadonlyMap<WorkerDriverId, WorkerDriverContract>,
  ): Promise<WorkerDriverContract> {
    if (request.driver) {
      const explicitDriver = drivers.get(request.driver);
      if (!explicitDriver) {
        throw new Error(`Requested worker driver "${request.driver}" is not registered`);
      }
      const available = await explicitDriver.isAvailable();
      if (!available) {
        throw new Error(`Requested worker driver "${request.driver}" is currently unavailable`);
      }
      return explicitDriver;
    }

    const semanticPick = inferDriverFromSemantics(
      request.title,
      request.instruction,
      this.config.workers.defaultDriver,
    );

    const candidates: WorkerDriverId[] = [];
    const pushCandidate = (id: WorkerDriverId | undefined): void => {
      if (id && !candidates.includes(id)) {
        candidates.push(id);
      }
    };

    if (project) {
      pushCandidate(project.preferredDriver);
    }
    pushCandidate(semanticPick);
    pushCandidate(this.config.workers.defaultDriver);
    for (const id of WORKER_DRIVER_IDS) {
      pushCandidate(id);
    }

    for (const candidateId of candidates) {
      const driver = drivers.get(candidateId);
      if (!driver) {
        continue;
      }
      try {
        if (await driver.isAvailable()) {
          return driver;
        }
      } catch {
        // Ignore transient availability check failure and try next fallback driver
      }
    }

    throw new Error(
      `No available worker driver registered for task "${request.title}" (checked: ${candidates.join(', ')})`,
    );
  }
}
