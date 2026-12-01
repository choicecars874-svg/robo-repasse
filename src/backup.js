// Backup diário fora do servidor (Google Drive da loja), conferido: só conta como feito se o arquivo
// baixado de volta abrir e bater com o que foi enviado. Nasce desligado; liga com o ok do dono.
// Acesso ao Drive: cliente OAuth do projeto "Google Choice" + refresh token com o escopo drive.file
// (o painel só enxerga as pastas e arquivos que ele mesmo criou).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const config = require('./config');
const saude = require('./saude');

const ARQ = path.join(config.DATA_DIR, 'backup.json');
const URL_TOKEN = process.env.BACKUP_URL_TOKEN || 'https://oauth2.googleapis.com/token';
const URL_DRIVE = process.env.BACKUP_URL_DRIVE || 'https://www.googleapis.com';
const DIA = 24 * 3600 * 1000;
const MANTER_DIARIOS = 14;
const MANTER_SEMANAIS = 8;

let cfg = { ativo: false, hora: 3, clientId: '', clientSecret: '', refreshToken: '', pastaId: null, ultimo: null, tentativasHoje: 0, diaTentativas: null };
try {
  cfg = { ...cfg, ...JSON.parse(fs.readFileSync(ARQ, 'utf8')) };
} catch {}
const salvar = () => fs.writeFileSync(ARQ, JSON.stringify(cfg), { mode: 0o600 });
const diaSP = (t = Date.now()) => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const horaSP = () => Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false })) % 24;
let rodando = false;

// ---------- Conteúdo do backup (o mesmo do "Baixar backup", mais o registro de rodadas e alertas) ----------
function montar() {
  const ler = (arq) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(config.DATA_DIR, arq), 'utf8'));
    } catch {
      return null;
    }
  };
  const d = saude.abrir();
  const desde = Date.now() - 30 * DIA;
  const conteudo = {
    versao: 1,
    criadoEm: new Date().toISOString(),
    config: config.get(),
    historico: ler('historico.json'),
    estatisticas: ler('estatisticas.json'),
    eventos: ler('eventos.json'),
    rodadas: d?.prepare('SELECT robo, inicio, fim, ok, resumo, erro FROM rodadas WHERE inicio > ?').all(desde) || [],
    alertas: d?.prepare('SELECT * FROM alertas WHERE fechado_em IS NULL OR fechado_em > ?').all(desde) || [],
  };
  return conteudo;
}
// o que se confere depois de baixar de volta
const contagem = (b) => ({ posts: b.historico?.postados?.length || 0, diasDeCliques: Object.keys(b.estatisticas?.dias || {}).length, links: Object.keys(b.estatisticas?.links || {}).length, gruposOrigem: b.config?.gruposOrigem?.length || 0, rodadas: b.rodadas?.length || 0 });

