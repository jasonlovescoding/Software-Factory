import {createHash,randomUUID} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';

const defaultsUrl=new URL('../config/execution-limits.json',import.meta.url);

function readLimits(path) {
  return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
}

const defaults=Object.freeze(readLimits(defaultsUrl));
const legacyUnits={
  httpTimeoutMs:{key:'httpTimeoutSeconds',scale:1000},
  streamBytes:{key:'streamMiB',scale:1048576},
  dagReconcileMs:{key:'dagReconcileSeconds',scale:1000},
  candidateSyntaxTimeoutMs:{key:'candidateSyntaxTimeoutSeconds',scale:1000},
  helperRecordTtlMs:{key:'helperRecordTtlSeconds',scale:1000},
  browserPackageBytes:{key:'browserPackageMiB',scale:1048576},
  portalForwardTimeoutMs:{key:'portalForwardTimeoutSeconds',scale:1000},
  browserReplayTimeoutMs:{key:'browserReplayTimeoutSeconds',scale:1000},
  browserScreenshotBytes:{key:'browserScreenshotMiB',scale:1048576},
  desktopSessionTtlMs:{key:'desktopSessionTtlSeconds',scale:1000},
  regressionTimeoutMs:{key:'regressionTimeoutSeconds',scale:1000},
  regressionOutputBytes:{key:'regressionOutputMiB',scale:1048576},
  reportGitBufferBytes:{key:'reportGitBufferMiB',scale:1048576},
  designerWakeTimeoutMs:{key:'designerWakeTimeoutSeconds',scale:1000},
  gitTimeoutMs:{key:'gitTimeoutSeconds',scale:1000},
  modelManagementTimeoutMs:{key:'modelManagementTimeoutSeconds',scale:1000},
};
const unitScales=Object.fromEntries(Object.values(legacyUnits).map(({key,scale})=>[key,scale]));
const retiredKeys=[
  'buildTimeoutMs','buildTimeoutSeconds','codexTimeoutMs','codexTimeoutSeconds',
  'helperReportCharacters','helperWaitMs','postMortemContextCharacters','plannerHistoryCharacters','candidateGitBufferBytes','designerWakeErrorCharacters',
  'candidateDefaultBytes','candidateMaximumBytes','candidateAnchorBytes','candidateDiffOverheadBytes','finalHandoffTokens',
  'steeringReportCharacters','plannerEvidenceExcerptCharacters','streamBodyCharacters',
  'delegatesPerBatch','promptCharacters','feedbackNoteCharacters','feedbackEvidenceCharacters','routingReasonCharacters','reviewReasonCharacters','designEvidenceCharacters','taskFeedbackHistoryItems','versionSummaryCharacters','designerDecisionReferences','browserAllowlistPaths','gitReviewChangedPaths','projectSkills','skillSummaryCharacters','skillExcerptCharacters','skillFilesPerRole','selectedSkillsPerRole','taskEvidenceReferences',

  'planTasks','planCharacters','designRequestCharacters','taskInstructionCharacters','taskCriteriaCharacters',
  'previousEvidenceItems','amendmentHistoryItems',
  'browserBlockedSamples','browserConsoleSamples','browserPageErrorSamples',
  'candidateGitTimeoutMs','lifecycleGitTimeoutMs','reportGitTimeoutMs','codexDiscoveryTimeoutMs','codexLoginTimeoutMs','modelDirectoryTimeoutMs','modelEffortProbeTimeoutMs','connectionProbeTimeoutMs',
  'previousReportCharacters','previousPlanCharacters','previousInstructionCharacters','previousOrchestrationCharacters','previousAmendmentCharacters','buildRuntimeProbeMs','buildDependencyProbeMs','buildStageProbeMs',
  'helperCostPromptPaddingCharacters','postMortemCompactAfterCharacters','browserErrorNameCharacters',
  'candidateFiles','candidateChecks','candidatePathCharacters','candidateCheckNameCharacters','candidateCheckValueCharacters','buildOutputs','buildDependencies','helperInstructionCharacters','taskIdCharacters','taskTitleCharacters','deliverableLinks','browserTaskReplays','referenceLines','desktopInstructionCharacters','regressionChecks','designerWakeKeyCharacters','browserOverlayTimeoutMs','browserLaunchTimeoutMs','browserNavigationTimeoutMs','browserVisibleTimeoutMs','browserScreenshotTimeoutMs','browserReadyTimeoutMs','postMortemReportCharacters','postMortemActorErrorCharacters','postMortemReviewCharacters','postMortemFailureCharacters'];

