import makeWASocket, { useMultiFileAuthState, isJidGroup } from '@whiskeysockets/baileys';
import P from 'pino';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import qrcode from 'qrcode-terminal';
import dotenv from 'dotenv';
import { initGemini } from './src/gemini.js';
import { clean_sessions } from './src/sessions.js';
import { SYSTEM_PROMPT, SUPER_USER_PROMPT, NOTIFICATION_CONTACTS, SUPER_USER_JID } from './src/utils.js';
clean_sessions();
dotenv.config();

// --- NOVO: ler lista de chaves do .env (GEMINI_API_KEYS) e preparar índice rotativo ---
const GEMINI_API_KEYS = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

let currentGeminiKeyIndex = 0;

// inicializa Gemini (usa GEMINI_API_KEY para descobrir modelo/cache — mantenha a chave principal no .env)
const { model, url } = await initGemini();

// ADICIONADAS 2 VARIÁVEIS ESM PARA SUBSTITUIR __dirname/ __filename (compatível com ESM)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- NOVO: SUPER_USER_NUMS para checagem numérica simplificada (sem JID) ---
const SUPER_USER_NUMS = SUPER_USER_JID.map(jid => jid.split('@')[0]);

// --- ARQUIVO DE USUÁRIOS IGNORADOS ---
const IGNORED_USERS_FILE = 'ignored_users.txt';
// --- NOVO: ARQUIVO DE MEMÓRIA PERMANENTE DO SUPERUSUÁRIO ---
const SUPER_USER_MEMORIES_FILE = 'super_user_memories.txt';

const tempDir = path.join(__dirname, 'tempChats');
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir);

const documentsDir = path.join(__dirname, 'documents');
if (!fs.existsSync(documentsDir)) fs.mkdirSync(documentsDir);

const lastResponded = {};

// Função para carregar a lista de usuários ignorados
function getIgnoredUsers() {
    try {
        if (fs.existsSync(IGNORED_USERS_FILE)) {
            const data = fs.readFileSync(IGNORED_USERS_FILE, 'utf8');
            return data.split('\n').map(line => line.trim()).filter(line => line.length > 0);
        }
    } catch (err) {
        console.error("Erro ao ler o arquivo de usuários ignorados:", err);
    }
    return [];
}

// Função para salvar a lista de usuários ignorados
function saveIgnoredUsers(users) {
    try {
        fs.writeFileSync(IGNORED_USERS_FILE, users.join('\n'), 'utf8');
    } catch (err) {
        console.error("Erro ao salvar o arquivo de usuários ignorados:", err);
    }
}

// --- FUNÇÕES PARA GERENCIAR A MEMÓRIA PERMANENTE ---
function getSuperUserMemories() {
    try {
        if (fs.existsSync(SUPER_USER_MEMORIES_FILE)) {
            return fs.readFileSync(SUPER_USER_MEMORIES_FILE, 'utf8');
        }
    } catch (err) {
        console.error("Erro ao ler o arquivo de memórias do superusuário:", err);
    }
    return '';
}

// NOVO: Lê as memórias e retorna como um array de linhas
function getSuperUserMemoriesAsArray() {
    try {
        if (fs.existsSync(SUPER_USER_MEMORIES_FILE)) {
            const data = fs.readFileSync(SUPER_USER_MEMORIES_FILE, 'utf8');
            return data.split('\n').map(line => line.trim()).filter(line => line.length > 0);
        }
    } catch (err) {
        console.error("Erro ao ler o arquivo de memórias do superusuário:", err);
    }
    return [];
}

// NOVO: Salva um array de memórias no arquivo
function saveSuperUserMemories(memoriesArray) {
    try {
        fs.writeFileSync(SUPER_USER_MEMORIES_FILE, memoriesArray.join('\n'), 'utf8');
    } catch (err) {
        console.error("Erro ao salvar a memória do superusuário:", err);
    }
}

