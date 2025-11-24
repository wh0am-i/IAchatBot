import makeWASocket, { useMultiFileAuthState, isJidGroup, DisconnectReason } from '@whiskeysockets/baileys';
import P from 'pino';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import qrcode from 'qrcode-terminal';
import dotenv from 'dotenv';
import { initGemini, generateGeminiResponse } from './src/gemini.js';
import { clean_sessions } from './src/sessions.js';
import { getSuperUserMemoriesAsArray, saveSuperUserMemories, getIgnoredUsers, saveIgnoredUsers, sendDocuments, sendNotification } from './src/manager.js';
import { SYSTEM_PROMPT, SUPER_USER_PROMPT, SUPER_USER_JID, getProductList, getProductPrices, getMedicContacts, humanRequest } from './src/utils.js';
clean_sessions();
dotenv.config();

// Estado atual da conexão baileys
export let currentConnectionState = 'connecting';

// --- NOVO: ler lista de chaves do .env (GEMINI_API_KEYS) e preparar índice rotativo ---
export const GEMINI_API_KEYS = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

// inicializa Gemini (usa GEMINI_API_KEY para descobrir modelo/cache — mantenha a chave principal no .env)
export const { model, url } = await initGemini();

// ADICIONADAS 2 VARIÁVEIS ESM PARA SUBSTITUIR __dirname/ __filename (compatível com ESM)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- NOVO: SUPER_USER_NUMS para checagem numérica simplificada (sem JID) ---
const SUPER_USER_NUMS = SUPER_USER_JID.map(jid => jid.split('@')[0]);

const tempDir = path.join(__dirname, 'tempChats');
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir);

const lastResponded = {};

/**
 * Verifica se a mensagem do cliente contém palavras-chave para acionar uma notificação.
 * @param {string} body - O texto da mensagem do cliente.
 * @returns {string | null} O tipo de notificação a ser enviada ('documento', 'humano') ou null se nenhuma for detectada.
 */

/**
 * Verifica se o texto contém um link.
 * @param {string} text - O texto a ser verificado.
 * @returns {boolean} True se contiver um link, caso contrário, False.
 */
function containsLink(text) {
    const urlRegex = /(https?:\/\/\S+|www\.\S+)/i;
    return urlRegex.test(text);
}

/**
 * Lida com mensagens que devem ser tratadas como arquivos (links, fotos, documentos, etc.).
 * @param {object} sock - O objeto de conexão do Baileys.
 * @param {string} from - O JID do contato que enviou a mensagem.
 * @param {string} type - O tipo de notificação.
 */
async function handleDocumentLikeMessage(sock, from, type, msg) {
    // marca que o usuário enviou um arquivo (pendência)
    markDocsReceived(from);

    // responde ao usuário explicando que deve confirmar quando terminar
    const clientReply = "Recebi seu arquivo. Por favor, envie todos os documentos necessários. Quando terminar, responda com 'finalizei' ou 'enviei todos' para que um atendente seja notificado. 📄";
    try {
        await sock.sendMessage(from, { text: clientReply });
    } catch (err) {
        console.error("Erro ao enviar confirmação ao usuário:", err);
    }

    // NÃO apaga o diretório do usuário aqui para não perder o estado de pendência
}

// ---------- ADICIONAR: funções utilitárias faltantes (paths, flags, locks) ----------
function userDirForJid(contactJid) {
    const id = String(contactJid).replace(/[^0-9]/g, '') || 'unknown';
    return path.join(tempDir, id);
}

function markDocsReceived(contactJid) {
    const dir = userDirForJid(contactJid);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'pending_docs.txt');
    let count = 0;
    try {
        if (fs.existsSync(file)) count = parseInt(fs.readFileSync(file, 'utf8') || '0', 10) || 0;
    } catch { }
    count += 1;
    fs.writeFileSync(file, String(count), 'utf8');
}

