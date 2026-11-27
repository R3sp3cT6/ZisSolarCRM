// Run against a maintenance database with --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs.
import assert from 'node:assert/strict';
import {neon} from '@neondatabase/serverless';
import {saveReadings} from '../lib/solar-server.ts';
import {saveFusionReport} from '../lib/fusionsolar-server.ts';
import {FUSION_STATION} from '../lib/fusionsolar.ts';
const sql=neon(process.env.DATABASE_URL),owner='test-import-'+crypto.randomUUID();
const start='2026-04-10T10:00:00.000Z',observedAt=new Date().toISOString();
const row={start,productionKwh:500,exportKwh:490,powerKw:null,observedAt};
try{
 await saveReadings(owner,[row],'XLSX');
 await saveReadings(owner,[{...row,productionKwh:null,exportKwh:null}],'Huawei',true);
 let [saved]=await sql.query('SELECT * FROM readings WHERE owner=$1',[owner]);
 assert.equal(saved.production_kwh,500);assert.equal(saved.export_kwh,490);
 await saveReadings(owner,[{...row,productionKwh:501,exportKwh:null}],'Huawei',true);
 [saved]=await sql.query('SELECT * FROM readings WHERE owner=$1',[owner]);
 assert.equal(saved.production_kwh,501);assert.equal(saved.export_kwh,490);
 await saveReadings(owner,[{...row,productionKwh:0,exportKwh:0}],'Huawei',true);
 [saved]=await sql.query('SELECT * FROM readings WHERE owner=$1',[owner]);
 assert.equal(saved.production_kwh,0);assert.equal(saved.export_kwh,0);
 await saveReadings(owner,[{...row,exportKwh:null}],'Manual');
 [saved]=await sql.query('SELECT * FROM readings WHERE owner=$1',[owner]);
 assert.equal(saved.production_kwh,500);assert.equal(saved.export_kwh,null);
 assert.equal((await sql.query('SELECT * FROM reading_revisions WHERE owner=$1',[owner])).length,5);
 console.log('PASS: API gaps preserve imports, measured corrections and zeros update, explicit manual edits remain supported, all revisions retained.');

 const reportPoint=(date,production,exported)=>({
  stationCode:FUSION_STATION,collectTime:Date.parse(date+'T12:00:00Z'),
  dataItemMap:{PVYield:production,ongrid_power:exported},
 });
 for(const kind of ['day','month']){
  const day='2026-04-10',second=kind==='day'?'2026-04-11':'2026-05-10';
  const period=kind==='day'?'2026-04':'2026';
  const key=d=>kind==='day'?d:d.slice(0,7);
  const readReport=async()=>{
   const [row]=await sql.query('SELECT payload FROM fusion_reports WHERE owner=$1 AND kind=$2 AND period=$3',[owner,kind,period]);
   return JSON.parse(row.payload);
  };
  // A pre-existing report row can lack a field entirely.
  const legacy=[{key:key(day),productionKwh:110}];
  await sql.query('INSERT INTO fusion_reports(owner,kind,period,payload,updated_at) VALUES ($1,$2,$3,$4,$5)',[owner,kind,period,JSON.stringify(legacy),observedAt]);
  const save=points=>saveFusionReport(owner,kind,day,points);
  await save([reportPoint(second,30,29)]);
  await save([reportPoint(day,null,95)]);
  assert.deepEqual(await readReport(),[
   {key:key(day),productionKwh:110,exportKwh:95},
   {key:key(second),productionKwh:30,exportKwh:29},
  ]);
  await Promise.all([save([reportPoint(day,0,null)]),save([reportPoint(day,null,79.25)])]);
  await save([reportPoint(day,null,79.25)]);
  await save([reportPoint(second,null,null)]);
  await save([]);
  assert.deepEqual(await readReport(),[
   {key:key(day),productionKwh:0,exportKwh:79.25},
   {key:key(second),productionKwh:30,exportKwh:29},
  ]);
 }
 console.log('PASS: daily and monthly report totals survive sparse, concurrent, repeated and empty updates with corrections and measured zeroes preserved.');
}finally{
 await sql.transaction(['fusion_reports','reading_revisions','readings','plants'].map(table=>sql.query('DELETE FROM '+table+' WHERE owner=$1',[owner])));
}