/**
 * Envia uma mensagem de notificação para os contatos pré-definidos.
 * @param {object} sock - O objeto de conexão do Baileys.
 * @param {string} type - O tipo de notificação ('documento' ou 'humano').
 * @param {string} contactJid - O JID (número) do cliente que solicitou.
 * @param {string} clientMessage - A mensagem original do cliente.
 */
async function sendNotification(sock, type, contactJid, clientMessage, msg = null) {
    let messageText = '';
    const phone = normalizePhoneFromJid(contactJid, msg) || contactJid.split('@')[0];
    if (type === 'documento') {
        messageText = `AVISO: O cliente ${phone} enviou TODOS os documentos para cadastro.`;
    } else if (type === 'humano') {
        messageText = `AVISO: O cliente ${phone} solicitou falar com um ser humano. Mensagem: "${clientMessage}"`;
    }
    // envia apenas UMA vez para cada support contact por confirmação
    for (const jid of NOTIFICATION_CONTACTS) {
        try {
            await sock.sendMessage(jid, { text: messageText });
        } catch (err) {
            console.error(`Falha ao notificar ${jid}:`, err);
        }
    }
    console.log(`Notificação de ${type} enviada para os contatos de suporte (cliente: ${phone}).`);
}

/**
 * Envia os documentos para o cliente.
 * @param {object} sock - O objeto de conexão do Baileys.
 * @param {string} toJid - O JID do cliente.
 */
async function sendDocuments(sock, toJid) {
    const documentFiles = fs.readdirSync(documentsDir).filter(file => !file.startsWith('.'));

    if (documentFiles.length === 0) {
        console.error("Nenhum arquivo encontrado no diretório 'documents'.");
        await sock.sendMessage(toJid, { text: "Desculpe, não consegui encontrar os documentos para envio. Por favor, entre em contato com um atendente." });
        return;
    }

    // Marca busy para evitar processamento concorrente
    setBusy(toJid);
    try {
        await sock.sendMessage(toJid, { text: "Ótimo! Para prosseguir com sua associação, por favor, preencha os documentos abaixo:" });

        for (const file of documentFiles) {
            const filePath = path.join(documentsDir, file);
            const fileBuffer = fs.readFileSync(filePath);
            const mimeType = getMimeType(file);

            await sock.sendMessage(toJid, {
                document: fileBuffer,
                mimetype: mimeType,
                fileName: file
            });
            console.log(`Documento '${file}' enviado para ${toJid}`);
        }

        await sock.sendMessage(toJid, { text: "Quando preenchidos, você pode enviá-los de volta aqui mesmo. Nossos atendentes entrarão em contato para dar seguimento ao seu processo. 🍀" });
    } catch (err) {
        console.error("Erro durante envio de documentos:", err);
    } finally {
        clearBusy(toJid);
    }
}

/**
 * Retorna o MIME type de um arquivo com base na sua extensão.
 * @param {string} filename - O nome do arquivo.
 * @returns {string} O MIME type correspondente.
 */
function getMimeType(filename) {
    const ext = path.extname(filename).toLowerCase();
    switch (ext) {
        case '.pdf':
            return 'application/pdf';
        case '.docx':
            return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        case '.doc':
            return 'application/msword';
        case '.jpg':
        case '.jpeg':
            return 'image/jpeg';
        case '.png':
            return 'image/png';
        default:
            return 'application/octet-stream';
    }
}

/**
 * Verifica se a mensagem do cliente contém palavras-chave para acionar uma notificação.
 * @param {string} body - O texto da mensagem do cliente.
 * @returns {string | null} O tipo de notificação a ser enviada ('documento', 'humano') ou null se nenhuma for detectada.
 */
