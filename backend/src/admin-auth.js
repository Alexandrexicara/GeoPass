const crypto=require("crypto");
const COOKIE="geopass_admin_session";
function readCookie(req){const p=String(req.headers.cookie||"").split(";").map(x=>x.trim()).find(x=>x.startsWith(COOKIE+"="));return p?decodeURIComponent(p.slice(COOKIE.length+1)):"";}
function cookie(res,value,clear=false){const production=process.env.NODE_ENV==="production";const secure=production?"; Secure":"";const sameSite=production?"None":"Lax";res.setHeader("Set-Cookie",COOKIE+"="+(value||"")+"; HttpOnly; SameSite="+sameSite+"; Path=/; Max-Age="+(clear?"0":"43200")+secure);}
function newAdminCode(){return "GP-"+crypto.randomBytes(5).toString("hex").toUpperCase();}
function registerAdminAuth(app,pool,bcrypt){
 app.post("/api/v1/platform/register",async(req,res)=>{
  if(!pool)return res.status(503).json({error:"Banco de dados não configurado."});
  const {companyName,documentNumber,contactName,email,password}=req.body||{};
  const doc=String(documentNumber||"").replace(/\\D/g,"");
  if(!companyName||doc.length<8||!contactName||!/^\\S+@\\S+\\.\\S+$/.test(String(email||""))||String(password||"").length<12)return res.status(400).json({error:"Informe empresa, CNPJ/documento, responsável, e-mail e senha com pelo menos 12 caracteres."});
  const c=await pool.connect();
  try{
   await c.query("BEGIN");
   const code=newAdminCode(), hash=await bcrypt.hash(password,12);
   const org=await c.query("INSERT INTO geopass_organizations(company_name,document_number,contact_name,contact_email,admin_code) VALUES($1,$2,$3,LOWER($4),$5) RETURNING id,company_name,admin_code",[String(companyName).trim(),doc,String(contactName).trim(),String(email).trim(),code]);
   const admin=await c.query("INSERT INTO geopass_admin_users(name,email,password_hash,role,organization_id,admin_code) VALUES($1,LOWER($2),$3,'central',$4,$5) RETURNING id,name,email,role",[String(contactName).trim(),String(email).trim(),hash,org.rows[0].id,code]);
   await c.query("COMMIT");
   return res.status(201).json({ok:true,company:org.rows[0],admin:admin.rows[0],adminCode:code,message:"Empresa cadastrada. Código exclusivo do administrador central gerado automaticamente."});
  }catch(e){await c.query("ROLLBACK");if(e.code==="23505")return res.status(409).json({error:"Documento ou e-mail já cadastrado."});console.error(e);return res.status(500).json({error:"Falha ao cadastrar empresa."});}
  finally{c.release();}
 });
 app.post("/api/v1/admin/auth/login",async(req,res)=>{
  if(!pool)return res.status(503).json({error:"Banco de dados não configurado."});
  const {adminCode,email,password}=req.body||{};
  if(!adminCode||!email||!password)return res.status(400).json({error:"Informe código do administrador, e-mail e senha."});
  try{
   const r=await pool.query("SELECT a.id,a.name,a.email,a.password_hash,a.role,a.organization_id,o.company_name FROM geopass_admin_users a JOIN geopass_organizations o ON o.id=a.organization_id WHERE a.admin_code=$1 AND LOWER(a.email)=LOWER($2) AND a.active=TRUE AND o.active=TRUE",[String(adminCode).trim().toUpperCase(),String(email).trim()]);
   if(!r.rowCount||!(await bcrypt.compare(String(password),r.rows[0].password_hash)))return res.status(401).json({error:"Código, e-mail ou senha incorretos."});
   const token=crypto.randomBytes(32).toString("hex"),hash=crypto.createHash("sha256").update(token).digest("hex");
   await pool.query("INSERT INTO geopass_admin_sessions(admin_user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '12 hours')",[r.rows[0].id,hash]);
   cookie(res,encodeURIComponent(token));
   const {id,name,email:adminEmail,role,organization_id,company_name}=r.rows[0];
   res.json({ok:true,admin:{id,name,email:adminEmail,role,organizationId:organization_id,companyName:company_name}});
  }catch(e){console.error(e);res.status(500).json({error:"Falha ao realizar login."});}
 });
 app.post("/api/v1/admin/auth/logout",async(req,res)=>{const token=readCookie(req);if(pool&&token){const h=crypto.createHash("sha256").update(token).digest("hex");await pool.query("DELETE FROM geopass_admin_sessions WHERE token_hash=$1",[h]).catch(()=>{});}cookie(res,"",true);res.json({ok:true});});
 app.get("/api/v1/admin/auth/me",requireAdmin,(req,res)=>{const {id,name,email,role,stationIds,organizationId,adminCode,companyName}=req.admin;res.json({admin:{id,name,email,role,stationIds,organizationId,adminCode,companyName}});});
 app.get("/api/v1/admin/users",requireAdmin,requireCentral,async(req,res)=>{
  const r=await pool.query("SELECT a.id,a.name,a.email,a.role,a.active,COALESCE(array_agg(m.station_id) FILTER(WHERE m.station_id IS NOT NULL),'{}') AS station_ids FROM geopass_admin_users a LEFT JOIN geopass_admin_user_stations m ON m.admin_user_id=a.id WHERE a.organization_id=$1 GROUP BY a.id ORDER BY a.created_at DESC",[req.admin.organizationId]);res.json({admins:r.rows});
 });
 app.post("/api/v1/admin/users",requireAdmin,requireCentral,async(req,res)=>{
  const {name,email,password,stationIds}=req.body||{},ids=Array.isArray(stationIds)?[...new Set(stationIds.map(String))]:[];
  if(!name||!/^\\S+@\\S+\\.\\S+$/.test(String(email||""))||String(password||"").length<12||!ids.length)return res.status(400).json({error:"Informe nome, e-mail, senha com 12 caracteres e estações."});
  const c=await pool.connect();try{await c.query("BEGIN");const valid=await c.query("SELECT id FROM stations WHERE id=ANY($1::text[]) AND active=TRUE AND organization_id=$2",[ids,req.admin.organizationId]);if(valid.rowCount!==ids.length){await c.query("ROLLBACK");return res.status(400).json({error:"Estação inválida ou fora da empresa."});}
   const hash=await bcrypt.hash(password,12),r=await c.query("INSERT INTO geopass_admin_users(name,email,password_hash,role,organization_id,admin_code) VALUES($1,LOWER($2),$3,'station_admin',$4,$5) RETURNING id,name,email,role",[String(name).trim(),String(email).trim(),hash,req.admin.organizationId,req.admin.adminCode]);
   for(const id of ids)await c.query("INSERT INTO geopass_admin_user_stations(admin_user_id,station_id) VALUES($1,$2)",[r.rows[0].id,id]);await c.query("COMMIT");res.status(201).json({ok:true,admin:r.rows[0],stationIds:ids});
  }catch(e){await c.query("ROLLBACK");if(e.code==="23505")return res.status(409).json({error:"E-mail já cadastrado."});console.error(e);res.status(500).json({error:"Falha ao criar administrador."});}finally{c.release();}
 });
}
async function requireAdmin(req,res,next){
 const pool=req.app.locals.geopassPool;if(!pool)return res.status(503).json({error:"Banco de dados não configurado."});const token=readCookie(req);if(!token)return res.status(401).json({error:"Faça login para continuar."});
 try{const hash=crypto.createHash("sha256").update(token).digest("hex");const r=await pool.query("SELECT a.id,a.name,a.email,a.role,a.organization_id,a.admin_code,o.company_name FROM geopass_admin_sessions s JOIN geopass_admin_users a ON a.id=s.admin_user_id JOIN geopass_organizations o ON o.id=a.organization_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND a.active=TRUE AND o.active=TRUE",[hash]);if(!r.rowCount){cookie(res,"",true);return res.status(401).json({error:"Sessão expirada. Entre novamente."});}
 req.admin={...r.rows[0]};const assigned=await pool.query("SELECT station_id FROM geopass_admin_user_stations WHERE admin_user_id=$1",[req.admin.id]);req.admin.stationIds=assigned.rows.map(x=>x.station_id);if(req.admin.role==="station_admin"&&!req.admin.stationIds.length)return res.status(403).json({error:"Nenhuma estação atribuída a esta conta."});next();
 }catch(e){console.error(e);res.status(500).json({error:"Falha ao validar sessão."});}
}
function requireCentral(req,res,next){if(req.admin.role!=="central")return res.status(403).json({error:"Ação exclusiva do administrador central."});next();}
module.exports={registerAdminAuth,requireAdmin,requireCentral};
