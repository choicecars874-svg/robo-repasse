const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const robo = require('./robo');
const { iniciarPainel } = require('./painel');

iniciarPainel();
robo.iniciar();
const config = require('./config');
// comercial desligado (CRM agora é o Car Million): não lê o LeadsOK nem conecta os WhatsApps dos vendedores
if (config.get().comercialAtivo) require('./leadsok/coletor').iniciar();
require('./cockpit').iniciar(); // idem: só depois que o login do Cockpit for cadastrado // só coleta depois que o login do LeadsOK for cadastrado no painel
require('./backup').iniciar();
require('./carros').iniciar(robo.historico.postados);
if (config.get().comercialAtivo) require('./sdrWhats').iniciar(); // WhatsApp do SDR: só conecta se já tiver sido conectado pelo QR no painel

process.on('unhandledRejection', (e) => console.error('Erro não tratado:', e));

// Atualização automática feita pelo próprio robô (não depende do cron do servidor):
// a cada 30 min busca versão nova no GitHub; se houver, baixa e reinicia.
const RAIZ = path.join(__dirname, '..');
// versão que está rodando de verdade: o atualizar.sh usa para saber se falta reiniciar
try {
  fs.writeFileSync(path.join(RAIZ, '.versao-rodando'), require('child_process').execSync('git rev-parse HEAD', { cwd: RAIZ }).toString().trim());
} catch {}
const saude = require('./saude');
saude.iniciar();
let versaoCurta = '';
try {
  versaoCurta = require('child_process').execSync('git rev-parse --short HEAD', { cwd: RAIZ }).toString().trim();
} catch {}
saude.rodada('atualizacao', { ok: true, resumo: `central iniciada na versão ${versaoCurta || '?'}` });
// O resultado de cada atualização fica no log do atualizar.sh: a cada rodada, lê o que foi escrito desde a anterior
const LOG_ATUALIZACAO = '/tmp/robo-atualizacao.log';
let posLog = (() => { try { return fs.statSync(LOG_ATUALIZACAO).size; } catch { return 0; } })();
function lerResultadoAtualizacao() {
  let novo = '';
  try {
    const tam = fs.statSync(LOG_ATUALIZACAO).size;
    if (tam < posLog) posLog = 0;
    const fd = fs.openSync(LOG_ATUALIZACAO, 'r');
    const buf = Buffer.alloc(Math.min(tam - posLog, 64 * 1024));
    fs.readSync(fd, buf, 0, buf.length, Math.max(posLog, tam - buf.length));
    fs.closeSync(fd);
    posLog = tam;
    novo = buf.toString('utf8');
  } catch {}
  const linhas = novo.split('\n').map((l) => l.replace(/^\w{3} \w{3} +\d+ [\d:]+ \w+ \d{4} /, '').trim()).filter(Boolean);
  if (!linhas.length) return saude.rodada('atualizacao', { ok: true, resumo: 'conferiu: nada novo no registro de atualização' });
  const ultima = linhas[linhas.length - 1];
  const falhou = linhas.find((l) => /não respondeu|npm falhou|falhou antes/.test(l));
  if (falhou) return saude.rodada('atualizacao', { ok: false, resumo: 'a atualização falhou e voltou para a versão anterior', erro: falhou });
  const atualizou = linhas.find((l) => /^atualizando/.test(l));
  saude.rodada('atualizacao', { ok: true, resumo: atualizou ? atualizou.replace('atualizando', 'atualizou de') : /pouca memória/.test(ultima) ? 'atualização adiada: pouca memória livre' : ultima });
}
if (fs.existsSync(path.join(RAIZ, '.git')) && fs.existsSync(path.join(RAIZ, 'atualizar.sh'))) {
  saude.definirEstado('atualizacao', () => ({ status: 'ligado', detalhe: `versão ${versaoCurta}` }));
  const atualizar = () => {
    lerResultadoAtualizacao();
    // roda solto (o bash intermediário sai na hora): quando o pm2 reinicia o robô, não mata a atualização junto
    spawn('bash', ['-c', 'nohup setsid bash atualizar.sh >> /tmp/robo-atualizacao.log 2>&1 < /dev/null &'], { cwd: RAIZ, detached: true, stdio: 'ignore' }).unref();
  };
  setTimeout(atualizar, 2 * 60 * 1000);
  setInterval(atualizar, 30 * 60 * 1000);
}
