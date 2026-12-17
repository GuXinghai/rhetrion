import test from 'node:test';
import assert from 'node:assert/strict';
import {mountWeeklyApiChart} from '../public/weekly-api-chart.js';
import {translate,SUPPORTED_LOCALES} from '../public/localization.js';
import {normalizeWeeklyApiIntervals,quotaAxisLayout,quotaWeeklyUsdAverage} from '../public/weekly-api-intervals.js';

class Element {
 constructor(tag){this.tagName=tag;this.children=[];this.attributes=new Map();this.style={};this.dataset={};this.listeners={};this.clientWidth=900;this.value='';this.textContent='';this.isConnected=true;}
 append(...values){this.children.push(...values);}
 replaceChildren(...values){this.children=[...values];}
 setAttribute(k,v){this.attributes.set(k,String(v));}
 getAttribute(k){return this.attributes.get(k)??null;}
 removeAttribute(k){this.attributes.delete(k);}
 addEventListener(k,f){this.listeners[k]=f;}
 querySelector(tag){return this.children.find(e=>e.tagName===tag)??null;}
 getBoundingClientRect(){return {left:0,width:900};}
}
function fixture(){
 const storage=new Map(),events=[];
 const documentRef={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),
  documentElement:{lang:'en-US'},defaultView:{addEventListener:(type,fn)=>events.push([type,fn]),
   localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)}}};
 const calls=[];const chart=mountWeeklyApiChart({documentRef,t:(key,values)=>translate(key,values,documentRef.documentElement.lang),
  formatMoney:n=>String(n),formatInstant:n=>new Date(n).toISOString(),onDetails:()=>calls.push('details'),onRetry:()=>calls.push('retry')});
 const find=(id,e=chart.root)=>e.id===id?e:e.children.map(c=>typeof c==='object'?find(id,c):null).find(Boolean);
 return {chart,find,storage,events,calls,documentRef};
}
const start=Date.parse('2026-10-10T00:00:00.000Z'),hour=3_600_000;
const rows=[{startMs:start,endMs:start+hour,weeklyUsd:100,segment:1,reason:null},
 {startMs:start+hour,endMs:start+3*hour,weeklyUsd:200,segment:1,reason:null},
 {startMs:start+3*hour,endMs:start+4*hour,weeklyUsd:null,segment:2,reason:'awaiting_change'}];
const data=(extra={})=>({period:'24h',planType:'plus',projection:{status:'available',rows},
 generatedAt:new Date(start+4*hour).toISOString(),startMs:start,endMs:start+4*hour,...extra});
const positioned=(index,cycle,from,to,apiUsd,reason=null)=>({startMs:start+index*hour,endMs:start+(index+1)*hour,
 segment:index,weeklyUsd:reason?null:Number(apiUsd)*100/(to-from),apiUsd,reason,
 quotaPosition:{cycleOrdinal:cycle,fromUsedPp:from,toUsedPp:to}});
