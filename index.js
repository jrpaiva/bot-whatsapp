'use strict';

const cron = require('node-cron');
const qrcode = require('qrcode');
const express = require('express');
const fs = require('fs');
const path = require('path');
const archiver = require('archiver');
const unzipper = require('unzipper');
const pino = require('pino');
const WebSocket = require('ws');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

// Supabase v2 precisa de WebSocket explícito no Node 20 usado pelo Render.
// Sem isso o processo cai antes de iniciar o servidor.
if (!globalThis.WebSocket) globalThis.WebSocket = WebSocket;

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.BAILEYS_AUTH_DIR || process.env.WPP_TOKEN_DIR || '/tmp/baileys-auth';
const CONFIG_FILE = process.env.BOT_CONFIG_FILE || path.join('/tmp', 'bot_config.json');
const PREDEF_FILE = process.env.BOT_PREDEFINIDAS_FILE || path.join('/tmp', 'predefinidas.json');
const BRASILIA_TZ = 'America/Sao_Paulo';
const STARTED_AT = new Date();
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';
const MCP_ENDPOINT = process.env.MCP_ENDPOINT || '/mcp';
const LOG_MAX = Number(process.env.LOG_MAX_ENTRIES || 180);
const LOG_CLEAR_H = Number(process.env.LOG_AUTO_CLEAR_HOURS || 12);
const MEM_WARN_MB = Number(process.env.MEMORY_WARN_MB || 360);
const MEM_RESTART_MB = Number(process.env.MEMORY_RESTART_MB || 470);
const PAIRING_WAIT_MS = Number(process.env.PAIRING_WAIT_MS || 90000);
const RECONNECT_DELAY_MS = Number(process.env.RECONNECT_DELAY_MS || 5000);
const SESSION_AUTOSAVE_MS = Number(process.env.SESSION_AUTOSAVE_MS || 21600000); // 6h padrão; evita backup repetido de sessão idêntica
const MARK_ONLINE_ON_CONNECT = String(process.env.MARK_ONLINE_ON_CONNECT || 'false').toLowerCase() === 'true';
const SEND_TIMEOUT_MS = Number(process.env.SEND_TIMEOUT_MS || 45000);
const DEBUG_SEND = String(process.env.DEBUG_SEND || 'true').toLowerCase() !== 'false';
const SEND_RETRY_ATTEMPTS = Number(process.env.SEND_RETRY_ATTEMPTS || 2);
const SEND_RETRY_DELAY_MS = Number(process.env.SEND_RETRY_DELAY_MS || 2500);
const RESET_ON_PERSISTENT_NO_SESSIONS = String(process.env.RESET_ON_PERSISTENT_NO_SESSIONS || 'true').toLowerCase() !== 'false';
const DELETE_REMOTE_SESSION_ON_AUTH_ERROR = String(process.env.DELETE_REMOTE_SESSION_ON_AUTH_ERROR || 'true').toLowerCase() !== 'false';
const DEBUG_GROUP_EVENTS = String(process.env.DEBUG_GROUP_EVENTS || 'false').toLowerCase() === 'true';
const GROUPS_CACHE_TTL_MS = Number(process.env.GROUPS_CACHE_TTL_MS || 30 * 60 * 1000);
const GROUPS_FETCH_MIN_INTERVAL_MS = Number(process.env.GROUPS_FETCH_MIN_INTERVAL_MS || 5 * 60 * 1000);
const GROUPS_RATE_LIMIT_LOG_MS = Number(process.env.GROUPS_RATE_LIMIT_LOG_MS || 10 * 60 * 1000);
const SESSION_BACKUP_ONLY_ON_CHANGE = String(process.env.SESSION_BACKUP_ONLY_ON_CHANGE || 'true').toLowerCase() !== 'false';

// IA orquestradora (tudo desligado por padrão: sem estas variáveis o bot funciona como antes)
// PANEL_AUTH=true exige token nas rotas /api/* (exceto /api/health). Token: PANEL_TOKEN ou, se vazio, MCP_AUTH_TOKEN.
const PANEL_AUTH = String(process.env.PANEL_AUTH || 'false').toLowerCase() === 'true';
const PANEL_TOKEN = process.env.PANEL_TOKEN || process.env.MCP_AUTH_TOKEN || '';
// Encaminha mensagens recebidas de números permitidos para um webhook (ex.: n8n).
const INBOUND_WEBHOOK_URL = process.env.INBOUND_WEBHOOK_URL || '';
const INBOUND_WEBHOOK_SECRET = process.env.INBOUND_WEBHOOK_SECRET || '';
const INBOUND_ALLOWED = String(process.env.INBOUND_ALLOWED_NUMBERS || '').split(/[\s,;]+/).map(v => v.replace(/\D/g, '')).filter(Boolean);
const INBOUND_ALLOW_GROUPS = String(process.env.INBOUND_ALLOW_GROUPS || 'false').toLowerCase() === 'true';
const INBOUND_AUDIO_MAX_BYTES = Number(process.env.INBOUND_AUDIO_MAX_BYTES || 2 * 1024 * 1024);
const INBOUND_TIMEOUT_MS = Number(process.env.INBOUND_TIMEOUT_MS || 20000);
const AUDIO_SEND_MAX_BYTES = Number(process.env.AUDIO_SEND_MAX_BYTES || 5 * 1024 * 1024);
// Enquanto a IA prepara a resposta: "digitando..." (texto) ou "gravando áudio..." (áudio) e marca como lida.
const INBOUND_PRESENCE = String(process.env.INBOUND_PRESENCE || 'true').toLowerCase() !== 'false';
const INBOUND_PRESENCE_MAX_MS = Number(process.env.INBOUND_PRESENCE_MAX_MS || 90000);
const INBOUND_MARK_READ = String(process.env.INBOUND_MARK_READ || 'true').toLowerCase() !== 'false';

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY, { realtime: { transport: WebSocket } }) : null;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'whatsapp-sessions';
const SUPABASE_SESSION_PATH = process.env.SUPABASE_SESSION_PATH || 'baileys-auth.zip';
const SUPABASE_CONFIG_PATH = process.env.SUPABASE_CONFIG_PATH || 'bot_config.json';
const SUPABASE_PREDEF_PATH = process.env.SUPABASE_PREDEFINIDAS_PATH || 'predefinidas.json';

app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));

const tokenOk = (got, want) => {
    const a = Buffer.from(String(got || '')), b = Buffer.from(String(want || ''));
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
};
// Rotas /api/* com token opcional. /api/health fica aberta para o Uptime Robot.
app.use('/api', (req, res, next) => {
    if (!PANEL_AUTH || req.path === '/health') return next();
    if (!PANEL_TOKEN) return res.status(503).json({ ok: false, msg: 'PANEL_AUTH ligado, mas PANEL_TOKEN/MCP_AUTH_TOKEN vazio.' });
    const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() || String(req.headers['x-panel-token'] || '');
    if (!tokenOk(t, PANEL_TOKEN)) return res.status(401).json({ ok: false, msg: 'Token do painel inválido.' });
    next();
});

const mkdir = p => { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); };
const wait = ms => new Promise(r => setTimeout(r, ms));
const errMsg = e => e ? [e.message, e.status, e.code, e.name].filter(Boolean).join(' | ') || String(e) : 'desconhecido';
const sanitize = t => String(t || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[^\S\n\t]+$/gm, '').trim();
const reqSup = () => { if (!supabase) throw new Error('Supabase não configurado'); };
const jidClean = jid => String(jid || '').trim();
const toGroupJid = id => {
    const v = jidClean(id);
    if (!v) return '';
    if (v.includes('@')) return v;
    return `${v}@g.us`;
};
const toUserJid = id => {
    const v = String(id || '').replace(/\D/g, '');
    if (!v) return '';
    return `${v}@s.whatsapp.net`;
};

