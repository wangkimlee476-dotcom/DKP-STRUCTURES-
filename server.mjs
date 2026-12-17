import dotenv from "dotenv";
import express from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import pg from "pg";
import bcrypt from "bcryptjs";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "node:path";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";

if (!globalThis.__DKP_ENV) dotenv.config();
const runtimeEnv=globalThis.__DKP_ENV||process.env;
const cloudflareWorker=runtimeEnv.CF_WORKER==="true";
const __dirname=cloudflareWorker?"/":path.dirname(fileURLToPath(import.meta.url));
const PgSession=connectPgSimple(session);
const {Pool,Client}=pg;
const databaseContext=new AsyncLocalStorage();
const app=express(),PORT=Number(runtimeEnv.PORT||3000),prod=runtimeEnv.NODE_ENV==="production";
if(!runtimeEnv.DATABASE_URL)throw new Error("DATABASE_URL is required.");
if(prod&&(!runtimeEnv.SESSION_SECRET||runtimeEnv.SESSION_SECRET.length<32))throw new Error("SESSION_SECRET must contain at least 32 characters.");
const parsed=new URL(runtimeEnv.DATABASE_URL);
const ssl=runtimeEnv.PGSSL==="true"||(runtimeEnv.PGSSL!=="false"&&!["localhost","127.0.0.1"].includes(parsed.hostname));
const pool=cloudflareWorker?{
 query(...args){const client=databaseContext.getStore();if(!client)return Promise.reject(new Error("Database query executed outside the current Worker request."));return client.query(...args)},
 async connect(){const client=databaseContext.getStore();if(!client)throw new Error("Database connection requested outside the current Worker request.");return{query:(...args)=>client.query(...args),release(){}}},
 on(){return this}
}:new Pool({connectionString:runtimeEnv.DATABASE_URL,ssl:ssl?{rejectUnauthorized:false}:false,max:10,connectionTimeoutMillis:10000});
if(!cloudflareWorker)pool.on("error",e=>console.error("PostgreSQL pool error:",e.message));
const termsVersion=runtimeEnv.TERMS_VERSION||"2026-11-10";
const clean=v=>String(v||"").trim(),emailOk=v=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v||"").trim());
const route=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const levels=[["Basic",100,499],["Bronze",500,1249],["Silver",1250,2999],["Gold",3000,6999],["Platinum",7000,14999],["Diamond",15000,29999],["Founding",30000,Number.MAX_SAFE_INTEGER]];
const levelFor=n=>levels.find(x=>n>=x[1]&&n<=x[2])?.[0]||"Basic";
const publicUser=u=>({id:u.id,supporterId:u.supporter_id,name:u.full_name,email:u.email,country:u.country,role:u.role,personalTarget:Number(u.personal_target||0),selectedPlan:u.selected_plan||"Basic",selectedAmount:Number(u.selected_amount||100),language:u.language||"en",theme:u.theme||"light",avatarData:u.avatar_data||null,createdAt:u.created_at});
const totalFor=async id=>Number((await pool.query("SELECT COALESCE(SUM(amount),0) total FROM contributions WHERE user_id=$1 AND status='verified'",[id])).rows[0].total);
function establish(req,res,status,payload,id){req.session.regenerate(err=>{if(err)return res.status(500).json({error:"Could not start session."});req.session.userId=id;req.session.save(e=>e?res.status(500).json({error:"Could not save login session."}):res.status(status).json(payload));});}
function authSession(req,res,next){if(!req.session.userId)return res.status(401).json({error:"Please sign in first."});next();}
function auth(req,res,next){if(!req.session.userId)return res.status(401).json({error:"Please sign in first."});if(req.session.mustChangePassword)return res.status(403).json({error:"Create a new password before continuing.",code:"password_change_required"});next();}
const admin=route(async(req,res,next)=>{if(!req.session.userId)return res.status(401).json({error:"Please sign in first."});if(req.session.mustChangePassword)return res.status(403).json({error:"Create a new password before continuing."});const r=await pool.query("SELECT role FROM users WHERE id=$1",[req.session.userId]);if(r.rows[0]?.role!=="admin")return res.status(403).json({error:"Administrator access required."});next();});
app.disable("x-powered-by");app.set("trust proxy",1);app.use(helmet({contentSecurityPolicy:false}));
/*
 * Avoid Express/body-parser's iconv-lite -> raw-body -> node:stream import
 * path in the Cloudflare Workers bundle. Parse the two supported form types
 * directly from the adapter's IncomingMessage stream instead.
 */
