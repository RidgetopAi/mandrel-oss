// Every loop test runs git without the host's system or global config, so no box's
// /etc/gitconfig can change a result (the prod host user.email leak).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'loop-gitcfg-'));
const globalConfig = join(dir, 'gitconfig');
writeFileSync(globalConfig, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = globalConfig;