function hasPendingDocs(contactJid) {
    const file = path.join(userDirForJid(contactJid), 'pending_docs.txt');
    return fs.existsSync(file);
}

function clearPendingDocs(contactJid) {
    const file = path.join(userDirForJid(contactJid), 'pending_docs.txt');
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { }
}

export function setBusy(contactJid) {
    const file = path.join(userDirForJid(contactJid), 'busy.lock');
    try { fs.writeFileSync(file, String(Date.now()), 'utf8'); } catch { }
}
export function clearBusy(contactJid) {
    const file = path.join(userDirForJid(contactJid), 'busy.lock');
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { }
}
function isBusy(contactJid) {
    const file = path.join(userDirForJid(contactJid), 'busy.lock');
    return fs.existsSync(file);
}

// Substituir a função antiga por esta versão mais abrangente:
function checkForDocumentsConfirmation(body) {
    if (!body) return false;
    // normaliza: minusculas, sem acentos nem pontuação para comparação mais robusta
    const normalize = (s) => s
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // remove acentos
        .replace(/[^a-z0-9\s]/g, ' ') // remove pontuação
        .replace(/\s+/g, ' ')
        .trim();

    const s = normalize(body);

    // frases/termos explícitos
    const explicit = [
        'enviei todos', 'enviei todos os documentos', 'enviei tudo',
        'finalizei', 'finalizei o envio', 'pronto', 'terminei',
        'concluido', 'concluido o envio', 'ja enviei', 'ja enviei os documentos',
        'ja enviei tudo', 'ja finalizei', 'ja terminei', 'todos enviados',
        'todos enviados', 'documentos enviados', 'enviei documentos',
        'ja enviei docs', 'ja enviei documentos', 'enviei'
    ];

    for (const phrase of explicit) {
        if (s.includes(phrase)) return true;
    }

    // checagem mais frouxa: combinações comuns ("env", "envi") + "doc"/"todos"/"docs"
    if (/(env|envi)[a-z]*\s*(doc|document|docs|documentos|todos|tudo)?/.test(s) &&
        (/doc|document|docs|documentos|todos|tudo/.test(s) || /\benvi(ed|ei|ado|ados)?\b/.test(s))) {
        return true;
    }

    // casos curtos como "enviado", "enviados", "enviou"
    if (/\benviad[ao]s?\b/.test(s) || /\benviou\b/.test(s)) return true;

    return false;
}

/**
 * Função central para processar qualquer mensagem
 * @param {object} sock - O objeto de conexão do Baileys.
 * @param {object} msg - A mensagem recebida.
 */

