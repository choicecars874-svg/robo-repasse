// Conexão com o WhatsApp + fluxo: capturar -> filtrar -> FIPE -> logo -> aprovar -> postar.
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const config = require('./config');
const { parseAnuncio } = require('./parser');
const { montarTexto, aplicarMargem, formatarReais, linkWhatsApp } = require('./modelo');
const { completarFipe, normalizar } = require('./fipe');
const estatisticas = require('./estatisticas');
const { aplicarLogo } = require('./logo');
const { filtrarAntesDaFipe, filtrarFipe, descontoFipe, kmNumero } = require('./filtros');

const { DATA_DIR } = config;
const DIR_AUTH = path.join(DATA_DIR, 'auth');
const DIR_PEND = path.join(DATA_DIR, 'pendentes');
const ARQ_HIST = path.join(DATA_DIR, 'historico.json');
fs.mkdirSync(DIR_PEND, { recursive: true });

// Avisos/erros internos do WhatsApp ficam guardados (últimos 150) para o diagnóstico no painel
const diagnostico = [];
const logger = pino(
  { level: 'warn' },
  {
    write(linha) {
      try {
        const j = JSON.parse(linha);
        const extra = j.err?.message || j.error?.message || j.error || j.key?.remoteJid || j.jid || '';
        diagnostico.unshift(`${new Date(j.time).toLocaleTimeString('pt-BR')} ${j.level >= 50 ? 'ERRO' : 'aviso'}: ${j.msg || ''} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`.trim());
        diagnostico.length = Math.min(diagnostico.length, 150);
      } catch {}
    },
  }
);
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const aleatorio = ([min, max]) => (min + Math.random() * (max - min)) * 1000;

const estado = { status: 'iniciando', qr: null, numero: null, grupos: [], eventos: [], desde: Date.now(), ultimaLida: null, ultimaRecebida: null, reconexoesSemLer: 0, confirmadoEm: null, confirmacaoErro: null };
const saude = require('./saude');
// contagem da hora para o resumo do robô dos grupos
const contHora = { lidos: 0, postados: 0, vendidos: 0, ignorados: {}, falhas: [] };
const historico = fs.existsSync(ARQ_HIST) ? JSON.parse(fs.readFileSync(ARQ_HIST, 'utf8')) : { chaves: [], postados: [] };
const salvarHist = () => fs.writeFileSync(ARQ_HIST, JSON.stringify(historico));

const pendentes = new Map();
for (const id of fs.readdirSync(DIR_PEND)) {
  const meta = path.join(DIR_PEND, id, 'meta.json');
  if (fs.existsSync(meta)) pendentes.set(id, JSON.parse(fs.readFileSync(meta, 'utf8')));
}

let sock = null;
const buffers = new Map();
let fila = Promise.resolve();

const ARQ_EVENTOS = path.join(DATA_DIR, 'eventos.json');
try {
  estado.eventos = JSON.parse(fs.readFileSync(ARQ_EVENTOS, 'utf8'));
} catch {}

