import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
const origins = new Set(["https://slgg.kr","https://www.slgg.kr"]);
const day = (t) => new Date(t + 32400000).toISOString().slice(0,10);
const json = (data,status=200) => Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
export class Analytics extends DurableObject {
 constructor(ctx,env) {
  super(ctx,env); this.sql=ctx.storage.sql;
  this.sql.exec("CREATE TABLE IF NOT EXISTS active (id TEXT PRIMARY KEY, seen INTEGER NOT NULL)");
  this.sql.exec("CREATE INDEX IF NOT EXISTS active_seen ON active(seen)");
  this.sql.exec("CREATE TABLE IF NOT EXISTS visits (day TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(day,id))");
  this.sql.exec("CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, visitors INTEGER NOT NULL DEFAULT 0)");
this.sql.exec("CREATE TABLE IF NOT EXISTS hourly (hour TEXT PRIMARY KEY, visitors INTEGER NOT NULL DEFAULT 0, peak INTEGER NOT NULL DEFAULT 0)");
this.sql.exec("CREATE TABLE IF NOT EXISTS hourly_seen (hour TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(hour,id))");
this.sql.exec("CREATE TABLE IF NOT EXISTS analytics_meta (k TEXT PRIMARY KEY,v TEXT NOT NULL)");
this.sql.exec("INSERT OR IGNORE INTO analytics_meta VALUES ('hourly_start',?)",new Date().toISOString());
 }
 async fetch(req) {
  const now=Date.now(), today=day(now);
  if(new URL(req.url).pathname==="/history"){const history=this.sql.exec("SELECT day,visitors FROM daily ORDER BY day DESC LIMIT 30").toArray();const total=this.sql.exec("SELECT COALESCE(SUM(visitors),0) AS n FROM daily").one().n;const online=this.sql.exec("SELECT COUNT(*) AS n FROM active WHERE seen>=?",now-180000).one().n;const hourly=this.sql.exec("SELECT hour,visitors,peak FROM hourly ORDER BY hour DESC LIMIT 2160").toArray();const hourlyStart=this.sql.exec("SELECT v FROM analytics_meta WHERE k='hourly_start'").one().v;return json({ok:true,hourly,hourlyStart,online,todayVisitors:history.find(x=>x.day===today)?.visitors??0,date:today,total,history,asOf:new Date(now).toISOString()});}
  if(req.method==="POST"){
   const {id,rateKey}=await req.json();
   this.sql.exec("CREATE TABLE IF NOT EXISTS rate (k TEXT PRIMARY KEY, bucket INTEGER NOT NULL, n INTEGER NOT NULL)");
   const bucket=Math.floor(now/60000);
   this.sql.exec("INSERT INTO rate VALUES (?,?,1) ON CONFLICT(k) DO UPDATE SET n=CASE WHEN bucket=excluded.bucket THEN n+1 ELSE 1 END,bucket=excluded.bucket",rateKey,bucket);
   if(this.sql.exec("SELECT n FROM rate WHERE k=?",rateKey).one().n>60)return json({error:"rate_limited"},429);
   this.sql.exec("DELETE FROM rate WHERE bucket<?",bucket-2);
   this.ctx.storage.transactionSync(()=>{
    const old=this.sql.exec("SELECT seen FROM active WHERE id=?",id).toArray()[0];
    if(!old || now-old.seen>=45000 || day(old.seen)!==today){
     this.sql.exec("INSERT INTO active VALUES (?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen",id,now);
     this.sql.exec("INSERT OR IGNORE INTO visits VALUES (?,?)",today,id);
     if(this.sql.exec("SELECT changes() AS n").one().n===1){
      this.sql.exec("INSERT INTO daily VALUES (?,1) ON CONFLICT(day) DO UPDATE SET visitors=visitors+1",today);
     }
    }
    this.sql.exec("DELETE FROM active WHERE seen<?",now-180000);
    this.sql.exec("DELETE FROM visits WHERE day<?",today);
const hour=new Date(now+32400000).toISOString().slice(0,13);
this.sql.exec("INSERT OR IGNORE INTO hourly_seen VALUES (?,?)",hour,id);
if(this.sql.exec("SELECT changes() AS n").one().n===1)this.sql.exec("INSERT INTO hourly(hour,visitors) VALUES (?,1) ON CONFLICT(hour) DO UPDATE SET visitors=visitors+1",hour);
const concurrent=this.sql.exec("SELECT COUNT(*) AS n FROM active WHERE seen>=?",now-180000).one().n;
this.sql.exec("UPDATE hourly SET peak=MAX(peak,?) WHERE hour=?",concurrent,hour);
this.sql.exec("DELETE FROM hourly_seen WHERE hour<?",hour);
this.sql.exec("DELETE FROM hourly WHERE hour<?",new Date(now+32400000-90*86400000).toISOString().slice(0,13));
   });
  }
  const online=this.sql.exec("SELECT COUNT(*) AS n FROM active WHERE seen>=?",now-180000).one().n;
  const visitors=this.sql.exec("SELECT visitors FROM daily WHERE day=?",today).toArray()[0]?.visitors??0;
  return json({online,todayVisitors:visitors,date:today,asOf:new Date(now).toISOString(),activeWindowSeconds:180});
 }
}
export default {
 async fetch(req,env){
  const rawPath=new URL(req.url).pathname, test=rawPath.startsWith("/v1/test/"), path=test?rawPath.replace("/v1/test/","/v1/"):rawPath, origin=req.headers.get("Origin");
  const allowed=test?new Set([...origins,"https://slayer-cal.github.io"]):origins;
  if(path==="/health" && req.method==="GET") return json({ok:true,service:"slgg-analytics"});
  if(path!=="/v1/presence" && path!=="/v1/stats") return json({error:"not_found"},404);
  if(origin && !allowed.has(origin)) return json({error:"origin_denied"},403);
  const cors={"Access-Control-Allow-Origin":origin||"https://slgg.kr","Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type","Vary":"Origin"};
  const wrap=r=>{const h=new Headers(r.headers);for(const [k,v] of Object.entries(cors))h.set(k,v);return new Response(r.body,{status:r.status,headers:h});};
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
  try {
   if(path==="/v1/presence" && req.method==="POST"){
    if(!allowed.has(origin))return wrap(json({error:"origin_required"},403));
    const reader=req.body?.getReader(); if(!reader)return wrap(json({error:"invalid_body"},400));
    let size=0, parts=[]; while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>256){await reader.cancel();return wrap(json({error:"body_too_large"},413));}parts.push(value);}
    const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}
    let payload;try{payload=JSON.parse(new TextDecoder().decode(bytes));}catch{return wrap(json({error:"invalid_json"},400));}
    if(typeof payload?.id!=="string"||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(payload.id))return wrap(json({error:"invalid_id"},400));
    const id=payload.id.toLowerCase();
    if(req.headers.get("Sec-Fetch-Site")==="none")return wrap(json({error:"invalid_context"},403));
    const ip=req.headers.get("CF-Connecting-IP")||"unknown";
    const rateKey=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(day(Date.now())+"|"+ip))),b=>b.toString(16).padStart(2,"0")).join("");
    return wrap(await env.ANALYTICS.getByName(test?"test":"production").fetch("https://internal/presence",{method:"POST",body:JSON.stringify({id,rateKey})}));
   }
   if(path==="/v1/stats" && req.method==="GET")return wrap(await env.ANALYTICS.getByName(test?"test":"production").fetch("https://internal/stats"));
   return wrap(json({error:"method_not_allowed"},405));
  }catch{return wrap(json({error:"unavailable"},503));}
 }
};

export class AdminAnalytics extends WorkerEntrypoint { async history(){const r=await this.env.ANALYTICS.getByName("production").fetch("https://internal/history");return await r.json();} }