test('chart publishes latest valid time, exact pixel-aligned selection and explicit gaps without a timer',()=>{
 const {chart,find,events,calls}=fixture();chart.update(data());
 assert.equal(chart.reading().sigma,30);assert.ok(chart.reading().selected<rows[2].startMs);
 const time=find('weekly-api-time');time.value='979167';time.oninput();
 assert.ok(Math.abs(chart.reading().selected-(start+3.5*hour))<100);
 const svg=chart.root.children.at(-1).children[0],guide=svg.children.at(-1);
 assert.ok(Math.abs(Number(guide.getAttribute('x1'))-(62+.979167*(900-76)))<.001);
 assert.equal(chart.root.children[1].children[0].textContent,'—');
 assert.deepEqual(events.map(e=>e[0]),['resize']);find('weekly-api-details').onclick();assert.deepEqual(calls,['details']);
});
test('sigma is display-only, remembered by period, and explicit off survives switching and refresh',()=>{
 const {chart,find,storage}=fixture();chart.update(data());const sigma=find('weekly-api-sigma');
 sigma.value='0';sigma.onchange();assert.equal(chart.reading().sigma,0);
 chart.update(data({period:'7d'}));assert.equal(chart.reading().sigma,60);
 sigma.value='240';sigma.onchange();chart.update(data());assert.equal(chart.reading().sigma,0);
 assert.match(storage.get('usagemonitor.weekly-api-sigma'),/"24h":0/);
 chart.update(data({projection:{status:'available',rows:[...rows]},generatedAt:new Date(start+5*hour).toISOString(),endMs:start+5*hour}));
 assert.equal(chart.reading().sigma,0);
});
test('both views rescale the visible peak with 5% headroom on refresh',()=>{
 const {chart,find}=fixture();
 const svg=chart.root.children.at(-1).children[0];
 const ticks=()=>svg.children.filter(el=>el.tagName==='text'&&el.getAttribute('x')==='54').map(el=>el.textContent);
 for(const [peak,top,count] of [[4000,'$4.5K',7],[4001,'$4.5K',7],[4286,'$5K',6],
   [9500,'$10K',6],[0.41,'$0.45',7],[0,'$1',6],[4100,'$4.5K',7]]){
  chart.update(data({projection:{status:'available',rows:[positioned(0,1,0,1,String(peak/100))]}}));
  const labels=ticks();
  assert.equal(labels.at(-1),top);
  assert.equal(new Set(labels).size,count);
  find('weekly-api-view-quota').onclick();
  assert.deepEqual(ticks(),labels);
  if(peak===4100){
   assert.deepEqual(labels,['$0','$750','$1.5K','$2.25K','$3K','$3.75K','$4.5K']);
   assert.ok(Math.abs(Number(svg.querySelector('rect').getAttribute('height'))-218*4100/4500)<1e-8);
  }
  find('weekly-api-view-time').onclick();
 }
 chart.update(data({projection:{status:'available',rows:[positioned(0,1,0,1,'1','unpriced')]}}));
 find('weekly-api-view-quota').onclick();
 assert.deepEqual(ticks(),[]);
 assert.equal(svg.querySelector('rect').getAttribute('class'),'weekly-api-quota-gap');
});
test('quota uses the actual quota fraction and selects chronologically across cycles',()=>{
 const {chart,find,calls}=fixture();
 const first=positioned(0,1,8,11,'4.5'),half=positioned(1,1,11,11.5,'0.75'),
  gap=positioned(2,1,11.5,12.5,'1','unpriced'),next=positioned(3,2,8,9,'0');
 chart.update(data({projection:{status:'available',rows:[first,half,gap,next]}}));
 const svg=chart.root.children.at(-1).children[0],slider=find('weekly-api-time');
 slider.value='854167';slider.oninput();
 find('weekly-api-view-quota').onclick();
 assert.equal(chart.root.children[1].children[0].textContent,'150');
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'8% → 11%');
 assert.equal(slider.getAttribute('aria-valuetext'),'8% → 11% · 150');
 const bars=svg.children.filter(el=>el.tagName==='rect');
 assert.equal(bars.length,4,'both cycles appear in time order');
 assert.ok(Number(bars[3].getAttribute('x'))>Number(bars[2].getAttribute('x')));
 assert.ok(Math.abs(Number(bars[0].getAttribute('width'))/Number(bars[1].getAttribute('width'))-6)<1e-12);
 assert.equal(bars[0].getAttribute('height'),bars[1].getAttribute('height'));
 assert.equal(bars[1].children[0].textContent,'11% → 11.5% · 150');
 assert.equal(bars[2].getAttribute('class'),'weekly-api-quota-gap');
 slider.value='3';slider.oninput();
 assert.equal(chart.root.children[1].children[0].textContent,'—');
 find('weekly-api-details').onclick();assert.deepEqual(calls,['details']);
 find('weekly-api-view-time').onclick();
 assert.equal(chart.reading().selected,start+2.5*hour);
 slider.value='979167';slider.oninput();
 find('weekly-api-view-quota').onclick();
 assert.equal(chart.root.children[1].children[0].textContent,'0');
 assert.equal(svg.children.filter(el=>el.tagName==='rect').length,4);
});
test('quota average covers the time window across cycles and omits outliers and gaps',()=>{
 const {chart,find,documentRef}=fixture();
 const positionedRows=[positioned(0,1,0,1,'2'),positioned(1,2,0,1,'9'),positioned(2,2,1,5,'40'),
  positioned(3,2,5,6,'11'),positioned(4,2,6,7,'12'),positioned(5,2,7,8,'150'),
  positioned(6,2,8,9,'999','unpriced')];
 documentRef.documentElement.lang='zh-Hans';
 chart.update(data({projection:{status:'available',rows:positionedRows},endMs:start+7*hour}));
 const svg=chart.root.children.at(-1).children[0];
 const average=()=>svg.children.find(e=>e.getAttribute('class')==='weekly-api-quota-average');
 assert.equal(average(),undefined,'the time view retains its existing chart');
 find('weekly-api-view-quota').onclick();
 assert.equal(average().children.at(-1).textContent,'平均 1050');
 assert.equal(svg.getAttribute('aria-describedby'),'weekly-api-quota-average');
 const bars=svg.children.filter(e=>e.tagName==='rect');
 assert.equal(bars.length,7);
 assert.equal(bars.at(-2).children[0].textContent,'7% → 8% · 15000');
 assert.equal(bars.at(-1).getAttribute('class'),'weekly-api-quota-gap');
 assert.ok(Number(bars.at(-2).getAttribute('y'))<Number(average().children[1].getAttribute('y1')));
 const slider=find('weekly-api-time');slider.value='6';slider.oninput();
 assert.equal(chart.root.children[1].children[0].textContent,'15000');
 assert.equal(average().children.at(-1).textContent,'平均 1050');
 find('weekly-api-view-time').onclick();
 assert.equal(average(),undefined);
 assert.equal(svg.getAttribute('aria-describedby'),null);
});