function evento(tipo, texto) {
  console.log(new Date().toLocaleTimeString('pt-BR'), tipo, texto);
  estado.eventos.unshift({ quando: Date.now(), tipo, texto });
  estado.eventos = estado.eventos.slice(0, 200);
  try {
    fs.writeFileSync(ARQ_EVENTOS, JSON.stringify(estado.eventos));
  } catch {}
  if (tipo === 'ignorado') {
    estatisticas.contarIgnorado(texto);
    const motivo = String(texto).split(' — ').pop().replace(/\s*\(.*$/, '').slice(0, 40);
    contHora.ignorados[motivo] = (contHora.ignorados[motivo] || 0) + 1;
  }
  if (tipo === 'postado') contHora.postados++;
  if (tipo === 'vendido') contHora.vendidos++;
  if (tipo === 'vendido') estatisticas.contar('vendidos');
}

// Tira "embrulhos" (mensagem temporária, visualização única, etc.) para chegar no conteúdo real
const conteudo = (m) => normalizeMessageContent(m.message) || {};
const textoDe = (m) => {
  const msg = conteudo(m);
  return msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || msg.videoMessage?.caption || '';
};
const chaveCarro = (c) => [c.modelo, c.ano, c.km, c.preco].map((x) => String(x || '').toLowerCase()).join('|');
// Mesmo carro que já capturamos nos últimos 3 dias (repostado, com preço novo ou vindo de outro grupo)?
// Mesmo modelo e ano; km parecido decide. Sem km, decide a cor.
const TRES_DIAS = 3 * 24 * 3600 * 1000;
const identidade = (c) => ({
  nome: normalizar(c.modelo || '').split(/\s+/).filter((w) => w && !/^\d/.test(w)).slice(0, 2).join(' '),
  ano: String(c.ano || '').slice(0, 4),
  km: kmNumero(c),
  cor: normalizar(c.cor || '').split(/\s+/)[0] || '',
});
function mesmoCarro(a, b) {
  if (!a.nome || a.nome !== b.nome || a.ano !== b.ano) return false;
  if (a.km && b.km) return Math.abs(a.km - b.km) <= 2000;
  if (a.cor && b.cor) return a.cor === b.cor;
  return true;
}
const capturados = []; // { ...identidade, preco, codigo, quando }
// depois de reiniciar, recupera os posts dos últimos 3 dias (os antigos não guardavam km/cor: lê do original)
for (const p of historico.postados.filter((p) => Date.now() - p.quando < TRES_DIAS)) {
  const c = p.km || p.cor || !p.textoOriginal ? p : { ...parseAnuncio(p.textoOriginal), modelo: p.modelo, ano: p.ano };
  capturados.push({ ...identidade(c), preco: p.custo, codigo: p.codigo, quando: p.quando });
}
function jaCapturado(carro) {
  const id = identidade(carro);
  return capturados.find((c) => Date.now() - c.quando < TRES_DIAS && mesmoCarro(id, c));
}
const nomeGrupo = (jid) => estado.grupos.find((g) => g.id === jid)?.nome || jid;
const jidAprovador = () => {
  const n = String(config.get().numeroAprovador || '').replace(/\D/g, '');
  return n ? `${n}@s.whatsapp.net` : null;
};

// Guarda as últimas mensagens (enviadas e recebidas): quando um celular não consegue abrir uma
// mensagem ele pede reenvio, e o WhatsApp precisa do conteúdo original (getMessage).
// Sem isso a mensagem fica "Aguardando mensagem" para quem recebe.
const guardadas = new Map();
function guardar(m) {
  if (!m?.key?.id || !m.message) return;
  guardadas.set(m.key.id, m.message);
  if (guardadas.size > 2000) guardadas.delete(guardadas.keys().next().value);
}

// Cache dos dados dos grupos (recomendado pela biblioteca para quem envia em grupos)
const cacheGrupos = new Map();
async function dadosGrupo(jid) {
  const c = cacheGrupos.get(jid);
  if (c && Date.now() - c.t < 5 * 60 * 1000) return c.d;
  return undefined;
}

async function iniciar() {
  const { state, saveCreds } = await useMultiFileAuthState(DIR_AUTH);
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({
    version,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    markOnlineOnConnect: false,
    getMessage: async (key) => guardadas.get(key.id),
    cachedGroupMetadata: dadosGrupo,
  });
  sock.ev.on('creds.update', saveCreds);
  const renovarGrupo = async (id) => {
    try {
      cacheGrupos.set(id, { t: Date.now(), d: await sock.groupMetadata(id) });
    } catch {}
  };
  sock.ev.on('groups.update', (lista) => lista.forEach((g) => renovarGrupo(g.id)));
  sock.ev.on('group-participants.update', (ev) => renovarGrupo(ev.id));

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      if (estado.status !== 'aguardando-qr') estado.desde = Date.now();
      estado.status = 'aguardando-qr';
      estado.confirmadoEm = null;
      estado.qr = await QRCode.toDataURL(qr);
      saude.alerta('whats:qr', { robo: 'vigia', nivel: 'urgente', texto: 'O WhatsApp do robô pede QR Code: os grupos estão parados até alguém escanear',
        ajuda: 'No celular do número do robô: WhatsApp → Configurações → Aparelhos conectados → Conectar aparelho → aponte a câmera para o QR Code em Configurações → Integrações → WhatsApp.' });
    }
    if (connection === 'open') {
      if (estado.status !== 'conectado') estado.desde = Date.now();
      estado.status = 'conectado';
      estado.qr = null;
      estado.numero = sock.user?.id?.split(':')[0];
      evento('ok', 'Conectado ao WhatsApp');
      saude.fechar('whats:qr', 'QR Code escaneado, WhatsApp conectado');
      setTimeout(() => confirmarWhats().catch(() => {}), 20 * 1000);
      atualizarGrupos().catch(() => {});
      setTimeout(() => limpezaUnica().catch(() => {}), 15000);
    }
    if (connection === 'close') {
      const codigo = lastDisconnect?.error?.output?.statusCode;
      if (estado.status === 'conectado') estado.desde = Date.now(); // começa a contar o tempo sem conexão
      estado.status = 'desconectado';
      estado.confirmadoEm = null;
      if (codigo === DisconnectReason.loggedOut) {
        evento('erro', 'WhatsApp desconectado. Gere um novo QR no painel.');
        saude.alerta('whats:qr', { robo: 'vigia', nivel: 'urgente', texto: 'O WhatsApp do robô foi desconectado no celular: precisa escanear o QR Code de novo',
          ajuda: 'No celular do número do robô: WhatsApp → Configurações → Aparelhos conectados → Conectar aparelho → aponte a câmera para o QR Code em Configurações → Integrações → WhatsApp.' });
        fs.rmSync(DIR_AUTH, { recursive: true, force: true });
      } else {
        evento('aviso', 'Conexão caiu, reconectando...');
      }
      setTimeout(iniciar, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) {
      try {
        guardar(m);
        const jid = m.key.remoteJid;
        // 'append' = histórico/sincronização: só aceita se for mensagem dos últimos 2 minutos
        if (type !== 'notify' && Date.now() / 1000 - Number(m.messageTimestamp || 0) > 120) continue;
        if (config.get().gruposOrigem.includes(jid) && jid !== config.get().grupoDestino) {
          estado.ultimaRecebida = Date.now();
          if (!m.message) {
            if (m.messageStubType === 2) evento('aviso', `Não consegui ler uma mensagem de ${nomeGrupo(jid)}: a criptografia do aparelho conectado ainda está sincronizando. Reenvie em alguns minutos.`);
            continue;
          }
          estado.ultimaLida = Date.now();
          contHora.lidos++;
          estado.reconexoesSemLer = 0;
          if (await tratarVendido(m)) continue;
          await receber(m);
        }
        else if (jid && jid === jidAprovador()) await comandoWhatsApp(textoDe(m));
      } catch (e) {
        evento('erro', 'Falha ao ler mensagem: ' + e.message);
      }
    }
  });
}

async function atualizarGrupos() {
  const g = await sock.groupFetchAllParticipating();
  for (const x of Object.values(g)) cacheGrupos.set(x.id, { t: Date.now(), d: x });
  estado.grupos = Object.values(g)
    .map((x) => ({
      id: x.id,
      nome: x.subject,
      membros: x.size || x.participants?.length || 0,
      sigla: siglaGrupo(x.id, x.subject),
      // grupos de Comunidade aparecem com o mesmo nome: diferencia para não confundir
      tipo: x.isCommunity ? 'comunidade (não recebe posts)' : x.isCommunityAnnounce ? 'avisos da comunidade' : x.announce ? 'só admins enviam' : '',
    }))
    .sort((a, b) => a.nome.localeCompare(b.nome));
  return estado.grupos;
}

