// Status de fora (só leitura, por chave) e resumo diário no WhatsApp.
// O status serve para conferir a central sem print: versão, saúde dos robôs, alertas, espaço, backup,
// WhatsApp e configurações essenciais. Não mostra senha, token nem dado de cliente.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const saude = require('./saude');
const estatisticas = require('./estatisticas');

const ARQ = path.join(config.DATA_DIR, 'status.json');
let cfg = { chave: null, resumo: { ativo: false, numero: '', hora: 9, ultimoDia: null } };
try {
  const lido = JSON.parse(fs.readFileSync(ARQ, 'utf8'));
  cfg = { ...cfg, ...lido, resumo: { ...cfg.resumo, ...(lido.resumo || {}) } };
} catch {}
const salvar = () => fs.writeFileSync(ARQ, JSON.stringify(cfg), { mode: 0o600 });
if (!cfg.chave) {
  cfg.chave = crypto.randomBytes(24).toString('base64url');
  salvar();
}
const diaSP = (t = Date.now()) => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const horaSP = () => Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false })) % 24;
const mascara = (n) => (n ? `…${String(n).replace(/\D/g, '').slice(-4)}` : null);

function chaveConfere(recebida) {
  const a = Buffer.from(String(recebida || ''));
  const b = Buffer.from(cfg.chave);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function novaChave() {
  cfg.chave = crypto.randomBytes(24).toString('base64url');
  salvar();
  return cfg.chave;
}

function montar({ versao, robo, backup }) {
  const c = config.get();
  const cat = saude.catalogo();
  const hoje = diaSP();
  const ontem = diaSP(Date.now() - 864e5);
  const est = (d) => estatisticas.resumo({ de: d, ate: d }).periodo;
  const e = saude.espaco();
  const zap = String(c.loja?.whatsapp || '').replace(/\D/g, '');
  return {
    geradoEm: new Date().toISOString(),
    versao,
    whatsappRobo: { status: robo.status, confirmadoEm: robo.confirmadoEm, confirmacaoErro: robo.confirmacaoErro, ultimaLida: robo.ultimaLida, numero: mascara(robo.numero) },
    robos: cat.robos.map((r) => ({ id: r.id, nome: r.nome, status: r.status, saude: r.saude, detalhe: r.detalhe, ultimaBoa: r.ultimaBoa?.inicio || null, ultima: r.ultima ? { em: r.ultima.inicio, ok: !!r.ultima.ok, resumo: r.ultima.resumo, erro: r.ultima.erro } : null })),
    totais: cat.totais,
    alertas: cat.alertas.map((a) => ({ nivel: a.nivel, texto: a.texto, abertoEm: a.aberto_em })),
    espaco: { disco: e.disco, memoria: e.memoria, dados: e.dados.total },
    backup: { ...backup.estado(), clientId: undefined },
    numeros: { hoje: est(hoje), ontem: est(ontem) },
    configuracao: {
      modo: c.modo,
      gruposOrigem: c.gruposOrigem.length,
      grupoDestino: !!c.grupoDestino,
      margem: c.margem,
      descontoMinimo: c.fipe?.descontoMinimo,
      whatsappDoLink: !zap ? 'vazio' : /^550+$/.test(zap) || zap.length < 12 ? 'padrão inválido (' + zap + ')' : 'ok ' + mascara(zap),
      comercialAtivo: !!c.comercialAtivo,
      servidor: c.servidor || null,
    },
    resumoDiario: { ativo: cfg.resumo.ativo, hora: cfg.resumo.hora, numero: mascara(cfg.resumo.numero) },
  };
}

// ---------- Resumo diário no WhatsApp (nasce desligado) ----------
function textoResumo() {
  const cat = saude.catalogo();
  const ontem = diaSP(Date.now() - 864e5);
  const p = estatisticas.resumo({ de: ontem, ate: ontem }).periodo;
  const t = cat.totais;
  const urgentes = cat.alertas.filter((a) => a.nivel === 'urgente');
  const linhas = [
    '*Central Choice · resumo do dia*',
    '',
    `🤖 Robôs: ${t.em_dia} em dia${t.atrasado ? `, ${t.atrasado} atrasado(s)` : ''}${t.falha ? `, ${t.falha} com falha` : ''}`,
    `📲 Ontem nos grupos: ${p.postados} carro(s) postado(s), ${p.cliques} clique(s), ${p.vendidos} aviso(s) de vendido`,
  ];
  const bk = cat.robos.find((r) => r.id === 'backup');
  if (bk?.status === 'ligado') linhas.push(`💾 Backup: ${bk.ultimaBoa ? 'conferido ' + new Date(bk.ultimaBoa.inicio).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'ainda não feito'}`);
  linhas.push(cat.alertas.length ? `⚠️ ${cat.alertas.length} alerta(s) aberto(s)${urgentes.length ? `, ${urgentes.length} urgente(s)` : ''}:` : '✅ Nenhum alerta aberto.');
  for (const a of cat.alertas.slice(0, 5)) linhas.push(`• ${a.texto}`);
  linhas.push('', 'Detalhes: Configurações → Robôs');
  return linhas.join('\n');
}
async function enviarResumo({ teste = false } = {}) {
  const robo = require('./robo');
  const numero = String(cfg.resumo.numero || '').replace(/\D/g, '');
  const inicio = Date.now();
  try {
    if (numero.length < 12) throw new Error('número do resumo não cadastrado (55 + DDD + número)');
    await robo.enviarTexto(numero, textoResumo());
    if (!teste) {
      cfg.resumo.ultimoDia = diaSP();
      salvar();
    }
    saude.rodada('resumo', { inicio, ok: true, resumo: `resumo ${teste ? 'de teste ' : ''}enviado para ${mascara(numero)}` });
    return { ok: true };
  } catch (e) {
    saude.rodada('resumo', { inicio, ok: false, resumo: 'resumo diário não foi enviado', erro: e.message });
    throw e;
  }
}
function configurarResumo({ ativo, numero, hora }) {
  if (numero !== undefined) {
    const n = String(numero).replace(/\D/g, '');
    if (n && n.length < 12) throw new Error('Número com 55 + DDD + número (ex.: 5511999998888)');
    cfg.resumo.numero = n;
  }
  if (hora !== undefined) cfg.resumo.hora = Math.min(20, Math.max(6, Number(hora) || 9));
  if (ativo !== undefined) {
    if (ativo && !cfg.resumo.numero) throw new Error('Cadastre o número antes de ligar');
    cfg.resumo.ativo = !!ativo;
  }
  salvar();
  return estadoResumo();
}
const estadoResumo = () => ({ ...cfg.resumo, numero: cfg.resumo.numero || '' });

// manda uma vez por dia, a partir da hora escolhida; se o robô estava fora nessa hora, manda quando voltar
// no mesmo dia (não acumula: o de ontem não é enviado hoje)
setInterval(() => {
  if (!cfg.resumo.ativo || cfg.resumo.ultimoDia === diaSP() || horaSP() < cfg.resumo.hora) return;
  enviarResumo().catch(() => {});
}, 10 * 60 * 1000).unref();
saude.definirEstado('resumo', () => (!cfg.resumo.numero ? { status: 'nao_comecou', detalhe: 'número ainda não cadastrado' } : cfg.resumo.ativo ? { status: 'ligado', detalhe: `todo dia às ${cfg.resumo.hora}h para ${mascara(cfg.resumo.numero)}` } : { status: 'desligado', detalhe: 'esperando o seu ok para ligar' }));

// WhatsApp do link dos posts no padrão do código: os clientes que clicam não chegam em ninguém
saude.adicionarVerificador(({ alerta, fechar }) => {
  const zap = String(config.get().loja?.whatsapp || '').replace(/\D/g, '');
  if (!zap || /^550+$/.test(zap) || zap.length < 12) alerta('config:whats-link', { robo: 'grupos', nivel: 'urgente', texto: 'O WhatsApp do link "Chame no WhatsApp" dos posts está vazio ou no padrão do sistema: quem clica não chega na loja', ajuda: 'Em Grupos → Configurações → Grupos e loja, preencha "WhatsApp do link" com 55 + DDD + número (ex.: 5511930750122) e salve.' });
  else fechar('config:whats-link', 'número do link preenchido');
});

module.exports = { chaveConfere, novaChave, chave: () => cfg.chave, montar, enviarResumo, configurarResumo, estadoResumo, textoResumo };