// ---------- Google Drive ----------
async function token() {
  if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken) throw new Error('Google Drive não conectado: falta colar as credenciais em Robôs → Backup');
  const r = await fetch(URL_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken, grant_type: 'refresh_token' }), signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`o Google recusou o acesso (${j.error_description || j.error || r.status})${j.error === 'invalid_grant' ? ': gere um refresh token novo' : ''}`);
  return j.access_token;
}
async function drive(tk, caminho, { metodo = 'GET', corpo, headers = {}, bruto = false } = {}) {
  const r = await fetch(URL_DRIVE + caminho, { method: metodo, headers: { Authorization: `Bearer ${tk}`, ...headers }, body: corpo, signal: AbortSignal.timeout(60000) });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`Google Drive respondeu ${r.status}: ${t.slice(0, 160)}`);
  }
  if (bruto) return Buffer.from(await r.arrayBuffer());
  return r.status === 204 ? null : r.json();
}
async function pasta(tk) {
  if (cfg.pastaId) {
    try {
      const f = await drive(tk, `/drive/v3/files/${cfg.pastaId}?fields=id,trashed`);
      if (f?.id && !f.trashed) return cfg.pastaId;
    } catch {}
  }
  const f = await drive(tk, '/drive/v3/files?fields=id', { metodo: 'POST', headers: { 'Content-Type': 'application/json' }, corpo: JSON.stringify({ name: 'Backup Gestão Choice', mimeType: 'application/vnd.google-apps.folder' }) });
  cfg.pastaId = f.id;
  salvar();
  return f.id;
}
async function enviar(tk, pastaId, nome, dados) {
  const lim = 'backup' + crypto.randomBytes(8).toString('hex');
  const meta = JSON.stringify({ name: nome, parents: [pastaId] });
  const corpo = Buffer.concat([
    Buffer.from(`--${lim}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${lim}\r\nContent-Type: application/gzip\r\n\r\n`),
    dados,
    Buffer.from(`\r\n--${lim}--`),
  ]);
  return drive(tk, '/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,md5Checksum', { metodo: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${lim}` }, corpo });
}
// guarda os últimos 14 diários e 1 por semana das últimas 8 semanas; o resto vai para a lixeira do Drive
async function rotacionar(tk, pastaId) {
  const r = await drive(tk, `/drive/v3/files?q=${encodeURIComponent(`'${pastaId}' in parents and trashed=false`)}&orderBy=createdTime desc&pageSize=200&fields=files(id,name,createdTime)`);
  const arquivos = (r.files || []).filter((f) => /^backup-gestao-choice-\d{4}-\d{2}-\d{2}/.test(f.name));
  const manter = new Set(arquivos.slice(0, MANTER_DIARIOS).map((f) => f.id));
  const semanas = new Set();
  for (const f of arquivos) {
    const t = Date.parse(f.createdTime);
    const semana = Math.floor(t / (7 * DIA));
    if (Date.now() - t < MANTER_SEMANAIS * 7 * DIA && !semanas.has(semana)) {
      semanas.add(semana);
      manter.add(f.id);
    }
  }
  let removidos = 0;
  for (const f of arquivos) if (!manter.has(f.id)) {
    await drive(tk, `/drive/v3/files/${f.id}`, { metodo: 'PATCH', headers: { 'Content-Type': 'application/json' }, corpo: JSON.stringify({ trashed: true }) });
    removidos++;
  }
  return { guardados: manter.size, removidos };
}

// ---------- Uma rodada: monta, envia, baixa de volta e confere ----------
async function fazer({ manual = false } = {}) {
  if (rodando) throw new Error('um backup já está em andamento');
  rodando = true;
  const inicio = Date.now();
  try {
    const conteudo = montar();
    const esperado = contagem(conteudo);
    const dados = zlib.gzipSync(Buffer.from(JSON.stringify(conteudo)));
    const md5 = crypto.createHash('md5').update(dados).digest('hex');
    const tk = await token();
    const pastaId = await pasta(tk);
    const nome = `backup-gestao-choice-${diaSP()}-${String(new Date().getHours()).padStart(2, '0')}h${manual ? '-manual' : ''}.json.gz`;
    const f = await enviar(tk, pastaId, nome, dados);
    // teste de volta: baixa, confere o md5, abre e compara as contagens
    const volta = await drive(tk, `/drive/v3/files/${f.id}?alt=media`, { bruto: true });
    const md5Volta = crypto.createHash('md5').update(volta).digest('hex');
    if (md5Volta !== md5) throw new Error('o arquivo baixado de volta não é igual ao enviado');
    const aberto = JSON.parse(zlib.gunzipSync(volta).toString('utf8'));
    const conferido = contagem(aberto);
    const diferente = Object.keys(esperado).filter((k) => esperado[k] !== conferido[k]);
    if (diferente.length) throw new Error(`o backup baixado de volta não bate em: ${diferente.join(', ')}`);
    const rot = await rotacionar(tk, pastaId);
    cfg.ultimo = { em: Date.now(), dia: diaSP(), arquivo: nome, bytes: dados.length, contagem: conferido, guardados: rot.guardados };
    salvar();
    saude.rodada('backup', { inicio, ok: true, resumo: `backup feito e conferido: ${conferido.posts} posts, ${conferido.links} links, ${(dados.length / 1024).toFixed(0)} KB · ${rot.guardados} guardados no Drive` });
    return cfg.ultimo;
  } catch (e) {
    saude.rodada('backup', { inicio, ok: false, resumo: 'backup não foi feito', erro: e.message });
    throw e;
  } finally {
    rodando = false;
  }
}

// de hora em hora: depois do horário escolhido, faz o do dia; se falhar, tenta mais 2 vezes no mesmo dia
function talvezFazer() {
  if (!cfg.ativo) return;
  const hoje = diaSP();
  if (cfg.ultimo?.dia === hoje || horaSP() < cfg.hora) return;
  if (cfg.diaTentativas !== hoje) {
    cfg.diaTentativas = hoje;
    cfg.tentativasHoje = 0;
  }
  if (cfg.tentativasHoje >= 3) return;
  cfg.tentativasHoje++;
  salvar();
  fazer().catch(() => {});
}

saude.definirEstado('backup', () => (!cfg.refreshToken ? { status: 'nao_comecou', detalhe: 'Google Drive ainda não conectado' } : cfg.ativo ? { status: 'ligado', detalhe: `todo dia a partir das ${cfg.hora}h` } : { status: 'desligado', detalhe: 'conectado, esperando o seu ok para ligar' }));
saude.adicionarVerificador(({ alerta, fechar, agora }) => {
  if (!cfg.ativo) return fechar('backup:atrasado', 'backup desligado');
  const desde = cfg.ultimo?.em ? agora - cfg.ultimo.em : Infinity;
  if (desde > 36 * 3600 * 1000) alerta('backup:atrasado', { robo: 'backup', nivel: desde > 72 * 3600 * 1000 ? 'urgente' : 'aviso', texto: cfg.ultimo ? `Sem backup conferido há ${Math.floor(desde / DIA)} dia(s) (último em ${new Date(cfg.ultimo.em).toLocaleDateString('pt-BR')})` : 'Backup ligado, mas nenhum foi feito e conferido ainda' });
  else fechar('backup:atrasado', 'backup feito e conferido');
});

function estado() {
  return { ativo: cfg.ativo, hora: cfg.hora, conectado: !!cfg.refreshToken, clientId: cfg.clientId ? cfg.clientId.slice(0, 12) + '…' : null, pasta: !!cfg.pastaId, ultimo: cfg.ultimo, rodando };
}
function credenciais({ clientId, clientSecret, refreshToken }) {
  clientId = String(clientId || '').trim();
  clientSecret = String(clientSecret || '').trim();
  refreshToken = String(refreshToken || '').trim();
  if (!/\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('O "ID do cliente" termina em .apps.googleusercontent.com');
  if (clientSecret.length < 10 || refreshToken.length < 20) throw new Error('Cole a "Chave secreta do cliente" e o "Refresh token" completos');
  Object.assign(cfg, { clientId, clientSecret, refreshToken, pastaId: null });
  salvar();
  return estado();
}
function ligar(ativo, hora) {
  if (ativo && !cfg.refreshToken) throw new Error('Conecte o Google Drive antes de ligar');
  if (ativo && !cfg.ultimo) throw new Error('Faça um backup de teste antes de ligar o automático');
  cfg.ativo = !!ativo;
  if (hora !== undefined) cfg.hora = Math.min(6, Math.max(0, Number(hora) || 3));
  salvar();
  return estado();
}
function iniciar() {
  setInterval(talvezFazer, 60 * 60 * 1000).unref();
  setTimeout(talvezFazer, 5 * 60 * 1000).unref();
}

module.exports = { iniciar, fazer, estado, credenciais, ligar, montar };
