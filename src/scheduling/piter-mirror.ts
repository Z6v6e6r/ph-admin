import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { LundaClub, classifyLundaFeedError } from './lunda';
import { MongoSchedulingStore } from './scheduling.store';
import { mirrorDays, openPiterMirror, preparePiterMirror, runZavidovoMirrorFeed } from './zavidovo-mirror';

// Dedicated process only. Provisioning is an explicit operation, never part
// of the run path. No default authorizer, CLI switch, or Nest registration.
const file='/var/lib/phab-piter-mirror/piter-mirror.sqlite';
const mode='PITER_MIRROR';
type Authorize=Parameters<typeof openPiterMirror>[1]['authorize'];

async function configuration(store:MongoSchedulingStore) {
  const env=process.env;
  const apiKey=env.SCHEDULING_LUNDA_KEY_PITER?.trim();
  if (!apiKey || env.SCHEDULING_LUNDA_KEY_LYUBERTSY || env.SCHEDULING_LUNDA_LYUBERTSY_CONTACT_PROOF ||
      env.SCHEDULING_LUNDA_KEY_ZAVIDOVO || env.SCHEDULING_LUNDA_JSON || env.ZAVIDOVO_REVIEW_DELTA)
    throw Error('PITER_MIRROR_CONFIG');
  const courts=await LundaClub.piterCourts(apiKey,store.governLunda.bind(store),fetch);
  return {mode,file,apiKey,courts} as const;
}

export async function provisionPiterMirror() {
  const store=new MongoSchedulingStore();
  try { preparePiterMirror(await configuration(store)); }
  finally { await store.close(); }
}

export async function startPiterMirror(authorize:Authorize,isolateErrors=false,mirrorClosures=false,runningBreaks=false) {
  if (typeof authorize!=='function') throw Error('PITER_MIRROR_DISABLED');
  const store=new MongoSchedulingStore();
  const admin=VivaAdminService.piterBreakWorker(mode);
  let worker:ReturnType<typeof openPiterMirror>|undefined;
  const close=async()=>{
    try { worker?.close(); }
    finally { await Promise.all([store.close(),admin.close()]); }
  };
  try {
    const settings=await configuration(store);
    await admin.init();
    let stopping=false;
    worker=openPiterMirror(settings,{admin,store,transport:fetch,isolateErrors,mirrorClosures,runningBreaks,authorize:op=>!stopping && authorize(op)});
    let closing:Promise<void>|undefined;
    const shutdown=()=>{
      stopping=true;
      return closing ??= stop().finally(close);
    };
    const stop=runZavidovoMirrorFeed(worker,mirrorDays(Date.now()),
      (date,state,transient)=>console.info('PITER_MIRROR '+JSON.stringify({date,state,transient})),{
        rolling14:true, cursor:worker.inbox?.cursor(), stopOnActiveGap:true,
        onHalt:()=>{
          // A stopped poller must not leave an apparently healthy process with open Mongo connections.
          stopping=true;
          setImmediate(()=>{ void shutdown().catch(()=>console.warn('PITER_CLOSE_FAILED')); });
        },
        onFeedError:(error,stopped)=>console.warn('PITER_FEED '+JSON.stringify({
          stopped,reason:classifyLundaFeedError(error).reason
        }))
      });
    return shutdown;
  } catch (error) {
    await close();
    throw error;
  }
}
