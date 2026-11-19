import {test,mock} from 'node:test';
import assert from 'node:assert/strict';
import {collectTelemetry,fusionClient} from '../lib/fusion-client.ts';
import {FUSION_STATION} from '../lib/fusionsolar.ts';

const HOUR=3600000,now=Date.parse('2026-09-09T08:45:00.000Z');
void test('a Huawei login timeout keeps its source and preserves the last successful reading',async t=>{
 t.mock.method(globalThis,'fetch',async()=>{throw new DOMException('The operation was aborted due to timeout','TimeoutError');});
 const lastSuccess='2026-09-09T08:35:00.000Z';
 const state={devices:[1],live:{day:'2026-09-09',powerKw:42},lastSuccess};
 const client=fusionClient('owner',state,async()=>{});
 const result=await collectTelemetry(state,client,async()=>0);
 assert.equal(result.error,'Huawei не одговори навреме.');
 assert.equal(state.live.powerKw,42);assert.equal(state.lastSuccess,lastSuccess);
});
const point=(id,at,counter)=>({devId:id,collectTime:at,dataItemMap:{total_cap:counter,active_cap:counter}});
function apiFor(state,{missingBoundary=false}={}){
 const requests=[];
 const available=(key,interval,max)=>{
  const times=(state.calls?.[key]??[]).filter(t=>t>now-24*HOUR);
  return times.length<max&&now-(times.at(-1)??0)>=interval;
 };
 const reserve=async(key,interval,max)=>{
  assert.ok(available(key,interval,max),'quota is respected');
  state.calls??={};(state.calls[key]??=[]).push(now);
 };
 const call=async(path,body,interval,max,key=path)=>{
  await reserve(key,interval,max);requests.push({path,body});
  if(path==='/thirdData/getDevHistoryKpi'){
   const ids=body.devIds.split(',').map(Number),boundary=Date.parse('2026-09-09T08:00:00Z');
   return ids.flatMap(id=>[point(id,boundary-HOUR,100),point(id,missingBoundary?boundary+300000:boundary,110)]);
  }
  if(path==='/thirdData/getStationRealKpi')return [{stationCode:FUSION_STATION,dataItemMap:{day_power:40}}];
  return body.devIds.split(',').map(Number).map(devId=>({devId,dataItemMap:{total_cap:115,active_cap:115,active_power:30}}));
 };
 return {api:{available,reserve,call},requests};
}

void test('missing current production is collected hourly while warm meter data is retained',async()=>{
 mock.timers.enable({apis:['Date'],now});
 try{
  const state={devices:[1,2],meters:[17],calls:{'inverter-history':[now-75*60000],'meter-history':[now-20*60000]},historyAt:{production:now-75*60000,export:now-20*60000},anchors:{export:{start:'2026-09-09T08:00:00.000Z',values:[{id:17,counter:110}]}}};
  const {api,requests}=apiFor(state),saved=[],history=[];
  const result=await collectTelemetry(state,api,async rows=>{saved.push(...rows);return rows.length;},false,async(values,ids,receivedAt,source)=>{history.push({values,ids,receivedAt,source});});
  assert.equal(result.error,null);
  assert.equal(requests.filter(r=>r.path.endsWith('getDevHistoryKpi')).length,1);
  assert.equal(requests[0].body.devTypeId,1);
  assert.equal(history.length,2);assert.deepEqual(history[0].ids,[1,2]);assert.equal(history[0].values.length,4);assert.equal(history[0].receivedAt.getTime(),now);
  assert.deepEqual(history.map(h=>h.source),['history','live']);assert.equal(history[1].values.length,2);
  assert.equal(saved.find(r=>r.start==='2026-09-09T07:00:00.000Z').productionKwh,20);
  assert.equal(state.liveHour.productionKwh,10);
  assert.equal(state.liveHour.exportKwh,5);
  assert.ok(saved.every(r=>r.start<state.liveHour.start),'live hour never archived');
 }finally{mock.timers.reset();}
});

