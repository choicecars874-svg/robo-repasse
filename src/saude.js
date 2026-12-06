// Saúde da central de marketing: cada robô grava cada rodada (hora, se deu certo, duração, resumo, erro)
// e os alertas abrem e fecham sozinhos. Nada falha calado. Banco próprio: DATA_DIR/central.db
const fs = require('fs');
const path = require('path');
const config = require('./config');

const MIN = 60 * 1000;
const DIA = 24 * 60 * MIN;
const INICIO = Date.now(); // logo depois de ligar, quem ainda não rodou não conta como atrasado
let db = null;
let erroBanco = null;

function abrir() {
  if (db || erroBanco) return db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(path.join(config.DATA_DIR, 'central.db'));
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS rodadas (id INTEGER PRIMARY KEY AUTOINCREMENT, robo TEXT, inicio INTEGER, fim INTEGER, ok INTEGER, resumo TEXT, erro TEXT);
      CREATE INDEX IF NOT EXISTS rodadas_robo ON rodadas (robo, inicio);
      CREATE TABLE IF NOT EXISTS alertas (id INTEGER PRIMARY KEY AUTOINCREMENT, chave TEXT, robo TEXT, nivel TEXT, texto TEXT, ajuda TEXT,
        aberto_em INTEGER, atualizado_em INTEGER, fechado_em INTEGER, como_fechou TEXT);
      CREATE INDEX IF NOT EXISTS alertas_abertos ON alertas (chave, fechado_em);
    `);
  } catch (e) {
    erroBanco = e.message;
    console.error('Banco da central:', e.message);
  }
  return db;
}

// ---------- Catálogo dos robôs ----------
// esperadoMin: de quanto em quanto tempo deve rodar (null = depende de chegar mensagem)
const ROBOS = [
  { id: 'grupos', nome: 'Robô dos grupos', faz: 'Lê os grupos de repasse, monta o post (preço com comissão e margem, FIPE, logo) e posta no grupo da Choice. Avisa "vendido" em cima do post.', frequencia: 'a cada mensagem dos grupos · resumo a cada hora', esperadoMin: 60 },
  { id: 'vigia', nome: 'Vigia do WhatsApp', faz: 'Confirma com o WhatsApp que o robô está conectado e recebendo os grupos. Se ficar surdo, reconecta; se continuar, reinicia o robô.', frequencia: 'a cada 10 min', esperadoMin: 10 },
  { id: 'fipe', nome: 'Consulta FIPE', faz: 'Busca o valor FIPE de cada carro que chega dos grupos.', frequencia: 'a cada carro · resumo a cada hora', esperadoMin: 60 },
  { id: 'cockpit', nome: 'Leitura do Cockpit (Webmotors)', faz: 'Lê leads, anúncios, estoque e faturas da Webmotors.', frequencia: 'a cada 30 min', esperadoMin: 30 },
  { id: 'instagram', nome: 'Instagram (tokens)', faz: 'Confere e renova os tokens dos perfis do Instagram antes de vencerem. A leitura dos números ainda acontece quando alguém abre a tela Instagram.', frequencia: '1 vez por dia', esperadoMin: 24 * 60 },
  { id: 'atualizacao', nome: 'Atualização do sistema', faz: 'Procura versão nova da central e atualiza sozinha; se a versão nova não responder, volta para a anterior.', frequencia: 'a cada 30 min', esperadoMin: 30 },
  { id: 'resumo', nome: 'Resumo diário no WhatsApp', faz: 'Manda todo dia, pelo WhatsApp do robô, um resumo da central: robôs, posts e cliques de ontem, backup e alertas abertos.', frequencia: '1 vez por dia', esperadoMin: 24 * 60 },
  { id: 'fotos', nome: 'Fotos dos carros', faz: 'Guarda as fotos de cada carro postado (comprimidas) para a ficha, o Marketplace e o Instagram. Apaga sozinho as de carro vendido há 2 dias, as com mais de 30 dias e as que passarem de 500 MB.', frequencia: 'a cada post · limpeza 1 vez por dia', esperadoMin: 24 * 60 },
  { id: 'backup', nome: 'Backup no Google Drive', faz: 'Copia configurações, histórico de posts, cliques e registros para o Google Drive da loja e baixa de volta para conferir.', frequencia: '1 vez por dia, de madrugada', esperadoMin: 24 * 60 },
];
const nomeRobo = (id) => ROBOS.find((r) => r.id === id)?.nome || id;

// cada módulo informa o próprio status: ligado | desligado | pausado | nao_comecou (+ detalhe em frase)
const estados = {};
function definirEstado(id, fn) {
  estados[id] = fn;
}

// ---------- Rodadas ----------
function rodada(robo, { inicio = Date.now(), ok = true, resumo = '', erro = null, alertar = true } = {}) {
  const d = abrir();
  const fim = Date.now();
  try {
    d?.prepare('INSERT INTO rodadas (robo, inicio, fim, ok, resumo, erro) VALUES (?, ?, ?, ?, ?, ?)').run(robo, inicio, fim, ok ? 1 : 0, String(resumo || '').slice(0, 300), erro ? String(erro).slice(0, 300) : null);
  } catch (e) {
    console.error('rodada:', e.message);
  }
  if (!alertar) return;
  if (ok) fechar(`falha:${robo}`, 'a rodada seguinte deu certo');
  else alerta(`falha:${robo}`, { robo, nivel: 'aviso', texto: `${nomeRobo(robo)}: ${erro || resumo}` });
}

// ---------- Alertas: abrem e fecham sozinhos; o registro fica ----------
function alerta(chave, { robo = null, nivel = 'aviso', texto, ajuda = null }) {
  const d = abrir();
  if (!d) return;
  const agora = Date.now();
  const aberto = d.prepare('SELECT id, texto, nivel FROM alertas WHERE chave = ? AND fechado_em IS NULL').get(chave);
  if (aberto) {
    if (aberto.texto !== texto || aberto.nivel !== nivel) d.prepare('UPDATE alertas SET texto = ?, nivel = ?, ajuda = ?, atualizado_em = ? WHERE id = ?').run(texto, nivel, ajuda, agora, aberto.id);
    return;
  }
  d.prepare('INSERT INTO alertas (chave, robo, nivel, texto, ajuda, aberto_em, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?)').run(chave, robo, nivel, texto, ajuda, agora, agora);
}
function fechar(chave, como = 'resolvido') {
  abrir()?.prepare('UPDATE alertas SET fechado_em = ?, como_fechou = ? WHERE chave = ? AND fechado_em IS NULL').run(Date.now(), como, chave);
}
// fecha os alertas de um prefixo que não estão mais na lista de ativos (ex.: vencimentos)
function fecharOsDemais(prefixo, ativas, como) {
  const d = abrir();
  if (!d) return;
  for (const a of d.prepare('SELECT chave FROM alertas WHERE chave LIKE ? AND fechado_em IS NULL').all(prefixo + '%')) if (!ativas.has(a.chave)) fechar(a.chave, como);
}
const alertasAbertos = () => abrir()?.prepare("SELECT * FROM alertas WHERE fechado_em IS NULL ORDER BY nivel = 'urgente' DESC, aberto_em DESC").all() || [];
const alertasFechados = (n = 30) => abrir()?.prepare('SELECT * FROM alertas WHERE fechado_em IS NOT NULL ORDER BY fechado_em DESC LIMIT ?').all(n) || [];

// ---------- Catálogo com status e saúde ----------
function catalogo() {
  const d = abrir();
  const agora = Date.now();
  const abertos = alertasAbertos();
  const lista = ROBOS.map((r) => {
    let est = { status: 'nao_comecou', detalhe: '' };
    try {
      est = { ...est, ...(estados[r.id]?.() || {}) };
    } catch (e) {
      est.detalhe = e.message;
    }
    const ultima = d?.prepare('SELECT * FROM rodadas WHERE robo = ? ORDER BY inicio DESC LIMIT 1').get(r.id) || null;
    const ultimaBoa = d?.prepare('SELECT * FROM rodadas WHERE robo = ? AND ok = 1 ORDER BY inicio DESC LIMIT 1').get(r.id) || null;
    const log = d?.prepare('SELECT inicio, fim, ok, resumo, erro FROM rodadas WHERE robo = ? ORDER BY inicio DESC LIMIT 12').all(r.id) || [];
    const alertasDele = abertos.filter((a) => a.robo === r.id);
    // saúde: só para quem está ligado. Com falha = última rodada deu erro ou alerta aberto do robô; atrasado = passou do tempo esperado com folga
    let saude = null;
    if (est.status === 'ligado') {
      const limite = r.esperadoMin ? r.esperadoMin * 2 * MIN + 5 * MIN : null;
      if ((ultima && !ultima.ok) || alertasDele.some((a) => a.chave.startsWith('falha:') || a.nivel === 'urgente')) saude = 'falha';
      else if (est.saude) saude = est.saude;
      else if (limite && !ultimaBoa && agora - INICIO < limite) {
        saude = 'em_dia';
        est.detalhe = [est.detalhe, 'esperando a primeira rodada'].filter(Boolean).join(' · ');
      } else if (limite && (!ultimaBoa || agora - ultimaBoa.inicio > limite)) saude = 'atrasado';
      else saude = 'em_dia';
    }
    return { ...r, status: est.status, detalhe: est.detalhe || '', saude, ultima, ultimaBoa, log, alertas: alertasDele };
  });
  const conta = (k, v) => lista.filter((x) => x[k] === v).length;
  const totais = {
    total: lista.length,
    ligado: conta('status', 'ligado'), desligado: conta('status', 'desligado'), pausado: conta('status', 'pausado'), nao_comecou: conta('status', 'nao_comecou'),
    em_dia: conta('saude', 'em_dia'), atrasado: conta('saude', 'atrasado'), falha: conta('saude', 'falha'),
  };
  return { robos: lista, totais, alertas: abertos, fechados: alertasFechados(), erroBanco };
}

// ---------- Espaço no servidor ----------
function tamanho(p) {
  try {
    const s = fs.statSync(p);
    if (!s.isDirectory()) return s.size;
    let t = 0;
    for (const f of fs.readdirSync(p)) t += tamanho(path.join(p, f));
    return t;
  } catch {
    return 0;
  }
}
function espaco() {
  let disco = null;
  try {
    const s = fs.statfsSync(config.DATA_DIR);
    disco = { total: s.blocks * s.bsize, livre: s.bavail * s.bsize };
    disco.usado = disco.total - disco.livre;
    disco.pct = disco.total ? Math.round((disco.usado / disco.total) * 100) : null;
  } catch {}
  let memoria = null;
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = (k) => Number(m.match(new RegExp(k + ':\\s+(\\d+)'))?.[1] || 0) * 1024;
    memoria = { total: kb('MemTotal'), livre: kb('MemAvailable') };
  } catch {}
  const NOMES = { 'historico.json': 'Histórico de posts', 'estatisticas.json': 'Cliques e contagens', 'eventos.json': 'Registro do robô', 'central.db': 'Rodadas e alertas', 'fipe-cache.json': 'Cache da FIPE',
    pendentes: 'Carros esperando aprovação', auth: 'Sessão do WhatsApp', 'leadsok.db': 'Dados do comercial (desligado)', 'cockpit-dados.json': 'Dados do Webmotors', 'instagram.json': 'Instagram', fotos: 'Fotos dos carros', backups: 'Backups locais' };
  const itens = [];
  try {
    for (const f of fs.readdirSync(config.DATA_DIR)) {
      const base = f.replace(/-(wal|shm)$/, '');
      const t = tamanho(path.join(config.DATA_DIR, f));
      const ja = itens.find((i) => i.arquivo === base);
      if (ja) ja.bytes += t;
      else itens.push({ arquivo: base, nome: NOMES[base] || base, bytes: t });
    }
  } catch {}
  itens.sort((a, b) => b.bytes - a.bytes);
  return { disco, memoria, dados: { total: itens.reduce((s, i) => s + i.bytes, 0), itens: itens.slice(0, 15) } };
}

// ---------- Vencimentos e limites: verificado a cada 5 min ----------
const verificadores = [];
function adicionarVerificador(fn) {
  verificadores.push(fn);
}
let memBaixaDesde = null;
function verificar() {
  const agora = Date.now();
  // robôs atrasados viram alerta (e fecham quando voltam a rodar)
  const cat = catalogo();
  const atrasados = new Set();
  for (const r of cat.robos) if (r.saude === 'atrasado') {
    atrasados.add(`atraso:${r.id}`);
    alerta(`atraso:${r.id}`, { robo: r.id, nivel: 'aviso', texto: `${r.nome} atrasado: ${r.ultimaBoa ? 'última rodada boa ' + quando(r.ultimaBoa.inicio) : 'ainda não rodou'} (esperado ${r.frequencia})` });
  }
  fecharOsDemais('atraso:', atrasados, 'voltou a rodar');
  // espaço e memória
  const e = espaco();
  if (e.disco?.pct >= 80) alerta('limite:disco', { nivel: e.disco.pct >= 92 ? 'urgente' : 'aviso', texto: `Disco do servidor com ${e.disco.pct}% usado (${mb(e.disco.livre)} livres)` });
  else fechar('limite:disco', 'espaço liberado');
  if (e.memoria && e.memoria.livre < 100 * 1024 * 1024) {
    memBaixaDesde ||= agora;
    if (agora - memBaixaDesde > 30 * MIN) alerta('limite:memoria', { nivel: 'aviso', texto: `Memória do servidor baixa há mais de 30 min (${mb(e.memoria.livre)} livres)` });
  } else {
    memBaixaDesde = null;
    fechar('limite:memoria', 'memória voltou ao normal');
  }
  // servidor (Oracle): data cadastrada em Robôs
  const sv = config.get().servidor || {};
  if (sv.venceEm) {
    const dias = Math.ceil((Date.parse(sv.venceEm + 'T12:00:00-03:00') - agora) / DIA);
    if (dias <= 14) alerta('vence:servidor', { nivel: dias <= 3 ? 'urgente' : 'aviso', texto: dias < 0 ? `O ${sv.plano || 'plano'} do servidor venceu há ${-dias} dia(s)` : `O ${sv.plano || 'plano'} do servidor vence em ${dias} dia(s) (${br(sv.venceEm)})`, ajuda: 'Confira no console da Oracle se a máquina é "Always Free-eligible" (Compute → Instances → a máquina → Shape). Se não for, ela para quando o teste acabar.' });
    else fechar('vence:servidor', 'fora do prazo de aviso');
  } else fechar('vence:servidor', 'sem data cadastrada');
  for (const v of verificadores) {
    try {
      v({ alerta, fechar, fecharOsDemais, agora });
    } catch (err) {
      console.error('verificador:', err.message);
    }
  }
}
function limpar() {
  const d = abrir();
  d?.prepare('DELETE FROM rodadas WHERE inicio < ?').run(Date.now() - 90 * DIA);
  d?.prepare('DELETE FROM alertas WHERE fechado_em IS NOT NULL AND fechado_em < ?').run(Date.now() - 365 * DIA);
}
const mb = (b) => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(1) + ' GB' : Math.round(b / 1024 ** 2) + ' MB');
const br = (iso) => String(iso).slice(0, 10).split('-').reverse().join('/');
function quando(t) {
  const m = Math.round((Date.now() - t) / MIN);
  return m < 60 ? `há ${m} min` : m < 1440 ? `há ${Math.floor(m / 60)} h` : `há ${Math.floor(m / 1440)} d`;
}

function iniciar() {
  abrir();
  setTimeout(verificar, 30 * 1000);
  setInterval(verificar, 5 * MIN).unref();
  limpar();
  setInterval(limpar, DIA).unref();
}

module.exports = { iniciar, rodada, alerta, fechar, fecharOsDemais, alertasAbertos, catalogo, espaco, definirEstado, adicionarVerificador, verificar, ROBOS, abrir };
