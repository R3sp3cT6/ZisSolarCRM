import test from 'node:test';
import assert from 'node:assert/strict';
import {slotsForDay,rangeFor,validDate,salePrice,revenue,validateReadings,parseMemo,localDate} from '../lib/energy.ts';
import {toMwh,formatMwh,energyReportCsv} from '../lib/energy-report.ts';
import {buildDashboard} from '../lib/dashboard.ts';

void test('incomplete Huawei reports retain hourly energy per field and per date across dashboard periods', () => {
 const now=Date.parse('2026-06-01T10:00:00Z');
 const dates=['2026-04-01','2026-05-01','2026-05-02','2026-06-01'];
 const readings=dates.map(day=>({
  start:day+'T06:00:00.000Z', production_kwh:40, export_kwh:30, power_kw:null,
  source:'meter', observed_at:day+'T07:00:00.000Z', updated_at:day+'T07:00:00.000Z',
 }));
 const report=(kind,period,rows)=>({kind,period,payload:JSON.stringify(rows),updated_at:new Date(now).toISOString()});
 const snapshot={
  owner:'owner',plant:null,configured:true,syncs:[],savedAt:new Date(now).toISOString(),readings,
  prices:readings.map((r,i)=>({start:r.start,market_date:dates[i],eur_cents:10000,fetched_at:r.start})),
  reports:[
   report('day','2026-05',[{key:'2026-05-01',productionKwh:100,exportKwh:null},{key:'2026-05-03',productionKwh:null,exportKwh:10}]),
   report('month','2026',[{key:'2026-04',productionKwh:0,exportKwh:0},{key:'2026-05',productionKwh:null,exportKwh:85}]),
  ],
  fusionState:{live:{day:'2026-06-01',dayProductionKwh:12,dayExportKwh:null,monthProductionKwh:15}},
 };
 const dashboard=(day,period)=>buildDashboard(snapshot,day,period,undefined,now);
 const values=data=>[data.productionKwh,data.exportKwh];
 const may=dashboard('2026-05-01','month');
 assert.deepEqual(values(may.totals),[140,70]);
 assert.deepEqual(may.chart.map(values),[[100,30],[40,30],[null,10]]);
 assert.equal(may.productionSource,'Комбинирани мерења');
 assert.equal(may.totals.revenue,2*revenue(30,100,'2026-05-01'));
 const onlyExport=dashboard('2026-05-03','day');
 assert.deepEqual(values(onlyExport.totals),[null,10]);
 assert.equal(onlyExport.totals.revenue,null);
 const june=dashboard('2026-06-01','month');
 assert.deepEqual(values(june.totals),[12,30]);
 assert.deepEqual(june.chart.map(values),[[12,30]]);
 const year=dashboard('2026-06-01','year');
 assert.deepEqual(year.chart.map(values),[[0,0],[140,85],[15,30]]);
 assert.deepEqual(values(year.totals),[155,115]);
 assert.equal(year.totals.revenue,4*revenue(30,100,'2026-06-01'));
 assert.deepEqual(values(buildDashboard(snapshot,'2026-05-01','hour',readings[1].start,now).totals),[40,30]);
});

void test('a retained counter from yesterday survives until a final report supplies each field', () => {
 const now=Date.parse('2026-04-05T06:20:00Z'),day='2026-04-04';
 const base={owner:'owner',plant:null,configured:true,syncs:[],savedAt:new Date(now).toISOString(),prices:[],readings:[],reports:[],
  fusionState:{live:{day,dayProductionKwh:50,dayExportKwh:40,monthProductionKwh:null}}};
 const get=()=>buildDashboard(base,day,'day',undefined,now);
 assert.equal(get().totals.productionKwh,50);
 assert.equal(get().productionSource,'Huawei');
 base.reports.push({kind:'day',period:'2026-04',updated_at:base.savedAt,payload:JSON.stringify([{key:day,productionKwh:75,exportKwh:null}])});
 assert.equal(get().totals.productionKwh,75);
 assert.equal(get().totals.exportKwh,40);
 assert.equal(get().productionSource,'Huawei извештај');
});

test('MWh display uses two decimals while conversion retains source precision',()=>{
 assert.equal(toMwh(1000),1);assert.equal(toMwh(627.17),0.62717);
 assert.equal(toMwh(0),0);assert.equal(toMwh(null),null);assert.equal(toMwh(undefined),null);
 assert.equal(formatMwh(1000),'1,00');assert.equal(formatMwh(627.17),'0,63');
 assert.equal(formatMwh(null),'—');assert.equal(formatMwh(0),'0,00');
});

