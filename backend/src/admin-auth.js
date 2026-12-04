const crypto = require("crypto");

const COOKIE = "geopass_admin_session";
function readCookie(req) {
  const item = String(req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith(COOKIE + "="));
  return item ? decodeURIComponent(item.slice(COOKIE.length + 1)) : "";
}
function cookie(res, value, clear = false) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", COOKIE + "=" + (value || "") + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + (clear ? "0" : "43200") + secure);
}
function registerAdminAuth(app, pool, bcrypt) {
  app.post("/api/v1/admin/auth/bootstrap", async (req,res) => {
    if (!pool) return res.status(503).json({error:"Banco de dados não configurado."});
    const {setupCode,name,email,password}=req.body||{};
    const expected=String(process.env.ADMIN_BOOTSTRAP_TOKEN||"");
    const a=Buffer.from(expected), b=Buffer.from(String(setupCode||""));
    if(!expected) return res.status(503).json({error:"Configuração inicial não habilitada."});
    if(a.length!==b.length || !crypto.timingSafeEqual(a,b)) return res.status(401).json({error:"Código inicial inválido."});
    if(!name || !/^\S+@\S+\.\S+$/.test(String(email||"")) || String(password||"").length<12) return res.status(400).json({error:"Informe nome, e-mail válido e senha com pelo menos 12 caracteres."});
    const c=await pool.connect();
    try {
      await c.query("BEGIN");
      const n=await c.query("SELECT COUNT(*)::int AS total FROM geopass_admin_users");
      if(n.rows[0].total){await c.query("ROLLBACK");return res.status(409).json({error:"Administrador central inicial já criado."});}
      const hash=await bcrypt.hash(password,12);
      const r=await c.query("INSERT INTO geopass_admin_users(name,email,password_hash,role) VALUES($1,LOWER($2),$3,'central') RETURNING id,name,email,role",[String(name).trim(),String(email).trim(),hash]);
      await c.query("COMMIT");
      res.status(201).json({ok:true,admin:r.rows[0],message:"Administrador central criado. Entre com e-mail e senha."});
    } catch(e){await c.query("ROLLBACK");if(e.code==="23505")return res.status(409).json({error:"E-mail já cadastrado."});console.error(e);res.status(500).json({error:"Falha ao criar administrador central."});}
    finally{c.release();}
  });
  app.post("/api/v1/admin/auth/login",async(req,res)=>{
    if(!pool)return res.status(503).json({error:"Banco de dados não configurado."});
    const {email,password}=req.body||{};
    if(!email||!password)return res.status(400).json({error:"Informe e-mail e senha."});
    try{
      const r=await pool.query("SELECT id,name,email,password_hash,role FROM geopass_admin_users WHERE LOWER(email)=LOWER($1) AND active=TRUE",[String(email).trim()]);
      if(!r.rowCount||!(await bcrypt.compare(String(password),r.rows[0].password_hash)))return res.status(401).json({error:"E-mail ou senha incorretos."});
      const token=crypto.randomBytes(32).toString("hex"), hash=crypto.createHash("sha256").update(token).digest("hex");
      await pool.query("INSERT INTO geopass_admin_sessions(admin_user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '12 hours')",[r.rows[0].id,hash]);
      cookie(res,encodeURIComponent(token));
      const {id,name,email:adminEmail,role}=r.rows[0];
      res.json({ok:true,admin:{id,name,email:adminEmail,role}});
    }catch(e){console.error(e);res.status(500).json({error:"Falha ao realizar login."});}
  });
  app.post("/api/v1/admin/auth/logout",async(req,res)=>{
    const token=readCookie(req);
    if(pool&&token){const hash=crypto.createHash("sha256").update(token).digest("hex");await pool.query("DELETE FROM geopass_admin_sessions WHERE token_hash=$1",[hash]).catch(()=>{});}
    cookie(res,"",true);res.json({ok:true});
  });
  app.get("/api/v1/admin/auth/me",requireAdmin,(req,res)=>{
    const {id,name,email,role,stationIds}=req.admin;res.json({admin:{id,name,email,role,stationIds}});
  });
  app.get("/api/v1/admin/users",requireAdmin,requireCentral,async(req,res)=>{
    const r=await pool.query("SELECT a.id,a.name,a.email,a.role,a.active,COALESCE(array_agg(m.station_id) FILTER(WHERE m.station_id IS NOT NULL),'{}') AS station_ids FROM geopass_admin_users a LEFT JOIN geopass_admin_user_stations m ON m.admin_user_id=a.id GROUP BY a.id ORDER BY a.created_at DESC");
    res.json({admins:r.rows});
  });
  app.post("/api/v1/admin/users",requireAdmin,requireCentral,async(req,res)=>{
    const {name,email,password,stationIds}=req.body||{}, ids=Array.isArray(stationIds)?[...new Set(stationIds.map(String))]:[];
    if(!name||!/^\S+@\S+\.\S+$/.test(String(email||""))||String(password||"").length<12||!ids.length)return res.status(400).json({error:"Informe nome, e-mail, senha com 12 caracteres e estações."});
    const c=await pool.connect();
    try{
      await c.query("BEGIN");
      const valid=await c.query("SELECT id FROM stations WHERE id=ANY($1::text[]) AND active=TRUE",[ids]);
      if(valid.rowCount!==ids.length){await c.query("ROLLBACK");return res.status(400).json({error:"Estação inválida ou inativa."});}
      const hash=await bcrypt.hash(password,12);
      const r=await c.query("INSERT INTO geopass_admin_users(name,email,password_hash,role) VALUES($1,LOWER($2),$3,'station_admin') RETURNING id,name,email,role",[String(name).trim(),String(email).trim(),hash]);
      for(const id of ids)await c.query("INSERT INTO geopass_admin_user_stations(admin_user_id,station_id) VALUES($1,$2)",[r.rows[0].id,id]);
      await c.query("COMMIT");res.status(201).json({ok:true,admin:r.rows[0],stationIds:ids});
    }catch(e){await c.query("ROLLBACK");if(e.code==="23505")return res.status(409).json({error:"E-mail já cadastrado."});console.error(e);res.status(500).json({error:"Falha ao criar administrador."});}
    finally{c.release();}
  });
}
async function requireAdmin(req,res,next){
  if(!req.app.locals.geopassPool)return res.status(503).json({error:"Banco de dados não configurado."});
  const pool=req.app.locals.geopassPool, token=readCookie(req);
  if(!token)return res.status(401).json({error:"Faça login para continuar."});
  try{
    const hash=crypto.createHash("sha256").update(token).digest("hex");
    const r=await pool.query("SELECT a.id,a.name,a.email,a.role FROM geopass_admin_sessions s JOIN geopass_admin_users a ON a.id=s.admin_user_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND a.active=TRUE",[hash]);
    if(!r.rowCount){cookie(res,"",true);return res.status(401).json({error:"Sessão expirada. Entre novamente."});}
    req.admin=r.rows[0];
    const assigned=await pool.query("SELECT station_id FROM geopass_admin_user_stations WHERE admin_user_id=$1",[req.admin.id]);
    req.admin.stationIds=assigned.rows.map(x=>x.station_id);
    if(req.admin.role==="station_admin"&&!req.admin.stationIds.length)return res.status(403).json({error:"Nenhuma estação atribuída a esta conta."});
    next();
  }catch(e){console.error(e);res.status(500).json({error:"Falha ao validar sessão."});}
}
function requireCentral(req,res,next){if(req.admin.role!=="central")return res.status(403).json({error:"Ação exclusiva do administrador central."});next();}
module.exports={registerAdminAuth,requireAdmin,requireCentral};
