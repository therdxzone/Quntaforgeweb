const express=require('express'),{Pool}=require('pg'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken'),multer=require('multer'),crypto=require('crypto'),path=require('path');
const E=process.env,app=express();
const db=new Pool({connectionString:E.DATABASE_URL,ssl:/localhost|127\.0\.0\.1/.test(E.DATABASE_URL||'')?false:{rejectUnauthorized:false}});
const q=(s,p)=>db.query(s,p).then(r=>r.rows);
const ah=f=>(a,b,c)=>f(a,b,c).catch(e=>{console.error(e);b.status(500).json({error:e.message})});
const BASE=(E.PUBLIC_URL||E.RENDER_EXTERNAL_URL||'http://localhost:3000').replace(/\/$/,'');
const up=multer({storage:multer.memoryStorage(),limits:{fileSize:5e6}});
app.use(express.json({limit:'8mb'}));

// ---------- mail (Resend HTTP API; Render free blocks SMTP) ----------
async function mail(to,subject,html){
  if(!E.RESEND_API_KEY){console.log('[mail skipped]',to,subject,html.replace(/<[^>]+>/g,' '));return false}
  const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+E.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:E.MAIL_FROM||'QuantaForge <onboarding@resend.dev>',to:[to],subject,html})});
  if(!r.ok)console.error('mail fail',await r.text());
  return r.ok;
}

// ---------- auth ----------
const tok=u=>jwt.sign({id:u.id,admin:u.is_admin},E.JWT_SECRET,{expiresIn:'7d'});
const auth=(req,res,next)=>{try{req.u=jwt.verify((req.headers.authorization||'').slice(7),E.JWT_SECRET);next()}catch{res.status(401).json({error:'Login required'})}};
const admin=(req,res,next)=>auth(req,res,()=>req.u.admin?next():res.status(403).json({error:'Admins only'}));

app.get('/api/health',(_,r)=>r.send('ok'));

app.post('/api/auth/signup',ah(async(req,res)=>{
  const email=(req.body.email||'').trim().toLowerCase(),pw=req.body.password||'';
  if(!/^\S+@\S+\.\S+$/.test(email)||pw.length<6)return res.status(400).json({error:'Valid email and 6+ char password required'});
  const [ex]=await q('SELECT * FROM users WHERE email=$1',[email]);
  if(ex&&ex.verified)return res.status(409).json({error:'Account exists, please login'});
  const vt=crypto.randomBytes(24).toString('hex'),h=await bcrypt.hash(pw,10),auto=!E.RESEND_API_KEY;
  if(ex)await q('UPDATE users SET pass=$2,vtoken=$3 WHERE id=$1',[ex.id,h,vt]);
  else await q('INSERT INTO users(email,pass,vtoken) VALUES($1,$2,$3)',[email,h,vt]);
  if(auto)await q('UPDATE users SET verified=true WHERE email=$1',[email]);
  else await mail(email,'Verify your QuantaForge account',`<p>Click to verify: <a href="${BASE}/api/auth/verify?token=${vt}">Verify email</a></p>`);
  res.json({verified:auto});
}));
app.get('/api/auth/verify',ah(async(req,res)=>{
  await q('UPDATE users SET verified=true,vtoken=NULL WHERE vtoken=$1',[req.query.token||'x']);
  res.redirect('/login?verified=1');
}));
app.post('/api/auth/login',ah(async(req,res)=>{
  const [u]=await q('SELECT * FROM users WHERE email=$1',[(req.body.email||'').trim().toLowerCase()]);
  if(!u||!(await bcrypt.compare(req.body.password||'',u.pass)))return res.status(401).json({error:'Wrong email or password'});
  if(!u.verified)return res.status(403).json({error:'Please verify your email first'});
  res.json({token:tok(u),user:{id:u.id,email:u.email,is_admin:u.is_admin}});
}));
app.get('/api/me',auth,ah(async(req,res)=>res.json((await q('SELECT id,email,is_admin FROM users WHERE id=$1',[req.u.id]))[0])));

// ---------- public ----------
app.get('/api/catalog',ah(async(_,res)=>res.json({
  categories:await q('SELECT * FROM categories ORDER BY id'),
  locations:await q('SELECT * FROM locations ORDER BY id'),
  plans:await q('SELECT * FROM plans WHERE active ORDER BY price')})));
