import {summarizeHistory,type DayCoverage} from './history-coverage';
import {refreshErrorMessage} from './refresh-error';
import {contractFor,CONTRACT_SCHEDULE,type ContractTerms,rangeFor,slotsForDay,hoursInPlantDay,localDate,hourLabel,salePrice,revenue,type Period} from './energy';
import {FUSION_GRID_DATE,type parseFusionLive} from './fusionsolar';
import {readingCoverage,retainLiveHours,type LiveHour} from './fusion-telemetry';
export type DbReading={start:string;production_kwh:number|null;export_kwh:number|null;power_kw:number|null;observed_at:string;source:string;updated_at:string};
export type DbPrice={start:string;market_date:string;eur_cents:number;fetched_at:string};
export type DashboardSnapshot={contracts?:ContractTerms[];owner:string;plant:{name:string;capacity_kw:number|null}|null;readings:DbReading[];prices:DbPrice[];reports:{kind:string;period:string;payload:string;updated_at:string}[];syncs:{market_date:string;attempted_at:string;succeeded_at:string|null;error:string|null}[];fusionState:{live?:ReturnType<typeof parseFusionLive>;liveHour?:LiveHour;partialHours?:LiveHour[];lastSuccess?:string;error?:string|null};configured:boolean;savedAt:string};

type Energy = {productionKwh:number|null; exportKwh:number|null};
type EnergyReport = Energy & {key:string};
type EnergyTotal = Energy & {productionSource:string};
const emptyEnergy = ():EnergyTotal => ({productionKwh:null,exportKwh:null,productionSource:'Часовна архива'});

function addEnergy(total:EnergyTotal, energy:Energy, source:string) {
 if(energy.productionKwh!=null){
  if(total.productionKwh===null)total.productionSource=source;
  else if(total.productionSource!==source)total.productionSource='Комбинирани мерења';
  total.productionKwh=(total.productionKwh??0)+energy.productionKwh;
 }
 if(energy.exportKwh!=null)total.exportKwh=(total.exportKwh??0)+energy.exportKwh;
}

function applyReport(groups:Map<string,EnergyTotal>, report:EnergyReport, source:string) {
 if(report.productionKwh==null&&report.exportKwh==null)return;
 const group=groups.get(report.key)??emptyEnergy();
 if(report.productionKwh!=null){
  group.productionKwh=report.productionKwh;
  group.productionSource=source;
 }
 group.exportKwh=report.exportKwh??group.exportKwh;
 groups.set(report.key,group);
}

// A counter from an earlier day is a lower bound. A subsequent report can
// finalize it, including an explicitly measured zero.
function applyPastCounter(groups:Map<string,EnergyTotal>, counter:EnergyReport) {
 const prior=groups.get(counter.key);
 applyReport(groups,{
  key:counter.key,
  productionKwh:counter.productionKwh!==null&&counter.productionKwh>(prior?.productionKwh??-1)?counter.productionKwh:null,
  exportKwh:counter.exportKwh!==null&&counter.exportKwh>(prior?.exportKwh??-1)?counter.exportKwh:null,
 },'Huawei');
}