// Fotos e texto do mesmo carro chegam em mensagens separadas: junta por remetente durante alguns segundos.
// Separa os anúncios que a mesma pessoa manda em sequência. Há grupos que misturam os dois jeitos:
// "fotos e depois o texto" e "texto e depois as fotos". Regra: cada foto fica com o texto mais
// próximo dela no tempo. Ex.: texto HR-V ... (1 min) ... foto BYD ... (3 s) ... texto BYD
// -> a foto é do BYD, não do HR-V.
// Linha do tempo de cada vendedor (textos e fotos dos últimos 10 min): serve para saber se uma foto
// está no meio de dois anúncios do mesmo vendedor (texto de um carro com foto de outro)
const linhaDoTempo = new Map();
function marcarNaLinha(chave, item) {
  const l = (linhaDoTempo.get(chave) || []).filter((x) => Date.now() - x.visto < 10 * 60 * 1000);
  l.push({ ...item, visto: Date.now() });
  linhaDoTempo.set(chave, l);
}
// Texto que parece anúncio de carro (ano, preço ou km). Conversa ("bom dia", "vendido", "chama no pv") não conta.
const pareceAnuncio = (t) => String(t || '').length >= 25 && /\b(19|20)\d{2}\b|r\$|\d{1,3}\.\d{3}|\d+\s*mil\b|\bkm\b|fipe/i.test(t);

// Fotos que estão no meio de dois anúncios do mesmo vendedor: decide por bloco de fotos (álbum),
// comparando a distância do bloco até o texto deste anúncio com a distância até o outro anúncio.
// Fica com o bloco se ele estiver claramente mais perto do texto deste anúncio (2x e pelo menos 5 s).
function separarFotosAmbiguas(chave, b) {
  if (!b.tTexto || !b.fotos.length) return 0;
  // foto que veio com o texto na legenda é deste anúncio; só as fotos soltas passam pela checagem
  const comLegenda = b.fotos.filter((f) => f.legenda);
  const soltas = b.fotos.filter((f) => !f.legenda);
  if (!soltas.length) return 0;
  const outros = (linhaDoTempo.get(chave) || []).filter((x) => x.tipo === 'texto' && x.anuncio && !b.ids.includes(x.id)).map((x) => x.t);
  if (!outros.length) return 0;
  const fotos = [...soltas].sort((a, c) => a.t - c.t);
  // blocos: fotos seguidas sem texto de anúncio (deste ou de outro) no meio
  const textos = [b.tTexto, ...outros];
  const blocos = [];
  for (const f of fotos) {
    const ult = blocos[blocos.length - 1];
    const anterior = ult && ult[ult.length - 1];
    if (anterior && !textos.some((t) => t > anterior.t && t < f.t)) ult.push(f);
    else blocos.push([f]);
  }
  const distancia = (bloco, t) => (t < bloco[0].t ? bloco[0].t - t : t > bloco[bloco.length - 1].t ? t - bloco[bloco.length - 1].t : 0);
  // Jeito do vendedor mandar: olha como começou a sequência atual dele (mensagens com menos de 3 min
  // entre uma e outra). Começou com foto = "fotos e depois texto"; começou com texto = "texto e depois fotos".
  const linha = (linhaDoTempo.get(chave) || []).filter((x) => x.tipo === 'foto' || x.anuncio).sort((a, c) => a.t - c.t);
  let inicio = linha.findIndex((x) => x.t >= fotos[0].t - 1);
  while (inicio > 0 && linha[inicio].t - linha[inicio - 1].t < 180000) inicio--;
  let comecouCom = linha[Math.max(0, inicio)]?.tipo; // 'foto' | 'texto'
  // só confia no jeito do vendedor se ele se repetiu pelo menos 2 vezes na sequência (foto→texto ou texto→foto)
  const seq = linha.slice(Math.max(0, inicio));
  const repeticoes = seq.filter((x, k) => k > 0 && seq[k - 1].tipo === comecouCom && x.tipo !== comecouCom).length;
  if (repeticoes < 2) comecouCom = undefined;
  const todosTextos = [...textos].sort((a, c) => a - c);
  const donoPelaOrdem = (bloco) =>
    comecouCom === 'foto' ? todosTextos.find((t) => t >= bloco[bloco.length - 1].t) : comecouCom === 'texto' ? [...todosTextos].reverse().find((t) => t <= bloco[0].t) : undefined;
  const ficam = [];
  for (const bloco of blocos) {
    const meu = distancia(bloco, b.tTexto);
    const outro = Math.min(...outros.map((t) => distancia(bloco, t)));
    // 1) claramente mais perto do texto deste anúncio; 2) se não, decide pela ordem em que o vendedor manda
    if ((outro > meu * 2 && outro >= meu + 5000) || donoPelaOrdem(bloco) === b.tTexto) ficam.push(...bloco);
  }
  const tiradas = soltas.length - ficam.length;
  b.fotos = b.fotos.filter((f) => comLegenda.includes(f) || ficam.includes(f));
  return tiradas;
}