void test('a new calendar hour does not wait 59 minutes after the previous-hour download',async()=>{
 mock.timers.enable({apis:['Date'],now});
 try{
  const last=Date.parse('2026-09-09T07:55:00Z');
  const state={devices:[1],historyAt:{production:last},calls:{'inverter-history':[last]}};
  const {api,requests}=apiFor(state),saved=[];
  await collectTelemetry(state,api,async rows=>{saved.push(...rows);return rows.length;});
  assert.equal(requests.filter(r=>r.path.endsWith('getDevHistoryKpi')).length,1);
  assert.equal(saved.find(r=>r.start==='2026-09-09T07:00:00.000Z').productionKwh,10);
  assert.equal(state.liveHour.productionKwh,5);
  await collectTelemetry(state,api,async()=>0);
  assert.equal(requests.filter(r=>r.path.endsWith('getDevHistoryKpi')).length,1,'no repeat within the same hour');
 }finally{mock.timers.reset();}
});

void test('both stale series receive turns; neither type can consume the other quota',async()=>{
 mock.timers.enable({apis:['Date'],now});
 try{
  for(const oldest of ['production','export']){
   const state={devices:[1],meters:[17],historyAt:{production:now-2*HOUR,export:now-2*HOUR,[oldest]:now-3*HOUR}};
   const {api,requests}=apiFor(state);
   await collectTelemetry(state,api,async()=>0);
   assert.equal(requests.find(r=>r.path.endsWith('getDevHistoryKpi')).body.devTypeId,oldest==='production'?1:17);
  }
  for(const key of ['/thirdData/getDevHistoryKpi','inverter-history']){
   const state={devices:[1],calls:{[key]:Array.from({length:key==='inverter-history'?13:26},(_,i)=>now-24*HOUR+(i+1)*60000)}};
   const {api,requests}=apiFor(state);
   await collectTelemetry(state,api,async()=>0);
   assert.ok(!requests.some(r=>r.path.endsWith('getDevHistoryKpi')));
   assert.ok(state.live.powerKw>0,'live power continues when history quota is spent');
  }
 }finally{mock.timers.reset();}
});

void test('a missing hourly boundary stays unknown even with fresh realtime power',async()=>{
 mock.timers.enable({apis:['Date'],now});
 try{
  const state={devices:[1]},saved=[];
  const {api}=apiFor(state,{missingBoundary:true});
  await collectTelemetry(state,api,async rows=>{saved.push(...rows);return rows.length;});
  assert.equal(state.live.powerKw,30);
  assert.equal(state.liveHour.productionKwh,null);
  assert.equal(saved.length,0);
 }finally{mock.timers.reset();}
});

void test('null production and failed meter refresh preserve both partial counters and their real receipt times',async()=>{
 mock.timers.enable({apis:['Date'],now});
 try{
  const prior={start:'2026-09-09T08:00:00.000Z',productionKwh:10,exportKwh:5,observedAt:'2026-09-09T08:30:00.000Z'};
  const state={devices:[1],meters:[17],liveHour:prior,live:{day:'2026-09-09',dayProductionKwh:70,dayExportKwh:65,monthProductionKwh:500,totalProductionKwh:900}};
  const api={available:key=>key!=='/thirdData/getDevHistoryKpi',reserve:async()=>{},call:async(path,body)=>{
   if(path.endsWith('getStationRealKpi'))return [{stationCode:FUSION_STATION,dataItemMap:{}}];
   if(body.devTypeId===17)throw Error('meter temporarily unavailable');
   return [{devId:1,dataItemMap:{active_power:40}}];
  }};
  await collectTelemetry(state,api,async()=>0);
  assert.equal(state.liveHour.productionKwh,10);assert.equal(state.liveHour.exportKwh,5);
  assert.equal(state.liveHour.observedAt,prior.observedAt);
  assert.equal(state.partialHours.length,1);
  assert.equal(state.live.dayProductionKwh,70);assert.equal(state.live.dayExportKwh,65);
 }finally{mock.timers.reset();}
});

void test('hour rollover retains the previous partial without publishing it as a completed measurement',async()=>{
 mock.timers.enable({apis:['Date'],now:Date.parse('2026-09-09T09:02:00Z')});
 try{
  const prior={start:'2026-09-09T08:00:00.000Z',productionKwh:100,exportKwh:95,observedAt:'2026-09-09T08:58:00.000Z'};
  const state={liveHour:prior},saved=[];
  await collectTelemetry(state,{available:()=>false,reserve:async()=>{},call:async()=>{throw Error('unexpected call');}},async rows=>{saved.push(...rows);return rows.length;});
  assert.equal(state.liveHour,undefined);assert.equal(state.partialHours[0].productionKwh,100);
  assert.equal(state.partialHours[0].exportKwh,95);assert.equal(saved.length,0);
 }finally{mock.timers.reset();}
});