app.use((req,res,next)=>{
  req.body={};
  if(!["POST","PUT","PATCH","DELETE"].includes(req.method))return next();
  const contentType=String(req.headers["content-type"]||"").split(";")[0].trim().toLowerCase();
  if(contentType!=="application/json"&&contentType!=="application/x-www-form-urlencoded")return next();
  const chunks=[];
  let size=0,finished=false;
  req.on("data",chunk=>{
    if(finished)return;
    const bytes=chunk instanceof Uint8Array?chunk:new TextEncoder().encode(String(chunk));
    size+=bytes.byteLength;
    const bodyLimit=req.path==="/api/contributions/submit"?3*1024*1024:350*1024;
    if(size>bodyLimit){
      finished=true;
      res.status(413).json({error:"Request body is too large."});
      return;
    }
    chunks.push(bytes);
  });
  req.on("end",()=>{
    if(finished)return;
    try{
      const bytes=new Uint8Array(size);
      let offset=0;
      for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
      const bodyText=new TextDecoder().decode(bytes);
      req.rawBody=bytes.slice();
      if(contentType==="application/json"){
        req.body=bodyText?JSON.parse(bodyText):{};
        if(!req.body||typeof req.body!=="object"||Array.isArray(req.body))throw new Error("JSON body must be an object.");
      }else{
        req.body=Object.fromEntries(new URLSearchParams(bodyText));
      }
      next();
    }catch{
      res.status(400).json({error:"Request body is not valid."});
    }
  });
  req.on("error",next);
});
app.use(session({store:new PgSession({pool,tableName:"user_sessions",createTableIfMissing:false,pruneSessionInterval:cloudflareWorker?false:900}),name:"dkp.sid",secret:runtimeEnv.SESSION_SECRET||"development-only-change-this-secret",resave:false,saveUninitialized:false,cookie:{httpOnly:true,sameSite:"lax",secure:prod,maxAge:28800000}}));
app.use("/api",(req,res,next)=>{if(!["POST","PUT","PATCH","DELETE"].includes(req.method))return next();if(String(req.get("sec-fetch-site")||"").toLowerCase()==="cross-site")return res.status(403).json({error:"Cross-site requests are not allowed."});const o=req.get("origin");if(o){try{if(new URL(o).host!==req.get("host"))return res.status(403).json({error:"Request origin is not allowed."});}catch{return res.status(403).json({error:"Invalid request origin."});}}next();});
app.use("/api/",rateLimit({windowMs:900000,limit:100,standardHeaders:"draft-7",legacyHeaders:false}));if(!cloudflareWorker)app.use(express.static(path.join(__dirname,"public")));
app.get("/api/config",(req,res)=>res.json({smartsuppKey:runtimeEnv.SMARTSUPP_KEY||"",supportEmail:runtimeEnv.SUPPORT_EMAIL||"dkpstructures@gmail.com",termsVersion}));
function safeVisitorPagePath(value){try{return(new URL(String(value||""),"https://dkp.invalid").pathname||"/").slice(0,500)}catch{return null}}
function verifySmartsuppWebhook(req){
 const secret=runtimeEnv.SMARTSUPP_WEBHOOK_SECRET,id=req.get("webhook-id")||"",timestamp=req.get("webhook-timestamp")||"",signatures=req.get("webhook-signature")||"";
 if(!secret||!id||!timestamp||!signatures||!req.rawBody)return false;
 const seconds=Number(timestamp);if(!Number.isFinite(seconds)||Math.abs(Date.now()/1000-seconds)>300)return false;
 // Smartsupp uses Standard Webhooks: decode the whsec_ endpoint secret.
 let signingKey;
 try {
  signingKey=secret.startsWith("whsec_")?Buffer.from(secret.slice(6),"base64"):Buffer.from(secret,"utf8");
  if(!signingKey.length)return false;
 }catch{return false;}
 const expected=crypto.createHmac("sha256",signingKey).update(id+"."+timestamp+".").update(req.rawBody).digest();
 return signatures.split(/\s+/).some(item=>{const parts=item.split(",");if(parts[0]!=="v1"||!parts[1])return false;const actual=Buffer.from(parts[1],"base64");return actual.length===expected.length&&crypto.timingSafeEqual(actual,expected)});
}
app.post("/api/webhooks/smartsupp",route(async(req,res)=>{
 if(!verifySmartsuppWebhook(req))return res.status(401).json({error:"Invalid webhook signature."});
 const event=req.body||{};
 if(event.type!=="event_callback"||!["visitor.connected","visitor.disconnected"].includes(event.event))return res.status(202).json({ok:true,ignored:true});
 const data=event.data||{};const visitor=data.visitor||{};const visitorId=String(visitor.id||data.visitor_id||"").trim();const webhookId=String(req.get("webhook-id")||"").slice(0,200);
 if(!visitorId||visitorId.length>80||!webhookId)return res.status(400).json({error:"Visitor or webhook identifier is missing."});
 const pagePath=safeVisitorPagePath(data.page_url||visitor.page_url||visitor.current_page||"");
 const eventAt=event.timestamp&&!Number.isNaN(Date.parse(event.timestamp))?new Date(event.timestamp).toISOString():null;
 await pool.query("INSERT INTO visitor_events(webhook_id,visitor_id,event_type,page_path,event_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(webhook_id) DO NOTHING",[webhookId,visitorId,event.event,pagePath,eventAt]);
 return res.status(200).json({ok:true});
}));
app.post("/api/site-visitors/event",rateLimit({windowMs:60000,limit:120}),route(async(req,res)=>{
 const visitorId=String(req.body.visitorId||"").trim(),eventType=String(req.body.eventType||"");
 const pagePath=safeVisitorPagePath(req.body.pagePath||"/");
 if(!/^[A-Za-z0-9._:-]{16,80}$/.test(visitorId)||!["page_view","heartbeat"].includes(eventType)||!pagePath)return res.status(400).json({error:"Invalid visitor event."});
 const countryValue=clean(req.get("x-dkp-geo-country")).toUpperCase();
 const country=/^[A-Z]{2}$/.test(countryValue)?countryValue:null;
 const city=clean(req.get("x-dkp-geo-city")).slice(0,100)||null;
 const region=clean(req.get("x-dkp-geo-region")).slice(0,100)||null;
 await pool.query("INSERT INTO site_visitors(visitor_id,country,city,region,current_path,first_seen_at,last_seen_at) VALUES($1,$2,$3,$4,$5,NOW(),NOW()) ON CONFLICT(visitor_id) DO UPDATE SET country=COALESCE(EXCLUDED.country,site_visitors.country),city=COALESCE(EXCLUDED.city,site_visitors.city),region=COALESCE(EXCLUDED.region,site_visitors.region),current_path=EXCLUDED.current_path,last_seen_at=NOW()",[visitorId,country,city,region,pagePath]);
 if(eventType==="page_view")await pool.query("INSERT INTO site_visitor_page_views(visitor_id,page_path,viewed_at) VALUES($1,$2,NOW())",[visitorId,pagePath]);
 res.status(202).json({ok:true});
}));
app.get("/api/health",route(async(req,res)=>{await pool.query("SELECT 1");res.json({ok:true,service:"DKP Structures API",database:"PostgreSQL"});}));
app.post("/api/register",rateLimit({windowMs:3600000,limit:8}),route(async(req,res)=>{
 const name=clean(req.body.name),email=clean(req.body.email).toLowerCase(),country=clean(req.body.country),password=String(req.body.password||""),referralCode=clean(req.body.referralCode).toUpperCase();
 if(name.length<2||name.length>100||!emailOk(email)||country.length<2||country.length>80||password.length<12)return res.status(400).json({error:"Enter your name, valid email, country and a password of at least 12 characters."});
 if(req.body.acceptTerms!==true||req.body.termsVersion!==termsVersion)return res.status(400).json({error:"Please accept the current Terms & Conditions."});
 if(referralCode&&(!/^DKP-[A-F0-9]{12}$/.test(referralCode)||referralCode.length>24))return res.status(400).json({error:"The referral link is invalid."});
 const hash=await bcrypt.hash(password,12),sid="DKP-"+crypto.randomBytes(4).toString("hex").toUpperCase(),newReferralCode="DKP-"+crypto.randomBytes(6).toString("hex").toUpperCase();
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  let referrerId=null;
  if(referralCode){const referrer=(await client.query("SELECT id FROM users WHERE referral_code=$1",[referralCode])).rows[0];if(!referrer){await client.query("ROLLBACK");return res.status(400).json({error:"This referral link is no longer valid."});}referrerId=referrer.id;}
  const ins=await client.query("INSERT INTO users(supporter_id,full_name,email,country,password_hash,role,terms_version,terms_accepted_at,referral_code) VALUES($1,$2,$3,$4,$5,'supporter',$6,NOW(),$7) RETURNING id",[sid,name,email,country,hash,termsVersion,newReferralCode]);
  if(referrerId)await client.query("INSERT INTO referrals(referrer_user_id,referred_user_id) VALUES($1,$2)",[referrerId,ins.rows[0].id]);
  const u=(await client.query("SELECT * FROM users WHERE id=$1",[ins.rows[0].id])).rows[0];
  await client.query("COMMIT");
  establish(req,res,201,{user:publicUser(u)},u.id);
 }catch(e){await client.query("ROLLBACK").catch(()=>{});if(e.code==="23505"&&e.constraint==="users_email_key")return res.status(409).json({error:"An account with this email already exists."});throw e;}
 finally{client.release();}
}));
app.post("/api/login",rateLimit({windowMs:900000,limit:10}),route(async(req,res)=>{const email=clean(req.body.email).toLowerCase(),p=String(req.body.password||"");const u=(await pool.query("SELECT * FROM users WHERE email=$1",[email])).rows[0];if(!u||!(await bcrypt.compare(p,u.password_hash)))return res.status(401).json({error:"Email or password is incorrect."});establish(req,res,200,{user:publicUser(u)},u.id);}));
app.post("/api/logout",(req,res)=>req.session.destroy(e=>{if(e)return res.status(500).json({error:"Could not sign out."});res.clearCookie("dkp.sid");res.json({ok:true});}));
app.get("/api/me",auth,route(async(req,res)=>{const u=(await pool.query("SELECT * FROM users WHERE id=$1",[req.session.userId])).rows[0];if(!u)return res.status(401).json({error:"Please sign in again."});res.json({user:publicUser(u)});}));

