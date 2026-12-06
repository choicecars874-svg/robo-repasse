// Ficha de cada carro postado: dados, fotos (comprimidas, só enquanto ativo e no máximo 30 dias), posts,
// cliques, canais onde está anunciado e linha do tempo. "Vendido" vira tarefa "tirar do ar" em cada canal.
// O mesmo carro postado de novo (mesmo modelo, ano, km e cor) cai na mesma ficha: duplicado é conferido
// pelo conteúdo, não pelo código. Nada se apaga: a ficha é arquivada; só as fotos têm prazo.
const fs = require('fs');
const path = require('path');
const config = require('./config');
const saude = require('./saude');

const DIR_FOTOS = path.join(config.DATA_DIR, 'fotos');
const DIA = 24 * 3600 * 1000;
const FOTOS_DIAS = 30; // fotos ficam no máximo 30 dias (ou até 2 dias depois de vendido)
const FOTOS_LIMITE = 500 * 1024 * 1024; // teto de espaço das fotos: passou, apaga as mais antigas
const CANAIS = { grupos: 'Grupos de WhatsApp', marketplace: 'Marketplace', instagram: 'Instagram', webmotors: 'Webmotors' };

let pronto = false;
function db() {
  const d = saude.abrir();
  if (d && !pronto) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS carros (id TEXT PRIMARY KEY, assinatura TEXT, modelo TEXT, ano TEXT, km INTEGER, cor TEXT, custo REAL, venda REAL, fipe REAL,
        grupo TEXT, postado_em INTEGER, status TEXT DEFAULT 'ativo', vendido_em INTEGER, vendido_como TEXT, arquivado_em INTEGER,
        fotos INTEGER DEFAULT 0, fotos_apagadas_em INTEGER, fotos_motivo TEXT, atualizado_em INTEGER);
      CREATE INDEX IF NOT EXISTS carros_assinatura ON carros (assinatura, postado_em);
      CREATE TABLE IF NOT EXISTS carro_posts (carro_id TEXT, post_quando INTEGER, codigo TEXT, id_link TEXT, grupo TEXT, custo REAL, venda REAL, PRIMARY KEY (carro_id, post_quando));
      CREATE TABLE IF NOT EXISTS carro_canais (carro_id TEXT, canal TEXT, status TEXT, desde INTEGER, ate INTEGER, por TEXT, PRIMARY KEY (carro_id, canal));
      CREATE TABLE IF NOT EXISTS carro_eventos (id INTEGER PRIMARY KEY AUTOINCREMENT, carro_id TEXT, em INTEGER, tipo TEXT, texto TEXT, por TEXT);
      CREATE TABLE IF NOT EXISTS tarefas (id INTEGER PRIMARY KEY AUTOINCREMENT, carro_id TEXT, tipo TEXT, canal TEXT, texto TEXT, criada_em INTEGER, feita_em INTEGER, feita_por TEXT, desfeita_em INTEGER);
    `);
    pronto = true;
  }
  return d;
}

const norm = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// mesmo carro = mesmo modelo (3 primeiras palavras), ano e cor, e km com até 1.500 de diferença
// (vendedores diferentes arredondam o km de jeitos diferentes)
function assinatura(c) {
  return [norm(c.modelo).split(' ').slice(0, 3).join(' '), String(c.ano || '').split('/').pop(), norm(c.cor).split(' ')[0] || ''].join('|');
}
const KM_TOLERANCIA = 1500;
const idDoPost = (p) => `${String(p.codigo || 'post').replace('#', '')}-${p.quando}`;
const kmNum = (k) => Number(String(k ?? '').replace(/\D/g, '')) || null;

function evento(carroId, tipo, texto, por = null, em = Date.now()) {
  db()?.prepare('INSERT INTO carro_eventos (carro_id, em, tipo, texto, por) VALUES (?, ?, ?, ?, ?)').run(carroId, em, tipo, texto, por);
}

// ---------- Post novo (chamado pelo robô depois de postar) ----------
async function registrarPost(p, fotos = []) {
  const d = db();
  if (!d) return null;
  const assin = assinatura(p);
  // mesmo carro postado nos últimos 30 dias e ainda ativo: mesma ficha
  const km = kmNum(p.km);
  const igual = d.prepare("SELECT id, km FROM carros WHERE assinatura = ? AND status = 'ativo' AND arquivado_em IS NULL AND postado_em > ? ORDER BY postado_em DESC").all(assin, p.quando - FOTOS_DIAS * DIA)
    .find((x) => (km == null && x.km == null) || (km != null && x.km != null && Math.abs(km - x.km) <= KM_TOLERANCIA));
  const id = igual?.id || idDoPost(p);
  if (igual) {
    d.prepare('UPDATE carros SET custo = ?, venda = ?, fipe = COALESCE(?, fipe), atualizado_em = ? WHERE id = ?').run(p.custo ?? null, p.venda ?? null, p.fipe ?? null, Date.now(), id);
    evento(id, 'repostado', `postado de novo (${p.codigo || 'sem código'}, ${p.origem?.grupo || 'grupo'}) por R$ ${Math.round(p.venda || 0).toLocaleString('pt-BR')}`, 'robô', p.quando);
  } else {
    d.prepare(`INSERT OR IGNORE INTO carros (id, assinatura, modelo, ano, km, cor, custo, venda, fipe, grupo, postado_em, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, assin, p.modelo || '', p.ano || '', kmNum(p.km), p.cor || '', p.custo ?? null, p.venda ?? null, p.fipe ?? null, p.origem?.grupo || '', p.quando, Date.now());
    evento(id, 'postado', `postado no grupo da Choice (${p.codigo || 'sem código'}) por R$ ${Math.round(p.venda || 0).toLocaleString('pt-BR')}, vindo de ${p.origem?.grupo || 'grupo de repasse'}`, 'robô', p.quando);
  }
  d.prepare('INSERT OR IGNORE INTO carro_posts (carro_id, post_quando, codigo, id_link, grupo, custo, venda) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, p.quando, p.codigo || null, p.idLink || null, p.origem?.grupo || '', p.custo ?? null, p.venda ?? null);
  d.prepare("INSERT INTO carro_canais (carro_id, canal, status, desde, por) VALUES (?, 'grupos', 'anunciado', ?, 'robô') ON CONFLICT(carro_id, canal) DO UPDATE SET status = 'anunciado', ate = NULL").run(id, p.quando);
  // repostagem do mesmo carro: mantém as fotos que já estão guardadas (só guarda se a ficha estiver sem fotos)
  if (fotos.length && !listaFotos(id).length) await guardarFotos(id, fotos);
  return id;
}