app.get('/api/settings',ah(async(_,res)=>{
  const o={};(await q('SELECT * FROM settings')).forEach(r=>o[r.key]=r.value);delete o.ptero_key;delete o.discord_bot_token;delete o.discord_webhook_url;delete o.discord_relay_url;delete o.discord_relay_secret;res.json(o)}));

// ---------- Discord order alerts (token + channel set in Admin > Settings) ----------
async function notify(title,fields,color=0x00A3FF){
  try{
    const o={};(await q('SELECT * FROM settings')).forEach(r=>o[r.key]=r.value);
    const tk=(o.discord_bot_token||'').trim().replace(/^Bot\s+/i,''),ch=(o.discord_channel_id||'').trim();
    const wh=(o.discord_webhook_url||'').trim(),relay=(o.discord_relay_url||'').trim().replace(/\/$/,'');
    if(!relay&&!wh&&(!tk||!ch))return 'Set a Relay URL, a Webhook URL, or Bot token + Channel ID';
    const body=JSON.stringify({embeds:[{title,color,url:BASE+'/admin',fields:fields.map(f=>({...f,value:String(f.value||'—').slice(0,1000)})),timestamp:new Date().toISOString(),footer:{text:'QuantaForge · open Admin > Payments'}}]});
    if(relay){
      const rr=await fetch(relay+'/notify',{method:'POST',headers:{'Content-Type':'application/json','X-Secret':(o.discord_relay_secret||'').trim()},body,signal:AbortSignal.timeout(10000)});
      if(rr.ok)return null;
      return 'Relay said '+rr.status+': '+(await rr.text()).slice(0,150);
    }
    const r=await fetch(wh||`https://discord.com/api/v10/channels/${ch}/messages`,{method:'POST',headers:{...(wh?{}:{Authorization:'Bot '+tk}),'Content-Type':'application/json'},body});
    if(r.ok)return null;
    const t=await r.text();console.error('discord fail',r.status,t.slice(0,200));
    if(/^\s*</.test(t))return 'Discord is blocking this server\'s IP (Cloudflare '+r.status+'). Render shared IPs get blocked sometimes. Try again later, or redeploy (Clear build cache & deploy) to get a new IP.';
    return 'Discord said '+r.status+': '+(r.status===401?'invalid bot token':r.status===403?'bot lacks permission in that channel':r.status===404?'channel not found or bot not in that server':t.slice(0,120));
  }catch(e){console.error('discord',e.message);return e.message}
}
async function alertOrder(title,color,id,extra=[]){
  const [o]=await q('SELECT o.*,u.email uemail FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=$1',[id]);
  if(!o)return;
  const f=[{name:'Type',value:o.kind==='vps'?'🖥️ VPS':'🎮 Minecraft',inline:true},{name:'Plan',value:o.plan_name,inline:true},{name:'Amount',value:'₹'+o.amount,inline:true},
    {name:'Order ref',value:o.ref,inline:true},{name:'Customer',value:o.uemail,inline:true}];
  if(o.kind==='vps')f.push({name:'Processor',value:o.location_name,inline:true},{name:'OS',value:o.note,inline:true},{name:'Send details to',value:o.panel_email,inline:true});
  else f.push({name:'Location',value:o.location_name,inline:true},{name:'Panel Gmail',value:o.panel_email,inline:true},{name:'Has panel?',value:o.has_panel?'Yes':'No, create new',inline:true});
  if(o.coupon)f.push({name:'Coupon',value:`${o.coupon} (₹${o.amount} from ₹${o.base_amount})`,inline:true});
  await notify(title,[...f,...extra],color);
}
const alert_=(...a)=>alertOrder(...a).catch(e=>console.error('alert',e.message));