async function receber(m) {
  const cfg = config.get();
  const chave = `${m.key.remoteJid}|${m.key.participant || ''}`;
  const quando = Number(m.messageTimestamp) * 1000 || Date.now();
  const novo = () => ({ grupo: m.key.remoteJid, vendedor: m.key.participantAlt || m.key.participant, fotos: [], textos: [], ids: [], tTexto: null, t0: quando, timer: null });
  const fechar = (b) => {
    clearTimeout(b.timer);
    if (buffers.get(chave) === b) buffers.delete(chave);
    // espera 1 minuto: se o vendedor mandar outro texto logo em seguida, dá para ver de quem são as fotos
    setTimeout(() => {
      const tiradas = separarFotosAmbiguas(chave, b);
      b.ambiguas = tiradas;
      if (tiradas) evento('aviso', `${nomeGrupo(b.grupo)}: ${tiradas} foto(s) estavam entre dois anúncios do mesmo vendedor e foram descartadas por segurança (fotos ambíguas)`);
      processar(b).catch((e) => evento('erro', 'Falha no anúncio: ' + e.message));
    }, (config.get().segundosConferirFotos ?? 60) * 1000);
  };

  const ehFoto = !!conteudo(m).imageMessage;
  const t = textoDe(m);
  if (ehFoto || t) marcarNaLinha(chave, { t: quando, id: m.key.id, tipo: t ? 'texto' : 'foto', anuncio: pareceAnuncio(t) });
  let b = buffers.get(chave);
  let herdadas = [];
  // um anúncio que já tem texto não recebe outro texto/legenda: é anúncio novo
  if (b && b.textos.length && t) {
    // fotos que chegaram depois do texto anterior, mas estão mais perto deste novo texto, são deste anúncio
    const anterior = b.tTexto;
    herdadas = b.fotos.filter((f) => f.t > anterior && quando - f.t <= 20000 && (quando - f.t) * 2 <= f.t - anterior);
    b.fotos = b.fotos.filter((f) => !herdadas.includes(f));
    b.ids = b.ids.filter((id) => !herdadas.some((f) => f.id === id));
    fechar(b);
    b = null;
  }
  if (!b) {
    b = novo();
    b.fotos.push(...herdadas);
    b.ids.push(...herdadas.map((f) => f.id));
    buffers.set(chave, b);
  }

  if (ehFoto && b.fotos.length < cfg.maxFotos) {
    b.fotos.push({
      t: quando,
      id: m.key.id,
      legenda: !!t, // foto com o texto na legenda: é deste anúncio, sem dúvida
      p: downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock?.updateMediaMessage }).catch((e) => {
        evento('aviso', `Não consegui baixar uma foto de ${nomeGrupo(m.key.remoteJid)}: ${e.message}`);
        return null;
      }),
    });
  }
  if (t) {
    b.textos.push(t);
    b.tTexto = quando;
  }
  b.ids.push(m.key.id);

  // texto solto depois das fotos = anúncio completo
  if (!ehFoto && t && b.fotos.length) return fechar(b);

  clearTimeout(b.timer);
  // Texto sem nenhuma foto ainda: o vendedor costuma mandar as fotos logo depois (álbum pode demorar)
  const espera = b.textos.length && !b.fotos.length ? cfg.segundosEsperandoFotos : cfg.segundosParaJuntarFotos;
  b.timer = setTimeout(() => fechar(b), espera * 1000);
}

// Limite diário de posts (conta o que já foi postado hoje + o que está na fila para postar)
let naFila = 0;
const diaSP = (t) => new Date(t).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
// Endereço público do painel (ex.: https://137-131-197-47.sslip.io), usado no link rastreável.
// Vem da configuração ou do arquivo que o instalador grava.
function urlPublica() {
  const cfg = config.get();
  if (cfg.urlPublica) return cfg.urlPublica.replace(/\/+$/, '');
  try {
    return fs.readFileSync(path.join(__dirname, '..', 'endereco-do-painel.txt'), 'utf8').trim().replace(/\/+$/, '') || null;
  } catch {
    return null;
  }
}

function postadosHoje() {
  const hoje = diaSP(Date.now());
  return historico.postados.filter((p) => diaSP(p.quando) === hoje).length + naFila;
}

// Código de origem no fim do post: sigla do grupo + hora em que o anúncio chegou. Ex.: #DR1001 = Danilo Repasse, 10:01
const PALAVRAS_SEM_SIGLA = new Set(['repasse', 'repasses', 'grupo', 'de', 'do', 'da', 'dos', 'das', 'sp', 'rj', 'mg', 'oficial', 'intermediacoes', 'intermediacao', 'automotive', 'veiculos', 'carros', 'multimarcas', 'the']);
function siglaAutomatica(nome, letras = 1) {
  const palavra = normalizar(nome).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).find((w) => w && !PALAVRAS_SEM_SIGLA.has(w));
  return `${palavra ? palavra.slice(0, letras) : 'X'}R`.toUpperCase();
}
function siglaGrupo(jid, nome = nomeGrupo(jid)) {
  const cfg = config.get();
  const manual = cfg.siglas?.[jid];
  if (manual) return manual.toUpperCase();
  const curta = siglaAutomatica(nome);
  // duas origens com a mesma sigla (ex.: Carol e REPASSE CHOICE = "CR"): a que vem depois na lista usa 2 letras ("CHR")
  const antes = cfg.gruposOrigem.slice(0, Math.max(0, cfg.gruposOrigem.indexOf(jid)));
  const conflito = antes.some((outro) => (cfg.siglas?.[outro] || siglaAutomatica(nomeGrupo(outro))).toUpperCase() === curta);
  return conflito ? siglaAutomatica(nome, 2) : curta;
}
function codigoOrigem(jid, quando) {
  // discreto, só a equipe entende: sigla + hora sem dois-pontos (#DR1001 = Danilo Repasse, 10:01)
  const hhmm = new Date(quando).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).replace(':', '');
  // dois anúncios do mesmo grupo no mesmo minuto: #DR1303, #DR1303B, #DR1303C...
  const base = `#${siglaGrupo(jid)}${hhmm}`;
  const usados = new Set([...historico.postados.filter((p) => Date.now() - p.quando < 24 * 3600 * 1000).map((p) => p.codigo), ...[...pendentes.values()].map((p) => p.origem?.codigo)]);
  let codigo = base;
  for (let i = 0; usados.has(codigo) && i < 25; i++) codigo = base + String.fromCharCode(66 + i);
  return codigo;
}