test('quota layout preserves reset order, fractional widths and explicit gaps',()=>{
 const list=[positioned(0,1,95,96,'1'),positioned(1,1,96,97,'1'),
  positioned(3,2,1,2,'1'),positioned(4,2,2,2.5,'1'),positioned(5,2,3,4,'1','unpriced')];
 const layout=quotaAxisLayout(list);
 assert.deepEqual(layout.spans.map(s=>[s.start,s.end,s.breakBefore]),
  [[0,1,false],[1,2,false],[3,4,true],[4,4.5,false],[5,6,false]]);
 const {chart,find}=fixture();
 chart.update(data({period:'all',projection:{status:'available',rows:list},endMs:start+6*hour}));
 find('weekly-api-view-quota').onclick();
 const svg=chart.root.children.at(-1).children[0];
 const labels=svg.children.filter(e=>e.tagName==='text'&&e.getAttribute('y')==='281').map(e=>e.textContent);
 assert.deepEqual(labels,['95%','96%','1%','2%','3%','4%']);
 const pick=position=>svg.listeners.pointerdown({clientX:62+position/layout.end*(900-76)});
 pick(3.5);assert.equal(chart.root.children[1].children[2].children[0].textContent,'1% → 2%');
 pick(2.5);assert.equal(chart.root.children[1].children[0].textContent,'—');
 pick(5.5);assert.equal(chart.root.children[1].children[0].textContent,'—');
 pick(.5);assert.equal(chart.root.children[1].children[2].children[0].textContent,'95% → 96%');
 chart.update(data({period:'24h',projection:{status:'available',rows:list},endMs:start+25*hour}));
 const bars=svg.children.filter(e=>e.tagName==='rect');
 assert.equal(bars.length,4,'the first interval ends at the window boundary and is excluded');
 assert.equal(bars[0].children[0].textContent,'96% → 97% · 100');
});