// fotos comprimidas: lado maior 1080 px, JPEG 75 (cerca de 120 KB cada), até 10
async function guardarFotos(id, caminhos) {
  const sharp = require('sharp');
  const dir = path.join(DIR_FOTOS, id);
  fs.mkdirSync(dir, { recursive: true });
  let n = fs.readdirSync(dir).length;
  if (n >= 10) return;
  for (const c of caminhos.slice(0, 10 - n)) {
    try {
      await sharp(c).rotate().resize(1080, 1080, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75, mozjpeg: true }).toFile(path.join(dir, String(++n).padStart(2, '0') + '.jpg'));
    } catch (e) {
      n--;
      console.error('foto da ficha:', e.message);
    }
  }
  db()?.prepare('UPDATE carros SET fotos = ?, fotos_apagadas_em = NULL, fotos_motivo = NULL WHERE id = ?').run(n, id);
}
function listaFotos(id) {
  try {
    return fs.readdirSync(path.join(DIR_FOTOS, id)).filter((f) => /\.jpg$/.test(f)).sort();
  } catch {
    return [];
  }
}
const caminhoFoto = (id, arq) => (/^[\w.-]+$/.test(id) && /^\d{2}\.jpg$/.test(arq) ? path.join(DIR_FOTOS, id, arq) : null);

