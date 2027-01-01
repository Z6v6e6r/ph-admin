import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { LundaClub, classifyLundaFeedError } from './lunda';
import { MongoSchedulingStore } from './scheduling.store';
import { mirrorDays, openLyubertsyMirror, prepareLyubertsyMirror, runZavidovoMirrorFeed } from './zavidovo-mirror';

// Dedicated process only. Provisioning is an explicit operation, never part
// of the run path. No default authorizer, CLI switch, or Nest registration.
const file='/var/lib/phab-lyubertsy-mirror/lyubertsy-mirror.sqlite';
const mode='LYUBERTSY_MIRROR';
type Authorize=Parameters<typeof openLyubertsyMirror>[1]['authorize'];

async function configuration(store:MongoSchedulingStore) {
  const env=process.env;
  const apiKey=env.SCHEDULING_LUNDA_KEY_LYUBERTSY?.trim();
  if (!apiKey || env.SCHEDULING_LUNDA_KEY_PITER || env.SCHEDULING_LUNDA_PITER_CONTACT_PROOF ||
      env.SCHEDULING_LUNDA_KEY_ZAVIDOVO || env.SCHEDULING_LUNDA_JSON || env.ZAVIDOVO_REVIEW_DELTA)
    throw Error('LYUBERTSY_MIRROR_CONFIG');
  const courts=await LundaClub.lyubertsyCourts(apiKey,store.governLunda.bind(store),fetch);
  return {mode,file,apiKey,courts} as const;
}

export async function provisionLyubertsyMirror() {
  const store=new MongoSchedulingStore();
  try { prepareLyubertsyMirror(await configuration(store)); }
  finally { await store.close(); }
}

export async function startLyubertsyMirror(authorize:Authorize,isolateErrors=false,mirrorClosures=false,runningBreaks=false) {
  if (typeof authorize!=='function') throw Error('LYUBERTSY_MIRROR_DISABLED');
  const store=new MongoSchedulingStore();
  const admin=VivaAdminService.lyubertsyBreakWorker(mode);
  let worker:ReturnType<typeof openLyubertsyMirror>|undefined;
  const close=async()=>{
    try { worker?.close(); }
    finally { await Promise.all([store.close(),admin.close()]); }
  };
  try {
    const settings=await configuration(store);
    await admin.init();
    let stopping=false;
    worker=openLyubertsyMirror(settings,{admin,store,transport:fetch,isolateErrors,mirrorClosures,runningBreaks,authorize:op=>!stopping && authorize(op)});
    let closing:Promise<void>|undefined;
    const shutdown=()=>{
      stopping=true;
      return closing ??= stop().finally(close);
    };
    const stop=runZavidovoMirrorFeed(worker,mirrorDays(Date.now()),
      (date,state,transient)=>console.info('LYUBERTSY_MIRROR '+JSON.stringify({date,state,transient})),{
        rolling14:true, cursor:worker.inbox?.cursor(),
        onHalt:()=>{
          // A stopped poller must not leave an apparently healthy process with open Mongo connections.
          stopping=true;
          setImmediate(()=>{ void shutdown().catch(()=>console.warn('LYUBERTSY_CLOSE_FAILED')); });
        },
        onFeedError:(error,stopped)=>console.warn('LYUBERTSY_FEED '+JSON.stringify({
          stopped,reason:classifyLundaFeedError(error).reason
        }))
      });
    return shutdown;
  } catch (error) {
    await close();
    throw error;
  }
}
