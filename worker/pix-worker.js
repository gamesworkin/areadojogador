/**
 * Cloudflare Worker — Validação de pagamentos Pix da Área do Jogador
 *
 * Rotas (todas em https://areadojogador.workinstore.org/api/... e https://workinstore.org/api/...):
 *   GET  /api/saude                         -> teste se o worker está no ar
 *   GET  /api/pix/status/:txid              -> status de uma cobrança
 *   POST /api/pix/webhook?token=SEGREDO     -> aviso de pagamento enviado pelo seu banco/PSP
 *        (também aceita /api/pix/webhook/pix, que é como os bancos chamam no padrão do Banco Central)
 *   POST /api/pix/confirmar-manual          -> admin confirma manualmente (header X-Admin-Token)
 *
 * Variáveis/segredos (Workers > seu worker > Settings > Variables and Secrets):
 *   FIREBASE_DB_URL     ex: https://pre-venda-4168c-default-rtdb.firebaseio.com
 *   FIREBASE_DB_SECRET  segredo do banco (Firebase > Configurações do projeto > Contas de serviço > Chaves secretas do banco de dados)
 *   WEBHOOK_TOKEN       senha longa inventada por você, colocada na URL do webhook no banco
 *   ADMIN_TOKEN         senha longa para a confirmação manual
 *   ALLOWED_ORIGIN      https://areadojogador.workinstore.org
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(env, request);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    // Qualquer coisa fora de /api/* segue direto para o GitHub Pages
    if (!url.pathname.startsWith("/api/")) return fetch(request);

    try {
      if (url.pathname === "/api/saude") return json({ ok: true, servico: "pix-worker" }, 200, cors);

      const mStatus = url.pathname.match(/^\/api\/pix\/status\/([A-Za-z0-9]{1,35})$/);
      if (mStatus && request.method === "GET") {
        const c = await fb(env, `cobrancas_pix/${mStatus[1]}`);
        if (!c) return json({ erro: "cobranca_nao_encontrada" }, 404, cors);
        return json({ txid: c.txid, status: c.status, valor: c.valor }, 200, cors);
      }

      // Webhook do banco. Aceita o token de 3 jeitos, porque bancos como a Efí ACRESCENTAM "/pix"
      // no fim da URL cadastrada — o que quebrava o token da query (?token=XYZ virava ?token=XYZ/pix).
      //   /api/pix/webhook/SEU_TOKEN            (recomendado: cadastre assim no banco)
      //   /api/pix/webhook/SEU_TOKEN/pix
      //   /api/pix/webhook?token=SEU_TOKEN      (e ?token=SEU_TOKEN/pix)
      //   header X-Webhook-Token
      const mHook = url.pathname.match(/^\/api\/pix\/webhook(?:\/([^\/]+?))?(?:\/pix)?\/?$/);
      if (mHook && request.method === "POST") {
        let token = request.headers.get("X-Webhook-Token")
          || (mHook[1] && mHook[1] !== "pix" ? decodeURIComponent(mHook[1]) : "")
          || url.searchParams.get("token") || "";
        token = token.replace(/\/pix\/?$/, "").trim();
        if (!env.WEBHOOK_TOKEN || !seguroIgual(token, env.WEBHOOK_TOKEN)) {
          console.log("webhook recusado: token invalido", url.pathname);
          return json({ erro: "nao_autorizado" }, 401, cors);
        }
        const corpo = await request.json().catch(() => ({}));
        console.log("webhook recebido:", JSON.stringify(corpo));
        // Padrão Banco Central (Efí, Inter, Sicoob, Sicredi, Itaú...): { pix: [{ txid, valor, endToEndId, chave }] }
        const lista = Array.isArray(corpo.pix) ? corpo.pix : (corpo.txid || corpo.endToEndId ? [corpo] : []);
        const resultados = [];
        for (const p of lista) {
          const r = await confirmarPagamento(env, p.txid, p.valor, p.endToEndId || p.endtoendid || "", "webhook", p.chave);
          console.log("resultado:", JSON.stringify(r));
          resultados.push(r);
        }
        return json({ recebido: lista.length, resultados }, 200, cors);
      }

      if (url.pathname === "/api/pix/confirmar-manual" && request.method === "POST") {
        const token = request.headers.get("X-Admin-Token") || "";
        if (!env.ADMIN_TOKEN || !seguroIgual(token, env.ADMIN_TOKEN)) return json({ erro: "nao_autorizado" }, 401, cors);
        const { txid } = await request.json().catch(() => ({}));
        const c = txid ? await fb(env, `cobrancas_pix/${txid}`) : null;
        if (!c) return json({ erro: "cobranca_nao_encontrada" }, 404, cors);
        return json(await confirmarPagamento(env, txid, c.valor, "MANUAL", "manual"), 200, cors);
      }

      return json({ erro: "rota_nao_encontrada" }, 404, cors);
    } catch (e) {
      return json({ erro: "falha_interna", detalhe: String(e.message || e) }, 500, cors);
    }
  },
};

async function confirmarPagamento(env, txid, valorPago, e2e, origem, chaveRecebida) {
  txid = String(txid || "").trim();
  let c = /^[A-Za-z0-9]{1,35}$/.test(txid) ? await fb(env, `cobrancas_pix/${txid}`) : null;
  // Pix estático: muitos bancos não devolvem o txid (vem vazio ou "***"). Nesse caso procura
  // a única cobrança pendente, não expirada, com o mesmo valor (e mesma chave, se vier).
  if (!c) {
    c = await acharCobrancaPendente(env, valorPago, chaveRecebida);
    if (!c) return { txid, ok: false, motivo: "cobranca_nao_encontrada" };
    if (c.ambigua) return { txid, ok: false, motivo: "mais_de_uma_cobranca_com_mesmo_valor" };
    txid = c.txid;
  }
  if (!c.uid || !c.card_id) return { txid, ok: false, motivo: "cobranca_sem_uid_ou_card" };
  if (c.status === "pago") return { txid, ok: true, motivo: "ja_estava_pago" };
  if (Number(valorPago).toFixed(2) !== Number(c.valor).toFixed(2)) {
    await fb(env, `cobrancas_pix/${txid}/divergencia`, "PUT", { valor_recebido: String(valorPago), em: Date.now() });
    return { txid, ok: false, motivo: "valor_divergente" };
  }
  const agora = Date.now();
  // Atualização atômica: marca como pago e libera o jogo na conta do jogador
  await fb(env, "", "PATCH", {
    [`cobrancas_pix/${txid}/status`]: "pago",
    [`cobrancas_pix/${txid}/pago_em`]: agora,
    [`cobrancas_pix/${txid}/end_to_end_id`]: e2e,
    [`cobrancas_pix/${txid}/confirmado_por`]: origem,
    [`usuarios/${c.uid}/pix_cobrancas/${txid}/status`]: "pago",
    [`usuarios/${c.uid}/jogos_liberados/${c.card_id}`]: true,
    [`usuarios/${c.uid}/status_cadastro`]: "pago",
  });
  await fb(env, `usuarios/${c.uid}/historico_pagamentos`, "POST", {
    card_id: c.card_id, titulo: c.titulo || "", valor: c.valor, txid,
    metodo: "pix_automatico", data: agora,
  });
  return { txid, ok: true, motivo: "liberado" };
}

async function acharCobrancaPendente(env, valorPago, chave) {
  const valor = Number(valorPago);
  if (!(valor > 0)) return null;
  const pendentes = await fb(env, "cobrancas_pix", "GET", undefined, { orderBy: '"status"', equalTo: '"pendente"' }) || {};
  const agora = Date.now();
  const achadas = Object.values(pendentes).filter(c =>
    c && Number(c.valor).toFixed(2) === valor.toFixed(2) &&
    (!c.expira_em || c.expira_em + 24 * 3600000 > agora) &&
    (!chave || !c.chave || String(c.chave).toLowerCase() === String(chave).toLowerCase()));
  if (achadas.length === 0) return null;
  if (achadas.length > 1) return { ambigua: true };
  return achadas[0];
}

async function fb(env, caminho, metodo = "GET", corpo, extras) {
  if (!env.FIREBASE_DB_URL || !env.FIREBASE_DB_SECRET) throw new Error("FIREBASE_DB_URL ou FIREBASE_DB_SECRET não configurados no worker");
  const base = String(env.FIREBASE_DB_URL).replace(/\/$/, "");
  const qs = new URLSearchParams({ auth: env.FIREBASE_DB_SECRET, ...(extras || {}) });
  const r = await fetch(`${base}/${caminho}.json?${qs}`, {
    method: metodo,
    headers: { "Content-Type": "application/json" },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  if (!r.ok) throw new Error(`Firebase ${metodo} ${caminho} falhou [${r.status}]: ${await r.text()}`);
  return r.json();
}

function seguroIgual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function corsHeaders(env, request) {
  const origem = request.headers.get("Origin") || "";
  const permitidas = String(env.ALLOWED_ORIGIN || "https://areadojogador.workinstore.org").split(",").map(s => s.trim());
  return {
    "Access-Control-Allow-Origin": permitidas.includes(origem) ? origem : permitidas[0],
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,X-Admin-Token,X-Webhook-Token",
    "Vary": "Origin",
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
}
