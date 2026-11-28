// Runs before every server test file: git in tests must not see the developer's own git config. A
// global `url.<x>.insteadOf` rewrites remote URLs, and CI runners have no commit identity, so tests
// run with an empty global config and a fixed identity on every machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const empty = path.join(os.tmpdir(), 'yardmaster-test-gitconfig');
if (!fs.existsSync(empty)) fs.writeFileSync(empty, '');
process.env.GIT_CONFIG_GLOBAL = empty;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_AUTHOR_NAME ??= 'Yardmaster Test';
process.env.GIT_AUTHOR_EMAIL ??= 'test@yardmaster.invalid';
process.env.GIT_COMMITTER_NAME ??= 'Yardmaster Test';
process.env.GIT_COMMITTER_EMAIL ??= 'test@yardmaster.invalid';