async function processMessage(sock, msg) {
    if (!msg || !msg.message || msg.key?.fromMe) return;

    // extrai identificadores robustos (usa getSenderIdentifiers definida no arquivo)
    const { remote, jid: senderJid, phone: senderPhone, replyJid } = getSenderIdentifiers(msg);

    // helper: identifica se um JID é de usuário (não grupo/device)
    const isUserJid = (j) => typeof j === 'string' && /@s\.whatsapp\.net$|@c\.us$/.test(j);

    // storageId: prioridade para número puro (senderPhone), senão se replyJid é usuário usa número dela
    const storageId = (senderPhone && senderPhone.length >= 8)
        ? senderPhone
        : (isUserJid(replyJid) ? String(replyJid).split('@')[0] : '');

    const isValidPhone = (num) => /^[0-9]{8,15}$/.test(num);

    let from = null;
    // prioriza replyJid quando é válido
    if (isUserJid(replyJid)) {
        from = replyJid;
    }
    // se storageId for um telefone de verdade
    else if (isValidPhone(storageId)) {
        from = `${storageId}@s.whatsapp.net`;
    }
    // usa remote SOMENTE se for um JID de usuário
    else if (isUserJid(remote)) {
        from = remote;
    }
    // fallback: aborta envio
    else {
        console.error("❌ Nenhum JID válido encontrado. Mensagem NÃO será enviada.");
        return;
    }

    // se estiver em envio de documentos, ignorar processamento para evitar gerar chamadas ao Gemini
    if (isBusy(storageId || from)) {
        console.log(`Usuário ${storageId || from} está em operação busy. Ignorando processamento temporariamente.`);
        return;
    }

    // identifica se é superusuário comparando apenas números (storageId)
    const isSuperUser = !!(storageId && SUPER_USER_NUMS.includes(storageId));

    const ignoredUsers = getIgnoredUsers();

    // verifica se está na lista de ignorados (compara tanto número puro quanto JID completo)
    const isIgnored = Boolean(
        (storageId && (ignoredUsers.includes(storageId) || ignoredUsers.includes(`${storageId}@s.whatsapp.net`))) ||
        (senderJid && ignoredUsers.includes(senderJid)) ||
        (replyJid && ignoredUsers.includes(replyJid))
    );
    if (isIgnored) {
        console.log(`Mensagem ignorada de um contato na lista de ignorados: ${senderJid || storageId || from}`);
        return;
    }

    // verifica se é grupo usando o remoteJid original (mantém comportamento)
    if (isJidGroup(remote)) {
        console.log(`Mensagem ignorada de um grupo: ${remote}`);
        return;
    }

    await sock.readMessages([msg.key]);

    const body = msg.message.conversation || msg.message.extendedTextMessage?.text || '';

    // se o usuário confirmou envio e temos pending docs, notificar agora
    if (checkForDocumentsConfirmation(body) && hasPendingDocs(storageId || from)) {
        // notifica os contatos de suporte que o cliente finalizou o envio
        await sendNotification(sock, 'documento', senderJid || storageId || from, body, msg);
        await sock.sendMessage(from, { text: "Obrigado! Seus documentos foram recebidos e nossos atendentes serão notificados em breve. 🍀" });
        clearPendingDocs(storageId || from);
        // limpa estado do usuário (se desejar)
        const userDir = userDirForJid(storageId || from);
        try { if (fs.existsSync(userDir)) fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) { }
        return;
    }

    const now = Date.now();
    const lastTime = lastResponded[storageId || from] || 0;
    const userDir = userDirForJid(storageId || from);
    const chatFile = path.join(userDir, 'chat.txt');

    const inactivityPeriod = isSuperUser ? 30 * 24 * 60 * 60 * 1000 : 20 * 60 * 1000;
    const isInactive = (now - lastTime) > inactivityPeriod;

    if (isInactive && fs.existsSync(userDir)) {
        fs.rmSync(userDir, { recursive: true, force: true });
        console.log(`Atendimento finalizado por inatividade para ${senderJid || storageId || from}`);
    }
    if (!fs.existsSync(userDir)) fs.mkdirSync(userDir, { recursive: true });

    // Lógica de comandos do super-usuário
    if (isSuperUser) {
        const args = body.trim().toLowerCase().split(' ');
        const command = args[0];
        let targetJid = args[1] || null;

        if (targetJid && !targetJid.includes('@s.whatsapp.net')) {
            targetJid = targetJid.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
        } else if (!targetJid) {
            const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            if (quotedMsg) {
                targetJid = msg.message.extendedTextMessage.contextInfo.participant;
            }
        }

        switch (command) {
            case '!bloquear':
                if (!targetJid) {
                    await sock.sendMessage(from, { text: "Comando inválido. Use `!bloquear <número>` ou responda a uma mensagem." });
                    return;
                }
                // impede bloquear qualquer superusuário
                if (Array.isArray(SUPER_USER_JID) ? SUPER_USER_JID.includes(targetJid) : targetJid === SUPER_USER_JID) {
                    await sock.sendMessage(from, { text: `O Criador não pode ser bloqueado` });
                } else {
                    if (!ignoredUsers.includes(targetJid) && !(Array.isArray(SUPER_USER_JID) ? SUPER_USER_JID.includes(targetJid) : targetJid === SUPER_USER_JID)) {
                        ignoredUsers.push(targetJid);
                        saveIgnoredUsers(ignoredUsers);
                        await sock.sendMessage(from, { text: `O número ${targetJid} foi adicionado à lista de ignorados.` });
                    } else {
                        await sock.sendMessage(from, { text: `O número ${targetJid} já está na lista de ignorados.` });
                    }
                }
                return;
            case '!permitir':
                if (!targetJid) {
                    await sock.sendMessage(from, { text: "Comando inválido. Use `!permitir <número>` ou responda a uma mensagem." });
                    return;
                }
                const newIgnoredUsers = ignoredUsers.filter(user => user !== targetJid);
                if (newIgnoredUsers.length < ignoredUsers.length) {
                    saveIgnoredUsers(newIgnoredUsers);
                    await sock.sendMessage(from, { text: `O número ${targetJid} foi removido da lista de ignorados.` });
                } else {
                    await sock.sendMessage(from, { text: `O número ${targetJid} não está na lista de ignorados.` });
                }
                return;
            case '!listarlista':
                if (ignoredUsers.length > 0) {
                    await sock.sendMessage(from, { text: `Usuários na lista de ignorados:\n${ignoredUsers.join('\n')}` });
                } else {
                    await sock.sendMessage(from, { text: "A lista de ignorados está vazia." });
                }
                return;
            case '!limparlista':
                saveIgnoredUsers([]);
                await sock.sendMessage(from, { text: "A lista de ignorados foi limpa com sucesso." });
                return;
            case '!listarmemoria':
                const memoriesList = getSuperUserMemoriesAsArray();
                if (memoriesList.length > 0) {
                    const formattedMemories = memoriesList.map((m, i) => `${i + 1}. ${m}`).join('\n');
                    await sock.sendMessage(from, { text: `Memórias permanentes salvas:\n${formattedMemories}` });
                } else {
                    await sock.sendMessage(from, { text: "A memória permanente está vazia." });
                }
                return;
            case '!aprenda':
                let memoryText = body.substring(command.length).trim();
                if (!memoryText) {
                    await sock.sendMessage(from, { text: "Não entendi, Criador" });
                    return;
                }
                const memories = getSuperUserMemoriesAsArray();
                const correctionPrefixes = ['não,', 'na verdade,', 'nao,', 'não'];
                const isCorrection = correctionPrefixes.some(prefix => memoryText.toLowerCase().startsWith(prefix));

                if (isCorrection) {
                    const originalText = memoryText.toLowerCase().replace(correctionPrefixes[0], '').trim();
                    let found = false;
                    const newMemories = memories.map(m => {
                        if (m.toLowerCase().includes(originalText)) {
                            found = true;
                            return memoryText;
                        }
                        return m;
                    });

                    if (found) {
                        saveSuperUserMemories(newMemories);
                        await sock.sendMessage(from, { text: "Memória corrigida com sucesso!" });
                    } else {
                        memories.push(memoryText);
                        saveSuperUserMemories(memories);
                        await sock.sendMessage(from, { text: "Não encontrei a memória para corrigir. Adicionei a sua nova instrução." });
                    }
                } else {
                    memories.push(memoryText);
                    saveSuperUserMemories(memories);
                    await sock.sendMessage(from, { text: "Instrução salva com sucesso na memória permanente!" });
                }
                return;
        }
    }

    if (msg.message.audioMessage) {
        const reply = "Olá! Desculpe, mas não consigo ouvir áudios. Por favor, poderia me enviar sua mensagem por escrito? 😊";
        await sock.sendMessage(from, { text: reply });
        return;
    }

    if (containsLink(body)) {
        console.log(`Link detectado na mensagem de ${from}. Tratando como documento.`);
        await handleDocumentLikeMessage(sock, from, 'documento', msg);
        return;
    }

    if (msg.message.documentMessage || msg.message.imageMessage || msg.message.videoMessage) {
        await handleDocumentLikeMessage(sock, from, 'documento', msg);
        return;
    }

    fs.appendFileSync(chatFile, `Usuário: ${body}\n`);
    lastResponded[storageId || from] = now;

    const history = fs.readFileSync(chatFile, 'utf8');

    try {
        let reply;

        if (isSuperUser) {
            console.log(`Gerando resposta com Gemini (prompt de super-usuário) para ${from}...`);
            reply = await generateGeminiResponse(history, SUPER_USER_PROMPT);
        } else {
            console.log(`Gerando resposta com Gemini (prompt padrão) para ${from}...`);
            reply = await generateGeminiResponse(history, SYSTEM_PROMPT);
        }
        console.log(`DEBUG: Resposta gerada para ${from}: ${reply}`);

        if (reply && reply.includes('[ENVIAR_DOCUMENTOS_CADASTRO]')) {
            console.log("Palavra-código detectada. Enviando documentos...");
            await sendDocuments(sock, from);
            return;
        }
        if (reply && reply.includes('[getProductList]')) {
            console.log("Palavra-código detectada.");
            const msg = getProductList();
            fs.appendFileSync(chatFile, `Flora: ${msg}\n`);
            await sock.sendMessage(from, { text: msg });
            return;
        }
        if (reply && reply.includes('[getProductPrices]')) {
            console.log("Palavra-código detectada.");
            const msg = getProductPrices();
            fs.appendFileSync(chatFile, `Flora: ${msg}\n`);
            await sock.sendMessage(from, { text: msg });
            return;
        }
        if (reply && reply.includes('[getMedicContacts]')) {
            console.log("Palavra-código detectada.");
            const msg = getMedicContacts();
            fs.appendFileSync(chatFile, `Flora: ${msg}\n`);
            await sock.sendMessage(from, { text: msg });
            return;
        }
        if (reply && reply.includes('[humanRequest]')) {
            console.log("Palavra-código detectada.");
            const msg = humanRequest();
            fs.appendFileSync(chatFile, `Flora: ${msg}\n`);
            sendNotification(sock, 'humano', senderJid || storageId || from, body, msg);
            await sock.sendMessage(from, { text: msg });
            return;
        }

        // **PONTO DE VERIFICAÇÃO FINAL**
        console.log(`DEBUG: Tentando enviar a resposta para ${from}.`);

        try {
            // Este é o PONTO DE FALHA
            await sock.sendMessage(from, { text: reply });
            console.log(`DEBUG: Mensagem enviada com sucesso para ${from}.`);

        } catch (sendError) {
            console.error(`❌ ERRO FATAL NO ENVIO (Baileys): Mensagem não enviada para ${from}.`, sendError);
            // NÃO TENTA ENVIAR UMA MENSAGEM DE ERRO AQUI, pois o sock está quebrado.
            fs.appendFileSync(chatFile, `Flora: ❌ ERRO DE ENVIO - ${reply}\n`);
            return; // Aborta para evitar append no chat e continuar o loop.
        }

        fs.appendFileSync(chatFile, `Flora: ${reply}\n`);

    } catch (err) {
        // MUDANÇA: Log mais detalhado para identificar falhas de rede/timeout do Gemini
        console.error("❌ Erro ao gerar resposta do Gemini ou na rede:", err.name, err.message, err);
        const reply = "❌ Desculpe, ocorreu um erro na comunicação. Tente novamente em instantes.";
        try {
            // Tenta enviar a mensagem de erro ao cliente
            await sock.sendMessage(from, { text: reply });
        } catch (e) {
            // Se falhar em enviar a mensagem de erro, apenas loga
            console.error("❌ Erro ao enviar mensagem de erro de fallback:", e);
        }
        fs.appendFileSync(chatFile, `Flora: ${reply}\n`);
    }
}