test('quota following advances after a local gap without changing the cycle or percentage labels',()=>{
 const {chart,find}=fixture();
 const first=positioned(0,1,38,39,'1');
 const gap={...positioned(1,1,39,40,'1','quota_conflict'),quotaPosition:null};
 const recovered=positioned(3,1,41,42,'2');
 const publish=(list,end)=>chart.update(data({projection:{status:'available',rows:list},
  generatedAt:new Date(start+end*hour).toISOString(),endMs:start+end*hour}));
 publish([first],1);find('weekly-api-view-quota').onclick();
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'38% → 39%');
 publish([first,gap],2);
 publish([first,gap,recovered],4);
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'41% → 42%');
 const svg=chart.root.children.at(-1).children[0];
 const bars=svg.children.filter(e=>e.tagName==='rect');
 assert.deepEqual(bars.map(e=>e.children[0].textContent),['38% → 39% · 100','41% → 42% · 200']);
 assert.equal(svg.children.filter(e=>e.getAttribute('class')==='weekly-api-quota-break').length,1);
 assert.equal(recovered.quotaPosition.cycleOrdinal,first.quotaPosition.cycleOrdinal);
 publish([first,gap,recovered,{...positioned(4,1,42,43,'3'),segment:recovered.segment}],5);
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'42% → 43%');
 find('weekly-api-view-time').onclick();
 const sigma=find('weekly-api-sigma');sigma.value='0';sigma.onchange();
 const path=svg.children.find(e=>e.tagName==='path');
 assert.equal((path.getAttribute('d').match(/M/g)??[]).length,2,'time paths do not connect across the refused interval');
});

test('manual quota selection stays pinned through updates and mode changes; a new scope follows again',()=>{
 const {chart,find}=fixture();const first=positioned(0,1,38,39,'1'),second=positioned(1,1,39,40,'2');
 const publish=(list,end,extra={})=>chart.update(data({projection:{status:'available',rows:list},
  generatedAt:new Date(start+end*hour).toISOString(),endMs:start+end*hour,...extra}));
 publish([first,second],2);find('weekly-api-view-quota').onclick();
 const slider=find('weekly-api-time');slider.value='2';slider.oninput();
 const selected=chart.reading().selected;
 const third=positioned(2,1,40,41,'3');publish([first,second,third],3);
 assert.equal(chart.reading().selected,selected);
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'39% → 40%');
 find('weekly-api-view-time').onclick();find('weekly-api-view-quota').onclick();
 assert.equal(chart.reading().selected,selected);
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'39% → 40%');
 publish([first,third],4);
 assert.equal(chart.root.children[1].children[0].textContent,'—','a removed pinned interval cannot silently select the latest bar');
 publish([first,second,third],4,{period:'7d'});
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'40% → 41%');
 const fourth=positioned(3,1,41,42,'4');publish([first,second,third,fourth],5,{period:'7d'});
 assert.equal(chart.root.children[1].children[2].children[0].textContent,'41% → 42%');
});

test('manual time selection at the latest endpoint remains pinned instead of inferring follow from its timestamp',()=>{
 const {chart,find}=fixture();const first=positioned(0,1,10,11,'1');
 chart.update(data({projection:{status:'available',rows:[first]},endMs:start+hour}));
 const svg=chart.root.children.at(-1).children[0];svg.listeners.pointerdown({clientX:886});
 assert.equal(chart.reading().selected,start+hour);
 chart.update(data({projection:{status:'available',rows:[first,positioned(1,1,11,12,'2')]},
  generatedAt:new Date(start+5*hour).toISOString(),endMs:start+2*hour}));
 assert.equal(chart.reading().selected,start+hour);
});

