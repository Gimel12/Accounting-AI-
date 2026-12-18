// Local operator tool. Run from the accounting service host with its data
// directory and provider master file. Read the new profile key only from stdin.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from '../server/config.js';
import { createHermes } from '../server/agent-hermes.js';

const flag=name=>process.argv[process.argv.indexOf('--'+name)+1];
const bid=Number(flag('business')),user=flag('owner');
if (!process.argv.includes('--data') || !Number.isSafeInteger(bid) || bid<1 || process.stdin.isTTY ||
    !process.env.NEXGEN_PROVIDER_MASTER_KEY_FILE || !statSync(process.env.NEXGEN_PROVIDER_MASTER_KEY_FILE).isFile())
  throw new Error('Specify the live service environment, --data, --owner, --business, --name, --address and --profile. Pipe the profile key on stdin.');
const access=new DatabaseSync(join(DATA_DIR,'access.sqlite'));
const books=new DatabaseSync(join(DATA_DIR,'cuadra.db'),{readOnly:true});
access.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
const owner=()=>access.prepare("SELECT id FROM users WHERE username=? AND role='accountant' AND active=1 AND must_change_password=0 AND password_hash IS NOT NULL").get(user)?.id;
const business=()=>books.prepare('SELECT tenant_key FROM businesses WHERE id=?').get(bid)?.tenant_key;
const w={uid:owner(),tenant:business(),client:false};
function check() {
  if (!w.uid || !w.tenant || owner()!==w.uid || business()!==w.tenant) throw new Error('Check the target login and business.');
}
try {
  check();
  const service=createHermes({db:access});
  await service.linkPrivate(w,{name:flag('name'),profile:flag('profile'),address:flag('address'),key:readFileSync(0,'utf8').trim()},check);
  console.log('Verified profile and saved connection for business',bid,service.get(w).name);
} finally {
  access.close();
  books.close();
}
