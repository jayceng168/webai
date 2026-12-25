import type { Provider } from './catalog.js';
import { normalizeRelayBase, relayModelLabel, relayProtocol } from './relayIdentity.js';

// This module runs on both sides of the connection. Only the summary types
// cross the public rankings API. No result, user or photo IDs are returned.
export type Identity = {
  provider: Provider;
  model: string;
  baseUrl?: string;
  relayProtocol?: 'chat' | 'responses';
};
export const measured = ['accuracy', 'speed', 'balanced'] as const;
export type Measured = typeof measured[number];
export const metrics = [...measured, 'participation', 'recommendation'] as const;
export type Metric = typeof metrics[number];
export const minimumPublicPhotos = 1;
// Kept as a named export for older callers; automatic scores no longer use a
// three-photo cohort threshold. One visible photo is enough to be ranked.
export const legacyMinimumPhotos = 3;
// A temporary browser comparison may use the same model name through two
// different compatible relays. Keep that distinction in memory only; the
// relay URL is never persisted or returned by the server. Compatible relays
// compare canonical base URLs plus protocol; other providers and old records
// without a relay address keep their original key.
export const modelKey = ({provider,model,baseUrl,relayProtocol: protocol}:Identity) => {
  const prefix = provider + ':' + model.trim();
  const raw = baseUrl?.trim();
  if (provider !== 'compatible') return prefix + (raw ? ':' + raw : '');
  if (!raw) return protocol === 'responses' ? prefix + '::responses' : prefix;
  try {
    return prefix + ':' + normalizeRelayBase(raw) + ':' + relayProtocol(raw, protocol);
  } catch {
    // Keep invalid drafts comparable in memory without making UI renders throw.
    return prefix + ':' + raw + ':' + relayProtocol(raw, protocol);
  }
};
// Canonical model name for leaderboard aggregation only. Runtime calls,
// caching, repeat checks and stored DB rows keep full route/relay identities.
// - compatible: strip the reserved relayv1 prefix and integrity suffix so the
//   same model through different relays or protocols merges on rankings.
// - magpie: strip gateway channel/route prefixes (e.g. auto/, workbuddy-ai/,
//   workbuddy/) so identical underlying models share one leaderboard entry.
export function rankingBaseModel(provider: Provider, model: string): string {
  const label = relayModelLabel(model.trim());
  if (provider === 'magpie') {
    const slash = label.lastIndexOf('/');
    if (slash >= 0 && slash < label.length - 1) return label.slice(slash + 1);
  }
  return label;
}
export function rankingModelKey({ provider, model }: Pick<Identity, 'provider' | 'model'>): string {
  return provider + ':' + rankingBaseModel(provider, model).toLocaleLowerCase('en-US');
}
export const day = 86_400_000;
export type Sample = Identity & {photo:string;created:number} & (
  | {kind:'accuracy';value:number;best?:number;attempts?:number;medianMs?:number|null;timedValue?:number|null;timedAttempts?:number}
  | {kind:'participation';person:number;confidence:number;durationMs?:number|null}
  | {kind:'speed';durationMs:number;attempts?:number}
  | {kind:'balanced';value:number;medianMs:number;attempts?:number}
  | {kind:'recommendation';person:number;vote:1|-1}
);
export type Statistics = {
  score:number;
  photos:number;
  recent:number;
  count:number;
  people?:number;
  positive?:number;
  confidence?:number;
  attempts?:number;
  perfect?:number;
  spread?:number;
  distribution?:number[];
  best?:number;
  meanMs?:number;
  meanAccuracy?:number;
};
export type ModelSummary = Identity & Record<Metric,Statistics|null> & {
  mergedCount?: number;
  variants?: string[];
};
export type ComparisonRow = Identity & Statistics & {wins:number;ties:number};
export type Comparison = {common:number;items:ComparisonRow[]};
export type Ranked = ModelSummary & {stats:Statistics;rank:number};