function checkForKeywords(body) {
    const keywordsHumano = ['falar com uma pessoa', 'falar com humano', 'atendente', 'contato humano', 'pessoa de verdade', 'ser humano'];
    const keywordsDocumento = ['enviar documento', 'enviar arquivos', 'mandar foto', 'manda documento', 'manda foto', 'manda documento'];
    const lowerBody = body.toLowerCase();
    if (keywordsHumano.some(keyword => lowerBody.includes(keyword))) {
        return 'humano';
    }
    if (keywordsDocumento.some(keyword => lowerBody.includes(keyword))) {
        return 'documento';
    }
    return null;
}

/**
 * Gera uma resposta de texto usando a API do Google Gemini.
 * Tenta rotacionar entre as GEMINI_API_KEYS quando detectar sobrecarga (503 / overloaded / UNAVAILABLE).
 */
async function generateGeminiResponse(history, systemPrompt) {
    if (!GEMINI_API_KEYS || GEMINI_API_KEYS.length === 0) {
        throw new Error("Nenhuma GEMINI API KEY disponível. Verifique o .env (GEMINI_API_KEYS).");
    }

    // Timeout REAL com AbortController
    async function fetchJsonWithTimeout(url, options, timeout = 15000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);

        try {
            const res = await fetch(url, {
                ...options,
                signal: controller.signal,
            });

            const text = await res.text().catch(() => "");
            let json = null;
            try { json = JSON.parse(text); } catch { }

            return { res, text, json };
        }
        catch (err) {
            if (err.name === "AbortError") {
                console.warn("⚠ TIMEOUT DISPARADO!");
            }
            throw err;
        }
        finally {
            clearTimeout(timer);
        }
    }

    // --- CONSTRUÇÃO DO PROMPT ---
    const permanentMemories = getSuperUserMemories();
    const finalPrompt =
        `${systemPrompt}\n\n` +
        `--- Memórias Permanentes do Criador ---\n${permanentMemories}\n\n` +
        `--- Histórico da Conversa Atual ---\n${history}`;

    const requestBody = {
        contents: [
            { parts: [{ text: finalPrompt }] }
        ]
    };

    const jsonBody = JSON.stringify(requestBody);

    console.log("DEBUG: Tamanho do finalPrompt:", finalPrompt.length);
    console.log("DEBUG: Tamanho do history:", history.length);
    console.log("DEBUG: Iniciando stringify...");
    console.log("DEBUG: stringify concluído. Tamanho:", jsonBody.length);

    const baseUrl = url.split("?")[0];  // usa a variável já importada no index
    if (!baseUrl) throw new Error("URL do Gemini inválida.");

    const attempts = GEMINI_API_KEYS.length;

    console.log("DEBUG: URL RECEBIDA DO initGemini:", url);
    console.log("DEBUG: baseUrl:", baseUrl);
    console.log("DEBUG: tryUrl (index 0):", `${baseUrl}?key=${GEMINI_API_KEYS[0]}`);

    for (let i = 0; i < attempts; i++) {
        const idx = (currentGeminiKeyIndex + i) % attempts;
        const apiKey = GEMINI_API_KEYS[idx];
        const tryUrl = `${baseUrl}?key=${apiKey}`;

        console.log(`Tentando API key index=${idx} ${apiKey} (Attempt ${i + 1}/${attempts})`);

        try {
            const { res: response, text: textData, json: data } =
                await fetchJsonWithTimeout(tryUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    // CORREÇÃO: Passar jsonBody (string) diretamente, sem Readable.from() ou duplex: "half"
                    body: jsonBody, 
                });

            if (!response.ok) {
                const isOverloaded =
                    response.status === 503 ||
                    data?.error?.status === "UNAVAILABLE" ||
                    data?.error?.message?.toLowerCase().includes("overload");

                if (isOverloaded && i < attempts - 1) {
                    console.warn("Gemini sobrecarregado — tentando próxima chave...");
                    continue;
                }

                throw new Error(`Erro: ${response.status} - ${textData}`);
            }

            const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;

            if (text) {
                currentGeminiKeyIndex = idx;
                return text.trim();
            }

            console.error("Resposta vazia do Gemini:", textData);
            return "Não consegui gerar uma resposta desta vez.";
        }
        catch (err) {
            const msg = (err.message || "").toLowerCase();

            const isTemp =
                msg.includes("abort") ||
                msg.includes("timeout") ||
                msg.includes("overload") ||
                msg.includes("503");

            if (isTemp && i < attempts - 1) {
                console.warn("Erro temporário — próxima chave...");
                continue;
            }

            console.error("Erro fatal no Gemini:", err);
            return "Erro temporário. Tente novamente.";
        }
    }

    return "Gemini indisponível no momento.";
}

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