export function buildDashboard(snapshot:DashboardSnapshot,day:string,period:Period,hour?:string,now=Date.now()){
 const {from,to}=rangeFor(day,period,hour);
 const contracts=snapshot.contracts??CONTRACT_SCHEDULE;
 const contract=contractFor(day,contracts);
 const periodContracts=contracts.filter(c=>c===contractFor(from,contracts)||c.effectiveFrom!==null&&c.effectiveFrom>localDate(from)&&c.effectiveFrom<localDate(to));
 const currentStart=new Date(Math.floor(now/3600000)*3600000).toISOString();
 const plant=snapshot.plant;
 const readingsResult={results:snapshot.readings.filter(r=>r.start>=from&&r.start<to)};
 const pricesResult={results:snapshot.prices.filter(p=>p.start>=from&&p.start<to)};
 const dayPricesResult={results:snapshot.prices.filter(p=>p.market_date===day)};
 const latest=snapshot.readings.filter(r=>r.power_kw!==null).sort((a,b)=>b.observed_at.localeCompare(a.observed_at))[0];
 const currentPrice=snapshot.prices.find(p=>p.start===currentStart);
 const syncEntry=snapshot.syncs.find(s=>s.market_date===day);
 const sync=syncEntry?{attempted_at:syncEntry.attempted_at,succeeded_at:syncEntry.succeeded_at,error:syncEntry.error?refreshErrorMessage(syncEntry.error):null}:null;
 const archiveCount={count:snapshot.reports.filter(r=>r.kind==='hour'&&JSON.parse(r.payload).version===2&&JSON.parse(r.payload).complete===true).length};
 const dailyReports=snapshot.reports.filter(r=>r.kind==='day').flatMap(r=>JSON.parse(r.payload) as EnergyReport[]);
 const allPrices=new Map(snapshot.prices.map(p=>[p.start,p]));
 const days=new Map<string,DayCoverage & {has_production:boolean;revenue:number|null}>();
 for(const r of snapshot.readings){
  const date=localDate(r.start),p=allPrices.get(r.start);
  const d=days.get(date)??{day:date,hours:0,production:0,exported:0,priced:0,has_production:false,revenue:null};
  d.hours++;if(r.production_kwh!==null)d.production++;if(r.export_kwh!==null)d.exported++;
  if((r.production_kwh??0)>0)d.has_production=true;
  if(r.export_kwh!==null&&p){d.priced++;d.revenue=(d.revenue??0)+revenue(r.export_kwh,p.eur_cents/100,r.start,contracts);}
  days.set(date,d);
 }
 const historyGroups={results:[...days.values()].sort((a,b)=>a.day.localeCompare(b.day))};
 const fusionState=snapshot.fusionState;
 const today=localDate(new Date(now));
 const history=summarizeHistory(FUSION_GRID_DATE,today,historyGroups.results,dailyReports.filter(v=>v.productionKwh!==null&&v.exportKwh!==null).map(v=>v.key));
 const fusion={history,configured:snapshot.configured,connected:!!fusionState.live,lastSuccess:fusionState.lastSuccess??null,error:fusionState.error?refreshErrorMessage(fusionState.error):null,live:fusionState.live??null,archivedDays:archiveCount?.count??0,gridDate:FUSION_GRID_DATE};
 const live=fusion.live;
 const productionDays=[...new Set([
  ...historyGroups.results.filter(r=>r.has_production).map(r=>r.day),
  ...dailyReports.filter(v=>v.productionKwh!==null&&v.productionKwh>0).map(v=>v.key),
  ...(live&&live.dayProductionKwh!==null&&live.dayProductionKwh>0?[live.day]:[])
 ])].sort();
 const readingMap=new Map(readingsResult.results.map(r=>[r.start,r]));const priceMap=new Map(pricesResult.results.map(r=>[r.start,r]));
 // Retained partial energy does not expire like instantaneous power. Completed
 // archive fields always supersede it, and it never becomes a final reading.
 const partialFields=new Map<string,{production:boolean;exported:boolean}>();
 const partialHours=retainLiveHours(fusionState.partialHours??[],fusionState.liveHour?[fusionState.liveHour]:[],now);
 for(const liveHour of partialHours){
  const start=liveHour.start;if(start<from||start>=to)continue;
  const prior=readingMap.get(start);
  const acceptPartial=(value:number|null,field:number|null|undefined,at:string)=>value!==null&&(field==null||start===currentStart&&Date.parse(at)>=Date.parse(prior!.observed_at));
  const production=acceptPartial(liveHour.productionKwh,prior?.production_kwh,liveHour.productionObservedAt??liveHour.observedAt);
  const exported=acceptPartial(liveHour.exportKwh,prior?.export_kwh,liveHour.exportObservedAt??liveHour.observedAt);
  if(!production&&!exported)continue;
  partialFields.set(start,{production,exported});
  readingMap.set(start,{start,production_kwh:production?liveHour.productionKwh:prior?.production_kwh??null,export_kwh:exported?liveHour.exportKwh:prior?.export_kwh??null,power_kw:prior?.power_kw??null,observed_at:liveHour.observedAt,source:'Huawei FusionSolar · partial counters',updated_at:liveHour.observedAt});
 }
 const allStarts=[...new Set([...readingMap.keys(),...priceMap.keys()])].sort();
 const rows=allStarts.map(start=>{
  const r=readingMap.get(start), p=priceMap.get(start), memo=p?p.eur_cents/100:null;
  const fields=partialFields.get(start);
  const productionPartial=start===currentStart||fields?.production===true;
  const exportPartial=start===currentStart||fields?.exported===true;
  return {start,contractVersion:contractFor(start,contracts).version,productionKwh:r?.production_kwh??null,exportKwh:r?.export_kwh??null,memo,sale:memo===null?null:salePrice(memo,start,contracts),revenue:r?.export_kwh!=null&&memo!==null?revenue(r.export_kwh,memo,start,contracts):null,estimate:r&&r.production_kwh!==null&&r.export_kwh===null&&memo!==null?revenue(r.production_kwh,memo,start,contracts):null,source:r?.source??null,observedAt:r?.observed_at??null,priceFetchedAt:p?.fetched_at??null,productionPartial,exportPartial,partial:productionPartial||exportPartial};
 });
 const actual=rows.filter(r=>r.source!==null);const priced=actual.filter(r=>r.revenue!==null);const expectedFrom=fusion.configured?Math.max(Date.parse(from),Date.parse(slotsForDay(FUSION_GRID_DATE)[0].start)):Date.parse(from);const coverage=readingCoverage(readingsResult.results.map(r=>r.start),new Date(expectedFrom).toISOString(),to,now);const expected=coverage.expected;
 const dayEnergy=new Map<string,EnergyTotal>();
 const groups=new Map<string,{label:string;productionKwh:number|null;exportKwh:number|null;revenue:number|null;missingPrice:boolean;partial:boolean}>();
 for(const row of rows){
  const date=localDate(row.start);
  const key=period==='year'?date.slice(0,7):period==='month'?date:row.start;
  const label=period==='year'?date.slice(5,7):period==='month'?date.slice(8,10):hourLabel(row.start);
  const group=groups.get(key)??{label,productionKwh:null,exportKwh:null,revenue:null,missingPrice:false,partial:false};
  const dayTotal=dayEnergy.get(date)??emptyEnergy();
  addEnergy(dayTotal,row,'Часовна архива');
  dayEnergy.set(date,dayTotal);
  if(period==='day'||period==='hour'){
   group.productionKwh=row.productionKwh;
   group.exportKwh=row.exportKwh;
  }
  if(row.partial&&row.source!==null)group.partial=true;
  if(row.revenue!==null)group.revenue=(group.revenue??0)+row.revenue;
  if(row.exportKwh!==null&&row.memo===null)group.missingPrice=true;
  groups.set(key,group);
 }
 // Reports can omit individual dates and fields. Apply each counter only to
 // its own bucket before adding up the period. Revenue always comes from hours.
 const prefix=period==='year'?day.slice(0,4):period==='month'?day.slice(0,7):day;
 const selectedLive=live?.day.startsWith(prefix)?live:null;
 const currentLive=selectedLive?.day===today?selectedLive:null;
 if(period!=='hour'){
  if(selectedLive&&!currentLive)applyPastCounter(dayEnergy,{key:selectedLive.day,productionKwh:selectedLive.dayProductionKwh,exportKwh:selectedLive.dayExportKwh});
  for(const report of dailyReports){
   if(report.key.startsWith(prefix))applyReport(dayEnergy,report,'Huawei извештај');
  }
  if(currentLive)applyReport(dayEnergy,{key:today,productionKwh:currentLive.dayProductionKwh,exportKwh:currentLive.dayExportKwh},'Huawei · тековен ден');
 }
 let periodEnergy=dayEnergy;
 if(period==='year'){
  const months=new Map<string,EnergyTotal>();
  for(const [date,energy] of dayEnergy){
   const month=date.slice(0,7), monthTotal=months.get(month)??emptyEnergy();
   addEnergy(monthTotal,energy,energy.productionSource);months.set(month,monthTotal);
  }
  const yearReport=snapshot.reports.find(r=>r.kind==='month'&&r.period===prefix);
  if(selectedLive&&!currentLive)applyPastCounter(months,{key:selectedLive.day.slice(0,7),productionKwh:selectedLive.monthProductionKwh,exportKwh:null});
  if(yearReport){
   for(const report of JSON.parse(yearReport.payload) as EnergyReport[])applyReport(months,report,'Huawei извештај');
  }
  if(currentLive)applyReport(months,{key:today.slice(0,7),productionKwh:currentLive.monthProductionKwh,exportKwh:null},'Huawei · тековен месец');
  periodEnergy=months;
 }
 const combined=emptyEnergy();
 for(const [key,energy] of periodEnergy){
  addEnergy(combined,energy,energy.productionSource);
  if(period==='month'||period==='year'){
   const group=groups.get(key)??{label:period==='year'?key.slice(5,7):key.slice(8,10),revenue:null,missingPrice:false,partial:false};
   groups.set(key,{...group,productionKwh:energy.productionKwh,exportKwh:energy.exportKwh});
  }
 }
 const {productionSource,...energyTotals}=combined;
 const totals={...energyTotals,revenue:priced.length?priced.reduce((s,r)=>s+r.revenue!,0):null,revenuePartial:priced.some(r=>r.exportPartial),estimate:actual.some(r=>r.estimate!==null)?actual.reduce((s,r)=>s+(r.estimate??0),0):null,readings:actual.length,priced:priced.length,expected,missing:coverage.missing,partial:actual.some(r=>r.partial),unpriced:actual.filter(r=>r.exportKwh!==null&&r.memo===null).length,unmetered:actual.filter(r=>r.exportKwh===null).length};
 const currentPower=live?.powerKw!=null?{kw:live.powerKw,observedAt:live.retrievedAt,stale:now-Date.parse(live.retrievedAt)>900000}:latest?{kw:latest.power_kw,observedAt:latest.observed_at,stale:now-Date.parse(latest.observed_at)>600000}:null;
 return {plant,day,period,productionDays,dailyRevenue:historyGroups.results.map(r=>({day:r.day,revenue:r.revenue===null?null:Number(r.revenue),partial:r.day>=today||Number(r.priced)<hoursInPlantDay(r.day)})),range:{from,to},slots:slotsForDay(day),totals,rows,productionSource,fusion,chart:[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([key,g])=>({key,...g,revenue:g.missingPrice?null:g.revenue})),market:dayPricesResult.results.map(p=>({start:p.start,label:hourLabel(p.start),memo:p.eur_cents/100,sale:salePrice(p.eur_cents/100,p.start,contracts)})),currentPrice:currentPrice?{memo:currentPrice.eur_cents/100,sale:salePrice(currentPrice.eur_cents/100,currentStart,contracts),fetchedAt:currentPrice.fetched_at}:null,power:currentPower,sync,contract,contracts,periodContracts,generatedAt:new Date(now).toISOString()};
}
