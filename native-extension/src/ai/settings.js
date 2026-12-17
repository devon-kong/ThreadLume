import {createUsageSettings} from './usage-settings.js';
import {t,setUILanguage,localizeUI,format} from '../i18n.js';
import {send,errorText} from './client.js';
import {DEFAULTS,normalizePreferences} from './preferences.js';
import {el,button} from './dom.js';
import {icon} from './icons.js';
import {normalizeEndpoint,validateProviderConfig} from './custom-provider.js';
import {providerPermissions} from './transport-policy.js';
const d=document,root=d.getElementById('peek-settings');let prefs={...DEFAULTS},connection={state:'DISCONNECTED'},busy=false,notice='',undo=null,lastFailed=null,saveQueue=Promise.resolve(),saveRevision=0,pendingSaves=0,refreshRevision=0,confirmedPrefs={...DEFAULTS},providers={activeId:'doubao',services:[]},providerBusy=false,providerRevision=0,providerDialog=null,cacheCount=null,cacheClearing=false;
const providerDrafts=new Map();
let settingsPage='settings';
const usageSettings=createUsageSettings({document:d,preferences:()=>prefs,onSave:save,onChange:render,send});
chrome.runtime.onMessage?.addListener((m,sender)=>{
 if(sender.id!==chrome.runtime.id||sender.tab||m?.ns!=='peek-ai-v7')return;
 if(m.action==='usageHistoryChanged'){if(settingsPage==='data')void usageSettings.load();return;}
 if(m.action!=='stateChanged')return;
 refresh();if(settingsPage==='data')void usageSettings.load();
});
let setupOperation=null,setupStage='',setupHistory=null,setupHistoryRevision=0,setupHistoryClearing=false,settingsLoaded=false;const setupTimes=new Map();
function recordSetup(operationId,stage,status,extra={}){if(!operationId)return;send('recordSetupDiagnostic',{event:{operationId,stage,status,elapsedMs:Math.max(0,Math.round(performance.now()-(setupTimes.get(operationId)||performance.now()))),...extra}}).catch(()=>{});}
function sendProvider(action,data){recordSetup(data.operationId,'save_message','started');const pending=send(action,data);pending.then(()=>recordSetup(data.operationId,'save_message','success'),()=>recordSetup(data.operationId,'save_message','failed'));return pending;}
function showSetupHistory(text){const node=d.getElementById('pk-setup-history');if(node)node.textContent=text;}
async function readSetupHistory(){
 if(setupHistoryClearing)return null;const revision=++setupHistoryRevision;setupHistory=null;
 try{const history=await send('getSetupDiagnostics');if(revision!==setupHistoryRevision)return null;if(!history||!Array.isArray(history.events))throw Error('INVALID_MESSAGE');setupHistory=history;showSetupHistory(JSON.stringify(history,null,2));return history;}
 catch{if(revision===setupHistoryRevision)showSetupHistory(t('无法读取诊断，请重试。'));return null;}
}
async function clearSetupHistory(){
 if(setupHistoryClearing)return;setupHistoryClearing=true;++setupHistoryRevision;setupHistory=null;showSetupHistory('');
 try{await send('clearSetupDiagnostics');setupHistoryClearing=false;await readSetupHistory();}
 catch{showSetupHistory(t('无法读取诊断，请重试。'));}finally{setupHistoryClearing=false;}
}