// ---------- ADICIONAR: utilitária faltante para extrair JID e número do remetente ----------
function getSenderIdentifiers(msg) {
    const remote = msg?.key?.remoteJid || '';
    const participant = msg?.key?.participant || '';
    const ctxParticipant = msg?.message?.extendedTextMessage?.contextInfo?.participant || '';
    const quotedParticipant = msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage ? (msg?.message?.extendedTextMessage?.contextInfo?.participant || '') : '';
    const contactVcard = msg?.message?.contactMessage?.vcard || '';

    const rawCandidates = [participant, ctxParticipant, quotedParticipant, remote].filter(Boolean);

    const isUserJid = (jid) => typeof jid === 'string' && /@s\.whatsapp\.net$|@c\.us$/.test(jid);

    const digitsOf = s => (String(s || '').match(/\d+/g) || []).join('');

    // 1) se existir JID de usuário direto, use-o
    const userJidCandidate = rawCandidates.find(c => isUserJid(c));
    if (userJidCandidate) {
        const phone = digitsOf(userJidCandidate.split('@')[0]);
        return { remote, jid: userJidCandidate, phone, replyJid: userJidCandidate };
    }

    // 2) tentar extrair telefone do vCard (waid ou TEL)
    if (contactVcard) {
        const waidMatch = contactVcard.match(/waid=(\d{6,20})/i);
        if (waidMatch) {
            const phone = waidMatch[1];
            return { remote, jid: '', phone, replyJid: `${phone}@s.whatsapp.net` };
        }
        const telMatch = contactVcard.match(/TEL[^:]*:(\+?\d{6,20})/i);
        if (telMatch) {
            const phone = telMatch[1].replace(/\D/g, '');
            return { remote, jid: '', phone, replyJid: `${phone}@s.whatsapp.net` };
        }
    }

    // 3) candidatos numéricos plausíveis vindos de outros campos (não usar remote se for domínio não-usuário)
    const numCandidates = Array.from(new Set(rawCandidates.map(digitsOf).filter(Boolean)));
    const plausible = numCandidates.filter(n => n.length >= 8 && n.length <= 15);
    if (plausible.length > 0) {
        const selected = plausible.find(n => n.length >= 10) || plausible.reduce((a, b) => (b.length > a.length ? b : a), plausible[0]);
        return { remote, jid: '', phone: selected, replyJid: `${selected}@s.whatsapp.net` };
    }

    // fallback: retorna remote/jid sem forçar extração de números de domínios estranhos
    const jid = participant || ctxParticipant || remote || '';
    return { remote, jid, phone: '', replyJid: remote || jid || '' };
}