// ---------- Fichas dos posts antigos (sem foto: as fotos já tinham sido apagadas) ----------
function importarHistorico(postados) {
  const d = db();
  if (!d) return 0;
  let n = 0;
  for (const p of [...postados].sort((a, b) => a.quando - b.quando)) {
    if (d.prepare('SELECT 1 FROM carro_posts WHERE post_quando = ?').get(p.quando)) continue;
    const id = idDoPost(p);
    d.prepare(`INSERT OR IGNORE INTO carros (id, assinatura, modelo, ano, km, cor, custo, venda, fipe, grupo, postado_em, fotos_motivo, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, assinatura(p), p.modelo || '', p.ano || '', kmNum(p.km), p.cor || '', p.custo ?? null, p.venda ?? null, p.fipe ?? null, p.origem?.grupo || '', p.quando, 'post anterior a esta versão: fotos não foram guardadas', Date.now());
    d.prepare('INSERT OR IGNORE INTO carro_posts (carro_id, post_quando, codigo, id_link, grupo, custo, venda) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, p.quando, p.codigo || null, p.idLink || null, p.origem?.grupo || '', p.custo ?? null, p.venda ?? null);
    d.prepare("INSERT OR IGNORE INTO carro_canais (carro_id, canal, status, desde, ate, por) VALUES (?, 'grupos', ?, ?, ?, 'robô')").run(id, p.apagado ? 'tirado' : 'anunciado', p.quando, p.apagado || null);
    evento(id, 'postado', `postado no grupo da Choice (${p.codigo || 'sem código'})`, 'robô', p.quando);
    if (p.vendido) {
      d.prepare("UPDATE carros SET status = 'vendido', vendido_em = ?, vendido_como = 'aviso no grupo de repasse' WHERE id = ?").run(p.vendido, id);
      evento(id, 'vendido', 'marcado como vendido pelo aviso no grupo de repasse (o robô avisou no nosso post)', 'robô', p.vendido);
    }
    n++;
  }
  return n;
}

// ---------- Vendido: aviso de marketing que vira tarefa "tirar do ar" em cada canal ----------
function marcarVendido(id, { como = 'marcado na ficha', por = null, grupoJaAvisado = false } = {}) {
  const d = db();
  const c = d?.prepare('SELECT * FROM carros WHERE id = ?').get(id);
  if (!c) throw new Error('Carro não encontrado');
  if (c.status === 'vendido') return ficha(id);
  const agora = Date.now();
  d.prepare("UPDATE carros SET status = 'vendido', vendido_em = ?, vendido_como = ?, atualizado_em = ? WHERE id = ?").run(agora, como, agora, id);
  evento(id, 'vendido', `marcado como vendido (${como})`, por);
  for (const k of d.prepare("SELECT canal FROM carro_canais WHERE carro_id = ? AND status = 'anunciado'").all(id)) {
    if (k.canal === 'grupos' && grupoJaAvisado) {
      d.prepare("UPDATE carro_canais SET status = 'avisado', ate = ? WHERE carro_id = ? AND canal = 'grupos'").run(agora, id);
      continue;
    }
    criarTarefa(id, k.canal, `Tirar do ar: ${c.modelo} ${c.ano || ''} (vendido) · ${CANAIS[k.canal] || k.canal}`);
  }
  return ficha(id);
}
function criarTarefa(id, canal, texto) {
  const d = db();
  if (d.prepare("SELECT 1 FROM tarefas WHERE carro_id = ? AND canal = ? AND tipo = 'tirar_do_ar' AND feita_em IS NULL").get(id, canal)) return;
  d.prepare("INSERT INTO tarefas (carro_id, tipo, canal, texto, criada_em) VALUES (?, 'tirar_do_ar', ?, ?, ?)").run(id, canal, texto, Date.now());
}
// desfaz o vendido (marcado por engano): volta a ativo e fecha as tarefas que ainda não foram feitas
function desfazerVendido(id, por = null) {
  const d = db();
  d.prepare("UPDATE carros SET status = 'ativo', vendido_em = NULL, vendido_como = NULL, atualizado_em = ? WHERE id = ?").run(Date.now(), id);
  d.prepare("UPDATE tarefas SET desfeita_em = ?, feita_em = ?, feita_por = 'vendido desfeito' WHERE carro_id = ? AND feita_em IS NULL").run(Date.now(), Date.now(), id);
  evento(id, 'corrigido', 'vendido desfeito: o carro voltou a ativo', por);
  return ficha(id);
}

// canal anunciado / tirado do ar (marcado na ficha; Marketplace e Instagram marcam sozinhos nos próximos blocos)
function marcarCanal(id, canal, status, por = null) {
  if (!CANAIS[canal] || !['anunciado', 'tirado'].includes(status)) throw new Error('Canal ou situação inválida');
  const d = db();
  if (!d.prepare('SELECT 1 FROM carros WHERE id = ?').get(id)) throw new Error('Carro não encontrado');
  const agora = Date.now();
  d.prepare('INSERT INTO carro_canais (carro_id, canal, status, desde, ate, por) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(carro_id, canal) DO UPDATE SET status = excluded.status, desde = CASE WHEN excluded.status = \'anunciado\' THEN excluded.desde ELSE carro_canais.desde END, ate = excluded.ate, por = excluded.por')
    .run(id, canal, status, agora, status === 'tirado' ? agora : null, por);
  evento(id, status === 'anunciado' ? 'anunciado' : 'tirado', `${status === 'anunciado' ? 'anunciado' : 'tirado do ar'} em ${CANAIS[canal]}`, por);
  if (status === 'tirado') d.prepare("UPDATE tarefas SET feita_em = ?, feita_por = ? WHERE carro_id = ? AND canal = ? AND feita_em IS NULL").run(agora, por, id, canal);
  return ficha(id);
}
// tarefa feita (= tirou do ar naquele canal) e desfazer (o canal volta a anunciado e a tarefa reabre)
function concluirTarefa(tid, por = null) {
  const t = db().prepare('SELECT * FROM tarefas WHERE id = ?').get(tid);
  if (!t) throw new Error('Tarefa não encontrada');
  return marcarCanal(t.carro_id, t.canal, 'tirado', por);
}
function desfazerTarefa(tid, por = null) {
  const d = db();
  const t = d.prepare('SELECT * FROM tarefas WHERE id = ?').get(tid);
  if (!t || !t.feita_em) throw new Error('Tarefa não está feita');
  d.prepare('UPDATE tarefas SET feita_em = NULL, feita_por = NULL, desfeita_em = ? WHERE id = ?').run(Date.now(), tid);
  d.prepare("UPDATE carro_canais SET status = 'anunciado', ate = NULL WHERE carro_id = ? AND canal = ?").run(t.carro_id, t.canal);
  evento(t.carro_id, 'corrigido', `"tirado do ar" desfeito em ${CANAIS[t.canal] || t.canal}`, por);
  return ficha(t.carro_id);
}
function arquivar(id, arquivado = true, por = null) {
  db().prepare('UPDATE carros SET arquivado_em = ?, atualizado_em = ? WHERE id = ?').run(arquivado ? Date.now() : null, Date.now(), id);
  evento(id, arquivado ? 'arquivado' : 'corrigido', arquivado ? 'ficha arquivada' : 'ficha desarquivada', por);
  return ficha(id);
}

// ---------- Leitura ----------
// cliques: soma dos links dos posts do carro (a mesma fonte da tela Grupos e do Histórico)
function cliquesDe(id) {
  const est = require('./estatisticas');
  return db().prepare('SELECT id_link FROM carro_posts WHERE carro_id = ? AND id_link IS NOT NULL').all(id).reduce((s, x) => s + (est.cliquesDoLink(x.id_link) || 0), 0);
}
const abaixo = (c) => (c.fipe && c.venda ? Math.round(((c.fipe - c.venda) / c.fipe) * 1000) / 10 : null);
function resumoCarro(c) {
  const d = db();
  return {
    ...c,
    abaixoFipe: abaixo(c),
    dias: Math.floor((Date.now() - c.postado_em) / DIA),
    posts: d.prepare('SELECT COUNT(*) n FROM carro_posts WHERE carro_id = ?').get(c.id).n,
    cliques: cliquesDe(c.id),
    canais: d.prepare('SELECT canal, status, desde, ate FROM carro_canais WHERE carro_id = ?').all(c.id),
    capa: listaFotos(c.id)[0] || null,
    tarefasAbertas: d.prepare('SELECT COUNT(*) n FROM tarefas WHERE carro_id = ? AND feita_em IS NULL').get(c.id).n,
  };
}
function listar({ status = 'ativo', busca = '' } = {}) {
  const d = db();
  if (!d) return { carros: [], contagem: {} };
  const onde = status === 'arquivado' ? 'arquivado_em IS NOT NULL' : status === 'todos' ? '1=1' : 'arquivado_em IS NULL AND status = ?';
  const args = ['arquivado', 'todos'].includes(status) ? [] : [status];
  let carros = d.prepare(`SELECT * FROM carros WHERE ${onde} ORDER BY postado_em DESC LIMIT 300`).all(...args);
  if (busca) {
    const b = norm(busca);
    carros = carros.filter((c) => norm(`${c.modelo} ${c.ano} ${c.cor} ${c.grupo}`).includes(b) || d.prepare('SELECT 1 FROM carro_posts WHERE carro_id = ? AND lower(codigo) LIKE ?').get(c.id, `%${b}%`));
  }
  const contagem = {
    ativo: d.prepare("SELECT COUNT(*) n FROM carros WHERE arquivado_em IS NULL AND status = 'ativo'").get().n,
    vendido: d.prepare("SELECT COUNT(*) n FROM carros WHERE arquivado_em IS NULL AND status = 'vendido'").get().n,
    arquivado: d.prepare('SELECT COUNT(*) n FROM carros WHERE arquivado_em IS NOT NULL').get().n,
  };
  contagem.todos = contagem.ativo + contagem.vendido + contagem.arquivado;
  return { carros: carros.map(resumoCarro), contagem };
}
function ficha(id) {
  const d = db();
  const c = d?.prepare('SELECT * FROM carros WHERE id = ?').get(id);
  if (!c) throw new Error('Carro não encontrado');
  const est = require('./estatisticas');
  return {
    ...resumoCarro(c),
    fotosLista: listaFotos(id),
    fotosAte: c.postado_em + FOTOS_DIAS * DIA,
    postsLista: d.prepare('SELECT * FROM carro_posts WHERE carro_id = ? ORDER BY post_quando').all(id).map((p) => ({ ...p, cliques: p.id_link ? est.cliquesDoLink(p.id_link) || 0 : null })),
    linhaDoTempo: d.prepare('SELECT em, tipo, texto, por FROM carro_eventos WHERE carro_id = ? ORDER BY em').all(id),
    tarefas: d.prepare('SELECT * FROM tarefas WHERE carro_id = ? ORDER BY criada_em').all(id),
    nomesCanais: CANAIS,
  };
}
function tarefasAbertas() {
  const d = db();
  return d ? d.prepare('SELECT t.*, c.modelo, c.ano, c.venda FROM tarefas t JOIN carros c ON c.id = t.carro_id WHERE t.feita_em IS NULL ORDER BY t.criada_em').all() : [];
}
function tarefasFeitas(n = 20) {
  return db()?.prepare('SELECT t.*, c.modelo, c.ano FROM tarefas t JOIN carros c ON c.id = t.carro_id WHERE t.feita_em IS NOT NULL ORDER BY t.feita_em DESC LIMIT ?').all(n) || [];
}

// ---------- Limpeza das fotos (todo dia): vendido há 2 dias, mais de 30 dias, ou passou do teto ----------
function tamanhoDir(p) {
  try {
    return fs.readdirSync(p).reduce((s, f) => s + fs.statSync(path.join(p, f)).size, 0);
  } catch {
    return 0;
  }
}
function limparFotos() {
  const d = db();
  if (!d) return;
  const inicio = Date.now();
  const agora = Date.now();
  let apagadas = 0;
  const apagar = (id, motivo) => {
    fs.rmSync(path.join(DIR_FOTOS, id), { recursive: true, force: true });
    d.prepare('UPDATE carros SET fotos = 0, fotos_apagadas_em = ?, fotos_motivo = ? WHERE id = ?').run(agora, motivo, id);
    evento(id, 'fotos', `fotos apagadas do servidor (${motivo}); a ficha continua`, 'limpeza');
    apagadas++;
  };
  try {
    for (const c of d.prepare("SELECT id, status, vendido_em, postado_em FROM carros WHERE fotos > 0").all()) {
      if (c.status === 'vendido' && agora - c.vendido_em > 2 * DIA) apagar(c.id, 'vendido há mais de 2 dias');
      else if (agora - c.postado_em > FOTOS_DIAS * DIA) apagar(c.id, `mais de ${FOTOS_DIAS} dias`);
    }
    // teto de espaço: apaga das mais antigas até caber
    let total = 0;
    const comFoto = d.prepare('SELECT id FROM carros WHERE fotos > 0 ORDER BY postado_em DESC').all();
    for (const c of comFoto) {
      total += tamanhoDir(path.join(DIR_FOTOS, c.id));
      if (total > FOTOS_LIMITE) apagar(c.id, 'limite de 500 MB de fotos');
    }
    const usado = comFoto.reduce((s, c) => s + tamanhoDir(path.join(DIR_FOTOS, c.id)), 0);
    const nCom = d.prepare('SELECT COUNT(*) n FROM carros WHERE fotos > 0').get().n;
    saude.rodada('fotos', { inicio, ok: true, resumo: `${nCom} carro(s) com fotos guardadas, ${Math.round(usado / 1024 / 1024)} MB de 500 MB${apagadas ? ` · apagou as fotos de ${apagadas} carro(s)` : ''}` });
  } catch (e) {
    saude.rodada('fotos', { inicio, ok: false, resumo: 'limpeza das fotos falhou', erro: e.message });
  }
}
saude.definirEstado('fotos', () => ({ status: 'ligado', detalhe: `fotos por até ${FOTOS_DIAS} dias, teto de 500 MB` }));
const idPorPost = (quando) => db()?.prepare('SELECT carro_id FROM carro_posts WHERE post_quando = ?').get(quando)?.carro_id || null;
function iniciar(postados = []) {
  try {
    const n = importarHistorico(postados);
    if (n) console.log(`fichas criadas para ${n} post(s) antigos`);
  } catch (e) {
    console.error('importar histórico para as fichas:', e.message);
  }
  setTimeout(limparFotos, 3 * 60 * 1000).unref();
  setInterval(limparFotos, DIA).unref();
}

module.exports = { idPorPost, iniciar, registrarPost, importarHistorico, marcarVendido, desfazerVendido, marcarCanal, concluirTarefa, desfazerTarefa, arquivar, listar, ficha, tarefasAbertas, tarefasFeitas, caminhoFoto, limparFotos, assinatura, CANAIS };