const SETUP_LABELS={permission:t("正在请求域名授权…"),background:t("正在准备后台…"),rules:t("正在准备网络规则…"),model:t("正在检测模型…"),commit:t("正在保存配置…")};
function beginSetup(){setupOperation=crypto.randomUUID();setupTimes.set(setupOperation,performance.now());if(setupTimes.size>20)setupTimes.delete(setupTimes.keys().next().value);showSetup('permission');return setupOperation;}
function showSetup(stage){setupStage=t(SETUP_LABELS[stage]||'');const node=d.getElementById('pk-provider-phase');if(node)node.textContent=setupStage;const submit=d.getElementById('pk-provider-submit');if(submit?.disabled)submit.textContent=setupStage||t("正在检测…");}
chrome.runtime.onMessage?.addListener((m,sender)=>{if(sender.id!==chrome.runtime.id||sender.tab||m?.ns!=='peek-ai-v7'||m.action!=='providerProgress'||m.operationId!==setupOperation||!Object.hasOwn(SETUP_LABELS,m.stage))return;showSetup(m.stage);});
function applyTheme(){d.documentElement.dataset.peekAiTheme=prefs.theme==='system'?(connection.xTheme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')):prefs.theme;}
function toggle(name,label,description,disabled=false){
 const input=el(d,'input',{type:'checkbox',id:'pk-pref-'+name,'aria-label':label,...(disabled?{disabled:true}:{})});input.checked=prefs[name];input.addEventListener('change',()=>save({...prefs,[name]:input.checked}));
 return el(d,'label',{class:'pk-settings-row',for:input.id},el(d,'span',{},el(d,'strong',{text:label}),el(d,'small',{text:description})),input);
}
function identified(node,id){node.id=id;return node;}
function segmented(name,options){const group=el(d,'div',{class:'pk-segment','role':'group','aria-label':name==='theme'?t('外观'):name==='uiLanguage'?t('界面语言'):name==='outputLanguage'?t('输出语言'):t('视频优先展示')});for(const [value,label] of options){const b=button(d,label,()=>save({...prefs,[name]:value}));b.id='pk-'+name+'-'+value;b.setAttribute('aria-pressed',String(prefs[name]===value));group.append(b);}return group;}
async function save(next){
 ++refreshRevision;const revision=++saveRevision;pendingSaves++;prefs=normalizePreferences(next);notice=t("正在保存…");applyTheme();render();
 saveQueue=saveQueue.then(async()=>{
  try{const saved=await send('savePreferences',{preferences:next});confirmedPrefs=saved;if(revision===saveRevision){prefs=saved;notice=t("更改已自动保存");lastFailed=null;}}
  catch{if(revision===saveRevision){prefs={...confirmedPrefs};notice=errorText('SAVE_FAILED');lastFailed=next;}}
  finally{pendingSaves--;applyTheme();render();}
 });return saveQueue;
}
// Provider configuration lives only in this trusted settings document. Drafts
// stay in memory so a denied grant, failed probe or Escape never loses edits.
function providerSection(){
 const custom=providers.services.find(s=>s.id===providers.activeId),state=providerBusy?'CHECKING':connection.state,ready=state==='ready';
 const menu=el(d,'details',{id:'pk-provider-menu',class:'pk-provider-menu'},el(d,'summary',{'aria-label':t("选择 AI 服务")},el(d,'span',{id:'pk-provider-current',text:custom?.name||t("选择 AI 服务")}),el(d,'span',{'aria-hidden':true,text:'⌄'})));
 const options=el(d,'div',{class:'pk-provider-options'});
 for(const service of providers.services){
  const option=identified(button(d,'',()=>{d.getElementById('pk-provider-menu').open=false;activateProvider(service.id);}), 'pk-provider-'+service.id);option.disabled=providerBusy;option.setAttribute('aria-pressed',String(service.id===providers.activeId));option.append(el(d,'strong',{text:service.name}),el(d,'small',{text:service.model}));option.classList.add('pk-provider-option-main');
  const edit=identified(button(d,t("编辑"),()=>openProviderDialog(providers.services.find(s=>s.id===service.id))),'pk-provider-edit-'+service.id);edit.disabled=providerBusy;edit.classList.add('pk-provider-option-edit');options.append(el(d,'div',{class:'pk-provider-option-row'},option,edit));
 }
 menu.append(options);
 const add=identified(button(d,t("添加 AI 服务"),()=>openProviderDialog()),'pk-provider-add');add.disabled=providerBusy;
 const selector=el(d,'div',{class:'pk-provider-selector'},el(d,'strong',{text:t("AI 服务")}),...(providers.services.length?[menu]:[]),add);
 const label=ready?t("✓ 已连接"):providerBusy?t("正在检测…"):custom?t("连接需要处理"):t("尚未配置 AI 服务");
 const details=el(d,'div',{class:'pk-connection-name'},el(d,'strong',{text:custom?.model||t("使用自己的 AI 服务")}),el(d,'span',{class:ready?'pk-connected':'pk-connection-state',text:label}));
 const row=el(d,'div',{class:'pk-connection-row'},details);
 if(providerBusy)row.append(identified(button(d,t("取消检测"),cancelProviderCheck),'pk-connection-cancel'));
 else if(custom){row.append(identified(button(d,t("重新检测"),()=>activateProvider(custom.id)),'pk-connection-check-'+custom.id),identified(button(d,t("编辑服务"),()=>openProviderDialog(providers.services.find(s=>s.id===custom.id))),'pk-provider-edit'));}
 const foot=providerBusy?(setupStage||t("等待服务响应。")):custom?(ready?new URL(custom.baseURL).host+' · '+(custom.rememberKey?t("密钥已保存在此设备"):t("密钥仅在本次浏览器会话保存")):errorText(state)):errorText(state==='DOUBAO_UNAVAILABLE'?state:'AI_NOT_CONFIGURED');
 return el(d,'section',{id:'pk-connection-card',class:'pk-settings-card'},selector,row,el(d,'div',{class:'pk-connection-foot'},el(d,'span',{id:providerBusy?'pk-provider-phase':undefined,text:foot})));
}
function acceptProviderList(list){
 ++refreshRevision;providers=list;const active=list.services.find(s=>s.id===list.activeId);
 connection={...connection,state:'ready',providerId:active.id,providerName:active.name,connectionId:`custom:${active.id}:${active.version}`,checkedAt:active.checkedAt||null,setupOpen:false};
}
function refreshCommittedStatus(){
 const revision=refreshRevision;
 send('status').then(state=>{if(revision!==refreshRevision||state?.providerId!==providers.activeId||providerBusy||providerDialog)return;connection=state;render();}).catch(()=>{});
}
// Updating unpacked files does not reload Chrome's in-memory Manifest. Check
// before the gesture-bound request so a stale grant ceiling has a clear remedy.
function requestProviderPermission(baseURL,operationId){
 recordSetup(operationId,'permission_request','started');
 try{
 const request=providerPermissions(baseURL),permission=request.origins[0];
 const hosts=chrome.runtime.getManifest().optional_host_permissions||[];
 if(!hosts.includes('https://*/*')&&!hosts.includes(permission))throw Error('CUSTOM_EXTENSION_RELOAD_REQUIRED');
 // Chromium's DNR write queue is initialized at extension load. Granting the
 // API for the first time here can leave that queue uninitialized until reload.
 if(request.permissions?.some(p=>!chrome.runtime.getManifest().permissions?.includes(p)))throw Error('CUSTOM_EXTENSION_RELOAD_REQUIRED');
 const pending=chrome.permissions.request({origins:request.origins});Promise.resolve(pending).then(granted=>recordSetup(operationId,'permission_request','success',{granted:granted===true}),()=>recordSetup(operationId,'permission_request','failed'));return pending;
 }catch(e){recordSetup(operationId,'permission_request','failed');throw e;}
}
async function activateProvider(id){
 if(providerBusy||busy)return;const operationId=beginSetup(),revision=++providerRevision;++refreshRevision;providerBusy=true;notice='';render();
 try{const service=providers.services.find(s=>s.id===id);const permission=requestProviderPermission(service.baseURL,operationId);if(!await permission)throw Error('CUSTOM_PERMISSION_REQUIRED');if(revision!==providerRevision)return;const list=await sendProvider('activateProvider',{id,operationId});if(revision!==providerRevision)return;acceptProviderList(list);providerBusy=false;notice=t("连接成功，已启用服务");render();refreshCommittedStatus();}
 catch(e){if(revision===providerRevision)notice=errorText(e.message);}
 finally{if(revision===providerRevision){providerBusy=false;render();}}
}
function cancelProviderCheck(){recordSetup(setupOperation,'cancel','cancelled');setupOperation=null;++providerRevision;providerBusy=false;notice=t("已取消检测，保留原服务与草稿。");send('cancelProviderCheck').catch(()=>{});render();}
function openProviderDialog(service){
 if(providerDialog||providerBusy||busy)return;++refreshRevision;
 const draftId=service?.id||'new',prior=d.activeElement,draft=providerDrafts.get(draftId)||{name:service?.name||'',baseURL:service?.baseURL||'',model:service?.model||'',contextTokens:String(service?.contextTokens??32768),key:'',rememberKey:service?.rememberKey!==false,stream:service?.stream===true};
 const dialog=el(d,'dialog',{id:'pk-provider-dialog',class:'pk-provider-dialog','aria-labelledby':'pk-provider-title'}),form=el(d,'form',{id:'pk-provider-form',novalidate:true});providerDialog=dialog;
 const close=identified(button(d,'×',()=>dismiss()),'pk-provider-close');close.setAttribute('aria-label',t("关闭服务设置"));
 form.append(el(d,'header',{},el(d,'div',{},el(d,'h2',{id:'pk-provider-title',text:service?t("编辑 AI 服务"):t("添加 AI 服务")}),el(d,'p',{class:'pk-ai-muted',text:t("连接兼容 API，选择你习惯的模型。")})),close));
 const fields=el(d,'div',{class:'pk-provider-fields'});
 const field=(name,label,type='text')=>{const input=el(d,'input',{id:'pk-provider-'+name,type,autocomplete:'off',...(name==='key'?{'data-lpignore':'true'}:{})});input.value=draft[name];const wrap=el(d,'label',{class:'pk-provider-field',for:input.id},el(d,'span',{text:label}),input);return {input,wrap};};
 const name=field('name',t("服务名称")),url=field('baseURL',t("API 地址（Base URL）"),'url'),model=field('model',t("模型名称")),key=field('key',t("API Key"),'password');
 name.input.maxLength=80;model.input.maxLength=200;url.input.maxLength=2048;key.input.setAttribute('autocomplete','new-password');key.input.placeholder=t("输入 API Key");
 const endpoint=el(d,'small',{id:'pk-provider-endpoint',class:'pk-ai-muted'}),protocol=el(d,'div',{class:'pk-provider-field'},el(d,'span',{text:t("调用方式")}),el(d,'p',{class:'pk-provider-protocol',text:t("Chat Completions · OpenAI 兼容")}));
 fields.append(name.wrap,url.wrap,endpoint,el(d,'div',{class:'pk-provider-columns'},protocol,model.wrap));
 // The saved key is prefilled into the masked input; the inline eye only
 // toggles its visibility, and edits overwrite the stored key on save.
 const keyEye=identified(button(d,'',()=>setKeyVisible(!keyVisible),'pk-provider-key-eye'),'pk-provider-key-eye');
 function setKeyVisible(value){
  keyVisible=value;key.input.type=value?'text':'password';keyEye.replaceChildren(icon(d,value?'eyeoff':'eye'));
  const label=t(value?"隐藏 API Key":"显示 API Key");keyEye.title=label;keyEye.setAttribute('aria-label',label);keyEye.setAttribute('aria-pressed',String(value));
 }
 let keyVisible=false;setKeyVisible(false);
 key.wrap.append(el(d,'div',{class:'pk-provider-keybox'},key.input,keyEye));
 if(service?.hasKey)send('revealProviderKey',{id:service.id}).then(secret=>{
  if(typeof secret!=='string'||!secret||key.input.value||!dialog.open)return;
  key.input.value=secret;
 }).catch(()=>{});
 fields.append(key.wrap);
 const remember=el(d,'input',{id:'pk-provider-rememberKey',type:'checkbox'});remember.checked=draft.rememberKey;
 fields.append(el(d,'label',{class:'pk-provider-remember',for:remember.id},remember,el(d,'span',{text:t("记住在此设备")})),el(d,'small',{class:'pk-ai-muted',text:t("保存在浏览器本地存储，并非系统钥匙串加密。关闭后，Key 只在本次浏览器会话内保存。")}),el(d,'p',{class:'pk-ai-muted pk-provider-privacy',text:t("保存时会请求访问此 API 域名，并发送一条最小测试请求，不发送当前文章。连接成功后，当前字幕或正文仅发送至你选择的服务。")}));
 const context=field('contextTokens',t("上下文长度（tokens）"),'number');context.input.min='4096';context.input.max='2000000';context.input.step='1';context.input.required=true;
 const stream=el(d,'input',{id:'pk-provider-stream',type:'checkbox'});stream.checked=draft.stream===true;
 const advanced=el(d,'details',{id:'pk-provider-advanced',class:'pk-provider-advanced'},el(d,'summary',{text:t("高级选项（上下文与流式）")}),context.wrap,el(d,'small',{class:'pk-ai-muted',text:t("每次请求的总预算，包含提示词、输入和输出；本地估算并保留 20% 余量。长内容最多分 8 段后整合，会增加请求和费用。请勿超过服务商提供的实际上下文长度。")}),el(d,'label',{class:'pk-provider-remember',for:stream.id},stream,el(d,'span',{text:t("渐进显示摘要与脑图（流式）")})),el(d,'small',{class:'pk-ai-muted',text:t("更早开始阅读；保存时验证服务的流式兼容性。失败不自动重发，关闭后恢复完整结果方式。")}));
 fields.append(advanced);
 const error=el(d,'p',{id:'pk-provider-error',class:'pk-provider-error',role:'alert'}),cancel=identified(button(d,t("取消"),()=>dismiss()),'pk-provider-cancel'),submit=el(d,'button',{id:'pk-provider-submit',type:'submit',class:'pk-provider-primary',text:t("保存、检测并启用")});
 const bottom=el(d,'div',{class:'pk-provider-bottom'},error,el(d,'footer',{},cancel,submit));
 form.append(fields,bottom);dialog.append(form);d.body.append(dialog);
 const allInputs=[name.input,url.input,model.input,key.input,context.input];
 const clearInvalid=()=>{for(const input of allInputs)input.removeAttribute('aria-invalid');};
 const capture=()=>{const value={name:name.input.value,baseURL:url.input.value,model:model.input.value,contextTokens:context.input.value,key:key.input.value,rememberKey:remember.checked,stream:stream.checked};providerDrafts.set(draftId,value);return value;};
 const preview=()=>{clearInvalid();capture();try{endpoint.textContent=t("请求地址：")+normalizeEndpoint(url.input.value).endpoint+(providerPermissions(url.input.value).permissions?t("。此服务使用兼容网络规则，仅在该准确 API 地址移除 Origin 请求头。"):'');}catch{endpoint.textContent=url.input.value?t("仅支持 HTTPS Base URL，不含账号、查询参数或片段。"):t("填写服务商提供的 Base URL；请求路径会自动规范化。");}};
 form.addEventListener('input',preview);form.addEventListener('change',capture);preview();
 let checking=false,revision=0;
 const setChecking=value=>{checking=value;for(const node of form.querySelectorAll('input,button[type=submit]'))node.disabled=value;submit.textContent=value?t("正在检测…"):t("保存、检测并启用");cancel.textContent=value?t("取消检测"):t("取消");};
 function dismiss(){capture();if(checking)recordSetup(setupOperation,'cancel','cancelled');setupOperation=null;++revision;if(checking)send('cancelProviderCheck').catch(()=>{});dialog.close();}
 const keydown=event=>{if(!dialog.open)return;if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();dismiss();}else if(event.key==='Tab'){const nodes=[...dialog.querySelectorAll('button,input,summary')].filter(n=>!n.disabled&&(!n.closest('details:not([open])')||n.tagName==='SUMMARY')),first=nodes[0],last=nodes.at(-1);if(!nodes.length)return;if(event.shiftKey&&d.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey&&d.activeElement===last){event.preventDefault();first.focus();}}};
 window.addEventListener('keydown',keydown,true);dialog.addEventListener('cancel',e=>{e.preventDefault();dismiss();});dialog.addEventListener('close',()=>{window.removeEventListener('keydown',keydown,true);dialog.remove();providerDialog=null;if(prior?.isConnected)prior.focus({preventScroll:true});},{once:true});
 form.addEventListener('submit',async event=>{
  event.preventDefault();if(checking)return;clearInvalid();const value=capture();let config,normalized;
  try{config=validateProviderConfig({...(service?{id:service.id}:{}),name:value.name,protocol:'chat-completions',baseURL:value.baseURL,model:value.model,contextTokens:Number(value.contextTokens),rememberKey:value.rememberKey,stream:value.stream});normalized=normalizeEndpoint(value.baseURL);if(!value.key&&!service?.hasKey)throw Error('CUSTOM_KEY_REQUIRED');}
  catch(e){
   const code=e.code||e.message;
   error.textContent=errorText(code);
   const target=code==='CUSTOM_INVALID_URL'?url.input:code==='CUSTOM_KEY_REQUIRED'?key.input:code==='CUSTOM_INVALID_CONTEXT'?(advanced.open=true,context.input):(!value.name.trim()?name.input:(!value.model.trim()||/\s/.test(value.model.trim()))?model.input:name.input);
   target.setAttribute('aria-invalid','true');target.focus();return;
  }
  const token=++revision;setChecking(true);const operationId=beginSetup();error.textContent='';
  // This call must remain before the first await, within the submit gesture.
  try{const permission=requestProviderPermission(config.baseURL,operationId);const granted=await permission;if(token!==revision)return;if(!granted)throw Error('CUSTOM_PERMISSION_REQUIRED');const list=await sendProvider('saveProvider',{config,operationId,...(value.key?{key:value.key}:{})});if(token!==revision)return;acceptProviderList(list);providerDrafts.delete(draftId);key.input.value='';checking=false;notice=t("连接成功，已启用服务");dialog.close();render();refreshCommittedStatus();}
  catch(e){if(token===revision)error.textContent=errorText(e.message);}
  finally{if(token===revision&&dialog.isConnected)setChecking(false);}
 });
 dialog.showModal();name.input.focus();
}
// Reconcile the extension-owned settings tree, retaining controls and their
// listeners by semantic identity. Save ACKs update today's active node; they
// never remember or refocus the control that started an older save.
function patchChildren(parent,template){
 const key=n=>n.nodeType===1?n.id:'';
 const compatible=(a,b)=>a&&a.nodeType===b.nodeType&&a.nodeName===b.nodeName&&key(a)===key(b);
 let index=0;
 for(const next of [...template.childNodes]){
  const at=parent.childNodes[index];
  const old=key(next)?[...parent.childNodes].find(n=>key(n)===key(next)):at;
  if(!compatible(old,next)){parent.insertBefore(next,at||null);index++;continue;}
  if(old!==at)parent.insertBefore(old,at||null);
  if(old.nodeType===3){if(old.data!==next.data)old.data=next.data;}
  else{
   for(const attr of [...old.attributes])if(!next.hasAttribute(attr.name)&&!(old.tagName==='DETAILS'&&attr.name==='open'))old.removeAttribute(attr.name);
   for(const attr of next.attributes)if(old.getAttribute(attr.name)!==attr.value)old.setAttribute(attr.name,attr.value);
   if(old.tagName==='INPUT')old.checked=next.checked;
   patchChildren(old,next);
  }
  index++;
 }
 while(parent.childNodes.length>index)parent.lastChild.remove();
}
async function clearResultCache(){
 if(cacheClearing||!window.confirm(t("确定清除全部本地 AI 结果缓存？这不会删除调用记录、服务配置或 API Key。")))return;
 cacheClearing=true;notice='';render();
 try{const stats=await send('clearCache');cacheCount=typeof stats?.count==='number'?stats.count:0;notice=t("已清除 AI 结果缓存");}
 catch(e){notice=errorText(e.message);}
 finally{cacheClearing=false;render();}
}
function diagnosticsPanel(){
 const diagnostics=el(d,'details',{id:'pk-diagnostics',class:'pk-settings-diagnostics'},el(d,'summary',{id:'pk-diagnostics-toggle',text:t("验收信息（不保活）")}),el(d,'pre',{text:JSON.stringify({version:chrome.runtime.getManifest().version,state:connection.state,diagnostics:connection.diagnostics},null,2)}));diagnostics.append(el(d,'p',{text:t('连接诊断仅记录阶段与耗时，最多保留 200 条、24 小时，不包含密钥或正文。')}),
  identified(button(d,t('读取连接诊断'),readSetupHistory),'pk-setup-read'),
  identified(button(d,t('复制连接诊断'),async()=>{const history=await readSetupHistory();if(history)try{await navigator.clipboard.writeText(JSON.stringify(history,null,2));}catch{const node=d.getElementById('pk-setup-history');if(node)node.textContent=t('复制失败');}}),'pk-setup-copy'),
  identified(button(d,t('清除连接诊断'),clearSetupHistory),'pk-setup-clear'),
  el(d,'pre',{id:'pk-setup-history',text:setupHistory?JSON.stringify(setupHistory,null,2):''}));return diagnostics;
}
function renderPending(){setUILanguage(prefs.uiLanguage);const view=d.createDocumentFragment();view.append(el(d,'h1',{text:t('设置')}),el(d,'p',{text:notice||t('正在准备后台…')}),diagnosticsPanel());patchChildren(root,view);}
function render(){
 setUILanguage(prefs.uiLanguage);d.documentElement.lang=prefs.uiLanguage;d.title='ThreadLume — '+t('设置');
 const active=root.contains(d.activeElement)?d.activeElement:null,view=d.createDocumentFragment();
 view.append(el(d,'h1',{text:t("设置")}),el(d,'p',{class:'pk-ai-muted',text:t("让 ThreadLume 按你的习惯阅读")}));
 const navigation=el(d,'nav',{class:'pk-settings-navigation','aria-label':t('设置')});
 for(const [name,label] of [['settings','设置'],['data','数据']]){const tab=button(d,t(label),()=>{settingsPage=name;render();if(name==='data')void usageSettings.load();});tab.id='pk-settings-tab-'+name;tab.setAttribute('aria-current',name===settingsPage?'page':'false');navigation.append(tab);}
 view.append(navigation);d.body.classList.toggle('pk-settings-data',settingsPage==='data');
 if(settingsPage==='data'){view.append(usageSettings.render());patchChildren(root,view);return;}
 view.append(providerSection());
 view.append(el(d,'section',{id:'pk-languages',class:'pk-settings-card'},el(d,'h2',{text:t('语言')}),el(d,'div',{class:'pk-settings-row'},el(d,'strong',{text:t('界面语言')}),segmented('uiLanguage',[['en','English'],['zh-CN','中文（简体）']])),el(d,'div',{class:'pk-settings-row'},el(d,'strong',{text:t('输出语言')}),segmented('outputLanguage',[['en','English'],['zh-CN','中文（简体）']]))));
 const intelligence=el(d,'section',{id:'pk-intelligence',class:'pk-settings-card'},el(d,'h2',{text:t("智能阅读")}),toggle('summary',t("摘要"),t("优先生成当前视图，普通短帖不生成")),toggle('timeline',t("视频时间轴"),prefs.summary?t("在 摘要 下方展示章节"):t("开启 摘要 后可使用"),!prefs.summary),toggle('mindmap',t("思维导图"),t("选择脑图视图时生成，已有结果直接显示")));
 const defaultRow=el(d,'div',{class:'pk-settings-row pk-settings-divider'},el(d,'strong',{text:t("视频优先展示")}));
 if(prefs.summary&&prefs.mindmap)defaultRow.append(segmented('defaultView',[['summary',t("摘要")],['mindmap',t("思维导图")]]));else defaultRow.append(el(d,'small',{text:prefs.summary?t("摘要 · 唯一已开启视图"):prefs.mindmap?t("思维导图 · 唯一已开启视图"):t("全部关闭 · 不生成 AI 内容")}));
 const clearCacheButton=identified(button(d,t("清除 AI 结果缓存"),clearResultCache),'pk-cache-clear');clearCacheButton.disabled=cacheClearing;
 const cacheRow=el(d,'div',{id:'pk-cache-row',class:'pk-settings-row pk-settings-divider'},el(d,'span',{},el(d,'strong',{text:t("AI 结果缓存")}),el(d,'small',{text:t("已完成的摘要与脑图结果在本地缓存 7 天。清除缓存不会删除调用记录、AI 服务配置或 API Key。")+(typeof cacheCount==='number'?' · '+format("当前缓存 {count} 项",{count:cacheCount}):'')})),clearCacheButton);
 intelligence.append(defaultRow,cacheRow);view.append(intelligence);
 view.append(el(d,'section',{id:'pk-appearance',class:'pk-settings-card'},el(d,'div',{class:'pk-settings-row'},el(d,'span',{},el(d,'strong',{text:t("外观")}),el(d,'small',{text:t("跟随 X，或使用独立主题")})),segmented('theme',[['system',t("跟随 X")],['light',t("浅色")],['dark',t("深色")]]))));
 const reset=button(d,t("恢复默认"),()=>{undo={...prefs};save({...DEFAULTS});});
 reset.id='pk-reset';
 const bottom=el(d,'div',{id:'pk-bottom',class:'pk-settings-bottom'},el(d,'span',{'role':'status',text:notice||t("更改自动保存")}),reset);
 if(undo)bottom.append(identified(button(d,t("撤销"),()=>{const previous=undo;undo=null;save(previous);}),'pk-undo'));if(lastFailed)bottom.append(identified(button(d,t("重试保存"),()=>save(lastFailed)),'pk-retry-save'));view.append(bottom);
 if(notice)view.append(el(d,'p',{id:'pk-notice',class:'pk-settings-notice',text:notice}));
 view.append(el(d,'p',{id:'pk-privacy',class:'pk-settings-privacy',text:t("当前字幕或完整长文仅发送至你启用的 AI 服务。API Key 保存在此浏览器。失败不会自动切换服务或重试。")}));
 view.append(diagnosticsPanel());
 patchChildren(root,view);
 if(active&&(!active.isConnected||active.disabled||d.activeElement!==active)){
  const fallback=active.id==='pk-pref-timeline'?'pk-pref-summary':active.id.startsWith('pk-defaultView-')?(prefs.summary?'pk-pref-summary':'pk-pref-mindmap'):'pk-reset';
  const same=d.getElementById(active.id),target=same&&!same.disabled?same:d.getElementById(fallback);
  target?.focus({preventScroll:true});
 }
}
async function refresh(){if(busy||providerBusy||providerDialog||pendingSaves)return;const revision=++refreshRevision;try{const [saved,state,list,cache]=await Promise.all([send('preferences'),send('status'),send('providers').catch(()=>null),send('getCacheStats').catch(()=>null)]);if(revision!==refreshRevision||busy||providerBusy||providerDialog)return;settingsLoaded=true;connection=state;if(list?.services)providers=list;if(typeof cache?.count==='number')cacheCount=cache.count;if(!pendingSaves){prefs=saved;confirmedPrefs={...saved};}applyTheme();render();}catch(e){if(revision!==refreshRevision||busy)return;notice=errorText(e.message);if(settingsLoaded)render();else renderPending();}}
window.addEventListener('focus',refresh);matchMedia('(prefers-color-scheme: dark)').addEventListener('change',applyTheme);
renderPending();refresh();
