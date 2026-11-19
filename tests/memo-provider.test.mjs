import {mock,test} from 'node:test';
import assert from 'node:assert/strict';

const writes=[];
mock.module('../db/index.ts',{namedExports:{db:()=>({
 prepare:query=>({bind:(...values)=>({
  first:async()=>({attempted_at:'2025-01-01T00:00:00Z',succeeded_at:'2025-01-01T00:00:00Z',error:null}),
  run:async()=>{writes.push({query,values});}
 })})
})}});
mock.module('../lib/forecast-comparison-server.ts',{namedExports:{readForecastComparison:async()=>null}});
const {syncMemo}=await import('../lib/solar-server.ts');

void test('a timeout while reading the MEMO response preserves saved prices and the last successful sync',async t=>{
 t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({
  start(controller){controller.error(new DOMException('The operation was aborted due to timeout','TimeoutError'));}
 })));
 const result=await syncMemo('2026-11-19',true);
 assert.deepEqual(result,{updated:0,error:'MEMO не одговори навреме.',cached:false});
 assert.equal(writes.length,2);
 assert.ok(writes[0].query.startsWith('INSERT INTO sync_runs'));
 assert.equal(writes[1].query,'UPDATE sync_runs SET error=? WHERE market_date=?');
 assert.deepEqual(writes[1].values,[result.error,'2026-11-19']);
});