const sleepReject = (ms, label = 'operação') => new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} excedeu ${Math.round(ms / 1000)}s`)), ms);
    t.unref?.();
});
const withTimeout = (promise, ms, label) => Promise.race([promise, sleepReject(ms, label)]);
const shortJson = obj => {
    try {
        return JSON.stringify(obj, (k, v) => {
            if (typeof v === 'bigint') return v.toString();
            if (Buffer.isBuffer(v)) return `[Buffer ${v.length}]`;
            if (v instanceof Uint8Array) return `[Uint8Array ${v.length}]`;
            return v;
        }).slice(0, 800);
    } catch { return String(obj).slice(0, 800); }
};
const msgKeyInfo = key => key ? `id=${key.id || ''} jid=${key.remoteJid || ''} fromMe=${key.fromMe === true}` : 'sem key';

const isNoSessionErr = e => /no sessions|sessionerror|session error/i.test(errMsg(e) + ' ' + String(e?.stack || ''));
const safeErrorDetails = e => ({
    message: e?.message || String(e || ''),
    name: e?.name || '',
    code: e?.code || e?.status || e?.output?.statusCode || '',
    stack: DEBUG_SEND ? String(e?.stack || '').split('\n').slice(0, 7).join('\n') : undefined
});

let baileys = null;
let DisconnectReason = {};
let makeWASocket = null;
let useMultiFileAuthState = null;
let fetchLatestBaileysVersion = null;
let makeCacheableSignalKeyStore = null;
let downloadMediaMessage = null;
let baileysPackageVersion = '';

async function loadBaileys() {
    if (baileys) return baileys;

    const tryImport = async name => {
        try { return await import(name); }
        catch (e) { return null; }
    };

    // Preferimos o pacote oficial atual. Mantemos fallback para o alias antigo
    // para evitar quebrar deploys com cache antigo.
    baileys = await tryImport('@whiskeysockets/baileys') || await tryImport('baileys');
    if (!baileys) throw new Error('Pacote Baileys não instalado');

    const roots = [baileys, baileys.default, baileys.default?.default].filter(Boolean);
    const firstFn = (...values) => values.find(v => typeof v === 'function');
    const firstVal = (...values) => values.find(v => v !== undefined && v !== null);

    makeWASocket = firstFn(
        ...roots.map(m => m.makeWASocket),
        ...roots.map(m => m.default),
        baileys.makeWASocket,
        baileys.default
    );

    useMultiFileAuthState = firstFn(...roots.map(m => m.useMultiFileAuthState));
    fetchLatestBaileysVersion = firstFn(...roots.map(m => m.fetchLatestBaileysVersion));
    makeCacheableSignalKeyStore = firstFn(...roots.map(m => m.makeCacheableSignalKeyStore));
    downloadMediaMessage = firstFn(...roots.map(m => m.downloadMediaMessage));
    try {
        const pkg = require('@whiskeysockets/baileys/package.json');
        baileysPackageVersion = pkg?.version || '';
    } catch {
        try { baileysPackageVersion = require('baileys/package.json')?.version || ''; } catch {}
    }
    DisconnectReason = firstVal(...roots.map(m => m.DisconnectReason), {});

    if (!makeWASocket || !useMultiFileAuthState) {
        const keys = roots.map(m => Object.keys(m || {}).slice(0, 30).join(',')).join(' | ');
        throw new Error(`Baileys carregou, mas exports esperados não foram encontrados. Exports: ${keys}`);
    }
    return baileys;
}

const brasil = () => {
    const fmt = new Intl.DateTimeFormat('pt-BR', { timeZone: BRASILIA_TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'long' });
    const p = Object.fromEntries(fmt.formatToParts(new Date()).map(x => [x.type, x.value]));
    return { data: `${p.day}/${p.month}/${p.year}`, hora: `${p.hour}:${p.minute}`, diaSemana: p.weekday || '', saudacao: Number(p.hour) < 12 ? 'Bom dia' : Number(p.hour) < 18 ? 'Boa tarde' : 'Boa noite' };
};

let config = { agendamentos: [] };
let qrDataURL = null;
let qrString = null;
let botStatus = 'Inicializando...';
let botState = 'starting';
let botConnected = false;
let client = null;
let scheduledJobs = {};
let logs = [];
let restarting = false;
let memWarn = false;
let reconnectTimer = null;
let shuttingDown = false;
let startPromise = null;
let pairingPhone = '';
let pairingRequestedFor = '';
let lastPairingCode = '';
let pairingWaiters = [];
let authSaveTimer = null;
let groupsCache = { list: null, at: 0, building: false };
let groupsMetadataCache = {};
let lastCredsUpdateAt = 0;
let sessionUnhealthy = false;
let hardResetScheduled = false;
let lastSessionBackupHash = '';
let lastSessionBackupAt = 0;
let lastGroupsFetchAt = 0;
let lastGroupsRateLimitLogAt = 0;


const getClient = () => (client && botConnected ? client : null);
const invalCache = (clearMetadata = false) => { groupsCache = { list: null, at: 0, building: false }; if (clearMetadata) groupsMetadataCache = {}; };
const setState = (s, msg) => { botState = s; botStatus = msg; };
const markSessionUnhealthy = reason => { sessionUnhealthy = true; log('Sessão', `Sessão marcada como inválida: ${reason}`); };
async function deleteRemoteSessionQuiet(reason) {
    if (!supabase || !DELETE_REMOTE_SESSION_ON_AUTH_ERROR) return;
    try { await delSessionRemote(); log('Sessão', `Backup remoto removido (${reason}).`); }
    catch (e) { log('Aviso', `Não removi backup remoto (${reason})`, errMsg(e)); }
}

const log = (type, msg, extra = null) => {
    const full = extra ? `${msg} — ${extra}` : msg;
    logs.unshift({ type, msg: full, time: new Date().toLocaleTimeString('pt-BR', { timeZone: BRASILIA_TZ }) });
    if (logs.length > LOG_MAX) logs.length = LOG_MAX;
    console.log(`[${type}] ${full}`);
};

const logMem = force => {
    const m = process.memoryUsage();
    const r = Math.round(m.rss / 1024 / 1024), h = Math.round(m.heapUsed / 1024 / 1024), t = Math.round(m.heapTotal / 1024 / 1024), e = Math.round(m.external / 1024 / 1024);
    const s = `rss=${r}MB heap=${h}/${t}MB ext=${e}MB`;
    if (force) { log('Sistema', `Memória: ${s}`); return; }
    if (r >= MEM_WARN_MB && !memWarn) { memWarn = true; log('Aviso', `Memória alta: ${s}.`); }
    if (r < MEM_WARN_MB - 60) memWarn = false;
    if (r >= MEM_RESTART_MB) {
        log('Aviso', `Memória crítica (${r}MB). Reiniciando socket...`);
        reiniciarBot(true);
    }
};

process.on('uncaughtException', e => { log('Erro', 'Exceção', errMsg(e)); console.error(e); });
process.on('unhandledRejection', e => { log('Erro', 'Rejeição', errMsg(e)); console.error(e); });

log('Sistema', `PID=${process.pid} Logs=${LOG_MAX} Limpeza=${LOG_CLEAR_H}h Motor=Baileys`);
logMem(true);
if (LOG_CLEAR_H > 0) setInterval(() => {
    const removed = logs.length;
    logs = [];
    log('Logs', `Limpeza automática executada — removidos ${removed} registros — intervalo=${LOG_CLEAR_H}h`);
    logMem(true);
}, LOG_CLEAR_H * 3600000).unref();
setInterval(() => logMem(false), 300000).unref();

const defaultConfig = () => ({ agendamentos: [] });
const parseDays = expr => {
    if (!expr || expr === '*') return [0, 1, 2, 3, 4, 5, 6];
    const s = new Set();
    String(expr).split(',').forEach(p => {
        if (p.includes('-')) { const [a, b] = p.split('-').map(Number); if (Number.isInteger(a) && Number.isInteger(b)) for (let d = a; d <= b; d++) s.add(d); }
        else { const d = Number(p); if (Number.isInteger(d)) s.add(d); }
    });
    return [...s].filter(d => d >= 0 && d <= 6).sort();
};
const buildCron = (horario, dias) => {
    const [hr = '12', mn = '00'] = String(horario || '12:00').split(':');
    const h = Math.min(Math.max(parseInt(hr, 10) || 0, 0), 23);
    const m = Math.min(Math.max(parseInt(mn, 10) || 0, 0), 59);
    const ds = Array.isArray(dias) && dias.length ? [...new Set(dias.map(Number).filter(d => d >= 0 && d <= 6))].sort().join(',') : '*';
    return `${m} ${h} * * ${ds}`;
};
const normAg = ag => {
    const d = ag.diasSemana, h = ag.horario || '12:00';
    const dias = Array.isArray(d) ? d.map(Number).filter(x => x >= 0 && x <= 6).sort() : parseDays('');
    return { ...ag, grupo: ag.grupo || '', grupoId: ag.grupoId || '', diasSemana: dias, horario: h, cron: buildCron(h, dias) };
};
const normCfg = cfg => {
    const base = cfg && typeof cfg === 'object' ? cfg : defaultConfig();
    return { ...base, agendamentos: (Array.isArray(base.agendamentos) ? base.agendamentos : []).map(normAg) };
};
const loadCfg = () => {
    try { if (fs.existsSync(CONFIG_FILE)) return normCfg(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); }
    catch (e) { log('Config', `Erro: ${e.message}`); }
    return defaultConfig();
};
const saveCfg = c => { mkdir(path.dirname(CONFIG_FILE)); fs.writeFileSync(CONFIG_FILE, JSON.stringify(normCfg(c), null, 2)); };
const applyVars = (msg, grupo = '') => {
    const p = brasil();
    const v = { grupo, data: p.data, hora: p.hora, diaSemana: p.diaSemana, saudacao: p.saudacao };
    return String(msg || '').replace(/{{\s*([\w.-]+)\s*}}/g, (_, k) => Object.prototype.hasOwnProperty.call(v, k) ? String(v[k]) : `{{${k}}`);
};

const saveCfgRemote = async () => {
    reqSup(); saveCfg(config);
    const buf = fs.readFileSync(CONFIG_FILE);
    const { error } = await supabase.storage.from(SUPABASE_BUCKET).upload(SUPABASE_CONFIG_PATH, buf, { contentType: 'application/json', upsert: true });
    if (error) throw error;
};
const loadCfgRemote = async () => {
    if (!supabase) return false;
    try {
        const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(SUPABASE_CONFIG_PATH);
        if (error) return false;
        const r = normCfg(JSON.parse(await data.text()));
        mkdir(path.dirname(CONFIG_FILE));
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(r, null, 2));
        config = r;
        log('Config', `Restaurados: ${r.agendamentos.length} agendamentos`);
        return true;
    } catch (e) { log('Erro', 'Falha config', errMsg(e)); return false; }
};

const normPredef = data => {
    const arr = Array.isArray(data) ? data : [];
    return arr.map(x => ({ id: x.id || Date.now() + Math.floor(Math.random() * 1000), titulo: String(x.titulo || x.nome || '').trim(), mensagem: String(x.mensagem || '').trim() })).filter(x => x.titulo || x.mensagem);
};
const loadPredefLocal = () => { try { if (fs.existsSync(PREDEF_FILE)) return normPredef(JSON.parse(fs.readFileSync(PREDEF_FILE, 'utf8'))); } catch (e) { log('Erro', 'Predef local', errMsg(e)); } return []; };
const savePredefLocal = d => { mkdir(path.dirname(PREDEF_FILE)); fs.writeFileSync(PREDEF_FILE, JSON.stringify(normPredef(d), null, 2)); };
const savePredefRemote = async data => {
    const d = normPredef(data); savePredefLocal(d);
    if (!supabase) return;
    const buf = Buffer.from(JSON.stringify(d, null, 2));
    const { error } = await supabase.storage.from(SUPABASE_BUCKET).upload(SUPABASE_PREDEF_PATH, buf, { contentType: 'application/json', upsert: true });
    if (error) throw error;
};
const loadPredefRemote = async () => {
    if (!supabase) return loadPredefLocal();
    try {
        const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(SUPABASE_PREDEF_PATH);
        if (error) return loadPredefLocal();
        const d = normPredef(JSON.parse(await data.text()));
        savePredefLocal(d);
        return d;
    } catch { return loadPredefLocal(); }
};

async function zipDir(src, out) {
    mkdir(path.dirname(out));
    return new Promise((res, rej) => {
        const output = fs.createWriteStream(out);
        const archive = archiver('zip', { zlib: { level: 9 } });
        output.on('close', res);
        archive.on('error', rej);
        archive.pipe(output);
        archive.directory(src, false);
        archive.finalize();
    });
}
async function hashDirFiles(src) {
    const h = crypto.createHash('sha256');
    if (!fs.existsSync(src)) return '';
    const names = fs.readdirSync(src).sort();
    for (const name of names) {
        const full = path.join(src, name);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        h.update(name); h.update(':'); h.update(String(st.size)); h.update(':');
        h.update(fs.readFileSync(full)); h.update('\n');
    }
    return h.digest('hex');
}
const saveSessionRemote = async (opts = {}) => {
    const { manual = false, reason = manual ? 'manual' : 'auto' } = opts || {};
    reqSup();
    if (!fs.existsSync(AUTH_DIR)) throw new Error('Sessão local não existe');
    const files = [];
    try {
        for (const f of fs.readdirSync(AUTH_DIR)) {
            const full = path.join(AUTH_DIR, f);
            const st = fs.statSync(full);
            if (st.isFile()) files.push({ name: f, bytes: st.size });
        }
    } catch {}
    const currentHash = await hashDirFiles(AUTH_DIR);
    if (!manual && SESSION_BACKUP_ONLY_ON_CHANGE && currentHash && currentHash === lastSessionBackupHash) {
        return { path: SUPABASE_SESSION_PATH, bytes: 0, kb: 0, files: files.length, connected: botConnected, skipped: true, reason: 'sem alterações' };
    }
    if (manual) log('Sessão', `Backup manual iniciado (${reason}) — arquivos=${files.length} conectado=${botConnected ? 'sim' : 'não'}`);
    const tmp = `/tmp/baileys_auth_${Date.now()}.zip`;
    await zipDir(AUTH_DIR, tmp);
    const buf = fs.readFileSync(tmp);
    await fs.promises.rm(tmp, { force: true });
    if (!buf.length) throw new Error('Backup gerado vazio');
    const { error } = await supabase.storage.from(SUPABASE_BUCKET).upload(SUPABASE_SESSION_PATH, buf, { contentType: 'application/zip', upsert: true });
    if (error) throw error;
    lastSessionBackupHash = currentHash;
    lastSessionBackupAt = Date.now();
    if (manual) log('Sessão', `Backup manual salvo no Supabase — arquivo=${SUPABASE_SESSION_PATH} tamanho=${Math.round(buf.length / 1024)}KB arquivos=${files.length}`);
    return { path: SUPABASE_SESSION_PATH, bytes: buf.length, kb: Math.round(buf.length / 1024), files: files.length, connected: botConnected, skipped: false };
};
const delSessionRemote = async () => {
    reqSup();
    const { error } = await supabase.storage.from(SUPABASE_BUCKET).remove([SUPABASE_SESSION_PATH]);
    if (error) throw error;
};
const rmrf = async p => { if (fs.existsSync(p)) await fs.promises.rm(p, { recursive: true, force: true }); mkdir(p); };
async function hardResetSession(reason = 'reset') {
    if (hardResetScheduled) return;
    hardResetScheduled = true;
    markSessionUnhealthy(reason);
    log('Sessão', `Reset forte iniciado: ${reason}`);
    try { await pararBot(true); } catch {}
    try { await rmrf(AUTH_DIR); } catch (e) { log('Aviso', 'Falha limpando sessão local', errMsg(e)); }
    await deleteRemoteSessionQuiet(reason);
    sessionUnhealthy = false;
    hardResetScheduled = false;
    qrDataURL = null; qrString = null; lastPairingCode = ''; pairingPhone = ''; pairingRequestedFor = '';
    setState('qr', 'Sessão limpa. Escaneie o QR novamente.');
    if (!shuttingDown) setTimeout(() => iniciarBot().catch(e => log('Erro', 'Reiniciar após reset', errMsg(e))), 500).unref?.();
}
// unzipper.Extract emite 'close' antes de gravar tudo (só ~metade dos arquivos chegava ao disco),
// o que deixava a sessão sem as chaves das conversas. Aqui cada arquivo é gravado e conferido.
async function extrairZip(arquivo, destino) {
    const raiz = path.resolve(destino);
    const zip = await unzipper.Open.file(arquivo);
    const entradas = zip.files.filter(f => f.type === 'File');
    for (const f of entradas) {
        const alvo = path.resolve(raiz, f.path);
        if (!alvo.startsWith(raiz + path.sep)) throw new Error(`Caminho inválido no backup: ${f.path}`);
        mkdir(path.dirname(alvo));
        await fs.promises.writeFile(alvo, await f.buffer());
    }
    const gravados = entradas.filter(f => fs.existsSync(path.resolve(raiz, f.path))).length;
    if (gravados !== entradas.length) throw new Error(`Backup extraído pela metade: ${gravados}/${entradas.length} arquivos`);
    return entradas.length;
}
const restoreSessionRemote = async () => {
    reqSup();
    const antes = { estado: botState, status: botStatus };
    restarting = true;
    setState('restoring', 'Restaurando sessão...');
    const tmp = `/tmp/baileys_res_${Date.now()}.zip`;
    const novo = `${AUTH_DIR}.restaurando`;
    log('Sessão', 'Baixando do Supabase...');
    const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(SUPABASE_SESSION_PATH);
    if (error) throw error;
    await fs.promises.writeFile(tmp, Buffer.from(await data.arrayBuffer()));
    let total = 0;
    try {
        await rmrf(novo);
        total = await extrairZip(tmp, novo);
        if (!fs.existsSync(path.join(novo, 'creds.json'))) throw new Error('Backup sem creds.json');
    } catch (e) {
        await fs.promises.rm(novo, { recursive: true, force: true }).catch(() => {});
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        restarting = false;
        setState(antes.estado, antes.status);
        throw e; // a sessão atual continua intacta
    }
    await fs.promises.rm(tmp, { force: true });
    await pararBot(true);
    await fs.promises.rm(AUTH_DIR, { recursive: true, force: true });
    await fs.promises.rename(novo, AUTH_DIR);
    lastSessionBackupHash = await hashDirFiles(AUTH_DIR); // igual ao backup: não precisa reenviar
    log('Sessão', `Sessão restaurada — ${total} arquivos`);
    await loadCfgRemote();
    config = loadCfg();
    await iniciarBot();
};
const scheduleSessionAutosave = () => {
    if (!supabase || SESSION_AUTOSAVE_MS <= 0) return;
    if (sessionUnhealthy) { log('Aviso', 'Backup automático ignorado: sessão marcada como inválida.'); return; }
    if (authSaveTimer) return;
    const elapsed = lastSessionBackupAt ? Date.now() - lastSessionBackupAt : SESSION_AUTOSAVE_MS;
    const delay = Math.max(SESSION_AUTOSAVE_MS - elapsed, 5000);
    authSaveTimer = setTimeout(async () => {
        authSaveTimer = null;
        try {
            if (sessionUnhealthy) { log('Aviso', 'Backup automático ignorado: sessão inválida.'); return; }
            const r = await saveSessionRemote({ reason: 'auto' });
            if (r.skipped) return;
            log('Sessão', `Backup automático salvo — ${r.kb}KB ${r.files} arquivos`);
        }
        catch (e) { log('Aviso', 'Backup automático falhou', errMsg(e)); }
    }, delay);
    authSaveTimer.unref?.();
};

async function pararBot(keep = false) {
    restarting = true;
    setState('restarting', 'Parando...');
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    Object.values(scheduledJobs).forEach(j => j.stop());
    scheduledJobs = {};
    invalCache();
    const old = client;
    client = null;
    botConnected = false;
    if (old) {
        try { old.ev?.removeAllListeners?.(); } catch {}
        try { old.ws?.close?.(); } catch {}
        try { old.end?.(); } catch {}
    }
    await wait(500);
    if (!keep) { restarting = false; qrDataURL = null; qrString = null; lastPairingCode = ''; }
}

async function reiniciarBot(keep = false) {
    if (startPromise) { log('Bot', 'Inicialização já em andamento.'); return; }
    log('Bot', 'Reiniciando...');
    await pararBot(true);
    await wait(1000);
    await iniciarBot();
}

function resolvePairingWaiters(code) {
    lastPairingCode = code || '';
    const waiters = pairingWaiters.splice(0);
    waiters.forEach(w => w.resolve(lastPairingCode));
}
function waitPairingCode(timeoutMs = PAIRING_WAIT_MS) {
    if (lastPairingCode) return Promise.resolve(lastPairingCode);
    return new Promise(resolve => {
        const item = { resolve: code => { clearTimeout(item.to); resolve(code || null); }, to: null };
        item.to = setTimeout(() => {
            pairingWaiters = pairingWaiters.filter(w => w !== item);
            resolve(null);
        }, timeoutMs);
        pairingWaiters.push(item);
    });
}
async function requestPairingCodeIfNeeded() {
    if (!client || !pairingPhone || pairingRequestedFor === pairingPhone || botConnected) return;
    pairingRequestedFor = pairingPhone;
    try {
        setState('pairing', 'Gerando código de emparelhamento...');
        const code = await client.requestPairingCode(pairingPhone);
        const clean = String(code || '').replace(/\s+/g, '').trim();
        if (!clean) throw new Error('Código vazio retornado pelo WhatsApp');
        setState('pairing_code', 'Código de emparelhamento gerado.');
        log('Pairing', `Código gerado: ${clean}`);
        resolvePairingWaiters(clean);
    } catch (e) {
        pairingRequestedFor = '';
        log('Erro', 'Falha código de pareamento', errMsg(e));
        resolvePairingWaiters(null);
    }
}
async function gerarPairingCode(phone) {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 10 || cleanPhone.length > 15) throw new Error('Número inválido. Use país + DDD + número, sem +.');
    pairingPhone = cleanPhone;
    pairingRequestedFor = '';
    lastPairingCode = '';
    qrDataURL = null;
    qrString = null;
    if (!client || botConnected) {
        await pararBot(true);
        await iniciarBot();
    } else {
        requestPairingCodeIfNeeded();
    }
    return await waitPairingCode(PAIRING_WAIT_MS);
}

async function iniciarBot() {
    if (client || startPromise || shuttingDown) return startPromise;
    startPromise = (async () => {
        restarting = false;
        setState(pairingPhone ? 'pairing' : 'launching', pairingPhone ? 'Preparando pareamento...' : 'Iniciando WhatsApp...');
        mkdir(AUTH_DIR);
        await loadBaileys();
        log('Info', `Auth Baileys: ${AUTH_DIR}`);
        if (fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) log('Info', 'Sessão existente detectada.');
        try {
            const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
            let version;
            try { version = fetchLatestBaileysVersion ? (await fetchLatestBaileysVersion()).version : undefined; }
            catch (e) { log('Aviso', 'Não foi possível buscar versão WA Web', errMsg(e)); }

            const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });
            const auth = makeCacheableSignalKeyStore
                ? { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) }
                : state;
            if (baileysPackageVersion) log('Info', `Baileys versão: ${baileysPackageVersion}`);
            const sock = makeWASocket({
                version,
                auth,
                logger: baileysLogger,
                printQRInTerminal: false,
                browser: ['WA Bot Render', 'Chrome', '1.0.0'],
                markOnlineOnConnect: MARK_ONLINE_ON_CONNECT,
                syncFullHistory: false,
                generateHighQualityLinkPreview: false,
                connectTimeoutMs: 60000,
                defaultQueryTimeoutMs: 60000,
                keepAliveIntervalMs: 25000,
                cachedGroupMetadata: async jid => groupsMetadataCache[jid] || undefined,
                getMessage: async () => ({ conversation: '' }),
            });
            client = sock;

            sock.ev.on('creds.update', async () => {
                lastCredsUpdateAt = Date.now();
                try { await saveCreds(); scheduleSessionAutosave(); }
                catch (e) { log('Erro', 'Falha ao salvar credenciais', errMsg(e)); }
            });

            sock.ev.on('connection.update', async update => {
                const { connection, lastDisconnect, qr, isNewLogin } = update;
                if (qr) {
                    qrString = qr;
                    qrDataURL = await qrcode.toDataURL(qr);
                    botConnected = false;
                    restarting = false;
                    setState(pairingPhone ? 'pairing' : 'qr', pairingPhone ? 'Aguardando código de emparelhamento...' : 'Aguardando QR Code');
                    log('QR', 'Novo QR Code disponível no painel.');
                    if (pairingPhone) setTimeout(() => requestPairingCodeIfNeeded(), 700).unref?.();
                }
                if (connection === 'connecting') {
                    botConnected = false;
                    setState(pairingPhone ? 'pairing' : 'connecting', pairingPhone ? 'Conectando para gerar código...' : 'Conectando...');
                    if (pairingPhone) setTimeout(() => requestPairingCodeIfNeeded(), 1200).unref?.();
                }
                if (connection === 'open') {
                    botConnected = true;
                    restarting = false;
                    qrDataURL = null;
                    qrString = null;
                    pairingPhone = '';
                    pairingRequestedFor = '';
                    lastPairingCode = '';
                    setState('ready', 'Conectado');
                    log('Sessão', isNewLogin ? 'Conectado com novo login.' : 'Conectado.');
                    invalCache();
                    scheduleAll();
                    scheduleSessionAutosave();
                    listGroups().catch(e => log('Aviso', 'Não foi possível carregar grupos', errMsg(e)));
                }
                if (connection === 'close') {
                    botConnected = false;
                    const code = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode;
                    const loggedOut = code === DisconnectReason.loggedOut || code === 401;
                    const restartRequired = code === DisconnectReason.restartRequired;
                    const reason = code ? `código ${code}` : errMsg(lastDisconnect?.error);
                    log(loggedOut ? 'Sessão' : 'Bot', `Conexão fechada (${reason})`);
                    client = null;
                    invalCache();
                    if (loggedOut) {
                        setState('logged_out', 'Sessão desconectada. Escaneie novamente.');
                        markSessionUnhealthy(`logout ${reason}`);
                        try { await rmrf(AUTH_DIR); } catch {}
                        await deleteRemoteSessionQuiet(`logout ${reason}`);
                        sessionUnhealthy = false;
                        qrDataURL = null;
                        qrString = null;
                        pairingPhone = '';
                        pairingRequestedFor = '';
                    }
                    if (!shuttingDown && !restarting) {
                        const delay = restartRequired ? 700 : RECONNECT_DELAY_MS;
                        setState(loggedOut ? 'qr' : 'reconnecting', loggedOut ? 'Aguardando novo QR...' : `Reconectando em ${Math.round(delay / 1000)}s...`);
                        if (reconnectTimer) clearTimeout(reconnectTimer);
                        reconnectTimer = setTimeout(() => { reconnectTimer = null; iniciarBot(); }, delay);
                        reconnectTimer.unref?.();
                    }
                }
            });

            sock.ev.on('messages.upsert', async ev => {
                if (DEBUG_SEND && ev?.messages?.length) log('Debug', `messages.upsert tipo=${ev.type || '?'} qtd=${ev.messages.length}`);
                for (const msg of ev.messages || []) await handleIncomingMessage(msg, ev.type).catch(e => log('Erro', 'Mensagem recebida', errMsg(e)));
            });

            sock.ev.on('messages.update', updates => {
                if (!DEBUG_SEND) return;
                for (const u of updates || []) log('Debug', `messages.update — ${msgKeyInfo(u.key)} update=${shortJson(u.update || {})}`);
            });

            sock.ev.on('message-receipt.update', updates => {
                if (!DEBUG_SEND) return;
                for (const u of updates || []) log('Debug', `receipt.update — ${shortJson(u)}`);
            });

            sock.ev.on('groups.update', updates => {
                for (const g of updates || []) if (g?.id) groupsMetadataCache[g.id] = { ...(groupsMetadataCache[g.id] || {}), ...g };
                if (DEBUG_GROUP_EVENTS) log('Debug', `groups.update qtd=${updates?.length || 0}`);
            });
            sock.ev.on('group-participants.update', ev => {
                if (ev?.id) delete groupsMetadataCache[ev.id];
                groupsCache.at = 0; // lista pode ter mudado, mas não força fetch imediato
                if (DEBUG_GROUP_EVENTS) log('Debug', `group-participants.update ${shortJson(ev)}`);
            });
            log('Bot', 'Socket Baileys iniciado.');
        } catch (e) {
            client = null;
            botConnected = false;
            setState('error', 'Falha ao iniciar bot');
            log('Erro', 'Falha iniciar bot', errMsg(e));
            if (!shuttingDown) {
                if (reconnectTimer) clearTimeout(reconnectTimer);
                reconnectTimer = setTimeout(() => { reconnectTimer = null; iniciarBot(); }, RECONNECT_DELAY_MS);
                reconnectTimer.unref?.();
            }
        } finally {
            startPromise = null;
        }
    })();
    return startPromise;
}

async function sendText(jid, text) {
    if (!client) throw new Error('Socket não iniciado');
    const sent = await withTimeout(client.sendMessage(jid, { text }), SEND_TIMEOUT_MS, 'envio de resposta');
    if (DEBUG_SEND) log('Debug', `Resposta enviada — ${msgKeyInfo(sent?.key)}`);
    return sent;
}
function unwrapText(msg) {
    const m = msg.message || {};
    return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
}
async function handleIncomingMessage(msg, upsertType = 'notify') {
    if (!msg || msg.key?.fromMe) return;
    const fromJid = msg.key?.remoteJid || '';
    const isGroup = fromJid.endsWith('@g.us');
    const text = sanitize(unwrapText(msg));
    if (await handleCommand(fromJid, isGroup, text)) return;
    if (upsertType === 'notify') forwardInbound(msg, text).catch(e => log('Erro', 'Webhook de entrada', errMsg(e)));
}

// Números (só dígitos) que identificam quem mandou: JID, participante e, se houver, o número real por trás do LID.
const senderDigits = msg => {
    const k = msg.key || {};
    return [...new Set([k.participant, k.remoteJid, k.senderPn, k.participantPn, k.senderLid, k.participantLid]
        .filter(Boolean).map(j => String(j).split('@')[0].split(':')[0].replace(/\D/g, '')).filter(Boolean))];
};
// Número em dígitos; celular do Brasil sem DDI (10 ou 11 dígitos) ganha o 55.
const normNumero = v => {
    const d = String(v || '').replace(/\D/g, '');
    return (d.length === 10 || d.length === 11) ? `55${d}` : d;
};
// O WhatsApp às vezes usa o celular brasileiro sem o 9 (55 DD 8 dígitos): aceita as duas formas.
const variantesNumero = d => {
    const out = new Set([d]);
    const m = /^55(\d{2})(9?)(\d{8})$/.exec(d);
    if (m) { out.add(`55${m[1]}${m[3]}`); out.add(`55${m[1]}9${m[3]}`); }
    return [...out];
};
// Regras de entrada: o que foi salvo no painel vale mais que as variáveis de ambiente.
const entradaCfg = () => {
    const e = config?.entrada && typeof config.entrada === 'object' ? config.entrada : null;
    const numeros = (e ? e.numeros : INBOUND_ALLOWED) || [];
    return {
        origem: e ? 'painel' : 'ambiente',
        modo: e?.modo === 'todos' ? 'todos' : (e?.modo === 'desligado' ? 'desligado' : 'lista'),
        numeros: [...new Set(numeros.map(normNumero).filter(Boolean))],
        grupos: e ? e.grupos === true : INBOUND_ALLOW_GROUPS,
        webhookConfigurado: Boolean(INBOUND_WEBHOOK_URL)
    };
};
const normEntrada = e => {
    const v = e && typeof e === 'object' ? e : {};
    const nums = Array.isArray(v.numeros) ? v.numeros : String(v.numeros || '').split(/[\s,;]+/);
    return { modo: ['todos', 'desligado'].includes(v.modo) ? v.modo : 'lista', numeros: [...new Set(nums.map(normNumero).filter(d => d.length >= 8))].slice(0, 50), grupos: v.grupos === true };
};
let lastInboundRejectLogAt = 0;
// jid -> intervalo que renova a presença (o WhatsApp apaga o "digitando..." sozinho em ~10 s).
const presencaAtiva = new Map();
function iniciarPresenca(jid, tipo) {
    if (!INBOUND_PRESENCE || !jid) return;
    pararPresenca(jid, false);
    const estado = tipo === 'audio' ? 'recording' : 'composing';
    const ate = Date.now() + INBOUND_PRESENCE_MAX_MS;
    const enviar = () => { if (client) client.sendPresenceUpdate(estado, jid).catch(() => {}); };
    enviar();
    const timer = setInterval(() => (Date.now() > ate || !client) ? pararPresenca(jid) : enviar(), 8000);
    timer.unref?.();
    presencaAtiva.set(jid, timer);
}
function pararPresenca(jid, avisar = true) {
    const timer = presencaAtiva.get(jid);
    if (!timer) return;
    clearInterval(timer);
    presencaAtiva.delete(jid);
    if (avisar && client) client.sendPresenceUpdate('paused', jid).catch(() => {});
}

async function forwardInbound(msg, text) {
    if (!INBOUND_WEBHOOK_URL) return;
    const regra = entradaCfg();
    if (regra.modo === 'desligado') return;
    const fromJid = msg.key?.remoteJid || '';
    const isGroup = fromJid.endsWith('@g.us');
    if (isGroup && !regra.grupos) return;
    if (fromJid === 'status@broadcast' || fromJid.endsWith('@newsletter')) return;
    const ids = senderDigits(msg);
    const permitidos = new Set(regra.numeros.flatMap(variantesNumero));
    if (regra.modo !== 'todos' && !ids.some(d => permitidos.has(d))) {
        // Registra de vez em quando, para descobrir o LID do seu número sem encher o log.
        if (DEBUG_SEND && Date.now() - lastInboundRejectLogAt > 60000) { lastInboundRejectLogAt = Date.now(); log('Debug', `Entrada ignorada (remetente fora da lista de números): ${ids.join(',')}`); }
        return;
    }
    const raw = msg.message || {};
    const m = raw.ephemeralMessage?.message || raw.viewOnceMessage?.message || raw.viewOnceMessageV2?.message || raw;
    if (!text) text = sanitize(m.conversation || m.extendedTextMessage?.text || '');
    const audio = m.audioMessage;
    if (!text && !audio) return; // figurinhas, reações etc. não interessam ao agente
    const payload = {
        id: msg.key?.id || '', chatJid: fromJid, isGroup, remetente: ids, pushName: msg.pushName || '',
        timestamp: Number(msg.messageTimestamp || 0) || Math.floor(Date.now() / 1000),
        tipo: audio ? 'audio' : 'texto', texto: text || ''
    };
    if (INBOUND_MARK_READ && client && msg.key) client.readMessages([msg.key]).catch(() => {});
    if (!isGroup) iniciarPresenca(fromJid, payload.tipo);
    if (audio) {
        const size = Number(audio.fileLength || 0);
        payload.audio = { mimetype: audio.mimetype || 'audio/ogg; codecs=opus', segundos: Number(audio.seconds || 0), ptt: audio.ptt === true, bytes: size };
        if (size > INBOUND_AUDIO_MAX_BYTES) payload.audio.erro = `Áudio maior que ${INBOUND_AUDIO_MAX_BYTES} bytes`;
        else if (typeof downloadMediaMessage !== 'function') payload.audio.erro = 'downloadMediaMessage indisponível';
        else {
            try {
                const buf = await withTimeout(downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: client?.updateMediaMessage }), INBOUND_TIMEOUT_MS, 'baixar áudio');
                payload.audio.base64 = buf.toString('base64');
                payload.audio.bytes = buf.length;
            } catch (e) { payload.audio.erro = errMsg(e); }
        }
    }
    const headers = { 'Content-Type': 'application/json' };
    if (INBOUND_WEBHOOK_SECRET) headers['X-Webhook-Secret'] = INBOUND_WEBHOOK_SECRET;
    let r;
    try { r = await fetch(INBOUND_WEBHOOK_URL, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(INBOUND_TIMEOUT_MS) }); }
    catch (e) { pararPresenca(fromJid); throw e; }
    if (!r.ok) pararPresenca(fromJid); // n8n fora do ar: não deixar "digitando..." à toa
    log('Bot', `Entrada encaminhada ao webhook (${payload.tipo}) — HTTP ${r.status}`);
    r.body?.cancel?.().catch?.(() => {});
}

async function handleCommand(fromJid, isGroup, text) {
    if (!text) return false;
    const lower = text.toLowerCase();
    const cmd = lower === '!ping' || lower.startsWith('!echo ') || lower === '!status' || lower === '!bot' || (!isGroup && ['menu', '!menu', 'help', '!help'].includes(lower));
    if (!cmd) return false;
    await handleCommandText(fromJid, isGroup, text, lower);
    return true;
}
async function handleCommandText(fromJid, isGroup, text, lower) {
    if (lower === '!ping') return sendText(fromJid, '🏓 Pong!');
    if (lower.startsWith('!echo ')) return sendText(fromJid, text.slice(6));
    if (lower === '!status' || lower === '!bot') {
        const st = mcpStatus();
        return sendText(fromJid, `🤖 Bot WhatsApp\nStatus: ${st.connected ? '✅ Conectado' : '❌ Desconectado'}\nMotor: Baileys\nAgendamentos: ${st.agendamentosAtivos}/${st.agendamentos} ativos\nUptime: ${Math.floor(st.uptimeSeconds / 60)}min`);
    }
    if (!isGroup && (lower === 'menu' || lower === '!menu' || lower === 'help' || lower === '!help')) {
        return sendText(fromJid, `🤖 *Comandos disponíveis*\n\n!ping — Testar resposta\n!echo <texto> — Repetir mensagem\n!status — Status do bot\n!menu — Esta mensagem`);
    }
}

async function listGroups(opts = {}) {
    const force = opts.force === true;
    const now = Date.now();
    if (!force && groupsCache.list && now - groupsCache.at < GROUPS_CACHE_TTL_MS) return groupsCache.list;
    if (!force && groupsCache.list && now - lastGroupsFetchAt < GROUPS_FETCH_MIN_INTERVAL_MS) return groupsCache.list;
    if (groupsCache.building) {
        const dead = Date.now() + 8000;
        while (groupsCache.building && Date.now() < dead) await wait(200);
        if (groupsCache.list) return groupsCache.list;
        return [];
    }
    groupsCache.building = true;
    try {
        if (!getClient() || typeof client.groupFetchAllParticipating !== 'function') { groupsCache.building = false; return groupsCache.list || []; }
        lastGroupsFetchAt = Date.now();
        const data = await client.groupFetchAllParticipating();
        for (const g of Object.values(data || {})) {
            if (g?.id) groupsMetadataCache[g.id] = g;
        }
        const gs = Object.values(data || {}).map(g => ({ nome: g.subject || g.name || 'Sem nome', id: g.id })).filter(g => g.id).sort((a, b) => a.nome.localeCompare(b.nome));
        groupsCache = { list: gs, at: Date.now(), building: false };
        if (!gs.length) log('Aviso', 'Nenhum grupo encontrado.');
        return gs;
    } catch (e) {
        groupsCache.building = false;
        if (groupsCache.list && /rate[-_ ]?overlimit|rate/i.test(errMsg(e))) {
            if (Date.now() - lastGroupsRateLimitLogAt > GROUPS_RATE_LIMIT_LOG_MS) {
                lastGroupsRateLimitLogAt = Date.now();
                log('Aviso', 'Listar grupos limitado pelo WhatsApp; usando cache local', errMsg(e));
            }
            return groupsCache.list;
        }
        throw e;
    }
}
async function enviarMsg(grupo, mensagem, meta = {}) {
    const origem = meta.origem || 'painel';
    if (!client || !botConnected) {
        log('Erro', `Bot não conectado (${botStatus})`);
        return { ok: false, msg: `Bot não conectado. Estado: ${botStatus}` };
    }
    try {
        const msg = sanitize(applyVars(mensagem, grupo));
        if (!msg) return { ok: false, msg: 'Mensagem vazia' };
        let destId = jidClean(meta.grupoId || grupo);
        let destNome = grupo || destId;

        if (DEBUG_SEND) log('Debug', `Preparando envio origem=${origem} grupo=${JSON.stringify(grupo)} grupoId=${JSON.stringify(meta.grupoId || '')} chars=${msg.length}`);

        if (destId && !destId.includes('@') && /^\d+$/.test(destId)) destId = toGroupJid(destId);
        if (!destId || !destId.endsWith('@g.us')) {
            const groups = await listGroups();
            const alvo = String(grupo || '').trim().toLowerCase();
            const match = groups.find(g => g.nome === grupo || g.id === grupo || g.id === meta.grupoId || g.nome.toLowerCase() === alvo);
            if (!match) {
                const sample = groups.slice(0, 8).map(g => `${g.nome}=${g.id}`).join(' | ');
                log('Erro', `Grupo não encontrado: ${grupo}`, sample || 'cache vazio');
                return { ok: false, msg: `Grupo "${grupo}" não encontrado`, gruposConhecidos: groups.length };
            }
            destId = match.id;
            destNome = match.nome;
        } else if (destId.endsWith('@g.us')) {
            const cached = groupsCache.list?.find(g => g.id === destId);
            if (cached) destNome = cached.nome;
        }

        if (!destId || !destId.endsWith('@g.us')) return { ok: false, msg: `Destino inválido: ${destId || '(vazio)'}` };

        if (DEBUG_SEND && typeof client.groupMetadata === 'function') {
            try {
                const md = await withTimeout(client.groupMetadata(destId), 15000, 'validar grupo');
                if (md?.id) groupsMetadataCache[md.id] = md;
                destNome = md?.subject || destNome;
                const parts = Array.isArray(md?.participants) ? md.participants : [];
                const jidDomains = [...new Set(parts.map(p => String(p.id || '').split('@')[1] || '?'))].join(',') || '?';
                log('Debug', `Grupo validado "${destNome}" participantes=${parts.length ?? '?'} dominios=${jidDomains}`);
            } catch (e) {
                log('Aviso', `Não consegui validar metadata do grupo ${destId}`, errMsg(e));
            }
        }

        let lastErr = null;
        for (let attempt = 1; attempt <= Math.max(1, SEND_RETRY_ATTEMPTS + 1); attempt++) {
            try {
                log('WhatsApp', `Enviando para "${destNome}" (${destId}) — ${msg.length} caracteres — tentativa ${attempt}`);
                const sent = await withTimeout(client.sendMessage(destId, { text: msg }), SEND_TIMEOUT_MS, 'envio WhatsApp');
                const id = sent?.key?.id || '';
                log('Sucesso', `Enviado para "${destNome}" — ${msgKeyInfo(sent?.key)}`);
                if (DEBUG_SEND) log('Debug', `Retorno sendMessage: ${shortJson(sent)}`);
                return { ok: true, id, grupo: destNome, grupoId: destId, jid: destId, status: 'sent', attempt };
            } catch (e) {
                lastErr = e;
                log('Erro', `Falha envio tentativa ${attempt} para "${destNome}"`, errMsg(e));
                if (DEBUG_SEND) log('Debug', `Erro detalhado envio: ${shortJson(safeErrorDetails(e))}`);

                if (isNoSessionErr(e)) {
                    log('Sessão', 'Baileys retornou No sessions. Renovando metadata/cache antes de tentar novamente.');
                    invalCache();
                    try {
                        const md = await withTimeout(client.groupMetadata(destId), 20000, 'renovar metadata do grupo');
                        if (md?.id) groupsMetadataCache[md.id] = md;
                    } catch (mde) { log('Aviso', 'Renovar metadata falhou', errMsg(mde)); }
                    try { await listGroups(); } catch (gle) { log('Aviso', 'Recarregar grupos falhou', errMsg(gle)); }
                    if (attempt === SEND_RETRY_ATTEMPTS + 1) {
                        log('Sessão', 'No sessions persistiu após retries. A sessão Signal está corrompida/incompleta.');
                        if (RESET_ON_PERSISTENT_NO_SESSIONS) {
                            setTimeout(() => hardResetSession('No sessions persistente').catch(e => log('Erro', 'Reset No sessions', errMsg(e))), 300).unref?.();
                        } else {
                            setTimeout(() => pararBot(true).then(() => iniciarBot()).catch(() => {}), 300).unref?.();
                        }
                    }
                }

                if (attempt <= SEND_RETRY_ATTEMPTS) await wait(SEND_RETRY_DELAY_MS * attempt);
            }
        }
        throw lastErr || new Error('Falha desconhecida no envio');
    } catch (e) {
        log('Erro', `Falha envio para "${grupo || meta.grupoId || '?'}"`, errMsg(e));
        if (e?.stack && DEBUG_SEND) console.error(e.stack);
        return { ok: false, msg: errMsg(e), stack: DEBUG_SEND ? String(e?.stack || '').split('\n').slice(0, 4).join('\n') : undefined };
    }
}
function scheduleAll() {
    Object.values(scheduledJobs).forEach(j => j.stop());
    scheduledJobs = {};
    config = normCfg(config);
    const ativos = config.agendamentos.filter(a => a.ativo && a.grupo && a.mensagem && a.cron);
    log('Cron', `Reagendando ${ativos.length}/${config.agendamentos.length}`);
    config.agendamentos.forEach(a => {
        if (!a.ativo || !a.grupo || !a.mensagem || !a.cron) return;
        try {
            scheduledJobs[a.id] = cron.schedule(a.cron, async () => {
                if (!a.ativo) return;
                log('Cron', `Disparo: "${a.grupo}"`);
                const r = await enviarMsg(a.grupo, a.mensagem, { origem: 'cron', grupoId: a.grupoId });
                log(r.ok ? 'Cron' : 'Erro', `Disparo ${a.grupo}: ${r.ok ? 'OK' : r.msg}`);
            }, { timezone: BRASILIA_TZ });
        } catch (e) { log('Erro', `Cron inválido ${a.id}`, errMsg(e)); }
    });
}

const mcpSessions = new Map();
const MCP_SESSION_TTL_MS = Number(process.env.MCP_SESSION_TTL_MS || 12 * 60 * 60 * 1000);
const newMcpSession = () => {
    const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    mcpSessions.set(id, Date.now());
    return id;
};
const touchMcpSession = id => {
    if (!id) return false;
    const at = mcpSessions.get(id);
    if (!at) return false;
    if (Date.now() - at > MCP_SESSION_TTL_MS) { mcpSessions.delete(id); return false; }
    mcpSessions.set(id, Date.now());
    return true;
};
setInterval(() => {
    const now = Date.now();
    for (const [id, at] of mcpSessions) if (now - at > MCP_SESSION_TTL_MS) mcpSessions.delete(id);
}, 60 * 60 * 1000).unref?.();

const mcpAuth = (req, res, next) => {
    if (!MCP_AUTH_TOKEN) return res.status(503).json({ ok: false, error: 'MCP_AUTH_TOKEN não configurado.' });
    const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (t !== MCP_AUTH_TOKEN) return res.status(401).json({ ok: false, error: 'Token inválido.' });
    next();
};
const mcpR = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], isError });
const mcpStatus = () => ({
    connected: botConnected, state: botState, status: botStatus, restarting, engine: 'baileys', timezone: BRASILIA_TZ,
    uptimeSeconds: Math.floor(process.uptime()), startedAt: STARTED_AT.toISOString(),
    supabaseConfigured: Boolean(supabase), gruposCacheValido: Boolean(groupsCache.list), gruposCacheTotal: groupsCache.list?.length || 0, gruposCacheAtualizadoEm: groupsCache.at || 0,
    agendamentos: config.agendamentos.length, agendamentosAtivos: config.agendamentos.filter(a => a.ativo).length,
    authDir: AUTH_DIR, lastCredsUpdateAt
});
const mcpTools = () => [
    { name: 'listar_status_bot', description: 'Mostra status do bot WhatsApp', inputSchema: { type: 'object', properties: {} } },
    { name: 'listar_grupos', description: 'Lista grupos do WhatsApp', inputSchema: { type: 'object', properties: {} } },
    { name: 'listar_agendamentos', description: 'Lista agendamentos', inputSchema: { type: 'object', properties: {} } },
    { name: 'criar_agendamento', description: 'Cria agendamento', inputSchema: { type: 'object', properties: { grupo: { type: 'string' }, grupoId: { type: 'string' }, mensagem: { type: 'string' }, horario: { type: 'string' }, diasSemana: { type: 'array', items: { type: 'number' } }, ativo: { type: 'boolean' } }, required: ['grupo', 'mensagem'] } },
    { name: 'editar_agendamento', description: 'Edita agendamento pelo ID', inputSchema: { type: 'object', properties: { id: {}, grupo: { type: 'string' }, grupoId: { type: 'string' }, mensagem: { type: 'string' }, horario: { type: 'string' }, diasSemana: { type: 'array', items: { type: 'number' } }, ativo: { type: 'boolean' } }, required: ['id'] } },
    { name: 'excluir_agendamento', description: 'Exclui agendamento', inputSchema: { type: 'object', properties: { id: {} }, required: ['id'] } },
    { name: 'ativar_agendamento', description: 'Ativa agendamento', inputSchema: { type: 'object', properties: { id: {} }, required: ['id'] } },
    { name: 'pausar_agendamento', description: 'Pausa agendamento', inputSchema: { type: 'object', properties: { id: {} }, required: ['id'] } },
    { name: 'enviar_mensagem_teste', description: 'Envia mensagem para grupo', inputSchema: { type: 'object', properties: { grupo: { type: 'string' }, grupoId: { type: 'string' }, mensagem: { type: 'string' } }, required: ['mensagem'] } },
    { name: 'listar_logs', description: 'Lista logs', inputSchema: { type: 'object', properties: { limite: { type: 'number' } } } },
    { name: 'salvar_sessao', description: 'Salva sessão no Supabase', inputSchema: { type: 'object', properties: {} } },
    { name: 'restaurar_sessao', description: 'Restaura sessão do Supabase', inputSchema: { type: 'object', properties: {} } },
    { name: 'excluir_sessao', description: 'Exclui sessão', inputSchema: { type: 'object', properties: {} } },
    { name: 'enviar_mensagem_contato', description: 'Envia mensagem de texto para um contato (número com DDI e DDD, ex.: 5599999999999) ou para um chatJid recebido no webhook', inputSchema: { type: 'object', properties: { numero: { type: 'string' }, mensagem: { type: 'string' } }, required: ['numero', 'mensagem'] } },
    { name: 'enviar_audio', description: 'Envia áudio (ogg/opus) como mensagem de voz. destino: número, chatJid, id do grupo ou nome do grupo. Use audioBase64 ou audioUrl.', inputSchema: { type: 'object', properties: { destino: { type: 'string' }, audioBase64: { type: 'string' }, audioUrl: { type: 'string' }, mimetype: { type: 'string' }, ptt: { type: 'boolean' } }, required: ['destino'] } },
];

// Destino livre: JID completo, número (contato) ou nome/id de grupo.
async function resolveDestino(destino) {
    const d = String(destino || '').trim();
    if (!d) throw new Error('Destino vazio');
    if (/@(s\.whatsapp\.net|g\.us|lid)$/.test(d)) return { jid: d, nome: d };
    if (/^\+?[\d\s().-]{10,20}$/.test(d) && !d.includes('-')) return { jid: toUserJid(d), nome: d };
    const groups = await listGroups();
    const alvo = d.toLowerCase();
    const g = groups.find(x => x.id === d || x.id === `${d}@g.us` || x.nome.toLowerCase() === alvo);
    if (!g) throw new Error(`Grupo "${d}" não encontrado. Grupos: ${groups.map(x => x.nome).join(', ')}`);
    return { jid: g.id, nome: g.nome };
}
async function sendWithRetry(jid, content, label) {
    if (!client || !botConnected) throw new Error(`Bot não conectado. Estado: ${botStatus}`);
    let lastErr = null;
    for (let attempt = 1; attempt <= Math.max(1, SEND_RETRY_ATTEMPTS + 1); attempt++) {
        try { return await withTimeout(client.sendMessage(jid, content), SEND_TIMEOUT_MS, label); }
        catch (e) { lastErr = e; if (attempt <= SEND_RETRY_ATTEMPTS) await wait(SEND_RETRY_DELAY_MS); }
    }
    throw lastErr;
}
async function enviarContato(numero, mensagem) {
    const msg = sanitize(mensagem);
    if (!msg) throw new Error('Mensagem vazia');
    const { jid, nome } = await resolveDestino(numero);
    if (jid.endsWith('@g.us')) throw new Error('Para grupos use enviar_mensagem_teste');
    pararPresenca(jid, false);
    const sent = await sendWithRetry(jid, { text: msg }, 'envio contato');
    log('WhatsApp', `Mensagem enviada para contato ${nome} — ${msg.length} caracteres`);
    return { ok: true, destino: jid, id: sent?.key?.id || '' };
}
async function enviarAudio(a) {
    let buf = null;
    if (a.audioBase64) buf = Buffer.from(String(a.audioBase64).replace(/^data:[^,]*,/, ''), 'base64');
    else if (a.audioUrl) {
        const u = new URL(String(a.audioUrl));
        if (!/^https?:$/.test(u.protocol)) throw new Error('audioUrl precisa ser http(s)');
        const r = await fetch(u, { signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
        if (!r.ok) throw new Error(`audioUrl respondeu HTTP ${r.status}`);
        if (Number(r.headers.get('content-length') || 0) > AUDIO_SEND_MAX_BYTES) throw new Error('Áudio grande demais');
        buf = Buffer.from(await r.arrayBuffer());
    } else throw new Error('Informe audioBase64 ou audioUrl');
    if (!buf.length) throw new Error('Áudio vazio');
    if (buf.length > AUDIO_SEND_MAX_BYTES) throw new Error(`Áudio maior que ${AUDIO_SEND_MAX_BYTES} bytes`);
    const { jid, nome } = await resolveDestino(a.destino);
    pararPresenca(jid, false);
    const sent = await sendWithRetry(jid, { audio: buf, mimetype: String(a.mimetype || 'audio/ogg; codecs=opus'), ptt: a.ptt !== false }, 'envio áudio');
    log('WhatsApp', `Áudio enviado para ${nome} — ${buf.length} bytes`);
    return { ok: true, destino: jid, bytes: buf.length, id: sent?.key?.id || '' };
}
const persistCfg = async () => {
    config = normCfg(config); saveCfg(config);
    try { await saveCfgRemote(); } catch (e) { log('Erro', 'Supabase config', errMsg(e)); }
    if (botConnected) scheduleAll();
};
async function callMcp(name, args = {}) {
    const a = args || {};
    switch (name) {
        case 'listar_status_bot': return mcpStatus();
        case 'listar_grupos': return await listGroups();
        case 'listar_agendamentos': return normCfg(config).agendamentos;
        case 'criar_agendamento': {
            const ag = normAg({ id: Date.now(), grupo: String(a.grupo || '').trim(), grupoId: String(a.grupoId || '').trim(), mensagem: String(a.mensagem || ''), horario: String(a.horario || '08:00'), diasSemana: Array.isArray(a.diasSemana) ? a.diasSemana : [1, 2, 3, 4, 5], ativo: a.ativo === true });
            config = normCfg(config); config.agendamentos.push(ag); await persistCfg(); return { ok: true, agendamento: ag };
        }
        case 'editar_agendamento': {
            const idx = config.agendamentos.findIndex(x => String(x.id) === String(a.id)); if (idx < 0) throw new Error(`Agendamento ${a.id} não encontrado`);
            config.agendamentos[idx] = normAg({ ...config.agendamentos[idx], ...a, id: config.agendamentos[idx].id }); await persistCfg(); return { ok: true, agendamento: config.agendamentos[idx] };
        }
        case 'excluir_agendamento': config.agendamentos = config.agendamentos.filter(x => String(x.id) !== String(a.id)); await persistCfg(); return { ok: true };
        case 'ativar_agendamento':
        case 'pausar_agendamento': {
            const idx = config.agendamentos.findIndex(x => String(x.id) === String(a.id)); if (idx < 0) throw new Error(`Agendamento ${a.id} não encontrado`);
            config.agendamentos[idx].ativo = name === 'ativar_agendamento'; config.agendamentos[idx] = normAg(config.agendamentos[idx]); await persistCfg(); return { ok: true, agendamento: config.agendamentos[idx] };
        }
        case 'enviar_mensagem_teste': return await enviarMsg(String(a.grupo || a.grupoId || '').trim(), String(a.mensagem || ''), { origem: 'mcp', grupoId: String(a.grupoId || '').trim() });
        case 'listar_logs': return logs.slice(0, Math.min(Math.max(Number(a.limite || 50), 1), 300));
        case 'salvar_sessao': { const r = await saveSessionRemote({ manual: true, reason: 'mcp' }); return { ok: true, ...r }; }
        case 'restaurar_sessao': setTimeout(() => restoreSessionRemote().catch(e => log('Erro', 'Restore', errMsg(e))), 300); return { ok: true, msg: 'Restauração iniciada' };
        case 'excluir_sessao': await delSessionRemote(); await rmrf(AUTH_DIR); setTimeout(() => reiniciarBot(true).catch(e => log('Erro', 'Reinício', errMsg(e))), 300); return { ok: true, msg: 'Sessão limpa' };
        case 'enviar_mensagem_contato': return await enviarContato(a.numero, a.mensagem);
        case 'enviar_audio': return await enviarAudio(a);
        default: throw new Error(`Ferramenta desconhecida: ${name}`);
    }
}
const handleMcp = async payload => {
    if (!payload || typeof payload !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Inválido' } };
    const id = payload.id ?? null;
    try {
        if (payload.method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: payload.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'bot-whatsapp-mcp-baileys', version: '4.2.1' } } };
        if (payload.method === 'notifications/initialized') return null;
        if (payload.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: mcpTools() } };
        if (payload.method === 'tools/call') { const r = await callMcp(payload.params.name, payload.params.arguments); return { jsonrpc: '2.0', id, result: mcpR(r) }; }
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Método não suportado: ${payload.method}` } };
    } catch (e) { return { jsonrpc: '2.0', id, result: mcpR({ ok: false, error: errMsg(e) }, true) }; }
};

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'wa-bot-baileys', uptime: Math.floor(process.uptime()), state: botState, connected: botConnected, engine: 'baileys', mcpConfigured: Boolean(MCP_AUTH_TOKEN) }));
app.get('/health', (req, res) => res.redirect('/api/health'));
app.get('/ping', (req, res) => res.send('pong'));
app.options(MCP_ENDPOINT, mcpAuth, (req, res) => {
    res.setHeader('Mcp-Protocol-Version', '2024-11-05');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, mcp-session-id');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.status(204).end();
});
app.get(MCP_ENDPOINT, mcpAuth, (req, res) => {
    const accept = String(req.headers.accept || '');
    const sid = req.headers['mcp-session-id'] || req.headers['Mcp-Session-Id'] || newMcpSession();
    if (!touchMcpSession(String(sid))) mcpSessions.set(String(sid), Date.now());
    res.setHeader('Mcp-Session-Id', String(sid));
    res.setHeader('Mcp-Protocol-Version', '2024-11-05');
    if (accept.includes('text/event-stream')) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'Mcp-Session-Id': String(sid),
            'Mcp-Protocol-Version': '2024-11-05'
        });
        res.write(`event: endpoint\ndata: ${JSON.stringify({ endpoint: MCP_ENDPOINT, sessionId: String(sid) })}\n\n`);
        const keep = setInterval(() => res.write(': keepalive\n\n'), 25000);
        req.on('close', () => clearInterval(keep));
        return;
    }
    res.json({ ok: true, name: 'bot-whatsapp-mcp-baileys', sessionId: String(sid), sessions: mcpSessions.size, tools: mcpTools().map(t => t.name) });
});
app.delete(MCP_ENDPOINT, mcpAuth, (req, res) => {
    const sid = String(req.headers['mcp-session-id'] || req.headers['Mcp-Session-Id'] || '');
    if (sid) mcpSessions.delete(sid);
    res.status(204).end();
});
app.post(MCP_ENDPOINT, mcpAuth, async (req, res) => {
    try {
        let sid = String(req.headers['mcp-session-id'] || req.headers['Mcp-Session-Id'] || '');
        const isInit = Array.isArray(req.body) ? req.body.some(x => x?.method === 'initialize') : req.body?.method === 'initialize';
        if (!sid || !touchMcpSession(sid)) {
            sid = newMcpSession();
            if (!isInit) log('MCP', `Criada nova sessão MCP automaticamente para ${req.body?.method || 'batch'}`);
        }
        res.setHeader('Mcp-Session-Id', sid);
        res.setHeader('Mcp-Protocol-Version', '2024-11-05');
        if (Array.isArray(req.body)) return res.json((await Promise.all(req.body.map(handleMcp))).filter(Boolean));
        const r = await handleMcp(req.body); if (!r) return res.status(202).end(); res.json(r);
    } catch (e) { res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: errMsg(e) } }); }
});
app.get('/api/status', (req, res) => res.json({
    connected: botConnected, state: botState, status: botStatus, restarting, engine: 'baileys',
    qr: qrDataURL, qrRaw: qrString, pairingCode: lastPairingCode,
    supabaseConfigured: Boolean(supabase), supabaseBucket: SUPABASE_BUCKET, supabaseSessionPath: SUPABASE_SESSION_PATH,
    uptimeSeconds: Math.floor(process.uptime()), startedAt: STARTED_AT.toISOString(),
    gruposCacheValido: Boolean(groupsCache.list), gruposCacheTotal: groupsCache.list?.length || 0, gruposCacheAtualizadoEm: groupsCache.at || 0,
}));
app.get('/api/config', (req, res) => res.json(config));
app.post('/api/config', async (req, res) => {
    try { const antes = config?.entrada; config = normCfg(req.body); if (antes && !config.entrada) config.entrada = antes; saveCfg(config); try { await saveCfgRemote(); } catch (e) { log('Erro', 'Supabase', errMsg(e)); } if (botConnected) scheduleAll(); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.get('/api/entrada', (req, res) => res.json({ ok: true, ...entradaCfg() }));
app.post('/api/entrada', async (req, res) => {
    try {
        config = normCfg(config); config.entrada = normEntrada(req.body); saveCfg(config);
        try { await saveCfgRemote(); } catch (e) { log('Erro', 'Supabase', errMsg(e)); }
        const r = entradaCfg();
        log('Config', `Entrada: modo=${r.modo} números=${r.numeros.length} grupos=${r.grupos}`);
        res.json({ ok: true, ...r });
    } catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.post('/api/agendamento', async (req, res) => {
    try {
        const ag = normAg(req.body || {}); if (!ag.id) ag.id = Date.now(); config = normCfg(config);
        const idx = config.agendamentos.findIndex(x => String(x.id) === String(ag.id)); if (idx >= 0) config.agendamentos[idx] = ag; else config.agendamentos.push(ag);
        saveCfg(config); try { await saveCfgRemote(); } catch (e) { log('Erro', 'Supabase', errMsg(e)); } if (botConnected) scheduleAll(); res.json({ ok: true, agendamento: ag });
    } catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.post('/api/pairing-code', async (req, res) => {
    try {
        const phone = String(req.body?.phone || '').replace(/\D/g, '');
        if (!phone || phone.length < 10 || phone.length > 15) return res.status(400).json({ ok: false, msg: 'Número inválido. Use código do país + DDD + número (5511999999999).' });
        if (botConnected) return res.status(400).json({ ok: false, msg: 'Bot já conectado. Não é necessário emparelhar.' });
        const code = await gerarPairingCode(phone);
        if (code) res.json({ ok: true, code });
        else res.status(504).json({ ok: false, msg: 'Não foi possível gerar o código dentro do tempo limite. Use o QR Code ou tente novamente.' });
    } catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.get('/api/predefinidas', async (req, res) => { const d = await loadPredefRemote(); res.json(d); });
app.post('/api/predefinidas', async (req, res) => {
    try {
        const item = normPredef([{ ...req.body, id: req.body?.id || Date.now() }])[0]; if (!item) return res.status(400).json({ ok: false, msg: 'Título ou mensagem obrigatórios' });
        const cur = await loadPredefRemote(); const idx = cur.findIndex(x => String(x.id) === String(item.id)); if (idx >= 0) cur[idx] = item; else cur.unshift(item); await savePredefRemote(cur); res.json({ ok: true, predefinida: item });
    } catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.delete('/api/predefinidas/:id', async (req, res) => {
    try { const cur = await loadPredefRemote(); await savePredefRemote(cur.filter(x => String(x.id) !== String(req.params.id))); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.get('/api/logs', (req, res) => {
    const limitRaw = Number(req.query.limit || LOG_MAX);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : LOG_MAX, 1), 500);
    const type = String(req.query.type || '').trim().toLowerCase();
    const q = String(req.query.q || '').trim().toLowerCase();
    let out = logs;
    if (type) out = out.filter(l => String(l.type || '').toLowerCase() === type);
    if (q) out = out.filter(l => `${l.type || ''} ${l.msg || ''} ${l.time || ''}`.toLowerCase().includes(q));
    res.json(out.slice(0, limit));
});
app.post('/api/logs/clear', (req, res) => {
    const removed = logs.length;
    logs = [];
    log('Logs', `Logs limpos manualmente pelo painel — removidos ${removed} registros`);
    res.json({ ok: true, removed });
});
app.get('/api/memory', (req, res) => { const m = process.memoryUsage(); res.json({ rssMb: Math.round(m.rss / 1024 / 1024), heapUsedMb: Math.round(m.heapUsed / 1024 / 1024), limitHintMb: 512, engine: 'baileys' }); });
app.post('/api/enviar', async (req, res) => {
    const { grupo, grupoId, mensagem } = req.body || {};
    if ((!grupo && !grupoId) || !mensagem) return res.json({ ok: false, msg: 'Grupo e mensagem obrigatórios' });
    res.json(await enviarMsg(grupo || grupoId, mensagem, { grupoId }));
});
app.get('/api/grupos', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!client || !botConnected) return res.json([]);
    try { res.json(await listGroups({ force: req.query.force === '1' })); } catch (e) { log('Erro', 'Listar grupos', errMsg(e)); res.json(groupsCache.list || []); }
});
app.post('/api/session/save', async (req, res) => {
    try {
        if (sessionUnhealthy) {
            log('Aviso', 'Backup manual bloqueado: sessão marcada como inválida.');
            return res.status(409).json({ ok: false, msg: 'Sessão marcada como inválida. Reconecte antes de salvar.' });
        }
        if (!botConnected) log('Aviso', 'Backup manual solicitado sem status conectado; vou salvar mesmo assim, mas confirme se a sessão está boa.');
        const r = await saveSessionRemote({ manual: true, reason: 'botão painel' });
        res.json({ ok: true, msg: `Sessão salva no Supabase (${r.kb}KB, ${r.files} arquivos).` });
    } catch (e) {
        log('Erro', 'Backup manual falhou', errMsg(e));
        res.status(500).json({ ok: false, msg: errMsg(e) });
    }
});
app.post('/api/session/delete', async (req, res) => {
    try { if (supabase) await delSessionRemote().catch(() => {}); await rmrf(AUTH_DIR); res.json({ ok: true, msg: 'Sessão limpa' }); setTimeout(() => reiniciarBot(true).catch(() => {}), 300); }
    catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.post('/api/session/restart', async (req, res) => { try { res.json({ ok: true, msg: 'Reiniciando...' }); setTimeout(() => reiniciarBot(true).catch(() => {}), 300); } catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); } });
app.post('/api/session/hard-reset', async (req, res) => { try { res.json({ ok: true, msg: 'Reset forte iniciado. Escaneie o QR novamente.' }); setTimeout(() => hardResetSession('manual').catch(e => log('Erro', 'Hard reset', errMsg(e))), 300); } catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); } });
app.post('/api/session/restore', async (req, res) => {
    try { res.json({ ok: true, msg: 'Restaurando...' }); setTimeout(() => restoreSessionRemote().catch(e => { log('Erro', 'Restore', errMsg(e)); setState('error', 'Erro restore'); restarting = false; }), 500); }
    catch (e) { res.status(500).json({ ok: false, msg: errMsg(e) }); }
});
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
    log('Servidor', `Porta ${PORT}`);
    log('Servidor', `MCP: ${MCP_ENDPOINT} ${MCP_AUTH_TOKEN ? '(token)' : '(desativado)'}`);
});
process.on('SIGTERM', async () => { log('Sistema', 'SIGTERM recebido, encerrando...'); shuttingDown = true; await pararBot(false); setTimeout(() => process.exit(0), 1200); });
process.on('SIGINT', async () => { log('Sistema', 'SIGINT recebido, encerrando...'); shuttingDown = true; await pararBot(false); setTimeout(() => process.exit(0), 800); });

async function bootstrap() {
    await loadCfgRemote();
    config = loadCfg();
    await iniciarBot();
}
bootstrap();
