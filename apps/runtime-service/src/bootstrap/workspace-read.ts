import path from 'node:path';
import { ApplicationError, type RequestContext } from '@hi-harness/contracts';
import { readWorkspaceText, WorkspaceReadError } from '@hi-harness/fs';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import { subagentResultDirectory } from './conversations/subagent-results.js';

/** 先按宿主身份授权 PA、Goal 或子任务结果，再读取模型提供的路径。 */
export function createWorkspaceReader(options: {
  workspace(context: RequestContext): Promise<string>;
  goals: SqliteStorageHandle['goals'];
  goalsRoot: string;
  subagentResultsRoot: string;
}) {
  return async (context: RequestContext, filename: string): Promise<string> => {
    if (!path.isAbsolute(filename) || /[\u0000-\u001f\u007f]/.test(filename))
      throw new ApplicationError('invalid_request', 'An absolute workspace file path is required');
    const resolved = path.resolve(filename);
    const workspace = path.resolve(await options.workspace(context));
    let root = workspace;
    if (!resolved.startsWith(workspace + path.sep)) {
      const resultsRoot = path.resolve(options.subagentResultsRoot);
      if (resolved.startsWith(subagentResultDirectory(resultsRoot, context) + path.sep)) {
        // 从系统根检查相对路径，防止身份分区目录本身被符号链接替换。
        root = resultsRoot;
      } else {
        root = path.resolve(options.goalsRoot);
        if (!resolved.startsWith(root + path.sep))
          throw new ApplicationError('not_found', 'Workspace file not found');
        const goalId = path.relative(root, resolved).split(path.sep)[0]!;
        const goal = await options.goals.get(context.scope, goalId);
        if (!goal || goal.ownerPrincipalId !== context.principalId)
          throw new ApplicationError('not_found', 'Workspace file not found');
      }
    }
    try {
      return await readWorkspaceText(root, path.relative(root, resolved));
    } catch (error) {
      if (error instanceof WorkspaceReadError)
        throw new ApplicationError(
          error.code === 'too_large'
            ? 'too_large'
            : error.code === 'not_found'
              ? 'not_found'
              : 'invalid_request',
          'Workspace file cannot be read',
        );
      throw error;
    }
  };
}