// Supporter account preferences and security.
const supportedLanguages = new Set(["en","id","es","fr","de","pt","ar","hi","ko","zh","ja","tr","th","vi","nl","it","ru"]);
app.patch("/api/profile/settings",auth,route(async(req,res)=>{
 const name=clean(req.body.name),country=clean(req.body.country),language=clean(req.body.language||"en"),theme=clean(req.body.theme||"light");
 const hasAvatar=Object.prototype.hasOwnProperty.call(req.body,"avatarData");
 const avatar=req.body.avatarData;
 if(name.length<2||name.length>100||country.length<2||country.length>80)return res.status(400).json({error:"Enter a valid name and country."});
 if(!supportedLanguages.has(language))return res.status(400).json({error:"Choose a supported language."});
 if(!["light","dark","system"].includes(theme))return res.status(400).json({error:"Choose a valid theme."});
 if(hasAvatar&&avatar!==null&&avatar!==""&&(!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(String(avatar))||String(avatar).length>300000))return res.status(400).json({error:"Choose a PNG, JPEG or WebP image smaller than 220 KB."});
 await pool.query("UPDATE users SET full_name=$1,country=$2,language=$3,theme=$4,avatar_data=CASE WHEN $5 THEN $6 ELSE avatar_data END WHERE id=$7",[name,country,language,theme,hasAvatar,avatar||null,req.session.userId]);
 const u=(await pool.query("SELECT * FROM users WHERE id=$1",[req.session.userId])).rows[0];
 res.json({user:publicUser(u)});
}));
app.patch("/api/profile/plan",auth,route(async(req,res)=>{
 const plan=clean(req.body.plan),amount=Number(req.body.amount);
 const selectedLevel=levels.find(([name])=>name===plan);
 if(!selectedLevel||!Number.isFinite(amount)||amount<selectedLevel[1]||amount>Math.min(selectedLevel[2],100000000))return res.status(400).json({error:"Choose an amount within the selected recognition level's current USD range."});
 await pool.query("UPDATE users SET selected_plan=$1,selected_amount=$2 WHERE id=$3",[plan,amount,req.session.userId]);
 res.json({ok:true,selectedPlan:plan,selectedAmount:amount,message:"Your preference has been saved. This does not make a payment or create an obligation."});
}));
app.patch("/api/profile/email",auth,route(async(req,res)=>{
 const email=clean(req.body.newEmail).toLowerCase(),password=String(req.body.currentPassword||"");
 if(!emailOk(email)||email.length>254||!password)return res.status(400).json({error:"Enter a valid new email and your current password."});
 const u=(await pool.query("SELECT password_hash FROM users WHERE id=$1",[req.session.userId])).rows[0];
 if(!u||!(await bcrypt.compare(password,u.password_hash)))return res.status(401).json({error:"Your current password is incorrect."});
 try{await pool.query("UPDATE users SET email=$1 WHERE id=$2",[email,req.session.userId]);}
 catch(e){if(e.code==="23505")return res.status(409).json({error:"That email address is already used by another account."});throw e;}
 res.json({ok:true,email,message:"Your email address has been updated."});
}));
app.patch("/api/profile/password",auth,route(async(req,res)=>{
 const current=String(req.body.currentPassword||""),next=String(req.body.newPassword||"");
 if(next.length<12||next.length>128)return res.status(400).json({error:"Your new password must be 12–128 characters long."});
 const u=(await pool.query("SELECT password_hash FROM users WHERE id=$1",[req.session.userId])).rows[0];
 if(!u||!(await bcrypt.compare(current,u.password_hash)))return res.status(401).json({error:"Your current password is incorrect."});
 await pool.query("UPDATE users SET password_hash=$1 WHERE id=$2",[await bcrypt.hash(next,12),req.session.userId]);
 res.json({ok:true,message:"Your password has been changed."});
}));
app.post("/api/password/forgot",rateLimit({windowMs:3600000,limit:5}),route(async(req,res)=>{
 const email=clean(req.body.email).toLowerCase();
 if(!emailOk(email))return res.status(400).json({error:"Enter the email address registered to your supporter account."});
 const u=(await pool.query("SELECT id FROM users WHERE email=$1 AND role='supporter'",[email])).rows[0];
 if(!u){req.session.recoveryRequestId=0;req.session.cookie.maxAge=2*60*60*1000;await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));return res.json({ok:true,message:"If this email belongs to a supporter account, an account-reset request has been recorded. Keep this same browser open and check for approval."});}
 const browserHash=crypto.createHash("sha256").update(String(req.sessionID)).digest("hex");
 const client=await pool.connect();let requestId;
 try{
  await client.query("BEGIN");
  const existing=await client.query("SELECT id FROM passwordless_recovery_requests WHERE user_id=$1 AND session_hash=$2 AND status IN ('pending','approved') AND expires_at>NOW() AND consumed_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE",[u.id,browserHash]);
  if(existing.rowCount)requestId=existing.rows[0].id;
  else requestId=(await client.query("INSERT INTO passwordless_recovery_requests(user_id,session_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '2 hours') RETURNING id",[u.id,browserHash])).rows[0].id;
  await client.query("COMMIT");
 }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
 req.session.recoveryRequestId=Number(requestId);
 req.session.cookie.maxAge=2*60*60*1000;
 await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
 res.set("Cache-Control","no-store");
 res.json({ok:true,message:"If the email belongs to a supporter account, an account-reset request has been submitted. Keep this same browser open and check for approval."});
}));
app.get("/api/password/recovery-status",rateLimit({windowMs:60000,limit:60}),route(async(req,res)=>{
 const requestId=Number(req.session.recoveryRequestId);
 if(requestId===0)return res.json({status:"pending",message:"If your account exists, your request is awaiting administrator review."});
 if(!Number.isSafeInteger(requestId)||requestId<1)return res.status(404).json({error:"No active account-reset request was found in this browser."});
 const client=await pool.connect();let request;
 try{
  await client.query("BEGIN");
  request=(await client.query("SELECT id,user_id,status FROM passwordless_recovery_requests WHERE id=$1 AND session_hash=$2 AND expires_at>NOW() AND consumed_at IS NULL FOR UPDATE",[requestId,crypto.createHash("sha256").update(String(req.sessionID)).digest("hex")])).rows[0];
  if(!request){await client.query("COMMIT");return res.status(404).json({error:"This account-reset request has expired. Please submit a new request."});}
  if(request.status==="approved")await client.query("UPDATE passwordless_recovery_requests SET consumed_at=NOW() WHERE id=$1 AND consumed_at IS NULL",[requestId]);
  await client.query("COMMIT");
 }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
 if(request.status==="pending")return res.json({status:"pending",message:"Your request is waiting for administrator review."});
 if(request.status==="rejected")return res.json({status:"rejected",message:"Your request was not approved. Please contact DKP STRUCTURES support."});
 await new Promise((resolve,reject)=>req.session.regenerate(error=>error?reject(error):resolve()));
 req.session.userId=Number(request.user_id);
 req.session.mustChangePassword=true;
 req.session.cookie.maxAge=10*60*1000;
 await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
 res.set("Cache-Control","no-store");
 res.json({status:"approved",authenticated:true,message:"Your account access has been restored. Create a new password to continue."});
}));
app.get("/api/password/recovery-session",authSession,route(async(req,res)=>{
 res.set("Cache-Control","no-store");
 res.json({requiresPasswordChange:req.session.mustChangePassword===true});
}));
app.post("/api/password/recovery-complete",authSession,rateLimit({windowMs:900000,limit:8}),route(async(req,res)=>{
 if(req.session.mustChangePassword!==true)return res.status(403).json({error:"This account is not awaiting a recovery password change."});
 const password=String(req.body.newPassword||""),confirmation=String(req.body.confirmPassword||"");
 if(password.length<12||password.length>128||password!==confirmation)return res.status(400).json({error:"Enter matching passwords between 12 and 128 characters."});
 const userId=Number(req.session.userId),hash=await bcrypt.hash(password,12);
 await pool.query("UPDATE users SET password_hash=$1 WHERE id=$2",[hash,userId]);
 await new Promise((resolve,reject)=>req.session.regenerate(error=>error?reject(error):resolve()));
 req.session.userId=userId;
 req.session.cookie.maxAge=8*60*60*1000;
 await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
 await pool.query("DELETE FROM user_sessions WHERE sess->>'userId'=$1 AND sid<>$2",[String(userId),req.sessionID]);
 res.json({ok:true,message:"Your new password is active. You are now signed in."});
}));
app.post("/api/password/reset",rateLimit({windowMs:900000,limit:8}),route(async(req,res)=>{
 const token=String(req.body.token||""),password=String(req.body.newPassword||"");
 if(token.length<32||token.length>200||password.length<12||password.length>128)return res.status(400).json({error:"The reset link or new password is invalid."});
 const tokenHash=crypto.createHash("sha256").update(token).digest("hex"),c=await pool.connect();
 try{
  await c.query("BEGIN");
  const r=await c.query("SELECT id,user_id FROM password_reset_tokens WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() FOR UPDATE",[tokenHash]);
  if(!r.rowCount){await c.query("ROLLBACK");return res.status(400).json({error:"This reset link has expired or has already been used. Request a new one."});}
  await c.query("UPDATE users SET password_hash=$1 WHERE id=$2",[await bcrypt.hash(password,12),r.rows[0].user_id]);
  await c.query("UPDATE password_reset_tokens SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL",[r.rows[0].user_id]);
  await c.query("DELETE FROM user_sessions WHERE sess->>'userId'=$1",[String(r.rows[0].user_id)]);
  await c.query("COMMIT");
 }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
 res.json({ok:true,message:"Password reset complete. Please sign in with your new password."});
}));
app.get("/api/admin/password-recovery",admin,route(async(req,res)=>{
 const rows=await pool.query("SELECT r.id,r.user_id,r.status,r.created_at,r.expires_at,r.approved_at,r.admin_note,u.supporter_id,u.full_name,u.email,u.country FROM passwordless_recovery_requests r JOIN users u ON u.id=r.user_id WHERE r.consumed_at IS NULL AND r.expires_at>NOW() ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,r.created_at DESC LIMIT 200");
 res.json({requests:rows.rows});
}));
app.post("/api/admin/password-recovery/:id/approve",admin,route(async(req,res)=>{
 const id=Number(req.params.id),note=clean(req.body.adminNote);
 if(!Number.isSafeInteger(id)||id<1||note.length<10||note.length>1000)return res.status(400).json({error:"Record how the supporter identity was independently verified (10–1,000 characters)."});
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const row=(await client.query("SELECT id,status,expires_at FROM passwordless_recovery_requests WHERE id=$1 FOR UPDATE",[id])).rows[0];
  if(!row){await client.query("ROLLBACK");return res.status(404).json({error:"Account-reset request not found."});}
  if(row.status!=="pending"||new Date(row.expires_at).getTime()<=Date.now()){await client.query("ROLLBACK");return res.status(409).json({error:"This request is no longer pending or has expired."});}
  await client.query("UPDATE passwordless_recovery_requests SET status='approved',approved_by=$1,approved_at=NOW(),admin_note=$2 WHERE id=$3",[req.session.userId,note,id]);
  await client.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,'approve_passwordless_recovery','passwordless_recovery',$2,$3)",[req.session.userId,id,note]);
  await client.query("COMMIT");
 }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
 res.json({ok:true,message:"Account reset approved. The original browser can now sign in without a password and set a new one."});
}));
app.post("/api/admin/password-recovery/:id/reject",admin,route(async(req,res)=>{
 const id=Number(req.params.id),note=clean(req.body.adminNote);
 if(!Number.isSafeInteger(id)||id<1||note.length<8||note.length>1000)return res.status(400).json({error:"Enter a rejection reason of at least 8 characters."});
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const row=(await client.query("SELECT id,status FROM passwordless_recovery_requests WHERE id=$1 FOR UPDATE",[id])).rows[0];
  if(!row){await client.query("ROLLBACK");return res.status(404).json({error:"Account-reset request not found."});}
  if(row.status!=="pending"){await client.query("ROLLBACK");return res.status(409).json({error:"Only pending requests can be rejected."});}
  await client.query("UPDATE passwordless_recovery_requests SET status='rejected',rejected_by=$1,rejected_at=NOW(),admin_note=$2 WHERE id=$3",[req.session.userId,note,id]);
  await client.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,'reject_passwordless_recovery','passwordless_recovery',$2,$3)",[req.session.userId,id,note]);
  await client.query("COMMIT");
 }catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
 res.json({ok:true,message:"Account-reset request rejected."});
}));