async function processar({ grupo, vendedor, fotos: todasFotos, textos, ids = [], t0 = Date.now(), tTexto = null, ambiguas = 0 }) {
  const cfg = config.get();
  // Segurança contra "texto de um carro com foto de outro": só fica a foto que chegou perto do texto
  const distMax = (cfg.segundosMaxFotoTexto || 0) * 1000;
  const downloads = distMax && tTexto ? todasFotos.filter((f) => Math.abs(f.t - tTexto) <= distMax) : todasFotos;
  const descartadas = todasFotos.length - downloads.length;
  if (descartadas) evento('aviso', `${nomeGrupo(grupo)}: ${descartadas} foto(s) chegaram longe do texto (mais de ${cfg.segundosMaxFotoTexto}s) e foram descartadas por segurança`);
  const fotos = (await Promise.all(downloads.map((f) => f.p))).filter(Boolean);
  const falharam = downloads.length - fotos.length;
  estatisticas.contar('lidos', nomeGrupo(grupo));
  evento('lendo', `${fotos.length} foto(s)${falharam ? ` (${falharam} não baixou)` : ''} e ${textos.length} texto(s) de ${nomeGrupo(grupo)}`);
  if (!textos.length) return evento('ignorado', `${nomeGrupo(grupo)} — só fotos, sem texto do anúncio`);
  if (!fotos.length && cfg.filtros.exigirFoto) {
    const inicio = textos[0].split('\n').find((l) => l.trim()) || '';
    const porque = ambiguas ? ' (fotos ambíguas: estavam entre dois anúncios do mesmo vendedor, descartadas por segurança)' : descartadas ? ' (a foto chegou longe do texto — descartada por segurança)' : falharam ? ' (a foto não baixou)' : ' (o vendedor não mandou foto)';
    return evento('ignorado', `${inicio.slice(0, 50)} — sem foto${porque}`);
  }
  const carro = parseAnuncio(textos.join('\n'));
  const nome = `${carro.modelo || textos[0].slice(0, 40)} ${carro.ano || ''}`.trim();

  const limite = cfg.limiteDiario;
  const motivo =
    filtrarAntesDaFipe(carro, cfg) ||
    (historico.chaves.includes(chaveCarro(carro)) && 'já postado') ||
    ((r) => r && `já postado (${r.codigo || 'post'} com custo ${formatarReais(r.preco)}; agora ${formatarReais(carro.preco)})`)(jaCapturado(carro)) ||
    (limite > 0 && cfg.modo === 'auto' && postadosHoje() >= limite && `limite de ${limite} posts por dia atingido (volta amanhã)`);
  if (motivo) return evento('ignorado', `${nome} — ${motivo}`);

  await completarFipe(carro, cfg, (erro) => evento('aviso', `FIPE indisponível para ${nome}: ${erro}`));
  const motivoFipe = filtrarFipe(carro, cfg, postadosHoje());
  if (motivoFipe) return evento('ignorado', `${nome} — ${motivoFipe}`);
  // No automático, sem FIPE não dá para garantir que está abaixo: não posta
  if (cfg.modo === 'auto' && !carro.fipe) return evento('ignorado', `${nome} — FIPE não encontrada${carro.fipeMotivo ? ` (${carro.fipeMotivo})` : ''}`);

  // de novo aqui: dois anúncios do mesmo carro podem ter passado juntos pela checagem lá de cima
  const repetido = jaCapturado(carro);
  if (repetido) return evento('ignorado', `${nome} — já postado (${repetido.codigo || 'post'} com custo ${formatarReais(repetido.preco)}; agora ${formatarReais(carro.preco)})`);
  capturados.push({ ...identidade(carro), preco: carro.preco, quando: Date.now() });
  const reserva = capturados[capturados.length - 1];
  const id = Date.now().toString(36);
  const dir = path.join(DIR_PEND, id);
  fs.mkdirSync(dir, { recursive: true });
  const arquivos = [];
  for (let i = 0; i < fotos.length; i++) {
    const nomeArq = `${i}.jpg`;
    fs.writeFileSync(path.join(dir, nomeArq), await aplicarLogo(fotos[i], cfg.logo));
    arquivos.push(nomeArq);
  }

  const item = {
    id,
    criadoEm: Date.now(),
    carro,
    desconto: descontoFipe(carro, cfg),
    precoVenda: aplicarMargem(carro.preco, cfg.margem),
    fotos: arquivos,
    origem: { grupo: nomeGrupo(grupo), vendedor: vendedor?.split('@')[0] || null, grupoJid: grupo, vendedorJid: vendedor, ids, recebidoEm: t0, codigo: codigoOrigem(grupo, t0) },
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(item));
  pendentes.set(id, item);
  reserva.codigo = item.origem.codigo;
  evento('capturado', `${nome} — custo ${formatarReais(carro.preco)}, FIPE ${formatarReais(carro.fipe) || '?'}`);

  if (cfg.modo === 'auto') return aprovar(id);
  const aprovador = jidAprovador();
  if (aprovador && estado.status === 'conectado') {
    const texto = `🆕 *${id}* — custo ${formatarReais(carro.preco)} → venda ${formatarReais(item.precoVenda)}\nResponda: *ok ${id}* | *nao ${id}* | *preco ${id} 58000*\n\n${montarTexto(carro, cfg, item.precoVenda)}`;
    await enviar(aprovador, arquivos.slice(0, 1).map((f) => path.join(dir, f)), texto);
  }
}

async function comandoWhatsApp(texto) {
  const m = texto.trim().toLowerCase().match(/^(ok|sim|nao|não|preco|preço)\s+(\w+)\s*([\d.,]+)?/);
  if (!m || !pendentes.has(m[2])) return;
  const [, cmd, id, valor] = m;
  if (cmd.startsWith('n')) descartar(id);
  else await aprovar(id, cmd.startsWith('p') ? parseInt(valor.replace(/\D/g, ''), 10) : undefined);
  await sock.sendMessage(jidAprovador(), { text: cmd.startsWith('n') ? `🗑️ ${id} descartado` : `✅ ${id} postado` });
}