async function start() {
    const { state, saveCreds } = await useMultiFileAuthState('auth');

    const sock = makeWASocket({
        auth: state,
        logger: P({ level: 'silent' }),
        printQRInTerminal: false, // Já usamos qrcode-terminal manualmente abaixo
        // Adiciona timeouts para estabilizar a conexão e evitar quedas bruscas
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 10000,
        emitOwnEvents: false,
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        currentConnectionState = connection;

        if (qr) {
            console.log('⚠️ Escaneie o QR Code abaixo:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error)?.output?.statusCode;

            // O erro 428 cai aqui. Verificamos se NÃO é um Logoff (401)
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`❌ Conexão fechada. Código: ${statusCode}. Tentando reconectar...`);

            if (shouldReconnect) {
                // Tenta reconectar após 3 segundos
                setTimeout(() => {
                    start();
                }, 3000);
            } else {
                console.log('⛔ Você foi desconectado. Apague a pasta "auth" e escaneie o QR Code novamente.');
            }
        }

        if (connection === 'open') {
            console.log('✅ Conectado ao WhatsApp com sucesso!');
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async m => {
        // Ignora mensagens antigas de sincronização (appends) para evitar processamento duplicado na reconexão
        if (m.type === 'append') return;

        const msg = m.messages[0];
        if (!msg.message) return;

        // Chama sua função original processMessage que está preservada no arquivo
        await processMessage(sock, msg);
    });
}

start();