app.get("/api/dashboard",auth,route(async(req,res)=>{
 const u=(await pool.query("SELECT * FROM users WHERE id=$1",[req.session.userId])).rows[0];
 if(!u)return res.status(401).json({error:"Please sign in again."});
 const total=await totalFor(u.id);
 const history=(await pool.query('SELECT amount,currency,reference,payment_method,status,created_at AS date,verified_at AS "verifiedAt" FROM contributions WHERE user_id=$1 ORDER BY id DESC LIMIT 50',[u.id])).rows.map(x=>({...x,amount:Number(x.amount)}));
 const referralCount=Number((await pool.query("SELECT COUNT(*)::int AS count FROM referrals WHERE referrer_user_id=$1",[u.id])).rows[0].count);
 const referralPoints=Number((await pool.query("SELECT COALESCE(SUM(points_awarded),0)::int AS total FROM referrals WHERE referrer_user_id=$1",[u.id])).rows[0].total);
 const referralHistory=(await pool.query("SELECT referred.full_name AS name,referred.supporter_id,r.created_at,r.points_awarded FROM referrals r JOIN users referred ON referred.id=r.referred_user_id WHERE r.referrer_user_id=$1 ORDER BY r.created_at DESC LIMIT 200",[u.id])).rows;
 res.json({user:publicUser(u),verifiedTotal:total,level:levelFor(total),progress:u.personal_target?Math.min(100,Math.round(total/Number(u.personal_target)*100)):0,history,referral:{code:u.referral_code,count:referralCount,points:referralPoints,pointsPerRegistration:20,history:referralHistory},balanceMeaning:"Verified contribution total only. It is not cash held for the supporter, a bank deposit, withdrawable balance or investment account."});
}));
app.patch("/api/profile/target",auth,route(async(req,res)=>{const t=Number(req.body.target);if(!Number.isFinite(t)||t<100||t>100000000)return res.status(400).json({error:"Enter a target of at least USD $100."});await pool.query("UPDATE users SET personal_target=$1 WHERE id=$2",[t,req.session.userId]);res.json({target:t});}));

/* Supporter community: management announcements, private complaints and public recognition. */
/* Public homepage statistics. Only verified payments count; supporter identities are exposed only with ranking consent. */
app.get("/api/public-support",route(async(req,res)=>{
 const [summary,top,monthly,supporters]=await Promise.all([
  pool.query("SELECT (SELECT COUNT(*)::int FROM users WHERE role='supporter') AS registered_supporters,(SELECT COUNT(*)::int FROM contributions WHERE status='verified') AS verified_contributions,(SELECT COALESCE(SUM(amount),0)::numeric(14,2) FROM contributions WHERE status='verified') AS verified_total"),
  pool.query("SELECT COALESCE(NULLIF(u.public_display_name,''),u.full_name) AS name,u.avatar_data AS avatar,SUM(c.amount)::numeric(14,2) AS verified_total FROM contributions c JOIN users u ON u.id=c.user_id WHERE c.status='verified' AND u.show_in_ranking=TRUE GROUP BY u.id,u.public_display_name,u.full_name,u.avatar_data ORDER BY SUM(c.amount) DESC,u.id ASC LIMIT 1"),
  pool.query("SELECT COALESCE(NULLIF(u.public_display_name,''),u.full_name) AS name,u.avatar_data AS avatar,SUM(c.amount)::numeric(14,2) AS verified_total FROM contributions c JOIN users u ON u.id=c.user_id WHERE c.status='verified' AND c.verified_at>=date_trunc('month',NOW()) AND u.show_in_ranking=TRUE GROUP BY u.id,u.public_display_name,u.full_name,u.avatar_data ORDER BY SUM(c.amount) DESC,u.id ASC LIMIT 1"),
  pool.query("SELECT COALESCE(NULLIF(public_display_name,''),full_name) AS name,avatar_data AS avatar FROM users WHERE role='supporter' AND show_in_ranking=TRUE ORDER BY created_at DESC,id DESC LIMIT 12")
 ]);
 const s=summary.rows[0];
 res.set("Cache-Control","public, max-age=30, stale-while-revalidate=30");
 res.json({
  registeredSupporters:Number(s.registered_supporters||0),
  verifiedContributions:Number(s.verified_contributions||0),
  verifiedTotal:Number(s.verified_total||0),
  topSupporter:top.rows[0]?{name:top.rows[0].name,avatar:top.rows[0].avatar||"",verifiedTotal:Number(top.rows[0].verified_total||0)}:null,
  monthlyTopSupporter:monthly.rows[0]?{name:monthly.rows[0].name,avatar:monthly.rows[0].avatar||"",verifiedTotal:Number(monthly.rows[0].verified_total||0)}:null,
  supporters:supporters.rows.map(row=>({name:row.name,avatar:row.avatar||""}))
 });
}));
app.get("/api/rankings",route(async(req,res)=>{
 const period=clean(req.query.period||"lifetime");
 if(!["monthly","lifetime"].includes(period))return res.status(400).json({error:"Choose monthly or lifetime ranking."});
 const dateFilter=period==="monthly"?"AND c.verified_at >= date_trunc('month',NOW())":"";
 const rows=await pool.query(`
  SELECT COALESCE(NULLIF(u.public_display_name,''),u.full_name) AS display_name,
         u.supporter_id, SUM(c.amount)::numeric(14,2) AS verified_total
  FROM contributions c JOIN users u ON u.id=c.user_id
  WHERE c.status='verified' AND u.show_in_ranking=TRUE ${dateFilter}
  GROUP BY u.id,u.public_display_name,u.full_name,u.supporter_id
  ORDER BY SUM(c.amount) DESC,u.supporter_id ASC LIMIT 100
 `);
 res.json({period,rankings:rows.rows.map((r,i)=>({rank:i+1,name:r.display_name,total:Number(r.verified_total),currency:"USD"}))});
}));
app.get("/api/announcements",auth,route(async(req,res)=>{
 const rows=await pool.query("SELECT a.id,a.title,a.category,a.body,a.is_pinned,a.published_at,(SELECT COUNT(*)::int FROM announcement_comments c WHERE c.announcement_id=a.id AND c.is_hidden=FALSE) AS comment_count FROM announcements a WHERE a.is_published=TRUE ORDER BY a.is_pinned DESC,a.published_at DESC,a.id DESC LIMIT 100");
 res.json({announcements:rows.rows});
}));
app.get("/api/announcements/:id/comments",auth,route(async(req,res)=>{
 const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid announcement."});
 const exists=await pool.query("SELECT id FROM announcements WHERE id=$1 AND is_published=TRUE",[id]);if(!exists.rowCount)return res.status(404).json({error:"Update not found."});
 const rows=await pool.query("SELECT c.id,c.body,c.created_at,COALESCE(NULLIF(u.public_display_name,''),u.full_name) AS display_name,u.role FROM announcement_comments c JOIN users u ON u.id=c.user_id WHERE c.announcement_id=$1 AND c.is_hidden=FALSE ORDER BY c.created_at ASC,c.id ASC LIMIT 300",[id]);
 res.json({comments:rows.rows});
}));
app.post("/api/announcements/:id/comments",auth,route(async(req,res)=>{
 const id=Number(req.params.id),body=clean(req.body.body);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid announcement."});if(body.length<2||body.length>2000)return res.status(400).json({error:"Comments must be between 2 and 2,000 characters."});
 const exists=await pool.query("SELECT id FROM announcements WHERE id=$1 AND is_published=TRUE",[id]);if(!exists.rowCount)return res.status(404).json({error:"Update not found."});
 const result=await pool.query("INSERT INTO announcement_comments(announcement_id,user_id,body) VALUES($1,$2,$3) RETURNING id,body,created_at",[id,req.session.userId,body]);
 res.status(201).json({ok:true,comment:result.rows[0]});
}));
app.get("/api/admin/community-comments",admin,route(async(req,res)=>{
 const rows=await pool.query("SELECT c.id,c.announcement_id,c.body,c.created_at,c.is_hidden,a.title,u.supporter_id,COALESCE(NULLIF(u.public_display_name,''),u.full_name) AS display_name FROM announcement_comments c JOIN announcements a ON a.id=c.announcement_id JOIN users u ON u.id=c.user_id ORDER BY c.created_at DESC,c.id DESC LIMIT 500");res.json({comments:rows.rows});
}));
app.patch("/api/admin/community-comments/:id",admin,route(async(req,res)=>{
 const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid comment."});const hidden=req.body.hidden===true;
 const r=await pool.query("UPDATE announcement_comments SET is_hidden=$1 WHERE id=$2 RETURNING id",[hidden,id]);if(!r.rowCount)return res.status(404).json({error:"Comment not found."});
 await pool.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,'moderate_community_comment','announcement_comment',$2,$3)",[req.session.userId,id,JSON.stringify({hidden})]);res.json({ok:true});
}));
app.get("/api/profile/ranking-privacy",auth,route(async(req,res)=>{
 const r=await pool.query("SELECT COALESCE(public_display_name,full_name) display_name,show_in_ranking FROM users WHERE id=$1",[req.session.userId]);
 res.json(r.rows[0]||{});
}));
app.patch("/api/profile/ranking-privacy",auth,route(async(req,res)=>{
 const show=req.body.showInRanking===true, name=clean(req.body.displayName).slice(0,80);
 if(show&&name.length<2)return res.status(400).json({error:"Enter a public display name or turn off public ranking."});
 await pool.query("UPDATE users SET show_in_ranking=$1,public_display_name=$2 WHERE id=$3",[show,name||null,req.session.userId]);
 res.json({ok:true,showInRanking:show,displayName:name||null});
}));
app.post("/api/complaints",auth,rateLimit({windowMs:3600000,limit:5}),route(async(req,res)=>{
 const category=clean(req.body.category),subject=clean(req.body.subject),details=clean(req.body.details);
 if(!["payment","account","contribution_record","staff_conduct","other"].includes(category)||subject.length<4||subject.length>120||details.length<20||details.length>3000)return res.status(400).json({error:"Choose a complaint category and provide a subject and details (20–3000 characters)."});
 const u=(await pool.query("SELECT full_name,email,country FROM users WHERE id=$1",[req.session.userId])).rows[0];
 const r=await pool.query("INSERT INTO complaints(user_id,category,subject,details) VALUES($1,$2,$3,$4) RETURNING id,created_at",[req.session.userId,category,subject,details]);
 res.status(201).json({ok:true,reference:"DKP-C-"+String(r.rows[0].id).padStart(6,"0"),status:"received",createdAt:r.rows[0].created_at,message:"Your complaint was submitted privately."});
}));
app.get("/api/complaints",auth,route(async(req,res)=>{
 const r=await pool.query("SELECT id,category,subject,status,admin_response,created_at,updated_at FROM complaints WHERE user_id=$1 ORDER BY id DESC LIMIT 100",[req.session.userId]);
 res.json({complaints:r.rows.map(x=>({...x,reference:"DKP-C-"+String(x.id).padStart(6,"0")}))});
}));
app.get("/api/admin/announcements",admin,route(async(req,res)=>{
 const r=await pool.query("SELECT id,title,category,body,is_pinned,is_published,published_at,created_at FROM announcements ORDER BY created_at DESC LIMIT 200");
 res.json({announcements:r.rows});
}));
app.post("/api/admin/announcements",admin,route(async(req,res)=>{
 const title=clean(req.body.title),category=clean(req.body.category||"Announcement"),body=clean(req.body.body),pinned=req.body.pinned===true,published=req.body.published===true;
 if(title.length<4||title.length>160||body.length<20||body.length>10000)return res.status(400).json({error:"Enter a title and update text (20–10,000 characters)."});
 const r=await pool.query("INSERT INTO announcements(title,category,body,is_pinned,is_published,created_by,published_at) VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $5 THEN NOW() ELSE NULL END) RETURNING id",[title,category.slice(0,50),body,pinned,published,req.session.userId]);
 await pool.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,'publish_announcement','announcement',$2,$3)",[req.session.userId,r.rows[0].id,title]);
 res.status(201).json({ok:true,id:r.rows[0].id});
}));
app.patch("/api/admin/announcements/:id",admin,route(async(req,res)=>{
 const id=Number(req.params.id),published=req.body.published===true,pinned=req.body.pinned===true;
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid announcement."});
 const r=await pool.query("UPDATE announcements SET is_published=$1,is_pinned=$2,published_at=CASE WHEN $1 AND published_at IS NULL THEN NOW() WHEN NOT $1 THEN NULL ELSE published_at END WHERE id=$3 RETURNING id",[published,pinned,id]);
 if(!r.rowCount)return res.status(404).json({error:"Announcement not found."});
 await pool.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,'update_announcement','announcement',$2,$3)",[req.session.userId,id,JSON.stringify({published,pinned})]);
 res.json({ok:true});
}));
app.get("/api/admin/complaints",admin,route(async(req,res)=>{
 const r=await pool.query("SELECT c.*,u.supporter_id,u.full_name,u.email FROM complaints c JOIN users u ON u.id=c.user_id ORDER BY CASE c.status WHEN 'received' THEN 0 WHEN 'under_review' THEN 1 ELSE 2 END,c.id DESC LIMIT 500");
 res.json({complaints:r.rows.map(x=>({...x,reference:"DKP-C-"+String(x.id).padStart(6,"0")}))});
}));
app.patch("/api/admin/complaints/:id",admin,route(async(req,res)=>{
 const id=Number(req.params.id),status=clean(req.body.status),response=clean(req.body.response);
 if(!Number.isSafeInteger(id)||id<1||!["received","under_review","resolved"].includes(status)||response.length>3000)return res.status(400).json({error:"Invalid complaint update."});
 const r=await pool.query("UPDATE complaints SET status=$1,admin_response=$2,updated_at=NOW() WHERE id=$3 RETURNING id",[status,response,id]);
 if(!r.rowCount)return res.status(404).json({error:"Complaint not found."});
 await pool.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,'update_complaint','complaint',$2,$3)",[req.session.userId,id,status]);
 res.json({ok:true});
}));