function aprovar(id, precoVenda) {
  const item = pendentes.get(id);
  if (!item) throw new Error('Anúncio não encontrado');
  if (precoVenda) item.precoVenda = precoVenda;
  pendentes.delete(id);
  const dir = path.join(DIR_PEND, id);

  // fila com pausa aleatória entre postagens para não parecer spam
  naFila++;
  fila = fila.then(async () => {
    const cfg = config.get();
    if (!cfg.grupoDestino) throw new Error('Grupo de destino não configurado');
    item.carro.codigo = item.origem.codigo;
    // link do "Chame no WhatsApp" passa pelo painel para contar os cliques (se o painel tem endereço público)
    const base = urlPublica();
    if (base) {
      item.carro.linkCurto = `${base}/c/${id}`;
      estatisticas.registrarLink(id, { destino: linkWhatsApp(item.carro, cfg), codigo: item.origem.codigo, modelo: item.carro.modelo, ano: item.carro.ano, grupo: item.origem.grupo });
    }
    const texto = montarTexto(item.carro, cfg, item.precoVenda);
    const msg = await enviar(cfg.grupoDestino, item.fotos.map((f) => path.join(dir, f)), texto);
    historico.chaves = [...historico.chaves, chaveCarro(item.carro)].slice(-3000);
    historico.postados = [
      {
        quando: Date.now(),
        modelo: item.carro.modelo,
        ano: item.carro.ano,
        custo: item.carro.preco,
        km: item.carro.km,
        cor: item.carro.cor,
        venda: item.precoVenda,
        fipe: item.carro.fipe,
        origem: item.origem,
        codigo: item.origem.codigo,
        idLink: item.carro.linkCurto ? id : null,
        textoOriginal: (item.carro.textoOriginal || '').slice(0, 2000),
        // para responder "VENDIDO" em cima do nosso post quando o vendedor avisar
        nosso: msg?.key ? { key: msg.key, texto: texto.slice(0, 300), grupo: cfg.grupoDestino } : null,
      },
      ...historico.postados,
    ].slice(0, 500);
    naFila--;
    salvarHist();
    // ficha do carro: dados, post e fotos comprimidas (antes de apagar a pasta temporária)
    try {
      await require('./carros').registrarPost({ ...historico.postados[0] }, item.fotos.map((f) => path.join(dir, f)));
    } catch (e) {
      saude.rodada('fotos', { ok: false, resumo: `não guardou a ficha de ${item.carro.modelo}`, erro: e.message });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    estatisticas.contar('postados', item.origem.grupo);
    evento('postado', `${item.carro.modelo} ${item.carro.ano || ''} por ${formatarReais(item.precoVenda)}`);
    await esperar(aleatorio(cfg.intervaloEntrePostagens));
  }).catch((e) => {
    naFila = Math.max(0, naFila - 1);
    pendentes.set(id, item); // volta para a lista se falhar
    evento('erro', `Não postou ${item.carro.modelo}: ${e.message}`);
    contHora.falhas.push(`não postou ${item.carro.modelo}: ${e.message}`);
    saude.rodada('grupos', { ok: false, resumo: `não postou ${item.carro.modelo} ${item.carro.ano || ''}`, erro: e.message });
  });
  return fila;
}

function descartar(id) {
  pendentes.delete(id);
  fs.rmSync(path.join(DIR_PEND, id), { recursive: true, force: true });
}

async function enviar(jid, caminhosFotos, texto) {
  if (estado.status !== 'conectado') throw new Error('WhatsApp não está conectado');
  if (!caminhosFotos.length) {
    const msg = await sock.sendMessage(jid, { text: texto });
    guardar(msg);
    return msg;
  }
  let principal;
  for (let i = 0; i < caminhosFotos.length; i++) {
    const msg = await sock.sendMessage(jid, { image: fs.readFileSync(caminhosFotos[i]), ...(i === 0 ? { caption: texto } : {}) });
    guardar(msg);
    if (i === 0) principal = msg;
    await esperar(800);
  }
  return principal;
}

async function desconectar() {
  try { await sock?.logout(); } catch {}
  fs.rmSync(DIR_AUTH, { recursive: true, force: true });
}

// ---------- Carro vendido ----------
// O vendedor avisa no grupo de origem: respondendo ao próprio anúncio, editando o anúncio,
// ou escrevendo "vendido" com o nome do carro. O robô responde em cima do nosso post.
const VENDIDO = /\bvendid[oa]s?\b|\bvendeu\b|\bsold\b/i;
const PALAVRAS_GENERICAS = new Set(['carro', 'vendido', 'vendida', 'vendeu', 'flex', 'manual', 'completo', 'automatico', 'aut', 'modelo', 'ano']);

function acharPostVendido(m, texto, refId) {
  const grupo = m.key.remoteJid;
  const vendedor = m.key.participantAlt || m.key.participant;
  const ativos = historico.postados.filter((p) => p.nosso && !p.vendido && p.origem?.grupoJid === grupo);
  // 1) resposta/edição do próprio anúncio: vínculo exato
  if (refId) {
    const exato = ativos.find((p) => p.origem.ids?.includes(refId));
    if (exato) return exato;
  }
  if (texto.length > 200) return null; // texto longo é anúncio, não aviso de venda
  const recentes = ativos.filter((p) => Date.now() - p.quando < 20 * 24 * 3600 * 1000);
  // 2) nome do carro no aviso: o post com mais palavras do modelo em comum
  const palavrasAviso = new Set(normalizar(texto).split(/[^a-z0-9.]+/).filter((w) => w.length >= 2 && !PALAVRAS_GENERICAS.has(w)));
  const pontos = (p) => normalizar(`${p.modelo} ${p.ano || ''}`).split(/[^a-z0-9.]+/).filter((w) => w.length >= 2 && palavrasAviso.has(w)).length;
  const comNome = recentes.map((p) => ({ p, n: pontos(p) + (p.origem.vendedorJid === vendedor ? 0.5 : 0) })).filter((x) => x.n >= 1).sort((a, b) => b.n - a.n);
  if (comNome.length && (comNome.length === 1 || comNome[0].n > comNome[1].n)) return comNome[0].p;
  // 3) só "vendido", sem nome: se o vendedor tem um único post nosso nas últimas 48h, é esse
  const doVendedor = recentes.filter((p) => p.origem.vendedorJid === vendedor && Date.now() - p.quando < 48 * 3600 * 1000);
  return doVendedor.length === 1 ? doVendedor[0] : null;
}

// Devolve true quando a mensagem não é anúncio (aviso de venda, edição, reação) e já foi tratada
async function tratarVendido(m) {
  const bruto = m.message || {};
  const protocolo = bruto.protocolMessage || bruto.editedMessage?.message?.protocolMessage;
  if (bruto.reactionMessage) return true;
  let texto;
  let refId;
  if (protocolo) {
    if (!protocolo.editedMessage) return true; // apagou mensagem etc.: nada a fazer
    texto = textoDe({ message: protocolo.editedMessage });
    refId = protocolo.key?.id;
  } else {
    const c = conteudo(m);
    texto = textoDe(m);
    const ctx = Object.values(c).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo;
    refId = ctx?.stanzaId;
  }
  if (!texto || !VENDIDO.test(normalizar(texto))) return !!protocolo; // edição sem "vendido" é ignorada
  // anúncio ainda em montagem: descarta
  for (const [chave, b] of buffers) {
    if (refId && b.ids.includes(refId)) {
      clearTimeout(b.timer);
      buffers.delete(chave);
      evento('ignorado', `anúncio de ${nomeGrupo(b.grupo)} foi vendido antes de postar`);
      return true;
    }
  }
  const post = acharPostVendido(m, texto, refId);
  if (!post) {
    if (refId || texto.length <= 200) evento('aviso', `"Vendido" em ${nomeGrupo(m.key.remoteJid)}, mas não achei qual post nosso é: "${texto.slice(0, 60)}"`);
    return refId || texto.length <= 200; // aviso curto não vira anúncio
  }
  const cfg = config.get();
  // ficha do carro: vendido vira tarefa "tirar do ar" nos outros canais (no grupo o robô já avisa)
  try {
    const carros = require('./carros');
    const fid = carros.idPorPost(post.quando);
    if (fid) carros.marcarVendido(fid, { como: 'aviso no grupo de repasse', por: 'robô', grupoJaAvisado: cfg.avisarVendido !== false });
  } catch (e) {
    console.error('ficha vendido:', e.message);
  }
  if (cfg.avisarVendido === false) return true;
  const aviso = cfg.textoVendido.replace('{modelo}', post.modelo || '').replace('{ano}', post.ano || '').trim();
  const msg = await sock.sendMessage(post.nosso.grupo, { text: aviso }, { quoted: { key: post.nosso.key, message: { conversation: post.nosso.texto } } });
  guardar(msg);
  post.vendido = Date.now();
  salvarHist();
  evento('vendido', `${post.modelo} ${post.ano || ''} — avisado no ${nomeGrupo(post.nosso.grupo)}`);
  return true;
}

// Apaga "para todos" um post nosso no grupo (precisa ser admin; o robô postou, então pode apagar)
async function apagarPost(quando, codigo) {
  const post = historico.postados.find((p) => p.quando === Number(quando) && (p.codigo || null) === (codigo || null));
  if (!post) throw new Error('Post não encontrado no histórico');
  if (!post.nosso?.key) throw new Error('Este post é antigo e não guardou a referência da mensagem: apague pelo WhatsApp');
  if (!sock || estado.status !== 'conectado') throw new Error('WhatsApp do robô não está conectado');
  await sock.sendMessage(post.nosso.grupo, { delete: post.nosso.key });
  post.apagado = Date.now();
  salvarHist();
  evento('aviso', `Post apagado do grupo: ${post.modelo} ${post.ano || ''} ${post.codigo || ''}`);
  return { ok: true };
}

// Limpeza única pedida em 31/10: dois posts com foto de outro carro (Gol Last Edition 11:56 e BMW X5 12:04)
const ARQ_LIMPEZA = path.join(DATA_DIR, 'limpeza-31-10.feita');
async function limpezaUnica() {
  if (fs.existsSync(ARQ_LIMPEZA)) return;
  const alvos = [
    { re: /gol.*last edition/i, hora: Date.parse('2026-10-31T11:56:00-03:00') },
    { re: /bmw.*x5/i, hora: Date.parse('2026-10-31T12:04:00-03:00') },
  ];
  for (const a of alvos) {
    const post = historico.postados.find((p) => !p.apagado && a.re.test(p.modelo || '') && Math.abs(p.quando - a.hora) < 5 * 60 * 1000);
    if (!post) {
      evento('aviso', `Limpeza 31/10: não achei o post (${a.re.source}) no histórico`);
      continue;
    }
    try {
      await apagarPost(post.quando, post.codigo);
    } catch (e) {
      evento('erro', `Limpeza 31/10: não apagou ${post.modelo}: ${e.message}`);
    }
  }
  fs.writeFileSync(ARQ_LIMPEZA, new Date().toISOString());
}

// Vigia: o WhatsApp às vezes volta "conectado" mas sem receber nada dos grupos (fica surdo), ou fica
// preso reconectando. Das 8h às 21h, se passar 2 h sem ler nenhuma mensagem dos grupos de repasse,
// reconecta; se continuar surdo, reinicia o robô (o pm2 liga de novo). QR pendente não dá para resolver
// sozinho: o painel mostra o aviso em vermelho.
const HORA = 3600 * 1000;
setInterval(() => {
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }));
  const agora = Date.now();
  if (!config.get().gruposOrigem.length) return;
  if (estado.status === 'desconectado' || estado.status === 'iniciando') {
    if (agora - estado.desde > 15 * 60 * 1000) {
      evento('erro', 'WhatsApp há mais de 15 min sem conectar: reiniciando o robô');
      setTimeout(() => process.exit(1), 2000);
    }
    return;
  }
  if (estado.status !== 'conectado' || h < 8 || h >= 21) return;
  const ultima = Math.max(estado.ultimaLida || 0, estado.desde || 0);
  if (agora - ultima < 2 * HORA) return;
  estado.reconexoesSemLer++;
  if (estado.reconexoesSemLer >= 3) {
    evento('erro', 'Robô continua sem receber mensagens dos grupos: reiniciando');
    setTimeout(() => process.exit(1), 2000);
    return;
  }
  evento('aviso', `Há ${Math.round((agora - ultima) / HORA)} h sem receber mensagens dos grupos de repasse: reconectando o WhatsApp`);
  estado.desde = agora;
  try {
    sock?.end?.(new Error('vigia: sem mensagens dos grupos'));
  } catch {
    setTimeout(iniciar, 3000);
  }
}, 10 * 60 * 1000).unref();