test('CSV formats MWh and EUR/MWh to two decimals without changing source values or revenue',()=>{
 const row={start:'2026-09-08T10:00:00.000Z',productionKwh:627.17,exportKwh:623,memo:100,sale:91.8,revenue:57.1914,estimate:null,priceFetchedAt:'2026-09-08T09:00:00.000Z'};
 const [header,measured,missing]=energyReportCsv([row,{...row,productionKwh:0,exportKwh:null,memo:0,sale:-2.2,revenue:null}], 'contract-v1').split('\n');
 assert.deepEqual(header.split(',').slice(1,3),['production_mwh','export_mwh']);
 assert.deepEqual(measured.split(','),[row.start,'0.63','0.62','100.00','91.80','57.1914','','contract-v1',row.priceFetchedAt]);
 assert.deepEqual(missing.split(',').slice(1,7),['0.00','','0.00','-2.20','','']);
 assert.equal(row.productionKwh,627.17);
});
test('contract uses MWh conversion and keeps zero and negative prices',()=>{
 assert.equal(salePrice(100,'2026-09-01'),91.8);assert.equal(revenue(500,100,'2026-09-01'),45.9);
 assert.equal(salePrice(0,'2026-09-01'),-2.2);assert.equal(revenue(1000,0,'2026-09-01'),-2.2);
 assert.ok(Math.abs(revenue(1000,-20,'2026-09-01')+21)<1e-9);assert.equal(revenue(0,100,'2026-09-01'),0);
});
test('Skopje delivery days preserve 23 and 25 hour DST dates',()=>{
 const spring=slotsForDay('2026-03-29');assert.equal(spring.length,23);assert.ok(!spring.some(s=>s.hour===2));
 const autumn=slotsForDay('2026-10-25');assert.equal(autumn.length,25);assert.equal(new Set(autumn.map(s=>s.start)).size,25);assert.equal(autumn.filter(s=>s.hour===2).length,2);
 assert.notEqual(autumn.filter(s=>s.hour===2)[0].label,autumn.filter(s=>s.hour===2)[1].label);
 assert.equal(slotsForDay('2026-09-08').length,24);assert.equal(localDate('2026-09-07T22:00:00Z'),'2026-09-08');
});
test('ranges use local calendar boundaries and reject ambiguous hour choices',()=>{
 assert.deepEqual(rangeFor('2026-09-08','month'),{from:'2026-08-31T22:00:00.000Z',to:'2026-09-30T22:00:00.000Z'});
 assert.deepEqual(rangeFor('2026-09-08','year'),{from:'2025-12-31T23:00:00.000Z',to:'2026-12-31T23:00:00.000Z'});
 assert.throws(()=>rangeFor('2026-09-08','hour','2026-09-08T00:00:00Z'));assert.ok(!validDate('2026-02-30'));
});
test('readings reject cumulative ambiguity, invalid numbers and duplicated instants',()=>{
 const now=new Date('2026-09-08T12:30:00Z');const row={start:'2026-09-08T12:00:00+02:00',productionKwh:5,exportKwh:null};
 assert.equal(validateReadings([row],now)[0].start,'2026-09-08T10:00:00.000Z');assert.equal(validateReadings([row],now)[0].exportKwh,null);
 for(const edit of [{productionKwh:-1},{productionKwh:NaN},{productionKwh:''},{start:'2026-09-08T12:00:00'},{start:'2026-09-08T10:30:00Z'},{start:'2026-09-09T10:00:00Z'}])assert.throws(()=>validateReadings([{...row,...edit}],now));
 assert.throws(()=>validateReadings([row,{...row,start:'2026-09-08T10:00:00Z'}],now));
});
function fixture(day,hours=Array.from({length:24},(_,i)=>i),currency='€/MWh'){
 const display=day.split('-').reverse().join('.');return `<table><thead><tr><th></th><th></th><th>${display}</th></tr></thead><tbody>${hours.map(h=>`<tr><td>${String(h).padStart(2,'0')} - ${String(h+1).padStart(2,'0')}</td><td>${currency}</td><td>${h===12?'-10,00':'100,00'}</td></tr>`).join('')}</tbody></table>`;
}
test('MEMO parser refuses missing prices, wrong units and ambiguous DST data',()=>{
 const points=parseMemo(fixture('2026-09-08'));assert.equal(points.length,24);assert.equal(points[12].eurCents,-1000);assert.equal(points[0].start,'2026-09-07T22:00:00.000Z');
 assert.throws(()=>parseMemo(fixture('2026-09-08',undefined,'MKD/MWh')));
 assert.throws(()=>parseMemo(fixture('2026-09-08').replace('<td>100,00</td>','<td>-</td>')));
 assert.throws(()=>parseMemo(fixture('2026-10-25')));
 const repeated=[0,1,2,2,...Array.from({length:21},(_,i)=>i+3)];assert.equal(parseMemo(fixture('2026-10-25',repeated)).length,25);
 assert.equal(parseMemo(fixture('2026-03-29',Array.from({length:24},(_,i)=>i).filter(i=>i!==2))).length,23);
});