test('quota average requires four priced intervals and accepts a genuine zero',()=>{
 const flat=[0,1,2,3].map(i=>positioned(i,1,i,i+1,'0'));
 assert.equal(quotaWeeklyUsdAverage(flat),0);
 assert.equal(quotaWeeklyUsdAverage([...flat.slice(0,3),positioned(3,1,3,4,'8','unpriced')]),null);
});
test('regressed responses preserve previous plot; invalid smoothing and unavailable data stay visible',()=>{
 const {chart,find}=fixture();chart.update(data());const canvas=chart.root.children.at(-1),svg=canvas.children[0];
 const before=svg.children;chart.update(data({generatedAt:new Date(start).toISOString()}));
 assert.equal(chart.reading().failure,'weekly_api_report_regressed');assert.equal(svg.children,before);
 chart.update(data({projection:{status:'unavailable',reason:'weekly_api_source_mismatch',rows:[]}}));
 const sigma=find('weekly-api-sigma');sigma.value='15';sigma.onchange();
 assert.equal(chart.reading().failure,'weekly_api_source_mismatch');
 chart.update(data({projection:{status:'available',rows:[rows[0],{...rows[1],startMs:start+1}]}}));
 assert.equal(chart.reading().failure,'weekly_api_smoothing_invalid');
});
test('the closed browser contract rejects malformed evidence and every new status is translated',()=>{
 assert.equal(normalizeWeeklyApiIntervals(undefined).reason,'weekly_api_intervals_unavailable');
 assert.equal(normalizeWeeklyApiIntervals({rows:[],privatePath:'synthetic'}).reason,'weekly_api_validation_failed');
 for(const locale of SUPPORTED_LOCALES)for(const name of ['title','details','off','smoothing','quotaAverage','reason.review_origin_unresolved',
  'loading','recalculating','updating','readFailed','failure.smoothing','failure.validation','failure.sourceUnavailable','failure.sourceMismatch','failure.stale','failure.resource','failure.pending','failure.projection']){
  const key=`allowance.interval.${name}`;assert.notEqual(translate(key,{code:'synthetic',value:30},locale),key);
 }
});

test('missing source verification and genuine source mismatch have distinct messages and keep plots unavailable',()=>{
 const {chart}=fixture();chart.setLoadState('ready');
 for(const [reason,key]of [['weekly_api_source_unavailable','sourceUnavailable'],['weekly_api_source_mismatch','sourceMismatch']]){
  chart.update(data({projection:{status:'unavailable',reason,rows:[]}}));
  const canvas=chart.root.children.at(-1);
  assert.equal(canvas.children[2].children[0].textContent,translate(`allowance.interval.failure.${key}`,{},'en-US'));
  assert.equal(canvas.children[0].children.length,0);
  assert.equal(chart.reading().failure,reason);
 }
});

test('loading, unavailable, failure and confirmed empty states never render fabricated zero evidence',()=>{
 const {chart,find,calls}=fixture();
 const canvas=chart.root.children.at(-1),svg=canvas.children[0],panel=canvas.children[2];
 const check=(state,message,retry)=>{
  assert.equal(chart.root.dataset.state,state);
  assert.equal(svg.children.length,0,'no axes, zero line, guide or empty verdict in an unavailable plot');
  assert.equal(svg.getAttribute('viewBox'),'0 0 900 300','plot bounds remain reserved');
  assert.equal(chart.root.children[1].style.visibility,'hidden');
  assert.equal(panel.hidden,false);assert.equal(panel.children[0].textContent,message);
  assert.equal(find('weekly-api-time').hidden,true);assert.equal(find('weekly-api-time').disabled,true);
  assert.equal(find('weekly-api-sigma').disabled,true);
  assert.equal(chart.root.children[2].hidden,true,'only one status is visible');
  assert.equal(find('weekly-api-state-retry').hidden,!retry);
 };
 check('loading','Loading interval data…',false);
 chart.update(data({projection:{status:'unavailable',reason:'weekly_api_source_pending',rows:[]}}));
 check('loading','Recalculating interval data; no previous chart is available to display.',false);
 chart.setLoadState('ready');
 check('unavailable','Interval data is unavailable for now',true);
 find('weekly-api-state-retry').onclick();assert.deepEqual(calls,['retry']);
 chart.setLoadState('error');check('error','Interval data could not be loaded',true);
 chart.setLoadState('loading');check('loading','Recalculating interval data; no previous chart is available to display.',false);
 chart.update(data({projection:{status:'unavailable',reason:'weekly_api_validation_failed',rows:[]}}));
 check('error','Interval validation failed',false);
 chart.setLoadState('ready');check('error','Interval validation failed',true);
 chart.update(data({projection:{status:'available',rows:[]}}));
 check('empty','No calculable intervals in this range',false);
 chart.update(data());
 assert.equal(chart.root.dataset.state,'ready');assert.equal(panel.hidden,true);
 assert.equal(chart.root.children[1].style.visibility,'');
 assert.equal(find('weekly-api-sigma').disabled,false);assert.equal(find('weekly-api-time').hidden,false);
 assert.ok(svg.children.some(e=>e.tagName==='path'&&e.getAttribute('d')));
});