// ---------- VPS hosting ----------
const VPS_CPU={intel:'Intel Xeon Platinum 8269CY',amd:'AMD EPYC 7373X'};
const esc=t=>String(t).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
app.get('/api/vps',ah(async(_,res)=>res.json({models:VPS_CPU,plans:await q('SELECT * FROM vps_plans WHERE active ORDER BY price')})));
app.post('/api/orders/vps',auth,ah(async(req,res)=>{
  const [p]=await q('SELECT * FROM vps_plans WHERE id=$1 AND active',[req.body.plan_id]);
  if(!p)return res.status(404).json({error:'Plan not found'});
  const em=(req.body.email||'').trim().toLowerCase();
  if(!/^\S+@\S+\.\S+$/.test(em))return res.status(400).json({error:'Enter a valid email for VPS details'});
  const os=String(req.body.os||'').slice(0,60),ref='QF'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const [o]=await q(`INSERT INTO orders(ref,user_id,plan_name,amount,base_amount,ram_mb,cpu_pct,disk_mb,location_name,kind,note,vps_plan_id,panel_email)
    VALUES($1,$2,$3,$4,$4,$5,$6,$7,$8,'vps',$9,$10,$11) RETURNING id`,[ref,req.u.id,p.name,p.price,p.ram_gb*1024,p.cpus*100,p.disk_gb*1024,VPS_CPU[p.cpu_type]||p.cpu_type,os,p.id,em]);
  res.json(o);alert_('🆕 New VPS order',0x00A3FF,o.id);
}));
async function vpsDone(o,details){
  const d=String(details||'').trim().slice(0,1000);
  if(d){const to=o.panel_email||(await q('SELECT email FROM users WHERE id=$1',[o.user_id]))[0].email;
    mail(to,'Your QuantaForge VPS is ready!',`<h3>Your ${esc(o.plan_name)} VPS is ready</h3><pre>${esc(d)}</pre>`).catch(()=>{})}
  return {vps:true,manual:true,details:d};
}