// Estado de verdade: "conectado" só vale se o WhatsApp responder a uma consulta (dados do grupo de destino).
// Roda a cada 10 min e grava a rodada do vigia.
async function confirmarWhats() {
  const inicio = Date.now();
  const cfg = config.get();
  if (estado.status !== 'conectado' || !sock) {
    const min = Math.round((Date.now() - estado.desde) / 60000);
    const resumo = estado.status === 'aguardando-qr' ? `esperando QR Code há ${min} min` : `WhatsApp ${estado.status} há ${min} min`;
    saude.rodada('vigia', { inicio, ok: false, resumo, erro: resumo, alertar: min >= 5 });
    return false;
  }
  try {
    const alvo = cfg.grupoDestino || cfg.gruposOrigem[0];
    const r = await Promise.race([alvo ? sock.groupMetadata(alvo) : sock.fetchStatus?.(sock.user.id), new Promise((_, n) => setTimeout(() => n(new Error('o WhatsApp não respondeu em 20 s')), 20000))]);
    if (alvo && !r?.id) throw new Error('resposta vazia do WhatsApp');
    estado.confirmadoEm = Date.now();
    estado.confirmacaoErro = null;
    const ult = estado.ultimaLida ? `última mensagem dos grupos há ${Math.round((Date.now() - estado.ultimaLida) / 60000)} min` : 'nenhuma mensagem dos grupos desde que ligou';
    saude.rodada('vigia', { inicio, ok: true, resumo: `confirmado com o WhatsApp · ${ult}` });
    return true;
  } catch (e) {
    estado.confirmacaoErro = e.message;
    saude.rodada('vigia', { inicio, ok: false, resumo: 'o WhatsApp não confirmou a conexão', erro: e.message });
    return false;
  }
}
setTimeout(() => confirmarWhats().catch(() => {}), 60 * 1000).unref();
setInterval(() => confirmarWhats().catch(() => {}), 10 * 60 * 1000).unref();
// resumo de cada hora do robô dos grupos
setInterval(() => {
  const ign = Object.entries(contHora.ignorados).sort((a, b) => b[1] - a[1]);
  const nIgn = ign.reduce((s, [, n]) => s + n, 0);
  const falhas = contHora.falhas.length;
  const partes = [`leu ${contHora.lidos} mensagem(ns)`, `postou ${contHora.postados} carro(s)`];
  if (nIgn) partes.push(`ignorou ${nIgn} (${ign.slice(0, 3).map(([m, n]) => `${n} ${m}`).join(', ')})`);
  if (contHora.vendidos) partes.push(`${contHora.vendidos} aviso(s) de vendido`);
  if (falhas) partes.push(`${falhas} post(s) falharam`);
  const ok = !(falhas && !contHora.postados);
  saude.rodada('grupos', { inicio: Date.now() - 60 * 60 * 1000, ok, resumo: 'Nesta hora: ' + partes.join(', '), erro: ok ? null : contHora.falhas[0] });
  Object.assign(contHora, { lidos: 0, postados: 0, vendidos: 0, ignorados: {}, falhas: [] });
}, 60 * 60 * 1000).unref();
saude.definirEstado('grupos', () => {
  const cfg = config.get();
  if (!cfg.gruposOrigem.length || !cfg.grupoDestino) return { status: 'nao_comecou', detalhe: 'grupos de origem e de destino ainda não escolhidos em Configurações' };
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false }));
  const confirmado = estado.confirmadoEm && Date.now() - estado.confirmadoEm < 25 * 60 * 1000;
  let saudeG = null;
  if (!confirmado) saudeG = 'falha';
  else if (h >= 8 && h < 21 && Date.now() - Math.max(estado.ultimaLida || 0, estado.desde || 0) > 3 * 3600 * 1000) saudeG = 'atrasado';
  return { status: 'ligado', saude: saudeG, detalhe: `${cfg.modo === 'aprovacao' ? 'aprovar antes de postar' : 'posta automático'} · ${cfg.gruposOrigem.length} grupo(s) de origem` };
});
saude.definirEstado('vigia', () => ({ status: 'ligado' }));

// texto simples para um número (resumo diário da central)
async function enviarTexto(numero, texto) {
  if (estado.status !== 'conectado' || !sock) throw new Error('WhatsApp do robô não está conectado');
  const [existe] = await sock.onWhatsApp(String(numero).replace(/\D/g, ''));
  if (!existe?.exists) throw new Error('esse número não tem WhatsApp');
  return enviar(existe.jid, [], texto);
}

async function enviarTeste(jid) {
  await enviar(jid, [], '✅ Teste do Robô de Repasse da Choice Cars. Pode apagar esta mensagem.');
  evento('ok', `Mensagem de teste enviada para ${nomeGrupo(jid)}`);
}

module.exports = {
  enviarTexto,
  apagarPost,
  receber, // usado nos testes
  _teste: { usarSocket: (s) => (sock = s), tratarVendido, siglaGrupo },
  diagnostico,
  iniciar,
  enviarTeste,
  estado,
  historico,
  pendentes,
  aprovar,
  descartar,
  desconectar,
  atualizarGrupos,
  DIR_PEND,
};
