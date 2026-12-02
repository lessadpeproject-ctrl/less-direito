import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { admin, cors, json, sha256, soDigitos } from "./_shared.ts";

// Primeiro acesso e "Esqueci a senha".
// - Primeiro acesso: só o e-mail da compra + a senha nova. Funciona apenas se esse e-mail
//   ainda não tem login (quem já tem login nunca tem a senha trocada por aqui).
// - Esqueci a senha: e-mail + CPF (ou código do pedido) da compra + senha nova.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erro: "método não permitido" }, 405);

  let entrada: Record<string, unknown> = {};
  try { entrada = await req.json(); } catch { return json({ erro: "Dados inválidos." }, 400); }

  const email = String(entrada.email ?? "").trim().toLowerCase();
  const codigo = String(entrada.cpf ?? "").trim();
  const senha = String(entrada.senha ?? "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ erro: "Informe o e-mail usado na compra." }, 400);
  if (senha.length < 8) return json({ erro: "A senha precisa ter pelo menos 8 caracteres." }, 400);

  const sb = admin();
  const umaHora = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await sb.from("tentativas_acesso").select("id", { count: "exact", head: true })
    .eq("email", email).eq("sucesso", false).gte("criado_em", umaHora);
  if ((count ?? 0) >= 8) return json({ erro: "Muitas tentativas. Aguarde uma hora e tente de novo." }, 429);

  const falha = async (msg: string, st = 403) => { await sb.from("tentativas_acesso").insert({ email, sucesso: false }); return json({ erro: msg }, st); };

  const { data: c } = await sb.from("compradores").select("*").eq("email", email).maybeSingle();
  if (!c) return falha("Não encontramos uma compra com esse e-mail. Use o mesmo e-mail informado no pagamento. Se você acabou de pagar, aguarde 2 minutos e tente de novo.");
  if (c.status !== "ativo") return falha("Esta compra foi reembolsada ou cancelada. Fale com o suporte: lessdireitobr@gmail.com.");

  // procura um login já existente para este e-mail
  let userId: string | null = c.user_id;
  if (!userId) {
    for (let page = 1; page <= 20 && !userId; page++) {
      const { data: lista } = await sb.auth.admin.listUsers({ page, perPage: 200 });
      const u = lista?.users.find((x) => x.email?.toLowerCase() === email);
      if (u) userId = u.id;
      if (!lista || lista.users.length < 200) break;
    }
  }

  if (codigo) {
    // Esqueci a senha: exige o CPF ou o código do pedido
    const cpfOk = !!c.cpf_hash && c.cpf_hash === await sha256(soDigitos(codigo));
    const pedidoOk = !!c.pedido && String(c.pedido).toLowerCase() === codigo.toLowerCase();
    if (!(cpfOk || pedidoOk)) return falha("O CPF (ou o código do pedido) não confere com a compra deste e-mail.");
  } else if (userId) {
    // Primeiro acesso de quem já tem login: não troca a senha
    return json({ erro: "Este e-mail já tem acesso. Entre com a sua senha. Se esqueceu, use \"Esqueci a senha\".", codigo: "ja_tem_login" }, 409);
  }

  if (!userId) {
    const { data, error } = await sb.auth.admin.createUser({ email, password: senha, email_confirm: true, user_metadata: { nome: c.nome } });
    if (error || !data?.user) return json({ erro: "Não foi possível criar o acesso agora. Tente de novo em instantes." }, 500);
    userId = data.user.id;
  } else {
    const { error: upErr } = await sb.auth.admin.updateUserById(userId, { password: senha, email_confirm: true });
    if (upErr) return json({ erro: "Não foi possível definir a senha: " + upErr.message }, 500);
  }

  await sb.from("compradores").update({ user_id: userId, atualizado_em: new Date().toISOString() }).eq("email", email);
  await sb.from("tentativas_acesso").insert({ email, sucesso: true });
  return json({ ok: true });
});
