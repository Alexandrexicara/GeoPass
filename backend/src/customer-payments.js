const crypto = require("crypto");

function bearer(req) {
  const value = String(req.headers.authorization || "");
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}
async function requireCustomer(req,res,next) {
  const pool=req.app.locals.geopassPool, token=bearer(req);
  if(!pool) return res.status(503).json({error:"Banco de dados não configurado."});
  if(!token) return res.status(401).json({error:"Entre na sua conta para acessar a carteira."});
  try {
    const tokenHash=crypto.createHash("sha256").update(token).digest("hex");
    const result=await pool.query(
      "SELECT u.id,u.full_name,u.email FROM geopass_customer_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()",
      [tokenHash]
    );
    if(!result.rowCount) return res.status(401).json({error:"Sessão expirada. Entre novamente."});
    req.customer=result.rows[0]; next();
  } catch(error) { console.error("[GeoPass customer auth]",error); return res.status(500).json({error:"Falha ao validar acesso."}); }
}
function registerCustomerPaymentRoutes(app,pool,bcrypt) {
  app.post("/api/v1/customer/login",async(req,res)=>{
    if(!pool)return res.status(503).json({error:"Banco de dados não configurado."});
    const email=String(req.body?.email||"").trim().toLowerCase(), password=String(req.body?.password||"");
    if(!email||!password)return res.status(400).json({error:"Informe e-mail e senha."});
    try {
      const user=await pool.query("SELECT id,full_name,email,password_hash FROM users WHERE LOWER(email)=LOWER($1)",[email]);
      if(!user.rowCount||!user.rows[0].password_hash||!(await bcrypt.compare(password,user.rows[0].password_hash)))
        return res.status(401).json({error:"E-mail ou senha incorretos."});
      const token=crypto.randomBytes(32).toString("hex");
      const tokenHash=crypto.createHash("sha256").update(token).digest("hex");
      await pool.query("INSERT INTO geopass_customer_sessions(user_id,token_hash,expires_at) VALUES($1,$2,NOW()+INTERVAL '30 days')",[user.rows[0].id,tokenHash]);
      return res.json({ok:true,token,customer:{id:user.rows[0].id,fullName:user.rows[0].full_name,email:user.rows[0].email}});
    } catch(error){console.error("[GeoPass customer login]",error);return res.status(500).json({error:"Não foi possível entrar."});}
  });

  app.get("/api/v1/customer/wallet",requireCustomer,async(req,res)=>{
    try {
      const [wallet,history]=await Promise.all([
        pool.query("SELECT balance_cents FROM wallets WHERE user_id=$1",[req.customer.id]),
        pool.query("SELECT id,transaction_type,amount_cents,balance_after_cents,description,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50",[req.customer.id])
      ]);
      return res.json({customer:{id:req.customer.id,fullName:req.customer.full_name,email:req.customer.email},
        balanceCents:wallet.rowCount?Number(wallet.rows[0].balance_cents):0,transactions:history.rows});
    } catch(error){console.error("[GeoPass wallet]",error);return res.status(500).json({error:"Não foi possível carregar a carteira."});}
  });

  app.post("/api/v1/payments/mercadopago/pix",requireCustomer,async(req,res)=>{
    const accessToken=process.env.MERCADOPAGO_ACCESS_TOKEN;
    if(!accessToken)return res.status(503).json({error:"Mercado Pago ainda não foi configurado no servidor."});
    const amountCents=Number(req.body?.amountCents);
    if(!Number.isSafeInteger(amountCents)||amountCents<100)
      return res.status(400).json({error:"Informe um valor de recarga de pelo menos R$ 1,00."});
    const apiBase=String(process.env.GEOPASS_API_URL||"").replace(/\/+$/,"");
    const frontend=String(process.env.GEOPASS_FRONTEND_URL||"").replace(/\/+$/,"");
    if(!apiBase||!frontend)return res.status(503).json({error:"Configure GEOPASS_API_URL e GEOPASS_FRONTEND_URL no Render."});
    let paymentId;
    try {
      const created=await pool.query(
        "INSERT INTO geopass_payments(user_id,amount_cents,currency_code,provider) VALUES($1,$2,'BRL','mercadopago') RETURNING id",
        [req.customer.id,amountCents]);
      paymentId=created.rows[0].id;
    } catch(error){console.error("[GeoPass Pix create]",error);return res.status(500).json({error:"Não foi possível iniciar a recarga Pix."});}
    try {
      // Checkout Pro usa a mesma integração já utilizada pelo cartão/boleto.
      // A lista dinâmica exclui todos os métodos exceto Pix e os tipos exceto transferência bancária.
      const methodsResponse=await fetch("https://api.mercadopago.com/v1/payment_methods",{
        headers:{"Authorization":"Bearer "+accessToken}
      });
      const methodsData=await methodsResponse.json();
      if(!methodsResponse.ok||!Array.isArray(methodsData))
        throw new Error("Não foi possível consultar os meios de pagamento do Mercado Pago.");
      const excludedMethods=methodsData.filter(method=>method.id!=="pix"&&method.id!=="account_money").map(method=>({id:method.id}));
      const excludedTypes=[...new Set(methodsData.map(method=>method.payment_type_id).filter(type=>type&&type!=="bank_transfer"&&type!=="account_money"))].map(id=>({id}));
      const preference={
        items:[{id:"geopass-wallet-credit",title:"Recarga GeoPass via Pix",quantity:1,currency_id:"BRL",unit_price:amountCents/100}],
        external_reference:String(paymentId),
        notification_url:apiBase+"/api/v1/payments/mercadopago/webhook",
        back_urls:{success:frontend+"/carteira.html?payment=return&purchase="+paymentId,
          pending:frontend+"/carteira.html?payment=pending&purchase="+paymentId,
          failure:frontend+"/carteira.html?payment=failure&purchase="+paymentId},
        auto_return:"approved",
        payment_methods:{excluded_payment_methods:excludedMethods,excluded_payment_types:excludedTypes},
        metadata:{geopass_payment_id:String(paymentId),geopass_user_id:req.customer.id}
      };
      const response=await fetch("https://api.mercadopago.com/checkout/preferences",{
        method:"POST",headers:{"Authorization":"Bearer "+accessToken,"Content-Type":"application/json"},
        body:JSON.stringify(preference)
      });
      const data=await response.json();
      if(!response.ok||!data.init_point){
        console.error("[GeoPass Mercado Pago Pix Checkout]",data);
        await pool.query("UPDATE geopass_payments SET status='REJECTED',updated_at=NOW() WHERE id=$1",[paymentId]);
        return res.status(502).json({error:data.message||"Mercado Pago não conseguiu abrir o checkout Pix."});
      }
      await pool.query("UPDATE geopass_payments SET preference_id=$1,checkout_url=$2,updated_at=NOW() WHERE id=$3",
        [data.id,data.init_point,paymentId]);
      return res.status(201).json({ok:true,purchaseId:paymentId,checkoutUrl:data.init_point});
    } catch(error){
      console.error("[GeoPass Mercado Pago Pix Checkout]",error);
      await pool.query("UPDATE geopass_payments SET status='REJECTED',updated_at=NOW() WHERE id=$1",[paymentId]).catch(()=>{});
      return res.status(502).json({error:error.message||"Falha ao abrir o checkout Pix do Mercado Pago."});
    }
  });

  app.post("/api/v1/payments/mercadopago/preference",requireCustomer,async(req,res)=>{
    const accessToken=process.env.MERCADOPAGO_ACCESS_TOKEN;
    if(!accessToken)return res.status(503).json({error:"Mercado Pago ainda não foi configurado no servidor."});
    const amountCents=Number(req.body?.amountCents);
    if(!Number.isSafeInteger(amountCents)||amountCents<100)
      return res.status(400).json({error:"Informe um valor de recarga de pelo menos R$ 1,00."});
    const currencyCode=String(req.body?.currencyCode||"BRL").toUpperCase();
    if(currencyCode!=="BRL")return res.status(400).json({error:"A carteira de teste aceita recargas em BRL."});
    const apiBase=String(process.env.GEOPASS_API_URL||"").replace(/\/+$/,"");
    const frontend=String(process.env.GEOPASS_FRONTEND_URL||"").replace(/\/+$/,"");
    if(!apiBase||!frontend)return res.status(503).json({error:"Configure GEOPASS_API_URL e GEOPASS_FRONTEND_URL no Render."});
    const client=await pool.connect();
    let paymentId;
    try {
      await client.query("BEGIN");
      const created=await client.query(
        "INSERT INTO geopass_payments(user_id,amount_cents,currency_code) VALUES($1,$2,$3) RETURNING id",
        [req.customer.id,amountCents,currencyCode]);
      paymentId=created.rows[0].id;
      await client.query("COMMIT");
    } catch(error){await client.query("ROLLBACK");console.error(error);return res.status(500).json({error:"Não foi possível iniciar a recarga."});}
    finally{client.release();}
    const preference={
      items:[{id:"geopass-wallet-credit",title:"Créditos GeoPass",quantity:1,currency_id:"BRL",unit_price:amountCents/100}],
      external_reference:paymentId,
      notification_url:apiBase+"/api/v1/payments/mercadopago/webhook",
      back_urls:{success:frontend+"/carteira.html?payment=return&purchase="+paymentId,
        pending:frontend+"/carteira.html?payment=pending&purchase="+paymentId,
        failure:frontend+"/carteira.html?payment=failure&purchase="+paymentId},
      auto_return:"approved",
      metadata:{geopass_payment_id:paymentId,geopass_user_id:req.customer.id}
    };
    try {
      const response=await fetch("https://api.mercadopago.com/checkout/preferences",{
        method:"POST",headers:{"Authorization":"Bearer "+accessToken,"Content-Type":"application/json"},
        body:JSON.stringify(preference)
      });
      const data=await response.json();
      if(!response.ok) {
        console.error("[GeoPass Mercado Pago preference]",data);
        await pool.query("UPDATE geopass_payments SET status='REJECTED',updated_at=NOW() WHERE id=$1",[paymentId]);
        return res.status(502).json({error:"Mercado Pago não conseguiu criar o checkout."});
      }
      await pool.query("UPDATE geopass_payments SET preference_id=$1,checkout_url=$2,updated_at=NOW() WHERE id=$3",
        [data.id,data.init_point,paymentId]);
      return res.status(201).json({ok:true,purchaseId:paymentId,checkoutUrl:data.init_point});
    } catch(error){console.error("[GeoPass Mercado Pago]",error);return res.status(502).json({error:"Falha ao conectar ao Mercado Pago."});}
  });

  app.get("/api/v1/payments/:purchaseId/status",requireCustomer,async(req,res)=>{
    try {
      const result=await pool.query("SELECT id,amount_cents,currency_code,status,paid_at,created_at FROM geopass_payments WHERE id=$1 AND user_id=$2",
        [req.params.purchaseId,req.customer.id]);
      if(!result.rowCount)return res.status(404).json({error:"Recarga não encontrada."});
      const p=result.rows[0];
      return res.json({purchaseId:p.id,amountCents:Number(p.amount_cents),currencyCode:String(p.currency_code).trim(),status:p.status,paidAt:p.paid_at});
    } catch(error){console.error(error);return res.status(500).json({error:"Não foi possível consultar a recarga."});}
  });

  app.post("/api/v1/payments/mercadopago/webhook",async(req,res)=>{
    const secret=process.env.MERCADOPAGO_WEBHOOK_SECRET;
    if(!secret)return res.status(503).json({error:"Webhook ainda não configurado."});
    const signature=String(req.headers["x-signature"]||"");
    const requestId=String(req.headers["x-request-id"]||"");
    const dataId=String(req.query["data.id"]||req.body?.data?.id||"").toLowerCase();
    const parts=Object.fromEntries(signature.split(",").map(part=>part.trim().split("=").map(x=>x.trim())));
    const ts=parts.ts, received=parts.v1;
    if(!ts||!received||!requestId||!dataId)return res.status(400).json({error:"Assinatura do webhook incompleta."});
    const manifest="id:"+dataId+";request-id:"+requestId+";ts:"+ts+";";
    const expected=crypto.createHmac("sha256",secret).update(manifest).digest("hex");
    const a=Buffer.from(expected),b=Buffer.from(received);
    if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.status(401).json({error:"Assinatura do Mercado Pago inválida."});
    const accessToken=process.env.MERCADOPAGO_ACCESS_TOKEN;
    if(!accessToken)return res.status(503).json({error:"Credencial do Mercado Pago não configurada."});
    try {
      const response=await fetch("https://api.mercadopago.com/v1/payments/"+encodeURIComponent(dataId),{
        headers:{"Authorization":"Bearer "+accessToken}
      });
      const payment=await response.json();
      if(!response.ok){console.error("[GeoPass Mercado Pago payment lookup]",payment);return res.status(502).json({error:"Não foi possível validar o pagamento."});}
      const paymentId=String(payment.id),externalReference=String(payment.external_reference||"");
      const client=await pool.connect();
      try {
        await client.query("BEGIN");
        const purchase=await client.query("SELECT * FROM geopass_payments WHERE id=$1 FOR UPDATE",[externalReference]);
        if(!purchase.rowCount){await client.query("ROLLBACK");return res.status(404).json({error:"Referência de recarga não encontrada."});}
        const p=purchase.rows[0];
        if(p.provider_payment_id&&String(p.provider_payment_id)!==paymentId){await client.query("ROLLBACK");return res.status(409).json({error:"Recarga já vinculada a outro pagamento."});}
        if(payment.currency_id!=="BRL"||Math.round(Number(payment.transaction_amount)*100)!==Number(p.amount_cents)){
          await client.query("ROLLBACK");return res.status(409).json({error:"Valor ou moeda do pagamento não confere com a recarga."});
        }
        if(payment.status==="approved"&&p.status!=="APPROVED"){
          const wallet=await client.query("SELECT balance_cents FROM wallets WHERE user_id=$1 FOR UPDATE",[p.user_id]);
          if(!wallet.rowCount){await client.query("ROLLBACK");return res.status(404).json({error:"Carteira não encontrada."});}
          const balanceAfter=Number(wallet.rows[0].balance_cents)+Number(p.amount_cents);
          await client.query("UPDATE wallets SET balance_cents=$1,updated_at=NOW() WHERE user_id=$2",[balanceAfter,p.user_id]);
          await client.query(
            "INSERT INTO wallet_transactions(user_id,event_id,provider_payment_id,transaction_type,amount_cents,balance_after_cents,description) VALUES($1,NULL,$2,'PAYMENT_CREDIT',$3,$4,'Recarga aprovada pelo Mercado Pago') ON CONFLICT DO NOTHING",
            [p.user_id,paymentId,p.amount_cents,balanceAfter]);
          await client.query("UPDATE geopass_payments SET status='APPROVED',provider_payment_id=$1,paid_at=NOW(),updated_at=NOW() WHERE id=$2",[paymentId,p.id]);
        } else if(payment.status==="rejected"||payment.status==="cancelled"){
          await client.query("UPDATE geopass_payments SET status=$1,provider_payment_id=$2,updated_at=NOW() WHERE id=$3 AND status='PENDING'",
            [payment.status==="rejected"?"REJECTED":"CANCELLED",paymentId,p.id]);
        } else if(p.status==="APPROVED"&&String(p.provider_payment_id)!==paymentId){
          await client.query("ROLLBACK");return res.status(409).json({error:"Pagamento já processado."});
        }
        await client.query("COMMIT");
        return res.status(200).json({ok:true});
      } catch(error){await client.query("ROLLBACK");throw error;}
      finally{client.release();}
    } catch(error){console.error("[GeoPass Mercado Pago webhook]",error);return res.status(500).json({error:"Falha ao processar confirmação de pagamento."});}
  });
}
module.exports={registerCustomerPaymentRoutes};