test('a failed first read offers retry and a real zero value remains usable evidence',()=>{
 const {chart,find}=fixture();chart.setLoadState('error');
 assert.equal(chart.root.dataset.state,'error');assert.equal(find('weekly-api-state-retry').hidden,false);
 chart.setLoadState('ready');chart.update(data({projection:{status:'available',rows:[{...rows[0],weeklyUsd:0}]}}));
 assert.equal(chart.root.dataset.state,'ready');assert.equal(chart.root.children[1].children[0].textContent,'0');
 assert.equal(find('weekly-api-time').hidden,false);
});

test('saved language applies to loading and unavailable states before any data exists',()=>{
 const {chart,find,documentRef}=fixture();
 documentRef.documentElement.lang='zh-Hans';chart.setLoadState('loading');
 assert.equal(chart.root.children.at(-1).children[2].children[0].textContent,'正在加载区间数据…');
 assert.equal(find('weekly-api-sigma').children[0].textContent,'不平滑');
 chart.setLoadState('error');
 assert.equal(chart.root.children.at(-1).children[2].children[0].textContent,'无法读取区间数据');
});

test('pending recalculation without a prior curve stays explicit in every shipped locale',()=>{
 const {chart,find,documentRef}=fixture();
 for(const locale of SUPPORTED_LOCALES){
  documentRef.documentElement.lang=locale;chart.setLoadState('loading');
  for(const reason of ['weekly_api_source_pending','weekly_api_intervals_unavailable']){
   chart.update(data({projection:{status:'unavailable',reason,rows:[]}}));
   const canvas=chart.root.children.at(-1),panel=canvas.children[2];
   assert.equal(panel.children[0].textContent,translate('allowance.interval.recalculating',{},locale));
   assert.equal(canvas.children[0].children.length,0,'a retained summary cannot invent a curve or zero axis');
   assert.equal(find('weekly-api-time').disabled,true);
   assert.equal(chart.root.children[2].hidden,true,'no previous-report-retained notice accompanies an absent curve');
  }
 }
 chart.setLoadState('ready');chart.update(data());
 assert.equal(chart.root.dataset.state,'ready');
 assert.equal(chart.root.children.at(-1).children[2].hidden,true);
 assert.equal(find('weekly-api-time').disabled,false);
});

test('retained evidence stays selectable through updates and raw diagnostics stay out of the primary status',()=>{
 const {chart,find}=fixture();chart.setLoadState('ready');chart.update(data());
 const reading=chart.reading().selected,value=chart.root.children[1].children[0].textContent;
 chart.setLoadState('loading');chart.update(data({failure:'weekly_api_source_pending'}));
 assert.equal(chart.root.dataset.state,'ready');assert.equal(chart.reading().selected,reading);
 assert.equal(chart.root.children[1].children[0].textContent,value,'pending refresh preserves the displayed smoothed reading');
 assert.equal(find('weekly-api-sigma').disabled,false);
 const warning=chart.root.children[2];assert.equal(warning.hidden,false);
 assert.equal(warning.children[0].textContent,'Updating intervals; previous report retained');
 assert.equal(warning.children[1].hidden,true);
 chart.setLoadState('ready');assert.equal(warning.children[0].textContent,'Previous report retained');
 assert.equal(chart.reading().failure,'weekly_api_source_pending','the diagnostic remains available to details');
});
