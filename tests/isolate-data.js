// Some unit tests import tool definitions that open the workspace database
// at module load. Give each test process a private directory before imports.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

if (isMainThread && process.env.NODE_TEST_CONTEXT) {
  const dir=mkdtempSync(join(tmpdir(),'nexgen-unit-'));
  process.env.CUADRA_DATA=dir;
  process.on('exit',()=>rmSync(dir,{recursive:true,force:true}));
}