// ADICIONADA: normaliza o número a partir do JID ou do participant no contexto da mensagem
function normalizePhoneFromJid(contactJid, msg = null) {
    if (!contactJid && !msg) return '';
    // tenta extrair do contactJid primeiro
    let idPart = String(contactJid || '');
    if (idPart.includes('@')) idPart = idPart.split('@')[0];
    let digits = (idPart.match(/\d+/g) || []).join('');
    // fallback: tenta extrair do participant/quoted context da mensagem
    if ((!digits || digits.length < 8) && msg) {
        const participant = msg.message?.extendedTextMessage?.contextInfo?.participant
            || msg.key?.participant
            || msg.participant;
        if (participant) {
            const p = String(participant).split('@')[0];
            digits = (p.match(/\d+/g) || []).join('');
        }
    }
    // fallback final: remove tudo que não for dígito da identidade original
    if (!digits) digits = idPart.replace(/[^0-9]/g, '');
    return digits;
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

function setBusy(contactJid) {
    const file = path.join(userDirForJid(contactJid), 'busy.lock');
    try { fs.writeFileSync(file, String(Date.now()), 'utf8'); } catch { }
}
function clearBusy(contactJid) {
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

    // from: JID usado para enviar respostas (prefere replyJid válido, senão constrói a partir do storageId)
    const from = isUserJid(replyJid)
        ? replyJid
        : (storageId ? `${storageId}@s.whatsapp.net` : remote);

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

    const notificationType = checkForKeywords(body);
    if (notificationType) {
        // solicita falar com humano -> notificar imediatamente (mantém comportamento anterior)
        if (notificationType === 'humano') {
            await sendNotification(sock, 'humano', senderJid || storageId || from, body, msg);
        }
        const clientReply = notificationType === 'humano'
            ? "Entendido! Um de nossos atendentes entrará em contato com você em breve para continuar o atendimento. 🤝"
            : "Recebi sua solicitação para enviar documentos. Por favor, envie-os e um de nossos atendentes irá analisar. Obrigado! 📄";
        await sock.sendMessage(from, { text: clientReply });
        // caso seja solicitação de envio de documentos, não apagar diretório (aguarda confirmação)
        if (notificationType !== 'documento') {
            try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) { }
        }
        return;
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

        if (reply && reply.includes('[ENVIAR_DOCUMENTOS_CADASTRO]')) {
            console.log("Palavra-código detectada. Enviando documentos...");
            await sendDocuments(sock, from);
            return;
        }

        await sock.sendMessage(from, { text: reply });
        fs.appendFileSync(chatFile, `Flora: ${reply}\n`);

    } catch (err) {
        console.error("Erro ao gerar resposta do Gemini:", err);
        const reply = "❌ Desculpe, ocorreu um erro. Tente novamente.";
        try { await sock.sendMessage(from, { text: reply }); } catch (e) { }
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
    const sock = makeWASocket({ auth: state, logger: P({ level: 'silent' }) });
    sock.ev.on('connection.update', async update => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) qrcode.generate(qr, { small: true });
        if (connection === 'close') console.log('Conexão fechada:', lastDisconnect?.error?.output?.statusCode);
        if (connection === 'open') {
            console.log('Conectado ao WhatsApp!');
        }
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messages.upsert', async m => {
        const msg = m.messages[0];
        await processMessage(sock, msg);
    });
}

start();