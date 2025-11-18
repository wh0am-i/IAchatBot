import fs from 'fs';
import path from 'path';
import {NOTIFICATION_CONTACTS} from './utils.js';
import { fileURLToPath } from 'url';
import { setBusy, clearBusy } from '../index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const documentsDir = path.join(__dirname, '../documents');
if (!fs.existsSync(documentsDir)) fs.mkdirSync(documentsDir);

// --- ARQUIVO DE USUÁRIOS IGNORADOS ---
const IGNORED_USERS_FILE = 'ignored_users.txt';
// --- NOVO: ARQUIVO DE MEMÓRIA PERMANENTE DO SUPERUSUÁRIO ---
const SUPER_USER_MEMORIES_FILE = 'super_user_memories.txt';

// --- FUNÇÕES PARA GERENCIAR A MEMÓRIA PERMANENTE ---
export function getSuperUserMemories() {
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
export function getSuperUserMemoriesAsArray() {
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
export function saveSuperUserMemories(memoriesArray) {
    try {
        fs.writeFileSync(SUPER_USER_MEMORIES_FILE, memoriesArray.join('\n'), 'utf8');
    } catch (err) {
        console.error("Erro ao salvar a memória do superusuário:", err);
    }
}

// Função para carregar a lista de usuários ignorados
export function getIgnoredUsers() {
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
export function saveIgnoredUsers(users) {
    try {
        fs.writeFileSync(IGNORED_USERS_FILE, users.join('\n'), 'utf8');
    } catch (err) {
        console.error("Erro ao salvar o arquivo de usuários ignorados:", err);
    }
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

/**
 * Envia uma mensagem de notificação para os contatos pré-definidos.
 * @param {object} sock - O objeto de conexão do Baileys.
 * @param {string} type - O tipo de notificação ('documento' ou 'humano').
 * @param {string} contactJid - O JID (número) do cliente que solicitou.
 * @param {string} clientMessage - A mensagem original do cliente.
 */
export async function sendNotification(sock, type, contactJid, clientMessage, msg = null) {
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
export async function sendDocuments(sock, toJid) {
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