function readOverrides(path) {
  const overrides=readLimits(path);
  if(overrides && typeof overrides==='object' && !Array.isArray(overrides)) {
    for(const key of retiredKeys) delete overrides[key];
    for(const [old,{key,scale}] of Object.entries(legacyUnits)) {
      if(!Object.hasOwn(overrides,old)) continue;
      if(!Object.hasOwn(overrides,key)) overrides[key]=Number.isSafeInteger(overrides[old]) ? overrides[old]/scale : NaN;
      delete overrides[old];
    }
  }
  return validateOverrides(overrides);
}

function validateOverrides(overrides) {
  if(!overrides || typeof overrides!=='object' || Array.isArray(overrides)) {
    throw new Error('执行边界配置必须是 JSON 对象');
  }
  for(const [key,value] of Object.entries(overrides)) {
    const expanded=value*(unitScales[key] ?? 1);
    const integer=Math.round(expanded);
    if(!Object.hasOwn(defaults,key) || !Number.isFinite(value) || Math.abs(integer-expanded)>1e-6 || integer<1 || !Number.isSafeInteger(integer) || (key.endsWith('Seconds') && key!=='helperRecordTtlSeconds' && key!=='desktopSessionTtlSeconds' && integer>0x7fff_ffff)) {
      if(key.endsWith('Seconds') && integer>0x7fff_ffff) throw new Error(key+' 超过本机计时器可接受的秒数');
      throw new Error('执行边界配置无效：'+key);
    }
  }
  return overrides;
}

function validateCombined(limits) {

  return Object.freeze(limits);
}

export function loadExecutionLimits(path=process.env.FACTORY_EXECUTION_LIMITS) {
  return validateCombined({...defaults,...(path ? readOverrides(path) : {})});
}

function readSaved(file) {
  try {return readOverrides(file);}
  catch(error) {
    if(error.code==='ENOENT') return {};
    throw error;
  }
}

export function openExecutionLimitSettings(db,instancePath=process.env.FACTORY_EXECUTION_LIMITS) {
  const file=resolve(db+'.execution-limits.json');
  const instance=instancePath ? readOverrides(instancePath) : {};
  let saved=readSaved(file);
  let effective=validateCombined({...defaults,...instance,...saved});
  const observers=new Set();
  const owner=(key,saved)=>Object.hasOwn(saved,key)?'workbench':Object.hasOwn(instance,key)?'instance':'default';
  function describe() {
    const revision=createHash('sha256').update(JSON.stringify(saved)).digest('hex');
    return {revision,fields:Object.entries(effective).map(([key,value])=>({
      key,value,source:owner(key,saved),
      resetValue:instance[key] ?? defaults[key],resetSource:owner(key,{}),
    }))};
  }
  function save({revision,changes}) {
    if(revision!==describe().revision) throw new Error('配置已变化，请重新读取高级设置');
    if(!changes || typeof changes!=='object' || Array.isArray(changes)) throw new Error('配置变更需要 JSON 对象');
    const next={...saved};
    for(const [key,value] of Object.entries(changes)) {
      if(!Object.hasOwn(defaults,key)) throw new Error('未知执行边界：'+key);
      if(value===null) delete next[key];
      else next[key]=value;
    }
    const validated=validateCombined({...defaults,...instance,...validateOverrides(next)});
    mkdirSync(dirname(file),{recursive:true});
    const temporary=file+'.'+randomUUID()+'.tmp';
    try {
      writeFileSync(temporary,JSON.stringify(next,null,2)+'\n',{flag:'wx'});
      renameSync(temporary,file);
    } finally {rmSync(temporary,{force:true});}
    effective=validated;
    saved=next;
    for(const observer of observers) observer();
    return describe();
  }
  return {get effective(){return effective;},describe,save,subscribe(observer){
    observers.add(observer);
    return ()=>observers.delete(observer);
  }};
}

export const executionLimitSettings=openExecutionLimitSettings(process.env.FACTORY_DB || '.local/state.sqlite');
const executionSnapshot=new AsyncLocalStorage();
export function withExecutionLimits(work) {
  return executionSnapshot.run(executionLimitSettings.effective,work);
}
export const executionLimits=new Proxy({...defaults},{
  get(_target,key){
    const limits=executionSnapshot.getStore() ?? executionLimitSettings.effective;
    const legacy=Object.hasOwn(legacyUnits,key) ? legacyUnits[key] : undefined;
    return legacy ? Math.round(limits[legacy.key]*legacy.scale) : limits[key];
  },
});

const operationDeadline=new AsyncLocalStorage();
export const withOperationDeadline=(expiresAt,work)=>operationDeadline.run(expiresAt,work);

export function operationTimeout(limitMs) {
  const expiresAt=operationDeadline.getStore();
  if(expiresAt===undefined) return limitMs;
  const remaining=Math.ceil(expiresAt-performance.now());
  if(remaining<=0) throw new DOMException('执行时限已到','TimeoutError');
  return Math.min(limitMs,remaining);
}
