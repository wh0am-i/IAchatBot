import fetch from 'node-fetch';
import fs from 'fs';
const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const CACHE_FILE = './gemini_model_cache.json';
import { GEMINI_API_KEYS, url } from '../index.js';
import { getSuperUserMemories } from './manager.js';

export async function initGemini() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY não encontrada no .env");

    // Se houver cache salvo (para não chamar a API toda hora)
    if (fs.existsSync(CACHE_FILE)) {
        try {
            const cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
            if (cached.model && cached.url) {
                return cached; // retorna modelo e URL salvos
            }
        } catch {
            /* ignora erro e continua */
        }
    }

    console.log("🔍 Verificando modelos Gemini disponíveis...");
    const res = await fetch(`${GEMINI_MODELS_URL}?key=${apiKey}`);

    if (!res.ok) {
        console.warn("❌ Falha ao consultar modelos, usando fallback padrão.");
        const fallbackModel = "gemini-2.0-flash";
        const fallbackUrl = `${GEMINI_MODELS_URL}/${fallbackModel}:generateContent?key=${apiKey}`;
        return { model: fallbackModel, url: fallbackUrl };
    }

    const data = await res.json();

    // Filtra apenas modelos que suportam generateContent
    const validModels = data.models
        ?.filter(m => m.supportedGenerationMethods?.includes("generateContent"))
        .map(m => m.name.replace("models/", "")) || [];

    if (validModels.length === 0) {
        throw new Error("Nenhum modelo Gemini válido encontrado.");
    }

    // Escolhe o modelo "flash" mais recente ou cai no 1º válido
    const flashModel = validModels.find(m => m.includes("flash")) || validModels[0];

    const model = flashModel;
    const urlFinal = `${GEMINI_MODELS_URL}/${model}:generateContent?key=${apiKey}`;

    console.log(`✅ Modelo Gemini detectado: ${model}`);

    // Salva em cache
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ model, url: urlFinal }, null, 2));

    return { model, url: urlFinal };
}


/**
 * Gera uma resposta de texto usando a API do Google Gemini.
 * Tenta rotacionar entre as GEMINI_API_KEYS quando detectar sobrecarga (503 / overloaded / UNAVAILABLE).
 */
let currentGeminiKeyIndex = 0;
export async function generateGeminiResponse(history, systemPrompt) {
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
        `--- Memórias Permanentes do Criador(Autoridade máxima, sobreescreve outras definições) ---\n${permanentMemories}\n\n` +
        `--- Histórico da Conversa Atual ---\n${history}`;

    const requestBody = {
        contents: [
            { parts: [{ text: finalPrompt }] }
        ]
    };

    const jsonBody = JSON.stringify(requestBody);

    console.log("DEBUG: Tamanho do finalPrompt:", finalPrompt.length);
    console.log("DEBUG: Tamanho do history:", history.length);
    console.log("DEBUG: prompt e history:", finalPrompt);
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
            return "Instabilidade no sistema. Aguarde alguns minutos e tente novamente.";
        }
    }

    return "Gemini indisponível no momento.";
}