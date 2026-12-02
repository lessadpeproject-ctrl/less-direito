import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, cors, json, sha256, soDigitos } from "./_shared.ts";

// Recebe os avisos de venda da Wiapy e libera/bloqueia o acesso do comprador.
// URL cadastrada na Wiapy: .../functions/v1/wiapy-webhook?k=<chave 'wiapy_key' da tabela config>
// O checkout comprado define o que é liberado:
//   "Básico"                       -> plano básico (plano 'completo' no banco)
//   "Básico + IA / Cálculos / Peças" -> básico + turbinas correspondentes
//   "PRO"                          -> as 3 turbinas = plano 'pro'

// procura um valor no payload por nome de chave (em qualquer profundidade)
function achar(o: any, nomes: string[], prof = 0): unknown {
  if (!o || typeof o !== "object" || prof > 6) return undefined;
  for (const [k, v] of Object.entries(o)) {
    if (nomes.includes(k.toLowerCase()) && v != null && typeof v !== "object") return v;
  }
  for (const v of Object.values(o)) {
    const r = achar(v, nomes, prof + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

function turbinasDoNome(nome: string): string[] {
  const n = nome.toLowerCase();
  if (/\bpro\b/.test(n)) return ["A", "B", "C"];
  const t: string[] = [];
  if (/\bia\b/.test(n)) t.push("A");
  if (/c[áa]lculos/.test(n)) t.push("B");
  if (/pe[çc]as/.test(n)) t.push("C");
  return t;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erro: "método não permitido" }, 405);

  const sb = admin();
  const url = new URL(req.url);
  const raw = await req.text();
  let body: Record<string, any> = {};
  try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }

  const { data: cfg } = await sb.from("config").select("valor").eq("chave", "wiapy_key").maybeSingle();
  const valido = !!cfg && url.searchParams.get("k") === cfg.valor;

  // formato real da Wiapy: { payment:{status,id}, checkout:{title}, customer:{name,email,document}, ... }
  const cli = body.customer ?? {};
  const email = String(cli.email ?? achar(body, ["email", "customer_email"]) ?? "").trim().toLowerCase();
  const status = String(body.payment?.status ?? achar(body, ["status", "order_status"]) ?? "");
  const evento = String(body.payment?.type ?? body.event ?? body.type ?? "");
  const produto = String(body.checkout?.title ?? achar(body, ["product_name", "title"]) ?? "");

  await sb.from("webhook_log").insert({ evento: `wiapy:${evento || status}`, email, valido, payload: body });
  if (!valido) return json({ erro: "não autorizado" }, 401);
  if (!email) return json({ ok: true, ignorado: "sem e-mail" });

  const sinal = `${evento} ${status}`.toLowerCase();
  const aprovado = /\b(approved|aprovad\w*|paid|pago)\b/.test(sinal) && !/refund|estorn|chargeback/.test(sinal);
  const estorno = /refund|estorn|chargeback/.test(sinal);

  const { data: atual } = await sb.from("compradores").select("turbinas, status").eq("email", email).maybeSingle();

  if (aprovado) {
    const novas = turbinasDoNome(produto);
    const todas = [...new Set([...(atual?.turbinas ?? []), ...novas])].sort();
    const pro = todas.length === 3;
    const cpf = soDigitos(cli.document ?? achar(body, ["cpf", "document", "documento"]));
    const reg: Record<string, unknown> = {
      email,
      nome: cli.name ?? null,
      status: "ativo",
      plano: pro ? "pro" : "completo",
      turbinas: todas,
      produto: produto || null,
      pedido: String(body.payment?.id ?? "") || null,
      atualizado_em: new Date().toISOString(),
    };
    if (cpf.length >= 11) reg.cpf_hash = await sha256(cpf);
    const { error } = await sb.from("compradores").upsert(reg, { onConflict: "email" });
    if (error) return json({ erro: error.message }, 500);
    return json({ ok: true, acesso: "liberado", plano: reg.plano, turbinas: todas });
  }

  if (estorno) {
    await sb.from("compradores").update({ status: "reembolsado", atualizado_em: new Date().toISOString() }).eq("email", email);
    return json({ ok: true, acesso: "bloqueado" });
  }
  return json({ ok: true, ignorado: sinal.trim() || "sem evento" });
});