function average(values:number[]) {
  return values.reduce((total,value)=>total+value,0)/values.length;
}
export function hasTime(value:unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
export function medianMs(values: readonly (number|null|undefined)[]) {
  if(!values.length || !values.every(hasTime))return null;
  const sorted=[...values].sort((a,b)=>a-b);
  const mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
}
// A group represents one account on exactly one photo and one model. It may
// be a private, photo-local ordinal instead of a database identifier.
export type Attempt = { group: number; durationMs?: number|null };
export function photoTiming(rows: readonly Attempt[]) {
  const perPerson = new Map<number, number[]>();
  let timedAttempts = 0;
  for (const row of rows) {
    if (!hasTime(row.durationMs)) continue;
    const values = perPerson.get(row.group);
    if (values) values.push(row.durationMs);
    else perPerson.set(row.group, [row.durationMs]);
    timedAttempts++;
  }
  return {
    timedAttempts,
    timedPeople: perPerson.size,
    medianMs: medianMs(Array.from(perPerson.values(), medianMs)),
  };
}
export type ScoredAttempt = Attempt & {score:number;best:number};
export function photoStatistics(rows: readonly ScoredAttempt[]) {
  if (!rows.length) throw Error('缺少成功识别记录');
  const accounts = group(rows, row => String(row.group));
  const means = Array.from(accounts.values(), list => {
    const timed = list.filter(row => hasTime(row.durationMs));
    return {
      score:average(list.map(row=>row.score)),
      best:average(list.map(row=>row.best)),
      timed:timed.length ? average(timed.map(row=>row.score)) : null,
    };
  });
  const timed = means.flatMap(row => row.timed === null ? [] : [row.timed]);
  return {
    value:average(means.map(row=>row.score)),
    best:average(means.map(row=>row.best)),
    attempts:rows.length,
    people:accounts.size,
    timedValue:timed.length ? average(timed) : null,
    ...photoTiming(rows),
  };
}
function hasScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}
// Fixed 10 s midpoint, no dependence on other competitors or on the UI filter.
export function balancedScore(accuracy:number,ms:number) {
  if(!hasTime(ms))throw new RangeError('缺少有效计时');
  return accuracy * (0.8 + 0.2 * (10000 / (10000 + ms)));
}
export function requiresPhotos(metric:Metric) {
  return metric==='accuracy' || metric==='balanced' || metric==='speed';
}
function eligible(row:Sample,metric:Metric) {
  if(metric==='balanced')return (row.kind==='balanced' && hasTime(row.medianMs) && hasScore(row.value)) || (row.kind==='accuracy' && hasTime(row.medianMs) && hasScore(row.timedValue));
  if(metric==='speed')return (row.kind==='speed' && hasTime(row.durationMs)) || (row.kind==='accuracy' && hasTime(row.medianMs));
  return row.kind===metric;
}
function group<T>(rows:Iterable<T>, key:(row:T)=>string) {
  const groups=new Map<string,T[]>();
  for(const row of rows){
    const name=key(row);
    const list=groups.get(name);
    if(list)list.push(row);
    else groups.set(name,[row]);
  }
  return groups;
}
function statistics(rows:Sample[], metric:Metric,minimum:number):Statistics|null {
  let records=rows.filter(r=>eligible(r,metric));
  if(!records.length)return null;
  const photos=new Set(records.map(row=>row.photo)).size;
  if(requiresPhotos(metric) && photos<minimum)return null;
  const recent=records.reduce((last,row)=>Math.max(last,row.created),0);
  const common={photos,recent,count:records.length};
  if(metric==='speed'){
    type LocalTimed = Extract<Sample,{kind:'accuracy'}> & {medianMs:number};
    const timed=records.filter((r):r is Extract<Sample,{kind:'speed'}>|LocalTimed =>
      r.kind==='speed' || (r.kind==='accuracy' && hasTime(r.medianMs)));
    // querySamples emits one median per photo, so photos receive equal weight.
    const medians=timed.map(r=>r.kind==='speed'?r.durationMs:r.medianMs!);
    const valid=medians.filter(hasTime);
    if(valid.length<minimum)return null;
    const meanMs=average(valid);
    const attempts=timed.reduce((n,r)=>n+(r.kind==='speed'?r.attempts??1:r.timedAttempts??1),0);
    return {...common,photos:valid.length,count:attempts,score:meanMs,meanMs,attempts};
  }
  if(metric==='balanced'){
    // Paired timed-only accuracy and latency were snapshotted together.
    type LocalPaired = Extract<Sample,{kind:'accuracy'}> & {medianMs:number;timedValue:number};
    const paired=records.filter((r):r is Extract<Sample,{kind:'balanced'}>|LocalPaired =>
      (r.kind==='balanced'&&hasTime(r.medianMs))||(r.kind==='accuracy'&&hasTime(r.medianMs)&&hasScore(r.timedValue)));
    const values=paired.map(r=>r.kind==='accuracy'?r.timedValue!:r.value);
    const times=paired.map(r=>r.medianMs!);
    return {...common,photos:paired.length,count:paired.length,score:average(paired.map((_r,i)=>balancedScore(values[i],times[i]))),
      meanMs:average(times),meanAccuracy:average(values),
      attempts:paired.reduce((n,r)=>n+(r.kind==='accuracy'?r.timedAttempts??0:r.attempts??1),0)};
  }
  if(metric==='accuracy'){
    // Exactly one mean per photo, regardless of the number of participants.
    const samples=records.filter(r=>r.kind==='accuracy');
    const values=samples.map(r=>r.value);
    const score=average(values);
    const distribution=[0,0,0,0,0];
    for(const value of values)distribution[Math.min(4,Math.floor(value/25))]++;
    return {...common,score,attempts:samples.reduce((n,r)=>n+(r.attempts??1),0),perfect:distribution[4],distribution,
      spread: Math.sqrt(average(values.map(value=>(value-score)**2))),
      ...(samples.every(r=>r.best!==undefined)?{best:average(samples.map(r=>r.best!))}:{})};
  }
  if(metric==='participation'){
    const submissions=records.filter(r=>r.kind==='participation');
    return {...common,score:submissions.length,people:new Set(submissions.map(r=>r.person)).size,
      confidence:average(submissions.map(r=>r.confidence))*100};
  }
  const votes=records.filter(r=>r.kind==='recommendation');
  const byUser=group(votes,row=>String(row.person));
  const ratios=Array.from(byUser.values(),list=>list.filter(r=>r.vote===1).length/list.length);
  return {...common,score:average(ratios)*100,people:byUser.size,positive:votes.filter(r=>r.vote===1).length};
}
export function summarize(rows:Sample[],minimum=minimumPublicPhotos):ModelSummary[]{
  const items:ModelSummary[]=[];
  for(const list of group(rows,modelKey).values()){
    const {provider,model}=list[0];
    const accuracy=statistics(list,'accuracy',minimum);
    const speed=statistics(list,'speed',minimum);
    const balanced=statistics(list,'balanced',minimum);
    const participation=statistics(list,'participation',minimum);
    const recommendation=statistics(list,'recommendation',minimum);
    if(accuracy||speed||balanced||participation||recommendation)items.push({provider,model,accuracy,speed,balanced,participation,recommendation});
  }
  return items;
}
// Compare exactly what is shown: nearest millisecond or one decimal point.
// A larger key is better, including for speed. Secondary keys never break ties.
export const roundScore = (value: number) => Math.round(value * 10) / 10;
export function rankValue(metric:Metric,score:number){
  return metric==='speed' ? -Math.round(score) : roundScore(score);
}
function order(a:Identity & Statistics,b:Identity & Statistics,metric:Metric){
  return rankValue(metric,b.score)-rankValue(metric,a.score)||b.photos-a.photos||b.count-a.count||modelKey(a).localeCompare(modelKey(b));
}
export function rankModels(items:ModelSummary[],metric:Metric):Ranked[]{
  const ranked=items.flatMap(item=>{const stats=item[metric];return stats?[{...item,stats,rank:0}]:[]});
  ranked.sort((a,b)=>order({...a,...a.stats},{...b,...b.stats},metric));
  ranked.forEach((row,index)=>{
    const prior=ranked[index-1];
    row.rank=prior&&rankValue(metric,row.stats.score)===rankValue(metric,prior.stats.score)?prior.rank:index+1;
  });
  return ranked;
}
export function compareModels(rows:Sample[],selected:Identity[],metric:Metric,minimum=minimumPublicPhotos):Comparison {
  const keys=new Set(selected.map(modelKey));
  if(keys.size<2||keys.size!==selected.length||keys.size>4)throw Error('请选择 2 至 4 个不同模型。');
  const byPhoto=group(rows.filter(r=>eligible(r,metric)&&keys.has(modelKey(r))),r=>r.photo);
  const shared=new Map(selected.map(m=>[modelKey(m),{samples:[] as Sample[],wins:0,ties:0}]));
  const intersection=Array.from(byPhoto.values()).filter(list=>new Set(list.map(modelKey)).size===keys.size);
  const cohort=intersection;
  const common=cohort.length;
  if(!common||(requiresPhotos(metric)&&common<minimum))return {common:0,items:[]};
  for(const list of cohort){
    const models=group(list,modelKey);
    const scores=Array.from(models,([key,batch])=>{
      const entry=shared.get(key)!;
      for(const row of batch)entry.samples.push(row);
      // The common cohort has already been checked. Per-photo arithmetic is
      // private to the comparison; no individual score is returned here.
      const score=statistics(batch,metric,1)!.score;
      return {entry,score:rankValue(metric,score)};
    });
    const best=Math.max(...scores.map(s=>s.score));
    const leaders=scores.filter(item=>item.score===best);
    for(const {entry} of leaders)if(leaders.length===1)entry.wins++;else entry.ties++;
  }
  const items=selected.map(({provider,model})=>{
    const {samples,wins,ties}=shared.get(modelKey({provider,model}))!;
    return {provider,model,...statistics(samples,metric,minimum)!,wins,ties};
  }).sort((a,b)=>order(a,b,metric));
  return {common,items};
}
