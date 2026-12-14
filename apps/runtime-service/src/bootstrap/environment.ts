import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { readOptionalTextFile } from '@hi-harness/fs';

export const projectRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const applicationKeys = [
  'HH_HOST',
  'HH_PORT',
  'HH_DATA_DIR',
  'HH_INGESTION_CONFIG',
  'HH_RUNTIME_CONFIG',
  'HH_CONFIG',
  'HH_LOG_LEVEL',
  'HH_DECISION_TOKEN',
  'HH_UBA_USER_EMAIL',
] as const;

/** 配置来源固定，不跟随 Agent 的工作目录。 */
export async function loadEnvironment(
  env: Record<string, string | undefined> = process.env,
  root: string = projectRoot,
): Promise<void> {
  const explicitFile = env['HH_ENV_FILE'];
  if (explicitFile !== undefined && (!explicitFile.trim() || !path.isAbsolute(explicitFile))) {
    throw new Error('HH_ENV_FILE must be an absolute file path');
  }
  const filename = explicitFile ?? path.join(root, '.env');
  const content = await readOptionalTextFile(filename);
  if (content === null) {
    if (explicitFile !== undefined) throw new Error('Configured HH_ENV_FILE does not exist');
    return;
  }
  const parsed = parseEnv(content);
  for (const key of applicationKeys) {
    if (env[key] === undefined && parsed[key] !== undefined) env[key] = parsed[key];
  }
}
