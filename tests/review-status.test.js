import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewStatus } from '../public/workflow.js';

const viewer = { bid:6, biz:{txnCount:12, reviewCount:2}, can:() => false };
const editor = { ...viewer, can:p => ['upload_documents','edit_transactions'].includes(p) };
const complete = { transactions:12, review:0, balanced:true, unresolved:[], uncategorized:0,
  statements:{n:3, ok:3, failed:0, unverified:0}, gaps:0, coverage:[] };
const months = ['Mar','Apr','May'].map(short => ({ short, label:short+' 2026', year:2026, state:'missing' }));
const account = { name:'Sample checking', months, missing:months.map(m=>m.label) };

test('completed review distinguishes a coverage gap from failed bank checks and respects upload permissions',()=>{
  const books={ ...complete,coverage:[account] };
  const { next,issues,accepted,draft }=reviewStatus(editor,books);
  assert.equal(accepted,12);
  assert.equal(draft,true);
  assert.equal(issues.length,1);
  assert.equal(next.title,'Missing statements');
  assert.equal(next.detail,'Mar – May 2026 · Sample checking');
  assert.equal(next.url,'#/b/6/documents?action=import');
  assert.equal(reviewStatus(viewer,books).next.url,'#/b/6/documents');
  assert.equal(reviewStatus(viewer,complete).next.url,'#/b/6/balance');
  assert.equal(reviewStatus(viewer,complete).draft,false);
});

test('partial and nonconsecutive months are not treated as a continuous gap',()=>{
  const coverage=[{ ...account, months:[{ ...months[0],state:'partial' }, { ...months[1],state:'full' }, months[2]],
    missing:[months[0].label,months[2].label] }];
  const {next}=reviewStatus(editor,{ ...complete, coverage });
  assert.equal(next.title,'Incomplete statements');
  assert.equal(next.detail,'Mar 2026, May 2026 · Sample checking');
  const waiting=[{...account,missing:[],months:[{ ...months[2],state:'pending' }]}];
  assert.equal(reviewStatus(viewer,{ ...complete,coverage:waiting }).issues.length,0);
});

test('queue counts avoid double counting and the review screen never points back to itself',()=>{
  const books={ ...complete, review:2, uncategorized:2 };
  const home=reviewStatus(editor,books);
  assert.equal(home.accepted,10);
  assert.equal(home.next.url,'#/b/6/review');
  assert.equal(home.next.action,'Review transactions');
  assert.equal(reviewStatus(viewer,books).next.action,'View transactions');
  assert.equal(reviewStatus(editor,books,'review').next.url,'#/b/6/transactions?category=none');
  assert.equal(reviewStatus(editor,{...complete,review:2},'review').next,null);
  assert.equal(reviewStatus(viewer,null,'documents').accepted,10);
  assert.equal(reviewStatus(viewer,{ ...complete,transactions:0 }),null);
});

test('each outstanding check has a destination even when all transactions were accepted',()=>{
  for (const [change,dest] of [
    [{statements:{failed:1}},'documents'], [{statements:{unverified:1}},'documents'],
    [{gaps:1},'documents'], [{unresolved:[{}]},'balance'], [{balanced:false},'balance'],
    [{uncategorized:1},'transactions?category=none'],
  ]) {
    const status=reviewStatus(editor,{...complete,...change});
    assert.equal(status.draft,true);
    assert.equal(status.next.url,'#/b/6/'+dest);
  }
  const multiple=reviewStatus(editor,{...complete,coverage:[account],statements:{failed:1,unverified:2},unresolved:[{}]});
  assert.equal(multiple.next.title,'Bank totals differ');
  assert.equal(multiple.issues.length,4);
});
