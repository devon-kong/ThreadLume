import {readArticleText} from './article-text.js';
import {isPhotoOverlayPath, isOverlayNode, primaryColumnRoot} from '../constants.js';
// Standard native DOM / TextTrack only. No network or alternate player.
const abortError = () => new DOMException('Cancelled', 'AbortError');
const textOf = n => (n?.innerText ?? n?.textContent ?? '').trim();
// Native cue parsing understands WebVTT entities, formatting and X word-time
// annotations. Read a detached fragment only; never mutate or render the cue.
function cueText(cue,video){
  try{const text=cue.getCueAsHTML?.()?.textContent;if(typeof text==='string')return text;}catch{/* Try the standard native parser below. */}
  const raw=String(cue.text||''),Cue=video?.ownerDocument?.defaultView?.VTTCue||globalThis.VTTCue;
  try{if(typeof Cue==='function'){const text=new Cue(cue.startTime,cue.endTime,raw).getCueAsHTML().textContent;if(typeof text==='string')return text;}}catch{/* Preserve source if a browser has no usable native parser. */}
  return raw;
}
export function transcriptOf(cues) {
  return cues.map(c => `${clock(c.start)} ${c.text.trim().replace(/\s+/g,' ')}`).join('\n');
}
export function clock(seconds) {
  const s=Math.max(0,Math.floor(seconds));
  return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,'0')).join(':');
}
export function seekNative(video, milliseconds) {
  if(!video?.isConnected || !Number.isFinite(milliseconds) || milliseconds<0 || !Number.isFinite(video.duration) || milliseconds>video.duration*1000)return false;
  video.currentTime=milliseconds/1000; // Never calls play/pause.
  return true;
}
export function collectCaptions(video,{signal,timeoutMs=8000,settleMs=500,isCurrent=()=>true}={}) {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(abortError());
    let selected=null,changed=false,userChanged=false,done=false,stableTimer=null,signature='';
    const list=video.textTracks, cleanups=[];
    const listen=(node,event,fn)=>{node?.addEventListener?.(event,fn);cleanups.push(()=>node?.removeEventListener?.(event,fn));};
    const finish=(value,error)=>{
      if(done)return;done=true;clearTimeout(timer);clearTimeout(stableTimer);cleanups.forEach(f=>f());
      if(changed&&!userChanged&&selected?.mode==='hidden')selected.mode='disabled';
      if(error)reject(error);else resolve(value);
    };
    const parsedCache=new WeakMap();
    const parsedText=c=>{
      if(c&&typeof c==='object'&&typeof c.text==='string'){
        const cached=parsedCache.get(c);
        if(cached&&cached.raw===c.text)return cached.text;
        const text=cueText(c,video);
        parsedCache.set(c,{raw:c.text,text});
        return text;
      }
      return cueText(c,video);
    };
    const sameCues=(a,b)=>!!a&&!!b&&a.length===b.length&&a.every((c,i)=>c.start===b[i].start&&c.end===b[i].end&&c.text===b[i].text);
    let lastCues=null;
    const snapshot=()=>{
      const raw=selected?.cues,result=[];
      if(!raw||!raw.length)return result;
      for(let i=0;i<raw.length;i++){
        const c=raw[i],start=c.startTime,end=c.endTime;
        if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<start)continue;
        const text=parsedText(c);
        if(text.trim())result.push({start,end,text});
      }
      return result;
    };
    const check=()=>{
      if(done)return;
      if(!isCurrent()||!video.isConnected)return finish(null,abortError());
      if(!selected){
        const tracks=Array.from(list||[]).filter(t=>['subtitles','captions'].includes(t.kind));
        // A disabled named source may load only after our temporary hidden lease.
        const named=tracks.filter(t=>t.language);
        const chosen=named.find(t=>t.mode==='showing');
        const language=chosen?.language||named.find(t=>/^zh/i.test(t.language))?.language||named.map(t=>t.language).sort()[0];
        const candidates=language?named.filter(t=>t.language===language):tracks;
        const loaded=t=>Array.from(video.querySelectorAll?.('track')||[]).some(e=>e.track===t&&e.readyState===2);
        const coverage=t=>{const cues=Array.from(t.cues||[]);return cues.length?Math.max(...cues.map(c=>c.endTime))-Math.min(...cues.map(c=>c.startTime)):0;};
        candidates.sort((a,b)=>Number(loaded(b))-Number(loaded(a))||coverage(b)-coverage(a)||(b.cues?.length||0)-(a.cues?.length||0)||Number(b.mode==='showing')-Number(a.mode==='showing'));
        selected=candidates[0];
        if(!selected)return;
        if(selected.mode==='disabled'){changed=true;selected.mode='hidden';}
        listen(selected,'cuechange',check);
      }
      const cues=snapshot();if(!cues.length||!Number.isFinite(video.duration)||video.duration<=0)return;
      if(sameCues(cues,lastCues))return;
      lastCues=cues;clearTimeout(stableTimer);
      const element=Array.from(video.querySelectorAll?.('track')||[]).find(e=>e.track===selected);
      // readyState 2 is the native all-file load signal. Tracks created by X
      // without a track element expose a snapshot only; never label that as a
      // universal proof of transcript completeness. Live acceptance compares
      // the sample's full expected cues independently.
      stableTimer=setTimeout(()=>{
        if(!isCurrent()||!video.isConnected)return finish(null,abortError());
        const latest=snapshot();if(!sameCues(latest,lastCues)){lastCues=null;check();return;}
        finish({cues:latest,language:selected.language||'',duration:video.duration,completion:element?.readyState===2?'native-loaded':'available-cues-snapshot'});
      },element?.readyState===2?0:settleMs);
    };
    // List notifications may be queued by a cancelled reader or another track.
    // Only an observed departure from our hidden mode relinquishes ownership;
    // keep that decision if the user later switches back to hidden.
    const onChange=()=>{if(selected&&changed&&selected.mode!=='hidden')userChanged=true;check();};
    const timer=setTimeout(()=>finish(null),timeoutMs);
    // X may append non-active cues without cuechange or a <track> load event.
    // Sample only during this bounded foreground read; finish always clears it.
    const sampleTimer=setInterval(check,100);cleanups.push(()=>clearInterval(sampleTimer));
    listen(list,'addtrack',check);listen(list,'change',onChange);listen(list,'removetrack',()=>finish(null));
    // X renders its own captions with mode=hidden too. A native CC click is
    // therefore user intent even if the standard mode never changes value.
    const captionButton=video.closest?.('[data-testid="videoPlayer"]')?.querySelector('[data-testid="captions"]');
    listen(captionButton,'click',()=>{if(changed)userChanged=true;});
    for(const event of ['loadedmetadata','loadeddata','durationchange'])listen(video,event,check);
    for(const element of video.querySelectorAll?.('track')||[])listen(element,'load',check);
    listen(signal,'abort',()=>finish(null,abortError()));
    check();
  });
}
export function focalArticle(document,focusId) {
  const path=document.location.pathname;
  if(!new RegExp(`/status/${focusId}(?:/|$)`).test(path)&&!isPhotoOverlayPath(path))return null;
  const isMatch=cell=>!isOverlayNode(cell)&&Array.from(cell.querySelectorAll('a[href] time')).some(time=>{
    const a=time.closest('a');return !a.closest('div[role="link"]')&&new RegExp(`/status/${focusId}(?:$|[?#/])`).test(a.getAttribute('href')||'');
  });
  const primary=primaryColumnRoot(document);
  let matches=Array.from(primary.querySelectorAll('[data-testid="cellInnerDiv"]')).filter(isMatch);
  if(!matches.length&&primary!==document)matches=Array.from(document.querySelectorAll('[data-testid="cellInnerDiv"]')).filter(isMatch);
  if(matches.length!==1)return null;
  return matches[0].querySelector('article[data-testid="tweet"], article');
}
export function inspectFocal(document,focusId) {
  const article=focalArticle(document,focusId);if(!article)return null;
  const owned=selector=>Array.from(article.querySelectorAll(selector)).filter(n=>!n.closest('div[role="link"], [data-testid="card.wrapper"]'));
  const url=`${document.location.origin}${document.location.pathname.replace(/\/(photo|video)\/\d+.*$/,'')}`;
  const bodies=owned('[data-testid="twitterArticleRichTextView"]');
  const titles=owned('[data-testid="twitter-article-title"]');
  const body=bodies.length===1?readArticleText(bodies[0]):'';
  if(bodies.length===1&&titles.length===1&&body&&textOf(titles[0])){
    const title=textOf(titles[0]);
    return {kind:'article',text:`${title}\n\n${body}`,body,title,url,focusId,article};
  }
  // Article embeds can contain videos and tweetText. The outer article owns
  // the input; incomplete hydration must not turn an embed into the source.
  if(bodies.length||titles.length)return null;
  const video=owned('video')[0];
  const postText=textOf(owned('[data-testid="tweetText"]')[0]);
  if(video)return {kind:'video',video,article,url,title:postText.slice(0,200)||'X 视频',focusId};
  if(Array.from(postText).length>=1000&&!owned('[data-testid="tweet-text-show-more-link"], a[href*="show-more"]').length&&!postText.endsWith('…'))
    return {kind:'article',text:postText,title:postText.split('\n')[0].slice(0,160),url,focusId,article};
  return null;
}
export async function readFocalContent(focusId,{document=globalThis.document,signal,timeoutMs=8000,settleMs=500,isCurrent=()=>true}={}) {
  const initial=inspectFocal(document,focusId);
  if(initial?.kind==='video'){
    const captions=await collectCaptions(initial.video,{signal,timeoutMs,settleMs,isCurrent:()=>isCurrent()&&focalArticle(document,focusId)===initial.article});
    return captions?{...initial,...captions,text:transcriptOf(captions.cues)}:null;
  }
  if(initial?.kind==='article'){
    await new Promise((resolve,reject)=>{const t=setTimeout(()=>{signal?.removeEventListener('abort',cancel);resolve();},settleMs);function cancel(){clearTimeout(t);reject(abortError());}if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});});
    if(!isCurrent()||signal?.aborted)throw abortError();
    const after=inspectFocal(document,focusId);
    return after?.kind==='article'&&after.article===initial.article&&after.text===initial.text?after:null;
  }
  // The controller observes native hydration for a bounded window. A short
  // post is not eligible and must not create a placeholder or request.
  return null;
}
