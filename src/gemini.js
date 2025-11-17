import fetch from 'node-fetch';
import fs from 'fs';

const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const CACHE_FILE = './gemini_model_cache.json';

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
        } catch { /* ignora erro e continua */ }
    }

    // Busca os modelos disponíveis na API do Gemini
    console.log("🔍 Verificando modelos Gemini disponíveis...");
    const res = await fetch(`${GEMINI_MODELS_URL}?key=${apiKey}`);
    if (!res.ok) {
        console.warn("❌ Falha ao consultar modelos, usando fallback padrão.");
        const fallbackModel = 'gemini-2.0-flash';
        const fallbackUrl = `${GEMINI_MODELS_URL}/${fallbackModel}:generateContent?key=${apiKey}`;
        return { model: fallbackModel, url: fallbackUrl };
    }

    const data = await res.json();
    const models = data.models?.map(m => m.name.replace('models/', '')) || [];

    // Procura o modelo mais recente contendo "flash"
    const flashModel = models.find(m => m.includes('flash')) || models[0];
    if (!flashModel) throw new Error("Nenhum modelo Gemini encontrado.");

    const model = flashModel;
    const url = `${GEMINI_MODELS_URL}/${model}:generateContent?key=${apiKey}`;

    console.log(`✅ Modelo Gemini detectado: ${model}`);

    // Salva em cache para as próximas execuções
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ model, url }, null, 2));

    return { model, url };
}