// ---------- user orders ----------
app.post('/api/orders',auth,ah(async(req,res)=>{
  const b=req.body,has=!!b.has_panel,pe=(b.panel_email||'').trim().toLowerCase(),pp=b.panel_pass||'';
  if(!/^\S+@\S+\.\S+$/.test(pe))return res.status(400).json({error:'Enter a valid panel Gmail'});
  if(!has&&pp.length<6)return res.status(400).json({error:'Panel password must be 6+ characters'});
  const [p]=await q('SELECT p.*,l.name lname,l.ptero_location_id FROM plans p JOIN locations l ON l.id=p.location_id WHERE p.id=$1 AND p.active',[b.plan_id]);
  if(!p)return res.status(404).json({error:'Plan not found'});
  const ref='QF'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const [o]=await q(`INSERT INTO orders(ref,user_id,plan_id,plan_name,amount,ram_mb,cpu_pct,disk_mb,location_name,ptero_location_id,has_panel,panel_email,panel_pass,base_amount)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,[ref,req.u.id,p.id,p.name,p.price,p.ram_mb,p.cpu_pct,p.disk_mb,p.lname,p.ptero_location_id,has,pe,has?null:pp,p.price]);
  res.json(o);alert_('🆕 New Minecraft order',0x00A3FF,o.id);
}));
const OCOLS='id,ref,plan_name,amount,status,utr,server_info,location_name,created_at,ram_mb,cpu_pct,disk_mb,base_amount,coupon,kind,note,panel_email';
app.get('/api/orders/mine',auth,ah(async(req,res)=>res.json(await q(`SELECT ${OCOLS} FROM orders WHERE user_id=$1 ORDER BY id DESC`,[req.u.id]))));
app.get('/api/orders/:id',auth,ah(async(req,res)=>{
  const [o]=await q(`SELECT ${OCOLS} FROM orders WHERE id=$1 AND user_id=$2`,[req.params.id,req.u.id]);
  o?res.json(o):res.status(404).json({error:'Not found'})}));
app.post('/api/orders/:id/proof',auth,up.single('proof'),ah(async(req,res)=>{
  if(!req.file||!/^image\//.test(req.file.mimetype))return res.status(400).json({error:'Upload a screenshot image'});
  const utr=(req.body.utr||'').trim();
  if(utr&&(await q("SELECT 1 FROM orders WHERE utr=$1 AND status='active' AND id<>$2",[utr,req.params.id])).length)return res.status(409).json({error:'This UTR was already used on another order'});
  const r=await q(`UPDATE orders SET proof=$2,proof_type=$3,utr=$4,status='pending_review' WHERE id=$1 AND user_id=$5 AND status IN ('awaiting_payment','rejected') RETURNING id`,
    [req.params.id,req.file.buffer,req.file.mimetype,(req.body.utr||'').slice(0,40),req.u.id]);
  if(!r.length)return res.status(409).json({error:'Order not awaiting payment'});
  res.json({ok:true});
  const dup=utr&&(await q('SELECT 1 FROM orders WHERE utr=$1 AND id<>$2',[utr,r[0].id])).length;
  alert_('💰 Payment proof submitted – needs approval',0xF59E0B,r[0].id,[{name:'UTR',value:utr||'not given',inline:true},...(dup?[{name:'⚠️ Warning',value:'This UTR was used on another order!'}]:[])]);
}));

app.post('/api/orders/:id/coupon',auth,ah(async(req,res)=>{
  const code=(req.body.code||'').trim().toUpperCase();
  const [o]=await q(`SELECT * FROM orders WHERE id=$1 AND user_id=$2 AND status IN ('awaiting_payment','rejected')`,[req.params.id,req.u.id]);
  if(!o)return res.status(404).json({error:'Order not found'});
  const base=o.base_amount||o.amount;
  if(!code){await q('UPDATE orders SET amount=$2,coupon=NULL WHERE id=$1',[o.id,base]);return res.json({ok:true})}
  const [c]=await q('SELECT * FROM coupons WHERE UPPER(code)=$1 AND active AND (max_uses IS NULL OR used<max_uses)',[code]);
  if(!c)return res.status(400).json({error:'Invalid or expired coupon'});
  await q('UPDATE orders SET amount=$2,coupon=$3 WHERE id=$1',[o.id,Math.max(1,Math.round(base*(100-c.percent)/100)),code]);
  res.json({ok:true});
}));

// ---------- pterodactyl (settings in Admin override env vars) ----------
const cfg=async()=>{const o={};(await q('SELECT * FROM settings')).forEach(r=>o[r.key]=r.value);
  return {url:(o.panel_url||E.PTERO_URL||'').replace(/\/$/,''),key:o.ptero_key||E.PTERO_API_KEY,nest:o.ptero_nest||E.PTERO_NEST_ID,egg:o.ptero_egg||E.PTERO_EGG_ID}};
async function P(c,method,p,body){
  const r=await fetch(c.url+'/api/application'+p,{method,headers:{Authorization:'Bearer '+c.key,'Content-Type':'application/json',Accept:'application/json'},body:body?JSON.stringify(body):undefined});
  const t=await r.text();let j={};try{j=JSON.parse(t)}catch{}
  if(!r.ok)throw new Error(j.errors?.[0]?.detail||r.status+' '+t.slice(0,200));
  return j;
}
async function provision(o){
  const c=await cfg();
  if(!c.url||!c.key||!c.nest||!c.egg)throw new Error('Set Panel link, API key, Nest ID and Egg ID in Admin > Settings');
  if(!o.ptero_location_id)throw new Error('Set Pterodactyl Location ID for this location in Admin > Plans');
  const pe=o.panel_email;
  let password=null,found=(await P(c,'GET','/users?filter[email]='+encodeURIComponent(pe))).data[0];
  if(!found){
    password=o.panel_pass||crypto.randomBytes(6).toString('base64url');
    const uname=pe.split('@')[0].replace(/[^a-z0-9]/gi,'').slice(0,12).toLowerCase()+crypto.randomInt(100,999);
    found=await P(c,'POST','/users',{email:pe,username:uname,first_name:'QF',last_name:'User',password});
  }
  const egg=(await P(c,'GET',`/nests/${c.nest}/eggs/${c.egg}?include=variables`)).attributes;
  const env={};(egg.relationships?.variables?.data||[]).forEach(v=>env[v.attributes.env_variable]=v.attributes.default_value);
  Object.assign(env,JSON.parse(E.PTERO_EGG_ENV||'{}'));
  const s=await P(c,'POST','/servers',{name:`${o.plan_name}-${o.ref}`,user:found.attributes.id,egg:+c.egg,docker_image:egg.docker_image,startup:egg.startup,environment:env,
    limits:{memory:o.ram_mb,swap:0,disk:o.disk_mb,io:500,cpu:o.cpu_pct},feature_limits:{databases:1,backups:2,allocations:1},
    deploy:{locations:[o.ptero_location_id],dedicated_ip:false,port_range:[]},start_on_completion:true});
  const info={server_id:s.attributes.identifier,panel_url:c.url,email:pe,password};
  mail(pe,'Your QuantaForge server is ready!',`<h3>Your ${o.plan_name} server is live</h3><p>Panel: <a href="${c.url}">${c.url}</a><br>Email: ${pe}<br>Password: ${password||'(your existing panel password)'}<br>Server ID: ${info.server_id}<br>Location: ${o.location_name}</p>`).catch(()=>{});
  return info;
}

// ---------- admin ----------
app.get('/api/admin/stats',admin,ah(async(_,res)=>res.json((await q(`SELECT COALESCE(SUM(amount) FILTER (WHERE status='active'),0)::int sales,COUNT(*) FILTER (WHERE status='active')::int active,COUNT(*) FILTER (WHERE status='pending_review')::int pending FROM orders`))[0])));
app.get('/api/admin/orders',admin,ah(async(_,res)=>res.json(await q(`SELECT o.id,o.ref,o.plan_name,o.location_name,o.amount,o.status,o.utr,o.created_at,o.has_panel,o.panel_email,o.panel_pass,o.coupon,o.base_amount,o.kind,o.note,o.server_info,(COALESCE(o.utr,'')<>'' AND EXISTS(SELECT 1 FROM orders x WHERE x.utr=o.utr AND x.id<>o.id)) dup,(o.proof IS NOT NULL) has_proof,u.email FROM orders o JOIN users u ON u.id=o.user_id ORDER BY (o.status='pending_review') DESC,o.id DESC LIMIT 200`))));
app.get('/api/admin/orders/:id/proof',admin,ah(async(req,res)=>{
  const [o]=await q('SELECT proof,proof_type FROM orders WHERE id=$1',[req.params.id]);
  if(!o||!o.proof)return res.sendStatus(404);res.type(o.proof_type).send(o.proof)}));
app.post('/api/admin/orders/:id/approve',admin,ah(async(req,res)=>{
  const [o]=await q(`UPDATE orders SET status='provisioning' WHERE id=$1 AND status='pending_review' RETURNING *`,[req.params.id]); // idempotent lock
  if(!o)return res.status(409).json({error:'Order is not pending review'});
  try{
    const info=o.kind==='vps'?await vpsDone(o,req.body&&req.body.details):req.query.manual==='1'?{panel_url:(await cfg()).url,email:o.panel_email,password:null,manual:true}:await provision(o);
    await q(`UPDATE orders SET status='active',server_info=$2 WHERE id=$1`,[o.id,info]);
    if(o.coupon)await q('UPDATE coupons SET used=used+1 WHERE UPPER(code)=$1',[o.coupon]);
    res.json({ok:true});alert_('✅ Order approved',0x22C55E,o.id);
  }catch(e){
    await q(`UPDATE orders SET status='pending_review' WHERE id=$1`,[o.id]);
    res.status(502).json({error:'Provisioning failed: '+e.message});
  }
}));
app.post('/api/admin/orders/:id/reject',admin,ah(async(req,res)=>{
  const r=await q(`UPDATE orders SET status='rejected' WHERE id=$1 AND status='pending_review' RETURNING user_id,ref`,[req.params.id]);
  if(!r.length)return res.status(409).json({error:'Order is not pending review'});
  const [u]=await q('SELECT email FROM users WHERE id=$1',[r[0].user_id]);
  alert_('❌ Payment rejected',0xEF4444,+req.params.id);
  mail(u.email,'Payment rejected',`<p>Your payment for order ${r[0].ref} could not be verified. Please re-upload a clear screenshot from your Orders page.</p>`).catch(()=>{});
  res.json({ok:true});
}));
app.post('/api/admin/orders/:id/details',admin,ah(async(req,res)=>{
  const r=await q(`UPDATE orders SET server_info=COALESCE(server_info,'{}'::jsonb)||jsonb_build_object('details',$2::text) WHERE id=$1 AND kind='vps' AND status='active' RETURNING id`,[req.params.id,String(req.body.details||'').trim().slice(0,1000)]);
  r.length?res.json({ok:true}):res.status(409).json({error:'Not an active VPS order'});
}));
app.post('/api/admin/discord-test',admin,ah(async(_,res)=>{
  const e=await notify('✅ Test alert',[{name:'Status',value:'QuantaForge order alerts are connected'}],0x22C55E);
  e?res.status(400).json({error:e}):res.json({ok:true});
}));
app.get('/api/admin/vps_plans',admin,ah(async(_,res)=>res.json(await q('SELECT * FROM vps_plans ORDER BY cpu_type,price'))));
app.get('/api/admin/plans',admin,ah(async(_,res)=>res.json(await q('SELECT * FROM plans ORDER BY id'))));

app.get('/api/admin/coupons',admin,ah(async(_,res)=>res.json(await q('SELECT * FROM coupons ORDER BY id'))));
const T={coupons:['code','percent','max_uses','active'],categories:['name'],locations:['name','hardware','ptero_location_id','flag'],plans:['category_id','location_id','name','ram_mb','cpu_pct','disk_mb','ddos','price','active'],vps_plans:['cpu_type','name','cpus','ram_gb','disk_gb','price','active']};
for(const [t,c] of Object.entries(T)){
  app.post(`/api/admin/${t}`,admin,ah(async(req,res)=>res.json((await q(`INSERT INTO ${t}(${c}) VALUES(${c.map((_,i)=>'$'+(i+1))}) RETURNING *`,c.map(k=>req.body[k])))[0])));
  app.put(`/api/admin/${t}/:id`,admin,ah(async(req,res)=>res.json((await q(`UPDATE ${t} SET ${c.map((k,i)=>k+'=$'+(i+2))} WHERE id=$1 RETURNING *`,[req.params.id,...c.map(k=>req.body[k])]))[0])));
  app.delete(`/api/admin/${t}/:id`,admin,ah(async(req,res)=>{await q(`DELETE FROM ${t} WHERE id=$1`,[req.params.id]);res.json({ok:true})}));
}
app.get('/api/admin/settings',admin,ah(async(_,res)=>{
  const o={};(await q('SELECT * FROM settings')).forEach(r=>o[r.key]=r.value);res.json(o)}));
app.put('/api/admin/settings',admin,ah(async(req,res)=>{
  for(const k of ['upi_id','upi_name','support_url','fallback_qr','panel_url','ptero_key','ptero_nest','ptero_egg','announce','logo','hero_img','discord','youtube','instagram','whatsapp','discord_bot_token','discord_channel_id','discord_webhook_url','discord_relay_url','discord_relay_secret'])
    if(k in req.body)await q('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',[k,String(req.body[k]||'')]);
  res.json({ok:true})}));

// ---------- frontend ----------
const dist=path.join(__dirname,'dist');
app.use(express.static(dist));
app.get('*',(_,res)=>res.sendFile(path.join(dist,'index.html')));

// ---------- boot ----------
(async()=>{
  await q(`
  CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,pass TEXT NOT NULL,verified BOOLEAN DEFAULT false,vtoken TEXT,is_admin BOOLEAN DEFAULT false,created_at TIMESTAMPTZ DEFAULT now());
  CREATE TABLE IF NOT EXISTS categories(id SERIAL PRIMARY KEY,name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS locations(id SERIAL PRIMARY KEY,name TEXT NOT NULL,hardware TEXT,ptero_location_id INT);
  CREATE TABLE IF NOT EXISTS plans(id SERIAL PRIMARY KEY,category_id INT REFERENCES categories ON DELETE CASCADE,location_id INT REFERENCES locations ON DELETE CASCADE,name TEXT NOT NULL,ram_mb INT,cpu_pct INT,disk_mb INT,ddos BOOLEAN DEFAULT true,price INT NOT NULL,active BOOLEAN DEFAULT true);
  CREATE TABLE IF NOT EXISTS orders(id SERIAL PRIMARY KEY,ref TEXT UNIQUE,user_id INT REFERENCES users,plan_id INT REFERENCES plans ON DELETE SET NULL,plan_name TEXT,amount INT,ram_mb INT,cpu_pct INT,disk_mb INT,location_name TEXT,ptero_location_id INT,status TEXT DEFAULT 'awaiting_payment',utr TEXT,proof BYTEA,proof_type TEXT,server_info JSONB,created_at TIMESTAMPTZ DEFAULT now());
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS has_panel BOOLEAN,ADD COLUMN IF NOT EXISTS panel_email TEXT,ADD COLUMN IF NOT EXISTS panel_pass TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS base_amount INT,ADD COLUMN IF NOT EXISTS coupon TEXT;
  ALTER TABLE locations ADD COLUMN IF NOT EXISTS flag TEXT;
  CREATE TABLE IF NOT EXISTS vps_plans(id SERIAL PRIMARY KEY,cpu_type TEXT NOT NULL,name TEXT NOT NULL,cpus INT,ram_gb INT,disk_gb INT,price INT NOT NULL,active BOOLEAN DEFAULT true);
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT 'mc',ADD COLUMN IF NOT EXISTS note TEXT,ADD COLUMN IF NOT EXISTS vps_plan_id INT;
  CREATE TABLE IF NOT EXISTS coupons(id SERIAL PRIMARY KEY,code TEXT UNIQUE NOT NULL,percent INT NOT NULL,max_uses INT,used INT DEFAULT 0,active BOOLEAN DEFAULT true);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
  INSERT INTO settings VALUES('upi_id',''),('upi_name','QuantaForge'),('support_url','') ON CONFLICT DO NOTHING;`);
  if(E.ADMIN_EMAIL&&E.ADMIN_PASSWORD)
    await q(`INSERT INTO users(email,pass,verified,is_admin) VALUES($1,$2,true,true) ON CONFLICT(email) DO UPDATE SET is_admin=true,verified=true,pass=$2`,[E.ADMIN_EMAIL.toLowerCase(),await bcrypt.hash(E.ADMIN_PASSWORD,10)]);
  if(!(await q('SELECT 1 FROM categories LIMIT 1')).length){
    const cats=[];for(const n of['Budget','Standard','Premium'])cats.push((await q('INSERT INTO categories(name) VALUES($1) RETURNING id',[n]))[0].id);
    for(const [n,h,pl] of [['India','AMD EPYC',1],['Singapore','AMD EPYC',2],['Dubai','AMD Ryzen',3]]){
      const lid=(await q('INSERT INTO locations(name,hardware,ptero_location_id) VALUES($1,$2,$3) RETURNING id',[n,h,pl]))[0].id;
      for(const [ci,name,ram,cpu,disk,price] of [[0,'Dirt',1024,100,5120,20],[0,'Coal',2048,150,10240,40],[1,'Redstone',4096,200,20480,80],[2,'Diamond',8192,300,40960,150]])
        await q('INSERT INTO plans(category_id,location_id,name,ram_mb,cpu_pct,disk_mb,price) VALUES($1,$2,$3,$4,$5,$6,$7)',[cats[ci],lid,name,ram,cpu,disk,price]);
    }
  }
  if(!(await q('SELECT 1 FROM vps_plans LIMIT 1')).length){
    const seed={
      intel:[['Nano',1,1,15,182],['Micro',1,2,25,248],['Mini',2,4,30,348],['Plus',3,6,40,558],['Boost',4,8,60,675],['Rise',4,10,70,789],['Titan',4,16,80,1039],['Vertex',6,18,90,1278],['Forge',6,24,100,1386],['Atlas',8,32,140,1598],['Colossus',8,64,160,2399],['Olympus',10,64,200,2589]],
      amd:[['Ember',1,1,15,195],['Blaze',1,2,25,278],['Flare',2,4,30,379],['Comet',3,6,40,539],['Nova',4,8,60,789],['Orbit',4,10,70,997],['Quasar',4,16,80,1189],['Pulsar',6,18,90,1359],['Zenith',6,24,100,1599],['Galaxy',8,32,140,1997],['Eclipse',8,64,160,2689]]};
    for(const [t,L] of Object.entries(seed))for(const [n,c,r,d,pr] of L)
      await q('INSERT INTO vps_plans(cpu_type,name,cpus,ram_gb,disk_gb,price) VALUES($1,$2,$3,$4,$5,$6)',[t,n,c,r,d,pr]);
  }
  await q(`UPDATE locations SET flag=CASE name WHEN 'India' THEN '🇮🇳' WHEN 'Singapore' THEN '🇸🇬' WHEN 'Dubai' THEN '🇦🇪' END WHERE flag IS NULL`);
  app.listen(E.PORT||3000,()=>console.log('QuantaForge on',E.PORT||3000));
})().catch(e=>{console.error(e);process.exit(1)});
