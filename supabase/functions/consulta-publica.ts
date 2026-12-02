import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, cors, json, soDigitos } from "./_shared.ts";

// Consultas públicas para compradores logados:
//  - djen:    intimações publicadas no DJEN pelo número da OAB (comunicaapi.pje.jus.br)
//  - datajud: movimentações de um processo pelo número CNJ (API pública do DataJud/CNJ)
const DATAJUD_KEY = Deno.env.get("DATAJUD_API_KEY") ?? "cDZHYzlZa0JadVREZDJCendQbXY6SkJlTzNjLV9TRENyQk1RdnFKZGRQdw==";
const limpa = (s: unknown) => String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const UFS = ["AC","AL","AM","AP","BA","CE","DF","ES","GO","MA","MG","MS","MT","PA","PB","PE","PI","PR","RJ","RN","RO","RR","RS","SC","SE","SP","TO"];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erro: "método não permitido" }, 405);
  const sb = admin();

  // só compradores ativos (ou o teste interno com a chave da config)
  const url = new URL(req.url);
  let autorizado = false;
  const k = url.searchParams.get("k");
  if (k) { const { data: cfg } = await sb.from("config").select("valor").eq("chave", "wiapy_key").maybeSingle(); autorizado = !!cfg && cfg.valor === k; }
  if (!autorizado) {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: u } = await sb.auth.getUser(jwt);
    if (!u?.user?.email) return json({ erro: "Faça login novamente." }, 401);
    const { data: c } = await sb.from("compradores").select("status").eq("email", u.user.email.toLowerCase()).maybeSingle();
    if (!c || c.status !== "ativo") return json({ erro: "Seu acesso não está ativo." }, 403);
  }

  let e: Record<string, unknown> = {};
  try { e = await req.json(); } catch { return json({ erro: "Dados inválidos." }, 400); }

  if (e.tipo === "djen") {
    const oab = String(e.oab ?? "").replace(/[^0-9A-Za-z]/g, "");
    const uf = String(e.uf ?? "").toUpperCase();
    if (!/^\d{2,7}[A-Za-z]?$/.test(oab) || !UFS.includes(uf)) return json({ erro: "Informe o número da OAB e a UF." }, 400);
    const hoje = new Date().toISOString().slice(0, 10);
    let desde = String(e.desde ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde)) desde = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    const q = new URLSearchParams({ numeroOab: oab, ufOab: uf, dataDisponibilizacaoInicio: desde, dataDisponibilizacaoFim: hoje, itensPorPagina: "100", pagina: "1" });
    try {
      const r = await fetch("https://comunicaapi.pje.jus.br/api/v1/comunicacao?" + q, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return json({ erro: "O DJEN não respondeu agora (" + r.status + "). Tente de novo em instantes." }, 502);
      // deno-lint-ignore no-explicit-any
      const itens = (d.items ?? d.itens ?? d.content ?? []).map((i: any) => ({
        sig: i.siglaTribunal ?? i.sigla_tribunal ?? "",
        org: i.nomeOrgao ?? i.nome_orgao ?? "",
        proc: i.numeroprocessocommascara ?? i.numero_processo ?? i.numeroProcesso ?? "",
        txt: limpa(i.texto).slice(0, 900),
        data: String(i.data_disponibilizacao ?? i.dataDisponibilizacao ?? "").slice(0, 10),
        tipo: i.tipoComunicacao ?? i.tipo_comunicacao ?? "",
        link: i.link ?? "",
      }));
      return json({ ok: true, total: d.count ?? itens.length, itens });
    } catch (_) { return json({ erro: "O DJEN demorou a responder. Tente de novo em instantes." }, 504); }
  }

  if (e.tipo === "datajud") {
    const alias = String(e.alias ?? "").toLowerCase();
    const num = soDigitos(e.numero);
    if (!/^[a-z0-9]{2,8}$/.test(alias) || num.length !== 20) return json({ erro: "Número de processo inválido." }, 400);
    try {
      const r = await fetch(`https://api-publica.datajud.cnj.jus.br/api_publica_${alias}/_search`, {
        method: "POST", signal: AbortSignal.timeout(20000),
        headers: { "Content-Type": "application/json", Authorization: "APIKey " + DATAJUD_KEY },
        body: JSON.stringify({ query: { match: { numeroProcesso: num } }, size: 1 }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return json({ erro: "O DataJud não respondeu agora (" + r.status + ")." }, 502);
      const s = d?.hits?.hits?.[0]?._source;
      if (!s) return json({ ok: true, achou: false });
      // deno-lint-ignore no-explicit-any
      const movs = (s.movimentos ?? []).slice().sort((a: any, b: any) => String(b.dataHora).localeCompare(String(a.dataHora))).slice(0, 10)
        // deno-lint-ignore no-explicit-any
        .map((m: any) => ({ nome: m.nome ?? "", data: String(m.dataHora ?? "").slice(0, 10) }));
      return json({ ok: true, achou: true, classe: s.classe?.nome ?? "", orgao: s.orgaoJulgador?.nome ?? "", atualizado: String(s.dataHoraUltimaAtualizacao ?? "").slice(0, 10), movs });
    } catch (_) { return json({ erro: "O DataJud demorou a responder. Tente de novo em instantes." }, 504); }
  }
  return json({ erro: "Consulta desconhecida." }, 400);
});