app.post("/api/support-requests",rateLimit({windowMs:3600000,limit:10}),route(async(req,res)=>{const n=clean(req.body.name),e=clean(req.body.email).toLowerCase(),c=clean(req.body.country),t=clean(req.body.type),m=clean(req.body.message);if(n.length<2||!emailOk(e)||c.length<2||m.length<10||m.length>3000)return res.status(400).json({error:"Please provide your name, valid email, country and a message (10–3000 characters)."});if(!["payment_methods","general","account"].includes(t))return res.status(400).json({error:"Invalid support request type."});const r=await pool.query("INSERT INTO support_requests(user_id,name,email,country,request_type,message) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",[req.session.userId||null,n,e,c,t,m]);res.status(201).json({ok:true,requestId:r.rows[0].id,message:"Your support request has been recorded. Please wait for the support team to reply using the contact details you supplied."});}));
app.post("/api/contributions/submit",auth,rateLimit({windowMs:3600000,limit:5}),route(async(req,res)=>{const amount=Number(req.body.amount),reference=clean(req.body.reference),method=clean(req.body.paymentMethod),note=clean(req.body.note||""),proofData=typeof req.body.proofData==="string"?req.body.proofData:"",proofMime=clean(req.body.proofMime),proofFilename=clean(req.body.proofFilename).slice(0,120);if(!Number.isFinite(amount)||amount<100||amount>100000000||reference.length<4||reference.length>120||method.length<2||method.length>100||note.length>1000)return res.status(400).json({error:"Enter an amount of at least USD $100, your payment method, and a valid transfer reference."});if(proofData&&(!["image/jpeg","image/png","image/webp","application/pdf"].includes(proofMime)||proofData.length>2800000||!/^[A-Za-z0-9+/]+={0,2}$/.test(proofData)||!proofFilename))return res.status(400).json({error:"The proof file is invalid or too large. Upload a JPG, PNG, WebP or PDF no larger than 2 MB."});if(!proofData&&(proofMime||proofFilename))return res.status(400).json({error:"Please select the proof file again."});const duplicate=await pool.query("SELECT id FROM contributions WHERE LOWER(reference)=LOWER($1) AND status<>'rejected' LIMIT 1",[reference]);if(duplicate.rowCount)return res.status(409).json({error:"That transfer reference has already been submitted. Please contact support if you believe this is an error."});const result=await pool.query("INSERT INTO contributions(user_id,amount,reference,payment_method,customer_service_note,status,proof_data,proof_mime,proof_filename) VALUES($1,$2,$3,$4,$5,'pending',$6,$7,$8) RETURNING id",[req.session.userId,amount,reference,method,note||"Submitted by supporter for independent payment verification.",proofData||null,proofData?proofMime:null,proofData?proofFilename:null]);res.status(201).json({ok:true,id:result.rows[0].id,status:"pending",message:"Your payment confirmation has been submitted for admin verification. Your verified contribution total will update only after cleared funds are independently confirmed."});}));
app.get("/api/admin/summary",admin,route(async(req,res)=>{const r=(await pool.query("SELECT (SELECT COUNT(*) FROM users WHERE role='supporter') users,(SELECT COUNT(*) FROM support_requests WHERE status='open') open,(SELECT COUNT(*) FROM contributions WHERE status='pending') pending,(SELECT COUNT(*) FROM contributions WHERE status='approved') approved,(SELECT COUNT(*) FROM contributions WHERE status='rejected') rejected,(SELECT COALESCE(SUM(amount),0) FROM contributions WHERE status='verified') total,(SELECT COUNT(*) FROM passwordless_recovery_requests WHERE status='pending' AND expires_at>NOW() AND consumed_at IS NULL) recoveries")).rows[0];res.json({users:Number(r.users),openSupportRequests:Number(r.open),pendingContributions:Number(r.pending),approvedUncredited:Number(r.approved),rejectedContributions:Number(r.rejected),pendingPasswordRecoveries:Number(r.recoveries),verifiedTotal:Number(r.total)});}));
app.get("/api/admin/users",admin,route(async(req,res)=>res.json({users:(await pool.query("SELECT u.id,u.supporter_id,u.full_name,u.email,u.country,u.role,u.referral_code,u.created_at,COUNT(r.id)::int AS referral_count,COALESCE((SELECT SUM(c.amount) FROM contributions c WHERE c.user_id=u.id AND c.status='verified'),0)::numeric(14,2) AS verified_total,(SELECT COUNT(*)::int FROM contributions c WHERE c.user_id=u.id AND c.status='pending') AS pending_payments,(SELECT COUNT(*)::int FROM contributions c WHERE c.user_id=u.id AND c.status='approved') AS approved_payments FROM users u LEFT JOIN referrals r ON r.referrer_user_id=u.id WHERE u.role='supporter' GROUP BY u.id ORDER BY u.id DESC")).rows})));
app.get("/api/admin/referrals",admin,route(async(req,res)=>{
 const rows=await pool.query("SELECT r.id,r.created_at,r.points_awarded,referrer.id AS referrer_user_id,referrer.supporter_id AS referrer_supporter_id,referrer.full_name AS referrer_name,referrer.email AS referrer_email,referred.supporter_id AS referred_supporter_id,referred.full_name AS referred_name,referred.email AS referred_email,SUM(r.points_awarded) OVER (PARTITION BY referrer.id)::int AS referrer_points_total FROM referrals r JOIN users referrer ON referrer.id=r.referrer_user_id JOIN users referred ON referred.id=r.referred_user_id ORDER BY r.created_at DESC LIMIT 500");
 const totals=await pool.query("SELECT COUNT(*)::int AS successful_referrals,COALESCE(SUM(points_awarded),0)::int AS points_awarded FROM referrals");
 res.json({referrals:rows.rows,summary:totals.rows[0]});
}));
app.get("/api/admin/visitor-analytics",admin,route(async(req,res)=>{
 const allowed=[7,30,90],days=allowed.includes(Number(req.query.days))?Number(req.query.days):30;
 const [totals,online,offline,daily,pages]=await Promise.all([
  pool.query("SELECT COUNT(DISTINCT visitor_id)::int AS unique_visitors,COUNT(*)::int AS page_views FROM site_visitor_page_views WHERE viewed_at>=NOW()-($1::int*INTERVAL '1 day')",[days]),
  pool.query("SELECT COUNT(*)::int AS currently_online FROM site_visitors WHERE last_seen_at>=NOW()-INTERVAL '90 seconds'"),
  pool.query("SELECT COUNT(*)::int AS offline_sessions FROM site_visitors WHERE last_seen_at<NOW()-INTERVAL '90 seconds' AND last_seen_at>=NOW()-($1::int*INTERVAL '1 day')",[days]),
  pool.query("SELECT TO_CHAR(DATE_TRUNC('day',viewed_at),'YYYY-MM-DD') AS day,COUNT(DISTINCT visitor_id)::int AS visitors,COUNT(*)::int AS page_views FROM site_visitor_page_views WHERE viewed_at>=NOW()-($1::int*INTERVAL '1 day') GROUP BY 1 ORDER BY 1",[days]),
  pool.query("SELECT page_path AS page,COUNT(*)::int AS page_views FROM site_visitor_page_views WHERE viewed_at>=NOW()-($1::int*INTERVAL '1 day') GROUP BY 1 ORDER BY page_views DESC LIMIT 20",[days])
 ]);
 res.json({days,uniqueVisitors:totals.rows[0].unique_visitors,currentlyOnline:online.rows[0].currently_online,pageViews:totals.rows[0].page_views,offlineSessions:offline.rows[0].offline_sessions,daily:daily.rows,entryPages:pages.rows});
}));
app.get("/api/admin/visitors/:visitorId/events",admin,route(async(req,res)=>{
 const id=String(req.params.visitorId||"");
 if(!/^[A-Za-z0-9._:-]{1,80}$/.test(id))return res.status(400).json({error:"Invalid visitor ID."});
 const [site,smartsupp]=await Promise.all([
  pool.query("SELECT 'page_view' AS event_type,page_path,viewed_at AS event_at,viewed_at AS received_at FROM site_visitor_page_views WHERE visitor_id=$1 ORDER BY viewed_at DESC LIMIT 100",[id]),
  pool.query("SELECT event_type,page_path,event_at,received_at FROM visitor_events WHERE visitor_id=$1 ORDER BY received_at DESC LIMIT 100",[id])
 ]);
 const events=[...site.rows,...smartsupp.rows].sort((a,b)=>new Date(b.event_at||b.received_at)-new Date(a.event_at||a.received_at)).slice(0,100);
 res.json({events});
}));
app.get("/api/admin/visitors",admin,route(async(req,res)=>{
 const [siteRows,sitePages,smartsuppRows]=await Promise.all([
  pool.query("SELECT visitor_id,country,city,region,current_path,last_seen_at FROM site_visitors ORDER BY last_seen_at DESC LIMIT 500"),
  pool.query("SELECT visitor_id,page_path,viewed_at FROM site_visitor_page_views WHERE viewed_at>=NOW()-INTERVAL '90 days' ORDER BY viewed_at DESC LIMIT 10000"),
  pool.query("SELECT DISTINCT ON (visitor_id) visitor_id,event_type,page_path,event_at,received_at FROM visitor_events ORDER BY visitor_id,received_at DESC LIMIT 500")
 ]);
 const pageMap=new Map();
 for(const p of sitePages.rows){const list=pageMap.get(p.visitor_id)||[];if(list.length<20)list.push({page:p.page_path,viewedAt:p.viewed_at});pageMap.set(p.visitor_id,list);}
 const recent=siteRows.rows.map(v=>({
  visitorId:v.visitor_id,
  status:new Date(v.last_seen_at).getTime()>=Date.now()-90000?"online":"offline",
  page:v.current_path||"Not supplied",
  location:[v.city,v.region,v.country].filter(Boolean).join(", ")||"Unavailable",
  lastSeen:v.last_seen_at,
  pages:pageMap.get(v.visitor_id)||[]
 }));
 for(const v of smartsuppRows.rows){
  if(recent.some(item=>item.visitorId===v.visitor_id))continue;
  recent.push({visitorId:v.visitor_id,status:v.event_type==="visitor.connected"?"online":"offline",page:v.page_path||"Not supplied",location:"Unavailable",lastSeen:v.event_at||v.received_at,pages:v.page_path?[{page:v.page_path,viewedAt:v.event_at||v.received_at}]:[]});
 }
 recent.sort((a,b)=>new Date(b.lastSeen)-new Date(a.lastSeen));
 res.json({online:recent.filter(v=>v.status==="online").length,recent:recent.slice(0,100)});
}));
app.get("/api/admin/support-requests",admin,route(async(req,res)=>res.json({requests:(await pool.query("SELECT * FROM support_requests ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,id DESC LIMIT 500")).rows})));
app.patch("/api/admin/support-requests/:id",admin,route(async(req,res)=>{const id=Number(req.params.id),s=clean(req.body.status),note=clean(req.body.adminNote).slice(0,2000);if(!Number.isSafeInteger(id)||id<1||!["open","in_progress","closed"].includes(s))return res.status(400).json({error:"Invalid support request or status."});const c=await pool.connect();try{await c.query("BEGIN");const u=await c.query("UPDATE support_requests SET status=$1,admin_note=$2 WHERE id=$3 RETURNING id",[s,note,id]);if(!u.rowCount){await c.query("ROLLBACK");return res.status(404).json({error:"Support request not found."});}await c.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5)",[req.session.userId,"update_support_request","support_request",id,s]);await c.query("COMMIT");}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}res.json({ok:true});}));
app.post("/api/admin/contributions",admin,route(async(req,res)=>{const sid=clean(req.body.supporterId),amount=Number(req.body.amount),ref=clean(req.body.reference),method=clean(req.body.paymentMethod)||"Customer service recorded",note=clean(req.body.customerServiceNote);if(!Number.isFinite(amount)||amount<100||amount>100000000||ref.length<4||ref.length>120||method.length>100||note.length<8||note.length>1000)return res.status(400).json({error:"Enter a valid amount (minimum USD $100), payment reference, payment method and customer-service confirmation."});const u=(await pool.query("SELECT id FROM users WHERE supporter_id=$1",[sid])).rows[0];if(!u)return res.status(404).json({error:"Supporter not found."});const c=await pool.connect();let id;try{await c.query("BEGIN");id=(await c.query("INSERT INTO contributions(user_id,amount,reference,payment_method,customer_service_note,status) VALUES($1,$2,$3,$4,$5,'pending') RETURNING id",[u.id,amount,ref,method,note])).rows[0].id;await c.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5)",[req.session.userId,"record_pending_contribution","contribution",id,JSON.stringify({reference:ref,paymentMethod:method,amount})]);await c.query("COMMIT");}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}res.status(201).json({id,status:"pending",message:"Payment record created as pending. Do not credit the supporter until customer service independently confirms cleared funds."});}));
app.patch("/api/admin/contributions/:id/approve",admin,route(async(req,res)=>{const id=Number(req.params.id),note=clean(req.body.adminNote);if(!Number.isSafeInteger(id)||id<1||note.length<8||note.length>1000)return res.status(400).json({error:"Provide a payment-verification note of at least 8 characters."});const c=await pool.connect();let row;try{await c.query("BEGIN");row=(await c.query("SELECT * FROM contributions WHERE id=$1 FOR UPDATE",[id])).rows[0];if(!row){await c.query("ROLLBACK");return res.status(404).json({error:"Payment record not found."});}if(row.status!=="pending"){await c.query("ROLLBACK");return res.status(409).json({error:"Only pending payment requests can be approved."});}await c.query("UPDATE contributions SET status='verified',approved_by=$1,approved_at=NOW(),verified_by=$1,verified_at=NOW(),admin_note=$2 WHERE id=$3",[req.session.userId,note,id]);await c.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5)",[req.session.userId,"accept_and_credit_contribution","contribution",id,JSON.stringify({amount:Number(row.amount),currency:row.currency,reference:row.reference,note})]);await c.query("COMMIT");}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}res.json({ok:true,status:"verified",creditedAmount:Number(row.amount),currency:row.currency,message:"Payment request accepted and credited immediately to the supporter."});}));
app.patch("/api/admin/contributions/:id/credit",admin,route(async(req,res)=>{const id=Number(req.params.id),note=clean(req.body.adminNote);if(!Number.isSafeInteger(id)||id<1||note.length<8||note.length>1000)return res.status(400).json({error:"Provide a crediting note of at least 8 characters."});const c=await pool.connect();let row;try{await c.query("BEGIN");row=(await c.query("SELECT * FROM contributions WHERE id=$1 FOR UPDATE",[id])).rows[0];if(!row){await c.query("ROLLBACK");return res.status(404).json({error:"Payment record not found."});}if(row.status!=="approved"){await c.query("ROLLBACK");return res.status(409).json({error:"Only approved, not-yet-credited payments can be credited."});}await c.query("UPDATE contributions SET status='verified',verified_by=$1,verified_at=NOW(),admin_note=$2 WHERE id=$3",[req.session.userId,note,id]);await c.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5)",[req.session.userId,"credit_approved_contribution","contribution",id,JSON.stringify({amount:Number(row.amount),currency:row.currency,reference:row.reference,note})]);await c.query("COMMIT");}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}res.json({ok:true,status:"verified",creditedAmount:Number(row.amount),currency:row.currency,message:"Approved contribution credited once to the supporter."});}));
app.patch("/api/admin/contributions/:id/reject",admin,route(async(req,res)=>{const id=Number(req.params.id),note=clean(req.body.adminNote);if(!Number.isSafeInteger(id)||id<1||note.length<8||note.length>1000)return res.status(400).json({error:"Provide a rejection reason of at least 8 characters."});const c=await pool.connect();try{await c.query("BEGIN");const row=(await c.query("SELECT status FROM contributions WHERE id=$1 FOR UPDATE",[id])).rows[0];if(!row){await c.query("ROLLBACK");return res.status(404).json({error:"Payment record not found."});}if(row.status!=="pending"){await c.query("ROLLBACK");return res.status(409).json({error:"Only pending payment records can be rejected."});}await c.query("UPDATE contributions SET status='rejected',rejected_by=$1,rejected_at=NOW(),admin_note=$2 WHERE id=$3",[req.session.userId,note,id]);await c.query("INSERT INTO audit_logs(admin_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5)",[req.session.userId,"reject_contribution","contribution",id,note]);await c.query("COMMIT");}catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}res.json({ok:true,status:"rejected"});}));
app.get("/api/admin/contributions",admin,route(async(req,res)=>{const sid=clean(req.query.supporterId);if(sid.length>32)return res.status(400).json({error:"Invalid supporter ID."});const sql="SELECT c.id,c.amount,c.currency,c.reference,c.payment_method,c.customer_service_note,c.status,c.created_at,c.approved_at,c.verified_at,c.admin_note,c.proof_data,c.proof_mime,c.proof_filename,u.supporter_id,u.full_name,u.email,u.country FROM contributions c JOIN users u ON u.id=c.user_id "+(sid?"WHERE u.supporter_id=$1 ":"")+"ORDER BY CASE c.status WHEN 'pending' THEN 0 WHEN 'verified' THEN 1 ELSE 2 END,c.id DESC "+(sid?"":"LIMIT 500");const r=await pool.query(sql,sid?[sid]:[]);res.json({contributions:r.rows.map(x=>({...x,amount:Number(x.amount)}))});}));
app.get("/api/admin/audit-logs",admin,route(async(req,res)=>res.json({logs:(await pool.query("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 500")).rows})));
app.use("/api",(req,res)=>res.status(404).json({error:"API route not found."}));if(!cloudflareWorker)app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.use((err,req,res,next)=>{console.error("Request failed:",{path:req.path,method:req.method,message:err?.message,code:err?.code});if(res.headersSent)return next(err);res.status(500).json({error:"An unexpected server error occurred.",diagnostic:{path:req.path,message:String(err?.message||"Unknown error").slice(0,240),code:err?.code||null}});});
async function init(){
 if(cloudflareWorker){
  const requiredTables=["users","contributions","support_requests","audit_logs","user_sessions","password_reset_tokens","passwordless_recovery_requests","announcements","announcement_comments","complaints","referrals","visitor_events","site_visitors","site_visitor_page_views"];
  const tableRows=await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
  const available=new Set(tableRows.rows.map(row=>row.table_name));
  const missing=requiredTables.filter(name=>!available.has(name));
  if(missing.length)throw new Error("Database migration required; missing tables: "+missing.join(", "));
  const columnRows=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='users'");
  const columns=new Set(columnRows.rows.map(row=>row.column_name));
  if(!columns.has("avatar_data"))throw new Error("Database migration required; missing users.avatar_data column.");
  if(!columns.has("show_in_ranking")||!columns.has("public_display_name"))throw new Error("Database migration required; missing supporter ranking privacy columns.");
  if(!columns.has("referral_code"))throw new Error("Database migration required; missing users.referral_code column.");
  const referralColumns=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='referrals'");
  if(!new Set(referralColumns.rows.map(row=>row.column_name)).has("points_awarded"))throw new Error("Database migration required; missing referrals.points_awarded column.");
  const referralIndex=await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='idx_users_referral_code'");
  if(!referralIndex.rowCount)throw new Error("Database migration required; missing idx_users_referral_code index.");
  const proofColumns=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='contributions'");
  const proofColumnSet=new Set(proofColumns.rows.map(row=>row.column_name));
  if(!["proof_data","proof_mime","proof_filename"].every(name=>proofColumnSet.has(name)))throw new Error("Database migration required; missing payment proof columns.");
  const index=await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='idx_contributions_active_reference'");
  if(!index.rowCount)throw new Error("Database migration required; missing idx_contributions_active_reference index.");
  const recoveryIndex=await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='idx_passwordless_recovery_status_created'");
  if(!recoveryIndex.rowCount)throw new Error("Database migration required; missing idx_passwordless_recovery_status_created index.");
  const paymentColumns=await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='contributions'");
  const paymentColumnSet=new Set(paymentColumns.rows.map(row=>row.column_name));
  if(!['approved_by','approved_at'].every(name=>paymentColumnSet.has(name)))throw new Error("Database migration required; missing payment approval audit columns.");
  const paymentStatus=await pool.query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='public.contributions'::regclass AND conname='contributions_status_check'");
  if(!paymentStatus.rows[0]?.definition?.includes('approved'))throw new Error("Database migration required; contribution status must support approved-but-not-credited records.");
  return;
 }

 await pool.query("CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY,supporter_id VARCHAR(32) UNIQUE NOT NULL,full_name VARCHAR(100) NOT NULL,email VARCHAR(254) UNIQUE NOT NULL,country VARCHAR(80) NOT NULL,password_hash TEXT NOT NULL,role VARCHAR(20) NOT NULL DEFAULT 'supporter' CHECK(role IN ('supporter','admin')),personal_target DOUBLE PRECISION NOT NULL DEFAULT 0,terms_version VARCHAR(40) NOT NULL,terms_accepted_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE TABLE IF NOT EXISTS contributions(id SERIAL PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),amount NUMERIC(14,2) NOT NULL CHECK(amount>=100),currency VARCHAR(3) NOT NULL DEFAULT 'USD',reference VARCHAR(120) NOT NULL,payment_method VARCHAR(100) NOT NULL DEFAULT 'Customer service recorded',customer_service_note VARCHAR(1000) NOT NULL DEFAULT '',status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','verified','rejected')),approved_by INTEGER REFERENCES users(id),approved_at TIMESTAMPTZ,verified_by INTEGER REFERENCES users(id),verified_at TIMESTAMPTZ,rejected_by INTEGER REFERENCES users(id),rejected_at TIMESTAMPTZ,admin_note VARCHAR(1000) NOT NULL DEFAULT '',proof_data TEXT,proof_mime VARCHAR(40),proof_filename VARCHAR(120),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());ALTER TABLE contributions ADD COLUMN IF NOT EXISTS proof_data TEXT;ALTER TABLE contributions ADD COLUMN IF NOT EXISTS proof_mime VARCHAR(40);ALTER TABLE contributions ADD COLUMN IF NOT EXISTS proof_filename VARCHAR(120);ALTER TABLE contributions ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES users(id);ALTER TABLE contributions ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;ALTER TABLE contributions DROP CONSTRAINT IF EXISTS contributions_status_check;ALTER TABLE contributions ADD CONSTRAINT contributions_status_check CHECK(status IN ('pending','approved','verified','rejected'));CREATE TABLE IF NOT EXISTS support_requests(id SERIAL PRIMARY KEY,user_id INTEGER REFERENCES users(id),name VARCHAR(100) NOT NULL,email VARCHAR(254) NOT NULL,country VARCHAR(80) NOT NULL,request_type VARCHAR(30) NOT NULL,message VARCHAR(3000) NOT NULL,status VARCHAR(20) NOT NULL DEFAULT 'open',admin_note VARCHAR(2000),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE TABLE IF NOT EXISTS audit_logs(id SERIAL PRIMARY KEY,admin_id INTEGER NOT NULL REFERENCES users(id),action VARCHAR(100) NOT NULL,target_type VARCHAR(50) NOT NULL,target_id INTEGER,details TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE TABLE IF NOT EXISTS user_sessions(sid VARCHAR NOT NULL PRIMARY KEY,sess JSON NOT NULL,expire TIMESTAMP(6) NOT NULL);CREATE INDEX IF NOT EXISTS idx_user_sessions_expire ON user_sessions(expire);ALTER TABLE users ADD COLUMN IF NOT EXISTS selected_plan VARCHAR(40) NOT NULL DEFAULT 'Basic';ALTER TABLE users ADD COLUMN IF NOT EXISTS selected_amount NUMERIC(14,2) NOT NULL DEFAULT 100;ALTER TABLE users ADD COLUMN IF NOT EXISTS language VARCHAR(12) NOT NULL DEFAULT 'en';ALTER TABLE users ADD COLUMN IF NOT EXISTS theme VARCHAR(12) NOT NULL DEFAULT 'light';ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_data TEXT;CREATE TABLE IF NOT EXISTS password_reset_tokens(id SERIAL PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,token_hash VARCHAR(64) NOT NULL UNIQUE,expires_at TIMESTAMPTZ NOT NULL,used_at TIMESTAMPTZ,created_by INTEGER REFERENCES users(id),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE INDEX IF NOT EXISTS idx_reset_tokens_user ON password_reset_tokens(user_id,expires_at DESC);CREATE TABLE IF NOT EXISTS passwordless_recovery_requests(id BIGSERIAL PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,session_hash VARCHAR(64) NOT NULL,status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),expires_at TIMESTAMPTZ NOT NULL,approved_by INTEGER REFERENCES users(id),approved_at TIMESTAMPTZ,rejected_by INTEGER REFERENCES users(id),rejected_at TIMESTAMPTZ,consumed_at TIMESTAMPTZ,admin_note VARCHAR(1000) NOT NULL DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE INDEX IF NOT EXISTS idx_passwordless_recovery_status_created ON passwordless_recovery_requests(status,created_at DESC);CREATE INDEX IF NOT EXISTS idx_passwordless_recovery_session ON passwordless_recovery_requests(session_hash,expires_at DESC);CREATE INDEX IF NOT EXISTS idx_contributions_user_status ON contributions(user_id,status);CREATE INDEX IF NOT EXISTS idx_contributions_status_created ON contributions(status,created_at DESC);CREATE UNIQUE INDEX IF NOT EXISTS idx_contributions_active_reference ON contributions(LOWER(reference)) WHERE status<>'rejected';CREATE INDEX IF NOT EXISTS idx_support_requests_status_created ON support_requests(status,created_at DESC)");
 await pool.query("CREATE TABLE IF NOT EXISTS announcements(id SERIAL PRIMARY KEY,title VARCHAR(160) NOT NULL,category VARCHAR(50) NOT NULL DEFAULT 'Announcement',body TEXT NOT NULL,is_pinned BOOLEAN NOT NULL DEFAULT FALSE,is_published BOOLEAN NOT NULL DEFAULT FALSE,created_by INTEGER NOT NULL REFERENCES users(id),published_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE INDEX IF NOT EXISTS idx_announcements_published ON announcements(is_published,is_pinned,published_at DESC);CREATE TABLE IF NOT EXISTS complaints(id SERIAL PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),category VARCHAR(40) NOT NULL CHECK(category IN ('payment','account','contribution_record','staff_conduct','other')),subject VARCHAR(120) NOT NULL,details VARCHAR(3000) NOT NULL,status VARCHAR(20) NOT NULL DEFAULT 'received' CHECK(status IN ('received','under_review','resolved')),admin_response VARCHAR(3000) NOT NULL DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE INDEX IF NOT EXISTS idx_complaints_user ON complaints(user_id,id DESC);CREATE INDEX IF NOT EXISTS idx_complaints_status ON complaints(status,id DESC);ALTER TABLE users ADD COLUMN IF NOT EXISTS public_display_name VARCHAR(80);ALTER TABLE users ADD COLUMN IF NOT EXISTS show_in_ranking BOOLEAN NOT NULL DEFAULT FALSE;");
 await pool.query("CREATE TABLE IF NOT EXISTS announcement_comments(id BIGSERIAL PRIMARY KEY,announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,body VARCHAR(2000) NOT NULL,is_hidden BOOLEAN NOT NULL DEFAULT FALSE,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());CREATE INDEX IF NOT EXISTS idx_announcement_comments_feed ON announcement_comments(announcement_id,is_hidden,created_at);");
 await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(24)");
 await pool.query("UPDATE users SET referral_code='DKP-'||upper(substr(md5(id::text||random()::text||clock_timestamp()::text),1,12)) WHERE referral_code IS NULL OR btrim(referral_code)=''");
 await pool.query("ALTER TABLE users ALTER COLUMN referral_code SET NOT NULL");
 await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code)");
 await pool.query("CREATE TABLE IF NOT EXISTS referrals(id BIGSERIAL PRIMARY KEY,referrer_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,referred_user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),CONSTRAINT referrals_no_self_referral CHECK(referrer_user_id<>referred_user_id))");
 await pool.query("CREATE TABLE IF NOT EXISTS visitor_events(id BIGSERIAL PRIMARY KEY,webhook_id VARCHAR(200) UNIQUE NOT NULL,visitor_id VARCHAR(80) NOT NULL,event_type VARCHAR(40) NOT NULL CHECK(event_type IN ('visitor.connected','visitor.disconnected')),page_path VARCHAR(500),event_at TIMESTAMPTZ,received_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
 await pool.query("CREATE INDEX IF NOT EXISTS idx_visitor_events_visitor_received ON visitor_events(visitor_id,received_at DESC)");
 await pool.query("CREATE INDEX IF NOT EXISTS idx_referrals_referrer_created ON referrals(referrer_user_id,created_at DESC)");
 await pool.query("ALTER TABLE referrals ADD COLUMN IF NOT EXISTS points_awarded INTEGER NOT NULL DEFAULT 20 CHECK(points_awarded>=0)");
}
if(!cloudflareWorker)init().then(()=>app.listen(PORT,()=>console.log("DKP Structures running on port "+PORT+" with PostgreSQL"))).catch(e=>{console.error("PostgreSQL initialisation failed:",e);process.exit(1);});
if(!cloudflareWorker)process.on("SIGTERM",async()=>{await pool.end();process.exit(0);});
export async function withWorkerDatabaseClient(client,handler){
 try{
  return await databaseContext.run(client,handler);
 }finally{
  if(typeof client.end==="function"){
   try{await client.end();}
   catch(error){console.error("DKP PostgreSQL request client close failed:",error?.message||error);}
  }
 }
}
export async function withWorkerDatabase(connectionString,handler){
 const client=new Client({connectionString,connectionTimeoutMillis:10000});
 let connected=false;
 try{
  await client.connect();
  connected=true;
  // Keep one Hyperdrive client in AsyncLocalStorage for the complete
  // Fetch-to-Node adapter call, then close it so requests cannot leak
  // PostgreSQL connections and exhaust the Hyperdrive pool.
  return await withWorkerDatabaseClient(client,handler);
 }finally{
  // If connect() failed, still ask pg to release any partially opened resources.
  if(!connected)await client.end().catch(error=>console.error("DKP PostgreSQL connection cleanup failed:",error?.message||error));
 }
}
export { app, init, pool };
